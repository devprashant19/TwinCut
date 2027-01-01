//! The log on disk. If the gate is lost together with the machine, the log and any point still
//! rebuild every answer that was given.
//!
//! A file is a row of frames: length, its complement, CRC-32 of the body, body. A last frame that was not written to
//! its end is dropped, since nothing that it describes was carried out before the file had it. That holds when the gate's
//! processes die. When its whole machine does, more may be missing, unless the gate waits for the disk: see [`crate::hold`].
//! Any other damage makes the log useless: what it no longer tells may have been told to a client.

use crate::core::{Id, Lsn, Point, Side};
use crate::mirror::Mirror;
use crate::sys::{Addr, Ends, Fork};
use std::fs::{File, OpenOptions};
use std::io::{BufReader, BufWriter, Error, ErrorKind, Read, Result, Seek, SeekFrom, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Entry {
    First {
        lsn: Lsn,
        next_id: Id,
    },
    Conn {
        id: Id,
        side: Side,
        port: u16,
        opened: Lsn,
        /// How many of its answers have to be in a point before they leave.
        cover: u32,
        bases: (u64, u64),
        ends: [Option<Lsn>; 4],
    },
    Open {
        id: Id,
        side: Side,
        port: u16,
        cover: u32,
        at: u64,
    },
    In {
        id: Id,
        at: u64,
        bytes: Vec<u8>,
    },
    Out {
        id: Id,
        at: u64,
        bytes: Vec<u8>,
    },
    InEnd {
        id: Id,
        at: u64,
    },
    OutEnd {
        id: Id,
        at: u64,
    },
    Reset {
        id: Id,
        at: u64,
    },
    Break {
        id: Id,
        at: u64,
    },
    Closed {
        id: Id,
    },
    Void {
        id: Id,
    },
    Gap {
        at: u64,
    },
    Point(Point),
    /// Nothing before `first` is needed after that.
    Forget {
        name: String,
        first: Lsn,
    },
    Ends {
        id: Id,
        ends: Ends,
    },
    /// What this connection asked from here on never happened.
    Cut {
        id: Id,
        lsn: Lsn,
    },
    /// By what the gate knows the machine's kernel.
    Kernel([u32; 2]),
    /// The machine said something here that nobody heard.
    Unsaid {
        id: Id,
        at: u64,
        from: u64,
    },
    /// The same, for all that is in the log from there on. Of the first output the bytes before `to` stay.
    Unsay {
        id: Id,
        lsn: Lsn,
        to: Option<u64>,
    },
    /// What the machine said before `lsn` may leave, since a point holds it.
    Covered {
        lsn: Lsn,
    },
    /// What it takes to build the connection of a client or a service again. The kernel knows its socket by `cookie`.
    Far {
        id: Id,
        cookie: u64,
        ends: Ends,
    },
    /// The far side has the output before `to` for certain.
    Got {
        id: Id,
        to: u64,
    },
    /// Output that no record holds any more, and that the far side may not have.
    Rest {
        id: Id,
        bytes: Vec<u8>,
    },
    /// The far side has all that it will get.
    FarOver {
        id: Id,
    },
    /// How many answers there were on this connection before the log begins, and whether it heard something since.
    Count {
        id: Id,
        answers: u32,
        heard: bool,
    },
    /// This client asked last, and has no answer yet.
    Turn {
        id: Id,
    },
    /// The machine that has the log as well, by what it knows this gate, and whether it had that log ever. None if
    /// the gate goes on alone.
    Mirror {
        at: Option<(Addr, u64, bool)>,
    },
    /// While there was no mirror, the far side was told that the input before `to` has arrived.
    Acked {
        id: Id,
        to: u64,
    },
    /// Someone called and was told that they are connected. There is no connection for them in the log yet.
    Call {
        ends: Ends,
    },
    /// Output from `at` on that the gate had not read when a point was taken. The machine takes it for delivered.
    Unread {
        id: Id,
        at: u64,
        bytes: Vec<u8>,
    },
    /// All but the last `behind` bytes before this is on the disk.
    OnDisk {
        behind: u64,
    },
}

fn crc(bytes: &[u8]) -> u32 {
    const TABLE: [u32; 256] = {
        let mut t = [0; 256];
        let mut i = 0;
        while i < 256 {
            let mut c = i as u32;
            let mut k = 0;
            while k < 8 {
                c = if c & 1 == 1 { 0xedb8_8320 ^ (c >> 1) } else { c >> 1 };
                k += 1;
            }
            t[i] = c;
            i += 1;
        }
        t
    };
    !bytes.iter().fold(!0, |c, b| TABLE[((c ^ u32::from(*b)) & 255) as usize] ^ (c >> 8))
}

#[derive(Default)]
struct Out(Vec<u8>);
impl Out {
    fn n(&mut self, n: u64) -> &mut Self {
        self.0.extend(n.to_le_bytes());
        self
    }
    fn maybe(&mut self, n: Option<u64>) -> &mut Self {
        self.n(n.map_or(0, |n| n + 1))
    }
    fn bytes(&mut self, b: &[u8]) -> &mut Self {
        self.n(b.len() as u64);
        self.0.extend(b);
        self
    }
    fn side(&mut self, s: Side) -> &mut Self {
        self.n(u64::from(s == Side::Service))
    }
    fn addr(&mut self, a: &Addr) -> &mut Self {
        self.n(u64::from(u32::from(a.ip))).n(u64::from(a.port))
    }
    fn ends(&mut self, e: &Ends) -> &mut Self {
        self.addr(&e.us).addr(&e.them).n(u64::from(e.first_out)).n(u64::from(e.first_in)).n(u64::from(e.mss));
        self.n(u64::from(e.scale_out)).n(u64::from(e.scale_in)).n(u64::from(e.options))
    }
}

struct In<'a>(&'a [u8]);
impl In<'_> {
    fn n(&mut self) -> Option<u64> {
        let (n, rest) = self.0.split_first_chunk::<8>()?;
        self.0 = rest;
        Some(u64::from_le_bytes(*n))
    }
    fn maybe(&mut self) -> Option<Option<u64>> {
        Some(self.n()?.checked_sub(1))
    }
    fn bytes(&mut self) -> Option<Vec<u8>> {
        let n = self.n()? as usize;
        let (b, rest) = self.0.split_at_checked(n)?;
        self.0 = rest;
        Some(b.to_vec())
    }
    fn name(&mut self) -> Option<String> {
        String::from_utf8(self.bytes()?).ok()
    }
    fn side(&mut self) -> Option<Side> {
        Some(if self.n()? == 1 { Side::Service } else { Side::Client })
    }
    fn addr(&mut self) -> Option<Addr> {
        Some(Addr { ip: (self.n()? as u32).into(), port: self.n()? as u16 })
    }
    fn ends(&mut self) -> Option<Ends> {
        Some(Ends {
            us: self.addr()?,
            them: self.addr()?,
            first_out: self.n()? as u32,
            first_in: self.n()? as u32,
            mss: self.n()? as u32,
            scale_out: self.n()? as u8,
            scale_in: self.n()? as u8,
            options: self.n()? as u8,
        })
    }
}

impl Entry {
    fn encode(&self) -> Vec<u8> {
        let mut o = Out::default();
        match self {
            Entry::First { lsn, next_id } => o.n(0).n(*lsn).n(*next_id),
            Entry::Conn { id, side, port, opened, cover, bases, ends } => {
                o.n(1).n(*id).side(*side).n(u64::from(*port)).n(*opened).n(u64::from(*cover)).n(bases.0).n(bases.1);
                ends.iter().fold(&mut o, |o, e| o.maybe(*e))
            }
            Entry::Open { id, side, port, cover, at } => o.n(2).n(*id).side(*side).n(u64::from(*port)).n(u64::from(*cover)).n(*at),
            Entry::In { id, at, bytes } => o.n(3).n(*id).n(*at).bytes(bytes),
            Entry::Out { id, at, bytes } => o.n(4).n(*id).n(*at).bytes(bytes),
            Entry::InEnd { id, at } => o.n(5).n(*id).n(*at),
            Entry::OutEnd { id, at } => o.n(6).n(*id).n(*at),
            Entry::Reset { id, at } => o.n(7).n(*id).n(*at),
            Entry::Closed { id } => o.n(8).n(*id),
            Entry::Void { id } => o.n(9).n(*id),
            Entry::Gap { at } => o.n(10).n(*at),
            Entry::Point(p) => {
                o.n(11).bytes(p.name.as_bytes()).n(p.low).n(p.begin).maybe(p.end).n(p.ended as u64).n(p.outside.len() as u64);
                p.outside.iter().fold(&mut o, |o, id| o.n(*id)).n(p.said.len() as u64);
                p.said.iter().fold(&mut o, |o, (id, to)| o.n(*id).n(*to))
            }
            Entry::Forget { name, first } => o.n(12).bytes(name.as_bytes()).n(*first),
            Entry::Ends { id, ends } => o.n(13).n(*id).ends(ends),
            Entry::Cut { id, lsn } => o.n(14).n(*id).n(*lsn),
            Entry::Break { id, at } => o.n(16).n(*id).n(*at),
            Entry::Kernel(by) => o.n(15).n(u64::from(by[0])).n(u64::from(by[1])),
            Entry::Unsaid { id, at, from } => o.n(17).n(*id).n(*at).n(*from),
            Entry::Unsay { id, lsn, to } => o.n(18).n(*id).n(*lsn).maybe(*to),
            Entry::Covered { lsn } => o.n(19).n(*lsn),
            Entry::Far { id, cookie, ends } => o.n(30).n(*id).n(*cookie).ends(ends),
            Entry::Got { id, to } => o.n(31).n(*id).n(*to),
            Entry::Rest { id, bytes } => o.n(32).n(*id).bytes(bytes),
            Entry::FarOver { id } => o.n(33).n(*id),
            Entry::Turn { id } => o.n(34).n(*id),
            Entry::Count { id, answers, heard } => o.n(35).n(*id).n(u64::from(*answers)).n(u64::from(*heard)),
            Entry::Mirror { at: None } => o.n(36),
            Entry::Mirror { at: Some((at, gate, known)) } => o.n(36).addr(at).n(*gate).n(u64::from(*known)),
            Entry::Acked { id, to } => o.n(37).n(*id).n(*to),
            Entry::Call { ends } => o.n(38).ends(ends),
            Entry::Unread { id, at, bytes } => o.n(39).n(*id).n(*at).bytes(bytes),
            Entry::OnDisk { behind } => o.n(40).n(*behind),
        };
        o.0
    }

    fn decode(b: &[u8]) -> Option<Entry> {
        let mut i = In(b);
        let e = match i.n()? {
            0 => Entry::First { lsn: i.n()?, next_id: i.n()? },
            1 => Entry::Conn {
                id: i.n()?,
                side: i.side()?,
                port: i.n()? as u16,
                opened: i.n()?,
                cover: i.n()? as u32,
                bases: (i.n()?, i.n()?),
                ends: [i.maybe()?, i.maybe()?, i.maybe()?, i.maybe()?],
            },
            2 => Entry::Open { id: i.n()?, side: i.side()?, port: i.n()? as u16, cover: i.n()? as u32, at: i.n()? },
            3 => Entry::In { id: i.n()?, at: i.n()?, bytes: i.bytes()? },
            4 => Entry::Out { id: i.n()?, at: i.n()?, bytes: i.bytes()? },
            5 => Entry::InEnd { id: i.n()?, at: i.n()? },
            6 => Entry::OutEnd { id: i.n()?, at: i.n()? },
            7 => Entry::Reset { id: i.n()?, at: i.n()? },
            8 => Entry::Closed { id: i.n()? },
            9 => Entry::Void { id: i.n()? },
            10 => Entry::Gap { at: i.n()? },
            11 => Entry::Point(Point {
                name: i.name()?,
                low: i.n()?,
                begin: i.n()?,
                end: i.maybe()?,
                ended: i.n()? as usize,
                outside: (0..i.n()?).map(|_| i.n()).collect::<Option<_>>()?,
                said: (0..i.n()?).map(|_| Some((i.n()?, i.n()?))).collect::<Option<_>>()?,
            }),
            12 => Entry::Forget { name: i.name()?, first: i.n()? },
            13 => Entry::Ends { id: i.n()?, ends: i.ends()? },
            14 => Entry::Cut { id: i.n()?, lsn: i.n()? },
            15 => Entry::Kernel([i.n()? as u32, i.n()? as u32]),
            16 => Entry::Break { id: i.n()?, at: i.n()? },
            17 => Entry::Unsaid { id: i.n()?, at: i.n()?, from: i.n()? },
            18 => Entry::Unsay { id: i.n()?, lsn: i.n()?, to: i.maybe()? },
            19 => Entry::Covered { lsn: i.n()? },
            30 => Entry::Far { id: i.n()?, cookie: i.n()?, ends: i.ends()? },
            31 => Entry::Got { id: i.n()?, to: i.n()? },
            32 => Entry::Rest { id: i.n()?, bytes: i.bytes()? },
            33 => Entry::FarOver { id: i.n()? },
            34 => Entry::Turn { id: i.n()? },
            35 => Entry::Count { id: i.n()?, answers: i.n()? as u32, heard: i.n()? == 1 },
            36 if i.0.is_empty() => Entry::Mirror { at: None },
            36 => Entry::Mirror { at: Some((i.addr()?, i.n()?, i.n()? == 1)) },
            37 => Entry::Acked { id: i.n()?, to: i.n()? },
            38 => Entry::Call { ends: i.ends()? },
            39 => Entry::Unread { id: i.n()?, at: i.n()?, bytes: i.bytes()? },
            40 => Entry::OnDisk { behind: i.n()? },
            _ => return None,
        };
        i.0.is_empty().then_some(e)
    }
}

/// The least that a disk writes at once.
const BLOCK: u64 = 512;

/// Brings the log to the disk on a thread of its own, so that the gate goes on meanwhile. What leaves
/// for clients and services waits for it.
struct Syncer {
    shared: Arc<(Mutex<Due>, Condvar)>,
    bell: Arc<File>,
}

struct Due {
    /// None once the disk did not take it, and why. Nobody knows then what of it is there.
    file: Option<Arc<File>>,
    failed: Option<String>,
    /// A shorter file with the same in it, which takes the log's name once both are on the disk.
    next: Option<(Arc<File>, PathBuf)>,
    written: u64,
    synced: u64,
    over: bool,
}

impl Syncer {
    fn start() -> Result<Self> {
        let due = Due { file: None, failed: None, next: None, written: 0, synced: 0, over: false };
        let (shared, bell) = (Arc::new((Mutex::new(due), Condvar::new())), Arc::new(crate::sys::bell()?));
        let (its, rings) = (shared.clone(), bell.clone());
        std::thread::spawn(move || {
            let (due, changed) = &*its;
            let mut d = due.lock().expect("no thread panics with it");
            loop {
                let idle = |d: &mut Due| !d.over && (d.file.is_none() || (d.synced == d.written && d.next.is_none()));
                d = changed.wait_while(d, idle).expect("as above");
                let Some(file) = d.file.clone().filter(|_| !d.over) else { return };
                let (next, target) = (d.next.clone(), d.written);
                drop(d);
                let result = file.sync_data().and_then(|()| match &next {
                    Some((next, path)) => next.sync_data().and_then(|()| take_place(path)),
                    None => Ok(()),
                });
                d = due.lock().expect("as above");
                match result {
                    Ok(()) => {
                        if let Some((next, _)) = next {
                            (d.file, d.next) = (Some(next), None);
                        }
                        // Another file may have taken its place meanwhile, and that one was complete from the start.
                        d.synced = d.synced.max(target);
                    }
                    Err(e) if d.file.as_ref().is_some_and(|f| Arc::ptr_eq(f, &file)) => {
                        (d.file, d.next, d.failed) = (None, None, Some(e.to_string()));
                    }
                    Err(_) => {}
                }
                changed.notify_all();
                let _ = (&*rings).write_all(&1u64.to_ne_bytes());
            }
        });
        Ok(Self { shared, bell })
    }

    fn due(&self) -> std::sync::MutexGuard<'_, Due> {
        self.shared.0.lock().expect("no thread panics with it")
    }
}

impl Drop for Syncer {
    fn drop(&mut self) {
        self.due().over = true;
        self.shared.1.notify_all();
    }
}

/// A file, and how much of it is the log. Behind that may be a part of what the disk did not take as a whole.
struct Part {
    file: Arc<File>,
    size: u64,
}

pub struct Journal {
    path: PathBuf,
    /// None if what is there cannot be gone on with. Then all of it has to be written anew.
    file: Option<Part>,
    /// The file that is about to take the place of this one. Until it has, both are written.
    also: Option<Part>,
    rewrite: Option<Rewrite>,
    syncer: Option<Syncer>,
    /// The other machine that has the log as well, if there is one.
    pub mirror: Option<Mirror>,
    /// Bytes written since the gate started, over all files, and how many of them the file has.
    written: u64,
    stored: u64,
    /// How many of them the log says are on the disk.
    marked: u64,
    /// What it does not have yet, unless all of it is written anew.
    rest: Vec<u8>,
    stuck: Option<Stuck>,
    /// The size right after the file was last rewritten.
    clean: u64,
}

/// Why the log cannot be written, and when that is tried again.
struct Stuck {
    why: String,
    again: Instant,
}

/// How long to wait before that.
const AGAIN: Duration = Duration::from_millis(100);

/// A shorter log that is being written while the gate goes on.
struct Rewrite {
    child: Fork,
    /// The log so far, to be read, and the new one.
    old: File,
    new: File,
}

/// Takes entries one at a time, so that a long log needs no second place in the memory.
pub type Sink<'a> = &'a mut dyn FnMut(Entry) -> Result<()>;

impl Journal {
    /// Starts a new log in place of whatever was there.
    pub fn create(path: &Path, sync: bool, entries: impl FnOnce(Sink) -> Result<()>) -> Result<Self> {
        let mut new = Self {
            path: path.into(),
            file: None,
            also: None,
            rewrite: None,
            syncer: sync.then(Syncer::start).transpose()?,
            mirror: None,
            written: 0,
            stored: 0,
            marked: 0,
            rest: Vec::new(),
            stuck: None,
            clean: 0,
        };
        new.rewrite(entries);
        Ok(new)
    }

    /// A complete file under the log's name, or the one from before.
    pub fn fresh(path: &Path, entries: impl FnOnce(Sink) -> Result<()>) -> Result<(Arc<File>, u64)> {
        let file = another(path)?;
        let size = write_all(&file, entries)?;
        file.sync_data()?;
        take_place(path)?;
        Ok((Arc::new(file), size))
    }

    /// Writes down what happened. If the disk does not take it, this keeps it, and the gate must not do anything about it
    /// before it is written: see [`Self::stuck`].
    pub fn write(&mut self, entries: &[Entry]) {
        let mut b = Vec::new();
        if let Some(synced) = self.syncer.as_ref().map(|s| s.due().synced).filter(|at| *at > self.marked) {
            self.marked = synced;
            b = frames(&[Entry::OnDisk { behind: self.written - synced }]);
        }
        b.extend(frames(entries));
        self.written += b.len() as u64;
        if self.file.is_some() {
            self.rest.extend(b);
        }
        if self.stuck.is_none() {
            self.go_on();
        }
    }

    /// Writes what the file does not have yet. An entry of which the disk took only the first part is written over from
    /// where it begins. Until then it is the last one, and whoever reads the log leaves it out.
    fn go_on(&mut self) {
        if self.also.is_some() && self.syncer.as_ref().is_none_or(|s| s.due().next.is_none()) {
            self.file = self.also.take();
        }
        if self.rest.is_empty() {
            return;
        }
        for part in self.file.iter().chain(&self.also) {
            if let Err(e) = part.file.write_all_at(&self.rest, part.size) {
                return self.be_stuck(&e.to_string(), AGAIN);
            }
        }
        let long = self.rest.len() as u64;
        self.file.iter_mut().chain(&mut self.also).for_each(|part| part.size += long);
        self.stored += long;
        self.stuck = None;
        if let Some(s) = &self.syncer {
            s.due().written = self.stored;
            s.shared.1.notify_all();
        }
        if let Some(m) = &mut self.mirror {
            m.write(&self.rest);
        }
        self.rest.clear();
    }

    fn be_stuck(&mut self, why: &str, again: Duration) {
        // A new log that is half done may be what takes the room.
        if self.rewrite.take().is_some() {
            let _ = std::fs::remove_file(self.path.with_extension("new"));
        }
        if self.stuck.is_none() {
            eprintln!("twincut-gate: the log cannot be written: {why}");
        }
        self.stuck = Some(Stuck { why: why.into(), again: Instant::now() + again });
    }

    /// Nobody knows any more what of the log is on the disk. Those who wrote it have to say it all once more.
    fn lose_file(&mut self, why: &str) {
        (self.file, self.also) = (None, None);
        self.rest.clear();
        self.be_stuck(why, AGAIN);
    }

    /// Why the log cannot be written, if it cannot. Nothing that follows from it may be done then.
    pub fn stuck(&self) -> Option<&str> {
        self.stuck.as_ref().map(|s| s.why.as_str())
    }

    /// Tries again, if it is time to. `entries` is all that the log has to say, if it takes a new one.
    pub fn try_again(&mut self, entries: impl FnOnce(Sink) -> Result<()>) {
        match &self.stuck {
            Some(s) if s.again > Instant::now() => {}
            Some(_) if self.file.is_none() => self.rewrite(entries),
            _ => self.go_on(),
        }
    }

    /// Rings when more has reached the disk.
    pub fn bell(&self) -> Option<RawFd> {
        self.syncer.as_ref().map(|s| s.bell.as_raw_fd())
    }

    /// What has to be on the disk and at the mirror before anything that follows from the log may leave. Nothing, if it
    /// is there.
    pub fn wait_for(&self) -> Option<u64> {
        let waits = self.syncer.as_ref().is_some_and(|s| s.due().synced < self.written) || self.at_mirror() < self.written;
        waits.then_some(self.written)
    }

    /// How much is on the disk and at the mirror, after a bell rang.
    pub fn on_disk(&mut self) -> u64 {
        let Some(s) = &self.syncer else { return self.at_mirror() };
        let _ = (&*s.bell).read(&mut [0; 8]);
        let (synced, failed) = {
            let mut due = s.due();
            (due.synced, due.failed.take())
        };
        if let Some(why) = failed {
            self.lose_file(&why);
        }
        synced.min(self.at_mirror())
    }

    pub fn at_mirror(&self) -> u64 {
        self.mirror.as_ref().map_or(self.stored, |m| m.safe().max(0) as u64)
    }

    pub fn written(&self) -> u64 {
        self.written
    }

    /// The file that is the log, or is about to be.
    fn newest(&self) -> Option<&Part> {
        self.also.as_ref().or(self.file.as_ref())
    }

    /// Lets the mirror say what it has, and sends it the whole log if it was away.
    pub fn tend_mirror(&mut self) {
        let Some(mut m) = self.mirror.take() else { return };
        m.turn(self.stored as i64);
        if let Some(part) = self.newest()
            && m.is_lost()
        {
            m.send(&part.file, part.size, self.stored as i64);
        }
        self.mirror = Some(m);
    }

    /// Waits for the disk.
    pub fn settle(&mut self) {
        if self.stuck.is_some() || self.syncer.as_ref().is_none_or(|s| s.due().synced == self.written) {
            return;
        }
        let done = self.also.iter().chain(&self.file).try_for_each(|part| part.file.sync_data());
        // The kernel says it once, and may have said it to the other thread.
        let heard = self.syncer.as_ref().and_then(|s| s.due().failed.take());
        if let Some(why) = done.err().map(|e| e.to_string()).or(heard) {
            self.lose_file(&why);
        }
    }

    /// Whether most of the file is about bytes that no point needs any more.
    pub fn is_stale(&self, held: u64) -> bool {
        self.newest().is_some_and(|part| part.size > (held + self.clean.min(held)) * 2 + (16 << 20))
    }

    /// Begins to write a log that holds only what is still needed. A copy of this process does that, with the
    /// memory as it is now, since it may take the disk seconds and all clients would wait. What comes in
    /// meanwhile goes to the old log, and from there to the new one. Says what rings when it is done.
    pub fn begin_rewrite(&mut self, entries: impl FnOnce(Sink) -> Result<()>) -> Result<Option<RawFd>> {
        let Some(now) = self.file.as_ref().filter(|_| self.stuck.is_none() && self.rewrite.is_none() && self.also.is_none()) else {
            return Ok(None);
        };
        let new = another(&self.path)?;
        let mut old = File::open(&self.path)?;
        old.seek(SeekFrom::Start(now.size))?;
        let child = Fork::start(&[new.as_raw_fd(), old.as_raw_fd()], || {
            let clean = write_all(&new, entries)?;
            new.sync_data()?;
            // Most of what came in since, so that little is left for the gate to do.
            std::io::copy(&mut &old, &mut &new)?;
            new.sync_data()?;
            Ok(clean)
        })?;
        let bell = child.bell();
        self.rewrite = Some(Rewrite { child, old, new });
        Ok(Some(bell))
    }

    /// The new log is there, but for what came in last. If it is not, the old one goes on.
    pub fn end_rewrite(&mut self) {
        let Some(Rewrite { child, old, new }) = self.rewrite.take() else { return };
        let done = child.end().and_then(|clean| {
            // Both stand where the copy of this process left them.
            std::io::copy(&mut &old, &mut &new).ok()?;
            Some((clean, new.metadata().ok()?.len()))
        });
        let Some((clean, size)) = done else {
            let _ = std::fs::remove_file(self.path.with_extension("new"));
            return;
        };
        let new = Arc::new(new);
        self.clean = clean;
        if let Some(m) = &mut self.mirror {
            m.send_beside(&new, size, self.stored as i64);
        }
        self.also = Some(Part { file: new.clone(), size });
        match &self.syncer {
            Some(s) => {
                s.due().next = Some((new, self.path.clone()));
                s.shared.1.notify_all();
            }
            None => match take_place(&self.path) {
                Ok(()) => self.file = self.also.take(),
                Err(e) => self.lose_file(&e.to_string()),
            },
        }
    }

    /// Puts another log in the place of this one at once. If that cannot be written, neither is good from here on, for the
    /// old one says something else.
    pub fn rewrite(&mut self, entries: impl FnOnce(Sink) -> Result<()>) {
        (self.rewrite, self.also, self.file) = (None, None, None);
        self.rest.clear();
        if let Some(s) = &self.syncer {
            // It does nothing any more once the disk did not take the last one.
            s.shared.1.wait_while(s.due(), |d| d.file.is_some() && d.next.is_some()).expect("no thread panics with it").next = None;
        }
        let began = Instant::now();
        let (file, size) = match Self::fresh(&self.path, entries) {
            Ok(new) => new,
            Err(e) => {
                let _ = std::fs::remove_file(self.path.with_extension("new"));
                // It may have been a lot that was written in vain.
                return self.be_stuck(&e.to_string(), AGAIN.max(began.elapsed() * 10));
            }
        };
        self.clean = size;
        // It says something else than the one before, so nothing that follows from it may leave before it is there.
        self.written += size;
        (self.stored, self.marked, self.stuck) = (self.written, self.written, None);
        if let Some(s) = &self.syncer {
            let mut due = s.due();
            (due.file, due.failed, due.written, due.synced) = (Some(file.clone()), None, self.written, self.written);
        }
        if let Some(m) = &mut self.mirror {
            m.send(&file, size, self.written as i64);
        }
        self.file = Some(Part { file, size });
    }
}

pub fn write_all(file: &File, entries: impl FnOnce(Sink) -> Result<()>) -> Result<u64> {
    let (mut size, mut out) = (0, BufWriter::with_capacity(1 << 20, file));
    entries(&mut |e| {
        let b = frames(&[e]);
        size += b.len() as u64;
        out.write_all(&b)
    })?;
    out.flush()?;
    Ok(size)
}

/// The file that will take the log's name. One that a gate before this left half done may still be written to, by
/// the copy of that gate that began it.
fn another(path: &Path) -> Result<File> {
    let new = path.with_extension("new");
    match std::fs::remove_file(&new) {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(e),
        _ => OpenOptions::new().create_new(true).read(true).write(true).open(&new),
    }
}

/// Gives the new file the log's name. One of the two always has it.
fn take_place(path: &Path) -> Result<()> {
    std::fs::rename(path.with_extension("new"), path)?;
    crate::sys::sync_dir(path)
}

fn frames(entries: &[Entry]) -> Vec<u8> {
    let mut b = Vec::new();
    for e in entries {
        let body = e.encode();
        b.extend((body.len() as u32).to_le_bytes());
        b.extend((!(body.len() as u32)).to_le_bytes());
        b.extend(crc(&body).to_le_bytes());
        b.extend(body);
    }
    b
}

/// Writes one more entry to a log that no gate has yet, after the last one that is whole.
pub fn append(path: &Path, entry: Entry) -> Result<()> {
    let end = load(path, |_| ())?;
    let file = OpenOptions::new().append(true).open(path)?;
    file.set_len(end)?;
    (&file).write_all(&frames(&[entry]))
}

/// Reads the log one entry at a time. Says where the last one that is whole ends.
pub fn load(path: &Path, each: impl FnMut(Entry)) -> Result<u64> {
    let file = BufReader::with_capacity(1 << 20, File::open(path)?);
    let (end, damaged) = parse(file, each)?;
    if damaged { Err(Error::other(format!("{} is damaged at byte {end}", path.display()))) } else { Ok(end) }
}

/// Reads what a power cut left of the log. Blocks reach the disk in any order, so of what it did not have yet any part may
/// be missing. Nothing followed from that, and it is cut off. Says whether all is there that the disk had for certain.
pub fn salvage(path: &Path, each: impl FnMut(Entry)) -> Result<bool> {
    let (end, damaged) = parse(BufReader::with_capacity(1 << 20, File::open(path)?), each)?;
    if !damaged {
        return Ok(true);
    }
    let file = OpenOptions::new().read(true).write(true).open(path)?;
    let mut rest = Vec::new();
    (&file).seek(SeekFrom::Start(end))?;
    (&file).read_to_end(&mut rest)?;
    if on_disk(&rest) > 0 {
        return Ok(false);
    }
    file.set_len(end)?;
    file.sync_data()?;
    Ok(true)
}

/// How much of this was on the disk, as what came later says. What is whole in there begins anywhere.
fn on_disk(rest: &[u8]) -> u64 {
    let (mut at, mut most) = (0, 0);
    while at + 12 <= rest.len() {
        let word = |i: usize| u32::from_le_bytes(rest[at + i..at + i + 4].try_into().expect("four bytes"));
        let body = (word(4) == !word(0)).then(|| rest.get(at + 12..)?.get(..word(0) as usize)).flatten();
        match body.filter(|b| crc(b) == word(8)).and_then(|b| Some((b.len(), Entry::decode(b)?))) {
            Some((long, e)) => {
                if let Entry::OnDisk { behind } = e {
                    most = most.max((at as u64).saturating_sub(behind));
                }
                at += 12 + long;
            }
            None => at += 1,
        }
    }
    most
}

/// Says where the last whole entry ends, and whether what follows is damage.
fn parse(mut from: impl Read, mut each: impl FnMut(Entry)) -> Result<(u64, bool)> {
    let (mut at, mut body) = (0, Vec::new());
    loop {
        let mut head = [0; 12];
        if !fill(&mut from, &mut head)? {
            return Ok((at, false));
        }
        let word = |at: usize| u32::from_le_bytes(head[at..at + 4].try_into().expect("four bytes"));
        let (len, sum) = (word(0), word(8));
        body.clear();
        let sane = word(4) == !len;
        if sane {
            from.by_ref().take(u64::from(len)).read_to_end(&mut body)?;
            if body.len() < len as usize {
                return Ok((at, false));
            }
        }
        match (sane && crc(&body) == sum).then(|| Entry::decode(&body)).flatten() {
            Some(e) => each(e),
            None => return Ok((at, !(is_torn(at, &[&head[..], &body].concat()) && is_empty(&mut from)?))),
        }
        at += 12 + u64::from(len);
    }
}

/// After a power cut the end of a file may be there without its bytes. It then reads as zeros, from where
/// the file ended before or from the start of a block. Damage of any other kind does not look like that.
fn is_torn(at: u64, frame: &[u8]) -> bool {
    let written = frame.iter().rposition(|b| *b != 0).map_or(0, |last| last as u64 + 1);
    written == 0 || (at + written).next_multiple_of(BLOCK) < at + frame.len() as u64
}

/// Whether only zeros are left.
fn is_empty(from: &mut impl Read) -> Result<bool> {
    let mut rest = [0; 4096];
    loop {
        match from.read(&mut rest)? {
            0 => return Ok(true),
            n if rest[..n].iter().any(|b| *b != 0) => return Ok(false),
            _ => {}
        }
    }
}

/// Whether there was enough to fill it.
fn fill(from: &mut impl Read, buffer: &mut [u8]) -> Result<bool> {
    let mut got = 0;
    while got < buffer.len() {
        match from.read(&mut buffer[got..])? {
            0 => return Ok(false),
            n => got += n,
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn some() -> Vec<Entry> {
        let a = |port| Addr { ip: [10, 64, 0, 2].into(), port };
        let ends = Ends { us: a(4000), them: a(6379), first_out: u32::MAX, first_in: 7, mss: 1410, scale_out: 7, scale_in: 9, options: 6 };
        vec![
            Entry::First { lsn: 5, next_id: 3 },
            Entry::Conn {
                id: 1,
                side: Side::Service,
                port: 9001,
                opened: 0,
                cover: 0,
                bases: (4, 9),
                ends: [Some(0), None, None, Some(8)],
            },
            Entry::Open { id: 2, side: Side::Client, port: 6379, cover: u32::MAX, at: 12 },
            Entry::Ends { id: 2, ends },
            Entry::In { id: 2, at: 13, bytes: b"PING\r\n".to_vec() },
            Entry::Out { id: 2, at: 14, bytes: b"+PONG\r\n".to_vec() },
            Entry::Point(Point { name: "p".into(), low: 5, begin: 6, end: None, outside: vec![2, 9], said: [(2, 7)].into(), ended: 3 }),
            Entry::Forget { name: "p".into(), first: 5 },
            Entry::Gap { at: 14 },
            Entry::Cut { id: 2, lsn: 13 },
            Entry::Kernel([7, u32::MAX]),
            Entry::Far { id: 2, cookie: 77, ends },
            Entry::Got { id: 2, to: 3 },
            Entry::Rest { id: 2, bytes: b"+PO".to_vec() },
            Entry::FarOver { id: 2 },
            Entry::Turn { id: 2 },
            Entry::Count { id: 2, answers: 3, heard: true },
            Entry::Mirror { at: None },
            Entry::Mirror { at: Some((Addr { ip: [10, 0, 0, 9].into(), port: 7000 }, u64::MAX, true)) },
            Entry::Acked { id: 2, to: 9 },
            Entry::Call { ends },
            Entry::Unread { id: 2, at: 3, bytes: b"NG".to_vec() },
            Entry::OnDisk { behind: 7 },
        ]
    }

    #[test]
    fn a_cut_file_keeps_what_came_before_and_a_changed_one_is_refused() {
        let dir = std::env::temp_dir().join(format!("gate-journal-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Journal::create(&dir.join("log"), false, |put| some().into_iter().try_for_each(put)).unwrap();
        let b = std::fs::read(dir.join("log")).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        let parse = |b: &[u8]| {
            let mut entries = Vec::new();
            let (at, damaged) = super::parse(b, |e| entries.push(e)).unwrap();
            if damaged { Err(at) } else { Ok(entries) }
        };
        assert_eq!(parse(&b), Ok(some()));
        assert_eq!(parse(&[&b[..], &[0; 40]].concat()), Ok(some()));
        for i in 0..b.len() {
            let cut = parse(&b[..i]).unwrap();
            assert!(cut.len() < some().len() && some().starts_with(&cut), "cut at {i}");
            let mut bad = b.clone();
            bad[i] ^= 0x10;
            assert!(parse(&bad).is_err(), "changed at {i}");
        }
    }

    #[test]
    fn a_power_cut_in_the_last_entry_loses_that_entry_and_not_the_log() {
        let mut entries = some();
        let before = frames(&entries).len();
        entries.push(Entry::Out { id: 2, at: 15, bytes: vec![b'x'; 3000] });
        let whole = frames(&entries);
        let read = |b: &[u8]| {
            let mut read = Vec::new();
            let (at, damaged) = super::parse(b, |e| read.push(e)).unwrap();
            if damaged { Err(at) } else { Ok(read) }
        };
        for lost_from in (before.next_multiple_of(BLOCK as usize)..whole.len()).step_by(BLOCK as usize) {
            let mut b = whole.clone();
            b[lost_from..].fill(0);
            assert_eq!(read(&b).as_ref(), Ok(&some()), "from {lost_from}");
            assert_eq!(read(&[&b[..], &[0; 5000]].concat()).as_ref(), Ok(&some()), "from {lost_from}, and more was to come");
            // With another entry behind it, that was no power cut.
            assert_eq!(read(&[&b[..], &whole].concat()), Err(before as u64), "in the middle, from {lost_from}");
        }
    }

    #[test]
    fn a_power_cut_may_take_any_part_of_what_the_disk_did_not_have_yet() {
        let path = std::env::temp_dir().join(format!("gate-hole-{}", std::process::id()));
        let on_disk = frames(&[out(1, 2000), out(2, 2000)]);
        let waits = frames(&[out(3, 2000), out(4, 2000)]);
        // It says so once the disk has the first two, and two more came in meanwhile.
        let after = frames(&[Entry::OnDisk { behind: waits.len() as u64 }, out(5, 2000)]);
        let whole = [&on_disk[..], &waits, &after].concat();
        let mut left = Vec::new();
        for at in (0..whole.len()).step_by(BLOCK as usize) {
            let mut b = whole.clone();
            b[at..(at + BLOCK as usize).min(whole.len())].fill(0);
            std::fs::write(&path, &b).unwrap();
            let good = salvage(&path, |_| ()).unwrap();
            assert_eq!(good, at >= on_disk.len(), "a hole at {at}");
            if good {
                left.push(read(&path).len());
                append(&path, out(9, 9)).unwrap();
                assert_eq!(read(&path).last(), Some(&out(9, 9)));
            }
        }
        assert_eq!((left.first(), left.last()), (Some(&2), Some(&4)), "{left:?}");
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn a_log_says_how_much_of_it_is_on_the_disk() {
        let path = std::env::temp_dir().join(format!("gate-marks-{}", std::process::id()));
        for sync in [false, true] {
            let mut j = Journal::create(&path, sync, |put| put(out(1, 10))).unwrap();
            let end = Instant::now() + Duration::from_secs(10);
            for at in 2..5 {
                j.write(&[out(at, 10)]);
                while j.wait_for().is_some() && Instant::now() < end {
                    std::thread::yield_now();
                }
            }
            drop(j);
            let mut entries = Vec::new();
            load(&path, |e| entries.push(e)).unwrap();
            let marks: Vec<_> = entries.iter().filter(|e| matches!(e, Entry::OnDisk { .. })).collect();
            // The first is there from the start, and nobody says so of the last.
            assert_eq!(marks, if sync { vec![&Entry::OnDisk { behind: 0 }; 2] } else { vec![] });
        }
        std::fs::remove_file(&path).unwrap();
    }

    fn read(path: &Path) -> Vec<Entry> {
        let mut entries = Vec::new();
        load(path, |e| entries.push(e)).unwrap();
        entries.retain(|e| !matches!(e, Entry::OnDisk { .. }));
        entries
    }

    fn out(at: u64, long: usize) -> Entry {
        Entry::Out { id: 2, at, bytes: vec![at as u8; long] }
    }

    #[test]
    fn whatever_is_added_to_a_log_that_was_cut_off_is_read_as_well() {
        let path = std::env::temp_dir().join(format!("gate-cut-off-{}", std::process::id()));
        let whole = frames(&[out(1, 10), out(2, 100)]);
        for left in frames(&[out(1, 10)]).len()..whole.len() {
            std::fs::write(&path, &whole[..left]).unwrap();
            append(&path, out(3, 30)).unwrap();
            assert_eq!(read(&path), [out(1, 10), out(3, 30)], "{left} bytes were left");
        }
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn a_log_is_made_shorter_while_it_is_written() {
        for sync in [false, true] {
            let dir = std::env::temp_dir().join(format!("gate-rewrite-{sync}-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join("log");
            let mut j = Journal::create(&path, sync, |put| (0..64).try_for_each(|at| put(out(at, 1 << 20)))).unwrap();
            let needed: Vec<Entry> = (40..64).map(|at| out(at, 1 << 20)).collect();
            let bell = j.begin_rewrite(|put| needed.iter().cloned().try_for_each(put)).unwrap().unwrap();
            assert_eq!(j.begin_rewrite(|_| panic!("one is on its way")).unwrap(), None);
            let mut all = needed.clone();
            let mut at = 64;
            let mut say = |j: &mut Journal, all: &mut Vec<Entry>| {
                j.write(&[out(at, 100)]);
                all.push(out(at, 100));
                at += 1;
            };
            let mut ready = libc::pollfd { fd: bell, events: libc::POLLIN, revents: 0 };
            // SAFETY: one live descriptor.
            while unsafe { libc::poll(&mut ready, 1, 0) } == 0 {
                say(&mut j, &mut all);
            }
            say(&mut j, &mut all);
            j.end_rewrite();
            say(&mut j, &mut all);
            j.settle();
            // Whichever of the two has the name now, nothing that was said is missing.
            assert!(read(&path).ends_with(&all), "sync {sync}");
            let end = Instant::now() + Duration::from_secs(10);
            while path.with_extension("new").exists() && Instant::now() < end {
                std::thread::yield_now();
            }
            say(&mut j, &mut all);
            j.settle();
            assert_eq!(read(&path), all, "sync {sync}");
            assert_eq!(j.newest().unwrap().size, std::fs::metadata(&path).unwrap().len());
            // Another log may take its place at any moment.
            j.begin_rewrite(|put| put(out(1, 1))).unwrap().unwrap();
            j.rewrite(|put| put(out(2, 2)));
            j.write(&[out(3, 3)]);
            j.end_rewrite();
            j.settle();
            assert_eq!(read(&path), [out(2, 2), out(3, 3)]);
            // A copy that fails leaves the old one as it is.
            j.begin_rewrite(|_| Err(Error::other("no"))).unwrap().unwrap();
            j.end_rewrite();
            j.write(&[out(4, 4)]);
            j.settle();
            assert_eq!(read(&path), [out(2, 2), out(3, 3), out(4, 4)]);
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    /// Tries until the disk takes it.
    fn again(j: &mut Journal, entries: &[Entry]) {
        let end = Instant::now() + Duration::from_secs(5);
        while j.stuck().is_some() {
            assert!(Instant::now() < end, "{:?}", j.stuck());
            j.try_again(|put| entries.iter().cloned().try_for_each(put));
        }
    }

    #[test]
    fn what_the_disk_did_not_take_is_in_the_log_once_it_does() {
        let path = std::env::temp_dir().join(format!("gate-full-{}", std::process::id()));
        for had in [0, 5, 50, 60, 130] {
            let mut j = Journal::create(&path, false, |put| put(out(1, 10))).unwrap();
            // This one cannot be written to, and the one that could has the first part of what is said next.
            let part = j.file.as_mut().unwrap();
            let good = std::mem::replace(&mut part.file, Arc::new(File::open(&path).unwrap()));
            let next = [out(2, 30), out(3, 60)];
            good.write_all_at(&frames(&next)[..had], part.size).unwrap();
            let before = j.written();
            next.iter().for_each(|e| j.write(std::slice::from_ref(e)));
            assert!(j.stuck().is_some() && j.at_mirror() == before && j.wait_for() == Some(j.written()), "{had}");
            assert!(next.starts_with(&read(&path)[1..]), "whoever reads it meanwhile finds no part of an entry");
            j.try_again(|_| panic!("the file is as good as before"));
            assert!(j.stuck().is_some());
            j.file.as_mut().unwrap().file = good;
            again(&mut j, &[]);
            assert_eq!((j.at_mirror(), j.wait_for()), (j.written(), None));
            j.write(&[out(4, 7)]);
            assert_eq!(read(&path), [out(1, 10), out(2, 30), out(3, 60), out(4, 7)], "{had}");
        }
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn a_log_that_the_disk_has_lost_is_written_anew() {
        let dir = std::env::temp_dir().join(format!("gate-lost-{}", std::process::id()));
        let path = dir.join("log");
        let mut j = Journal::create(&path, true, |_| panic!("there is no such place")).unwrap();
        j.write(&[out(1, 1)]);
        assert!(j.stuck().is_some() && j.on_disk() < j.written());
        std::fs::create_dir_all(&dir).unwrap();
        again(&mut j, &[out(1, 1), out(2, 2)]);
        assert_eq!((j.wait_for(), read(&path)), (None, vec![out(1, 1), out(2, 2)]));
        // No disk is behind a device that takes everything. So the thread that waits for the disk hears an error.
        j.syncer.as_ref().unwrap().due().file = Some(Arc::new(File::options().write(true).open("/dev/null").unwrap()));
        j.write(&[out(3, 3)]);
        let until = j.written();
        while j.stuck().is_none() {
            assert!(j.on_disk() < until, "nobody knows whether it is there");
        }
        j.write(&[out(4, 4)]);
        let all: Vec<Entry> = (1..5).map(|at| out(at, at as usize)).collect();
        again(&mut j, &all);
        assert_eq!((j.on_disk(), read(&path)), (j.written(), all));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn crc_is_the_usual_one() {
        assert_eq!(crc(b"123456789"), 0xcbf4_3926);
    }
}
