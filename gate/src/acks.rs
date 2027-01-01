//! What the gate's kernel may say to clients and services when there is a mirror.
//!
//! A kernel tells the other side how much has arrived, and the other side then forgets it. If the gate's machine is
//! lost before the mirror has that, nobody has it any more. So everything that the kernel says to clients and
//! services comes by here first. It goes on its way with a smaller number, and once the mirror has the rest, the
//! other side is told so. To the other side this looks like a slower network.
//!
//! The same holds for a connection as a whole: a client is told that it is connected once the mirror knows of it.

use crate::sys::{self, Addr, Ends, MARK};
use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::{Read, Result};
use std::net::Ipv4Addr;
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::time::{Duration, Instant};

/// Our end of a connection and the other one.
pub type Pair = (Addr, Addr);

/// How long someone who called may take to answer. After that the kernel has given them up as well.
const CALL: Duration = Duration::from_secs(120);

/// So many may have called in so long and not be let in yet, and so many of them from one address. Each call is in the
/// log, at the mirror and in memory, so whoever only calls could fill all three. Who means it answers at once, and is
/// not counted any more.
pub const CALLS: usize = 4096;
const FROM_ONE: usize = 1024;
const ANSWER: Duration = Duration::from_secs(10);

/// How many packets are looked at before others have their turn.
const TURN: usize = 256;

const FIN: u8 = 1;
const SYN: u8 = 2;
const RST: u8 = 4;
const ACK: u8 = 16;

fn after(a: u32, b: u32) -> bool {
    (a.wrapping_sub(b) as i32) > 0
}

fn later(a: u32, b: u32) -> u32 {
    if after(a, b) { a } else { b }
}

/// A TCP packet as the kernel sends it.
struct Packet<'a> {
    bytes: &'a mut [u8],
    /// Where TCP begins, and where the data does.
    tcp: usize,
    data: usize,
}

impl<'a> Packet<'a> {
    fn new(bytes: &'a mut [u8]) -> Option<Self> {
        let tcp = usize::from(bytes.first()? & 15) * 4;
        let sane = bytes[0] >> 4 == 4 && bytes.len() >= tcp + 20 && bytes[9] == libc::IPPROTO_TCP as u8;
        let data = sane.then(|| tcp + usize::from(bytes[tcp + 12] >> 4) * 4)?;
        (data >= tcp + 20 && data <= bytes.len()).then_some(Self { bytes, tcp, data })
    }

    fn half(&self, at: usize) -> u16 {
        u16::from_be_bytes([self.bytes[at], self.bytes[at + 1]])
    }

    fn word(&self, at: usize) -> u32 {
        u32::from_be_bytes(self.bytes[at..at + 4].try_into().expect("four bytes"))
    }

    fn pair(&self) -> Pair {
        let ip = |at: usize| Ipv4Addr::from(self.word(at));
        (Addr { ip: ip(12), port: self.half(self.tcp) }, Addr { ip: ip(16), port: self.half(self.tcp + 2) })
    }

    fn flags(&self) -> u8 {
        self.bytes[self.tcp + 13]
    }

    fn has(&self, flag: u8) -> bool {
        self.flags() & flag != 0
    }

    fn ack(&self) -> u32 {
        self.word(self.tcp + 8)
    }

    fn window(&self) -> u32 {
        self.half(self.tcp + 14).into()
    }

    /// The number of what comes after this.
    fn next(&self) -> u32 {
        let counts = u32::from(self.has(SYN)) + u32::from(self.has(FIN));
        self.word(self.tcp + 4).wrapping_add((self.bytes.len() - self.data) as u32 + counts)
    }

    /// Whether it does nothing but tell what has arrived.
    fn is_ack(&self) -> bool {
        self.bytes.len() == self.data && self.flags() & (SYN | FIN | RST) == 0
    }

    /// Where each option begins, and its kind.
    fn options(&self) -> Vec<(usize, u8)> {
        let (mut all, mut at) = (Vec::new(), self.tcp + 20);
        while at < self.data {
            let kind = self.bytes[at];
            let long = if kind == 1 { 1 } else { usize::from(self.bytes.get(at + 1).copied().unwrap_or(0)) };
            if kind == 0 || long == 0 || at + long > self.data {
                break;
            }
            all.push((at, kind));
            at += long;
        }
        all
    }

    /// Says less than the kernel did. What came in out of order is not said either: that would look like a loss.
    fn say(&mut self, ack: u32, window: u16) {
        const APART: u8 = 5;
        for (at, _) in self.options().into_iter().filter(|(_, kind)| *kind == APART) {
            let long = usize::from(self.bytes[at + 1]);
            self.bytes[at..at + long].fill(1);
        }
        self.bytes[self.tcp + 8..self.tcp + 12].copy_from_slice(&ack.to_be_bytes());
        self.bytes[self.tcp + 14..self.tcp + 16].copy_from_slice(&window.to_be_bytes());
        let (us, them) = self.pair();
        sys::sum_up(us.ip, them.ip, &mut self.bytes[self.tcp..]);
    }

    /// How a connection begins whose client is let in with this packet. What the client itself can take is not in it, so
    /// that is the least that every client can.
    fn ends(&self) -> Ends {
        const LONGEST: u8 = 2;
        const SCALE: u8 = 3;
        const MAY_BE_APART: u8 = 4;
        let (us, them) = self.pair();
        let mut e = Ends { us, them, first_out: self.next(), first_in: self.ack(), mss: 536, scale_out: 0, scale_in: 0, options: 0 };
        for (at, kind) in self.options() {
            match kind {
                LONGEST => e.mss = e.mss.min(self.half(at + 2).into()),
                SCALE => (e.scale_in, e.options) = (self.bytes[at + 2], e.options | 4),
                MAY_BE_APART => e.options |= 2,
                _ => {}
            }
        }
        e
    }
}

/// What the other side of a connection may be told, and was.
#[derive(Default)]
struct Line {
    /// Up to here the mirror has it all. Not known while a service has not answered our call.
    safe: Option<u32>,
    /// The most that the other side was told has arrived, and up to where it may send.
    said: u32,
    edge: u32,
    /// The last that the kernel said: what it will send next, what has arrived, and the window.
    kernel: Option<(u32, u32, u32)>,
    /// How much a window counts.
    scale: u8,
    /// Nobody here knows how far the other side is, so nothing that the kernel says can be right.
    sought: bool,
    /// Since when, if the gate does not know this one yet. And how it begins, if they called.
    new: Option<Instant>,
    caller: Option<Ends>,
}

impl Line {
    /// Everything before this number is at the mirror, and nothing after it.
    fn from(number: u32, scale: u8) -> Self {
        Self { safe: Some(number), said: number, edge: number, scale, ..Self::default() }
    }

    fn is_over(&self) -> bool {
        self.new.is_some_and(|since| since.elapsed() > CALL)
    }

    /// What to say in place of `ack`, and how large the window is from there.
    fn instead(&self, ack: u32, window: u32) -> (u32, u16) {
        let may = self.safe.map_or(ack, |safe| later(safe, self.said));
        if !after(ack, may) {
            return (ack, window as u16);
        }
        (may, (window + (ack.wrapping_sub(may) >> self.scale)).min(0xffff) as u16)
    }

    /// Remembers what the kernel says. When it is the first time, nothing can have arrived before.
    fn note(&mut self, p: &Packet) {
        let (ack, window) = (p.ack(), p.window());
        if self.kernel.is_none() && self.safe.is_none() {
            (self.said, self.edge) = (ack, ack);
        }
        let next = self.kernel.map_or(p.next(), |(next, ..)| later(p.next(), next));
        self.kernel = Some((next, ack, window));
        self.safe.get_or_insert(ack);
    }

    fn told(&mut self, ack: u32, window: u16) {
        let edge = ack.wrapping_add(u32::from(window) << self.scale);
        (self.said, self.edge) = (later(ack, self.said), later(edge, self.edge));
    }

    /// Makes the packet say what it may. Says whether it is still worth sending.
    fn pass(&mut self, p: &mut Packet) -> bool {
        if !p.has(ACK) {
            return true;
        }
        let (ack, window) = (p.ack(), p.window());
        self.note(p);
        let (may, wide) = self.instead(ack, window);
        if may != ack {
            // Said twice, it would look like a loss.
            if p.is_ack() && may == self.said && !after(may.wrapping_add(u32::from(wide) << self.scale), self.edge) {
                return false;
            }
            p.say(may, wide);
        }
        self.told(may, wide);
        true
    }

    /// The mirror has more. Says what the other side has to be told, if there is anything.
    fn reach(&mut self, to: u32) -> Option<(u32, u32, u16)> {
        self.safe = Some(self.safe.map_or(to, |safe| later(to, safe)));
        let (next, ack, window) = self.kernel.filter(|(_, ack, _)| after(*ack, self.said))?;
        let before = self.said;
        let (may, wide) = self.instead(ack, window);
        self.told(may, wide);
        after(may, before).then_some((next, may, wide))
    }
}

/// Makes room for a connection that the gate does not know yet. Some never come to anything.
fn add(lines: &mut HashMap<Pair, Line>, pair: Pair, line: Line) {
    if lines.len() == lines.capacity() {
        lines.retain(|_, l| !l.is_over());
    }
    lines.insert(pair, Line { new: Some(Instant::now()), ..line });
}

/// When each of those called who were not let in yet, and from where.
#[derive(Default)]
struct Calls(VecDeque<(Instant, Ipv4Addr)>);

impl Calls {
    /// Counts one more, if there may be one.
    fn count(&mut self, from: Ipv4Addr, now: Instant) -> bool {
        while self.0.pop_front_if(|(at, _)| now.duration_since(*at) > ANSWER).is_some() {}
        let may = self.0.len() < CALLS && self.0.iter().filter(|(_, ip)| *ip == from).count() < FROM_ONE;
        if may {
            self.0.push_back((now, from));
        }
        may
    }

    fn let_in(&mut self, from: Ipv4Addr) {
        if let Some(i) = self.0.iter().position(|(_, ip)| *ip == from) {
            self.0.remove(i);
        }
    }
}

/// Everything that the kernel says to clients and services.
pub struct Acks {
    tun: File,
    out: OwnedFd,
    lines: HashMap<Pair, Line>,
    /// There is no mirror to wait for.
    pub free: bool,
    /// What the mirror has once it has so much of the log.
    logged: VecDeque<(u64, Pair, u32)>,
    /// Those that are let in then.
    waiting: VecDeque<(u64, Vec<u8>)>,
    called: Calls,
    buffer: Vec<u8>,
}

impl Acks {
    pub fn new(tun: OwnedFd) -> Result<Self> {
        let out = sys::socket(libc::SOCK_RAW, libc::IPPROTO_RAW)?;
        sys::set(out.as_raw_fd(), libc::SOL_SOCKET, libc::SO_MARK, &MARK)?;
        sys::set(out.as_raw_fd(), libc::SOL_SOCKET, libc::SO_SNDBUF, &(4 << 20))?;
        Ok(Self {
            tun: tun.into(),
            out,
            lines: HashMap::new(),
            free: false,
            logged: VecDeque::new(),
            waiting: VecDeque::new(),
            called: Calls::default(),
            buffer: vec![0; 1 << 16],
        })
    }

    pub fn fd(&self) -> RawFd {
        self.tun.as_raw_fd()
    }

    /// Passes on what the kernel says. `log` writes down who called, and says how long the log is then.
    pub fn turn(&mut self, mut log: impl FnMut(Ends) -> u64) {
        for _ in 0..TURN {
            let Ok(n) = self.tun.read(&mut self.buffer) else { break };
            let Some(mut p) = Packet::new(&mut self.buffer[..n]) else { continue };
            let pair = p.pair();
            if !p.has(SYN) && self.lines.get(&pair).is_some_and(|l| l.sought || p.has(RST)) {
                // The gate forgets a connection before it breaks it. So this is about one that the kernel did not know when
                // it was asked, and that may be there by now.
                continue;
            }
            if p.has(SYN) && p.has(ACK) {
                let ends = p.ends();
                let known = self.lines.get(&pair).is_some_and(|l| l.caller == Some(ends));
                // One too many hears nothing, as if this was lost on its way, and calls again.
                if !known && (self.waiting.len() >= CALLS || !self.called.count(pair.1.ip, Instant::now())) {
                    continue;
                }
                if !known {
                    add(&mut self.lines, pair, Line { caller: Some(ends), ..Line::from(ends.first_in, ends.scale_in) });
                }
                if !known && !self.free {
                    self.waiting.push_back((log(ends), p.bytes.to_vec()));
                    continue;
                }
                // It is said again after a while. The first one may still wait.
                if self.waiting.iter().any(|(_, w)| w[12..24] == p.bytes[12..24]) {
                    continue;
                }
            } else if p.has(SYN) {
                add(&mut self.lines, pair, Line { scale: p.ends().scale_in, ..Line::default() });
            } else if self.free {
                if let Some(l) = self.lines.get_mut(&pair).filter(|_| p.has(ACK)) {
                    l.note(&p);
                    l.told(p.ack(), p.window() as u16);
                }
            } else if self.lines.get_mut(&pair).is_some_and(|l| !l.pass(&mut p)) {
                continue;
            }
            // If there is no room it is lost, as anywhere on the way.
            let _ = sys::send_whole(self.out.as_raw_fd(), pair.1.ip, p.bytes);
        }
    }

    /// The gate knows this connection, and its log has what the other side said up to `heard`. The mirror has that too.
    /// Says the same as [`Self::bind`] for one that was let in after there was a mirror, and called before.
    pub fn know(&mut self, e: &Ends, heard: u32) -> Option<u32> {
        let l = self.lines.entry((e.us, e.them)).or_insert_with(|| Line::from(heard, e.scale_in));
        if l.caller.is_some() {
            self.called.let_in(e.them.ip);
        }
        (l.scale, l.sought, l.new, l.caller) = (e.scale_in, false, None, None);
        (!self.free && after(l.said, heard)).then_some(l.said)
    }

    /// Whoever is at the other end may still count on this connection, but there is none here yet.
    pub fn seek(&mut self, e: &Ends) {
        self.lines.insert((e.us, e.them), Line { sought: true, ..Line::from(e.first_in, e.scale_in) });
    }

    /// Whether this one is still looked for, and did not call again meanwhile.
    pub fn seeks(&self, e: &Ends) -> bool {
        self.lines.get(&(e.us, e.them)).is_some_and(|l| l.sought)
    }

    /// The gate is done with this connection. A new one between the same two ends is not meant.
    pub fn forget(&mut self, e: &Ends) {
        if self.lines.get(&(e.us, e.them)).is_some_and(|l| l.new.is_none()) {
            self.lines.remove(&(e.us, e.them));
        }
    }

    /// The log has what this one said up to `heard`, and the mirror will have that once it has `until` of the log.
    pub fn log(&mut self, e: &Ends, heard: u32, until: u64) {
        if !self.free {
            self.logged.push_back((until, (e.us, e.them), heard));
        }
    }

    /// The mirror has this much of the log.
    pub fn reach(&mut self, on_mirror: u64) {
        while let Some((_, pair, to)) = self.logged.pop_front_if(|(until, ..)| *until <= on_mirror) {
            if let Some((next, ack, window)) = self.lines.get_mut(&pair).and_then(|l| l.reach(to)) {
                let _ = sys::send_whole(self.out.as_raw_fd(), pair.1.ip, &acknowledgement(pair, next, ack, window));
            }
        }
        while let Some((_, p)) = self.waiting.pop_front_if(|(until, _)| *until <= on_mirror) {
            let to = Ipv4Addr::new(p[16], p[17], p[18], p[19]);
            let _ = sys::send_whole(self.out.as_raw_fd(), to, &p);
        }
    }

    /// From here on there is a mirror again. The log has what this one said up to `heard`, and the kernel has it up to
    /// `arrived`. Says how far the kernel may have told it that everything arrived: what lies between is in the kernel only.
    pub fn bind(&mut self, e: &Ends, heard: u32, arrived: u32) -> Option<u32> {
        let l = self.lines.entry((e.us, e.them)).or_insert_with(|| Line::from(heard, e.scale_in));
        (l.safe, l.said) = (Some(heard), later(l.said, arrived));
        after(l.said, heard).then_some(l.said)
    }

    /// Those who called and were not let in yet. When there was no mirror, some may have been told that more than their
    /// call arrived. The next gate would not know that, so it must not know of them. The last one that called is the last
    /// one here.
    pub fn calls(&self) -> Vec<Ends> {
        let called = |l: &Line| l.caller.filter(|e| l.said == e.first_in && !l.is_over()).map(|e| (l.new, e));
        let mut all: Vec<_> = self.lines.values().filter_map(called).collect();
        all.sort_by_key(|(since, _)| *since);
        all.into_iter().map(|(_, e)| e).collect()
    }
}

/// Tells the other side what has arrived. The kernel fills in what is left out.
fn acknowledgement((us, them): Pair, next: u32, ack: u32, window: u16) -> [u8; 40] {
    let mut p = [0; 40];
    (p[0], p[6], p[8], p[9]) = (0x45, 0x40, 64, libc::IPPROTO_TCP as u8);
    p[12..16].copy_from_slice(&us.ip.octets());
    p[16..20].copy_from_slice(&them.ip.octets());
    p[20..22].copy_from_slice(&us.port.to_be_bytes());
    p[22..24].copy_from_slice(&them.port.to_be_bytes());
    p[24..28].copy_from_slice(&next.to_be_bytes());
    p[28..32].copy_from_slice(&ack.to_be_bytes());
    (p[32], p[33]) = (5 << 4, ACK);
    p[34..36].copy_from_slice(&window.to_be_bytes());
    sys::sum_up(us.ip, them.ip, &mut p[20..]);
    p
}

#[cfg(test)]
mod tests {
    use super::*;

    const US: Addr = Addr { ip: Ipv4Addr::new(10, 0, 0, 1), port: 6379 };
    const THEM: Addr = Addr { ip: Ipv4Addr::new(10, 0, 0, 2), port: 40_000 };

    /// What the kernel would send. The window counts 128 times.
    fn packet(flags: u8, next: u32, ack: u32, window: u16, options: &[u8], data: usize) -> Vec<u8> {
        let mut p = acknowledgement((US, THEM), next, ack, window).to_vec();
        p[33] = flags;
        p[32] = ((5 + options.len() / 4) as u8) << 4;
        p.extend(options);
        p.resize(p.len() + data, 7);
        sys::sum_up(US.ip, THEM.ip, &mut p[20..]);
        p
    }

    fn sum_is_right(p: &[u8]) -> bool {
        let mut again = p.to_vec();
        sys::sum_up(US.ip, THEM.ip, &mut again[20..]);
        again == p
    }

    fn pass(l: &mut Line, p: &mut [u8]) -> Option<(u32, u16)> {
        let mut p = Packet::new(p).unwrap();
        l.pass(&mut p).then(|| (p.ack(), p.window() as u16))
    }

    #[test]
    fn nobody_is_told_that_something_arrived_before_the_mirror_has_it() {
        let mut l = Line::from(1000, 7);
        assert_eq!(pass(&mut l, &mut packet(ACK, 1, 1000, 500, &[], 0)), Some((1000, 500)));
        assert_eq!(
            pass(&mut l, &mut packet(ACK, 1, 2280, 490, &[], 0)),
            None,
            "it says no more than the last one, and would look like a loss"
        );
        assert_eq!(l.reach(1640), Some((1, 1640, 495)));
        assert_eq!(l.reach(1640), None);
        assert_eq!(l.reach(5000), Some((1, 2280, 490)), "and never more than the kernel has");
    }

    #[test]
    fn data_goes_on_its_way_and_says_less() {
        let mut l = Line::from(1000, 7);
        let apart = [1, 1, 5, 10, 0, 0, 0x20, 0, 0, 0, 0x30, 0];
        let mut p = packet(ACK, 1, 1128, 500, &apart, 9);
        assert_eq!(pass(&mut l, &mut p), Some((1000, 501)));
        assert!(sum_is_right(&p));
        assert_eq!(p[40..52], [1; 12], "nor does it say what came out of order");
        assert_eq!(p[52..], [7; 9]);
        assert_eq!(l.reach(1128), Some((10, 1128, 500)), "what comes next is after the data");
    }

    #[test]
    fn a_wider_window_is_told_at_once() {
        let mut l = Line::from(1000, 7);
        pass(&mut l, &mut packet(ACK, 1, 1000, 0, &[], 0));
        assert_eq!(pass(&mut l, &mut packet(ACK, 1, 1128, 500, &[], 0)), Some((1000, 501)));
    }

    #[test]
    fn a_service_has_said_nothing_before_the_first_word_of_the_kernel() {
        let mut l = Line { scale: 7, ..Line::default() };
        assert_eq!(pass(&mut l, &mut packet(ACK, 1, 700, 500, &[], 0)), Some((700, 500)));
        assert_eq!(pass(&mut l, &mut packet(ACK, 1, 828, 499, &[], 0)), None);
    }

    #[test]
    fn numbers_may_go_round() {
        let mut l = Line::from(u32::MAX - 9, 0);
        assert_eq!(pass(&mut l, &mut packet(ACK, 1, 20, 100, &[], 1)), Some((u32::MAX - 9, 130)));
        assert_eq!(l.reach(5), Some((2, 5, 115)));
    }

    #[test]
    fn how_a_connection_begins_is_read_from_the_answer_to_a_call() {
        let mut p = packet(SYN | ACK, 99, 1000, 64_000, &[2, 4, 5, 180, 1, 1, 4, 2, 1, 3, 3, 9], 0);
        let e = Packet::new(&mut p).unwrap().ends();
        assert_eq!(e, Ends { us: US, them: THEM, first_out: 100, first_in: 1000, mss: 536, scale_out: 0, scale_in: 9, options: 6 });
    }

    /// Hears a kernel, and what it lets through goes nowhere.
    fn acks() -> (Acks, std::os::unix::net::UnixDatagram) {
        let (kernel, tun) = std::os::unix::net::UnixDatagram::pair().unwrap();
        tun.set_nonblocking(true).unwrap();
        let tun = File::from(OwnedFd::from(tun));
        let out = File::open("/dev/null").unwrap().into();
        let (lines, logged, waiting, called) = (HashMap::new(), VecDeque::new(), VecDeque::new(), Calls::default());
        (Acks { tun, out, lines, free: false, logged, waiting, called, buffer: vec![0; 1 << 16] }, kernel)
    }

    fn yes(next: u32, ack: u32) -> Vec<u8> {
        packet(SYN | ACK, next, ack, 500, &[2, 4, 5, 180, 1, 3, 3, 7], 0)
    }

    #[test]
    fn who_calls_again_is_not_looked_for_any_more() {
        let (mut a, kernel) = acks();
        let ends = |p: &mut [u8]| Packet::new(p).unwrap().ends();
        let (old, new) = (ends(&mut yes(1, 1000)), ends(&mut yes(70_000, 1000)));
        a.seek(&old);
        kernel.send(&packet(RST, 1, 0, 0, &[], 0)).unwrap();
        a.turn(|_| panic!("nobody called"));
        assert!(a.seeks(&old));
        kernel.send(&yes(70_000, 1000)).unwrap();
        a.turn(|_| 7);
        assert!(!a.seeks(&old));
        a.forget(&old);
        assert_eq!(a.calls(), [new], "it was not the new one that is over");
    }

    #[test]
    fn what_was_told_without_a_mirror_is_known_when_there_is_one() {
        let (mut a, kernel) = acks();
        a.free = true;
        kernel.send(&yes(1, 1000)).unwrap();
        a.turn(|_| panic!("there is no mirror"));
        assert_eq!(a.calls().len(), 1);
        kernel.send(&packet(ACK, 2, 1100, 500, &[], 0)).unwrap();
        a.turn(|_| panic!("there is no mirror"));
        assert_eq!(a.calls().len(), 0, "the next gate could not go on with this one");
        a.free = false;
        let ends = Packet::new(&mut yes(1, 1000)).unwrap().ends();
        assert_eq!(a.know(&ends, 1000), Some(1100));
        assert_eq!(a.bind(&ends, 1000, 1200), Some(1200), "the kernel has more by now");
        assert_eq!(a.bind(&ends, 1200, 1200), None);
    }

    /// The answer to a call from there.
    fn yes_to(them: Addr) -> Vec<u8> {
        let mut p = yes(1, 1000);
        p[16..20].copy_from_slice(&them.ip.octets());
        p[22..24].copy_from_slice(&them.port.to_be_bytes());
        p
    }

    #[test]
    fn who_only_calls_is_written_down_so_many_times_and_keeps_nobody_out() {
        for free in [false, true] {
            let (mut a, kernel) = acks();
            a.free = free;
            let mut written = 0;
            let mut call = |a: &mut Acks, them: Addr| {
                kernel.send(&yes_to(them)).unwrap();
                let before = a.called.0.len();
                a.turn(|_| {
                    written += 1;
                    written as u64
                });
                a.called.0.len() > before
            };
            let one = (0..3000).filter(|i| call(&mut a, Addr { port: 1000 + i, ..THEM })).count();
            assert_eq!(one, FROM_ONE, "from one address");
            let other = Addr { ip: Ipv4Addr::new(10, 0, 0, 3), port: 1 };
            assert!(call(&mut a, other), "somebody else still gets in");
            assert!(!call(&mut a, Addr { port: 999, ..THEM }));
            a.know(&Packet::new(&mut yes_to(Addr { port: 1000, ..THEM })).unwrap().ends(), 1000);
            assert!(call(&mut a, Addr { port: 999, ..THEM }), "one of them was let in");
            a.reach(u64::MAX);
            let many = (0..9000).filter(|i| call(&mut a, Addr { ip: Ipv4Addr::from(0x0b00_0000 + i), port: 1 })).count();
            assert_eq!((FROM_ONE + 1 + many, a.calls().len()), (CALLS, CALLS), "from anywhere");
            assert_eq!((written, a.waiting.len()), if free { (0, 0) } else { (CALLS + 1, many) });
        }
    }

    #[test]
    fn who_did_not_answer_for_long_is_not_counted() {
        let (mut c, now) = (Calls::default(), Instant::now());
        assert_eq!((0..FROM_ONE + 9).filter(|_| c.count(THEM.ip, now)).count(), FROM_ONE);
        assert!(!c.count(THEM.ip, now + ANSWER));
        assert!(c.count(THEM.ip, now + ANSWER + Duration::from_millis(1)));
        assert_eq!(c.0.len(), 1);
    }

    #[test]
    fn what_is_no_tcp_is_left_alone() {
        for p in [&mut [][..], &mut [0x60; 60], &mut [0x45; 30]] {
            assert!(Packet::new(p).is_none());
        }
    }
}
