//! The log on a second machine, for when the gate's own machine is lost.
//!
//! The mirror is a small process that takes the log from the gate and says how much of it it has. Whoever wants to be
//! the next gate asks it for the log. From then on it takes nothing from the gate before that one, which can then not
//! pass anything on either. So there are never two gates that clients hear.
//!
//! The gate sends its log from the first byte whenever it begins a new file, or finds the mirror again after it was
//! away. The mirror goes on with what it has until the new one is as complete as that.

use crate::sys::{self, Addr, Poll};
use std::collections::VecDeque;
use std::fs::{File, OpenOptions};
use std::io::{Error, ErrorKind, Read, Result, Write};
use std::net::{TcpListener, TcpStream};
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

const MAGIC: u64 = u64::from_be_bytes(*b"twincut1");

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

fn get<const N: usize>(mut from: &TcpStream) -> Result<[u64; N]> {
    let mut b = vec![0; N * 8];
    from.read_exact(&mut b)?;
    Ok(words(&b))
}

/// A number that no other gate has.
pub fn name() -> Result<u64> {
    let mut b = [0; 8];
    File::open("/dev/urandom")?.read_exact(&mut b)?;
    // Nobody is 0.
    Ok(u64::from_le_bytes(b) | 1)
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

/// Runs the mirror.
pub fn serve(at: Addr, log: PathBuf) -> Result<()> {
    let shelf = Arc::new(Mutex::new(Shelf::open(log)?));
    let door = TcpListener::bind((at.ip, at.port))?;
    loop {
        let (stream, _) = door.accept()?;
        let shelf = shelf.clone();
        // A gate that is gone, or not the one any more, is no reason to stop.
        std::thread::spawn(move || attend(&stream, &shelf).inspect_err(|e| eprintln!("twincut-gate: a gate is gone: {e}")));
    }
}

fn lock(shelf: &Mutex<Shelf>) -> MutexGuard<'_, Shelf> {
    shelf.lock().expect("no thread panics with it")
}

fn attend(mut stream: &TcpStream, shelf: &Mutex<Shelf>) -> Result<()> {
    stream.set_nodelay(true)?;
    sys::keep_asking(stream.as_raw_fd(), SILENCE);
    let [magic, what, gate, run, base, size] = get(stream)?;
    if magic != MAGIC {
        return Err(Error::other("this is not a gate"));
    }
    let h = Hello { what, gate, run, base: base as i64, size };
    let mut s = lock(shelf);
    let answer = s.admit(&h)?;
    if what == TAKE_OVER && answer == YES {
        // Nobody writes it any more.
        let (mut log, gate) = (File::open(&s.log)?, s.gate);
        drop(s);
        stream.write_all(&put(&[YES, log.metadata()?.len(), gate]))?;
        return std::io::copy(&mut log, &mut stream).map(drop);
    }
    if answer != YES {
        drop(s);
        return stream.write_all(&put(&[answer, 0]));
    }
    s.streams += 1;
    let me = s.streams;
    s.next = me;
    let new = s.log.with_extension("next");
    // The one before this may still be writing to its own.
    let _ = std::fs::remove_file(&new);
    let mut file = OpenOptions::new().create_new(true).write(true).open(&new)?;
    drop(s);
    stream.write_all(&put(&[YES, 0]))?;
    let (mut got, mut buffer) = (0, vec![0; 1 << 20]);
    loop {
        let n = stream.read(&mut buffer)?;
        if n == 0 {
            return Ok(());
        }
        let mut s = lock(shelf);
        if s.now != me && s.next != me {
            return Err(Error::other("another one has taken its place"));
        }
        file.write_all(&buffer[..n])?;
        got += n as u64;
        let has = h.base + got as i64;
        // The gate may already have passed on what follows from the log that was here before.
        if s.next == me && got >= h.size && (!s.complete || s.run != h.run || has >= s.has) {
            std::fs::rename(&new, &s.log)?;
            (s.now, s.next, s.complete, s.run) = (me, 0, true, h.run);
        }
        let place = if s.now == me { IN_PLACE } else { 0 };
        if s.now == me {
            s.has = has;
        }
        drop(s);
        stream.write_all(&put(&[got | place]))?;
    }
}

// --- The next gate ---

/// Becomes the gate in place of the one before, and puts the log where this one goes on from it. Says by what name the
/// mirror knows this one.
pub fn take_over(from: Addr, log: &Path) -> Result<u64> {
    let mut stream = TcpStream::connect_timeout(&(from.ip, from.port).into(), Duration::from_secs(SILENCE.into()))?;
    sys::keep_asking(stream.as_raw_fd(), SILENCE);
    stream.write_all(&put(&[MAGIC, TAKE_OVER, 0, 0, 0, 0]))?;
    let [answer, long] = get(&stream)?;
    if answer != YES {
        return Err(Error::other(format!("the mirror at {from} has no complete log")));
    }
    let [gate] = get(&stream)?;
    let new = log.with_extension("new");
    let _ = std::fs::remove_file(&new);
    let mut file = OpenOptions::new().create_new(true).write(true).open(&new)?;
    if std::io::copy(&mut (&stream).take(long), &mut file)? < long {
        return Err(ErrorKind::UnexpectedEof.into());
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
    /// What goes before the log.
    hello: VecDeque<u8>,
    /// What the file held when this began, and how much of that was sent. What came later is kept in `rest`.
    file: Arc<File>,
    size: u64,
    read: u64,
    rest: VecDeque<u8>,
    /// Where the log begins, as the gate counts.
    base: i64,
    welcome: bool,
    in_place: bool,
    /// How much of it the mirror has.
    got: u64,
    /// What the mirror has said so far of its next word.
    heard: Vec<u8>,
    /// When it last said something, or had everything.
    since: Instant,
}

/// How much is sent before others have their turn.
const PIECE: usize = 4 << 20;

impl Stream {
    fn sent_all(&self) -> bool {
        self.hello.is_empty() && self.read == self.size && self.rest.is_empty()
    }

    /// Sends what the kernel takes. An error is reported by the next read.
    fn flush(&mut self) {
        let fd = self.fd.as_raw_fd();
        let before = self.read;
        loop {
            let sent = if !self.hello.is_empty() {
                sys::write(fd, self.hello.as_slices().0).inspect(|n| _ = self.hello.drain(..n))
            } else if self.read < self.size {
                if self.read - before > PIECE as u64 {
                    return;
                }
                sys::send_file(fd, &self.file, self.read, (self.size - self.read) as usize).inspect(|n| self.read += *n as u64)
            } else if !self.rest.is_empty() {
                sys::write(fd, self.rest.as_slices().0).inspect(|n| _ = self.rest.drain(..n))
            } else {
                return;
            };
            match sent {
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                Ok(1..) => {}
                _ => return,
            }
        }
    }

    /// Takes what the mirror says. Fails once there is nothing more to come.
    fn hear(&mut self) -> Result<()> {
        let mut b = [0; 4096];
        loop {
            let n = match sys::read(self.fd.as_raw_fd(), &mut b) {
                Ok(0) => return Err(ErrorKind::UnexpectedEof.into()),
                Ok(n) => n,
                Err(e) if e.kind() == ErrorKind::WouldBlock => return Ok(()),
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            };
            self.since = Instant::now();
            self.heard.extend(&b[..n]);
            if !self.welcome && self.heard.len() >= 16 {
                if words::<1>(&self.heard) != [YES] {
                    return Err(ErrorKind::PermissionDenied.into());
                }
                self.welcome = true;
                self.heard.drain(..16);
            }
            if self.welcome {
                let whole = self.heard.len() / 8 * 8;
                if let Some(last) = self.heard[..whole].rchunks(8).next() {
                    let [said] = words(last);
                    (self.got, self.in_place) = (said & !IN_PLACE, said & IN_PLACE != 0);
                }
                self.heard.drain(..whole);
            }
        }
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
    pub fn new(at: Addr, gate: u64, known: bool) -> Result<Self> {
        let (run, poll) = (name()?, Poll::new()?);
        Ok(Self { at, gate, known, run, poll, now: None, next: None, safe: i64::MIN, fenced: false, tried: None })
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
        let hello = [MAGIC, if self.known { GO_ON } else { BEGIN }, self.gate, self.run, base as u64, size];
        let fd = sys::connect(self.at, false, None).ok()?;
        self.poll.watch(fd.as_raw_fd(), 0, libc::EPOLLIN | libc::EPOLLOUT).ok()?;
        Some(Stream {
            fd,
            hello: put(&hello).into(),
            file: file.clone(),
            size,
            read: 0,
            rest: VecDeque::new(),
            base,
            welcome: false,
            in_place: false,
            got: 0,
            heard: Vec::new(),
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
        let mut refused = false;
        for at in [&mut self.now, &mut self.next] {
            let Some(s) = at else { continue };
            s.flush();
            let heard = s.hear();
            if s.in_place {
                self.safe = self.safe.max(s.base + s.got as i64);
            }
            if heard.is_err() || s.is_silent(written) {
                refused |= heard.is_err_and(|e| e.kind() == ErrorKind::PermissionDenied);
                *at = None;
            }
        }
        self.fenced |= refused;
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
            let write = if s.sent_all() { 0 } else { libc::EPOLLOUT };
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
            let at = std::env::temp_dir().join(format!("twincut-mirror-{name}-{}", std::process::id()));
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
            drop(door);
            let log = self.0.join("mirror");
            std::thread::spawn(move || serve(at, log));
            while TcpStream::connect((at.ip, at.port)).is_err() {}
            at
        }

        fn log(&self) -> Vec<u8> {
            std::fs::read(self.0.join("mirror")).unwrap()
        }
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
        assert!(take_over(at, &new).is_err(), "there is no log yet");

        let mut first = Mirror::new(at, 1, false).unwrap();
        first.send(&log, 4, 4);
        first.write(b"two ");
        until(&mut first, 8, |m| m.safe() == 8);
        assert_eq!((first.shape(), place.log()), (Shape::Whole, b"one two ".to_vec()));

        let mut other = Mirror::new(at, 5, false).unwrap();
        other.send(&log, 4, 4);
        until(&mut other, 4, |m| m.shape() == Shape::Fenced);

        let gate = take_over(at, &new).unwrap();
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

        let mut second = Mirror::new(at, gate, true).unwrap();
        second.send(&place.file("new", b"one two "), 8, 8);
        until(&mut second, 8, |m| m.safe() == 8);
    }

    #[test]
    fn a_new_log_takes_the_place_of_the_old_one_when_it_has_as_much() {
        let place = Place::new("place");
        let mut m = Mirror::new(place.mirror(), 1, false).unwrap();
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
        assert!(take_over(at, &place.0.join("new")).is_err());
        let mut m = Mirror::new(at, 1, true).unwrap();
        m.send(&place.file("log", b"all of it"), 9, 9);
        until(&mut m, 9, |m| m.safe() == 9);
        assert!(take_over(at, &place.0.join("new")).is_ok());
    }
}
