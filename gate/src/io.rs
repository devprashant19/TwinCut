//! The gate's sockets. It carries out what [`Core`] decides and tells it what happened.

use crate::control::{self, Command};
use crate::core::{Action, Answer, Core, Excuse, Id, Near, Side, State, Turns};
use crate::journal::{Entry, Journal};
use crate::pulse::{Pulse, Verdict};
use crate::sys::{self, Addr, Ends, Poll, Prober};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::ErrorKind;
use std::net::Ipv4Addr;
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::net::UnixListener;
use std::path::PathBuf;
use std::time::{Duration, Instant};

pub struct Config {
    pub machine: Ipv4Addr,
    /// Ports that clients connect to, and the machine's port behind each.
    pub listen: Vec<(Addr, u16)>,
    /// Ports that the machine connects to, and the service behind each.
    pub services: Vec<(Addr, Addr)>,
    pub turns: Turns,
    pub excuses: Vec<Excuse>,
    pub control: PathBuf,
    pub log: Option<PathBuf>,
    pub sync: bool,
    pub resume: bool,
    /// How long a restored machine may take to answer the probe, in milliseconds.
    pub probe_timeout: u64,
    pub stall: u64,
}

struct Sock {
    fd: OwnedFd,
    out: VecDeque<u8>,
    connecting: bool,
    end_after: bool,
    /// Our end needs no segment any more: it went out before the point was taken.
    end_known: bool,
    reading: bool,
    /// Actions for this socket that wait for the disk.
    held: usize,
}

impl Sock {
    fn new(fd: OwnedFd, connecting: bool) -> Self {
        Self { fd, out: VecDeque::new(), connecting, end_after: false, end_known: false, reading: true, held: 0 }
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

    fn events(&self) -> i32 {
        let read = if self.reading && !self.connecting { libc::EPOLLIN } else { 0 };
        let write = if self.connecting || !self.out.is_empty() { libc::EPOLLOUT } else { 0 };
        read | write
    }
}

const SILENT: &str = "the machine does not answer";

/// A process that is killed loses its connections one by one, and the port it listens on maybe last.
/// So nobody hears of an end before there was no other for this long, or before the longer time went by.
const QUIET: Duration = Duration::from_millis(10);
const LONG: Duration = Duration::from_millis(100);

const NEAR: u64 = 1 << 56;
const FAR: u64 = 2 << 56;
const LISTEN: u64 = 3 << 56;
const SERVICE: u64 = 4 << 56;
const CONTROL: u64 = 5 << 56;
const PROBE: u64 = 6 << 56;
const PULSE: u64 = 7 << 56;
const DISK: u64 = 8 << 56;
const KIND: u64 = 0xff << 56;

/// A client that reads this slowly stops the machine from writing to it.
const MOST_UNREAD: usize = 8 << 20;

struct Probing {
    point: String,
    paced: bool,
    prober: Prober,
    /// Two answers each: a keepalive that crosses the probe states a number that is one too low.
    open: HashMap<(Addr, Addr), (Id, Vec<sys::Said>)>,
    answers: BTreeMap<Id, Answer>,
    windows: HashMap<Id, u16>,
    began: u64,
    again: u64,
}

/// Something the machine did that a crash can fake. It counts once the machine was seen to be the
/// same one, in a look that began afterwards.
enum Claim {
    Connected(Ends),
    Opened(usize, OwnedFd, Ends),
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
    core: Core,
    poll: Poll,
    near: HashMap<Id, Sock>,
    far: HashMap<Id, Sock>,
    ends: HashMap<Id, Ends>,
    /// The ends as each point knows them. A replay from an older point opens some connections again,
    /// with other ports and numbers.
    ends_at: HashMap<String, HashMap<Id, Ends>>,
    listeners: Vec<OwnedFd>,
    service_listeners: Vec<OwnedFd>,
    control: UnixListener,
    journal: Option<Journal>,
    probing: Option<Probing>,
    closing: HashSet<Id>,
    /// What leaves once this much of the log is on the disk.
    held: VecDeque<(u64, Action)>,
    failed: Option<String>,
    /// The request that was taken out of the log at the last loss, in words.
    cut: Option<String>,
    pulse: Pulse,
    claims: Vec<(u64, Id, Claim)>,
    /// Ends and breaks that wait for quiet, and when the first and the last of them came.
    leaving: Vec<(Id, Claim)>,
    left: (Instant, Instant),
    /// The machine was seen to listen.
    up: bool,
    /// Why the machine may be lost. Nothing new that it does counts from here on.
    suspect: Option<String>,
    times: Times,
    started: Instant,
    buffer: Vec<u8>,
}

impl Gate {
    pub fn new(config: Config) -> std::io::Result<Self> {
        sys::settings()?;
        sys::guard(config.machine)?;
        let mut ends = HashMap::new();
        let mut ends_at = HashMap::new();
        let mut core = match &config.log {
            Some(path) if config.resume => {
                let entries = crate::journal::load(path)?;
                for e in &entries {
                    match e {
                        Entry::Ends { id, ends: e } => _ = ends.insert(*id, *e),
                        Entry::Point(p) if p.end.is_some() => _ = ends_at.insert(p.name.clone(), ends.clone()),
                        Entry::Forget { name } => _ = ends_at.remove(name),
                        _ => {}
                    }
                }
                Core::resume(config.turns, entries)
            }
            _ => Core::new(config.turns),
        };
        core.stall = config.stall;
        core.excuses.clone_from(&config.excuses);
        let _ = std::fs::remove_file(&config.control);
        let control = UnixListener::bind(&config.control)?;
        control.set_nonblocking(true)?;
        let poll = Poll::new()?;
        poll.watch(control.as_raw_fd(), CONTROL, libc::EPOLLIN)?;
        let mut listeners = Vec::new();
        for (i, (at, _)) in config.listen.iter().enumerate() {
            let fd = sys::listen(*at, false)?;
            poll.watch(fd.as_raw_fd(), LISTEN | i as u64, libc::EPOLLIN)?;
            listeners.push(fd);
        }
        let machine = Addr { ip: config.machine, port: config.listen[0].1 };
        let pulse = Pulse::new(machine)?;
        poll.watch(pulse.fd(), PULSE, libc::EPOLLIN)?;
        let mut gate = Self {
            core,
            poll,
            near: HashMap::new(),
            far: HashMap::new(),
            ends,
            ends_at,
            listeners,
            service_listeners: Vec::new(),
            control,
            journal: None,
            probing: None,
            closing: HashSet::new(),
            held: VecDeque::new(),
            failed: None,
            cut: None,
            pulse,
            claims: Vec::new(),
            leaving: Vec::new(),
            left: (Instant::now(), Instant::now()),
            up: false,
            suspect: None,
            times: Times::default(),
            started: Instant::now(),
            buffer: vec![0; 1 << 16],
            config,
        };
        if let Some(path) = gate.config.log.clone() {
            let entries = gate.snapshot();
            let journal = Journal::create(&path, gate.config.sync, &entries)?;
            if let Some(bell) = journal.bell() {
                gate.poll.watch(bell, DISK, libc::EPOLLIN)?;
            }
            gate.journal = Some(journal);
        }
        if gate.core.state == State::Live {
            gate.open_services()?;
        }
        Ok(gate)
    }

    fn now(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    fn snapshot(&self) -> Vec<Entry> {
        let (points, mut entries): (Vec<Entry>, Vec<Entry>) = self.core.snapshot().into_iter().partition(|e| matches!(e, Entry::Point(_)));
        let known = |ends: &HashMap<Id, Ends>| -> Vec<Entry> {
            ends.iter().filter(|(id, _)| self.core.conns.contains_key(id)).map(|(id, e)| Entry::Ends { id: *id, ends: *e }).collect()
        };
        for p in points {
            if let Entry::Point(p) = &p {
                entries.extend(self.ends_at.get(&p.name).map(known).unwrap_or_default());
            }
            entries.push(p);
        }
        entries.extend(known(&self.ends));
        entries
    }

    fn open_services(&mut self) -> std::io::Result<()> {
        for (i, (at, _)) in self.config.services.iter().enumerate() {
            let fd = sys::listen(*at, true)?;
            self.poll.watch(fd.as_raw_fd(), SERVICE | i as u64, libc::EPOLLIN)?;
            self.service_listeners.push(fd);
        }
        Ok(())
    }

    pub fn run(&mut self) -> std::io::Result<()> {
        // SAFETY: all zeroes is a valid epoll_event.
        let mut events: Vec<libc::epoll_event> = vec![unsafe { std::mem::zeroed() }; 256];
        loop {
            let now = self.now();
            let mut wait = self.core.next_tick().map_or(200, |at| at.saturating_sub(now).min(200));
            if self.probing.is_some() {
                wait = wait.min(20);
            }
            if !self.closing.is_empty() {
                wait = wait.min(2);
            }
            if let Some(at) = self.quiet_at() {
                let left = at.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    for (id, how) in std::mem::take(&mut self.leaving) {
                        self.claim(id, how);
                    }
                } else {
                    wait = wait.min(left.as_millis() as u64 + 1);
                }
            }
            if self.core.state != State::Lost {
                self.pulse.beat();
                wait = wait.min(self.pulse.wait().as_millis() as u64 + 1);
            }
            let n = self.poll.wait(&mut events, wait as i32);
            let now = self.now();
            self.core.tick(now);
            for e in &events[..n] {
                let (token, what) = (e.u64, e.events as i32);
                match token & KIND {
                    NEAR => self.near_event(token & !KIND, what),
                    FAR => self.far_event(token & !KIND, what),
                    LISTEN => self.accept_client((token & !KIND) as usize)?,
                    SERVICE => self.accept_machine((token & !KIND) as usize)?,
                    PROBE => self.hear(),
                    PULSE => self.feel()?,
                    DISK => self.let_go()?,
                    _ => {
                        if self.command()? {
                            return Ok(());
                        }
                    }
                }
                self.carry_out()?;
            }
            if self.up && self.suspect.is_none() && self.pulse.is_silent() {
                self.suspect = Some(SILENT.into());
            }
            self.probe(now)?;
            self.finish_closing();
            self.carry_out()?;
        }
    }

    // --- Events ---

    fn accept_client(&mut self, i: usize) -> std::io::Result<()> {
        while let Some((fd, _)) = sys::accept(self.listeners[i].as_raw_fd())? {
            let id = self.core.far_opened(self.config.listen[i].1);
            self.far.insert(id, Sock::new(fd, false));
            self.watch_far(id);
        }
        Ok(())
    }

    fn accept_machine(&mut self, i: usize) -> std::io::Result<()> {
        let Some(l) = self.service_listeners.get(i).map(|l| l.as_raw_fd()) else {
            return Ok(());
        };
        while let Some((fd, from)) = sys::accept(l)? {
            if from.ip != self.config.machine {
                continue;
            }
            let ends = sys::ends(fd.as_raw_fd())?;
            self.claim(0, Claim::Opened(i, fd, ends));
        }
        Ok(())
    }

    fn leave(&mut self, id: Id, how: Claim) {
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
                Verdict::Another => self.suspect = Some("the machine started again and knows nothing of its connections".into()),
                Verdict::Closed if self.up => self.suspect = Some("nothing listens in the machine any more".into()),
                Verdict::Closed => {}
                Verdict::Same if self.suspect.as_ref().is_some_and(|why| why != SILENT) => {}
                Verdict::Same => {
                    self.suspect = None;
                    self.up = true;
                    let (sure, open) = std::mem::take(&mut self.claims).into_iter().partition(|(from, ..)| *from <= round);
                    self.claims = open;
                    self.accept(sure)?;
                }
            }
        }
        Ok(())
    }

    fn accept(&mut self, claims: Vec<(u64, Id, Claim)>) -> std::io::Result<()> {
        for (_, id, claim) in claims {
            match claim {
                Claim::Opened(i, fd, ends) => {
                    let id = self.core.near_opened(self.config.services[i].0.port);
                    self.know_ends(id, ends)?;
                    self.near.insert(id, Sock::new(fd, false));
                    self.watch_near(id);
                }
                Claim::Connected(ends) => {
                    if let Some(s) = self.near.get_mut(&id) {
                        s.reading = true;
                        self.know_ends(id, ends)?;
                        self.core.near_connected(id);
                        self.watch_near(id);
                    }
                }
                Claim::Ended => self.core.near_ended(id),
                Claim::Broke => self.core.near_broke(id),
            }
            self.carry_out()?;
        }
        Ok(())
    }

    fn know_ends(&mut self, id: Id, ends: Ends) -> std::io::Result<()> {
        self.ends.insert(id, ends);
        self.write_down()?;
        self.journal.as_mut().map_or(Ok(()), |j| j.write(&[Entry::Ends { id, ends }]))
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
                    self.near.remove(&id);
                    match e.kind() {
                        // It has not begun to listen yet.
                        ErrorKind::ConnectionRefused if !self.up => self.core.near_unreachable(id),
                        ErrorKind::ConnectionRefused | ErrorKind::ConnectionReset => self.leave(id, Claim::Broke),
                        _ => self.core.near_unreachable(id),
                    }
                }
            }
            return self.watch_near(id);
        }
        if what & libc::EPOLLOUT != 0 {
            s.flush();
        }
        if what & (libc::EPOLLIN | libc::EPOLLERR | libc::EPOLLHUP) != 0 {
            self.read_near(id);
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
                self.leave(id, Claim::Ended);
                false
            }
            Ok(n) => {
                self.core.near_bytes(id, &self.buffer[..n]);
                true
            }
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => false,
            Err(e) => {
                self.near.remove(&id);
                self.closing.remove(&id);
                if matches!(e.kind(), ErrorKind::ConnectionReset | ErrorKind::BrokenPipe) {
                    self.leave(id, Claim::Broke);
                } else {
                    // The way to the machine is gone, not its end of the connection. Whoever watches
                    // the machine has to say whether it is lost.
                    self.suspect = Some(e.to_string());
                }
                false
            }
        }
    }

    fn far_event(&mut self, id: Id, what: i32) {
        let Some(s) = self.far.get_mut(&id) else {
            return;
        };
        if s.connecting {
            if what & (libc::EPOLLOUT | libc::EPOLLERR | libc::EPOLLHUP) == 0 {
                return;
            }
            s.connecting = false;
            if sys::take_error(s.fd.as_raw_fd()).is_some() {
                self.far.remove(&id);
                return self.core.far_broke(id);
            }
            self.core.far_connected(id);
            return self.watch_far(id);
        }
        if what & (libc::EPOLLERR | libc::EPOLLHUP) != 0 && !s.reading {
            // Both directions are over, or it broke off after its end.
            self.far.remove(&id);
            return self.core.far_broke(id);
        }
        if what & libc::EPOLLOUT != 0 {
            s.flush();
            self.after_far_flush(id);
        }
        if what & (libc::EPOLLIN | libc::EPOLLERR | libc::EPOLLHUP) != 0
            && let Some(s) = self.far.get_mut(&id)
        {
            s.reading = false;
            self.core.far_ready(id);
        }
        self.watch_far(id);
    }

    fn read_far(&mut self, id: Id) {
        let Some(s) = self.far.get_mut(&id) else {
            return self.core.far_silent(id);
        };
        match sys::read(s.fd.as_raw_fd(), &mut self.buffer) {
            Ok(0) => {
                self.core.far_ended(id);
                self.close_far_if_over(id);
            }
            Ok(n) => {
                s.reading = true;
                self.core.far_bytes(id, &self.buffer[..n]);
            }
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {
                s.reading = true;
                self.core.far_silent(id);
            }
            Err(_) => {
                self.far.remove(&id);
                self.core.far_broke(id);
            }
        }
        self.watch_far(id);
    }

    /// The machine may write again once a slow reader has caught up.
    fn after_far_flush(&mut self, id: Id) {
        let unread = self.far.get(&id).map_or(0, |s| s.out.len());
        if unread < MOST_UNREAD / 2
            && let Some(n) = self.near.get_mut(&id).filter(|n| !n.reading && self.core.conns.get(&id).is_some_and(|c| c.out_end.is_none()))
        {
            n.reading = true;
            self.watch_near(id);
        }
        self.close_far_if_over(id);
    }

    fn close_far_if_over(&mut self, id: Id) {
        let over = self.core.conns.get(&id).is_none_or(|c| c.in_end.is_some() && c.out_end.is_some());
        if over && self.far.get(&id).is_some_and(|s| s.out.is_empty() && !s.end_after && !s.reading && s.held == 0) {
            self.far.remove(&id);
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
        self.journal.as_mut().map_or(Ok(()), |j| j.write(&entries))
    }

    /// First the log, then the deeds.
    fn carry_out(&mut self) -> std::io::Result<()> {
        loop {
            self.write_down()?;
            let actions = self.core.take_actions();
            if actions.is_empty() {
                return Ok(());
            }
            let wait_for = self.journal.as_ref().and_then(Journal::wait_for);
            for a in actions {
                match (&a, wait_for) {
                    (Action::SendFar(id, _) | Action::EndFar(id) | Action::ResetFar(id) | Action::ConnectFar(id), Some(until)) => {
                        if let Some(s) = self.far.get_mut(id) {
                            s.held += 1;
                        }
                        self.held.push_back((until, a));
                    }
                    _ => self.do_one(a),
                }
            }
            if self.core.state == State::Live && self.times.live < self.times.answered {
                self.times.live = self.now();
            }
        }
    }

    /// The disk has caught up with some of the log, so what waited for that may leave.
    fn let_go(&mut self) -> std::io::Result<()> {
        let on_disk = self.journal.as_ref().map_or(Ok(u64::MAX), Journal::on_disk)?;
        while self.held.front().is_some_and(|(until, _)| *until <= on_disk) {
            let (_, a) = self.held.pop_front().expect("just seen");
            if let Action::SendFar(id, _) | Action::EndFar(id) | Action::ResetFar(id) = &a
                && let Some(s) = self.far.get_mut(id)
            {
                s.held -= 1;
            }
            self.do_one(a);
        }
        Ok(())
    }

    fn do_one(&mut self, action: Action) {
        match action {
            Action::ConnectNear(id) => {
                let port = self.core.conns.get(&id).map_or(0, |c| c.port);
                match sys::connect(Addr { ip: self.config.machine, port }, true) {
                    Ok(fd) => {
                        self.near.insert(id, Sock::new(fd, true));
                        self.watch_near(id);
                    }
                    Err(_) => self.core.near_unreachable(id),
                }
            }
            Action::SendNear(id, bytes) => {
                if let Some(s) = self.near.get_mut(&id) {
                    s.out.extend(bytes);
                    s.flush();
                    self.watch_near(id);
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
                if let Some(s) = self.near.remove(&id) {
                    sys::reset_on_close(s.fd.as_raw_fd());
                }
            }
            Action::DropNear(id) => {
                self.closing.remove(&id);
                if let Some(s) = self.near.remove(&id) {
                    sys::vanish(s.fd);
                }
            }
            Action::ConnectFar(id) => {
                let Some(port) = self.core.conns.get(&id).map(|c| c.port) else {
                    return;
                };
                let to = self.config.services.iter().find(|(at, _)| at.port == port).map(|(_, to)| *to);
                match to.map(|to| sys::connect(to, false)) {
                    Some(Ok(fd)) => {
                        self.far.insert(id, Sock::new(fd, true));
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
                    let full = s.out.len() > MOST_UNREAD;
                    self.watch_far(id);
                    if let Some(n) = self.near.get_mut(&id).filter(|_| full) {
                        n.reading = false;
                        self.watch_near(id);
                    }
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
                if let Some(s) = self.far.remove(&id) {
                    sys::reset_on_close(s.fd.as_raw_fd());
                }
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
            if let Some(s) = self.near.remove(&id) {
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
        self.probing = None;
        self.suspect = None;
        self.claims.clear();
        self.leaving.clear();
        self.up = false;
        self.service_listeners.clear();
        self.core.lost();
        self.cut = self.core.cut.as_ref().map(|(id, begins)| {
            let from = self.far.get(id).and_then(|s| sys::name(s.fd.as_raw_fd(), true).ok()).map_or("a client".into(), |a| a.to_string());
            format!("the machine died twice at the request from {from} that begins \"{}\"", begins.escape_ascii())
        });
        self.closing.clear();
        self.times = Times { lost: self.now(), ..Times::default() };
    }

    fn begin_probe(&mut self, point: String, paced: bool) -> Result<(), String> {
        let ask = self.core.to_ask(&point)?;
        let prober = Prober::new().map_err(|e| e.to_string())?;
        self.poll.watch(prober.fd(), PROBE, libc::EPOLLIN).map_err(|e| e.to_string())?;
        let (mut open, mut answers) = (HashMap::new(), BTreeMap::new());
        let ends = self.ends_at.get(&point).cloned().unwrap_or_default();
        for id in ask {
            match ends.get(&id) {
                Some(e) => _ = open.insert((e.them, e.us), (id, Vec::new())),
                None => _ = answers.insert(id, Answer::Unknown),
            }
        }
        self.failed = None;
        self.core.conns.keys().for_each(|id| _ = self.ends.remove(id));
        self.ends.extend(ends);
        self.service_listeners.clear();
        let now = self.now();
        self.times.asked = now;
        self.probing = Some(Probing { point, paced, prober, open, answers, windows: HashMap::new(), began: now, again: 0 });
        Ok(())
    }

    fn hear(&mut self) {
        let Some(p) = self.probing.as_mut() else {
            return;
        };
        while let Some(said) = p.prober.hear() {
            let Some((id, heard)) = p.open.get_mut(&(said.from, said.to)) else {
                continue;
            };
            let id = *id;
            if said.reset {
                p.answers.insert(id, Answer::Unknown);
                p.open.remove(&(said.from, said.to));
                continue;
            }
            heard.push(said);
            if heard.len() < 2 {
                let c = &self.core.conns[&id];
                let _ = p.prober.ask(&self.ends[&id], c.input.end(), c.output.end());
                continue;
            }
            let (c, e) = (&self.core.conns[&id], &self.ends[&id]);
            let read = heard.iter().map(|s| sys::distance(s.next_in, e.first_out, c.input.end())).max();
            let written = heard.iter().map(|s| sys::distance(s.next_out, e.first_in, c.output.end())).max();
            let at_least_0 = |n: Option<i128>| n.unwrap_or(0).max(0) as u64;
            p.answers.insert(id, Answer::Holds { read: at_least_0(read), written: at_least_0(written) });
            p.windows.insert(id, said.window);
            p.open.remove(&(said.from, said.to));
        }
    }

    fn probe(&mut self, now: u64) -> std::io::Result<()> {
        let Some(p) = self.probing.as_mut() else {
            return Ok(());
        };
        let late = now > p.began + self.config.probe_timeout;
        if !p.open.is_empty() && !late {
            if now >= p.again {
                p.again = now + 100;
                for (id, _) in p.open.values() {
                    let c = &self.core.conns[id];
                    // Nobody may answer yet: the machine is still on its way up.
                    let _ = p.prober.ask(&self.ends[id], c.input.end(), c.output.end());
                }
            }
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
        self.pulse.forget();
        self.open_services().map_err(|e| e.to_string())?;
        self.core.go_on();
        Ok(())
    }

    // --- Control ---

    /// Answers one command. Says whether the gate should stop.
    fn command(&mut self) -> std::io::Result<bool> {
        let Ok((stream, _)) = self.control.accept() else {
            return Ok(false);
        };
        let command = control::read(&stream);
        let quit = matches!(command, Ok(Command::Quit));
        let result = command.and_then(|c| self.obey(c));
        self.carry_out()?;
        // A point may be removed once the gate was told of a newer one, so the disk has to know that one.
        self.journal.as_ref().map_or(Ok(()), Journal::settle)?;
        control::answer(&stream, result.map(|()| self.status()));
        Ok(quit)
    }

    fn obey(&mut self, command: Command) -> Result<(), String> {
        match command {
            Command::Status | Command::Quit => Ok(()),
            Command::MarkBegin(name) => {
                let near = &self.near;
                let left = |id| {
                    near.get(&id).map_or(0, |s| {
                        s.out.len() as u64 + u64::from(s.end_after) + if s.end_known { 0 } else { sys::unacknowledged(s.fd.as_raw_fd()) }
                    })
                };
                self.core.mark_begin(&name, left).map(drop)
            }
            Command::MarkEnd(name) => {
                self.core.mark_end(&name)?;
                self.ends_at.insert(name, self.ends.clone());
                Ok(())
            }
            Command::Forget(name) => {
                self.core.forget(&name)?;
                self.ends_at.remove(&name);
                for ends in self.ends_at.values_mut().chain([&mut self.ends]) {
                    ends.retain(|id, _| self.core.conns.contains_key(id));
                }
                let held = self.core.held_bytes();
                let stale = self.journal.as_ref().is_some_and(|j| j.is_stale(held));
                if stale { self.write_anew() } else { Ok(()) }
            }
            Command::Lost => {
                self.lose();
                Ok(())
            }
            Command::Rewind(text) => {
                self.core.rewind(&text)?;
                self.lose();
                self.write_anew()
            }
            Command::Restored { point, paced } => self.begin_probe(point, paced),
        }
    }

    /// Puts a log in place of the old one that holds only what is still needed.
    fn write_anew(&mut self) -> Result<(), String> {
        self.core.take_entries();
        let entries = self.snapshot();
        if let Some(j) = self.journal.as_mut() {
            j.rewrite(&entries).map_err(|e| format!("the log: {e}"))?;
        }
        self.let_go().map_err(|e| format!("the log: {e}"))
    }

    fn status(&self) -> String {
        let c = &self.core;
        let (state, why) = match (&c.state, &self.failed) {
            _ if self.probing.is_some() => ("probing", None),
            (State::Lost, Some(why)) => ("refused", Some(why.clone())),
            (State::Live, _) if self.suspect.is_some() => ("suspect", self.suspect.clone()),
            (State::Live, _) => ("live", None),
            (State::Lost, None) => ("lost", None),
            (State::Replaying, _) => ("replaying", None),
            (State::Refused(why), _) => ("refused", Some(why.clone())),
        };
        let why = why.map_or("null".into(), |w| control::quote(&w));
        let points: Vec<String> = c
            .points
            .iter()
            .map(|p| format!("{{\"name\":{},\"low\":{},\"ready\":{}}}", control::quote(&p.name), p.low, p.end.is_some()))
            .collect();
        let cut = self.cut.as_ref().map_or("null".into(), |w| control::quote(w));
        let t = &self.times;
        let clients = c.conns.values().filter(|c| c.side == Side::Client && c.near != Near::Gone).count();
        format!(
            "{{\"state\":\"{state}\",\"why\":{why},\"connections\":{},\"clients\":{clients},\"log\":{{\"first\":{},\"cursor\":{},\"end\":{},\"bytes\":{}}},\"points\":[{}],\"cut\":{cut},\"recovery\":{{\"fed_again\":{},\"compared\":{},\"excused\":{},\"probe_ms\":{},\"replay_ms\":{},\"down_ms\":{}}}}}",
            c.conns.len(),
            c.first(),
            c.cursor(),
            c.end(),
            c.held_bytes(),
            points.join(","),
            c.counts.fed_again,
            c.counts.compared,
            c.counts.excused,
            t.answered.saturating_sub(t.asked),
            t.live.saturating_sub(t.answered),
            t.live.saturating_sub(t.lost),
        )
    }
}
