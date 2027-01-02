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
//!
//! Some software says what no copy could say again: a random number, the time, a key. Where that is known, an
//! answer is held until a point is ready that was begun after it. The machine in that point has said it already, so
//! nobody has to say it again. If the machine is lost before that, nobody heard it, and the copy may say another.
//! Such a point counts only once the machine has outlived every request that may be in it: if it dies of one, only a
//! copy from an older point can do without that request, and that one could not say what was heard.

use crate::journal::Entry;
use crate::tape::Tape;
use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};

mod far;
mod queue;
mod second;
pub use second::Following;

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
    /// The machine broke it off.
    Reset,
    /// The far side broke off, without an end or after one, or what followed was left out. The machine is told so as
    /// well: it could otherwise take half of an answer for all of it, or go on talking to nobody.
    Break,
    /// Taken back: it came from a copy that was refused or lost before it caught up.
    Void,
    /// The machine said something here that nobody heard. A copy may say something else, from this place on.
    Unsaid {
        from: u64,
    },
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
    /// Break it off, once everything before that is on its way.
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

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Near {
    #[default]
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
    /// Where it broke, on either side.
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
    /// Where the last thing that it was told stands in the log.
    said_at: Lsn,
    /// It has sent a request in more than one part. And it does not wait for all of an answer before it asks again, or
    /// hears more than answers.
    in_parts: bool,
    runs_on: bool,
    /// The far side is not there any more, so nobody waits for the output.
    far_gone: bool,
    /// It can be taken up again if the gate is lost: see [`Core::far_known`]. How much of the output it has for
    /// certain, and how much of that the log on disk says.
    far_kept: bool,
    far_got: u64,
    far_noted: u64,
    /// What follows the output, and no record says so yet: see [`Entry::Unread`]. Only while a log is read.
    unread: Vec<u8>,
    /// What a copy said past the end of the log. It counts once the whole log was reproduced.
    early: Vec<u8>,
    early_end: bool,
    early_reset: bool,
    /// The machine asked this service something and has no answer yet.
    asked_at: Option<u64>,
    /// How many of its answers have to be in a point before they leave, from the first on.
    cover: u32,
    /// How many there were, and whether it heard something since the last one.
    answers: u32,
    heard: bool,
    /// The same as it was where the log begins.
    before: (u32, bool),
    /// What the machine said and no point that is ready holds. Nothing of it left yet, nor what came after it.
    owed: VecDeque<Owed>,
    /// The machine broke it off, and the far side is yet to be told.
    reset_owed: bool,
    /// The first request of this client that the machine has not begun to answer.
    asks: Option<Lsn>,
}

/// One record that waits for a point, with how the connection was right before it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Owed {
    lsn: Lsn,
    /// Where the output ended.
    from: u64,
    answers: u32,
    heard: bool,
}

/// Which answers wait for a point: those at this port of the machine, or to the service behind it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cover {
    pub port: u16,
    /// Only so many from the beginning of each connection, or all of them.
    pub answers: Option<u32>,
}

/// What the machine that catches up now is from, and where the log ended when it began.
struct From {
    point: String,
    end: Lsn,
    /// It is the second machine, which went on from that point beside the first.
    second: bool,
}

/// How a connection was before what nobody heard was taken from it.
struct Before {
    id: Id,
    records: Vec<(Lsn, Kind)>,
    /// All of it, if nobody knew of the connection either.
    whole: Option<Conn>,
    output: Vec<u8>,
    out_end: Option<Lsn>,
    reset: Option<Lsn>,
    closed: Option<Lsn>,
    answers: u32,
    heard: bool,
    owed: VecDeque<Owed>,
    reset_owed: bool,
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
            said_at: opened,
            in_parts: false,
            runs_on: false,
            far_gone: false,
            far_kept: false,
            far_got: 0,
            far_noted: 0,
            unread: Vec::new(),
            early: Vec::new(),
            early_end: false,
            early_reset: false,
            asked_at: None,
            cover: 0,
            answers: 0,
            heard: true,
            before: (0, true),
            owed: VecDeque::new(),
            reset_owed: false,
            asks: None,
        }
    }

    /// How much of the output may leave.
    fn free(&self) -> u64 {
        self.owed.front().map_or(self.output.end(), |o| o.from)
    }

    /// The machine has let this connection in, or is done with it.
    fn is_through(&self) -> bool {
        matches!(self.near, Near::Up | Near::Gone)
    }

    /// Whether what the machine says next has to be in a point before it leaves.
    pub fn is_covered(&self) -> bool {
        self.cover > 0 && (self.answers < self.cover || !self.heard || !self.owed.is_empty())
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
    /// Where the machine was in what it says on each connection where that is known, with one more for an end: it said
    /// nothing around the capture, or the gate took nothing. So a copy has said this much, and any more is its own.
    pub said: BTreeMap<Id, u64>,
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

/// Where a connection stands in a copy: how much the machine there was fed, and wrote, each with whether it ended.
#[derive(Clone, Copy)]
struct Place {
    near: Near,
    fed: u64,
    written: u64,
    in_end: bool,
    ended: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum State {
    Live,
    /// The machine is gone and nothing is delivered.
    Lost,
    Replaying,
    Refused(String),
}

/// How far to go back.
pub enum To<'a> {
    /// To right before the last request that holds this.
    Before(&'a [u8]),
    /// To right before what came in at this place in the log.
    Place(Lsn),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Turns {
    /// One client request at a time, and the next once its answer begins or `patience` ms went by.
    Strict {
        patience: u64,
    },
    /// As many as there are, in an order that software with one thread takes them in again: see [`queue`].
    Queued {
        patience: u64,
    },
    Free,
}

impl Turns {
    fn patience(self) -> Option<u64> {
        match self {
            Self::Strict { patience } | Self::Queued { patience } => Some(patience),
            Self::Free => None,
        }
    }
}

/// How long Linux remembers a connection that it ended itself, and how many of them for certain: half
/// of what a guest of 256 MiB keeps.
const REMEMBERED_MS: u64 = 60_000;
const MOST_REMEMBERED: usize = 500;
/// How long everybody may be kept from asking for a point of a machine that forgets, if nobody says that it is ready.
const HELD_MS: u64 = 1_000;

/// A copy that lived longer than this did not die of what it was fed.
const SOON_MS: u64 = 30_000;

/// A request that came in this long before a death is a likely reason for it.
const FRESH_MS: u64 = 5_000;

/// This many requests are left out one at a time. If the machine still dies, it may be more than one of
/// those that wait, and then all of them are left out at once.
const MOST_TRIALS: usize = 4;

/// One that did not even live this long died of it, also when it said something new before that.
const AT_ONCE_MS: u64 = 2_000;

/// A request that takes longer than this is most likely one that waits for something, and no work.
const WORKS_MS: u64 = 1_000;

/// The longest that a silent service can keep everyone else waiting.
const SERVICE_PATIENCE_MS: u64 = 10_000;

/// How long the end of a client that asked nothing may keep the turn.
const END_PATIENCE_MS: u64 = 100;

/// How many times its patience a request may keep the turn while more of it still comes in.
const LONG_REQUEST: u64 = 2;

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
    /// What it looks like, if it always looks the same. A letter may become another letter, a digit another digit, and
    /// nothing else may differ.
    pub shape: Option<&'static [u8]>,
}

/// RFC 9110, 5.6.7.
const HTTP_DATE: &[u8; 29] = b"Aaa, 00 Aaa 0000 00:00:00 GMT";

impl Excuse {
    /// Whether the byte that is so far into the excused output may be another one.
    fn allows(&self, at: u64, was: u8, is: u8) -> bool {
        self.shape.is_none_or(|shape| {
            let like = |b: u8| match shape[at as usize] {
                b'0' => b.is_ascii_digit(),
                b'A' => b.is_ascii_uppercase(),
                b'a' => b.is_ascii_lowercase(),
                _ => false,
            };
            like(was) && like(is)
        })
    }
}

impl std::str::FromStr for Excuse {
    type Err = String;

    /// A known name, or TEXT*LENGTH with \\r, \\n, \\\\ and \\xHH in TEXT.
    fn from_str(s: &str) -> Result<Self, String> {
        match s {
            "http-date" => return Ok(Self { after: b"\r\nDate: ".into(), length: 29, shape: Some(HTTP_DATE) }),
            // The process number and the key with which a query can be cancelled.
            "postgres-key" => return Ok(Self { after: b"K\0\0\0\x0c".into(), length: 8, shape: None }),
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
        if after.is_empty() || !(1..=1024).contains(&length) { Err(wrong()) } else { Ok(Self { after, length, shape: None }) }
    }
}

/// A request that waited for its answer when the machine died.
#[derive(Clone, Copy)]
struct Suspect {
    /// How many deaths in a row that was.
    times: u32,
    /// Whether it was new at the first of them.
    fresh: bool,
    /// Where the machine had last begun to say something at the first of them, and to answer someone.
    word: Lsn,
    answer: Lsn,
}

/// Requests that are left out of the log, to see whether a copy can do without them. It has to say
/// every byte that anyone was ever told, and to stay alive after that. Only then are they gone, and
/// their clients hear of it. Otherwise they are put back.
struct Trial {
    out: Vec<LeftOut>,
    /// The points that may hold one of them.
    points: Vec<Point>,
    /// Whether a copy was tried already.
    ran: bool,
    /// Since when it has said all that it should.
    whole: Option<u64>,
}

/// One of them, and what was in its place.
struct LeftOut {
    id: Id,
    lsn: Lsn,
    input: Vec<u8>,
    in_end: Option<Lsn>,
    closed: Option<Lsn>,
    reset: Option<Lsn>,
    end_held: bool,
    records: Vec<(Lsn, Kind)>,
    owed: VecDeque<Owed>,
}

struct Turn {
    id: Id,
    since: u64,
    until: u64,
    /// Whether it said anything since it has the turn. If so, the machine works on that.
    asked: bool,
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
    pub covers: Vec<Cover>,
    log: VecDeque<Record>,
    first: Lsn,
    cursor: Lsn,
    next_id: Id,
    turn: Option<Turn>,
    queue: queue::Queue,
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
    calming: bool,
    /// Until when nobody asks anything, so that none comes and goes while a point is taken.
    silent: Option<u64>,
    /// When one did, and whether that was with the last point.
    spoilt: Option<(u64, bool)>,
    /// When the machine last ended connections, also those that it ended again in a replay.
    ended: VecDeque<u64>,
    /// When the last replay was over.
    caught_up: u64,
    suspects: BTreeMap<(Lsn, Id), Suspect>,
    trial: Option<Trial>,
    /// Those that were left out in vain since the machine began to die, and whether that was for what
    /// the copy said, or because it died all the same.
    tried: BTreeMap<(Lsn, Id), bool>,
    tried_all: bool,
    /// Where the machine had last begun to say something when it last died.
    last_word: Lsn,
    /// The requests that the next copy has to do without: whose, and how each begins.
    pub cut: Vec<(Id, Vec<u8>)>,
    /// How many requests had no answer when their turn was over. What came in after them may have raced.
    pub overtaken: u64,
    /// Whether the machine may be gone. What clients ask then stays with them.
    paused: bool,
    /// Whether the first machine is about to make way for the second one.
    hurried: bool,
    /// Those that may have something for the far side, and those whose far side ended and that wait for
    /// a place in the log. A log keeps thousands that are long over, and nobody looks through them all.
    to_send: BTreeSet<Id>,
    to_end: BTreeSet<Id>,
    /// A point that counts holds what the machine said before this place.
    covered: Lsn,
    /// Points that are ready: up to where each holds everything, and before what place the requests came in that the
    /// machine has yet to outlive. And those requests, each with the time when the machine was given it.
    proving: VecDeque<(Lsn, Lsn)>,
    asking: BTreeMap<Lsn, u64>,
    /// For how long the machine had a request to work on. A copy has to do all that again since its point, and
    /// nothing else: what each point needs is counted from its beginning.
    worked: u64,
    worked_at: BTreeMap<String, u64>,
    /// Points that may hold more than what was read before they were ready: see [`Entry::Unread`].
    ahead: BTreeSet<String>,
    /// Those that said something since, and it has to be in a point before it leaves.
    owing: BTreeSet<Id>,
    /// What was taken from the log for the copy that catches up now. It is put back if that one fails.
    unsaid: Vec<Before>,
    /// The point which that copy is from, and where the log ended when it began.
    from: Option<From>,
    /// The machine that would take the place of this one, and why the last such was given up.
    second: Option<second::Second>,
    second_why: Option<String>,
    /// Nobody goes on from the end of the log: the copy stands there, to be looked at.
    pub stands: bool,
    actions: Vec<Action>,
    entries: Vec<Entry>,
}

/// Whether a kernel may not know this connection any more that was over before `end`. One that broke is gone at once. One
/// that the machine ended is remembered for a minute, unless there were too many such.
fn is_forgotten(c: &Conn, end: Lsn, ended: usize) -> bool {
    c.reset.is_some_and(|at| at < end) || (c.out_end.is_some_and(|at| at < end) && ended > MOST_REMEMBERED)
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
            covers: Vec::new(),
            log: VecDeque::new(),
            first: 0,
            cursor: 0,
            next_id: 1,
            turn: None,
            queue: queue::Queue::default(),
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
            calming: false,
            silent: None,
            spoilt: None,
            ended: VecDeque::new(),
            caught_up: 0,
            suspects: BTreeMap::new(),
            last_word: 0,
            cut: Vec::new(),
            trial: None,
            tried: BTreeMap::new(),
            tried_all: false,
            overtaken: 0,
            paused: false,
            hurried: false,
            to_send: BTreeSet::new(),
            to_end: BTreeSet::new(),
            covered: 0,
            proving: VecDeque::new(),
            asking: BTreeMap::new(),
            worked: 0,
            worked_at: BTreeMap::new(),
            ahead: BTreeSet::new(),
            owing: BTreeSet::new(),
            unsaid: Vec::new(),
            from: None,
            second: None,
            second_why: None,
            stands: false,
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
        let of = |c: &Conn| c.input.end() - c.input.base() + c.output.end() - c.output.base() + c.early.len() as u64;
        let bytes: u64 = self.conns.values().map(of).sum();
        bytes + self.log.len() as u64 * RECORD_BYTES
    }

    /// How much a copy said on this connection beyond the log. Nobody gets that before it is believed.
    pub fn unbelieved(&self, id: Id) -> usize {
        self.conns.get(&id).map_or(0, |c| c.early.len())
    }

    /// How much the machine said on this connection that has not left yet.
    pub fn unsent(&self, id: Id) -> usize {
        self.conns.get(&id).filter(|c| !c.owed.is_empty() && !c.far_gone).map_or(0, |c| (c.output.end() - c.far_sent) as usize)
    }

    /// How many clients and services wait for what leaves only once it is in a point.
    pub fn waits_for_point(&self) -> usize {
        self.owed().filter(|(id, _)| !self.conns[id].far_gone).count()
    }

    /// How long the machine has worked since its newest point that is ready.
    pub fn behind(&self) -> Option<u64> {
        let newest = self.points.iter().rfind(|p| p.end.is_some())?;
        Some(self.worked - self.worked_at.get(&newest.name).copied().unwrap_or(0))
    }

    /// How many requests the machine had at once when it was the most, with queued turns.
    pub fn most_at_once(&self) -> usize {
        self.queue.most
    }

    /// Those that said something which no point that is ready holds, and where that begins.
    pub fn owed(&self) -> impl Iterator<Item = (Id, Lsn)> {
        self.owing.iter().filter_map(|id| Some((*id, self.conns.get(id)?.owed.front()?.lsn)))
    }

    /// Gives up points, the oldest first, while the log is longer than it may be. Without any point the
    /// machine cannot come back, so whoever takes them has to take the next one soon. That is still
    /// better than a gate that runs out of memory. Says whether anything was dropped.
    pub fn relieve(&mut self) -> bool {
        if !self.is_longer() {
            return false;
        }
        self.grown = 0;
        self.held = self.held_for_points();
        let over = self.held > self.limit;
        while self.held > self.limit {
            // The second machine is the first to go, if it is what the log is kept for.
            let low = self.points.iter().map(|p| p.low).min().unwrap_or(self.cursor);
            if self.second.as_ref().is_some_and(|s| s.cursor < low) {
                self.leave_second(format!("it is more than {} MiB behind", self.limit >> 20));
                self.held = self.held_bytes();
                continue;
            }
            let Some(p) = self.points.first() else {
                self.trim();
                self.held = self.held_for_points();
                break;
            };
            let (name, open) = (p.name.clone(), p.end.is_none());
            self.forget(&name).expect("it was just there");
            self.outgrown |= open;
            self.held = self.held_for_points();
        }
        over
    }

    /// Whether enough has come in to matter. Adding it all up takes a while.
    pub fn is_longer(&self) -> bool {
        self.state == State::Live && !self.paused && self.grown >= self.limit / 16
    }

    /// How much is held for the points. The rest is for those who have not received it yet, and no point goes for that.
    fn held_for_points(&self) -> u64 {
        let said = self.said_from();
        let rest = self.conns.iter().map(|(id, c)| said.get(id).copied().unwrap_or(c.output.end()) - c.output.base());
        self.held_bytes() - rest.sum::<u64>()
    }

    /// Where the output begins that has a record in the log, for each connection that has any.
    fn said_from(&self) -> BTreeMap<Id, u64> {
        let mut said = BTreeMap::new();
        for r in &self.log {
            if let Kind::Out { from, .. } = r.kind {
                said.entry(r.id).or_insert(from);
            }
        }
        said
    }

    // --- The log on disk ---

    /// Hands over everything that is still needed, as entries that rebuild it, one at a time: a second
    /// copy of the whole log may not fit in the memory.
    pub fn snapshot<E>(&self, mut each: impl FnMut(Entry) -> Result<(), E>) -> Result<(), E> {
        each(Entry::First { lsn: self.first, next_id: self.next_id })?;
        let said = self.said_from();
        for (id, c) in &self.conns {
            // What is before the log's front has no record of its own any more.
            each(Entry::Conn {
                id: *id,
                side: c.side,
                port: c.port,
                opened: c.opened,
                cover: c.cover,
                bases: (c.input.base(), c.output.base()),
                ends: [c.in_end, c.out_end, c.reset, c.closed],
            })?;
            let rest = c.output.copy(c.output.base(), said.get(id).copied().unwrap_or(c.output.end()));
            if !rest.is_empty() {
                each(Entry::Rest { id: *id, bytes: rest })?;
            }
            if c.cover > 0 && c.before != (0, true) {
                each(Entry::Count { id: *id, answers: c.before.0, heard: c.before.1 })?;
            }
            if c.side == Side::Service && !c.far_kept && c.far_wanted && (c.far_up || c.far_gone) {
                each(Entry::FarOver { id: *id })?;
            }
        }
        for (_, r) in self.records() {
            let (id, at) = (r.id, r.at);
            each(match r.kind {
                Kind::Open => {
                    let c = &self.conns[&id];
                    Entry::Open { id, side: c.side, port: c.port, cover: c.cover, at }
                }
                Kind::In { from, to } => Entry::In { id, at, bytes: self.conns[&id].input.copy(from, to) },
                Kind::Out { from, to } => Entry::Out { id, at, bytes: self.conns[&id].output.copy(from, to) },
                Kind::InEnd => Entry::InEnd { id, at },
                Kind::OutEnd => Entry::OutEnd { id, at },
                Kind::Reset => Entry::Reset { id, at },
                Kind::Break => Entry::Break { id, at },
                Kind::Void => Entry::Gap { at },
                Kind::Unsaid { from } => Entry::Unsaid { id, at, from },
            })?;
        }
        let asked = self.turn.as_ref().filter(|t| t.asked).map(|t| t.id);
        asked.into_iter().chain(self.queue.unanswered()).try_for_each(|id| each(Entry::Turn { id }))?;
        each(Entry::Covered { lsn: self.covered })?;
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
        self.recall_turn(&e);
        let lsn = self.end();
        let mut record = |id, kind, at: u64| {
            self.log.push_back(Record { id, kind, at });
            // Time goes on from where it was, so that a replay at the original pace still works.
            self.now = self.now.max(at);
        };
        match e {
            Entry::First { lsn, next_id } => (self.first, self.cursor, self.next_id) = (lsn, lsn, next_id),
            Entry::Conn { id, side, port, opened, cover, bases, ends } => {
                let mut c = Conn { cover, ..Conn::new(side, port, opened) };
                (c.input, c.output) = (Tape::starting_at(bases.0), Tape::starting_at(bases.1));
                [c.in_end, c.out_end, c.reset, c.closed] = ends;
                (c.far_got, c.far_noted) = (bases.1, bases.1);
                self.conns.insert(id, c);
            }
            Entry::Count { id, answers, heard } => {
                let c = self.conn(id);
                (c.answers, c.heard, c.before) = (answers, heard, (answers, heard));
            }
            Entry::Rest { id, bytes } => self.conn(id).output.push(&bytes),
            Entry::Far { id, .. } => self.far_known(id),
            Entry::Got { id, to } => self.far_has(id, to),
            Entry::FarOver { id } => {
                if let Some(c) = self.conns.get_mut(&id) {
                    c.far_kept = false;
                }
            }
            Entry::Open { id, side, port, cover, at } => {
                record(id, Kind::Open, at);
                self.conns.entry(id).or_insert(Conn { cover, ..Conn::new(side, port, lsn) });
                self.next_id = self.next_id.max(id + 1);
                self.note(id, lsn, Kind::Open);
            }
            Entry::In { id, at, bytes } => {
                let t = &mut self.conns.get_mut(&id).expect("opened before").input;
                let from = t.end();
                t.push(&bytes);
                record(id, Kind::In { from, to: t.end() }, at);
                self.conn(id).heard = true;
            }
            Entry::Out { id, at, bytes } => {
                let c = self.conns.get_mut(&id).expect("opened before");
                c.unread.drain(..bytes.len().min(c.unread.len()));
                let t = &mut c.output;
                let from = t.end();
                t.push(&bytes);
                let kind = Kind::Out { from, to: t.end() };
                record(id, kind, at);
                self.note(id, lsn, kind);
            }
            Entry::InEnd { id, at } => {
                record(id, Kind::InEnd, at);
                self.conn(id).in_end = Some(lsn);
            }
            Entry::OutEnd { id, at } => {
                record(id, Kind::OutEnd, at);
                self.conn(id).out_end = Some(lsn);
                self.note(id, lsn, Kind::OutEnd);
            }
            Entry::Reset { id, at } => {
                record(id, Kind::Reset, at);
                self.conn(id).reset = Some(lsn);
                self.note(id, lsn, Kind::Reset);
                let c = self.conn(id);
                c.reset_owed = !c.owed.is_empty();
            }
            Entry::Break { id, at } => {
                record(id, Kind::Break, at);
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
                self.owing.remove(&id);
            }
            Entry::Gap { at } => record(0, Kind::Void, at),
            Entry::Unsaid { id, at, from } => record(id, Kind::Unsaid { from }, at),
            Entry::Unsay { id, lsn, to } => self.unsay(id, lsn, to),
            Entry::Covered { lsn } => self.cover(lsn),
            Entry::Point(p) => {
                // The log does not say which of what is unread came with which point.
                self.ahead.insert(p.name.clone());
                self.points.retain(|known| known.name != p.name);
                self.points.push(p);
            }
            Entry::Forget { name, first } => {
                self.points.retain(|p| p.name != name);
                self.drop_before(first);
            }
            Entry::Cut { id, lsn } => _ = self.cut_from(id, lsn),
            Entry::Unread { id, at, bytes } => {
                if let Some(c) = self.conns.get_mut(&id) {
                    let known = (c.output.end() + c.unread.len() as u64).checked_sub(at).expect("all before it is there");
                    c.unread.extend(bytes.iter().skip(known as usize));
                }
            }
            Entry::Ends { .. }
            | Entry::Kernel(_)
            | Entry::Turn { .. }
            | Entry::Mirror { .. }
            | Entry::Acked { .. }
            | Entry::OnDisk { .. }
            | Entry::Call { .. } => {}
        }
    }

    /// Whoever asked last has the turn until it is answered. Others could overtake it otherwise.
    fn recall_turn(&mut self, e: &Entry) {
        let lsn = self.end();
        match e {
            Entry::In { id, .. } | Entry::Turn { id } if self.conns.get(id).is_some_and(|c| c.side == Side::Client) => match self.turns {
                Turns::Strict { .. } => self.turn = Some(Turn { id: *id, since: 0, until: 0, asked: true }),
                Turns::Queued { .. } => self.queue.recall(*id, self.conns.get_mut(id).expect("just seen"), lsn),
                Turns::Free => {}
            },
            Entry::Out { id, .. } if matches!(self.turns, Turns::Queued { .. }) => {
                if let Some(c) = self.conns.get_mut(id) {
                    (c.said_at, c.runs_on) = (lsn, c.runs_on || !self.queue.waits_for(*id));
                }
                self.end_turn(*id);
            }
            Entry::Out { id, .. }
            | Entry::OutEnd { id, .. }
            | Entry::Reset { id, .. }
            | Entry::Break { id, .. }
            | Entry::Cut { id, .. }
            | Entry::Unsaid { id, .. } => {
                self.end_turn(*id);
            }
            _ => {}
        }
    }

    /// That was all of the log on disk.
    pub fn recalled(&mut self) {
        // The machine will not say this again. Where the connection broke off since, nobody waits for it.
        let waits = |c: &Conn| !c.unread.is_empty() && c.reset.is_none();
        let unread = self.conns.iter_mut().filter(|(_, c)| waits(c)).map(|(id, c)| (*id, std::mem::take(&mut c.unread)));
        for (id, bytes) in unread.collect::<Vec<_>>() {
            self.recall(Entry::Out { id, at: self.now, bytes });
        }
        self.state = State::Lost;
        let clients = self.conns.iter().filter(|(_, c)| c.side == Side::Client && c.input.end() > 0).map(|(id, _)| *id);
        self.queue.recalled(clients, self.end());
        self.points.retain(|p| p.end.is_some());
        for c in self.conns.values_mut() {
            c.far_gone = true;
            c.far_wanted = true;
        }
    }

    pub fn now(&self) -> u64 {
        self.now
    }

    /// Forgets what a log on disk says of the time before `low`. No machine runs yet, so only the points count, and
    /// what clients and services may not have yet.
    fn drop_before(&mut self, low: Lsn) {
        let need = self.drop_records(low);
        self.conns.retain(|id, c| {
            let (input, output) = need.get(id).copied().unwrap_or_default();
            c.input.trim(input.unwrap_or(c.input.end()));
            let got = if c.far_kept { c.far_got } else { c.output.end() };
            c.output.trim(output.unwrap_or(got).min(got));
            !c.over_before(low) || c.far_kept
        });
        self.cursor = self.cursor.max(self.first);
    }

    /// Writes down the ends and breaks of the far sides that can be delivered now. An end waits while a point is
    /// taken, since the kernel in that point could not say whether it heard it. And it waits until the
    /// machine has let its connection in: nothing else could be delivered before that.
    fn log_ends(&mut self) {
        if self.state != State::Live || self.window_open() {
            return;
        }
        for id in std::mem::take(&mut self.to_end) {
            let Some(c) = self.conns.get(&id).filter(|c| c.reset.is_none()) else {
                continue;
            };
            let ends = c.end_held && c.in_end.is_none();
            let breaks = c.far_gone && !((ends || c.in_end.is_some()) && c.out_end.is_some());
            if (ends || breaks) && !c.is_through() {
                self.to_end.insert(id);
                continue;
            }
            // Its last request is answered first, or its turn runs out. A break would hide the answer from
            // us, and nobody could say when the next request may follow.
            let answers = self.turn.as_ref().is_some_and(|t| t.id == id && t.asked) || self.queue.waits_for(id);
            if ends {
                let lsn = self.append(id, Kind::InEnd);
                let c = self.conn(id);
                (c.in_end, c.end_held) = (Some(lsn), false);
                if c.out_end.is_some() {
                    self.end_turn(id);
                }
            }
            if breaks && answers {
                self.to_end.insert(id);
            } else if breaks {
                let lsn = self.append(id, Kind::Break);
                self.conn(id).reset = Some(lsn);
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
        self.queue.fetched(id);
        let Some(c) = self.conns.get_mut(&id).filter(|c| c.reset.is_none()) else {
            return self.far_silent(id);
        };
        c.asked_at = None;
        c.heard = true;
        let from = c.input.end();
        c.input.push(bytes);
        let to = c.input.end();
        let lsn = self.append(id, Kind::In { from, to });
        let c = self.conn(id);
        if c.side == Side::Client && c.asks.is_none() {
            c.asks = Some(lsn);
            self.asking.insert(lsn, self.now);
        }
        if let Some(t) = self.turn.as_mut().filter(|t| t.id == id) {
            t.asked = true;
        }
        self.queue.spoke(id, lsn, bytes.len());
        self.advance();
    }

    pub fn far_ended(&mut self, id: Id) {
        self.queue.fetched(id);
        let Some(c) = self.conns.get_mut(&id).filter(|c| c.in_end.is_none() && c.reset.is_none()) else {
            return self.far_silent(id);
        };
        c.end_held = true;
        self.over_there(id);
    }

    /// The far side broke off, or was never there.
    pub fn far_broke(&mut self, id: Id) {
        self.queue.fetched(id);
        let Some(c) = self.conns.get_mut(&id) else {
            return self.far_silent(id);
        };
        c.far_up = false;
        c.far_gone = true;
        self.over_there(id);
    }

    fn over_there(&mut self, id: Id) {
        self.to_end.insert(id);
        self.log_ends();
        // Its last request may still be on the way through the machine, and then nobody may overtake it.
        // An end alone is soon dealt with, and most software has nothing to say to it.
        let noticed = self.conns.get(&id).is_some_and(|c| !c.end_held && !c.far_gone);
        self.queue.ended(id, self.now, noticed);
        if let Some(t) = self.turn.as_mut().filter(|t| t.id == id && !t.asked) {
            t.until = t.until.min(self.now + END_PATIENCE_MS);
            // Nobody waits for an end that cannot be told yet, and to a break there is no answer.
            if !noticed {
                self.turn = None;
            }
        }
        self.advance();
    }

    /// The far side was ready, but there was nothing to read after all.
    pub fn far_silent(&mut self, id: Id) {
        self.queue.fetched(id);
        self.queue.silent(id);
        self.pass_turn(id);
        self.admit();
    }

    pub fn far_connected(&mut self, id: Id) {
        self.conn(id).far_up = true;
        self.to_send.insert(id);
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
        let missing = |c: &Conn| c.side == Side::Service && c.port == port && c.near == Near::None;
        let known = self.conns.iter().find(|(_, c)| self.state != State::Live && missing(c));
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
        match compare(&self.excuses, c, c.written, bytes, old) {
            Ok(excused) => self.counts.excused += excused,
            Err(why) => return self.refuse(format!("connection {id}, {why}")),
        }
        if old < bytes.len() && c.out_end.is_some() {
            let more = bytes[old..].len().min(24);
            let why = format!(
                "connection {id}: the machine ended it after {} bytes before, and now goes on with \"{}\"",
                c.output.end(),
                bytes[old..old + more].escape_ascii()
            );
            return self.refuse(why);
        }
        c.written += bytes.len() as u64;
        self.counts.compared += old as u64;
        self.progress = self.now;
        if old < bytes.len() && self.state == State::Replaying {
            c.early.extend(&bytes[old..]);
        } else if old < bytes.len() {
            c.asked_at = Some(self.now);
            let from = c.output.end();
            c.output.push(&bytes[old..]);
            let to = c.output.end();
            self.append(id, Kind::Out { from, to });
            let asks_more = self.waiting_set.contains(&id);
            self.queue.answer(id, self.conns.get_mut(&id).expect("it just spoke"), self.now, asks_more);
            self.pass_turn(id);
            self.log_ends();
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
            self.log_ends();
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
            self.broke_off(id);
            self.end_turn(id);
        }
        self.advance();
    }

    fn broke_off(&mut self, id: Id) {
        let lsn = self.append(id, Kind::Reset);
        let c = self.conn(id);
        c.reset = Some(lsn);
        // What a copy said before it was believed is on its way only after this.
        if c.owed.is_empty() && !(c.far_up && c.far_sent < c.output.end()) {
            self.actions.push(Action::ResetFar(id));
        } else {
            c.reset_owed = true;
        }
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

    /// Whether nothing is taken from this connection of the machine now, and so nothing should be asked there either:
    /// what it says around a capture must not be half in the point, if nobody can say it again.
    pub fn is_hushed(&self, id: Id) -> bool {
        (self.calming || self.window_open()) && self.conns.get(&id).is_some_and(Conn::is_covered)
    }

    /// Whether the machine's kernel may not remember each connection that it ended lately. Then no copy could say whether
    /// one that comes and goes while its point is taken was before the capture or after it.
    pub fn forgets(&self) -> bool {
        self.ended_lately() > MOST_REMEMBERED || self.spoilt.is_some_and(|(at, _)| self.now < at + REMEMBERED_MS)
    }

    fn ended_lately(&self) -> usize {
        self.ended.iter().filter(|at| **at + REMEMBERED_MS > self.now).count()
    }

    /// Whether the machine has answered everything, and waits for no service.
    pub fn is_at_rest(&self) -> bool {
        let waits = |c: &Conn| c.side == Side::Service && !c.over() && c.asked_at.is_some();
        self.asking.is_empty() && !self.turn.as_ref().is_some_and(|t| t.asked) && !self.conns.values().any(waits)
    }

    /// A point is about to begin once what such connections still say has come, and if the machine forgets, once it is at
    /// rest. Or that is over.
    pub fn calm(&mut self, calming: bool) {
        self.calming = calming;
        if calming && self.forgets() {
            self.silent = Some(self.now + HELD_MS);
        }
        self.let_speak();
    }

    /// Nobody is kept from asking any more once no point is taken.
    fn let_speak(&mut self) {
        if !self.calming && !self.window_open() {
            self.silent = None;
        }
        self.admit();
    }

    /// One that came and went while this point was taken, if a copy may not know whether it did.
    fn came_and_went(&self, p: &Point) -> Option<Id> {
        let end = p.end?;
        let over = |c: &Conn| is_forgotten(c, end, p.ended);
        self.conns.iter().find(|(id, c)| (c.opened >= p.begin || p.outside.contains(id)) && over(c)).map(|(id, _)| *id)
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
        self.abandon();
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
                Kind::Out { .. } | Kind::OutEnd | Kind::Reset | Kind::Break | Kind::Void | Kind::Unsaid { .. } => true,
            }
        };
        let low = self.records().find(|(_, r)| !certain(r)).map_or(self.end(), |(lsn, _)| lsn).min(self.cursor);
        let waits = |c: &Conn| c.side == Side::Client && matches!(c.near, Near::None | Near::Connecting);
        let outside = self.conns.iter().filter(|(_, c)| waits(c)).map(|(id, _)| *id).collect();
        let p = Point { name: name.into(), low, begin: self.end(), end: None, outside, said: BTreeMap::new(), ended: 0 };
        self.entries.push(Entry::Point(p.clone()));
        self.points.push(p);
        self.worked_at.retain(|known, _| self.points.iter().any(|p| p.name == *known));
        self.ahead.retain(|known| self.points.iter().any(|p| p.name == *known));
        self.worked_at.insert(name.into(), self.worked);
        // Without a point before this one, the log may still hold what this one does not need.
        self.trim();
        Ok(low)
    }

    /// The point is ready, so its moment is behind us.
    pub fn mark_end(&mut self, name: &str) -> Result<(), String> {
        let end = self.end();
        let too_much =
            std::mem::take(&mut self.outgrown).then(|| format!("more than {} MiB went by before {name} was ready", self.limit >> 20));
        let ended = self.ended_lately();
        let p = self.points.iter_mut().find(|p| p.name == name).ok_or(too_much.unwrap_or(format!("{name} is not marked")))?;
        if p.end.is_none() {
            (p.end, p.ended) = (Some(end), ended);
            let p = p.clone();
            let spoilt = self.came_and_went(&p);
            // For the next one everybody is held. If that does not help either, such a point is better than none.
            if let Some(id) = spoilt.filter(|_| !self.spoilt.is_some_and(|(_, last)| last)) {
                self.spoilt = Some((self.now, true));
                self.forget(name)?;
                return Err(format!("connection {id} came and went while the point was taken"));
            }
            self.spoilt = if spoilt.is_some() { Some((self.now, false)) } else { self.spoilt.map(|(at, _)| (at, false)) };
        }
        let p = self.points.iter().find(|p| p.name == name).expect("just seen");
        let begin = p.begin;
        self.entries.push(Entry::Point(p.clone()));
        self.proving.push_back((begin, end));
        self.release_ends();
        self.let_speak();
        Ok(())
    }

    /// Where the machine was at the capture, on each connection where that is known.
    pub fn had_said(&mut self, name: &str, said: BTreeMap<Id, u64>) {
        if let Some(p) = self.points.iter_mut().find(|p| p.name == name && p.end.is_none()) {
            p.said = said;
        }
    }

    /// The machine had said more by the time of this point than was read before it was ready.
    pub fn is_ahead(&mut self, name: &str) {
        self.ahead.insert(name.into());
    }

    /// Gives up a point that nobody will say the end of. The ends of connections wait for that.
    pub fn abandon(&mut self) {
        while let Some(orphan) = self.points.iter().find(|p| p.end.is_none()).map(|p| p.name.clone()) {
            self.forget(&orphan).expect("just seen");
        }
    }

    pub fn forget(&mut self, name: &str) -> Result<(), String> {
        let i = self.points.iter().position(|p| p.name == name).ok_or(format!("{name} is not marked"))?;
        self.points.remove(i);
        self.release_ends();
        self.let_speak();
        self.trim();
        self.note_far();
        self.entries.push(Entry::Forget { name: name.into(), first: self.first });
        Ok(())
    }

    /// Lets go of what is in a point, once the machine has outlived all that is in it as well.
    fn outlive(&mut self) {
        while let Some((lsn, end)) = self.proving.front().copied() {
            while self.asking.first_entry().is_some_and(|e| *e.get() + AT_ONCE_MS <= self.now) {
                self.asking.pop_first();
            }
            if !self.owing.is_empty() && self.asking.first_key_value().is_some_and(|(at, _)| *at < end) {
                return;
            }
            self.proving.pop_front();
            if !(self.covers.is_empty() && self.owing.is_empty()) {
                self.entries.push(Entry::Covered { lsn });
            }
            self.cover(lsn);
        }
    }

    /// What was said before `lsn` may leave.
    fn cover(&mut self, lsn: Lsn) {
        self.covered = self.covered.max(lsn);
        let (conns, to_send, covered) = (&mut self.conns, &mut self.to_send, self.covered);
        self.owing.retain(|id| {
            let Some(c) = conns.get_mut(id) else { return false };
            while c.owed.pop_front_if(|o| o.lsn < covered).is_some() {
                to_send.insert(*id);
            }
            !c.owed.is_empty()
        });
    }

    /// Keeps count of what the machine said, and holds it if it has to be in a point before it leaves.
    fn note(&mut self, id: Id, lsn: Lsn, kind: Kind) {
        let c = self.conns.get_mut(&id).expect("a connection in the log");
        let from = match kind {
            Kind::Out { from, .. } => from,
            Kind::OutEnd | Kind::Reset => c.output.end(),
            Kind::Open if c.side == Side::Service => 0,
            _ => return,
        };
        if let Some(at) = c.asks.take() {
            self.asking.remove(&at);
        }
        // A call to a service is due to a request, and if only one waits it is due to that one.
        if c.side == Side::Service && self.asking.len() == 1 {
            self.asking.clear();
        }
        let owed = Owed { lsn, from, answers: c.answers, heard: c.heard };
        c.answers = c.answers.saturating_add(u32::from(std::mem::take(&mut c.heard)));
        if c.answers <= c.cover || !c.owed.is_empty() {
            c.owed.push_back(owed);
            self.owing.insert(id);
        } else {
            // Its opening is over. The count may begin anew with a shorter log, and this must not.
            c.cover = 0;
        }
    }

    /// Takes back what the machine did on this connection from `lsn` on, since nobody heard of it. Of the first of
    /// that, if it is an output, the bytes before `to` stay.
    fn unsay(&mut self, id: Id, lsn: Lsn, to: Option<u64>) {
        let (first, log) = (self.first, &mut self.log);
        let c = self.conns.get_mut(&id).expect("a connection in the log");
        // Where the answer begins that each of them belongs to. The copy has answered once it is past that.
        let mut begins = None;
        for o in &c.owed {
            begins = begins.filter(|_| !o.heard).or(Some(o.from));
            let kind = &mut log[(o.lsn - first) as usize].kind;
            match (*kind, to) {
                _ if o.lsn < lsn => continue,
                (Kind::Out { from, .. }, Some(to)) if o.lsn == lsn => {
                    *kind = Kind::Out { from, to };
                    continue;
                }
                (Kind::OutEnd, _) => (c.out_end, c.closed) = (None, None),
                (Kind::Reset, _) => (c.reset, c.reset_owed) = (None, false),
                _ => {}
            }
            *kind = Kind::Unsaid { from: begins.expect("just set") };
        }
        let at = c.owed.partition_point(|o| o.lsn < lsn);
        let left = at + usize::from(to.is_some());
        let Some(o) = c.owed.get(at).copied() else { return };
        c.output.cut(to.unwrap_or(o.from));
        // Counted from the first of them that is gone. Too few only means that more is held.
        c.answers = o.answers + u32::from(to.is_some() && o.heard);
        c.heard |= c.owed.iter().skip(left).any(|o| o.heard);
        c.owed.truncate(left);
        if c.owed.is_empty() {
            self.owing.remove(&id);
        }
    }

    /// Nobody heard what still waits for a point. The copy from this one holds some of it, and that counts. The rest
    /// the copy may say anew. `next` tells where each connection stands in the copy.
    fn take_back(&mut self, next: &mut BTreeMap<Id, Place>) {
        for id in self.owing.iter().copied().collect::<Vec<_>>() {
            let Some(place) = next.get(&id).copied().filter(|p| p.near != Near::Gone) else { continue };
            let c = &self.conns[&id];
            // What was heard has to be said again, however far the copy is.
            let end = place.written.max(c.free());
            let kind = |o: &Owed| (o.lsn, self.log[(o.lsn - self.first) as usize].kind);
            let is_lost = |(_, kind): &(Lsn, Kind)| match kind {
                Kind::Out { to, .. } => *to > end,
                Kind::OutEnd => !place.ended,
                Kind::Open => place.near == Near::None,
                _ => true,
            };
            // What came after the first of them goes with it.
            let records: Vec<_> = c.owed.iter().map(kind).skip_while(|r| !is_lost(r)).collect();
            if records.is_empty() {
                continue;
            }
            let mut before = Before {
                id,
                records: records.clone(),
                whole: None,
                output: c.output.copy(end.min(c.output.end()), c.output.end()),
                out_end: c.out_end,
                reset: c.reset,
                closed: c.closed,
                answers: c.answers,
                heard: c.heard,
                owed: c.owed.clone(),
                reset_owed: c.reset_owed,
            };
            if records[0].1 == Kind::Open {
                // The copy does not know this service yet, and the service does not know of the call.
                let first = self.first;
                let its = self.log.iter_mut().enumerate().filter(|(_, r)| r.id == id && r.kind != Kind::Void);
                before.records = its.map(|(i, r)| (first + i as u64, std::mem::replace(&mut r.kind, Kind::Void))).collect();
                before.whole = self.conns.remove(&id);
                self.owing.remove(&id);
                next.remove(&id);
            } else {
                let (lsn, kind) = records[0];
                self.unsay(id, lsn, matches!(kind, Kind::Out { from, .. } if from < end).then_some(end));
            }
            self.unsaid.push(before);
        }
    }

    /// The copy for which this was taken from the log did not catch up.
    fn say_again(&mut self) {
        self.from = None;
        for b in std::mem::take(&mut self.unsaid) {
            for (lsn, kind) in b.records {
                self.log[(lsn - self.first) as usize].kind = kind;
            }
            if let Some(c) = b.whole {
                self.conns.insert(b.id, c);
            } else {
                let c = self.conn(b.id);
                c.output.push(&b.output);
                (c.out_end, c.reset, c.closed) = (b.out_end, b.reset, b.closed);
                (c.answers, c.heard, c.owed, c.reset_owed) = (b.answers, b.heard, b.owed, b.reset_owed);
            }
            self.owing.insert(b.id);
        }
    }

    /// The copy has caught up. What was taken from the log for it is gone for good. Another point that may hold that is
    /// one of a machine that never was.
    fn settle(&mut self) {
        let Some(from) = self.from.take() else { return };
        let mut gone = Lsn::MAX;
        for b in std::mem::take(&mut self.unsaid) {
            gone = b.records.iter().map(|(lsn, _)| *lsn).fold(gone, Lsn::min);
            if b.whole.is_some() {
                self.entries.push(Entry::Void { id: b.id });
                continue;
            }
            let lsn = b.records[0].0;
            let to = if let Kind::Out { to, .. } = self.log[(lsn - self.first) as usize].kind { Some(to) } else { None };
            self.entries.push(Entry::Unsay { id: b.id, lsn, to });
        }
        // What is left was in the copy from the start.
        if !from.second {
            self.proving.push_back((from.end, self.end()));
        }
        let stay = self.without(&from.point, gone);
        for p in self.points.extract_if(.., |p| !stay.contains(&p.name)) {
            self.entries.push(Entry::Forget { name: p.name, first: self.first });
        }
    }

    /// The points that cannot hold what is gone from `gone` on, for a machine that came from this one.
    fn without(&self, from: &str, gone: Lsn) -> BTreeSet<String> {
        // One that is newer may hold it even if it was read later.
        let mut newer = self.points.iter().all(|p| p.name != from);
        let holds = |p: &&Point| {
            newer |= p.name == from;
            p.name == from || p.end.is_some_and(|end| end <= gone) && !(newer && gone < Lsn::MAX && self.ahead.contains(&p.name))
        };
        self.points.iter().filter(holds).map(|p| p.name.clone()).collect()
    }

    fn release_ends(&mut self) {
        self.log_ends();
        self.advance();
    }

    /// Drops what no kept point can need.
    fn trim(&mut self) {
        let unsaid = self.unsaid.iter().flat_map(|b| &b.records).map(|(lsn, _)| *lsn);
        let out = self.trial.iter().flat_map(|t| &t.out).map(|o| o.lsn).chain(unsaid).chain(self.owed().map(|(_, lsn)| lsn));
        let low = self.points.iter().map(|p| p.low).min().unwrap_or(self.cursor).min(self.cursor);
        let low = out.chain(self.second.iter().map(|s| s.cursor)).fold(low, Lsn::min);
        let need = self.drop_records(low);
        self.conns.retain(|id, c| {
            let (input, output) = need.get(id).copied().unwrap_or_default();
            c.input.trim(input.unwrap_or(c.fed).min(c.fed));
            let unsent = c.far_done();
            c.output.trim(output.unwrap_or(c.written).min(c.written).min(unsent));
            let waits = !c.far_gone && (c.reset_owed || !c.owed.is_empty());
            !(c.over_before(low) && c.near == Near::Gone && unsent == c.output.end() && !waits && !c.far_kept)
        });
    }

    /// Drops the records before `low`, and says where the bytes of the others begin for each connection.
    fn drop_records(&mut self, low: Lsn) -> BTreeMap<Id, (Option<u64>, Option<u64>)> {
        let n = low.saturating_sub(self.first).min(self.log.len() as u64);
        for r in self.log.drain(..n as usize) {
            let Some(c) = self.conns.get_mut(&r.id) else { continue };
            match r.kind {
                Kind::In { .. } => c.before.1 = true,
                Kind::Open if c.side == Side::Client => {}
                Kind::Open | Kind::Out { .. } | Kind::OutEnd | Kind::Reset => {
                    c.before = (c.before.0.saturating_add(c.before.1.into()), false);
                }
                Kind::InEnd | Kind::Break | Kind::Void | Kind::Unsaid { .. } => {}
            }
        }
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

    /// Keeps of a log that was read from the disk only what the newest point needs. Says which one that is.
    pub fn keep_newest(&mut self) -> Option<Point> {
        let newest = self.points.pop()?;
        self.points = vec![newest.clone()];
        self.drop_before(newest.low);
        Some(newest)
    }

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
        self.let_go();
        let failed = self.trial.as_ref().is_some_and(|t| t.ran);
        if failed {
            self.put_back(died.is_none());
        }
        if self.trial.is_none() && (failed || died.is_some()) {
            let (reached, lived) = died.unwrap_or((self.cursor, 0));
            self.look_for_poison(reached, lived, died.is_some());
        }
    }

    fn let_go(&mut self) {
        self.state = State::Lost;
        self.cut.clear();
        for p in self.points.extract_if(.., |p| p.end.is_none()) {
            self.entries.push(Entry::Forget { name: p.name, first: self.first });
        }
        self.release_ends();
        self.put_down();
    }

    /// Looks for a request that the machine dies of, and leaves the likeliest one out for the next copy.
    /// It waited for its answer at each death in a row. Which one it is of several is a guess, but not
    /// one that can do harm: see [`Trial`].
    fn look_for_poison(&mut self, reached: Lsn, lived: u64, died: bool) {
        // Where the machine last began to say something, and since when each client waits for an answer.
        // The rest of an answer that began earlier is no sign of what it did with a later request. What
        // nobody asked for may be due to any earlier one, such as a message to someone who only listens.
        // A call to a service always is due to one.
        let (mut last_word, mut last_answer, mut last_unasked) = (self.first, self.first, self.first);
        #[derive(Default)]
        struct Asks {
            since: Option<(Lsn, u64)>,
            latest: Option<(Lsn, u64)>,
            /// It came in before the last answer began, and after what that was the answer to.
            behind: Option<(Lsn, u64)>,
        }
        let mut open: BTreeMap<Id, Asks> = BTreeMap::new();
        let mut answering: BTreeMap<Id, u64> = BTreeMap::new();
        for (lsn, r) in self.records() {
            let asks = open.entry(r.id).or_default();
            let service = self.conns.get(&r.id).is_some_and(|c| c.side == Side::Service);
            match r.kind {
                Kind::In { .. } => {
                    asks.since.get_or_insert((lsn, r.at));
                    asks.latest = Some((lsn, r.at));
                }
                Kind::Open | Kind::Out { .. } if service => (last_word, last_answer, last_unasked) = (lsn + 1, lsn + 1, lsn + 1),
                // To end a connection is an answer too.
                Kind::Out { .. } | Kind::OutEnd => {
                    let goes_on = answering.get(&r.id).is_some_and(|last| r.at < last + SAME_ANSWER_MS);
                    let begins = asks.since.take();
                    if begins.is_some() {
                        asks.behind = asks.latest.filter(|l| begins.is_some_and(|b| b.0 < l.0));
                        (last_word, last_answer) = (lsn + 1, lsn + 1);
                    } else if !goes_on {
                        (last_word, last_unasked) = (lsn + 1, lsn + 1);
                    }
                    if begins.is_some() || goes_on {
                        answering.insert(r.id, r.at);
                    }
                }
                // The machine did not die of a request that it broke off. A client that broke off itself
                // may still have asked for just that.
                Kind::Reset | Kind::Unsaid { .. } => *asks = Asks::default(),
                _ => {}
            }
        }
        // A copy may take requests that waited together in another order, and answer some before it dies.
        let again = lived < AT_ONCE_MS || (lived < SOON_MS && self.last_word == last_word);
        if !again {
            self.suspects.clear();
            self.tried.clear();
            self.tried_all = false;
        }
        self.last_word = last_word;
        let before = std::mem::take(&mut self.suspects);
        // A point that may hold the request would bring it back.
        let oldest = self.points.iter().filter_map(|p| p.end).min().unwrap_or(Lsn::MAX);
        let waits = |id: &Id| self.conns.get(id).is_some_and(|c| c.side == Side::Client && c.out_end.is_none());
        for (id, asks) in open.iter().filter(|(id, _)| waits(id)) {
            for (at, came) in asks.since.into_iter().chain(asks.behind).filter(|(at, _)| *at >= oldest) {
                let first = Suspect { times: 0, fresh: self.now < came + FRESH_MS, word: last_word, answer: last_answer };
                let mut s = before.get(&(at, *id)).copied().unwrap_or(first);
                // One that this copy was not given yet says nothing about its death.
                s.times += u32::from(died && at < reached);
                if s.times > 0 {
                    self.suspects.insert((at, *id), s);
                }
            }
        }
        // At the second death only one that is likely in every way. From the third on it may be any, and
        // the machine may have said something since that is not due to it.
        let likely = |((at, id), s): &(&(Lsn, Id), &Suspect)| match s.times {
            1 => false,
            2 => s.fresh && *at >= s.word.max(last_unasked) && open[id].since.is_some_and(|since| since.0 == *at),
            _ => true,
        };
        let left = || self.suspects.iter().filter(likely).filter(|(at, _)| !self.tried.contains_key(at));
        // Others may have come in while it was dying, and some may have waited for long. If all did, the
        // machine dies slowly, and the last one is as good as any.
        let fresh = || left().filter(|(_, s)| s.fresh);
        let one = fresh().find(|(at, s)| at.0 >= s.answer).or_else(|| fresh().next()).or_else(|| left().next_back()).map(|(at, _)| *at);
        let out = match one.filter(|_| self.tried.len() < MOST_TRIALS) {
            Some(one) => vec![one],
            // A copy may also have died by chance while one of them was left out, so they are all tried again.
            None if self.tried_all || self.tried.is_empty() => {
                self.tried.clear();
                self.tried_all = false;
                return;
            }
            // Without those that it cannot do without.
            None => {
                self.tried_all = true;
                self.suspects.iter().filter(likely).map(|(at, _)| *at).filter(|at| self.tried.get(at) != Some(&true)).collect()
            }
        };
        if out.len() > 1 || one.is_some_and(|one| out == [one]) {
            self.leave_out(&out);
        }
    }

    /// Whether something was left out for the next copy, or for the one that runs, and is not gone yet.
    pub fn is_trying(&self) -> bool {
        self.trial.is_some()
    }

    fn leave_out(&mut self, which: &[(Lsn, Id)]) {
        let points = self.points.clone();
        let mut out: Vec<LeftOut> = Vec::new();
        for (lsn, id) in which {
            // An earlier one of the same connection takes this one along.
            if !out.iter().any(|o| o.id == *id) {
                out.push(self.cut_from(*id, *lsn));
            }
        }
        self.cut = out.iter().map(|o| (o.id, o.input[..o.input.len().min(64)].to_vec())).collect();
        let points = points.into_iter().filter(|p| !self.points.iter().any(|kept| kept.name == p.name)).collect();
        self.trial = Some(Trial { out, points, ran: false, whole: None });
    }

    /// The copy could not do without them.
    fn put_back(&mut self, needed: bool) {
        let Some(t) = self.trial.take() else { return };
        if let [only] = &t.out[..] {
            self.tried.insert((only.lsn, only.id), needed);
        }
        for o in t.out {
            for (lsn, kind) in o.records {
                self.log[(lsn - self.first) as usize].kind = kind;
            }
            let c = self.conn(o.id);
            c.input.push(&o.input);
            (c.in_end, c.closed, c.end_held, c.reset, c.near) = (o.in_end, o.closed, o.end_held, o.reset, Near::None);
            c.owed = o.owed;
            if !c.owed.is_empty() {
                self.owing.insert(o.id);
            }
        }
        self.points.extend(t.points);
    }

    /// Whether the copy that has caught up may be believed. If something was left out for it, it has to
    /// stay alive for a while first.
    fn is_proven(&mut self) -> bool {
        let Some(t) = &mut self.trial else { return true };
        if self.now < *t.whole.get_or_insert(self.now) + AT_ONCE_MS {
            return false;
        }
        for LeftOut { id, lsn, .. } in self.trial.take().expect("just seen").out {
            self.entries.push(Entry::Cut { id, lsn });
            self.actions.push(Action::ResetFar(id));
            self.end_turn(id);
        }
        self.suspects.clear();
        self.tried.clear();
        self.tried_all = false;
        true
    }

    /// Puts a break in the place of an input, and nothing in the place of what followed it. What the
    /// machine said since stays, before the break, so that a copy has to say it as well.
    fn cut_from(&mut self, id: Id, lsn: Lsn) -> LeftOut {
        self.points.retain(|p| p.end.is_some_and(|end| end <= lsn));
        let first = self.first;
        let of = |(_, r): &(usize, &mut Record)| r.id == id;
        let mut places: Vec<_> = self.log.iter_mut().enumerate().skip((lsn - first) as usize).filter(of).collect();
        let records: Vec<(Lsn, Kind)> = places.iter().map(|(i, r)| (first + *i as u64, r.kind)).collect();
        let said = records.iter().map(|(_, kind)| *kind).filter(|kind| matches!(kind, Kind::Out { .. }));
        let mut instead = said.chain([Kind::Break]).chain(std::iter::repeat(Kind::Void));
        let mut reset = lsn;
        for (i, r) in &mut places {
            r.kind = instead.next().expect("it goes on for ever");
            if r.kind == Kind::Break {
                reset = first + *i as u64;
            }
        }
        let c = self.conns.get_mut(&id).expect("a connection in the log");
        // What it said has other places now.
        let owed = c.owed.clone();
        c.owed.retain(|o| o.lsn < lsn);
        for (i, r) in &places {
            if let Kind::Out { from, .. } = r.kind
                && let Some(o) = owed.iter().find(|o| o.lsn >= lsn && o.from == from)
            {
                c.owed.push_back(Owed { lsn: first + *i as u64, ..*o });
            }
        }
        let Some((_, Kind::In { from, .. })) = records.first().copied() else { unreachable!("only an input is left out") };
        let input = c.input.copy(from, c.input.end());
        c.input.cut(from);
        let later = |end: &mut Option<Lsn>| end.take_if(|at| *at >= lsn);
        let (in_end, closed, broke) = (later(&mut c.in_end), later(&mut c.closed), later(&mut c.reset));
        let o = LeftOut { id, lsn, input, in_end, closed, reset: broke, end_held: c.end_held, records, owed };
        (c.end_held, c.reset) = (false, Some(reset));
        o
    }

    /// Where the last request came in that holds `text`, and where on its connection the text begins.
    pub fn find(&self, text: &[u8]) -> Option<(Lsn, u64)> {
        let holds = |c: &Conn| {
            let bytes = c.input.copy(c.input.base(), c.input.end());
            bytes.windows(text.len()).rposition(|w| w == text).map(|i| c.input.base() + i as u64)
        };
        let clients = self.conns.iter().filter(|(_, c)| c.side == Side::Client);
        let found: BTreeMap<Id, u64> = clients.filter_map(|(id, c)| Some((*id, holds(c)?))).collect();
        let it = |r: &Record| matches!((r.kind, found.get(&r.id)), (Kind::In { from, to }, Some(at)) if (from..to).contains(at));
        let i = self.log.iter().rposition(it)?;
        Some((self.first + i as u64, found[&self.log[i].id]))
    }

    /// Ends the log right before the last place where a client said something, as if nothing had happened since.
    /// What came in before it stays, also if it came in one piece with it. The machine is lost, and a copy of it
    /// will stop there. Everyone was told of a future that is gone now, so all connections break.
    pub fn rewind(&mut self, to: To) -> Result<(), String> {
        if self.state == State::Replaying && self.is_trying() {
            return Err("a copy is being tried without a request, so ask again in a moment".into());
        }
        self.put_back(false);
        let (lsn, begins) = match to {
            To::Before(text) => {
                let found = Some(text).filter(|t| !t.is_empty()).and_then(|t| self.find(t));
                found.map(|(lsn, begins)| (lsn, Some(begins))).ok_or("no request in the log holds that")?
            }
            To::Place(lsn) => (lsn, None),
        };
        self.end_before(lsn, begins)
    }

    /// Ends the log right before this input. Of its bytes those before `begins` stay, if there are any.
    pub fn end_before(&mut self, lsn: Lsn, begins: Option<u64>) -> Result<(), String> {
        let there = lsn.checked_sub(self.first).and_then(|i| self.log.get(i as usize)).copied();
        let Some(Record { id, at, kind: Kind::In { from, .. } }) = there else {
            return Err(format!("no request came in at {lsn}"));
        };
        if !self.points.iter().any(|p| p.end.is_some_and(|end| end <= lsn)) {
            return Err("every point is newer than that request".into());
        }
        self.leave_second("the machine goes back");
        self.let_go();
        self.points.retain(|p| p.end.is_some_and(|end| end <= lsn));
        let begins = begins.unwrap_or(from);
        let stays = self.conns[&id].input.copy(from, begins);
        for r in self.log.drain((lsn - self.first) as usize..).rev() {
            let Some(c) = self.conns.get_mut(&r.id) else { continue };
            match r.kind {
                Kind::In { from, .. } => c.input.cut(from),
                Kind::Out { from, .. } => c.output.cut(from),
                _ => {}
            }
        }
        if !stays.is_empty() {
            self.conn(id).input.push(&stays);
            self.log.push_back(Record { id, at, kind: Kind::In { from, to: begins } });
        }
        self.actions.extend(self.conns.keys().map(|id| Action::ResetFar(*id)));
        self.conns.retain(|_, c| c.opened < lsn);
        for c in self.conns.values_mut() {
            for end in [&mut c.in_end, &mut c.out_end, &mut c.reset, &mut c.closed] {
                end.take_if(|at| *at >= lsn);
            }
            (c.near, c.end_held, c.asked_at) = (Near::None, false, None);
            (c.far_up, c.far_gone, c.far_wanted) = (false, true, true);
        }
        for c in self.conns.values_mut() {
            c.owed.retain(|o| o.lsn < lsn);
            c.reset_owed = false;
        }
        self.owing.retain(|id| self.conns.get(id).is_some_and(|c| !c.owed.is_empty()));
        // The places after this one are given again.
        self.covered = self.covered.min(lsn);
        self.cursor = self.cursor.min(lsn);
        self.turn = None;
        self.queue = queue::Queue::default();
        self.suspects.clear();
        self.tried.clear();
        self.tried_all = false;
        Ok(())
    }

    /// Lets go of a machine that is lost or refused, and of all it said that was not yet believed.
    fn put_down(&mut self) {
        self.pace = None;
        self.proving.clear();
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
            c.asks = None;
            // One that waits for a point may be in that point.
            let may_be = !c.owed.is_empty() && self.from.as_ref().is_none_or(|from| c.opened < from.end);
            if c.side == Side::Service && !c.far_wanted && !may_be {
                void.insert(*id);
            }
        }
        for r in self.log.iter_mut().filter(|r| void.contains(&r.id)) {
            r.kind = Kind::Void;
        }
        self.entries.extend(void.iter().map(|id| Entry::Void { id: *id }));
        self.conns.retain(|id, _| !void.contains(id));
        self.owing.retain(|id| !void.contains(id));
        self.say_again();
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
                self.broke_off(id);
            }
            self.end_turn(id);
        }
    }

    /// The copy was given all requests that have no answer yet just now.
    fn ask_again(&mut self) {
        self.asking.clear();
        for (i, r) in self.log.iter().enumerate() {
            let Some(c) = self.conns.get_mut(&r.id).filter(|c| c.side == Side::Client) else { continue };
            match r.kind {
                Kind::In { .. } => _ = c.asks.get_or_insert(self.first + i as u64),
                Kind::Out { .. } | Kind::OutEnd | Kind::Reset => c.asks = None,
                _ => {}
            }
        }
        self.asking.extend(self.conns.values().filter_map(|c| c.asks).map(|at| (at, self.now)));
    }

    /// The connections that the copy started from `name` may hold.
    pub fn to_ask(&self, name: &str) -> Result<Vec<Id>, String> {
        if !matches!(self.state, State::Lost | State::Refused(_)) {
            return Err("the machine was not reported lost".into());
        }
        self.may_hold(name)
    }

    /// The same, also while the machine lives.
    pub fn may_hold(&self, name: &str) -> Result<Vec<Id>, String> {
        let p = self.points.iter().find(|p| p.name == name).ok_or(format!("{name} is not marked"))?;
        let end = p.end.ok_or(format!("{name} never became ready"))?;
        Ok(self.conns.iter().filter(|(_, c)| c.opened < end && !c.over_before(p.begin)).map(|(id, _)| *id).collect())
    }

    /// The restored copy has answered. Sets the cursor back, or says why this point cannot be used.
    pub fn restored(&mut self, name: &str, paced: bool, answers: &BTreeMap<Id, Answer>) -> Result<(), String> {
        self.to_ask(name)?;
        let mut next = self.places(name, answers)?;
        self.take_back(&mut next);
        for (id, p) in next {
            let c = self.conn(id);
            (c.near, c.fed, c.written, c.in_end_sent, c.out_end_seen) = (p.near, p.fed, p.written, p.in_end, p.ended);
        }
        // Its kernel remembers what it did when the point was taken, as if no time had gone by.
        let p = self.points.iter().find(|p| p.name == name).expect("checked by places");
        let (low, ended) = (p.low, p.ended);
        self.ended = std::iter::repeat_n(self.now, ended).collect();
        self.begin_replay(name.into(), low, paced, false);
        self.leave_second("a copy from a point took the place of the machine");
        Ok(())
    }

    /// A machine that is no longer up to date goes on from this place in the log.
    fn begin_replay(&mut self, point: String, at: Lsn, paced: bool, second: bool) {
        self.from = Some(From { point, end: self.end(), second });
        self.counts = Counts::default();
        self.cursor = at;
        self.pace = paced.then(|| self.now - self.at_cursor().map_or(self.now, |r| r.at));
        self.state = State::Replaying;
        self.progress = self.now;
        if let Some(t) = &mut self.trial {
            (t.ran, t.whole) = (true, None);
        }
    }

    /// Where each connection stands in a copy that gave these answers, or why it cannot be used.
    fn places(&self, name: &str, answers: &BTreeMap<Id, Answer>) -> Result<BTreeMap<Id, Place>, String> {
        let asked: HashSet<Id> = self.may_hold(name)?.into_iter().collect();
        let p = self.points.iter().find(|p| p.name == name).expect("checked by may_hold");
        let end = p.end.expect("checked by may_hold");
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
            let fresh = Place { near: Near::None, fed: 0, written: 0, in_end: false, ended: false };
            let finished = Place { near: Near::Gone, fed: c.input.end(), written: c.output.end(), in_end: true, ended: true };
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
                        let said = said.max(p.said.get(id).copied());
                        if heard.is_some_and(|n| *read < n) || said.is_some_and(|n| *written < n) {
                            return Err(format!("connection {id}: read {read} and written {written}, so the copy is older than {name}"));
                        }
                        // What it has said since the capture was not taken by anyone yet, and it says that again.
                        let written = p.said.get(id).unwrap_or(written);
                        Place {
                            near: Near::Up,
                            fed: (*read).min(input),
                            written: (*written).min(output),
                            in_end: *read > input,
                            ended: c.out_end.is_some() && *written > output,
                        }
                    }
                    // It opened around the moment of the point. Had the machine known it and ended it by
                    // then, its kernel would still remember it, unless it had too many such to remember.
                    Answer::Unknown if c.opened >= p.begin || p.outside.contains(id) => {
                        if is_forgotten(c, end, p.ended) {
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
        Ok(next)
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
        if self.state == State::Live && self.asking.last_key_value().is_some_and(|(_, at)| self.now < at + WORKS_MS) {
            self.worked += now.saturating_sub(self.now);
        }
        // While the gate itself stood still, nobody could get on.
        if let Some(s) = self.second.as_mut().filter(|_| now > self.now + 1_000) {
            s.progress += now - self.now;
        }
        // Nor can a request get on whose answer is not taken now.
        if self.state == State::Live && (self.calming || self.window_open()) {
            let (passed, conns) = (now - self.now.min(now), &self.conns);
            let hushed = |id: Id| conns.get(&id).is_some_and(Conn::is_covered);
            if let Some(t) = self.turn.as_mut().filter(|t| hushed(t.id)) {
                (t.since, t.until) = (t.since + passed, t.until + passed);
            }
            self.queue.stand_still(passed, hushed);
        }
        self.now = now;
        if self.silent.take_if(|until| *until <= now).is_some() {
            self.admit();
        }
        if let (State::Live, Some(t), Turns::Strict { patience }) = (&self.state, &mut self.turn, self.turns)
            && t.until <= now
        {
            // A machine that waits for a service is not slow, and its turn is not over. A question from
            // before this turn says nothing: some services never answer.
            let asked = |c: &Conn| c.side == Side::Service && !c.over() && c.asked_at.is_some_and(|at| at >= t.since);
            if now < t.since + SERVICE_PATIENCE_MS && self.conns.values().any(asked) {
                t.until = now + patience;
            } else {
                self.overtaken += u64::from(t.asked);
                self.turn = None;
                self.log_ends();
            }
        }
        if self.state == State::Live && self.queue.tick(now) {
            self.log_ends();
        }
        let due = self.pace.and_then(|pace| self.at_cursor().map(|r| r.at + pace)).unwrap_or(0);
        let waits_for_it = self.trial.as_ref().is_some_and(|t| t.whole.is_some());
        if self.state == State::Replaying && !waits_for_it && now > self.progress.max(due) + self.stall {
            let at = self.at_cursor().map_or("the end".into(), |r| format!("connection {}, {:?}", r.id, r.kind));
            return self.fall(format!("the machine said nothing for {} ms at {at}", self.stall));
        }
        self.advance();
    }

    /// When [`Core::tick`] has something to do, if nothing else happens before.
    pub fn next_tick(&self) -> Option<u64> {
        let turn = self.turn.as_ref().map(|t| t.until).or_else(|| self.queue.next_tick());
        let turn = turn.filter(|_| self.state == State::Live && !(self.waiting.is_empty() && self.to_end.is_empty()));
        let paced = self.pace.filter(|_| self.state == State::Replaying).and_then(|pace| self.at_cursor().map(|r| r.at + pace));
        let paced = paced.filter(|at| *at > self.now);
        let proven = self.trial.as_ref().and_then(|t| t.whole).filter(|_| self.state == State::Replaying).map(|at| at + AT_ONCE_MS);
        let hush = self.at_cursor().filter(|r| matches!(r.kind, Kind::Unsaid { .. }) && self.state == State::Replaying);
        let hush = hush.map(|_| self.progress + self.hush());
        let outlived = self.asking.first_key_value().filter(|_| !self.proving.is_empty()).map(|(_, at)| at + AT_ONCE_MS);
        turn.into_iter().chain(paced).chain(proven).chain(hush).chain(outlived).min()
    }

    /// How long a copy may take to say something where the machine did, if nobody knows what.
    fn hush(&self) -> u64 {
        self.turns.patience().unwrap_or(1_000).min(self.stall / 2)
    }

    // --- Inside ---

    fn conn(&mut self, id: Id) -> &mut Conn {
        self.conns.get_mut(&id).expect("a connection the gate made up")
    }

    fn open(&mut self, side: Side, port: u16) -> Id {
        let id = self.next_id;
        self.next_id += 1;
        let lsn = self.end();
        let covers = self.covers.iter().filter(|c| c.port == port).map(|c| c.answers.unwrap_or(u32::MAX));
        let cover = covers.max().unwrap_or(0);
        self.conns.insert(id, Conn { cover, ..Conn::new(side, port, lsn) });
        self.append(id, Kind::Open);
        id
    }

    fn append(&mut self, id: Id, kind: Kind) -> Lsn {
        let lsn = self.end();
        self.log.push_back(Record { id, kind, at: self.now });
        self.to_send.insert(id);
        self.grown += RECORD_BYTES;
        if let Kind::In { from, to } | Kind::Out { from, to } = kind {
            self.grown += to - from;
        }
        if let Kind::Out { .. } = kind {
            self.conn(id).said_at = lsn;
        }
        let c = &self.conns[&id];
        self.entries.push(match kind {
            Kind::Open => Entry::Open { id, side: c.side, port: c.port, cover: c.cover, at: self.now },
            Kind::In { from, to } => Entry::In { id, at: self.now, bytes: c.input.copy(from, to) },
            Kind::Out { from, to } => Entry::Out { id, at: self.now, bytes: c.output.copy(from, to) },
            Kind::InEnd => Entry::InEnd { id, at: self.now },
            Kind::OutEnd => Entry::OutEnd { id, at: self.now },
            Kind::Reset => Entry::Reset { id, at: self.now },
            Kind::Break => Entry::Break { id, at: self.now },
            Kind::Void | Kind::Unsaid { .. } => unreachable!("records are only taken back later"),
        });
        self.note(id, lsn, kind);
        lsn
    }

    fn at_cursor(&self) -> Option<Record> {
        self.log.get((self.cursor - self.first) as usize).copied()
    }

    fn refuse(&mut self, mut why: String) {
        if self.overtaken > 0 {
            why += &format!(" (requests without an answer within --patience: {}, and others may have raced with them)", self.overtaken);
        }
        self.state = State::Refused(why);
        self.fell = false;
        self.put_down();
    }

    /// The copy went silent or away before it caught up.
    pub fn fall(&mut self, why: String) {
        self.refuse(why);
        self.fell = true;
    }

    /// Nothing more will be said to it, or not for now.
    fn end_turn(&mut self, id: Id) {
        self.queue.drop(id);
        self.pass_turn(id);
    }

    fn pass_turn(&mut self, id: Id) {
        if self.turn.as_ref().is_some_and(|t| t.id == id) {
            self.turn = None;
        }
    }

    /// Reads from whoever may speak now. A client may once the machine has let it in. Its request would
    /// otherwise stand in the log before those of others, and the machine may wait for just those.
    fn admit(&mut self) {
        let (live, silent) = (self.state == State::Live && !self.paused, self.silent.is_some());
        loop {
            let turn = self.turn.as_ref().map(|t| t.id);
            let strict = matches!(self.turns, Turns::Strict { .. });
            // A service's answer waits for nobody's turn: the request that has it may need the answer. And
            // the rest of that request does not wait for its own turn. But while there is no machine,
            // everything stays with whoever sends it.
            let may_speak = |id: &Id| match self.conns.get(id) {
                _ if !live || self.is_hushed(*id) => false,
                Some(c) if c.side == Side::Client => !silent && c.is_through() && (!strict || turn.is_none_or(|t| t == *id)),
                _ => true,
            };
            if let Turns::Queued { patience } = self.turns {
                let may = |id: Id| match self.conns.get(&id) {
                    _ if !live || self.is_hushed(id) => None,
                    Some(c) if c.side == Side::Client => (!silent && c.is_through()).then_some(Some(c)),
                    _ => Some(None),
                };
                let Some(i) = self.queue.next(&self.waiting, may) else { return };
                let id = self.waiting.remove(i).expect("just found");
                self.waiting_set.remove(&id);
                if let Some(c) = self.conns.get_mut(&id).filter(|c| c.side == Side::Client) {
                    self.overtaken += self.queue.fetch(id, c, self.now, patience);
                }
                self.actions.push(Action::ReadFar(id));
                continue;
            }
            let Some(mut i) = self.waiting.iter().position(may_speak) else { return };
            // Software that serves one connection at a time begins with the one that it let in first. If
            // another newcomer spoke before that one, it would wait for an answer that cannot come yet.
            let new = |id: &Id| self.conns.get(id).is_some_and(|c| c.side == Side::Client && c.input.end() == 0);
            if strict && new(&self.waiting[i]) {
                let others = self.waiting.iter().enumerate().filter(|(_, id)| new(id) && may_speak(id));
                i = others.min_by_key(|(_, id)| **id).map_or(i, |(i, _)| i);
            }
            let id = self.waiting.remove(i).expect("just found");
            self.waiting_set.remove(&id);
            if let Turns::Strict { patience } = self.turns
                && self.conns.get(&id).is_some_and(|c| c.side == Side::Client)
            {
                let now = self.now;
                let t = self.turn.get_or_insert(Turn { id, since: now, until: now + patience, asked: false });
                t.until = t.until.max((now + patience).min(t.since + LONG_REQUEST * patience));
            }
            self.actions.push(Action::ReadFar(id));
        }
    }

    /// Delivers as much of the log as the rules allow.
    fn advance(&mut self) {
        let hush = self.hush();
        while matches!(self.state, State::Live | State::Replaying) {
            let Some(r) = self.at_cursor() else {
                if self.state == State::Live || !self.vouched || !self.is_proven() {
                    break;
                }
                self.state = State::Live;
                if self.stands {
                    return;
                }
                self.settle();
                self.caught_up = self.now;
                // The time that a request may take did not run while there was no machine.
                let until = self.now + self.turns.patience().unwrap_or(0);
                if let Some(t) = &mut self.turn {
                    (t.since, t.until) = (self.now, until);
                }
                self.queue.restart(self.now, until);
                self.pace = None;
                self.believe();
                self.ask_again();
                self.to_send = self.conns.keys().copied().collect();
                self.to_end = self.to_send.clone();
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
                Kind::Reset | Kind::Break => {
                    self.actions.push(Action::ResetNear(r.id));
                    c.near = Near::Gone;
                    // What it said beyond the log before it knew of the break was for nobody.
                    c.early.clear();
                    (c.early_end, c.early_reset) = (false, false);
                }
                // Its answer was the sign for the next request, and it is again, whatever it says now.
                Kind::Unsaid { from } => {
                    if c.written <= from && !c.out_end_seen {
                        if self.now < self.progress + hush {
                            break;
                        }
                        self.overtaken += 1;
                    }
                }
                Kind::Void => {}
            }
            self.cursor += 1;
            self.progress = self.now;
            if matches!(r.kind, Kind::InEnd | Kind::OutEnd) && c.near == Near::Up && c.in_end_sent && c.out_end_seen {
                self.actions.push(Action::CloseNear(r.id));
            }
        }
        if self.state == State::Live && !self.stands {
            self.outlive();
            self.flush_far();
            self.admit();
            self.second_advance();
        }
    }

    fn flush_far(&mut self) {
        if self.state != State::Live {
            return;
        }
        for id in std::mem::take(&mut self.to_send) {
            self.send_far(id);
        }
    }

    /// Gives the far side what it was not given yet and may have.
    fn send_far(&mut self, id: Id) {
        let Some(c) = self.conns.get_mut(&id) else { return };
        if c.side == Side::Service && !c.far_up && !c.far_wanted {
            if c.owed.front().is_some_and(|o| o.lsn == c.opened) {
                return;
            }
            c.far_wanted = true;
            self.actions.push(Action::ConnectFar(id));
        }
        if !c.far_up || c.far_end_sent || (c.reset.is_some() && !c.reset_owed) {
            return;
        }
        let free = c.free();
        if c.far_sent < free {
            self.actions.push(Action::SendFar(id, c.output.copy(c.far_sent, free)));
            c.far_sent = free;
        }
        if !c.owed.is_empty() {
            return;
        }
        if std::mem::take(&mut c.reset_owed) {
            self.actions.push(Action::ResetFar(id));
        } else if c.out_end.is_some() {
            c.far_end_sent = true;
            self.actions.push(Action::EndFar(id));
        }
    }
}

/// Compares the first `n` of `bytes` with what this connection said from `at` on. Says how much of it was excused.
fn compare(excuses: &[Excuse], c: &Conn, at: u64, bytes: &[u8], n: usize) -> Result<u64, String> {
    let (mut from, mut count) = (0, 0);
    while let Some(differs) = (from < n).then(|| c.output.first_difference(at + from as u64, &bytes[from..n])).flatten() {
        let i = (differs - at) as usize;
        let (was, is) = (c.output.copy(differs, differs + 1)[0], bytes[i]);
        let excused = excuses.iter().any(|e| {
            let long = e.after.len() as u64;
            let first = (differs + 1).saturating_sub(e.length).max(c.output.base() + long);
            (first..=differs).any(|start| c.output.copy(start - long, start) == e.after && e.allows(differs - start, was, is))
        });
        if !excused {
            let was = c.output.copy(differs, (differs + 24).min(c.output.end()));
            let is = &bytes[i..(i + 24).min(bytes.len())];
            let (was, is) = (was.escape_ascii(), is.escape_ascii());
            return Err(format!("output byte {differs}: the machine said \"{was}\" before and now says \"{is}\""));
        }
        count += 1;
        from = i + 1;
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::Excuse;

    #[test]
    fn excuses_are_read_and_wrong_ones_refused() {
        let read = |s: &str| s.parse::<Excuse>();
        assert_eq!(read("\\x00a\\r\\n\\\\*3"), Ok(Excuse { after: b"\0a\r\n\\".into(), length: 3, shape: None }));
        assert_eq!(read("a*b*12"), Ok(Excuse { after: b"a*b".into(), length: 12, shape: None }));
        for wrong in ["", "*3", "a*0", "a*2000", "a", "a\\*3", "\\x0*3", "\\q*3", "http"] {
            assert!(read(wrong).is_err(), "{wrong}");
        }
    }

    #[test]
    fn only_a_date_is_excused_as_one() {
        let date: Excuse = "http-date".parse().unwrap();
        let all = |was: &[u8], is: &[u8]| {
            was.iter().zip(is).zip(0..).filter(|((was, is), _)| was != is).all(|((was, is), at)| date.allows(at, *was, *is))
        };
        assert!(all(b"Thu, 31 Dec 2026 23:59:59 GMT", b"Fri, 01 Jan 2027 00:00:00 GMT"));
        assert!(!all(b"Thu, 31 Dec 2026 23:59:59 GMT", b"Thu, 31 Dec 2026 23:59:59 CET"));
        assert!(!all(b"order 1741 is paid and waits.", b"order 1742 is paid and waits."));
        assert!("Date: *29".parse::<Excuse>().unwrap().allows(3, b'x', b'1'));
    }
}
