//! Keeps the connections of clients and services while the gate's process may die.
//!
//! A gate that writes a log is two processes. The one here does next to nothing: it opens every socket of the far
//! side, and keeps each open until it is told that it is over. The other one is the gate. When that one dies, its
//! kernel has nothing to say to anyone, since the sockets are still open here. A new one is started from the log and
//! finds them as they were left.
//!
//! Nothing may be lost between the two. So a client is let in here, and is known here before the gate hears of it.
//! And what a client says is read only after it is in the log ([`Gate`] peeks first).

use crate::io::{Config, Gate};
use crate::journal::{self, Entry};
use crate::key::Key;
use crate::sys::{self, Addr, Words};
use crate::{met, mirror, standing, tun};
use std::io::{Error, ErrorKind, Result};
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixListener;
use std::path::Path;
use std::time::{Duration, Instant};

/// A socket that outlives the gate's process.
pub struct Held {
    pub fd: OwnedFd,
    pub cookie: u64,
    /// The listener that the client came in at. None for a service.
    pub at: Option<usize>,
}

/// What a gate starts with.
pub struct Given {
    pub control: UnixListener,
    pub listeners: Vec<OwnedFd>,
    pub held: Vec<Held>,
    pub hands: Hands,
    /// Where the kernel says what it has to say to clients and services, if there is to be a mirror.
    pub tun: Option<OwnedFd>,
}

impl Given {
    /// Takes the ports. Commands come in only after that, so that a second gate does not take them from the first one.
    pub fn new(config: &Config) -> Result<Self> {
        sys::settings()?;
        // Inside a copy, the gate speaks for the clients itself.
        let inside = config.inside.is_some();
        let tun = config.mirror.filter(|_| !inside).map(|_| once_free(|| shut(&config.listen, &config.services))).transpose()?;
        let ports = config.listen.iter().filter(|_| !inside);
        let listeners = ports.map(|(at, _)| once_free(|| sys::listen(*at, false))).collect::<Result<_>>()?;
        let _ = std::fs::remove_file(&config.control);
        let control = UnixListener::bind(&config.control)?;
        control.set_nonblocking(true)?;
        Ok(Self { control, listeners, held: Vec::new(), hands: Hands::Own, tun })
    }
}

/// Lets the kernel say nothing to clients and services but to the gate.
pub fn shut(listen: &[(Addr, u16)], services: &[(Addr, Addr)]) -> Result<OwnedFd> {
    let ports: Vec<Addr> = listen.iter().map(|(at, _)| *at).collect();
    let services: Vec<Addr> = services.iter().map(|(_, to)| *to).collect();
    tun::shut(&ports, &services)
}

/// Opens the sockets of the far side for the gate.
pub enum Hands {
    /// By itself: without a log there is nothing to go on from.
    Own,
    /// In the other process.
    Other(OwnedFd),
}

enum Ask {
    Accept(usize),
    Connect(Addr),
    LetGo(u64),
    /// Keep this one as well. It is a connection that was built again.
    Keep(u64),
}

impl Ask {
    fn words(&self) -> Words {
        match self {
            Ask::Accept(i) => [0, *i as u64, 0, 0],
            Ask::Connect(to) => [1, u32::from(to.ip).into(), to.port.into(), 0],
            Ask::LetGo(cookie) => [2, *cookie, 0, 0],
            Ask::Keep(cookie) => [3, *cookie, 0, 0],
        }
    }

    fn of([what, a, b, _]: Words) -> Self {
        match what {
            0 => Ask::Accept(a as usize),
            1 => Ask::Connect(Addr { ip: (a as u32).into(), port: b as u16 }),
            2 => Ask::LetGo(a),
            _ => Ask::Keep(a),
        }
    }
}

/// The answers to the first two.
const HERE: u64 = 0;
const NOBODY: u64 = 1;
const FAILED: u64 = 2;

type Opened = (OwnedFd, u64);

impl Hands {
    /// Lets in whoever waits first at this listener.
    pub fn accept(&self, listeners: &[OwnedFd], i: usize) -> Result<Option<Opened>> {
        match self {
            Hands::Own => sys::accept(listeners[i].as_raw_fd())?.map(|(fd, _)| known(fd)).transpose(),
            Hands::Other(line) => ask(line, &Ask::Accept(i)),
        }
    }

    pub fn connect(&self, to: Addr) -> Result<Opened> {
        match self {
            Hands::Own => known(sys::connect(to, false, None)?),
            Hands::Other(line) => ask(line, &Ask::Connect(to))?.ok_or(ErrorKind::NotConnected.into()),
        }
    }

    pub fn keep(&self, fd: &OwnedFd, cookie: u64) -> Result<()> {
        match self {
            Hands::Own => Ok(()),
            Hands::Other(line) => sys::tell(line, &Ask::Keep(cookie).words(), Some(fd.as_raw_fd())),
        }
    }

    /// The connection is over. It ends for the other side once the gate has closed it as well.
    pub fn let_go(&self, cookie: u64) -> Result<()> {
        match self {
            Hands::Own => Ok(()),
            Hands::Other(line) => sys::tell(line, &Ask::LetGo(cookie).words(), None),
        }
    }
}

fn known(fd: OwnedFd) -> Result<Opened> {
    let cookie = sys::cookie(fd.as_raw_fd())?;
    Ok((fd, cookie))
}

fn ask(line: &OwnedFd, what: &Ask) -> Result<Option<Opened>> {
    sys::tell(line, &what.words(), None)?;
    match sys::listen_to(line)?.ok_or(ErrorKind::BrokenPipe)? {
        ([HERE, cookie, ..], Some(fd)) => Ok(Some((fd, cookie))),
        // There was no descriptor left for it here.
        ([HERE, cookie, ..], None) => {
            sys::tell(line, &Ask::LetGo(cookie).words(), None)?;
            Err(Error::from_raw_os_error(libc::EMFILE))
        }
        ([NOBODY, ..], _) => Ok(None),
        ([_, code, ..], _) => Err(Error::from_raw_os_error(code as i32)),
    }
}

/// How long the other process of a gate that was killed just now may take to go as well.
const LEAVES: Duration = Duration::from_secs(1);

fn once_free<T>(take: impl Fn() -> Result<T>) -> Result<T> {
    let began = Instant::now();
    loop {
        match take() {
            Err(e) if matches!(e.raw_os_error(), Some(libc::EADDRINUSE | libc::EWOULDBLOCK | libc::EBUSY)) && began.elapsed() < LEAVES => {
                std::thread::sleep(Duration::from_millis(5));
            }
            result => return result,
        }
    }
}

/// A gate that died this soon did not get to work.
const SOON: Duration = Duration::from_secs(1);

/// After so many of them in a row it is most likely the log or a connection that it dies of, and the next one would too.
const MOST: u32 = 10;

/// What it could not do may be possible a while later, and the longer that is, the more likely.
const LATER: Duration = Duration::from_millis(100);

/// Runs the gate, and starts it again from its log whenever it dies.
pub fn run(mut config: Config) -> std::result::Result<(), String> {
    let failed = |e: Error| format!("twincut-gate: {e}");
    let Some(log) = config.log.clone() else {
        let given = Given::new(&config).map_err(failed)?;
        return Gate::new(config, given).and_then(|mut gate| gate.run()).map_err(failed);
    };
    // Two gates must never write to one log. Both processes of a gate have this open until they are gone.
    let taken = std::fs::File::create(log.with_extension("lock")).map_err(failed)?;
    once_free(|| sys::take(&taken)).map_err(|e| format!("twincut-gate: {}: another gate writes it: {e}", log.display()))?;
    let Given { control, listeners, mut held, tun, .. } = Given::new(&config).map_err(failed)?;
    if config.resume {
        if !fetch(&log, config.mirror.flatten(), config.key.as_ref(), config.sync).map_err(failed)? {
            go_on_without(&mut config, &log).map_err(failed)?;
        }
    } else {
        // A gate that dies before it wrote anything would find what another one left here.
        let _ = std::fs::remove_file(&log);
        if let Some(file) = &config.met {
            held = met::take(&config, &log, file).map_err(failed)?;
            config.resume = true;
        }
    }
    mirror::boot().and_then(|boot| std::fs::write(log.with_extension("boot"), boot)).map_err(failed)?;
    // When memory runs out, the gate is what takes much of it.
    let _ = std::fs::write("/proc/self/oom_score_adj", "-1000");
    let mut soon = 0;
    loop {
        let began = Instant::now();
        let (line, its) = sys::line().map_err(failed)?;
        let Some(pid) = sys::fork_with_us().map_err(failed)? else {
            drop(line);
            let _ = std::fs::write("/proc/self/oom_score_adj", "0");
            let given = Given { control, listeners, held, hands: Hands::Other(its), tun };
            let result = Gate::new(config, given).and_then(|mut gate| gate.run());
            if let Err(e) = &result {
                eprintln!("{}", failed(Error::other(e.to_string())));
            }
            std::process::exit(result.is_err().into());
        };
        drop(its);
        serve(&line, &listeners, &mut held, tun.is_some()).map_err(failed)?;
        let ended = sys::wait_for(pid).map_err(failed)?;
        if ended == Some(0) {
            return Ok(());
        }
        soon = if began.elapsed() < SOON { soon + 1 } else { 0 };
        if soon == MOST {
            return Err(format!("twincut-gate: it died {MOST} times in a row"));
        }
        if ended.is_some() {
            // It has said why it cannot go on. The next one may be able to, and until then everybody is still connected.
            std::thread::sleep(LATER * soon);
        }
        config.resume = log.exists();
    }
}

/// Finds the log to go on from. The one here has everything, unless this machine itself was lost since: then its end may
/// be missing, unless nothing ever left before the disk had it. A mirror has all of it. A gate on another machine finds
/// none here, and `mirror` says where it is. Says whether there is a log now that has everything.
fn fetch(log: &Path, mirror: Option<Addr>, key: Option<&Key>, synced: bool) -> Result<bool> {
    let (boot, written) = (mirror::boot()?, log.with_extension("boot"));
    if log.exists() && std::fs::read_to_string(&written).is_ok_and(|at| at == boot) {
        return Ok(true);
    }
    let (mut from, mut whole) = (mirror, true);
    if log.exists() {
        // It may have another mirror by now than it began with, or none.
        from = None;
        whole = journal::salvage(log, |e| {
            if let Entry::Mirror { at } = e {
                from = at.map(|(at, ..)| at);
            }
        })?;
    }
    if let Some(at) = from {
        // It has all that anyone was told, and the gate before this one can tell nobody anything more.
        let key = key.ok_or_else(|| Error::other(mirror::NO_KEY))?;
        let gate = mirror::take_over(at, key, log)?;
        journal::append(log, Entry::Mirror { at: Some((at, gate, true)) })?;
        return Ok(true);
    }
    Ok(synced && whole && log.exists())
}

/// A copy made from a log without its end could say again what was said otherwise, and nobody would notice. But the
/// machine has everything, if it is still there. So a new log begins in front of that one. All connections are gone.
fn go_on_without(config: &mut Config, log: &Path) -> Result<()> {
    eprintln!("twincut-gate: this machine started again, and some of the log may be gone with that: a new one begins");
    std::fs::remove_file(log).or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) })?;
    let standing = standing::read(log);
    if let Some((at, _)) = standing {
        config.machine = at;
    }
    config.short = Some(standing.map(|(_, kernel)| kernel));
    config.resume = false;
    config.mirror = config.mirror.map(|_| None);
    Ok(())
}

/// Does what the gate asks, until it is gone.
fn serve(line: &OwnedFd, listeners: &[OwnedFd], held: &mut Vec<Held>, shut: bool) -> Result<()> {
    while let Some((words, brings)) = sys::listen_to(line)? {
        let (opened, at) = match Ask::of(words) {
            Ask::Accept(i) => (Hands::Own.accept(listeners, i), Some(i)),
            Ask::Connect(to) if shut => (sys::connect_past(to).and_then(known).map(Some), None),
            Ask::Connect(to) => (Hands::Own.connect(to).map(Some), None),
            Ask::Keep(cookie) => {
                held.extend(brings.map(|fd| Held { fd, cookie, at: None }));
                continue;
            }
            Ask::LetGo(cookie) => {
                if let Some(i) = held.iter().rposition(|h| h.cookie == cookie) {
                    held.remove(i);
                }
                continue;
            }
        };
        let (answer, fd): (Words, Option<RawFd>) = match opened {
            Ok(Some((fd, cookie))) => {
                let raw = fd.as_raw_fd();
                if shut {
                    // If this process dies as well, nobody hears that, and the next one builds the connection again.
                    // So its socket must not stay in the kernel to go on with goodbyes.
                    sys::reset_on_close(raw);
                }
                held.push(Held { fd, cookie, at });
                ([HERE, cookie, 0, 0], Some(raw))
            }
            Ok(None) => ([NOBODY, 0, 0, 0], None),
            Err(e) => ([FAILED, e.raw_os_error().unwrap_or(libc::EIO) as u64, 0, 0], None),
        };
        // If the gate is gone, the next one finds it here.
        if sys::tell(line, &answer, fd).is_err() {
            break;
        }
    }
    Ok(())
}
