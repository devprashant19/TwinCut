//! What the gate decides, without a socket in sight.
//!
//! Everything that crosses the gate becomes a record in one log, and one cursor delivers the log to
//! the machine. While all is well the cursor stands at the end. After a loss it is set back, and the
//! same code brings the restored copy up to date. Three rules hold at every step:
//!
//! 1. An input is delivered only after every output logged before it was produced again.
//! 2. Nothing new leaves for a client or a service before the whole log was reproduced.
//! 3. The first output byte that differs from the log stops the gate.
//!
//! A request can be what kills the machine, and then it kills every copy as well. A machine that dies
//! twice without a new answer in between gets a third try without the request it had last.
//! Its client was told nothing yet, and rule 3 still holds for what everyone else was told.

use crate::journal::Entry;
use crate::tape::Tape;
use std::collections::{BTreeMap, HashSet, VecDeque};

pub type Id = u64;
/// A place in the log. It never changes, also when the front of the log is dropped.
pub type Lsn = u64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    /// Someone connected to the machine.
    Client,
    /// The machine connected to someone.
    Service,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Open,
    In {
        from: u64,
        to: u64,
    },
    Out {
        from: u64,
        to: u64,
    },
    InEnd,
    OutEnd,
    Reset,
    /// Taken back: it came from a copy that was refused or lost before it caught up.
    Void,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Record {
    pub id: Id,
    pub kind: Kind,
    /// Milliseconds since the gate started, for a replay at the original pace.
    pub at: u64,
}

/// What the socket layer has to do. It is told, and reports back what happened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    ConnectNear(Id),
    SendNear(Id, Vec<u8>),
    EndNear(Id),
    /// Both directions ended. Report [`Core::near_closed`] once the machine acknowledged it all.
    CloseNear(Id),
    ResetNear(Id),
    /// Close without a word on the wire.
    DropNear(Id),
    ConnectFar(Id),
    /// Read once from the far side and report the bytes, or its end.
    ReadFar(Id),
    SendFar(Id, Vec<u8>),
    EndFar(Id),
    ResetFar(Id),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Near {
    None,
    Connecting,
    Up,
    /// This connection is over for the machine.
    Gone,
}

#[derive(Clone, Debug)]
pub struct Conn {
    pub side: Side,
    pub port: u16,
    pub input: Tape,
    pub output: Tape,
    pub opened: Lsn,
    pub in_end: Option<Lsn>,
    pub out_end: Option<Lsn>,
    pub reset: Option<Lsn>,
    /// Both directions ended and the machine acknowledged all of it.
    pub closed: Option<Lsn>,
    pub near: Near,
    /// How far the machine that runs now has been fed, and how far it has written.
    pub fed: u64,
    pub written: u64,
    in_end_sent: bool,
    out_end_seen: bool,
    far_up: bool,
    far_wanted: bool,
    far_sent: u64,
    far_end_sent: bool,
    /// The far side ended, and that is not in the log yet: see [`Core::log_ends`].
    end_held: bool,
    /// The far side is not there any more, so nobody waits for the output.
    far_gone: bool,
    /// What a copy said past the end of the log. It counts once the whole log was reproduced.
    early: Vec<u8>,
    early_end: bool,
    early_reset: bool,
    /// The machine asked this service something and has no answer yet.
    asking: bool,
}

impl Conn {
    pub fn new(side: Side, port: u16, opened: Lsn) -> Self {
        Self {
            side,
            port,
            input: Tape::default(),
            output: Tape::default(),
            opened,
            in_end: None,
            out_end: None,
            reset: None,
            closed: None,
            near: Near::None,
            fed: 0,
            written: 0,
            in_end_sent: false,
            out_end_seen: false,
            far_up: false,
            far_wanted: false,
            far_sent: 0,
            far_end_sent: false,
            end_held: false,
            far_gone: false,
            early: Vec::new(),
            early_end: false,
            early_reset: false,
            asking: false,
        }
    }

    /// The machine has let this connection in, or is done with it.
    fn is_through(&self) -> bool {
        matches!(self.near, Near::Up | Near::Gone)
    }

    fn over(&self) -> bool {
        self.reset.is_some() || (self.in_end.is_some() && self.out_end.is_some())
    }

    fn over_before(&self, lsn: Lsn) -> bool {
        self.reset.or(self.closed).is_some_and(|at| at < lsn)
    }

    /// Sequence numbers used towards the machine: the bytes, and one for the end.
    pub fn sent_with_end(&self) -> u64 {
        self.fed + u64::from(self.in_end_sent)
    }
}

/// A point of the machine, as the gate knows it: where in the log it must lie.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Point {
    pub name: String,
    /// Everything before this place is certainly in the point.
    pub low: Lsn,
    /// The capture happened between these two places.
    pub begin: Lsn,
    pub end: Option<Lsn>,
    /// Clients that the machine had not let in yet at `begin`, so it may not know them.
    pub outside: Vec<Id>,
    /// How many connections the machine had ended shortly before, up to one more than its kernel
    /// remembers for certain.
    pub ended: usize,
}

/// What the restored kernel said about one connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Answer {
    /// It has read `read` and written `written`, each with one more for an end.
    Holds {
        read: u64,
        written: u64,
    },
    Unknown,
    Silent,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum State {
    Live,
    /// The machine is gone and nothing is delivered.
    Lost,
    Replaying,
    Refused(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Turns {
    /// One client request at a time, and the next once its answer begins or `patience` ms went by.
    Strict {
        patience: u64,
    },
    Free,
}

/// How long Linux remembers a connection that it ended itself, and how many of them for certain: half
/// of what a guest of 256 MiB keeps.
const REMEMBERED_MS: u64 = 60_000;
const MOST_REMEMBERED: usize = 500;

/// A copy that lived longer than this did not die of what it was fed.
const SOON_MS: u64 = 30_000;

/// One that did not even live this long died of it, also when it said something new before that.
const AT_ONCE_MS: u64 = 2_000;

/// The longest that a silent service can keep everyone else waiting.
const SERVICE_PATIENCE_MS: u64 = 10_000;

/// How many times its patience a request may keep the turn while more of it still comes in.
const LONG_REQUEST: u64 = 10;

/// Output that follows this soon on an answer belongs to it.
const SAME_ANSWER_MS: u64 = 100;

/// What a record costs beside its bytes.
const RECORD_BYTES: u64 = 48;

/// Output that may differ in a replay: `length` bytes that come right after `after`. What clients were
/// told stands. It is only for what nobody ever sends back, such as the time of day.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Excuse {
    pub after: Vec<u8>,
    pub length: u64,
}

impl std::str::FromStr for Excuse {
    type Err = String;

    /// A known name, or TEXT*LENGTH with \\r, \\n, \\\\ and \\xHH in TEXT.
    fn from_str(s: &str) -> Result<Self, String> {
        match s {
            "http-date" => return Ok(Self { after: b"\r\nDate: ".into(), length: 29 }),
            // The process number and the key with which a query can be cancelled.
            "postgres-key" => return Ok(Self { after: b"K\0\0\0\x0c".into(), length: 8 }),
            _ => {}
        }
        let wrong = || format!("{s}: http-date, postgres-key or TEXT*LENGTH");
        let (text, length) = s.rsplit_once('*').ok_or_else(wrong)?;
        let (mut after, mut rest) = (Vec::new(), text.bytes());
        while let Some(b) = rest.next() {
            after.push(match b {
                b'\\' => match rest.next().ok_or_else(wrong)? {
                    b'r' => b'\r',
                    b'n' => b'\n',
                    b'\\' => b'\\',
                    b'x' => {
                        let hex = [rest.next().ok_or_else(wrong)?, rest.next().ok_or_else(wrong)?];
                        std::str::from_utf8(&hex).ok().and_then(|h| u8::from_str_radix(h, 16).ok()).ok_or_else(wrong)?
                    }
                    _ => return Err(wrong()),
                },
                b => b,
            });
        }
        let length = length.parse().map_err(|_| wrong())?;
        if after.is_empty() || !(1..=1024).contains(&length) { Err(wrong()) } else { Ok(Self { after, length }) }
    }
}

/// A request that waited for its answer when the machine died.
#[derive(Clone, Copy)]
struct Suspect {
    /// How many deaths in a row that was.
    times: u32,
    /// Where the machine had last begun to say something at the first of them, and to answer someone.
    word: Lsn,
    answer: Lsn,
}

struct Turn {
    id: Id,
    since: u64,
    until: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub fed_again: u64,
    pub compared: u64,
    pub excused: u64,
    pub skipped: u64,
}

pub struct Core {
    turns: Turns,
    pub state: State,
    pub conns: BTreeMap<Id, Conn>,
    pub points: Vec<Point>,
    pub counts: Counts,
    pub excuses: Vec<Excuse>,
    log: VecDeque<Record>,
    first: Lsn,
    cursor: Lsn,
    next_id: Id,
    turn: Option<Turn>,
    waiting: VecDeque<Id>,
    waiting_set: HashSet<Id>,
    /// Set for a replay at the original pace: gate time minus log time.
    pace: Option<u64>,
    now: u64,
    /// A replay that makes no progress for `patience_ms` is refused.
    pub stall: u64,
    progress: u64,
    /// The machine was refused because it went silent or away, and not for what it said.
    fell: bool,
    /// Whether the copy was seen to be what it should be. Until then it does not count as caught up.
    vouched: bool,
    /// How much may be held for the points, in bytes. Beyond that the oldest ones are given up.
    pub limit: u64,
    /// What came in since the limit was looked at, and what was held after that.
    grown: u64,
    held: u64,
    /// The point that is being taken was given up for the limit.
    outgrown: bool,
    /// When the machine last ended connections, also those that it ended again in a replay.
    ended: VecDeque<u64>,
    /// When the last replay was over.
    caught_up: u64,
    suspects: BTreeMap<(Lsn, Id), Suspect>,
    /// Where the machine had last begun to say something when it last died.
    last_word: Lsn,
    /// The request that was taken out of the log at the last loss: whose, and how it begins.
    pub cut: Option<(Id, Vec<u8>)>,
    /// Whether the machine may be gone. What clients ask then stays with them.
    paused: bool,
    actions: Vec<Action>,
    entries: Vec<Entry>,
}

impl Core {
    pub fn new(turns: Turns) -> Self {
        Self {
            turns,
            state: State::Live,
            conns: BTreeMap::new(),
            points: Vec::new(),
            counts: Counts::default(),
            excuses: Vec::new(),
            log: VecDeque::new(),
            first: 0,
            cursor: 0,
            next_id: 1,
            turn: None,
            waiting: VecDeque::new(),
            waiting_set: HashSet::new(),
            pace: None,
            now: 0,
            stall: 10_000,
            progress: 0,
            fell: false,
            vouched: true,
            limit: u64::MAX,
            grown: 0,
            held: 0,
            outgrown: false,
            ended: VecDeque::new(),
            caught_up: 0,
            suspects: BTreeMap::new(),
            last_word: 0,
            cut: None,
            paused: false,
            actions: Vec::new(),
            entries: Vec::new(),
        }
    }

    /// What has to be written down before the actions are carried out.
    pub fn take_entries(&mut self) -> Vec<Entry> {
        std::mem::take(&mut self.entries)
    }

    pub fn take_actions(&mut self) -> Vec<Action> {
        std::mem::take(&mut self.actions)
    }

    pub fn end(&self) -> Lsn {
        self.first + self.log.len() as u64
    }

    pub fn first(&self) -> Lsn {
        self.first
    }

    pub fn cursor(&self) -> Lsn {
        self.cursor
    }

    pub fn records(&self) -> impl Iterator<Item = (Lsn, &Record)> {
        self.log.iter().enumerate().map(|(i, r)| (self.first + i as u64, r))
    }

    pub fn held_bytes(&self) -> u64 {
        let bytes: u64 = self.conns.values().map(|c| c.input.end() - c.input.base() + c.output.end() - c.output.base()).sum();
        bytes + self.log.len() as u64 * RECORD_BYTES
    }

    /// Gives up points, the oldest first, while the log is longer than it may be. Without any point the
    /// machine cannot come back, so whoever takes them has to take the next one soon. That is still
    /// better than a gate that runs out of memory. Says whether anything was dropped.
    pub fn relieve(&mut self) -> bool {
        // Adding it all up takes a while, so only after enough has come in to matter.
        if self.state != State::Live || self.paused || self.grown < self.limit / 16 {
            return false;
        }
        self.grown = 0;
        self.held = self.held_bytes();
        let over = self.held > self.limit;
        while self.held > self.limit {
            let Some(p) = self.points.first() else {
                self.trim();
                self.held = self.held_bytes();
                break;
            };
            let (name, open) = (p.name.clone(), p.end.is_none());
            self.forget(&name).expect("it was just there");
            self.outgrown |= open;
            self.held = self.held_bytes();
        }
        over
    }

    // --- The log on disk ---

    /// Hands over everything that is still needed, as entries that rebuild it, one at a time: a second
    /// copy of the whole log may not fit in the memory.
    pub fn snapshot<E>(&self, mut each: impl FnMut(Entry) -> Result<(), E>) -> Result<(), E> {
        each(Entry::First { lsn: self.first, next_id: self.next_id })?;
        for (id, c) in &self.conns {
            // What is before the log's front has no record of its own any more.
            each(Entry::Conn {
                id: *id,
                side: c.side,
                port: c.port,
                opened: c.opened,
                bases: (c.input.base(), c.output.base()),
                ends: [c.in_end, c.out_end, c.reset, c.closed],
            })?;
        }
        for (_, r) in self.records() {
            let (id, at) = (r.id, r.at);
            each(match r.kind {
                Kind::Open => Entry::Open { id, side: self.conns[&id].side, port: self.conns[&id].port, at },
                Kind::In { from, to } => Entry::In { id, at, bytes: self.conns[&id].input.copy(from, to) },
                Kind::Out { from, to } => Entry::Out { id, at, bytes: self.conns[&id].output.copy(from, to) },
                Kind::InEnd => Entry::InEnd { id, at },
                Kind::OutEnd => Entry::OutEnd { id, at },
                Kind::Reset => Entry::Reset { id, at },
                Kind::Void => Entry::Gap { at },
            })?;
        }
        self.points.iter().try_for_each(|p| each(Entry::Point(p.clone())))
    }

    /// Rebuilds the state from the log on disk, after the gate itself was lost. Nobody is connected
    /// any more, and the machine is lost until a copy of it is restored.
    pub fn resume(turns: Turns, entries: impl IntoIterator<Item = Entry>) -> Self {
        let mut core = Self::new(turns);
        core.state = State::Lost;
        entries.into_iter().for_each(|e| core.recall(e));
        core.recalled();
        core
    }

    /// Takes one entry of the log on disk back.
    pub fn recall(&mut self, e: Entry) {
        self.state = State::Lost;
        let lsn = self.end();
        let mut record = |id, kind, at: u64| {
            self.log.push_back(Record { id, kind, at });
            // Time goes on from where it was, so that a replay at the original pace still works.
            self.now = self.now.max(at);
        };
        match e {
            Entry::First { lsn, next_id } => (self.first, self.cursor, self.next_id) = (lsn, lsn, next_id),
            Entry::Conn { id, side, port, opened, bases, ends } => {
                let mut c = Conn::new(side, port, opened);
                (c.input, c.output) = (Tape::starting_at(bases.0), Tape::starting_at(bases.1));
                [c.in_end, c.out_end, c.reset, c.closed] = ends;
                self.conns.insert(id, c);
            }
            Entry::Open { id, side, port, at } => {
                record(id, Kind::Open, at);
                self.conns.entry(id).or_insert_with(|| Conn::new(side, port, lsn));
                self.next_id = self.next_id.max(id + 1);
            }
            Entry::In { id, at, bytes } => {
                let t = &mut self.conns.get_mut(&id).expect("opened before").input;
                let from = t.end();
                t.push(&bytes);
                record(id, Kind::In { from, to: t.end() }, at);
            }
            Entry::Out { id, at, bytes } => {
                let t = &mut self.conns.get_mut(&id).expect("opened before").output;
                let from = t.end();
                t.push(&bytes);
                record(id, Kind::Out { from, to: t.end() }, at);
            }
            Entry::InEnd { id, at } => {
                record(id, Kind::InEnd, at);
                self.conn(id).in_end = Some(lsn);
            }
            Entry::OutEnd { id, at } => {
                record(id, Kind::OutEnd, at);
                self.conn(id).out_end = Some(lsn);
            }
            Entry::Reset { id, at } => {
                record(id, Kind::Reset, at);
                self.conn(id).reset = Some(lsn);
            }
            Entry::Closed { id } => {
                if let Some(c) = self.conns.get_mut(&id) {
                    c.closed.get_or_insert(lsn);
                }
            }
            Entry::Void { id } => {
                self.log.iter_mut().filter(|r| r.id == id).for_each(|r| r.kind = Kind::Void);
                self.conns.remove(&id);
            }
            Entry::Gap { at } => record(0, Kind::Void, at),
            Entry::Point(p) => {
                self.points.retain(|known| known.name != p.name);
                self.points.push(p);
            }
            Entry::Forget { name, first } => {
                self.points.retain(|p| p.name != name);
                self.drop_before(first);
            }
            Entry::Cut { id, lsn } => _ = self.cut_from(id, lsn),
            Entry::Ends { .. } | Entry::Kernel(_) => {}
        }
    }

    /// That was all of the log on disk.
    pub fn recalled(&mut self) {
        self.state = State::Lost;
        self.points.retain(|p| p.end.is_some());
        for c in self.conns.values_mut() {
            c.far_gone = true;
            c.far_wanted = true;
        }
    }

    pub fn now(&self) -> u64 {
        self.now
    }

    /// Forgets what a log on disk says of the time before `low`. No machine runs yet, and no client is
    /// connected, so only the points count.
    fn drop_before(&mut self, low: Lsn) {
        let need = self.drop_records(low);
        self.conns.retain(|id, c| {
            let (input, output) = need.get(id).copied().unwrap_or_default();
            c.input.trim(input.unwrap_or(c.input.end()));
            c.output.trim(output.unwrap_or(c.output.end()));
            !c.over_before(low)
        });
        self.cursor = self.cursor.max(self.first);
    }

    /// Writes down the ends of the far sides that can be delivered now. An end waits while a point is
    /// taken, since the kernel in that point could not say whether it heard it. And it waits until the
    /// machine has let its connection in: nothing else could be delivered before that.
    fn log_ends(&mut self) {
        if self.state != State::Live || self.window_open() {
            return;
        }
        let ended = |c: &Conn| (c.end_held || c.far_gone) && c.is_through() && c.in_end.is_none() && c.reset.is_none();
        let ids: Vec<Id> = self.conns.iter().filter(|(_, c)| ended(c)).map(|(id, _)| *id).collect();
        for id in ids {
            let lsn = self.append(id, Kind::InEnd);
            let c = self.conn(id);
            (c.in_end, c.end_held) = (Some(lsn), false);
            if c.out_end.is_some() {
                self.end_turn(id);
            }
        }
    }

    // --- What happened on the far side ---

    pub fn far_opened(&mut self, port: u16) -> Id {
        let id = self.open(Side::Client, port);
        let c = self.conn(id);
        c.far_up = true;
        self.advance();
        id
    }

    /// The far side has something to read. It is read when its turn comes.
    pub fn far_ready(&mut self, id: Id) {
        if self.waiting_set.insert(id) {
            self.waiting.push_back(id);
        }
        self.admit();
    }

    pub fn far_bytes(&mut self, id: Id, bytes: &[u8]) {
        let Some(c) = self.conns.get_mut(&id).filter(|c| c.reset.is_none()) else {
            return;
        };
        c.asking = false;
        let from = c.input.end();
        c.input.push(bytes);
        let to = c.input.end();
        self.append(id, Kind::In { from, to });
        self.advance();
    }

    pub fn far_ended(&mut self, id: Id) {
        let Some(c) = self.conns.get_mut(&id).filter(|c| c.in_end.is_none() && c.reset.is_none()) else {
            return;
        };
        c.end_held = true;
        self.log_ends();
        if self.conns.get(&id).is_some_and(|c| c.end_held) {
            self.end_turn(id);
        }
        self.advance();
    }

    /// The far side was ready, but there was nothing to read after all.
    pub fn far_silent(&mut self, id: Id) {
        self.end_turn(id);
        self.admit();
    }

    /// The far side broke off. The machine sees a normal end, so that a replay sees the same.
    pub fn far_broke(&mut self, id: Id) {
        if let Some(c) = self.conns.get_mut(&id) {
            c.far_up = false;
            c.far_gone = true;
        }
        self.far_ended(id);
    }

    pub fn far_connected(&mut self, id: Id) {
        self.conn(id).far_up = true;
        self.flush_far();
    }

    // --- What happened on the machine's side ---

    pub fn near_connected(&mut self, id: Id) {
        let c = self.conn(id);
        if c.near == Near::Connecting {
            c.near = Near::Up;
        }
        self.log_ends();
        self.advance();
    }

    /// The machine opened a connection to a service. In a replay it is one that it opened before.
    pub fn near_opened(&mut self, port: u16) -> Id {
        let known = self.conns.iter().find(|(_, c)| c.side == Side::Service && c.port == port && c.near == Near::None);
        let id = match known.map(|(id, _)| *id) {
            Some(id) => id,
            None => self.open(Side::Service, port),
        };
        self.conn(id).near = Near::Up;
        self.advance();
        id
    }

    pub fn near_bytes(&mut self, id: Id, bytes: &[u8]) {
        if !matches!(self.state, State::Live | State::Replaying) {
            return;
        }
        let Some(c) = self.conns.get_mut(&id).filter(|c| c.near == Near::Up) else {
            return;
        };
        let old = c.output.end().saturating_sub(c.written).min(bytes.len() as u64) as usize;
        let mut from = 0;
        while let Some(at) = (from < old).then(|| c.output.first_difference(c.written + from as u64, &bytes[from..old])).flatten() {
            let excused = self.excuses.iter().any(|e| {
                let long = e.after.len() as u64;
                let first = (at + 1).saturating_sub(e.length).max(c.output.base() + long);
                (first..=at).any(|start| c.output.copy(start - long, start) == e.after)
            });
            if excused {
                self.counts.excused += 1;
                from = (at - c.written) as usize + 1;
                continue;
            }
            let i = (at - c.written) as usize;
            let was = c.output.copy(at, (at + 24).min(c.output.end()));
            let is = &bytes[i..(i + 24).min(bytes.len())];
            let why = format!(
                "connection {id}, output byte {at}: the machine said \"{}\" before and now says \"{}\"",
                was.escape_ascii(),
                is.escape_ascii()
            );
            return self.refuse(why);
        }
        c.written += bytes.len() as u64;
        self.counts.compared += old as u64;
        self.progress = self.now;
        if old < bytes.len() && self.state == State::Replaying {
            c.early.extend(&bytes[old..]);
        } else if old < bytes.len() {
            c.asking = true;
            let from = c.output.end();
            c.output.push(&bytes[old..]);
            let to = c.output.end();
            self.append(id, Kind::Out { from, to });
            self.end_turn(id);
        }
        self.advance();
    }

    pub fn near_ended(&mut self, id: Id) {
        if !matches!(self.state, State::Live | State::Replaying) {
            return;
        }
        let Some(c) = self.conns.get_mut(&id).filter(|c| c.near == Near::Up && !c.out_end_seen) else {
            return;
        };
        if c.written < c.output.end() {
            let (written, before) = (c.written, c.output.end());
            return self.refuse(format!("connection {id}: the machine ended it after {written} bytes, before after {before}"));
        }
        c.out_end_seen = true;
        if c.out_end.is_none() && self.state == State::Replaying {
            c.early_end = true;
        } else if c.out_end.is_none() {
            let lsn = self.append(id, Kind::OutEnd);
            self.conn(id).out_end = Some(lsn);
            self.end_turn(id);
        }
        self.ended.push_back(self.now);
        if self.ended.len() > MOST_REMEMBERED + 1 {
            self.ended.pop_front();
        }
        self.advance();
    }

    pub fn near_broke(&mut self, id: Id) {
        if !matches!(self.state, State::Live | State::Replaying) {
            return;
        }
        let Some(c) = self.conns.get_mut(&id).filter(|c| !matches!(c.near, Near::Gone | Near::None)) else {
            return;
        };
        if self.state == State::Replaying {
            if c.written < c.output.end() {
                let (written, before) = (c.written, c.output.end());
                return self.refuse(format!("connection {id}: the machine broke it off after {written} bytes, before after {before}"));
            }
            if c.reset.is_none() {
                if c.fed < c.input.end() {
                    return self.refuse(format!("connection {id}: the machine broke it off, and had not before"));
                }
                c.early_reset = true;
            }
        }
        c.near = Near::Gone;
        if c.reset.is_none() && !c.early_reset {
            let lsn = self.append(id, Kind::Reset);
            self.conn(id).reset = Some(lsn);
            self.actions.push(Action::ResetFar(id));
            self.end_turn(id);
        }
        self.advance();
    }

    /// The machine has acknowledged everything on a connection that ended both ways.
    pub fn near_closed(&mut self, id: Id) {
        let end = self.end();
        if let Some(c) = self.conns.get_mut(&id).filter(|c| c.near == Near::Up) {
            c.near = Near::Gone;
            c.closed.get_or_insert(end);
            self.entries.push(Entry::Closed { id });
        }
        self.advance();
    }

    // --- Points ---

    pub fn window_open(&self) -> bool {
        self.points.iter().any(|p| p.end.is_none())
    }

    /// A capture is about to be asked for. `unacknowledged` says how many bytes, and ends, each
    /// connection's kernel has not yet seen acknowledged by the machine.
    pub fn mark_begin(&mut self, name: &str, unacknowledged: impl Fn(Id) -> u64) -> Result<Lsn, String> {
        if self.state != State::Live {
            return Err("the machine is not live".into());
        }
        if self.points.iter().any(|p| p.name == name) {
            return Err(format!("{name} is marked already"));
        }
        // One that never became ready has nobody any more who waits for it.
        while let Some(orphan) = self.points.iter().find(|p| p.end.is_none()).map(|p| p.name.clone()) {
            self.forget(&orphan)?;
        }
        self.outgrown = false;
        let sure: BTreeMap<Id, u64> =
            self.conns.iter().map(|(id, c)| (*id, c.sent_with_end().saturating_sub(unacknowledged(*id)))).collect();
        // With no point left, the log was cut short at what was sent, and some of that is on its way still.
        let on_its_way = |(id, c): (&Id, &Conn)| {
            let end = c.in_end.is_some_and(|at| at < self.first) && sure[id] <= c.input.end();
            c.near != Near::Gone && ((c.opened < self.first && c.near != Near::Up) || sure[id] < c.input.base() || end)
        };
        if self.conns.iter().any(on_its_way) {
            return Err("the machine has not taken all that the log no longer holds".into());
        }
        let certain = |r: &Record| {
            let Some(c) = self.conns.get(&r.id) else {
                return true;
            };
            match r.kind {
                _ if c.near == Near::Gone => true,
                Kind::Open => c.near == Near::Up,
                Kind::In { to, .. } => sure[&r.id] >= to,
                Kind::InEnd => sure[&r.id] > c.input.end(),
                Kind::Out { .. } | Kind::OutEnd | Kind::Reset | Kind::Void => true,
            }
        };
        let low = self.records().find(|(_, r)| !certain(r)).map_or(self.end(), |(lsn, _)| lsn).min(self.cursor);
        let waits = |c: &Conn| c.side == Side::Client && matches!(c.near, Near::None | Near::Connecting);
        let outside = self.conns.iter().filter(|(_, c)| waits(c)).map(|(id, _)| *id).collect();
        let p = Point { name: name.into(), low, begin: self.end(), end: None, outside, ended: 0 };
        self.entries.push(Entry::Point(p.clone()));
        self.points.push(p);
        // Without a point before this one, the log may still hold what this one does not need.
        self.trim();
        Ok(low)
    }

    /// The point is ready, so its moment is behind us.
    pub fn mark_end(&mut self, name: &str) -> Result<(), String> {
        let end = self.end();
        let too_much =
            std::mem::take(&mut self.outgrown).then(|| format!("more than {} MiB went by before {name} was ready", self.limit >> 20));
        let ended = self.ended.iter().filter(|at| **at + REMEMBERED_MS > self.now).count();
        let p = self.points.iter_mut().find(|p| p.name == name).ok_or(too_much.unwrap_or(format!("{name} is not marked")))?;
        if p.end.is_none() {
            (p.end, p.ended) = (Some(end), ended);
        }
        self.entries.push(Entry::Point(p.clone()));
        self.release_ends();
        Ok(())
    }

    pub fn forget(&mut self, name: &str) -> Result<(), String> {
        let i = self.points.iter().position(|p| p.name == name).ok_or(format!("{name} is not marked"))?;
        self.points.remove(i);
        self.release_ends();
        self.trim();
        self.entries.push(Entry::Forget { name: name.into(), first: self.first });
        Ok(())
    }

    fn release_ends(&mut self) {
        self.log_ends();
        self.advance();
    }

    /// Drops what no kept point can need.
    fn trim(&mut self) {
        let low = self.points.iter().map(|p| p.low).min().unwrap_or(self.cursor).min(self.cursor);
        let need = self.drop_records(low);
        self.conns.retain(|id, c| {
            let (input, output) = need.get(id).copied().unwrap_or_default();
            c.input.trim(input.unwrap_or(c.fed).min(c.fed));
            let unsent = if c.far_gone { c.written } else { c.far_sent };
            c.output.trim(output.unwrap_or(c.written).min(c.written).min(unsent));
            !(c.over_before(low) && c.near == Near::Gone && unsent == c.output.end())
        });
    }

    /// Drops the records before `low`, and says where the bytes of the others begin for each connection.
    fn drop_records(&mut self, low: Lsn) -> BTreeMap<Id, (Option<u64>, Option<u64>)> {
        let n = low.saturating_sub(self.first).min(self.log.len() as u64);
        self.log.drain(..n as usize);
        self.first += n;
        let mut need: BTreeMap<Id, (Option<u64>, Option<u64>)> = BTreeMap::new();
        for r in &self.log {
            let (input, output) = need.entry(r.id).or_default();
            match r.kind {
                Kind::In { from, .. } => _ = input.get_or_insert(from),
                Kind::Out { from, .. } => _ = output.get_or_insert(from),
                _ => {}
            }
        }
        need
    }

    // --- Loss and return ---

    /// The machine is gone for good.
    pub fn lost(&mut self) {
        // How far it had got, and how long it had lived after it was fed. What was refused for its words
        // did not die, and neither did what never ran.
        let died = match self.state {
            State::Live => Some((self.end(), self.now.saturating_sub(self.caught_up))),
            State::Replaying => Some((self.cursor, 0)),
            State::Refused(_) if self.fell => Some((self.cursor, 0)),
            State::Refused(_) | State::Lost => None,
        };
        self.state = State::Lost;
        self.cut = None;
        for p in self.points.extract_if(.., |p| p.end.is_none()) {
            self.entries.push(Entry::Forget { name: p.name, first: self.first });
        }
        self.release_ends();
        self.put_down();
        if let Some((reached, lived)) = died {
            self.look_for_poison(reached, lived);
        }
    }

    /// Takes a request out of the log if the machine died of it twice, as far as can be told: it waited for
    /// an answer both times, and the second time the machine did not live long. The client is told that
    /// its connection broke, which is all that can be said about a request without an answer.
    fn look_for_poison(&mut self, reached: Lsn, lived: u64) {
        // Where the machine last began to say something, and since when each client waits for an answer.
        // The rest of an answer that began earlier is no sign of what it did with a later request. What
        // nobody asked for may be due to any earlier one, such as a message to someone who only listens.
        // A call to a service always is due to one.
        let (mut last_word, mut last_answer, mut last_unasked, mut last_call) = (self.first, self.first, self.first, self.first);
        let mut open: BTreeMap<Id, Option<Lsn>> = BTreeMap::new();
        let mut answering: BTreeMap<Id, u64> = BTreeMap::new();
        for (lsn, r) in self.records() {
            let since = open.entry(r.id).or_default();
            let service = self.conns.get(&r.id).is_some_and(|c| c.side == Side::Service);
            match r.kind {
                Kind::In { .. } => _ = since.get_or_insert(lsn),
                Kind::Open | Kind::Out { .. } if service => {
                    (last_word, last_answer, last_unasked, last_call) = (lsn + 1, lsn + 1, lsn + 1, lsn + 1);
                }
                Kind::Out { .. } => {
                    let goes_on = answering.get(&r.id).is_some_and(|last| r.at < last + SAME_ANSWER_MS);
                    let begins = since.take().is_some();
                    if begins {
                        (last_word, last_answer) = (lsn + 1, lsn + 1);
                    } else if !goes_on {
                        (last_word, last_unasked) = (lsn + 1, lsn + 1);
                    }
                    if begins || goes_on {
                        answering.insert(r.id, r.at);
                    }
                }
                _ => {}
            }
        }
        let asks = |id: &Id| self.conns.get(id).is_some_and(|c| c.side == Side::Client && c.reset.is_none());
        let waiting = open.into_iter().filter(|(id, _)| asks(id)).filter_map(|(id, since)| Some((since?, id)));
        // A copy may take requests that waited together in another order, and answer some before it dies.
        let again = lived < AT_ONCE_MS || (lived < SOON_MS && self.last_word == last_word);
        let before = if again { std::mem::take(&mut self.suspects) } else { BTreeMap::new() };
        let first = Suspect { times: 0, word: last_word, answer: last_answer };
        // One that this copy was not given yet says nothing about its death.
        self.suspects = waiting
            .map(|at| (at, before.get(&at).copied().unwrap_or(first)))
            .map(|(at, s)| (at, Suspect { times: s.times + u32::from(at.0 < reached), ..s }))
            .filter(|(_, s)| s.times > 0)
            .collect();
        self.last_word = last_word;
        // The request that is taken out must not have made the machine say anything, or its copy would
        // not say what is in the log. At the third death in a row an answer that goes on slowly has to be
        // told from a message by guess: if the guess is wrong, the copy will not say what it should, and
        // is refused.
        let guilty = |((at, _), s): &(&(Lsn, Id), &Suspect)| match s.times {
            1 => false,
            2 => *at >= s.word.max(last_unasked),
            _ => *at >= s.answer.max(last_call),
        };
        // If it dies at once each time and that finds nobody, others were answered while it was dying. It
        // is then the newest of those that waited every time.
        let stubborn = |(at, s): &(&(Lsn, Id), &Suspect)| lived < AT_ONCE_MS && s.times > 2 && at.0 >= last_unasked;
        let found = self.suspects.iter().find(guilty).or_else(|| self.suspects.iter().rfind(stubborn));
        let Some((lsn, id)) = found.map(|(at, _)| *at) else { return };
        // A point that may hold the request would bring it back.
        if !self.points.iter().any(|p| p.end.is_some_and(|end| end <= lsn)) {
            return;
        }
        self.suspects.clear();
        self.cut = Some((id, self.cut_from(id, lsn)));
        self.entries.push(Entry::Cut { id, lsn });
        self.actions.push(Action::ResetFar(id));
        self.end_turn(id);
    }

    /// Puts a break in the place of an input, and nothing in the place of what followed it.
    fn cut_from(&mut self, id: Id, lsn: Lsn) -> Vec<u8> {
        self.points.retain(|p| p.end.is_some_and(|end| end <= lsn));
        let i = (lsn - self.first) as usize;
        let c = self.conns.get_mut(&id).expect("a connection in the log");
        let Kind::In { from, to } = self.log[i].kind else { return Vec::new() };
        let begins = c.input.copy(from, to.min(from + 64));
        c.input.cut(from);
        for end in [&mut c.in_end, &mut c.out_end, &mut c.closed] {
            end.take_if(|at| *at >= lsn);
        }
        (c.end_held, c.reset) = (false, Some(lsn));
        self.log.iter_mut().skip(i).filter(|r| r.id == id).for_each(|r| r.kind = Kind::Void);
        self.log[i].kind = Kind::Reset;
        begins
    }

    /// Where the last request came in that holds `text`.
    fn find(&self, text: &[u8]) -> Option<Lsn> {
        let holds = |c: &Conn| {
            let bytes = c.input.copy(c.input.base(), c.input.end());
            bytes.windows(text.len()).rposition(|w| w == text).map(|i| c.input.base() + i as u64)
        };
        let clients = self.conns.iter().filter(|(_, c)| c.side == Side::Client);
        let found: BTreeMap<Id, u64> = clients.filter_map(|(id, c)| Some((*id, holds(c)?))).collect();
        let it = |r: &Record| matches!((r.kind, found.get(&r.id)), (Kind::In { from, to }, Some(at)) if (from..to).contains(at));
        self.log.iter().rposition(it).map(|i| self.first + i as u64)
    }

    /// Ends the log right before the last request that holds `text`, as if nothing had happened since.
    /// The machine is lost, and a copy of it will stop there. Everyone was told of a future that is
    /// gone now, so all connections break.
    pub fn rewind(&mut self, text: &[u8]) -> Result<(), String> {
        let lsn = Some(text).filter(|t| !t.is_empty()).and_then(|t| self.find(t)).ok_or("no request in the log holds that")?;
        if !self.points.iter().any(|p| p.end.is_some_and(|end| end <= lsn)) {
            return Err("every point is newer than that request".into());
        }
        self.lost();
        self.points.retain(|p| p.end.is_some_and(|end| end <= lsn));
        for r in self.log.drain((lsn - self.first) as usize..).rev() {
            let Some(c) = self.conns.get_mut(&r.id) else { continue };
            match r.kind {
                Kind::In { from, .. } => c.input.cut(from),
                Kind::Out { from, .. } => c.output.cut(from),
                _ => {}
            }
        }
        self.actions.extend(self.conns.keys().map(|id| Action::ResetFar(*id)));
        self.conns.retain(|_, c| c.opened < lsn);
        for c in self.conns.values_mut() {
            for end in [&mut c.in_end, &mut c.out_end, &mut c.reset, &mut c.closed] {
                end.take_if(|at| *at >= lsn);
            }
            (c.near, c.end_held, c.asking) = (Near::None, false, false);
            (c.far_up, c.far_gone, c.far_wanted) = (false, true, true);
        }
        self.cursor = self.cursor.min(lsn);
        (self.turn, self.cut) = (None, None);
        self.suspects.clear();
        Ok(())
    }

    /// Lets go of a machine that is lost or refused, and of all it said that was not yet believed.
    fn put_down(&mut self) {
        self.pace = None;
        let mut void = HashSet::new();
        for (id, c) in &mut self.conns {
            if matches!(c.near, Near::Up | Near::Connecting) {
                self.actions.push(Action::DropNear(*id));
            }
            if c.near != Near::Gone || !c.over() {
                c.near = Near::None;
            }
            c.early.clear();
            c.early_end = false;
            c.early_reset = false;
            if c.side == Side::Service && !c.far_wanted {
                void.insert(*id);
            }
        }
        for r in self.log.iter_mut().filter(|r| void.contains(&r.id)) {
            r.kind = Kind::Void;
        }
        self.entries.extend(void.iter().map(|id| Entry::Void { id: *id }));
        self.conns.retain(|id, _| !void.contains(id));
    }

    /// The copy has reproduced the whole log, so what it said beyond it counts now.
    fn believe(&mut self) {
        let ids: Vec<Id> =
            self.conns.iter().filter(|(_, c)| !c.early.is_empty() || c.early_end || c.early_reset).map(|(id, _)| *id).collect();
        for id in ids {
            let c = self.conn(id);
            let early = std::mem::take(&mut c.early);
            let (end, reset) = (std::mem::take(&mut c.early_end), std::mem::take(&mut c.early_reset));
            if !early.is_empty() {
                let from = c.output.end();
                c.output.push(&early);
                let to = c.output.end();
                self.append(id, Kind::Out { from, to });
            }
            if end {
                let lsn = self.append(id, Kind::OutEnd);
                self.conn(id).out_end = Some(lsn);
            }
            if reset {
                let lsn = self.append(id, Kind::Reset);
                self.conn(id).reset = Some(lsn);
                self.actions.push(Action::ResetFar(id));
            }
            self.end_turn(id);
        }
    }

    /// The connections that the copy started from `name` may hold.
    pub fn to_ask(&self, name: &str) -> Result<Vec<Id>, String> {
        if !matches!(self.state, State::Lost | State::Refused(_)) {
            return Err("the machine was not reported lost".into());
        }
        let p = self.points.iter().find(|p| p.name == name).ok_or(format!("{name} is not marked"))?;
        let end = p.end.ok_or(format!("{name} never became ready"))?;
        Ok(self.conns.iter().filter(|(_, c)| c.opened < end && !c.over_before(p.begin)).map(|(id, _)| *id).collect())
    }

    /// The restored copy has answered. Sets the cursor back, or says why this point cannot be used.
    pub fn restored(&mut self, name: &str, paced: bool, answers: &BTreeMap<Id, Answer>) -> Result<(), String> {
        let asked: HashSet<Id> = self.to_ask(name)?.into_iter().collect();
        let p = self.points.iter().find(|p| p.name == name).expect("checked by to_ask").clone();
        let end = p.end.expect("checked by to_ask");
        let crowded = p.ended > MOST_REMEMBERED;
        if p.low < self.first {
            return Err(format!("the log begins after {name}"));
        }
        // What each connection had certainly heard and said by then.
        let mut had: BTreeMap<Id, (Option<u64>, Option<u64>)> = BTreeMap::new();
        for (_, r) in self.records().filter(|(lsn, _)| *lsn < p.low) {
            let (input, output) = had.entry(r.id).or_default();
            match r.kind {
                Kind::In { to, .. } => *input = Some(to),
                Kind::Out { to, .. } => *output = Some(to),
                _ => {}
            }
        }
        let mut next = BTreeMap::new();
        for (id, c) in &self.conns {
            let fresh = (Near::None, 0, 0, false, false);
            let finished = (Near::Gone, c.input.end(), c.output.end(), true, true);
            let place = if !asked.contains(id) {
                if c.opened >= end { fresh } else { finished }
            } else {
                match answers.get(id).unwrap_or(&Answer::Silent) {
                    Answer::Silent => {
                        return Err(format!("connection {id}: the restored machine did not answer"));
                    }
                    Answer::Holds { read, written } => {
                        let (input, output) = (c.input.end(), c.output.end());
                        if *read < c.input.base() || *read > input + 1 || *written < c.output.base() {
                            return Err(format!(
                                "connection {id}: read {read} and written {written} do not fit the log ({}..{input}, {}..{output})",
                                c.input.base(),
                                c.output.base()
                            ));
                        }
                        let (heard, said) = had.get(id).copied().unwrap_or_default();
                        if heard.is_some_and(|n| *read < n) || said.is_some_and(|n| *written < n) {
                            return Err(format!("connection {id}: read {read} and written {written}, so the copy is older than {name}"));
                        }
                        (Near::Up, (*read).min(input), (*written).min(output), *read > input, c.out_end.is_some() && *written > output)
                    }
                    // It opened around the moment of the point. Had the machine known it and ended it by
                    // then, its kernel would still remember it, unless it had too many such to remember.
                    Answer::Unknown if c.opened >= p.begin || p.outside.contains(id) => {
                        let forgotten = c.reset.is_some_and(|at| at < end) || (c.out_end.is_some_and(|at| at < end) && crowded);
                        if forgotten {
                            return Err(format!("connection {id} came and went while the point was taken"));
                        }
                        fresh
                    }
                    // The machine had closed it: it heard our end, or it ended or broke it off itself.
                    Answer::Unknown
                        if c.in_end.is_some_and(|at| at < p.begin) || [c.out_end, c.reset].iter().flatten().any(|at| *at < end) =>
                    {
                        finished
                    }
                    Answer::Unknown => {
                        return Err(format!("connection {id} was open, and the point does not know it"));
                    }
                }
            };
            next.insert(*id, place);
        }
        for (id, (near, fed, written, in_end_sent, out_end_seen)) in next {
            let c = self.conn(id);
            (c.near, c.fed, c.written, c.in_end_sent, c.out_end_seen) = (near, fed, written, in_end_sent, out_end_seen);
        }
        self.counts = Counts::default();
        // Its kernel remembers what it did when the point was taken, as if no time had gone by.
        self.ended = std::iter::repeat_n(self.now, p.ended).collect();
        self.cursor = p.low;
        self.pace = paced.then(|| self.now - self.log.get((p.low - self.first) as usize).map_or(self.now, |r| r.at));
        self.state = State::Replaying;
        self.progress = self.now;
        Ok(())
    }

    /// Goes on after the socket layer has built the sockets for [`Core::restored`].
    pub fn go_on(&mut self) {
        self.advance();
    }

    /// The copy has to be looked at before it counts as caught up.
    pub fn doubt(&mut self) {
        self.vouched = false;
    }

    /// It was, and it is the machine it should be.
    pub fn vouch(&mut self) {
        if !std::mem::replace(&mut self.vouched, true) {
            self.advance();
        }
    }

    /// While the machine may be gone, clients keep what they have to say. They could otherwise fill the
    /// log before anyone says that it is lost, and no point would be left.
    pub fn pause(&mut self, yes: bool) {
        if std::mem::replace(&mut self.paused, yes) && !yes {
            self.admit();
        }
    }

    // --- Time ---

    pub fn tick(&mut self, now: u64) {
        self.now = now;
        if let (State::Live, Some(t), Turns::Strict { patience }) = (&self.state, &mut self.turn, self.turns)
            && t.until <= now
        {
            // A machine that waits for a service is not slow, and its turn is not over.
            let waits = self.conns.values().any(|c| c.side == Side::Service && c.asking && !c.over());
            if waits && now < t.since + SERVICE_PATIENCE_MS { t.until = now + patience } else { self.turn = None }
        }
        let due = self.pace.and_then(|pace| self.at_cursor().map(|r| r.at + pace)).unwrap_or(0);
        if self.state == State::Replaying && now > self.progress.max(due) + self.stall {
            let at = self.at_cursor().map_or("the end".into(), |r| format!("connection {}, {:?}", r.id, r.kind));
            return self.fall(format!("the machine said nothing for {} ms at {at}", self.stall));
        }
        self.advance();
    }

    /// When [`Core::tick`] has something to do, if nothing else happens before.
    pub fn next_tick(&self) -> Option<u64> {
        let turn = self.turn.as_ref().filter(|_| self.state == State::Live && !self.waiting.is_empty()).map(|t| t.until);
        let paced = self.pace.filter(|_| self.state == State::Replaying).and_then(|pace| self.at_cursor().map(|r| r.at + pace));
        let paced = paced.filter(|at| *at > self.now);
        turn.into_iter().chain(paced).min()
    }

    // --- Inside ---

    fn conn(&mut self, id: Id) -> &mut Conn {
        self.conns.get_mut(&id).expect("a connection the gate made up")
    }

    fn open(&mut self, side: Side, port: u16) -> Id {
        let id = self.next_id;
        self.next_id += 1;
        let lsn = self.end();
        self.conns.insert(id, Conn::new(side, port, lsn));
        self.append(id, Kind::Open);
        id
    }

    fn append(&mut self, id: Id, kind: Kind) -> Lsn {
        let lsn = self.end();
        self.log.push_back(Record { id, kind, at: self.now });
        self.grown += RECORD_BYTES;
        if let Kind::In { from, to } | Kind::Out { from, to } = kind {
            self.grown += to - from;
        }
        let c = &self.conns[&id];
        self.entries.push(match kind {
            Kind::Open => Entry::Open { id, side: c.side, port: c.port, at: self.now },
            Kind::In { from, to } => Entry::In { id, at: self.now, bytes: c.input.copy(from, to) },
            Kind::Out { from, to } => Entry::Out { id, at: self.now, bytes: c.output.copy(from, to) },
            Kind::InEnd => Entry::InEnd { id, at: self.now },
            Kind::OutEnd => Entry::OutEnd { id, at: self.now },
            Kind::Reset => Entry::Reset { id, at: self.now },
            Kind::Void => unreachable!("records are only voided later"),
        });
        lsn
    }

    fn at_cursor(&self) -> Option<Record> {
        self.log.get((self.cursor - self.first) as usize).copied()
    }

    fn refuse(&mut self, why: String) {
        self.state = State::Refused(why);
        self.fell = false;
        self.put_down();
    }

    /// The copy went silent or away before it caught up.
    pub fn fall(&mut self, why: String) {
        self.refuse(why);
        self.fell = true;
    }

    fn end_turn(&mut self, id: Id) {
        if self.turn.as_ref().is_some_and(|t| t.id == id) {
            self.turn = None;
        }
    }

    /// Reads from whoever may speak now. A client may once the machine has let it in. Its request would
    /// otherwise stand in the log before those of others, and the machine may wait for just those.
    fn admit(&mut self) {
        let live = self.state == State::Live && !self.paused;
        loop {
            let turn = self.turn.as_ref().map(|t| t.id);
            let strict = matches!(self.turns, Turns::Strict { .. });
            // A service's answer never waits: the request that has the turn may need it. And the rest of
            // that request does not wait for its own turn.
            let may_speak = |id: &Id| match self.conns.get(id) {
                Some(c) if c.side == Side::Client => live && c.is_through() && (!strict || turn.is_none_or(|t| t == *id)),
                _ => true,
            };
            let Some(i) = self.waiting.iter().position(may_speak) else { return };
            let id = self.waiting.remove(i).expect("just found");
            self.waiting_set.remove(&id);
            if let Turns::Strict { patience } = self.turns
                && self.conns.get(&id).is_some_and(|c| c.side == Side::Client)
            {
                let now = self.now;
                let t = self.turn.get_or_insert(Turn { id, since: now, until: now + patience });
                t.until = t.until.max((now + patience).min(t.since + LONG_REQUEST * patience));
            }
            self.actions.push(Action::ReadFar(id));
        }
    }

    /// Delivers as much of the log as the rules allow.
    fn advance(&mut self) {
        while matches!(self.state, State::Live | State::Replaying) {
            let Some(r) = self.at_cursor() else {
                if self.state == State::Live || !self.vouched {
                    break;
                }
                self.state = State::Live;
                self.caught_up = self.now;
                // The time that a request may take did not run while there was no machine.
                if let (Some(t), Turns::Strict { patience }) = (&mut self.turn, self.turns) {
                    (t.since, t.until) = (self.now, self.now + patience);
                }
                self.pace = None;
                self.believe();
                self.log_ends();
                continue;
            };
            if r.kind == Kind::Void {
                self.cursor += 1;
                continue;
            }
            if self.pace.is_some_and(|pace| matches!(r.kind, Kind::In { .. }) && r.at + pace > self.now) {
                break;
            }
            let replaying = self.state == State::Replaying;
            let c = self.conns.get_mut(&r.id).expect("a record of a dropped connection");
            match r.kind {
                _ if c.near == Near::Gone => self.counts.skipped += 1,
                Kind::Open => match (c.side, c.near) {
                    (Side::Client, Near::None) => {
                        c.near = Near::Connecting;
                        self.actions.push(Action::ConnectNear(r.id));
                    }
                    (Side::Service, Near::None) => break,
                    _ => {}
                },
                Kind::In { to, .. } => {
                    if c.fed < to {
                        if c.near != Near::Up {
                            break;
                        }
                        let bytes = c.input.copy(c.fed, to);
                        c.fed = to;
                        if replaying {
                            self.counts.fed_again += bytes.len() as u64;
                        }
                        self.actions.push(Action::SendNear(r.id, bytes));
                    }
                }
                Kind::Out { to, .. } => {
                    if c.written < to {
                        break;
                    }
                }
                Kind::InEnd => {
                    if !c.in_end_sent {
                        if c.near != Near::Up {
                            break;
                        }
                        c.in_end_sent = true;
                        self.actions.push(Action::EndNear(r.id));
                    }
                }
                Kind::OutEnd => {
                    if !c.out_end_seen {
                        break;
                    }
                }
                Kind::Reset => {
                    self.actions.push(Action::ResetNear(r.id));
                    c.near = Near::Gone;
                }
                Kind::Void => {}
            }
            self.cursor += 1;
            self.progress = self.now;
            if matches!(r.kind, Kind::InEnd | Kind::OutEnd) && c.near == Near::Up && c.in_end_sent && c.out_end_seen {
                self.actions.push(Action::CloseNear(r.id));
            }
        }
        if self.state == State::Live {
            self.flush_far();
            self.admit();
        }
    }

    fn flush_far(&mut self) {
        if self.state != State::Live {
            return;
        }
        for (id, c) in &mut self.conns {
            if c.side == Side::Service && !c.far_up && !c.far_wanted {
                c.far_wanted = true;
                self.actions.push(Action::ConnectFar(*id));
            }
            if !c.far_up || c.far_end_sent || c.reset.is_some() {
                continue;
            }
            if c.far_sent < c.output.end() {
                self.actions.push(Action::SendFar(*id, c.output.copy(c.far_sent, c.output.end())));
                c.far_sent = c.output.end();
            }
            if c.out_end.is_some() {
                c.far_end_sent = true;
                self.actions.push(Action::EndFar(*id));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Excuse;

    #[test]
    fn excuses_are_read_and_wrong_ones_refused() {
        let read = |s: &str| s.parse::<Excuse>();
        assert_eq!(read("\\x00a\\r\\n\\\\*3"), Ok(Excuse { after: b"\0a\r\n\\".into(), length: 3 }));
        assert_eq!(read("a*b*12"), Ok(Excuse { after: b"a*b".into(), length: 12 }));
        for wrong in ["", "*3", "a*0", "a*2000", "a", "a\\*3", "\\x0*3", "\\q*3", "http"] {
            assert!(read(wrong).is_err(), "{wrong}");
        }
    }
}
