//! The log on a second machine, for when the gate's own machine is lost.
//!
//! The mirror is a small process that takes the log from the gate and says how much of it it has. Whoever wants to be
//! the next gate asks it for the log. From then on it takes nothing from the gate before that one, which can then not
//! pass anything on either. So there are never two gates that clients hear.
//!
//! The gate sends its log from the first byte whenever it begins a new file, or finds the mirror again after it was
//! away. The mirror goes on with what it has until the new one is as complete as that.
//!
//! Anybody in the same network can call the mirror, or change what is on its way. So both first prove that they have the
//! key that the keeper gave them, each with what the other one just thought of, and each message after that has a proof of
//! its own. What fails that is as if it had not come: nobody is the gate by it, and no gate stops being it.

use crate::key::{self, Key, Proof};
use crate::sys::{self, Addr, Poll};
use std::collections::VecDeque;
use std::fs::{File, OpenOptions};
use std::io::{Error, ErrorKind, Read, Result, Write};
use std::net::{IpAddr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// What somebody hears who wants a mirror and has no key for it.
pub const NO_KEY: &str = "this gate was started without the key that it shares with a mirror";

const MAGIC: &[u8; 8] = b"twincut2";

/// What a gate asks for: to be the first one at an empty mirror, to go on, or to take over.
const BEGIN: u64 = 0;
const GO_ON: u64 = 1;
const TAKE_OVER: u64 = 2;

/// What the mirror answers, and with a log, how long that is.
const YES: u64 = 0;
const NOT_YOURS: u64 = 1;
const NO_LOG: u64 = 2;

/// Set in what the mirror says it has, once that log is the one that it would hand out.
const IN_PLACE: u64 = 1 << 63;

/// How long either side may be gone without a word, in seconds.
const SILENCE: u32 = 2;

/// Who sends a log, and where that begins. Gates count the bytes of their log over all files, so `base` may be less
/// than nothing.
struct Hello {
    what: u64,
    gate: u64,
    /// The process that counts.
    run: u64,
    base: i64,
    size: u64,
}

fn put(words: &[u64]) -> Vec<u8> {
    words.iter().flat_map(|w| w.to_le_bytes()).collect()
}

fn words<const N: usize>(bytes: &[u8]) -> [u64; N] {
    std::array::from_fn(|i| u64::from_le_bytes(bytes[i * 8..i * 8 + 8].try_into().expect("eight bytes")))
}

/// A number that no other gate has.
pub fn name() -> Result<u64> {
    // Nobody is 0.
    Ok(u64::from_le_bytes(key::random()?) | 1)
}

// --- What goes between them ---

/// What a proof is for, and a key made in the same way. So nobody gets far by saying to one what the other one said.
const GATE: &[u8] = b"this is the gate";
const MIRROR: &[u8] = b"this is the mirror";
const FROM_GATE: &[u8] = b"what the gate says";
const FROM_MIRROR: &[u8] = b"what the mirror says";

/// What both have to prove that they have the key for.
struct Greeting<'a> {
    key: &'a Key,
    /// Where the gate called, and what each of them just thought of. An earlier mirror has the same key. If somebody leads
    /// a gate to that one, it is not the one that was called.
    about: Vec<u8>,
}

impl<'a> Greeting<'a> {
    fn new(key: &'a Key, called: Addr, gate: &[u8], mirror: &[u8]) -> Self {
        Self { key, about: [&called.ip.octets(), &called.port.to_be_bytes()[..], gate, mirror].concat() }
    }

    fn prove(&self, what: &[u8]) -> Proof {
        self.key.prove(&[what, &self.about])
    }

    fn line(&self, what: &[u8]) -> Line {
        Line { key: Key::new(&self.prove(what)), count: 0 }
    }
}

/// How much one message may hold, and what is around it: how long it is, and the proof.
const MOST: usize = 1 << 16;
const AROUND: usize = 4 + key::LONG;

/// What one of them says to the other. Its key is good for this one connection, and the proof of each message covers how
/// many there were before. So none can be changed, left out or sent again.
struct Line {
    key: Key,
    count: u64,
}

impl Line {
    fn prove(&mut self, long: &[u8], body: &[u8]) -> Proof {
        let before = self.count.to_le_bytes();
        self.count += 1;
        self.key.prove(&[&before, long, body])
    }

    fn close(&mut self, body: &[u8], out: &mut impl for<'a> Extend<&'a u8>) {
        let long = (body.len() as u32).to_le_bytes();
        let proof = self.prove(&long, body);
        out.extend(&long);
        out.extend(body);
        out.extend(&proof);
    }

    /// Takes the messages that are there as a whole out of what came.
    fn open(&mut self, came: &mut Vec<u8>, mut each: impl FnMut(&[u8])) -> Result<()> {
        let mut at = 0;
        while let Some(long) = came[at..].first_chunk::<4>() {
            let body = u32::from_le_bytes(*long) as usize;
            if body > MOST {
                return Err(Error::other("a message is longer than any can be"));
            }
            let Some(rest) = came[at + 4..].get(..body + key::LONG) else { break };
            let (body, proof) = rest.split_at(body);
            if !key::is_same(&self.prove(long, body), proof) {
                return Err(Error::other("a message is not what the other side said"));
            }
            each(body);
            at += AROUND + body.len();
        }
        came.drain(..at);
        Ok(())
    }
}

/// A connection whose two ends know each other, for who can wait for an answer.
struct Talk<'a> {
    stream: &'a TcpStream,
    says: Line,
    hears: Line,
    came: Vec<u8>,
}

impl Talk<'_> {
    fn say(&mut self, body: &[u8]) -> Result<()> {
        let mut out = Vec::with_capacity(body.len() + AROUND);
        self.says.close(body, &mut out);
        self.stream.write_all(&out)
    }

    fn say_all(&mut self, mut file: &File, mut long: u64) -> Result<()> {
        let mut b = vec![0; MOST];
        while long > 0 {
            let n = long.min(MOST as u64) as usize;
            file.read_exact(&mut b[..n])?;
            self.say(&b[..n])?;
            long -= n as u64;
        }
        Ok(())
    }

    /// Waits for more, and says what is new. Nothing is new once the other side has hung up.
    fn hear(&mut self, buffer: &mut [u8]) -> Result<Vec<u8>> {
        let mut new = Vec::new();
        while new.is_empty() {
            let n = self.stream.read(buffer)?;
            if n == 0 {
                break;
            }
            self.came.extend(&buffer[..n]);
            self.hears.open(&mut self.came, |body| new.extend(body))?;
        }
        Ok(new)
    }

    /// The next `N` words, which are a message of their own.
    fn hear_words<const N: usize>(&mut self) -> Result<[u64; N]> {
        // Not a byte more than that, for it may be of another kind.
        let mut b = vec![0; N * 8 + AROUND];
        self.stream.read_exact(&mut b)?;
        let mut all = None;
        self.hears.open(&mut b, |body| all = (body.len() == N * 8).then(|| words(body)))?;
        all.ok_or_else(|| Error::other("this is not an answer"))
    }
}

// --- The mirror ---

/// What the mirror has.
struct Shelf {
    log: PathBuf,
    /// The gate that it takes the log from. 0 if there was none yet.
    gate: u64,
    /// Whether the log is complete, up to `has` as that process counts.
    complete: bool,
    run: u64,
    has: i64,
    /// The one that writes it, and the one that writes what will take its place.
    now: u64,
    next: u64,
    /// How many there were.
    streams: u64,
}

impl Shelf {
    fn open(log: PathBuf) -> Result<Self> {
        let said = std::fs::read_to_string(log.with_extension("owner")).unwrap_or_default();
        let (gate, since) = said.trim().split_once(' ').unwrap_or(("0", ""));
        let gate = gate.parse().map_err(|e| Error::other(format!("{}: {e}", log.with_extension("owner").display())))?;
        // Nothing waits for the disk here. So after the machine itself was gone, the end of the log may be missing.
        let complete = gate != 0 && since == boot()? && log.exists();
        Ok(Self { log, gate, complete, run: 0, has: 0, now: 0, next: 0, streams: 0 })
    }

    /// Makes this gate the one, also if the mirror's machine is lost for a while.
    fn belongs_to(&mut self, gate: u64) -> Result<()> {
        let path = self.log.with_extension("owner");
        let new = path.with_extension("owner-new");
        let mut file = File::create(&new)?;
        write!(file, "{gate} {}", boot()?)?;
        file.sync_all()?;
        std::fs::rename(&new, &path)?;
        sys::sync_dir(&path)?;
        self.gate = gate;
        Ok(())
    }

    /// Whether this one may be told that it is the gate.
    fn admit(&mut self, h: &Hello) -> Result<u64> {
        match h.what {
            TAKE_OVER if !self.complete => return Ok(NO_LOG),
            TAKE_OVER => {
                // The name is given here: two gates that are copies of one machine might both think of the same one.
                self.belongs_to(name()?)?;
                (self.now, self.next, self.run) = (0, 0, 0);
            }
            BEGIN if self.gate == 0 => self.belongs_to(h.gate)?,
            _ if self.gate == h.gate => {}
            _ => return Ok(NOT_YOURS),
        }
        Ok(YES)
    }
}

/// When this machine was started, in a way.
pub fn boot() -> Result<String> {
    Ok(std::fs::read_to_string("/proc/sys/kernel/random/boot_id")?.trim().into())
}

/// How long a caller may take to prove who it is.
const PROVE: Duration = Duration::from_secs(1);

/// How many may be at it at once, and from one address.
const CALLERS: usize = 32;
const FROM_ONE: usize = 4;

/// Those who have not proven yet who they are, the one that came first in front.
#[derive(Default)]
struct Callers {
    here: VecDeque<(Arc<TcpStream>, IpAddr)>,
    /// How many did not do it.
    refused: u64,
}

impl Callers {
    /// A gate proves it at once. So when there are too many, the one that is at it for longest has to go, and not the one
    /// that comes: else whoever says nothing would keep the gate out.
    fn come(&mut self, stream: &Arc<TcpStream>, from: IpAddr) {
        let same = self.here.iter().filter(|(_, ip)| *ip == from).count() >= FROM_ONE;
        if (same || self.here.len() >= CALLERS)
            && let Some(first) = self.here.iter().position(|(_, ip)| !same || *ip == from)
            && let Some((one, _)) = self.here.remove(first)
        {
            let _ = one.shutdown(Shutdown::Both);
        }
        self.here.push_back((stream.clone(), from));
    }

    fn go(&mut self, stream: &Arc<TcpStream>, known: bool) {
        self.here.retain(|(s, _)| !Arc::ptr_eq(s, stream));
        self.refused += u64::from(!known);
        // Not for each of them, or strangers could fill the disk.
        if !known && self.refused.is_power_of_two() {
            eprintln!("twincut-gate: turned away {} that did not prove to have the key", self.refused);
        }
    }
}

/// Runs the mirror.
pub fn serve(at: Addr, log: PathBuf, key: Key) -> Result<()> {
    let shelf = Shelf::open(log)?;
    receive(&TcpListener::bind((at.ip, at.port))?, shelf, &key)
}

/// Lets in all who call.
fn receive(door: &TcpListener, shelf: Shelf, key: &Key) -> ! {
    let shelf = Arc::new(Mutex::new(shelf));
    let callers = Arc::new(Mutex::new(Callers::default()));
    loop {
        let Ok((stream, from)) = door.accept() else {
            // That one is gone already, or there is no room for it now.
            std::thread::sleep(Duration::from_millis(10));
            continue;
        };
        let (stream, shelf, callers, key) = (Arc::new(stream), shelf.clone(), callers.clone(), key.clone());
        lock(&callers).come(&stream, from.ip());
        let gone = (stream.clone(), callers.clone());
        let thread = std::thread::Builder::new().spawn(move || {
            let known = meet(&stream, &key);
            lock(&callers).go(&stream, known.is_ok());
            // A gate that is gone, or not the one any more, is no reason to stop.
            known.map(|(talk, hello)| attend(talk, &hello, &shelf).inspect_err(|e| eprintln!("twincut-gate: a gate is gone: {e}")))
        });
        if thread.is_err() {
            lock(&gone.1).go(&gone.0, false);
        }
    }
}

fn lock<T>(what: &Mutex<T>) -> MutexGuard<'_, T> {
    what.lock().expect("no thread panics with it")
}

/// The same as `read_exact`, but all of it has to be there by then, and not only some of it every now and then.
fn read_by(mut stream: &TcpStream, mut into: &mut [u8], end: Instant) -> Result<()> {
    while !into.is_empty() {
        let left = end.checked_duration_since(Instant::now()).filter(|d| !d.is_zero()).ok_or(ErrorKind::TimedOut)?;
        stream.set_read_timeout(Some(left))?;
        match stream.read(into)? {
            0 => return Err(ErrorKind::UnexpectedEof.into()),
            n => into = &mut into[n..],
        }
    }
    stream.set_read_timeout(None)
}

/// Lets a gate prove that it is one, and hears what it wants.
fn meet<'a>(stream: &'a TcpStream, key: &Key) -> Result<(Talk<'a>, Hello)> {
    let (mut writer, end) = (stream, Instant::now() + PROVE);
    stream.set_nodelay(true)?;
    sys::keep_asking(stream.as_raw_fd(), SILENCE);
    let mut first = [0; MAGIC.len() + key::LONG];
    read_by(stream, &mut first, end)?;
    let (magic, theirs) = first.split_at(MAGIC.len());
    let SocketAddr::V4(called) = stream.local_addr()? else { return Err(ErrorKind::Unsupported.into()) };
    if magic != MAGIC {
        return Err(Error::other("this is not a gate"));
    }
    let ours: Proof = key::random()?;
    let greeting = Greeting::new(key, Addr { ip: *called.ip(), port: called.port() }, theirs, &ours);
    writer.write_all(&[ours, greeting.prove(MIRROR)].concat())?;
    let mut proof = [0; key::LONG + 5 * 8 + AROUND];
    read_by(stream, &mut proof, end)?;
    let (proof, hello) = proof.split_at(key::LONG);
    if !key::is_same(&greeting.prove(GATE), proof) {
        return Err(Error::other("this is not a gate of this machine"));
    }
    let mut talk = Talk { stream, says: greeting.line(FROM_MIRROR), hears: greeting.line(FROM_GATE), came: Vec::new() };
    let mut h = None;
    talk.hears.open(&mut hello.to_vec(), |b| {
        h = (b.len() == 5 * 8).then(|| {
            let [what, gate, run, base, size] = words(b);
            Hello { what, gate, run, base: base as i64, size }
        });
    })?;
    Ok((talk, h.ok_or_else(|| Error::other("it does not say what it wants"))?))
}

fn attend(mut talk: Talk, h: &Hello, shelf: &Mutex<Shelf>) -> Result<()> {
    let mut s = lock(shelf);
    let answer = s.admit(h)?;
    if h.what == TAKE_OVER && answer == YES {
        // Nobody writes it any more.
        let (log, gate) = (File::open(&s.log)?, s.gate);
        drop(s);
        let long = log.metadata()?.len();
        talk.say(&put(&[YES, long, gate]))?;
        return talk.say_all(&log, long);
    }
    if answer != YES {
        drop(s);
        return talk.say(&put(&[answer, 0, 0]));
    }
    s.streams += 1;
    let me = s.streams;
    s.next = me;
    let new = s.log.with_extension("next");
    // The one before this may still be writing to its own.
    let _ = std::fs::remove_file(&new);
    let mut file = OpenOptions::new().create_new(true).write(true).open(&new)?;
    drop(s);
    talk.say(&put(&[YES, 0, 0]))?;
    let (mut got, mut buffer) = (0, vec![0; 1 << 20]);
    loop {
        let bytes = talk.hear(&mut buffer)?;
        if bytes.is_empty() {
            return Ok(());
        }
        let mut s = lock(shelf);
        if s.now != me && s.next != me {
            return Err(Error::other("another one has taken its place"));
        }
        file.write_all(&bytes)?;
        got += bytes.len() as u64;
        let has = h.base + got as i64;
        // The gate may already have passed on what follows from the log that was here before.
        if s.next == me && got >= h.size && (!s.complete || s.run != h.run || has >= s.has) {
            std::fs::rename(&new, &s.log)?;
            if !s.complete {
                // It may have been started again after the machine was. The next one started here can tell that it is complete.
                s.belongs_to(h.gate)?;
            }
            (s.now, s.next, s.complete, s.run) = (me, 0, true, h.run);
        }
        let place = if s.now == me { IN_PLACE } else { 0 };
        if s.now == me {
            s.has = has;
        }
        drop(s);
        talk.say(&put(&[got | place]))?;
    }
}

// --- The next gate ---

/// How long the next gate waits for a word. The mirror may have to wait for its disk.
const PATIENCE: Duration = Duration::from_secs(10);

/// Calls a mirror, and says what this one wants. It is known by then that the mirror is one.
fn call<'a>(stream: &'a TcpStream, at: Addr, key: &Key, hello: &[u64; 5]) -> Result<Talk<'a>> {
    let (mut reader, mut writer) = (stream, stream);
    let ours: Proof = key::random()?;
    writer.write_all(&[&MAGIC[..], &ours].concat())?;
    let mut first = [0; 2 * key::LONG];
    reader.read_exact(&mut first)?;
    let (theirs, proof) = first.split_at(key::LONG);
    let greeting = Greeting::new(key, at, &ours, theirs);
    if !key::is_same(&greeting.prove(MIRROR), proof) {
        return Err(Error::other(format!("what answers at {at} is not the mirror of this machine")));
    }
    let mut talk = Talk { stream, says: greeting.line(FROM_GATE), hears: greeting.line(FROM_MIRROR), came: Vec::new() };
    writer.write_all(&greeting.prove(GATE))?;
    talk.say(&put(hello))?;
    Ok(talk)
}

/// Becomes the gate in place of the one before, and puts the log where this one goes on from it. Says by what name the
/// mirror knows this one.
pub fn take_over(from: Addr, key: &Key, log: &Path) -> Result<u64> {
    let stream = TcpStream::connect_timeout(&(from.ip, from.port).into(), Duration::from_secs(SILENCE.into()))?;
    sys::keep_asking(stream.as_raw_fd(), SILENCE);
    stream.set_read_timeout(Some(PATIENCE))?;
    let mut talk = call(&stream, from, key, &[TAKE_OVER, 0, 0, 0, 0])?;
    let [answer, long, gate] = talk.hear_words()?;
    if answer != YES {
        return Err(Error::other(format!("the mirror at {from} has no complete log")));
    }
    let new = log.with_extension("new");
    let _ = std::fs::remove_file(&new);
    let mut file = OpenOptions::new().create_new(true).write(true).open(&new)?;
    let (mut got, mut buffer) = (0, vec![0; 1 << 20]);
    while got < long {
        let bytes = talk.hear(&mut buffer)?;
        if bytes.is_empty() {
            return Err(ErrorKind::UnexpectedEof.into());
        }
        file.write_all(&bytes)?;
        got += bytes.len() as u64;
    }
    file.sync_data()?;
    std::fs::rename(&new, log)?;
    sys::sync_dir(log)?;
    Ok(gate)
}

// --- The gate ---

/// How long to wait before the mirror is tried again.
const AGAIN: Duration = Duration::from_millis(200);

/// A mirror that has said nothing for so long, though it was sent something, is away.
const AWAY: Duration = Duration::from_secs(1);

/// How the gate and its mirror stand.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shape {
    /// It has all of the log, but for what is on its way.
    Whole,
    /// It does not have the first part of it yet.
    Behind,
    /// It cannot be reached.
    Away,
    /// It has another gate.
    Fenced,
}

/// One time that the log goes to the mirror, from its first byte.
struct Stream {
    fd: OwnedFd,
    /// What the gate just thought of, and what it wants once it knows the mirror.
    ours: Proof,
    hello: [u64; 5],
    /// What each says to the other, once the mirror has proven that it is one.
    lines: Option<(Line, Line)>,
    /// What the kernel did not take yet.
    out: VecDeque<u8>,
    /// What the file held when this began, and how much of that was sent. What came later is kept in `rest`.
    file: Arc<File>,
    size: u64,
    read: u64,
    rest: VecDeque<u8>,
    /// Where the log begins, as the gate counts.
    base: i64,
    welcome: bool,
    /// The mirror says that another one is the gate.
    refused: bool,
    in_place: bool,
    /// How much of it the mirror has.
    got: u64,
    /// What came and is no whole message yet.
    came: Vec<u8>,
    /// When it last said something, or had everything.
    since: Instant,
}

/// How much is sent before others have their turn. Nobody else does anything while the proofs for it are made.
const PIECE: usize = 1 << 18;

impl Stream {
    fn sent_all(&self) -> bool {
        self.out.is_empty() && self.read == self.size && self.rest.is_empty()
    }

    /// Before the mirror has proven who it is, it is told nothing of the log.
    fn can_send(&self) -> bool {
        !self.out.is_empty() || self.lines.is_some() && !self.sent_all()
    }

    /// Makes the next message of the log, and says how much that is.
    fn fill(&mut self) -> usize {
        let Some((says, _)) = &mut self.lines else { return 0 };
        let n = (self.size - self.read).min(MOST as u64) as usize;
        let mut b = vec![0; n];
        if n == 0 {
            b.extend(self.rest.drain(..self.rest.len().min(MOST)));
        } else if self.file.read_exact_at(&mut b, self.read).is_err() {
            // The mirror waits for it then, and is called again.
            return 0;
        }
        self.read += n as u64;
        if !b.is_empty() {
            says.close(&b, &mut self.out);
        }
        b.len()
    }

    /// Sends what the kernel takes. An error is reported by the next read.
    fn flush(&mut self) {
        let mut made = 0;
        loop {
            if self.out.is_empty() && made < PIECE {
                made += self.fill();
            }
            if self.out.is_empty() {
                return;
            }
            match sys::write(self.fd.as_raw_fd(), self.out.as_slices().0) {
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                Ok(n @ 1..) => _ = self.out.drain(..n),
                _ => return,
            }
        }
    }

    /// Takes what the mirror says. Fails once there is nothing more to come.
    fn hear(&mut self, at: Addr, key: &Key) -> Result<()> {
        let mut b = [0; 4096];
        loop {
            match sys::read(self.fd.as_raw_fd(), &mut b) {
                Ok(0) => return Err(ErrorKind::UnexpectedEof.into()),
                Ok(n) => self.came.extend(&b[..n]),
                Err(e) if e.kind() == ErrorKind::WouldBlock => return Ok(()),
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            }
            if self.lines.is_none() {
                self.meet(at, key)?;
            }
            let Some((_, hears)) = &mut self.lines else { continue };
            let (mut answer, mut has) = (None, None);
            hears.open(&mut self.came, |body| match body.len() {
                8 => has = Some(words::<1>(body)),
                _ => answer = body.first_chunk::<8>().map(|b| words::<1>(b)),
            })?;
            if let Some(said) = answer {
                (self.welcome, self.refused) = (said == [YES], said != [YES]);
            }
            if let Some([said]) = has {
                (self.got, self.in_place) = (said & !IN_PLACE, said & IN_PLACE != 0);
            }
            if answer.is_some() || has.is_some() {
                self.since = Instant::now();
            }
        }
    }

    /// Hears whether this is the mirror. If so, it hears what this one wants.
    fn meet(&mut self, at: Addr, key: &Key) -> Result<()> {
        let Some(first) = self.came.get(..2 * key::LONG) else { return Ok(()) };
        let (theirs, proof) = first.split_at(key::LONG);
        let greeting = Greeting::new(key, at, &self.ours, theirs);
        if !key::is_same(&greeting.prove(MIRROR), proof) {
            return Err(Error::other("this is not the mirror"));
        }
        let (mut says, hears) = (greeting.line(FROM_GATE), greeting.line(FROM_MIRROR));
        self.out.extend(greeting.prove(GATE));
        says.close(&put(&self.hello), &mut self.out);
        self.lines = Some((says, hears));
        self.came.drain(..2 * key::LONG);
        self.since = Instant::now();
        self.flush();
        Ok(())
    }

    /// Whether the mirror was sent something, or called, and did not say a word for too long.
    fn is_silent(&mut self, written: i64) -> bool {
        if self.welcome && self.base + self.got as i64 == written {
            self.since = Instant::now();
        }
        self.since.elapsed() > AWAY
    }
}

/// The gate's side: sends the log, and knows how much of it cannot be lost any more.
pub struct Mirror {
    pub at: Addr,
    key: Key,
    /// By what the mirror knows this gate, and whether it was ever in place there.
    pub gate: u64,
    pub known: bool,
    run: u64,
    poll: Poll,
    now: Option<Stream>,
    /// A shorter log that takes the place of the first one.
    next: Option<Stream>,
    safe: i64,
    fenced: bool,
    tried: Option<Instant>,
}

impl Mirror {
    pub fn new(at: Addr, key: Key, gate: u64, known: bool) -> Result<Self> {
        let (run, poll) = (name()?, Poll::new()?);
        Ok(Self { at, key, gate, known, run, poll, now: None, next: None, safe: i64::MIN, fenced: false, tried: None })
    }

    /// Rings when it has something to say, or can take more.
    pub fn bell(&self) -> RawFd {
        self.poll.fd()
    }

    pub fn shape(&self) -> Shape {
        let mut streams = self.now.iter().chain(&self.next);
        match () {
            () if self.fenced => Shape::Fenced,
            () if streams.clone().any(|s| s.in_place) => Shape::Whole,
            () if streams.any(|s| s.welcome) => Shape::Behind,
            () => Shape::Away,
        }
    }

    /// Everything that was written up to here is at the mirror, and no other gate had taken it then.
    pub fn safe(&self) -> i64 {
        self.safe
    }

    /// Sends a log from its first byte, in place of whatever was sent before. The file is complete: it ends where the
    /// gate has written to.
    pub fn send(&mut self, file: &Arc<File>, size: u64, written: i64) {
        (self.now, self.next) = (None, None);
        self.now = self.begin(file, size, written);
    }

    /// The same beside the one that is sent already, so that nobody waits meanwhile.
    pub fn send_beside(&mut self, file: &Arc<File>, size: u64, written: i64) {
        if self.shape() != Shape::Whole || self.next.is_some() {
            return self.send(file, size, written);
        }
        self.next = self.begin(file, size, written);
        if self.next.is_none() {
            self.now = None;
        }
    }

    fn begin(&mut self, file: &Arc<File>, size: u64, written: i64) -> Option<Stream> {
        self.tried = Some(Instant::now());
        let base = written - size as i64;
        let hello = [if self.known { GO_ON } else { BEGIN }, self.gate, self.run, base as u64, size];
        let ours: Proof = key::random().ok()?;
        let fd = sys::connect(self.at, false, None).ok()?;
        self.poll.watch(fd.as_raw_fd(), 0, libc::EPOLLIN | libc::EPOLLOUT).ok()?;
        Some(Stream {
            fd,
            ours,
            hello,
            lines: None,
            out: MAGIC.iter().chain(&ours).copied().collect(),
            file: file.clone(),
            size,
            read: 0,
            rest: VecDeque::new(),
            base,
            welcome: false,
            refused: false,
            in_place: false,
            got: 0,
            came: Vec::new(),
            since: Instant::now(),
        })
    }

    /// Whether the log has to be sent again from its first byte.
    pub fn is_lost(&self) -> bool {
        self.now.is_none() && self.next.is_none() && !self.fenced && self.tried.is_none_or(|at| at.elapsed() > AGAIN)
    }

    /// The same bytes were just written to the log.
    pub fn write(&mut self, bytes: &[u8]) {
        for s in self.now.iter_mut().chain(&mut self.next) {
            s.rest.extend(bytes);
            s.flush();
        }
        self.watch();
    }

    /// Does what there is to do, `written` bytes into the log.
    pub fn turn(&mut self, written: i64) {
        // SAFETY: all zeroes is a valid epoll_event.
        let mut events = [unsafe { std::mem::zeroed() }; 2];
        self.poll.wait(&mut events, 0);
        for at in [&mut self.now, &mut self.next] {
            let Some(s) = at else { continue };
            s.flush();
            let heard = s.hear(self.at, &self.key);
            if s.in_place {
                self.safe = self.safe.max(s.base + s.got as i64);
            }
            self.fenced |= s.refused;
            if heard.is_err() || s.refused || s.is_silent(written) {
                *at = None;
            }
        }
        if let Some(n) = &self.next {
            // The mirror goes over to the new one when that has as much as the old one. So nothing more goes there.
            if n.sent_all() {
                self.now = None;
            }
            if n.in_place {
                self.now = self.next.take();
            }
        }
        self.watch();
    }

    fn watch(&self) {
        for s in self.now.iter().chain(&self.next) {
            let write = if s.can_send() { libc::EPOLLOUT } else { 0 };
            let _ = self.poll.watch(s.fd.as_raw_fd(), 0, libc::EPOLLIN | write);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Place(PathBuf);

    impl Drop for Place {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    impl Place {
        fn new(name: &str) -> Self {
            // In memory, if that is possible: how long a disk takes is not what is tested here.
            let memory = PathBuf::from("/dev/shm");
            let under = if memory.is_dir() { memory } else { std::env::temp_dir() };
            let at = under.join(format!("twincut-mirror-{name}-{}", std::process::id()));
            std::fs::create_dir_all(&at).unwrap();
            Self(at)
        }

        fn file(&self, name: &str, holds: &[u8]) -> Arc<File> {
            std::fs::write(self.0.join(name), holds).unwrap();
            Arc::new(File::open(self.0.join(name)).unwrap())
        }

        /// A mirror that keeps its log here.
        fn mirror(&self) -> Addr {
            let door = TcpListener::bind("127.0.0.1:0").unwrap();
            let at = Addr { ip: [127, 0, 0, 1].into(), port: door.local_addr().unwrap().port() };
            let shelf = Shelf::open(self.0.join("mirror")).unwrap();
            std::thread::spawn(move || receive(&door, shelf, &ours()));
            at
        }

        fn log(&self) -> Vec<u8> {
            std::fs::read(self.0.join("mirror")).unwrap()
        }
    }

    /// The key of the gate and the mirror here.
    fn ours() -> Key {
        Key::new(&[7; key::LONG])
    }

    fn gate(at: Addr, gate: u64, known: bool) -> Mirror {
        Mirror::new(at, ours(), gate, known).unwrap()
    }

    /// Somebody who calls and then does as this says.
    fn stranger(at: Addr) -> TcpStream {
        let s = TcpStream::connect((at.ip, at.port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        s
    }

    /// All that it is told until the mirror hangs up, and how long that took.
    fn told(mut s: &TcpStream) -> (Vec<u8>, Duration) {
        let (began, mut all) = (Instant::now(), Vec::new());
        match s.read_to_end(&mut all) {
            Ok(_) => {}
            Err(e) if e.kind() == ErrorKind::ConnectionReset => {}
            Err(e) => panic!("the mirror does not hang up: {e}"),
        }
        (all, began.elapsed())
    }

    fn until(m: &mut Mirror, written: i64, what: impl Fn(&Mirror) -> bool) {
        let began = Instant::now();
        while !what(m) {
            assert!(began.elapsed() < Duration::from_secs(5), "{:?} at {}", m.shape(), m.safe());
            m.turn(written);
        }
    }

    #[test]
    fn only_one_is_the_gate() {
        let place = Place::new("one");
        let (at, log) = (place.mirror(), place.file("log", b"one "));
        let new = place.0.join("new");
        assert!(take_over(at, &ours(), &new).is_err(), "there is no log yet");

        let mut first = gate(at, 1, false);
        first.send(&log, 4, 4);
        first.write(b"two ");
        until(&mut first, 8, |m| m.safe() == 8);
        assert_eq!((first.shape(), place.log()), (Shape::Whole, b"one two ".to_vec()));

        let mut other = gate(at, 5, false);
        other.send(&log, 4, 4);
        until(&mut other, 4, |m| m.shape() == Shape::Fenced);

        let name = take_over(at, &ours(), &new).unwrap();
        assert_eq!(std::fs::read(&new).unwrap(), b"one two ");
        first.write(b"three ");
        let began = Instant::now();
        while began.elapsed() < Duration::from_millis(100) {
            first.turn(14);
        }
        assert_eq!((first.safe(), place.log()), (8, b"one two ".to_vec()), "it is not the gate any more");
        // It calls again, since it cannot know why nobody answers.
        first.known = true;
        first.send(&log, 4, 14);
        until(&mut first, 14, |m| m.shape() == Shape::Fenced);

        let mut second = gate(at, name, true);
        second.send(&place.file("new", b"one two "), 8, 8);
        until(&mut second, 8, |m| m.safe() == 8);
    }

    #[test]
    fn a_new_log_takes_the_place_of_the_old_one_when_it_has_as_much() {
        let place = Place::new("place");
        let mut m = gate(place.mirror(), 1, false);
        m.send(&place.file("log", b"a long log "), 11, 11);
        until(&mut m, 11, |m| m.safe() == 11);
        m.send_beside(&place.file("short", b"short "), 6, 11);
        m.write(b"more ");
        until(&mut m, 16, |m| m.safe() == 16 && m.next.is_none());
        assert_eq!(place.log(), b"short more ");
    }

    #[test]
    fn a_mirror_that_was_started_again_after_its_machine_was_lost_has_no_log() {
        let place = Place::new("boot");
        place.file("mirror", b"the end may be missing");
        place.file("mirror.owner", b"1 another-boot");
        let at = place.mirror();
        assert!(take_over(at, &ours(), &place.0.join("new")).is_err());
        let mut m = gate(at, 1, true);
        m.send(&place.file("log", b"all of it"), 9, 9);
        until(&mut m, 9, |m| m.safe() == 9);
        assert!(Shelf::open(place.0.join("mirror")).unwrap().complete, "one that is started now has all of it");
        assert!(take_over(at, &ours(), &place.0.join("new")).is_ok());
    }

    #[test]
    fn strangers_get_nothing_and_stop_nothing() {
        let place = Place::new("strangers");
        let at = place.mirror();
        let mut m = gate(at, 1, false);
        m.send(&place.file("log", b"a log "), 6, 6);
        until(&mut m, 6, |m| m.safe() == 6);

        // As it was asked for before there was a key.
        let old = stranger(at);
        (&old).write_all(&[&b"1tucniwt"[..], &put(&[TAKE_OVER, 0, 0, 0, 0])].concat()).unwrap();
        assert_eq!(told(&old).0, b"");
        // Somebody who knows all but the key: it is told what the mirror thought of and its proof, and nothing else.
        let hello = [TAKE_OVER, 0, 0, 0, 0];
        let wrong = Key::new(&[8; key::LONG]);
        assert!(call(&stranger(at), at, &wrong, &hello).is_err(), "it does not even take this for the mirror");
        let [s, t] = [stranger(at), stranger(at)];
        let random: Proof = key::random().unwrap();
        for s in [&s, &t] {
            let mut first = [0; 2 * key::LONG];
            (&*s).write_all(&[&MAGIC[..], &random].concat()).unwrap();
            (&*s).read_exact(&mut first).unwrap();
            let (theirs, proof) = first.split_at(key::LONG);
            let proof = if std::ptr::eq(s, &t) { proof.to_vec() } else { Greeting::new(&wrong, at, &random, theirs).prove(GATE).to_vec() };
            let _ = (&*s).write_all(&[&proof[..], &[0; 5 * 8 + AROUND]].concat());
            assert_eq!(told(s).0, b"", "a wrong proof, or the mirror's own");
        }
        m.write(b"more ");
        until(&mut m, 11, |m| m.safe() == 11);
        assert_eq!((m.shape(), place.log()), (Shape::Whole, b"a log more ".to_vec()));
    }

    #[test]
    fn what_was_said_once_is_good_for_nothing_else() {
        let place = Place::new("again");
        let at = place.mirror();
        // Everything that a true gate sends, as somebody on the way sees it.
        let (first, second, key) = (stranger(at), stranger(at), ours());
        let thought: Proof = key::random().unwrap();
        let mut theirs = [0; 2 * key::LONG];
        (&first).write_all(&[&MAGIC[..], &thought].concat()).unwrap();
        (&first).read_exact(&mut theirs).unwrap();
        let greeting = Greeting::new(&key, at, &thought, &theirs[..key::LONG]);
        let (mut says, mut rest) = (greeting.line(FROM_GATE), greeting.prove(GATE).to_vec());
        says.close(&put(&[BEGIN, 1, 1, 0, 6]), &mut rest);
        says.close(b"a log ", &mut rest);
        (&first).write_all(&rest).unwrap();
        let began = Instant::now();
        while std::fs::read(place.0.join("mirror")).ok() != Some(b"a log ".to_vec()) {
            assert!(began.elapsed() < Duration::from_secs(5));
        }
        (&second).write_all(&[&MAGIC[..], &thought].concat()).unwrap();
        (&second).read_exact(&mut theirs).unwrap();
        let _ = (&second).write_all(&rest);
        assert_eq!(told(&second).0, b"", "the same once more");

        // The same message again, one that was changed, and one that is longer than any.
        let mut before = Vec::new();
        says.close(b"more ", &mut before);
        for bad in 0..3 {
            let s = stranger(at);
            let mut talk = call(&s, at, &key, &[GO_ON, 1, 2 + bad, 0, 0]).unwrap();
            assert_eq!(talk.hear_words::<3>().unwrap()[0], YES);
            let mut out = Vec::new();
            talk.says.close(b"xx", &mut out);
            (&s).write_all(&out).unwrap();
            assert_eq!(talk.hear_words().unwrap(), [2 | IN_PLACE]);
            match bad {
                0 => {}
                1 => {
                    out.clear();
                    talk.says.close(b"yy", &mut out);
                    out[4] ^= 1;
                }
                _ => out = [u32::MAX.to_le_bytes().to_vec(), before.clone()].concat(),
            }
            (&s).write_all(&out).unwrap();
            assert_eq!((told(&s).0, place.log()), (Vec::new(), b"xx".to_vec()), "case {bad}");
        }
    }

    /// What answers in the mirror's place, and says all that one could say who listened to everything.
    #[test]
    fn a_gate_believes_only_its_mirror() {
        let place = Place::new("false");
        let log = place.file("log", b"a log ");
        for what in ["another key", "an earlier mirror", "a changed answer", "the gate's own words"] {
            let door = TcpListener::bind("127.0.0.1:0").unwrap();
            let at = Addr { ip: [127, 0, 0, 1].into(), port: door.local_addr().unwrap().port() };
            let liar = std::thread::spawn(move || {
                let (mut s, _) = door.accept().unwrap();
                let mut first = [0; 8 + key::LONG];
                s.read_exact(&mut first).unwrap();
                let key = if what == "another key" { Key::new(b"another") } else { ours() };
                let called = Addr { port: if what == "an earlier mirror" { at.port ^ 1 } else { at.port }, ..at };
                let greeting = Greeting::new(&key, called, &first[8..], &[9; key::LONG]);
                let proof = greeting.prove(if what == "the gate's own words" { GATE } else { MIRROR });
                s.write_all(&[&[9; key::LONG][..], &proof].concat()).unwrap();
                let mut rest = [0; key::LONG + 5 * 8 + AROUND];
                let heard = s.read_exact(&mut rest).is_ok();
                let mut out = Vec::new();
                greeting.line(FROM_MIRROR).close(&put(&[NOT_YOURS, 0, 0]), &mut out);
                // It says that this one is welcome.
                out[4] ^= 1;
                let _ = s.write_all(&out);
                let _ = s.read_exact(&mut [0]);
                heard
            });
            let mut m = gate(at, 1, true);
            m.send(&log, 6, 6);
            let began = Instant::now();
            while m.now.is_some() {
                assert!(began.elapsed() < Duration::from_secs(5), "{what}");
                m.turn(6);
            }
            assert_eq!((m.shape(), m.safe(), m.is_lost()), (Shape::Away, i64::MIN, false), "{what}");
            assert_eq!(liar.join().unwrap(), what == "a changed answer", "{what}: it is told nothing before it has proven itself");
        }
    }

    #[test]
    fn whoever_says_nothing_has_to_go_and_keeps_nobody_out() {
        let place = Place::new("silent");
        let at = place.mirror();
        let first = stranger(at);
        // One that says something every now and then does not get longer either.
        let slow = stranger(at);
        let (silence, slowly) = std::thread::scope(|s| {
            s.spawn(|| {
                MAGIC
                    .iter()
                    .cycle()
                    .take(20)
                    .all(|b| (&slow).write_all(&[*b]).inspect(|()| std::thread::sleep(Duration::from_millis(100))).is_ok())
            });
            (told(&first).1, told(&slow).1)
        });
        assert!(silence > PROVE / 2 && silence < PROVE * 4 && slowly < PROVE * 3 / 2, "{silence:?} {slowly:?}");

        // From one address only so many stay, and those that came last.
        let all: Vec<TcpStream> = (0..50).map(|_| stranger(at)).collect();
        let began = Instant::now();
        all[..50 - FROM_ONE].iter().for_each(|s| _ = told(s));
        assert!(began.elapsed() < PROVE * 3 / 4, "the rest had to go at once: {:?}", began.elapsed());
        let mut m = gate(at, 1, false);
        m.send(&place.file("log", b"a log "), 6, 6);
        let began = Instant::now();
        until(&mut m, 6, |m| m.safe() == 6);
        assert!(began.elapsed() < PROVE / 2, "{:?}", began.elapsed());
    }
}
