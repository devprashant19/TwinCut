//! The gate's sockets. It carries out what [`Core`] decides and tells it what happened.

use self::unread::Mark;
use crate::acks::Acks;
use crate::control::{self, Command};
use crate::core::{Action, Answer, Core, Cover, Excuse, Id, Near, Side, State, To, Turns};
use crate::hold::{Given, Hands};
use crate::journal::{Entry, Journal, Sink};
use crate::key::Key;
use crate::past::{self, EndsAt, Past};
use crate::pulse::{Pulse, Verdict};
use crate::standing::Standing;
use crate::sys::{self, Addr, Ends, Poll, Prober};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::ErrorKind;
use std::net::Ipv4Addr;
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::time::{Duration, Instant};

mod far;
mod hush;
mod mirror;
mod scene;
mod second;
mod seek;
mod still;
mod unread;
pub use far::Known;
use second::{Beside, moved};

pub struct Config {
    pub machine: Ipv4Addr,
    /// Ports that clients connect to, and the machine's port behind each.
    pub listen: Vec<(Addr, u16)>,
    /// Ports that the machine connects to, and the service behind each.
    pub services: Vec<(Addr, Addr)>,
    pub turns: Turns,
    pub excuses: Vec<Excuse>,
    /// What has to be in a point before it leaves.
    pub covers: Vec<Cover>,
    pub control: PathBuf,
    pub log: Option<PathBuf>,
    pub sync: bool,
    /// The machine that has to have the log as well before anything leaves.
    pub mirror: Option<Option<Addr>>,
    /// What only that one and this gate know.
    pub key: Option<Key>,
    pub resume: bool,
    /// The connections that a machine had before there was a gate, for one that has no log yet.
    pub met: Option<PathBuf>,
    /// How long a restored machine may take to answer the probe, in milliseconds.
    pub probe_timeout: u64,
    pub stall: u64,
    /// How long a client or service may be gone without a word, in seconds.
    pub silence: u32,
    /// How many bytes the log may hold for the points.
    pub limit: u64,
    /// The end of the log was lost, and a new one begins in front of the machine that has this kernel. If nobody knows
    /// which machine had everything, none is trusted.
    pub short: Option<Option<[u32; 2]>>,
    /// This runs inside a copy of the machine and speaks for all others, from this address: see [`Gate::play`].
    pub inside: Option<Ipv4Addr>,
}

impl Config {
    /// The machine's own ports that clients get to.
    fn ports(&self) -> Vec<u16> {
        self.listen.iter().map(|(_, port)| *port).collect()
    }
}

struct Sock {
    fd: OwnedFd,
    /// By what the process that holds the sockets knows this one, if it does.
    cookie: u64,
    out: VecDeque<u8>,
    connecting: bool,
    end_after: bool,
    /// Our end needs no segment any more: it went out before the point was taken.
    end_known: bool,
    reading: bool,
    /// Whoever gets what this one says does not keep up.
    paused: bool,
    /// The other side has ended, and that was reported.
    ended: bool,
    /// Nothing is taken from it while a point is taken: see [`hush`].
    hushed: bool,
    /// Actions for this socket that wait for the disk.
    held: usize,
    /// And the bytes in them.
    held_bytes: usize,
}

/// How many bytes the action sends to a client or a service.
fn said(action: &Action) -> usize {
    if let Action::SendFar(_, bytes) = action { bytes.len() } else { 0 }
}

impl Sock {
    fn new(fd: OwnedFd, connecting: bool) -> Self {
        Self::named(fd, connecting, 0)
    }

    fn named(fd: OwnedFd, connecting: bool, cookie: u64) -> Self {
        Self {
            fd,
            cookie,
            out: VecDeque::new(),
            connecting,
            end_after: false,
            end_known: false,
            reading: true,
            paused: false,
            ended: false,
            hushed: false,
            held: 0,
            held_bytes: 0,
        }
    }

    /// Writes what the kernel takes. An error is reported by the next read.
    fn flush(&mut self) {
        while !self.connecting && !self.out.is_empty() {
            match sys::write(self.fd.as_raw_fd(), self.out.as_slices().0) {
                Ok(n) => _ = self.out.drain(..n),
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        if self.end_after && self.out.is_empty() && !self.connecting {
            self.end_after = false;
            sys::end(self.fd.as_raw_fd());
        }
    }

    /// Whether it is time to stop reading from this one, or to go on, now that so much of what it said is
    /// still on its way.
    fn is_turned_by(&mut self, unread: usize) -> bool {
        let paused = unread > if self.paused { MOST_UNREAD / 2 } else { MOST_UNREAD };
        std::mem::replace(&mut self.paused, paused) != paused
    }

    fn events(&self) -> i32 {
        let read = if self.reading && !self.paused && !self.connecting { libc::EPOLLIN } else { 0 };
        let write = if self.connecting || !self.out.is_empty() { libc::EPOLLOUT } else { 0 };
        read | write
    }
}

const SILENT: &str = "the machine does not answer";
const ANOTHER: &str = "the machine started again and knows nothing of its connections";
const SHORT: &str =
    "the gate's own machine started again while the machine was being brought back, and the end of the log is gone with that";

/// A process that is killed loses its connections one by one, and the port it listens on maybe last.
/// So nobody hears of an end before there was no other for this long, or before the longer time went by.
const QUIET: Duration = Duration::from_millis(10);
const LONG: Duration = Duration::from_millis(100);

/// The look that a point waits for begins once all ends that were seen before it are written down.
const NOT_YET: u64 = u64::MAX;

const NEAR: u64 = 1 << 56;
const FAR: u64 = 2 << 56;
const LISTEN: u64 = 3 << 56;
const SERVICE: u64 = 4 << 56;
const CONTROL: u64 = 5 << 56;
const PROBE: u64 = 6 << 56;
const PULSE: u64 = 7 << 56;
const DISK: u64 = 8 << 56;
const REWRITE: u64 = 9 << 56;
const NEAR_2: u64 = 10 << 56;
const PROBE_2: u64 = 11 << 56;
const PULSE_2: u64 = 12 << 56;
const MIRROR: u64 = 13 << 56;
const ACKS: u64 = 14 << 56;
const SOUGHT: u64 = 15 << 56;
const CALMING: u64 = 16 << 56;
const KIND: u64 = 0xff << 56;

/// Whoever is this far behind stops the other side from writing to it.
const MOST_UNREAD: usize = 1 << 20;

/// How long a keeper is taken to be at work after it last said so.
const KEEPER: Duration = Duration::from_secs(3);

/// The longest that a point can be held for somebody at a time, in seconds.
const DAY: u64 = 86_400;

/// A point that nobody has said the end of for so long, with no keeper at work, never gets one.
const ORPHAN: Duration = Duration::from_secs(10);

/// Descriptors that clients cannot use up.
const SPARE: usize = 40;

/// How long nobody new is let in when there is no room.
const NO_ROOM: Duration = Duration::from_millis(50);

/// How long a connection to the machine may take before the gate looks whether it was turned away.
const KNOCK: Duration = Duration::from_millis(20);

/// The connection that is about to be let in at one port. The next one waits until this one is up and
/// the machine was seen to be the same one after that. A machine whose backlog is full drops attempts to
/// connect, and with them the gate's looks. If several connections were not yet believed by then, the
/// machine could wait for a request on one of them, and the gate for the machine. It also means that a
/// copy accepts its connections in the same order as the machine did.
struct Knock {
    id: Id,
    since: Instant,
    /// A look that began after this attempt. If it is answered first, the attempt was dropped.
    look: Option<u64>,
    dropped: bool,
    /// It was refused or broke, and that only waits to be believed.
    broke: bool,
}

struct Probing {
    point: String,
    paced: bool,
    prober: Prober,
    ends: HashMap<Id, Ends>,
    /// Two answers each: a keepalive that crosses the probe states a number that is one too low.
    open: HashMap<(Addr, Addr), (Id, Vec<sys::Said>)>,
    answers: BTreeMap<Id, Answer>,
    windows: HashMap<Id, u16>,
    began: u64,
    again: u64,
}

impl Probing {
    fn new(point: String, paced: bool, ask: Vec<Id>, ends: HashMap<Id, Ends>, now: u64, us: Option<Ipv4Addr>) -> std::io::Result<Self> {
        let (mut open, mut answers) = (HashMap::new(), BTreeMap::new());
        for id in ask {
            match ends.get(&id) {
                Some(e) => _ = open.insert((e.them, e.us), (id, Vec::new())),
                None => _ = answers.insert(id, Answer::Unknown),
            }
        }
        Ok(Self { point, paced, prober: Prober::new(us)?, ends, open, answers, windows: HashMap::new(), began: now, again: 0 })
    }

    fn hear(&mut self, core: &Core) {
        while let Some(said) = self.prober.hear() {
            let Some((id, heard)) = self.open.get_mut(&(said.from, said.to)) else {
                continue;
            };
            let id = *id;
            // The machine that still lives may be done with it meanwhile.
            let Some(c) = core.conns.get(&id).filter(|_| !said.reset) else {
                self.answers.insert(id, Answer::Unknown);
                self.open.remove(&(said.from, said.to));
                continue;
            };
            let e = &self.ends[&id];
            heard.push(said);
            if heard.len() < 2 {
                let _ = self.prober.ask(e, c.input.end(), c.output.end());
                continue;
            }
            let read = heard.iter().map(|s| sys::distance(s.next_in, e.first_out, c.input.end())).max();
            let written = heard.iter().map(|s| sys::distance(s.next_out, e.first_in, c.output.end())).max();
            let (read, written) = (read.unwrap_or(0), written.unwrap_or(0));
            let at_least_0 = |n: i128| n.max(0) as u64;
            let holds = Answer::Holds { read: at_least_0(read), written: at_least_0(written) };
            self.answers.insert(id, if is_another(read, written, c.input.end()) { Answer::Unknown } else { holds });
            self.windows.insert(id, said.window);
            self.open.remove(&(said.from, said.to));
        }
    }

    /// Asks those again that have not answered. Says whether there is nothing left to wait for.
    fn is_over(&mut self, core: &Core, now: u64, timeout: u64) -> bool {
        self.open.retain(|_, (id, _)| core.conns.contains_key(id));
        if self.open.is_empty() || now > self.began + timeout {
            return true;
        }
        if now >= self.again {
            self.again = now + 100;
            for (id, _) in self.open.values() {
                let c = &core.conns[id];
                // Nobody may answer yet: the machine is still on its way up.
                let _ = self.prober.ask(&self.ends[id], c.input.end(), c.output.end());
            }
        }
        false
    }
}

/// Whether these numbers belong to another connection between the same two ports, which the kernel still remembers. Then
/// it knows nothing of the one that was asked for. That one begins at 0, or one before it, and the machine cannot have
/// read more of it than was sent, and its end.
fn is_another(read: i128, written: i128, sent: u64) -> bool {
    read < -1 || written < -1 || read > i128::from(sent) + 1
}

/// Something the machine did that a crash can fake. It counts once the machine was seen to be the
/// same one, in a look that began afterwards.
enum Claim {
    Connected(Ends),
    /// Without its ends if the machine broke it off at once.
    Opened(usize, OwnedFd, Option<Ends>),
    Ended,
    Broke,
}

#[derive(Default, Clone, Copy)]
pub struct Times {
    pub lost: u64,
    pub asked: u64,
    pub answered: u64,
    pub live: u64,
}

pub struct Gate {
    config: Config,
    /// Where the machine is now. A second machine that took over has another address than the first.
    machine: Ipv4Addr,
    /// Where nothing goes but what the gate itself says.
    guarded: HashSet<Ipv4Addr>,
    beside: Option<Beside>,
    /// Why there is no second machine any more.
    beside_why: Option<String>,
    core: Core,
    poll: Poll,
    near: HashMap<Id, Sock>,
    far: HashMap<Id, Sock>,
    ends: HashMap<Id, Ends>,
    ends_at: EndsAt,
    /// What was read from the far sides and is still in their sockets.
    heard: Vec<(Id, usize)>,
    /// Those that were sent something they may not have yet, and when that was looked at.
    sent: HashSet<Id>,
    looked: Instant,
    known: Known,
    hands: Hands,
    /// What the kernel says, if there is a mirror or was one, and whether it is heard yet.
    acks: Option<Acks>,
    open: bool,
    /// Those that a gate on another machine was connected to.
    seeking: Option<seek::Seeking>,
    /// Those that are over but for their last acknowledgement.
    going: HashMap<Id, Sock>,
    /// Answers that wait for the mirror.
    told: Vec<(u64, UnixStream)>,
    listeners: Vec<OwnedFd>,
    service_listeners: Vec<OwnedFd>,
    /// A copy that is not to hear from them before the gate has asked it.
    deaf_to: Option<Ipv4Addr>,
    /// Whether a point is taken, and the machine is not heard where its answers wait for one.
    hushed: bool,
    calming: Option<hush::Calming>,
    questions: u16,
    control: UnixListener,
    journal: Option<Journal>,
    /// Since when it stands still, because the log cannot be written.
    still: Option<Instant>,
    /// The log was written anew while a copy was tried without some request, and does not have that one.
    lacks: bool,
    probing: Option<Probing>,
    closing: HashSet<Id>,
    /// Those that break as soon as the machine's kernel was sent what comes before that.
    breaking: HashSet<Id>,
    /// What leaves once this much of the log is on the disk.
    held: VecDeque<(u64, Action)>,
    failed: Option<String>,
    /// Why the machine was given up, if someone asked for that.
    rewound: Option<String>,
    /// The request that was taken out of the log at the last loss, in words.
    cut: Option<String>,
    pulse: Pulse,
    claims: Vec<(u64, Id, Claim)>,
    /// Clients that the machine has yet to let in, and the one at the door of each port.
    queue: VecDeque<Id>,
    knocks: HashMap<u16, Knock>,
    /// Ends and breaks that wait for quiet, and when the first and the last of them came.
    leaving: Vec<(Id, Claim)>,
    left: (Instant, Instant),
    /// The machine was seen to listen.
    up: bool,
    /// Points that are ready. They count once the machine was seen to be the same one after that.
    marks: Vec<Mark>,
    /// Up to where the log has what the machine said and nobody has read yet.
    noted: HashMap<Id, u64>,
    keeper: Option<(String, Instant)>,
    /// Points that somebody needs, and until when.
    pins: HashMap<String, Instant>,
    /// What somebody wants of the keeper at work, with a number, and how the last such thing ended.
    asked: Option<(u64, String)>,
    did: Option<(u64, Option<String>)>,
    /// The machine is about to make way for the second one: since when, and until when that may take.
    changing: Option<(u64, u64)>,
    /// When the newest point was begun, and where the machine was then in what it says on each connection.
    begun: Instant,
    spin: Duration,
    stood: HashMap<Id, u64>,
    no_room: Option<Instant>,
    /// Why the machine may be lost. Nothing new that it does counts from here on.
    suspect: Option<String>,
    /// Not needed if nothing leaves before the disk has it.
    standing: Option<Standing>,
    times: Times,
    started: Instant,
    /// The time in the log when the gate was started.
    before: u64,
    kernel_known: bool,
    buffer: Vec<u8>,
}

impl Gate {
    pub fn new(config: Config, given: Given) -> std::io::Result<Self> {
        let from = config.log.as_ref().filter(|_| config.resume);
        let mut past = from.map_or(Ok(Past::new(config.turns)), |path| Past::read(path, config.turns))?;
        past.known.call(&mut past.core);
        Self::after(past, config, given)
    }

    /// Goes on from what an earlier one wrote down.
    pub fn after(past: Past, config: Config, given: Given) -> std::io::Result<Self> {
        let Given { control, listeners, held, hands, tun } = given;
        // Inside the copy nothing takes the way that this is about.
        if config.inside.is_none() {
            sys::guard(config.machine)?;
        }
        let Past { mut core, ends, ends_at, kernel, mut known } = past;
        let short = config.short.filter(|_| !config.resume);
        if known.mirror.is_none()
            && let Some(at) = config.mirror
        {
            known.mirror = Some(at.map(|at| crate::mirror::name().map(|gate| (at, gate, false))).transpose()?);
        }
        core.stall = config.stall;
        core.limit = config.limit;
        core.excuses.clone_from(&config.excuses);
        core.covers.clone_from(&config.covers);
        let poll = Poll::new()?;
        poll.watch(control.as_raw_fd(), CONTROL, libc::EPOLLIN)?;
        for (i, l) in listeners.iter().enumerate() {
            poll.watch(l.as_raw_fd(), LISTEN | i as u64, libc::EPOLLIN)?;
        }
        let mut pulse = Pulse::new(config.machine, &config.ports(), config.inside)?;
        if let Some(by) = kernel.or(short.flatten()) {
            pulse.recognise(by);
        }
        poll.watch(pulse.fd(), PULSE, libc::EPOLLIN)?;
        // An earlier gate may have left some of these behind.
        let had = ends.values().chain(ends_at.values().flat_map(HashMap::values)).map(|e| e.them.ip);
        let guarded = had.chain([config.machine]).filter(|_| config.inside.is_none()).collect();
        let mut gate = Self {
            before: core.now(),
            guarded,
            kernel_known: kernel.is_some(),
            core,
            poll,
            near: HashMap::new(),
            far: HashMap::new(),
            ends,
            ends_at,
            heard: Vec::new(),
            sent: HashSet::new(),
            looked: Instant::now(),
            known,
            hands,
            acks: tun.map(Acks::new).transpose()?,
            open: false,
            seeking: None,
            going: HashMap::new(),
            told: Vec::new(),
            listeners,
            service_listeners: Vec::new(),
            deaf_to: None,
            hushed: false,
            calming: None,
            questions: 0,
            control,
            journal: None,
            still: None,
            lacks: false,
            probing: None,
            closing: HashSet::new(),
            breaking: HashSet::new(),
            held: VecDeque::new(),
            failed: None,
            rewound: None,
            cut: None,
            pulse,
            claims: Vec::new(),
            queue: VecDeque::new(),
            knocks: HashMap::new(),
            leaving: Vec::new(),
            left: (Instant::now(), Instant::now()),
            up: false,
            marks: Vec::new(),
            noted: HashMap::new(),
            keeper: None,
            pins: HashMap::new(),
            asked: None,
            did: None,
            changing: None,
            begun: Instant::now(),
            spin: Duration::ZERO,
            stood: HashMap::new(),
            no_room: None,
            suspect: short.filter(Option::is_none).map(|_| SHORT.into()),
            standing: config.log.as_deref().filter(|_| config.inside.is_none() && !config.sync).map(Standing::new),
            times: Times::default(),
            started: Instant::now(),
            buffer: vec![0; 1 << 16],
            machine: config.machine,
            beside: None,
            beside_why: None,
            config,
        };
        if let Some(path) = gate.config.log.clone().filter(|_| gate.config.inside.is_none()) {
            let journal = Journal::create(&path, gate.config.sync, |put| gate.snapshot(put))?;
            if let Some(bell) = journal.bell() {
                gate.poll.watch(bell, DISK, libc::EPOLLIN)?;
            }
            gate.journal = Some(journal);
        }
        if gate.core.state == State::Live {
            gate.open_services()?;
        }
        gate.first_mirror()?;
        gate.take_up(held)?;
        gate.carry_out()?;
        Ok(gate)
    }

    fn now(&self) -> u64 {
        self.before + self.still.unwrap_or_else(Instant::now).duration_since(self.started).as_millis() as u64
    }

    fn snapshot(&self, put: Sink) -> std::io::Result<()> {
        past::snapshot(&self.core, &self.ends, &self.ends_at, self.pulse.known(), put)?;
        self.known.ends.iter().try_for_each(|(id, (cookie, ends))| put(Entry::Far { id: *id, cookie: *cookie, ends: *ends }))?;
        self.snapshot_mirror(put)
    }

    fn open_services(&mut self) -> std::io::Result<()> {
        for (i, (at, _)) in self.config.services.iter().enumerate() {
            let fd = sys::listen(*at, true)?;
            self.poll.watch(fd.as_raw_fd(), SERVICE | i as u64, libc::EPOLLIN)?;
            self.service_listeners.push(fd);
            if self.deaf_to.is_some() {
                self.sift_listener(i)?;
            }
        }
        Ok(())
    }

    pub fn run(&mut self) -> std::io::Result<()> {
        // SAFETY: all zeroes is a valid epoll_event.
        let mut events: Vec<libc::epoll_event> = vec![unsafe { std::mem::zeroed() }; 256];
        while !self.round(&mut events)? {}
        Ok(())
    }

    /// Waits for whatever is next and deals with it. Says whether the gate should stop.
    fn round(&mut self, events: &mut [libc::epoll_event]) -> std::io::Result<bool> {
        if self.is_stuck() {
            return self.stand_still();
        }
        let now = self.now();
        let mut wait = self.core.next_tick().map_or(200, |at| at.saturating_sub(now).min(200));
        if self.probing.is_some() {
            wait = wait.min(20);
        }
        if !self.closing.is_empty() || !self.breaking.is_empty() {
            wait = wait.min(2);
        }
        if self.changing.is_some() || self.calming.is_some() {
            wait = wait.min(5);
        }
        if let Some(at) = self.quiet_at() {
            let left = at.saturating_duration_since(Instant::now());
            if left.is_zero() {
                for (id, how) in std::mem::take(&mut self.leaving) {
                    self.claim(id, how);
                }
                for m in self.marks.iter_mut().filter(|m| m.from == NOT_YET) {
                    m.from = self.pulse.look();
                }
            } else {
                wait = wait.min(left.as_millis() as u64 + 1);
            }
        }
        if self.core.state != State::Lost {
            self.pulse.beat();
            wait = wait.min(self.pulse.wait().as_millis() as u64 + 1);
        }
        if let Some(left) = self.knock_again() {
            wait = wait.min(left.as_millis() as u64 + 1);
        }
        if let Some(left) = self.tend_second() {
            wait = wait.min(left.as_millis() as u64);
        }
        if let Some(at) = self.no_room {
            if at.elapsed() > NO_ROOM {
                self.no_room = None;
                self.watch_listeners(libc::EPOLLIN);
            } else {
                wait = wait.min(NO_ROOM.as_millis() as u64);
            }
        }
        let n = self.poll.watchful(events, wait as i32, self.spin);
        let now = self.now();
        self.core.tick(now);
        let since = self.keeper.as_ref().map_or(self.begun, |(_, held)| self.begun.max(*held));
        if self.core.window_open() && since.elapsed() > ORPHAN {
            self.core.abandon();
        }
        for e in &events[..n] {
            let (token, what) = (e.u64, e.events as i32);
            match token & KIND {
                NEAR => self.near_event(token & !KIND, what),
                FAR => self.far_event(token & !KIND, what)?,
                LISTEN => self.accept_client((token & !KIND) as usize)?,
                SERVICE => self.accept_machine((token & !KIND) as usize),
                PROBE => self.hear(),
                PULSE => self.feel()?,
                DISK => self.let_go()?,
                NEAR_2 | PROBE_2 | PULSE_2 => self.second_event(token, what),
                MIRROR => self.tend_mirror()?,
                ACKS => self.pass_on()?,
                SOUGHT => self.hear_far()?,
                CALMING => self.calm_down()?,
                REWRITE => self.journal.iter_mut().for_each(Journal::end_rewrite),
                _ => {
                    if self.command()? {
                        return Ok(true);
                    }
                }
            }
            self.carry_out()?;
            if self.is_stuck() {
                // The others say it again.
                return Ok(false);
            }
        }
        let at_work = self.core.state == State::Replaying || (self.up && self.core.state == State::Live);
        if at_work && self.suspect.is_none() && (self.pulse.is_silent() || self.second_outlives()) {
            self.doubt(SILENT.into());
        }
        self.change_over()?;
        self.core.pause(self.suspect.is_some() || self.pulse.is_late() || self.changing.is_some());
        self.probe(now)?;
        self.finish_closing();
        self.finish_breaking();
        self.carry_out()?;
        if self.is_stuck() {
            return Ok(false);
        }
        self.tend_mirror()?;
        self.ask_far()?;
        self.look_far();
        if self.core.relieve() {
            self.tidy()?;
        }
        self.calm_down()?;
        self.give_up_marks();
        self.stand();
        self.listen_again();
        Ok(false)
    }

    // --- Events ---

    /// Whoever waits is let in as soon as there is room again.
    fn wait_for_room(&mut self) {
        self.no_room = Some(Instant::now());
        self.watch_listeners(0);
    }

    fn watch_listeners(&self, events: i32) {
        for (kind, listeners) in [(LISTEN, &self.listeners), (SERVICE, &self.service_listeners)] {
            for (i, l) in listeners.iter().enumerate() {
                let _ = self.poll.watch(l.as_raw_fd(), kind | i as u64, events);
            }
        }
    }

    fn accept_client(&mut self, i: usize) -> std::io::Result<()> {
        loop {
            // Each client needs a connection to the machine too, and the gate a few for itself.
            if (2 * self.far.len().max(self.near.len()) + SPARE) as u64 > sys::descriptors() {
                self.wait_for_room();
                return Ok(());
            }
            match self.hands.accept(&self.listeners, i) {
                Ok(Some((fd, cookie))) => self.let_in(i, fd, cookie)?,
                Ok(None) => return Ok(()),
                Err(_) => {
                    self.wait_for_room();
                    return Ok(());
                }
            }
        }
    }

    fn accept_machine(&mut self, i: usize) {
        while let Some(l) = self.service_listeners.get(i).map(|l| l.as_raw_fd()) {
            match sys::accept(l) {
                Ok(Some((fd, from))) if self.beside.as_ref().is_some_and(|b| b.at == from.ip) => {
                    self.sift_call(i, &fd, false);
                    self.second_calls(self.config.services[i].0.port, fd);
                }
                Ok(Some((fd, from))) if (from.ip == self.machine || self.config.inside.is_some()) && self.core.state != State::Lost => {
                    let ends = sys::ends(fd.as_raw_fd()).ok();
                    self.sift_call(i, &fd, self.hushed);
                    self.claim(0, Claim::Opened(i, fd, ends));
                }
                Ok(Some(_)) => {}
                Ok(None) => return,
                Err(_) => return self.wait_for_room(),
            }
        }
    }

    fn leave(&mut self, id: Id, how: Claim) {
        if matches!(how, Claim::Broke) {
            self.knocks.values_mut().filter(|k| k.id == id).for_each(|k| k.broke = true);
        }
        // The machine only answers the end that it was sent.
        if self.core.conns.get(&id).is_some_and(|c| c.sent_with_end() > c.fed) {
            return self.claim(id, how);
        }
        let now = Instant::now();
        self.left = (if self.leaving.is_empty() { now } else { self.left.0 }, now);
        self.leaving.push((id, how));
    }

    /// When the ends that wait may be looked into.
    fn quiet_at(&self) -> Option<Instant> {
        (!self.leaving.is_empty()).then(|| (self.left.1 + QUIET).min(self.left.0 + LONG))
    }

    fn claim(&mut self, id: Id, what: Claim) {
        self.claims.push((self.pulse.look(), id, what));
    }

    /// Looks whether the machine is still the one it was, and lets what it did count if so.
    fn feel(&mut self) -> std::io::Result<()> {
        while let Some((round, verdict)) = self.pulse.hear() {
            match verdict {
                Verdict::Another => self.doubt(ANOTHER.into()),
                Verdict::Closed(port) if self.up => self.doubt(format!("nothing listens on port {port} of the machine any more")),
                Verdict::Closed(_) => {}
                Verdict::Same if self.suspect.as_ref().is_some_and(|why| why != SILENT) && !self.passes() => {}
                Verdict::Same => {
                    self.suspect = None;
                    self.up = true;
                    self.know_kernel()?;
                    self.core.vouch();
                    self.knocks.values_mut().for_each(|k| k.dropped |= k.look.is_some_and(|look| look <= round));
                    let (sure, open) = std::mem::take(&mut self.claims).into_iter().partition(|(from, ..)| *from <= round);
                    self.claims = open;
                    self.accept(sure)?;
                    self.count_marks(round)?;
                }
            }
        }
        Ok(())
    }

    /// Without a point there is no way back. Then the machine is better than none as long as its kernel is the same, and
    /// a port at which nothing listens may be one whose program is just being started again.
    fn passes(&self) -> bool {
        self.suspect.as_ref().is_some_and(|why| why != ANOTHER && why != SHORT) && self.core.points.iter().all(|p| p.end.is_none())
    }

    /// Writes down whether the machine has everything. One that is suspect did when it was last heard.
    fn stand(&mut self) {
        let live = self.core.state == State::Live;
        if live && (!self.up || self.pulse.known().is_none()) {
            return;
        }
        if let Some(standing) = &mut self.standing {
            standing.set(self.pulse.known().filter(|_| live).map(|kernel| (self.machine, kernel)));
        }
    }

    /// Waits until the disk no longer says that the machine has everything. Another one hears nothing new before that.
    fn let_none_stand(&mut self) -> Result<(), String> {
        let Some(standing) = &mut self.standing else { return Ok(()) };
        standing.set(None);
        standing.settle().map_err(|e| format!("the gate cannot write down that the machine is gone: {e}"))
    }

    /// The machine may be lost. A copy that is lost before it caught up is no use to anyone.
    fn doubt(&mut self, why: String) {
        if self.core.state == State::Replaying { self.core.fall(why) } else { self.suspect = Some(why) }
    }

    /// Writes down by what the machine's kernel is known, so that a gate that is started again knows it too.
    fn know_kernel(&mut self) -> std::io::Result<()> {
        if self.kernel_known {
            return Ok(());
        }
        self.kernel_known = true;
        if let (Some(by), Some(j)) = (self.pulse.known(), &mut self.journal) {
            j.write(&[Entry::Kernel(by)]);
        }
        Ok(())
    }

    /// The machine was the same one after these points were ready, so they are points of it.
    fn count_marks(&mut self, round: u64) -> std::io::Result<()> {
        if self.marks.iter().any(|m| m.from <= round && !m.heard) {
            // Whoever had connected by then is let in now.
            self.hear_ends();
            let next = if self.leaving.is_empty() { self.pulse.look() } else { NOT_YET };
            self.marks.iter_mut().filter(|m| m.from <= round && !m.heard).for_each(|m| (m.from, m.heard) = (next, true));
        }
        for Mark { stream, name, .. } in self.marks.extract_if(.., |m| m.from <= round).collect::<Vec<_>>() {
            self.note_unread()?;
            if self.near.values().any(|s| sys::unread(s.fd.as_raw_fd()) > 0) {
                self.core.is_ahead(&name);
            }
            let said = self.stood_still();
            self.core.had_said(&name, said);
            let result = self.core.mark_end(&name);
            self.listen_again();
            if result.is_ok() {
                self.ends_at.insert(name, self.ends.clone());
                self.carry_out()?;
                if let Some(until) = self.journal.as_ref().filter(|j| j.mirror.is_some()).and_then(Journal::wait_for) {
                    self.told.push((until, stream));
                    continue;
                }
            }
            self.answer(&stream, result, true)?;
        }
        Ok(())
    }

    /// A point of a machine that may have been lost before it was taken may be one of an empty machine.
    fn give_up_marks(&mut self) {
        if self.suspect.is_none() && self.core.state == State::Live {
            return;
        }
        for Mark { stream, .. } in self.marks.drain(..) {
            control::answer(&stream, Err(self.suspect.clone().unwrap_or("the machine is not live".into())));
        }
    }

    fn accept(&mut self, claims: Vec<(u64, Id, Claim)>) -> std::io::Result<()> {
        for (_, id, claim) in claims {
            match claim {
                Claim::Opened(i, fd, ends) => {
                    let id = self.core.near_opened(self.config.services[i].0.port);
                    let Some(ends) = ends else {
                        self.core.near_broke(id);
                        self.carry_out()?;
                        continue;
                    };
                    self.know_ends(id, ends)?;
                    let hushed = self.hushed && self.core.is_hushed(id);
                    self.sift_call(i, &fd, hushed);
                    self.near.insert(id, Sock { hushed, ..Sock::new(fd, false) });
                    self.watch_near(id);
                }
                Claim::Connected(ends) => {
                    if let Some(s) = self.near.get_mut(&id) {
                        s.reading = true;
                        self.know_ends(id, ends)?;
                        self.core.near_connected(id);
                        self.watch_near(id);
                    }
                    self.let_next_in(id);
                }
                Claim::Ended => self.core.near_ended(id),
                Claim::Broke => {
                    self.core.near_broke(id);
                    self.let_next_in(id);
                }
            }
            self.carry_out()?;
        }
        Ok(())
    }

    fn know_ends(&mut self, id: Id, ends: Ends) -> std::io::Result<()> {
        self.ends.insert(id, ends);
        self.write_down()?;
        self.journal.iter_mut().for_each(|j| j.write(&[Entry::Ends { id, ends }]));
        Ok(())
    }

    // --- The machine's door ---

    /// Lets the first one in the queue of this port knock, if nobody does.
    fn knock(&mut self, port: u16) {
        let waits = |id: &Id| self.core.conns.get(id).is_some_and(|c| c.near == Near::Connecting && c.port == port);
        if !self.knocks.contains_key(&port)
            && !(self.hushed && self.is_covered(port))
            && let Some(id) = self.queue.iter().position(waits).and_then(|i| self.queue.remove(i))
        {
            self.connect_near(id, port);
        }
    }

    fn connect_near(&mut self, id: Id, port: u16) {
        self.claims.retain(|(_, of, _)| *of != id);
        self.knocks.insert(port, Knock { id, since: Instant::now(), look: None, dropped: false, broke: false });
        // Without a socket it is tried again soon.
        if let Ok(fd) = sys::connect(Addr { ip: self.machine, port }, true, self.config.inside) {
            self.near.insert(id, Sock::new(fd, true));
            if self.hushed && self.hush_one(id).is_err() {
                self.near.remove(&id);
                return;
            }
            self.watch_near(id);
        }
    }

    /// This one is in, or will never be.
    fn let_next_in(&mut self, id: Id) {
        if let Some(port) = self.knocks.iter().find(|(_, k)| k.id == id).map(|(port, _)| *port) {
            self.knocks.remove(&port);
            self.knock(port);
        }
    }

    /// Tries those again that were turned away. The kernel would do so only after a second, and then
    /// after two. Says when to look again.
    fn knock_again(&mut self) -> Option<Duration> {
        let (mut wait, mut again) = (None::<Duration>, Vec::new());
        for (port, k) in self.knocks.iter_mut().filter(|(_, k)| !k.broke) {
            let failed = match self.near.get(&k.id) {
                None => true,
                Some(s) if s.connecting => k.dropped,
                Some(_) => continue,
            };
            let left = KNOCK.saturating_sub(k.since.elapsed());
            if !left.is_zero() {
                wait = Some(wait.map_or(left, |w| w.min(left)));
            } else if failed {
                again.push((k.id, *port));
            } else {
                k.look.get_or_insert_with(|| self.pulse.look());
            }
        }
        for (id, port) in again {
            self.near.remove(&id);
            self.connect_near(id, port);
            wait = Some(KNOCK);
        }
        wait
    }

    fn near_event(&mut self, id: Id, what: i32) {
        let Some(s) = self.near.get_mut(&id) else {
            return;
        };
        let fd = s.fd.as_raw_fd();
        if s.connecting {
            if what & (libc::EPOLLOUT | libc::EPOLLERR | libc::EPOLLHUP) == 0 {
                return;
            }
            s.connecting = false;
            let ends = match sys::take_error(fd) {
                None => sys::ends(fd),
                Some(e) => Err(e),
            };
            match ends {
                Ok(ends) => {
                    s.reading = false;
                    self.claim(id, Claim::Connected(ends));
                }
                Err(e) => {
                    let broke = matches!(e.kind(), ErrorKind::ConnectionRefused | ErrorKind::ConnectionReset | ErrorKind::NotConnected);
                    self.near.remove(&id);
                    // Unless it has not begun to listen yet, or the way to it is gone. Then it is tried again.
                    if broke && (self.up || e.kind() != ErrorKind::ConnectionRefused) {
                        self.leave(id, Claim::Broke);
                    }
                }
            }
            return self.watch_near(id);
        }
        if what & libc::EPOLLOUT != 0 {
            s.flush();
            self.pace_far(id);
        }
        let over = libc::EPOLLERR | libc::EPOLLHUP;
        match self.near.get(&id) {
            // Both directions have ended. The kernel would go on saying so, whether asked or not.
            Some(s) if s.ended && what & over == libc::EPOLLHUP => return self.poll.forget(fd),
            _ if what & (libc::EPOLLIN | over) != 0 => _ = self.read_near(id),
            _ => {}
        }
        self.watch_near(id);
    }

    /// Reads once. Says whether there may be more.
    fn read_near(&mut self, id: Id) -> bool {
        let Some(s) = self.near.get_mut(&id) else {
            return false;
        };
        match sys::read(s.fd.as_raw_fd(), &mut self.buffer) {
            Ok(0) => {
                s.reading = false;
                if !std::mem::replace(&mut s.ended, true) {
                    self.leave(id, Claim::Ended);
                }
                false
            }
            Ok(n) => {
                self.core.near_bytes(id, &self.buffer[..n]);
                self.pace_near(id);
                true
            }
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => false,
            Err(e) => {
                self.drop_near(id);
                self.closing.remove(&id);
                if matches!(e.kind(), ErrorKind::ConnectionReset | ErrorKind::BrokenPipe) {
                    self.leave(id, Claim::Broke);
                } else {
                    // The way to the machine is gone, not its end of the connection. Whoever watches
                    // the machine has to say whether it is lost.
                    self.doubt(e.to_string());
                }
                false
            }
        }
    }

    fn far_event(&mut self, id: Id, what: i32) -> std::io::Result<()> {
        let Some(s) = self.far.get_mut(&id) else {
            return Ok(());
        };
        if s.connecting {
            if what & (libc::EPOLLOUT | libc::EPOLLERR | libc::EPOLLHUP) == 0 {
                return Ok(());
            }
            s.connecting = false;
            if sys::take_error(s.fd.as_raw_fd()).is_some() {
                self.drop_far(id);
                self.core.far_broke(id);
                return Ok(());
            }
            self.know_far(id)?;
            self.core.far_connected(id);
            self.watch_far(id);
            return Ok(());
        }
        let over = libc::EPOLLERR | libc::EPOLLHUP;
        if what & over == libc::EPOLLHUP && !s.reading && !s.ended {
            // Both directions are over, and its last words are still in the socket: it waits for its turn with them. The
            // kernel would go on saying so until then.
            self.poll.forget(s.fd.as_raw_fd());
            return Ok(());
        }
        if what & over != 0 && !s.reading {
            // Both directions are over, or it broke off after its end.
            self.drop_far(id);
            self.core.far_broke(id);
            return Ok(());
        }
        if what & libc::EPOLLOUT != 0 {
            s.flush();
            self.after_far_flush(id);
        }
        if what & (libc::EPOLLIN | over) != 0
            && let Some(s) = self.far.get_mut(&id)
        {
            s.reading = false;
            self.core.far_ready(id);
        }
        self.watch_far(id);
        Ok(())
    }

    fn read_far(&mut self, id: Id) {
        let Some(s) = self.far.get_mut(&id) else {
            return self.core.far_silent(id);
        };
        // It stays in the socket until it is in the log.
        match sys::peek(s.fd.as_raw_fd(), &mut self.buffer) {
            Ok(0) => {
                s.ended = true;
                self.core.far_ended(id);
                self.close_far_if_over(id);
            }
            Ok(n) => {
                s.reading = true;
                self.core.far_bytes(id, &self.buffer[..n]);
                self.heard.push((id, n));
            }
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {
                s.reading = true;
                self.core.far_silent(id);
            }
            Err(_) => {
                self.drop_far(id);
                self.core.far_broke(id);
            }
        }
        self.watch_far(id);
    }

    /// The machine may write again once a slow reader has caught up.
    fn after_far_flush(&mut self, id: Id) {
        self.pace_near(id);
        self.close_far_if_over(id);
    }

    /// Reads from the machine only while whoever gets that keeps up. It has to be asked again whenever
    /// that changes: once nothing is left to send, no event would come any more to say so.
    fn pace_near(&mut self, id: Id) {
        // What a copy says again is only compared, so it does not matter who is behind with it.
        let behind = self.far.get(&id).filter(|_| self.core.state == State::Live).map_or(0, |s| s.out.len() + s.held_bytes);
        let unread = behind + self.core.unbelieved(id) + self.core.unsent(id);
        if let Some(n) = self.near.get_mut(&id)
            && n.is_turned_by(unread)
        {
            self.watch_near(id);
        }
    }

    /// The same for what the machine is to get.
    fn pace_far(&mut self, id: Id) {
        let unread = self.near.get(&id).map_or(0, |s| s.out.len());
        if let Some(f) = self.far.get_mut(&id)
            && f.is_turned_by(unread)
        {
            self.watch_far(id);
        }
    }

    fn drop_near(&mut self, id: Id) -> Option<Sock> {
        let s = self.near.remove(&id);
        self.noted.remove(&id);
        self.pace_far(id);
        s
    }

    /// Nobody reads what the machine still says here, so it does not have to wait for that.
    fn drop_far(&mut self, id: Id) {
        if self.acks.is_some()
            && let Some(s) = self.far.remove(&id)
        {
            self.poll.forget(s.fd.as_raw_fd());
            self.going.insert(id, s);
            return self.pace_near(id);
        }
        self.drop_far_with(id, |_| ());
    }

    /// Whatever has to be done with the socket comes first: the last one to close it may be the other process.
    fn drop_far_with(&mut self, id: Id, first: impl FnOnce(RawFd)) {
        if let Some(s) = self.far.remove(&id) {
            first(s.fd.as_raw_fd());
            // The other one still has it open, so the kernel would go on telling of it.
            self.poll.forget(s.fd.as_raw_fd());
            // If the other process is gone, so is this one.
            let _ = self.hands.let_go(s.cookie);
            self.forget_far(id);
        }
        self.pace_near(id);
    }

    fn close_far_if_over(&mut self, id: Id) {
        let over = self.core.conns.get(&id).is_none_or(|c| c.in_end.is_some() && c.out_end.is_some());
        if over && self.far.get(&id).is_some_and(|s| s.out.is_empty() && !s.end_after && !s.reading && s.held == 0) {
            self.drop_far(id);
        }
    }

    fn watch_near(&mut self, id: Id) {
        if let Some(s) = self.near.get(&id) {
            let _ = self.poll.watch(s.fd.as_raw_fd(), NEAR | id, s.events());
        }
    }

    fn watch_far(&mut self, id: Id) {
        if let Some(s) = self.far.get(&id) {
            let _ = self.poll.watch(s.fd.as_raw_fd(), FAR | id, s.events());
        }
    }

    // --- Actions ---

    fn write_down(&mut self) -> std::io::Result<()> {
        let entries = self.core.take_entries();
        self.journal.iter_mut().for_each(|j| j.write(&entries));
        self.note_heard(&entries);
        if self.lacks && !self.core.is_trying() {
            // The request is back, or gone for good.
            self.lacks = false;
            if let Some(mut j) = self.journal.take() {
                j.rewrite(|put| self.snapshot_all(put));
                self.journal = Some(j);
            }
        }
        if !self.is_stuck() {
            self.take_heard();
        }
        Ok(())
    }

    /// First the log, then the deeds.
    fn carry_out(&mut self) -> std::io::Result<()> {
        loop {
            self.write_down()?;
            if self.is_stuck() {
                return Ok(());
            }
            if self.core.state == State::Live && self.times.live < self.times.answered {
                self.times.live = self.now();
                // What the copy said beyond the log is on its way now.
                self.near.keys().copied().collect::<Vec<_>>().into_iter().for_each(|id| self.pace_near(id));
            }
            let actions = self.core.take_actions();
            if actions.is_empty() {
                // One answer may let the next request in, and everybody waits for the machine. So it gets
                // that first, and then the client its answer.
                if self.hand_out(0) {
                    continue;
                }
                // And the second machine what the first one has answered.
                self.serve_second();
                return Ok(());
            }
            // What waits already goes first, also when the disk has just caught up.
            let wait_for = self.journal.as_ref().and_then(Journal::wait_for).or(self.held.back().map(|(until, _)| *until)).unwrap_or(0);
            for a in actions {
                match &a {
                    Action::SendFar(id, _) | Action::EndFar(id) | Action::ResetFar(id) | Action::ConnectFar(id) => {
                        let id = *id;
                        if let Some(s) = self.far.get_mut(&id) {
                            s.held += 1;
                            s.held_bytes += said(&a);
                        }
                        self.held.push_back((wait_for, a));
                        self.pace_near(id);
                    }
                    _ => self.do_one(a),
                }
            }
        }
    }

    /// The disk has caught up with some of the log, so what waited for that may leave.
    fn let_go(&mut self) -> std::io::Result<()> {
        let on_disk = self.journal.as_mut().map_or(u64::MAX, Journal::on_disk);
        self.hand_out(on_disk);
        for (_, stream) in self.told.extract_if(.., |(until, _)| *until <= on_disk).collect::<Vec<_>>() {
            self.answer(&stream, Ok(()), true)?;
        }
        Ok(())
    }

    /// Lets out what waited for no more than this. Says whether there was anything.
    fn hand_out(&mut self, on_disk: u64) -> bool {
        let waited = self.held.len();
        while self.held.front().is_some_and(|(until, _)| *until <= on_disk) {
            let (_, a) = self.held.pop_front().expect("just seen");
            if let Action::SendFar(id, _) | Action::EndFar(id) | Action::ResetFar(id) = &a
                && let Some(s) = self.far.get_mut(id)
            {
                s.held -= 1;
                s.held_bytes -= said(&a);
            }
            self.do_one(a);
        }
        self.held.len() < waited
    }

    fn do_one(&mut self, action: Action) {
        match action {
            Action::ConnectNear(id) => {
                self.queue.push_back(id);
                if let Some(port) = self.core.conns.get(&id).map(|c| c.port) {
                    self.knock(port);
                }
            }
            Action::SendNear(id, bytes) => {
                if let Some(s) = self.near.get_mut(&id) {
                    s.out.extend(bytes);
                    s.flush();
                    self.watch_near(id);
                    self.pace_far(id);
                }
            }
            Action::EndNear(id) => {
                if let Some(s) = self.near.get_mut(&id) {
                    s.end_after = true;
                    s.flush();
                }
            }
            Action::CloseNear(id) => _ = self.closing.insert(id),
            Action::ResetNear(id) => {
                self.breaking.insert(id);
                self.finish_breaking();
                self.queue.retain(|waits| *waits != id);
                self.let_next_in(id);
            }
            Action::DropNear(id) => {
                self.closing.remove(&id);
                if let Some(s) = self.drop_near(id) {
                    sys::vanish(s.fd);
                }
            }
            Action::ConnectFar(id) => {
                let Some(port) = self.core.conns.get(&id).map(|c| c.port) else {
                    return;
                };
                let to = self.config.services.iter().find(|(at, _)| at.port == port).map(|(_, to)| *to);
                match to.map(|to| self.hands.connect(to)) {
                    Some(Ok((fd, cookie))) => {
                        sys::keep_asking(fd.as_raw_fd(), self.config.silence);
                        self.far.insert(id, Sock::named(fd, true, cookie));
                        self.watch_far(id);
                    }
                    _ => self.core.far_broke(id),
                }
            }
            Action::ReadFar(id) => self.read_far(id),
            Action::SendFar(id, bytes) => {
                if let Some(s) = self.far.get_mut(&id) {
                    s.out.extend(bytes);
                    s.flush();
                    self.sent.insert(id);
                    self.watch_far(id);
                    self.pace_near(id);
                }
            }
            Action::EndFar(id) => {
                if let Some(s) = self.far.get_mut(&id) {
                    s.end_after = true;
                    s.flush();
                    self.close_far_if_over(id);
                }
            }
            Action::ResetFar(id) => {
                self.drop_far_with(id, sys::reset_on_close);
            }
        }
    }

    /// A reset takes with it what was not sent yet. The log says that the machine got that.
    fn finish_breaking(&mut self) {
        let sent = |s: &Sock| s.connecting || (s.out.is_empty() && sys::unsent(s.fd.as_raw_fd()) == 0);
        let done: Vec<Id> = self.breaking.iter().filter(|id| self.near.get(id).is_none_or(sent)).copied().collect();
        for id in done {
            self.breaking.remove(&id);
            if let Some(s) = self.drop_near(id) {
                sys::reset_on_close(s.fd.as_raw_fd());
            }
        }
    }

    /// A connection that ended both ways is over once the machine has acknowledged it all.
    fn finish_closing(&mut self) {
        let done: Vec<Id> = self
            .closing
            .iter()
            .filter(|id| self.near.get(id).is_none_or(|s| s.out.is_empty() && (s.end_known || sys::unacknowledged(s.fd.as_raw_fd()) == 0)))
            .copied()
            .collect();
        for id in done {
            self.closing.remove(&id);
            if let Some(s) = self.drop_near(id) {
                sys::vanish(s.fd);
            }
            self.core.near_closed(id);
            self.close_far_if_over(id);
        }
    }

    // --- Loss and return ---

    fn lose(&mut self) {
        // What the machine managed to say still counts.
        let ids: Vec<Id> = self.near.keys().copied().collect();
        for id in ids {
            while self.near.get(&id).is_some_and(|s| !s.connecting) && self.read_near(id) {}
        }
        self.core.lost();
        self.stand();
        self.clear_near();
    }

    /// Nothing is left here of the machine that was.
    fn clear_near(&mut self) {
        self.changing = None;
        self.core.hurry(false);
        self.probing = None;
        self.suspect = None;
        self.rewound = None;
        self.claims.clear();
        self.leaving.clear();
        self.queue.clear();
        self.knocks.clear();
        self.up = false;
        // The second machine may be calling just now.
        if self.beside.is_none() {
            self.service_listeners.clear();
        }
        self.cut = self.core.cut.first().map(|(id, begins)| {
            let from = self.far.get(id).and_then(|s| sys::name(s.fd.as_raw_fd(), true).ok()).map_or("a client".into(), |a| a.to_string());
            let more = self.core.cut.len() - 1;
            let more = if more > 0 { format!(", and {more} more") } else { String::new() };
            format!("the machine died each time it had the request from {from} that begins \"{}\"{more}", begins.escape_ascii())
        });
        self.noted.clear();
        self.closing.clear();
        for id in std::mem::take(&mut self.breaking) {
            if let Some(s) = self.drop_near(id) {
                sys::vanish(s.fd);
            }
        }
        self.times = Times { lost: self.now(), ..Times::default() };
    }

    fn begin_probe(&mut self, point: String, paced: bool, at: Option<Ipv4Addr>) -> Result<(), String> {
        let ask = self.core.to_ask(&point)?;
        self.leave_second("a copy from a point takes the place of the machine");
        let at = at.unwrap_or(self.config.machine);
        if self.config.inside.is_none() {
            self.guard(at).map_err(|e| e.to_string())?;
        }
        self.settle_at(at)?;
        let ends = moved(self.ends_at.get(&point).cloned().unwrap_or_default(), at);
        self.failed = None;
        self.let_none_stand()?;
        self.core.conns.keys().for_each(|id| _ = self.ends.remove(id));
        self.ends.extend(ends.iter().map(|(id, e)| (*id, *e)));
        self.write_ends()?;
        self.service_listeners.clear();
        self.deaf_to = None;
        let probing = Probing::new(point, paced, ask, ends, self.now(), self.config.inside).map_err(|e| e.to_string())?;
        self.poll.watch(probing.prober.fd(), PROBE, libc::EPOLLIN).map_err(|e| e.to_string())?;
        self.times.asked = probing.began;
        self.probing = Some(probing);
        self.unguard();
        Ok(())
    }

    fn guard(&mut self, at: Ipv4Addr) -> std::io::Result<()> {
        self.guarded.insert(at);
        sys::guard(at)
    }

    /// Lets go of each address that a machine had and has no more. Whoever gets it next may be a client.
    fn unguard(&mut self) {
        let (machine, second) = (self.machine, self.beside.as_ref().map(|b| b.at).or(self.deaf_to));
        self.guarded.extract_if(|at| *at != machine && Some(*at) != second).for_each(|at| _ = sys::unguard(at));
    }

    /// The machine is at this address from now on. It is known by the same numbers there.
    fn settle_at(&mut self, at: Ipv4Addr) -> Result<(), String> {
        if at == self.machine {
            return Ok(());
        }
        let known = self.pulse.known();
        let mut pulse = Pulse::new(at, &self.config.ports(), self.config.inside).map_err(|e| e.to_string())?;
        if let Some(by) = known {
            pulse.recognise(by);
        }
        self.poll.watch(pulse.fd(), PULSE, libc::EPOLLIN).map_err(|e| e.to_string())?;
        (self.pulse, self.machine) = (pulse, at);
        Ok(())
    }

    fn write_ends(&mut self) -> Result<(), String> {
        let Some(j) = &mut self.journal else { return Ok(()) };
        let known: Vec<Entry> = self.ends.iter().map(|(id, e)| Entry::Ends { id: *id, ends: *e }).collect();
        j.write(&known);
        Ok(())
    }

    fn hear(&mut self) {
        if let Some(p) = self.probing.as_mut() {
            p.hear(&self.core);
        }
    }

    fn probe(&mut self, now: u64) -> std::io::Result<()> {
        if self.probing.as_mut().is_none_or(|p| !p.is_over(&self.core, now, self.config.probe_timeout)) {
            return Ok(());
        }
        let p = self.probing.take().expect("just seen");
        self.times.answered = self.now();
        if let Err(why) = self.join(&p) {
            self.failed = Some(why);
        }
        Ok(())
    }

    /// Joins the copy to the connections it still holds, and lets the log run on.
    fn join(&mut self, p: &Probing) -> Result<(), String> {
        self.core.restored(&p.point, p.paced, &p.answers)?;
        let held: Vec<Id> = self.core.conns.iter().filter(|(_, c)| c.near == Near::Up).map(|(id, _)| *id).collect();
        for id in held {
            let c = &self.core.conns[&id];
            let window = p.windows.get(&id).copied().unwrap_or(1024);
            match sys::rebuild(&self.ends[&id], c.sent_with_end(), c.written, window) {
                Ok(fd) => {
                    let _ = p.prober.acknowledge(&self.ends[&id], c.sent_with_end(), c.written);
                    let mut s = Sock::new(fd, false);
                    s.end_known = c.sent_with_end() > c.fed;
                    self.near.insert(id, s);
                    self.watch_near(id);
                }
                Err(e) => {
                    self.lose();
                    return Err(format!("connection {id} could not be built again: {e}"));
                }
            }
        }
        self.look_at_copy();
        self.open_services().map_err(|e| e.to_string())?;
        self.core.go_on();
        Ok(())
    }

    /// A copy has the place of the machine now, and counts once its kernel was seen to be the same. One that started again by
    /// itself may have been heard until just now, and nothing of that is about the copy.
    fn look_at_copy(&mut self) {
        self.suspect = None;
        self.pulse.start_over();
        self.core.doubt();
    }

    // --- Control ---

    /// Answers one command. Says whether the gate should stop.
    fn command(&mut self) -> std::io::Result<bool> {
        let Ok((stream, _)) = self.control.accept() else {
            return Ok(false);
        };
        let command = control::read(&stream);
        if let Some(why) = self.cannot_yet(&command) {
            control::answer(&stream, Err(why));
            return Ok(false);
        }
        let quit = matches!(command, Ok(Command::Quit));
        if let Ok(Command::MarkBegin(name)) = command {
            self.want_point(name, stream)?;
            return Ok(false);
        }
        if let Ok(Command::MarkEnd(name)) = command {
            // The machine takes a service for connected before the gate has let it in.
            (0..self.service_listeners.len()).for_each(|i| self.accept_machine(i));
            // Whether it is a point of this machine shows only in a look that begins now.
            self.marks.push(Mark { from: self.pulse.look(), stream, name, heard: false });
            return Ok(false);
        }
        // A question changes nothing that the disk has to know, and comes often.
        let asks = matches!(command, Ok(Command::Status | Command::Hold(_) | Command::Release(_)));
        let result = command.and_then(|c| self.obey(c));
        self.answer(&stream, result, !asks && !(quit && self.is_stuck()))?;
        Ok(quit)
    }

    fn answer(&mut self, stream: &UnixStream, result: Result<(), String>, settled: bool) -> std::io::Result<()> {
        self.carry_out()?;
        // A point may be removed once the gate was told of a newer one, so the disk has to know that one.
        if settled && let Some(j) = &mut self.journal {
            j.settle();
            if j.stuck().is_some() && result.is_ok() {
                self.told.push((j.written(), stream.try_clone()?));
                return Ok(());
            }
        }
        control::answer(stream, result.map(|()| self.status()));
        Ok(())
    }

    /// The keeper that is at work, if there is one.
    fn keeper(&self) -> Option<&str> {
        self.keeper.as_ref().filter(|(_, since)| since.elapsed() < KEEPER).map(|(id, _)| id.as_str())
    }

    /// Makes `id` the keeper that is at work, or keeps it so. Says whether it is.
    fn hold(&mut self, id: String) -> bool {
        let free = self.keeper().is_none_or(|k| k == id);
        if free {
            self.keeper = Some((id, Instant::now()));
        }
        free
    }

    /// Nobody but the keeper that is at work decides over the machine. Without a name it is a person.
    fn let_work(&mut self, keeper: Option<String>) -> Result<(), String> {
        if keeper.is_none_or(|id| self.hold(id)) { Ok(()) } else { Err(format!("keeper {} is at work", self.keeper().unwrap_or_default())) }
    }

    fn rewind(&mut self, to: To, before: String) -> Result<(), String> {
        self.core.rewind(to)?;
        self.lose();
        self.rewound = Some(format!("it goes back to before {before}"));
        self.write_anew().map_err(|e| format!("the log: {e}"))
    }

    fn obey(&mut self, command: Command) -> Result<(), String> {
        match command {
            Command::Status | Command::Quit => Ok(()),
            Command::MarkBegin(_) | Command::MarkEnd(_) => unreachable!("it is answered later"),
            Command::Pin(name, seconds) => {
                if !self.core.points.iter().any(|p| p.name == name && p.end.is_some()) {
                    return Err(format!("there is no point {name}"));
                }
                self.pins.insert(name, Instant::now() + Duration::from_secs(seconds.min(DAY)));
                Ok(())
            }
            Command::Forget(name) if self.pins.get(&name).is_some_and(|until| *until > Instant::now()) => Ok(()),
            Command::Forget(name) => {
                if self.probing.as_ref().is_some_and(|p| p.point == name) {
                    return Err(format!("a copy of {name} is being asked"));
                }
                self.core.forget(&name)?;
                self.tidy().map_err(|e| format!("the log: {e}"))
            }
            Command::Mirror { at, keeper } => {
                self.let_work(keeper)?;
                self.mirror_to(at)
            }
            Command::Hold(id) => {
                self.hold(id);
                Ok(())
            }
            Command::Spin(us) => {
                self.spin = Duration::from_micros(us);
                Ok(())
            }
            Command::Release(id) => {
                self.keeper.take_if(|(k, _)| *k == id);
                Ok(())
            }
            Command::Lost(keeper) => {
                self.let_work(keeper)?;
                self.lose();
                Ok(())
            }
            Command::Rewind(text) => self.rewind(To::Before(&text), format!("\"{}\"", text.escape_ascii())),
            Command::RewindAt(place) => self.rewind(To::Place(place), format!("input {place}")),
            Command::Restored { point, paced, at, keeper } => {
                self.let_work(keeper)?;
                self.begin_probe(point, paced, at)
            }
            Command::Expect { at, keeper } => {
                self.let_work(keeper)?;
                self.expect(at)
            }
            Command::Follow { point, at, keeper } => {
                self.let_work(keeper)?;
                self.follow(point, at)
            }
            Command::TakeOver(keeper) => {
                self.let_work(keeper)?;
                self.lose();
                // With that all sockets of the first machine are gone.
                self.carry_out().map_err(|e| e.to_string())?;
                self.take_over()
            }
            Command::ChangeOver { within, keeper } => {
                self.let_work(keeper)?;
                self.make_way(within)
            }
            Command::Ask(what) => {
                if let Some((_, other)) = &self.asked {
                    return Err(format!("the keeper was asked for something else, and is not done: {other}"));
                }
                // No number is given twice, also not by the next gate.
                let number = self.now().max(self.did.as_ref().map_or(0, |(n, _)| n + 1));
                self.asked = Some((number, what));
                Ok(())
            }
            Command::Did { number, why, keeper } => {
                self.let_work(keeper)?;
                self.asked.take_if(|(n, _)| *n == number).ok_or(format!("nobody asked for {number}"))?;
                self.did = Some((number, why));
                Ok(())
            }
            Command::Leave(keeper) => {
                self.let_work(keeper)?;
                self.leave_second("nobody wants it any more");
                Ok(())
            }
        }
    }

    /// Puts a log in place of the old one that holds only what is still needed.
    fn write_anew(&mut self) -> std::io::Result<()> {
        self.core.take_entries();
        if let Some(mut j) = self.journal.take() {
            j.rewrite(|put| self.snapshot_all(put));
            self.journal = Some(j);
        }
        self.let_go()
    }

    /// After a point was given up: drops what was known for it, also on the disk if that is most of it.
    fn tidy(&mut self) -> std::io::Result<()> {
        self.ends_at.retain(|name, _| self.core.points.iter().any(|p| p.name == *name));
        for ends in self.ends_at.values_mut().chain([&mut self.ends]) {
            ends.retain(|id, _| self.core.conns.contains_key(id));
        }
        let held = self.core.held_bytes();
        if self.core.state != State::Live || self.journal.as_ref().is_none_or(|j| !j.is_stale(held)) {
            return Ok(());
        }
        self.write_down()?;
        let unread: Vec<Entry> = self.noted.keys().filter_map(|id| self.unread(*id, 0)).collect();
        let mut j = self.journal.take().expect("just seen");
        let bell = j.begin_rewrite(|put| {
            self.snapshot(put)?;
            unread.into_iter().try_for_each(put)
        });
        self.journal = Some(j);
        match bell {
            Ok(bell) => bell.map_or(Ok(()), |bell| self.poll.watch(bell, REWRITE, libc::EPOLLIN)),
            // The log is longer than it has to be, and complete.
            Err(e) => {
                eprintln!("the log cannot be made shorter: {e}");
                Ok(())
            }
        }
    }

    /// How long a segment takes to a copy that catches up, and back.
    fn far_off(&self) -> Option<u128> {
        let catches_up = self.core.state == State::Replaying && self.probing.is_none();
        self.pulse.round_trip().filter(|_| catches_up).map(|t| t.as_micros())
    }

    fn status(&self) -> String {
        let c = &self.core;
        let (state, why) = match (&c.state, &self.failed) {
            _ if self.probing.is_some() => ("probing", None),
            (State::Lost, Some(why)) => ("refused", Some(why.clone())),
            (State::Live, _) if self.suspect.is_some() => ("suspect", self.suspect.clone()),
            (State::Live, _) => ("live", None),
            (State::Lost, None) => ("lost", self.rewound.clone()),
            (State::Replaying, _) => ("replaying", None),
            (State::Refused(why), _) => ("refused", Some(why.clone())),
        };
        let why = why.map_or("null".into(), |w| control::quote(&w));
        let points: Vec<String> = c
            .points
            .iter()
            .map(|p| format!("{{\"name\":{},\"low\":{},\"ready\":{}}}", control::quote(&p.name), p.low, p.end.is_some()))
            .collect();
        let pinned = self.pins.iter().filter(|(_, until)| **until > Instant::now()).map(|(name, _)| control::quote(name));
        let pinned = pinned.collect::<Vec<_>>().join(",");
        let cut = self.cut.as_ref().map_or("null".into(), |w| control::quote(w));
        let asked = self.asked.as_ref().map_or("null".into(), |(n, what)| format!("{{\"number\":{n},\"what\":{}}}", control::quote(what)));
        let did = self.did.as_ref().map_or("null".into(), |(n, why)| {
            format!("{{\"number\":{n},\"why\":{}}}", why.as_ref().map_or("null".into(), |w| control::quote(w)))
        });
        let t = &self.times;
        let clients = c.conns.values().filter(|c| c.side == Side::Client && c.near != Near::Gone).count();
        format!(
            "{{\"state\":\"{state}\",\"why\":{why},\"passes\":{},\"connections\":{},\"clients\":{clients},\"most_at_once\":{},\"overtaken\":{},\"held\":{},\"behind\":{},\"log\":{{\"first\":{},\"cursor\":{},\"end\":{},\"bytes\":{},\"limit\":{},\"stuck\":{}}},\"points\":[{}],\"pinned\":[{pinned}],\"now\":{},\"machine\":\"{}\",\"second\":{},\"keeper\":{},\"mirror\":{},\"sought\":{},\"cut\":{cut},\"recovery\":{{\"fed_again\":{},\"compared\":{},\"excused\":{},\"probe_ms\":{},\"replay_ms\":{},\"down_ms\":{},\"round_trip_us\":{}}},\"asked\":{asked},\"did\":{did}}}",
            state == "suspect" && self.passes(),
            c.conns.len(),
            c.most_at_once(),
            c.overtaken,
            c.waits_for_point(),
            c.behind().map_or("null".into(), |ms| ms.to_string()),
            c.first(),
            c.cursor(),
            c.end(),
            c.held_bytes(),
            c.limit,
            self.stuck().map_or("null".into(), control::quote),
            points.join(","),
            self.now(),
            self.machine,
            self.second_status(),
            self.keeper().map_or("null".into(), control::quote),
            self.mirror_status(),
            self.sought(),
            c.counts.fed_again,
            c.counts.compared,
            c.counts.excused,
            t.answered.saturating_sub(t.asked),
            t.live.saturating_sub(t.answered),
            t.live.saturating_sub(t.lost),
            self.far_off().map_or("null".into(), |us| us.to_string()),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nobody_stays_paused_once_all_that_was_said_is_on_its_way() {
        let (one, _other) = UnixStream::pair().unwrap();
        let mut s = Sock::new(one.into(), false);
        let turns = [0, MOST_UNREAD, MOST_UNREAD + 1, MOST_UNREAD * 3 / 4, 0].map(|unread| (s.is_turned_by(unread), s.paused));
        assert_eq!(turns, [(false, false), (false, false), (true, true), (false, true), (true, false)]);
    }
}
