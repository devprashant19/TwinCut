//! Steps in front of a machine that is in use already, and no connection that is open notices.
//!
//! Three computers take part, one after the other:
//!
//! 1. The machine is [halted](halt): nothing goes in or out any more, and it says who is connected to it. A point is
//!    taken of it as it stands there, and it is removed.
//! 2. A copy from that point starts behind the gate, at another address. Its kernel has all those connections, and
//!    [`crate::mask`] leads what it says on them to the gate.
//! 3. The gate has the address that was the machine's. It [asks](take) both kernels of each connection how far they are,
//!    builds the clients' ends, and writes a log that begins there: each connection is open, and nothing was said yet.
//!
//! From there on it is a gate like any other that goes on from its log, and the copy joins as any copy does. What was on
//! its way when the machine was halted is sent again by whichever kernel has not heard that it arrived.
//!
//! Connections that were just beginning or ending then cannot be carried on, nor can one whose client is gone. Both sides
//! hear that it broke. For the machine that is in the log, right at the point, so each copy from there hears it as well.

use crate::core::{Id, Point, Side};
use crate::hold::Held;
use crate::io::Config;
use crate::journal::{Entry, Journal};
use crate::sys::{self, ACK, Addr, Ends, Prober, RST, Said};
use crate::{mask, tun};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::{Error, Result};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::path::Path;
use std::time::{Duration, Instant};

/// One connection that was there before the gate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Met {
    /// The gate's port for it on the machine's side. The two ends of it are the same there for all of them.
    pub by: u16,
    pub us: Addr,
    pub them: Addr,
    /// By how much each side shifts the window that it states: the client, and the machine.
    pub scales: (u8, u8),
    /// The longest segment. 0 if it was just beginning or ending, and has to break.
    pub mss: u32,
    /// As TCP_INFO has them: 1 for time stamps, 2 for selective acknowledgements, 4 for the scales.
    pub options: u8,
}

const STAMPED: u8 = 1;

impl std::fmt::Display for Met {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let Self { by, us, them, scales: (theirs, ours), mss, options } = self;
        write!(f, "{by} {us} {them} {theirs} {ours} {mss} {options}")
    }
}

impl std::str::FromStr for Met {
    type Err = String;
    fn from_str(s: &str) -> std::result::Result<Self, String> {
        let words: Vec<&str> = s.split(' ').collect();
        let [by, us, them, theirs, ours, mss, options] = words[..] else { return Err(format!("{s:?} is no connection")) };
        let n = |w: &str| w.parse::<u32>().map_err(|e| format!("{s:?}: {e}"));
        let small = |w: &str| n(w).and_then(|n| u8::try_from(n).map_err(|e| format!("{s:?}: {e}")));
        let by = by.parse().map_err(|e| format!("{s:?}: {e}"))?;
        Ok(Self {
            by,
            us: us.parse()?,
            them: them.parse()?,
            scales: (small(theirs)?, small(ours)?),
            mss: n(mss)?,
            options: small(options)?,
        })
    }
}

/// The connections in a file, one in a line.
pub fn read(path: &Path) -> Result<Vec<Met>> {
    std::fs::read_to_string(path)?.lines().filter(|l| !l.is_empty()).map(|l| l.parse().map_err(Error::other)).collect()
}

// --- In the machine ---

/// So long nobody new is let in before all stops. Whoever is half in by then would be on neither side.
const LET_IN: Duration = Duration::from_millis(100);

/// What a machine that was halted says.
pub struct Halted {
    pub met: Vec<Met>,
    /// Connections that are just beginning or ending. They break.
    pub passing: Vec<Met>,
    /// Whom the machine itself has called, and is connected to. Those calls do not go through the gate, and break.
    pub called: Vec<Addr>,
}

impl Halted {
    pub fn to_json(&self) -> String {
        fn row(all: &[impl ToString]) -> String {
            all.iter().map(|s| format!("\"{}\"", s.to_string())).collect::<Vec<_>>().join(",")
        }
        format!("{{\"met\":[{}],\"passing\":[{}],\"called\":[{}]}}", row(&self.met), row(&self.passing), row(&self.called))
    }
}

/// Lets nothing more in or out of this machine for so long, and says who is connected at these ports.
pub fn halt(ports: &[u16], long: Duration) -> Result<Halted> {
    others(&connections()?, ports)?;
    mask::let_nobody_in(ports, long)?;
    std::thread::sleep(LET_IN);
    mask::stop(long)?;
    let all = connections()?;
    others(&all, ports)?;
    let own = mask::own_addresses()?;
    let (ours, others): (Vec<_>, Vec<_>) =
        all.into_iter().filter(|c| c.state != LISTEN && c.leaves(&own)).partition(|c| ports.contains(&c.us.port));
    let mut agreed = HashMap::new();
    let open = ours.iter().filter(|c| c.state == ESTABLISHED).map(|c| c.inode).collect();
    each_socket(open, |inode, fd| sys::agreed(fd).map(|a| _ = agreed.insert(inode, a)))?;
    let mut taken = HashSet::new();
    let (mut met, mut passing) = (Vec::new(), Vec::new());
    for c in &ours {
        // The client's own port if nobody else has the same. So whoever looks at packets knows them by it.
        let by = (0..u16::MAX).map(|i| c.them.port.wrapping_sub(i)).find(|p| *p > 1023 && !taken.contains(p));
        let by = by.ok_or(Error::other(format!("{} connections are more than a gate has ports for", ours.len())))?;
        taken.insert(by);
        // One that no program has yet, or has any more, is still at the door.
        let whole = agreed.get(&c.inode).filter(|_| c.state == ESTABLISHED);
        let (scales, mss, options) = *whole.unwrap_or(&((0, 0), 0, 0));
        if whole.is_some() { &mut met } else { &mut passing }.push(Met { by, us: c.us, them: c.them, scales, mss, options });
    }
    let called = others.iter().filter(|c| c.state == ESTABLISHED).map(|c| c.them).collect();
    Ok(Halted { met, passing, called })
}

/// Clients at a port that nobody named would be taken for somebody that the machine has called, and lose their connections.
fn others(all: &[Connection], ports: &[u16]) -> Result<()> {
    let own = mask::own_addresses()?;
    let open: HashSet<u16> = all.iter().filter(|c| c.state == LISTEN).map(|c| c.us.port).collect();
    let there = all.iter().filter(|c| c.state == ESTABLISHED && c.leaves(&own) && open.contains(&c.us.port) && !ports.contains(&c.us.port));
    let at: BTreeSet<u16> = there.map(|c| c.us.port).collect();
    if at.is_empty() {
        return Ok(());
    }
    let at = at.iter().map(u16::to_string).collect::<Vec<_>>().join(", ");
    Err(Error::other(format!("there are clients at ports that were not named, and they would lose their connections: {at}")))
}

/// Breaks off every connection inside this machine but these, and those that it has with itself. Whatever program has one
/// hears that it is broken.
pub fn hang_up(but: &[Met], own: &[Ipv4Addr]) -> Result<()> {
    let but: HashSet<(Addr, Addr)> = but.iter().map(|m| (m.us, m.them)).collect();
    let lost =
        connections()?.into_iter().filter(|c| ![LISTEN, CALLS].contains(&c.state) && c.leaves(own) && !but.contains(&(c.us, c.them)));
    each_socket(lost.map(|c| c.inode).collect(), |_, fd| sys::hang_up(fd))
}

const ESTABLISHED: u8 = 1;
/// It waits for an answer to its call, and will call again.
const CALLS: u8 = 2;
const TIME_WAIT: u8 = 6;
const LISTEN: u8 = 10;

struct Connection {
    us: Addr,
    them: Addr,
    state: u8,
    inode: u64,
}

impl Connection {
    /// Whether the other end is not in this machine as well.
    fn leaves(&self, own: &[Ipv4Addr]) -> bool {
        !self.them.ip.is_loopback() && !own.contains(&self.them.ip)
    }
}

/// All TCP connections over IPv4, also those of sockets that take both kinds. And who waits for some, at any address.
fn connections() -> Result<Vec<Connection>> {
    let old = std::fs::read_to_string("/proc/net/tcp")?;
    let new = std::fs::read_to_string("/proc/net/tcp6").unwrap_or_default();
    Ok([old, new].iter().flat_map(|t| t.lines().skip(1)).filter_map(connection).collect())
}

fn connection(line: &str) -> Option<Connection> {
    let words: Vec<&str> = line.split_whitespace().collect();
    let state = u8::from_str_radix(words.get(3)?, 16).ok()?;
    let at = |s: &str| {
        let nobody = || Some(Addr { ip: Ipv4Addr::UNSPECIFIED, port: u16::from_str_radix(s.rsplit_once(':')?.1, 16).ok()? });
        address(s).or_else(|| nobody().filter(|_| state == LISTEN))
    };
    let c = Connection { us: at(words.get(1)?)?, them: at(words.get(2)?)?, state, inode: words.get(9)?.parse().ok()? };
    (state != TIME_WAIT).then_some(c)
}

/// An address as the kernel lists it: each four bytes of it as one number of this processor.
fn address(s: &str) -> Option<Addr> {
    let (ip, port) = s.split_once(':')?;
    let words: Option<Vec<[u8; 4]>> =
        (0..ip.len() / 8).map(|i| u32::from_str_radix(&ip[i * 8..i * 8 + 8], 16).ok().map(u32::to_ne_bytes)).collect();
    let ip = match words?.concat() {
        b if b.len() == 4 => IpAddr::from(<[u8; 4]>::try_from(b).ok()?),
        b => Ipv6Addr::from(<[u8; 16]>::try_from(b).ok()?).to_canonical(),
    };
    let IpAddr::V4(ip) = ip else { return None };
    Some(Addr { ip, port: u16::from_str_radix(port, 16).ok()? })
}

/// Does this with each of the sockets that have these numbers and that a program has. One at a time: a process may not have
/// more than so many open, and there may be more connections than that.
fn each_socket(mut wanted: HashSet<u64>, mut work: impl FnMut(u64, RawFd) -> Result<()>) -> Result<()> {
    let numbers = |path: &str| -> Vec<i32> {
        std::fs::read_dir(path).into_iter().flatten().filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok()).collect()
    };
    for pid in numbers("/proc") {
        for fd in numbers(&format!("/proc/{pid}/fd")) {
            let Ok(link) = std::fs::read_link(format!("/proc/{pid}/fd/{fd}")) else { continue };
            let inode = link.to_str().and_then(|l| l.strip_prefix("socket:[")?.strip_suffix(']')?.parse().ok());
            let Some(inode) = inode.filter(|i| wanted.contains(i)) else { continue };
            match sys::socket_of(pid, fd) {
                Ok(socket) => {
                    wanted.remove(&inode);
                    work(inode, socket.as_raw_fd())?;
                }
                // The program has closed it just now, or is gone.
                Err(e) if matches!(e.raw_os_error(), Some(libc::ESRCH | libc::EBADF)) => {}
                Err(e) => return Err(Error::other(format!("a connection of process {pid}: {e}"))),
            }
        }
    }
    Ok(())
}

// --- In the gate ---

/// How long a client's kernel may take to answer. One that is gone will not, and holds up all the others.
const CLIENTS: Duration = Duration::from_secs(3);

/// How long the machine may take to say where it is with a connection that breaks anyway, once it has answered for others.
const PASSING: Duration = Duration::from_millis(600);

/// How often to ask somebody of whom nothing is known yet. A kernel answers that twice a second at most.
const AGAIN: Duration = Duration::from_millis(125);

/// Takes up the connections that the machine had when it was halted. The file names the point on its first line. What is
/// known of them is in the log after that, and their sockets are given back.
pub fn take(config: &Config, log: &Path, file: &Path) -> Result<Vec<Held>> {
    let text = std::fs::read_to_string(file)?;
    let (point, rest) = text.split_once('\n').ok_or(Error::other("no point is named"))?;
    let met: Vec<Met> = rest.lines().filter(|l| !l.is_empty()).map(|l| l.parse().map_err(Error::other)).collect::<Result<_>>()?;
    sys::guard(config.machine)?;
    let by = sys::address_towards(config.machine)?;
    let prober = Prober::new(None)?;
    let port = |at: &Addr| config.listen.iter().find(|(l, _)| l.port == at.port).map(|(_, port)| *port);
    // The copy may still be on its way up. Nobody can go on before it is there.
    let ways: Vec<(Met, Addr, Addr)> =
        met.iter().filter_map(|m| Some((*m, Addr { ip: by, port: m.by }, Addr { ip: config.machine, port: port(&m.us)? }))).collect();
    let patience = Duration::from_millis(config.probe_timeout);
    let (whole, passing): (Vec<_>, Vec<_>) = ways.iter().partition(|(m, ..)| m.mss > 0);
    let all = |some: &[&(Met, Addr, Addr)]| some.iter().map(|(_, us, them)| (*us, *them, None)).collect::<Vec<_>>();
    let (mut machine, silent) = ask_all(&prober, all(&whole), patience)?;
    if silent > 0 {
        // Nothing was told to anyone yet, so all of this can be done once more.
        return Err(Error::other(format!("the machine does not say how far {silent} of {} connections are", whole.len())));
    }
    // These may be over by now, and a copy that has answered for the others has answered for them too.
    machine.extend(ask_all(&prober, all(&passing), if whole.is_empty() { patience } else { PASSING })?.0);
    let hints = ways.iter().map(|(m, us, them)| (m.us, m.them, machine.get(&(*them, *us)).map(|near| (near.next_out, near.next_in))));
    let (clients, _) = ask_all(&prober, hints, CLIENTS)?;
    let (mut held, mut entries) = (Vec::new(), Vec::new());
    let (mut broken, mut over) = (Vec::new(), Vec::new());
    for (m, us, them) in &ways {
        // It may have been over in the machine before the point was taken, and not for the client yet.
        let (near, far) = (machine.get(&(*them, *us)), clients.get(&(m.them, m.us)));
        let both = near.zip(far).filter(|_| m.mss > 0).ok_or(Error::other("one of the two cannot go on"));
        let Ok((fd, far, close)) = both.and_then(|(near, far)| one(m, near, far, *us, *them)) else {
            // It breaks for both of them.
            if let Some(near) = near {
                let (first_out, first_in) = (near.next_in, near.next_out);
                broken.push((them.port, Ends { us: *us, them: *them, first_out, first_in, mss: 0, scale_out: 0, scale_in: 0, options: 0 }));
            }
            over.extend(far.map(|far| (far.next_in, far.next_out)).or(near.map(|near| (near.next_out, near.next_in))).map(|at| (m, at)));
            continue;
        };
        let cookie = sys::cookie(fd.as_raw_fd())?;
        if config.mirror.is_some() {
            sys::reset_on_close(fd.as_raw_fd());
        }
        sys::keep_asking(fd.as_raw_fd(), config.silence);
        let id = held.len() as Id + 1;
        entries.push((id, them.port, cookie, far, close));
        held.push(Held { fd, cookie, at: None });
    }
    if held.len() < ways.len() {
        eprintln!("twincut-gate: {} of {} connections break", ways.len() - held.len(), ways.len());
    }
    write(config, log, point, &entries, &broken)?;
    if config.mirror.is_none() {
        tun::open(&config.listen.iter().map(|(at, _)| *at).collect::<Vec<_>>(), &[])?;
    }
    for (.., far, _) in &entries {
        // They may have spoken meanwhile, and their kernels may sleep for a while before they say it again.
        let _ = prober.acknowledge(far, 0, 0).and_then(|()| sys::wake(far, 0));
    }
    for (m, (next_out, next_in)) in over {
        let _ = prober.send(m.us, m.them, next_out, next_in, RST | ACK, 0);
    }
    Ok(held)
}

/// Builds the client's end of a connection. What the client has is where the machine's words begin in the log, and what
/// the machine has is where the client's do.
fn one(m: &Met, near: &Said, far: &Said, us: Addr, them: Addr) -> Result<(OwnedFd, Ends, Ends)> {
    let (theirs, ours) = m.scales;
    let stamped = if far.echoed.is_some() { STAMPED } else { 0 };
    let options = m.options & !STAMPED;
    let to_client = Ends {
        us: m.us,
        them: m.them,
        first_out: far.next_in,
        first_in: near.next_in,
        mss: m.mss,
        scale_out: theirs,
        scale_in: ours,
        options: options | stamped,
    };
    let to_machine =
        Ends { us, them, first_out: near.next_in, first_in: far.next_in, mss: m.mss, scale_out: ours, scale_in: theirs, options };
    // Neither can have more than the other one has said. Then the machine went on after the point was taken.
    if sys::distance(far.next_in, near.next_out, 0) > 0 || sys::distance(near.next_in, far.next_out, 0) > 0 {
        return Err(Error::other("it heard more than the point has"));
    }
    Ok((sys::rebuild_far(&to_client, 0, 0, far.window, far.echoed)?, to_client, to_machine))
}

/// Writes the log of a gate that was there all along, and to which nobody has said anything yet. Connections that are broken
/// are so from the point on: a copy may know them or not, and if it does, it is told.
fn write(config: &Config, log: &Path, point: &str, all: &[(Id, u16, u64, Ends, Ends)], broken: &[(u16, Ends)]) -> Result<()> {
    let open = (all.len() + broken.len()) as u64;
    Journal::create(log, false, |put| {
        put(Entry::First { lsn: 0, next_id: open + 1 })?;
        // How they greeted each other is long over. So an answer waits for a point only where all of them do.
        let always = |port: u16| config.covers.iter().any(|c| c.port == port && c.answers.is_none());
        let opens = |id: Id, port: u16| Entry::Open { id, side: Side::Client, port, cover: if always(port) { u32::MAX } else { 0 }, at: 0 };
        for (id, port, cookie, far, near) in all {
            put(opens(*id, *port))?;
            put(Entry::Far { id: *id, cookie: *cookie, ends: *far })?;
            put(Entry::Ends { id: *id, ends: *near })?;
        }
        let ids = all.len() as Id + 1..;
        for (id, (port, near)) in ids.clone().zip(broken) {
            put(opens(id, *port))?;
            put(Entry::Ends { id, ends: *near })?;
        }
        ids.zip(broken).try_for_each(|(id, _)| put(Entry::Break { id, at: 0 }))?;
        let end = Some(open + broken.len() as u64);
        put(Entry::Point(Point { name: point.into(), low: open, begin: open, end, outside: Vec::new(), said: BTreeMap::new(), ended: 0 }))
    })
    .map(drop)
}

/// Where the other end of each connection is, by from whom and to whom.
type Known = HashMap<(Addr, Addr), Said>;

/// Asks the kernels at the other ends where they are, and counts those that say nothing. One that has no such connection
/// is in neither.
///
/// For a client it says how far the machine is with it: what the machine says next, and what it expects. A firewall on the
/// way knows that as well, and drops what does not fit. So a client is asked as a kernel asks that looks whether somebody is
/// still there, from right before what it expects. Where that is nobody knows, since it may lack some of what was said.
fn ask_all(
    prober: &Prober,
    ways: impl IntoIterator<Item = (Addr, Addr, Option<(u32, u32)>)>,
    patience: Duration,
) -> Result<(Known, usize)> {
    // By how the answers name them: from whom, and to whom. And how often each has said how far it is.
    let mut open: HashMap<(Addr, Addr), _> = ways.into_iter().map(|(us, them, client)| ((them, us), (client, None::<Said>, 0u8))).collect();
    let mut done = HashMap::new();
    let (began, mut asked, mut turn) = (Instant::now(), None::<Instant>, 0u32);
    while !open.is_empty() && began.elapsed() < patience {
        if asked.is_none_or(|at| at.elapsed() > AGAIN) {
            asked = Some(Instant::now());
            turn = turn.wrapping_add(1);
            for ((them, us), (client, known, _)) in &open {
                // It may not be possible to reach them yet.
                let _ = match (known, client) {
                    (Some(said), _) => ask(prober, said, *client),
                    // An empty segment from outside the window, and no window is so large that both of these are in it.
                    (None, None) => prober.send(*us, *them, turn << 31, 0, ACK, 0),
                    // Empty ones here too, since one that is not before what it expects is taken for what comes next. Each time
                    // from four times as far back. Most need only the first.
                    (None, Some((next_out, next_in))) => {
                        let back = if turn == 1 { 0..1 } else { 2 * turn + 6..2 * turn + 8 };
                        back.into_iter().try_for_each(|n| prober.send(*us, *them, next_out.wrapping_sub(1 << n.min(30)), *next_in, ACK, 0))
                    }
                };
            }
        }
        while let Some(mut said) = prober.hear() {
            let key = (said.from, said.to);
            let Some((client, known, answers)) = open.get_mut(&key) else { continue };
            if said.reset || said.syn {
                open.remove(&key);
                continue;
            }
            // What it sends again is no answer. And a keepalive states a number that is one too low.
            *answers += u8::from(said.bytes == 0);
            said.next_out = said.next_out.wrapping_add(said.bytes);
            if let Some(known) = known
                && sys::distance(known.next_out, said.next_out, 0) > 0
            {
                said.next_out = known.next_out;
            }
            *known = Some(said);
            if *answers < 2 {
                let _ = ask(prober, &said, *client);
            } else {
                open.remove(&key);
                done.insert(key, said);
            }
        }
        std::thread::sleep(Duration::from_micros(200));
    }
    Ok((done, open.len()))
}

/// Asks somebody who has answered once. A client gets the last byte again that it has for certain: a kernel answers that at
/// once, and throws it away. But it believes what else is said there, so it hears of no more than the machine has got.
fn ask(prober: &Prober, said: &Said, client: Option<(u32, u32)>) -> Result<()> {
    if let Some((_, next_in)) = client {
        return prober.send(said.to, said.from, said.next_in.wrapping_sub(1), next_in, ACK, 1);
    }
    let ends = Ends {
        us: said.to,
        them: said.from,
        first_out: said.next_in,
        first_in: said.next_out,
        mss: 0,
        scale_out: 0,
        scale_in: 0,
        options: 0,
    };
    prober.ask(&ends, 0, 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_connection_is_read_as_it_was_written() {
        let met = Met {
            by: 40001,
            us: "10.0.0.2:6379".parse().unwrap(),
            them: "10.0.0.9:40000".parse().unwrap(),
            scales: (7, 9),
            mss: 1448,
            options: 7,
        };
        assert_eq!(met.to_string().parse(), Ok(met));
        assert!("40001 10.0.0.2:6379".parse::<Met>().is_err());
    }

    #[test]
    fn the_kernel_lists_both_kinds_of_sockets() {
        let word = |ip: [u8; 4]| format!("{:08X}", u32::from_ne_bytes(ip));
        let (a, b) = (word([10, 0, 0, 2]), word([10, 0, 0, 9]));
        let row = |us: String, them: String, state: &str| {
            format!(
                "   1: {us}:18EB {them}:9C40 {state} 00000000:00000000 00:00000000 00000000   999        0 4711 1 0000000000000000 20 4 30 10 -1"
            )
        };
        let both = |ip: &str| format!("{}{}{}{ip}", word([0; 4]), word([0; 4]), word([0, 0, 255, 255]));
        for line in [row(a.clone(), b.clone(), "01"), row(both(&a), both(&b), "01")] {
            let c = connection(&line).expect("it is one");
            assert_eq!(
                (c.us.to_string(), c.them.to_string(), c.state, c.inode),
                ("10.0.0.2:6379".into(), "10.0.0.9:40000".into(), 1, 4711)
            );
        }
        assert!(connection(&row(a, b, "06")).is_none());
        let other = word([0x20, 1, 0xd, 0xb8]).repeat(4);
        assert!(connection(&row(other.clone(), other.clone(), "01")).is_none());
        // Whoever waits at such an address may hear from the others as well.
        assert!(connection(&row(other, word([0; 4]).repeat(4), "0A")).is_some_and(|c| c.us.port == 6379));
    }
}
