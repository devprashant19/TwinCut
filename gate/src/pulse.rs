//! Tells whether the machine is still the one the gate knows.
//!
//! A machine that crashed can be back at the same address within a second, empty, and answer as if
//! nothing had happened. Linux gives it away: the first sequence number of a connection is a hash of
//! its addresses, keyed with a secret drawn at boot, plus a clock. The gate asks for a connection from
//! three fixed ports, reads the numbers and calls the attempts off. The clock is the same in all, so
//! their differences stay the same for as long as that kernel lives, whatever happens to its clock.
//! The software in the machine never hears of it.
//!
//! Clients may come to several ports, and behind each may be a program of its own. So each look also asks for a
//! connection to every other port. Once one was seen to listen, it has to go on with that.

use crate::sys::{ACK, Addr, Prober, RST, SYN, Said, address_towards};
use std::io::Result;
use std::net::Ipv4Addr;
use std::os::fd::RawFd;
use std::time::{Duration, Instant};

/// Nothing in use connects from these.
const PORTS: [u16; 3] = [1, 2, 3];
/// Between two looks while nothing asks for one.
const EVERY: Duration = Duration::from_millis(100);
const AGAIN: Duration = Duration::from_millis(20);
const SILENT: Duration = Duration::from_millis(500);
/// The same while a second machine can take over: looks come more often, and silence is not waited for as long. If the
/// first one was only slow after all, its clients are better off with the second one.
const EVERY_BESIDE: Duration = Duration::from_millis(20);
const SILENT_BESIDE: Duration = Duration::from_millis(100);
/// The clock in the numbers ticks once in 64 ns. A busy machine may answer the three this far apart: 50 ms.
/// Another kernel looks the same by chance once in seven million times.
const SLACK: i32 = 50 * 15_625;
/// This many rounds in a row have to differ, and for this long. A machine can be held still between two
/// of its answers, and a burst of connections makes Linux draw other numbers for a moment.
const ODD: u32 = 3;
const ODD_FOR: Duration = Duration::from_millis(100);
/// A machine with a full backlog drops every attempt to connect, and is alive all the same. After this
/// many tries it is also sent an acknowledgement of nothing, which no kernel leaves unanswered.
const DEAF: u32 = 4;
const NOTHING: u32 = 0x7c1d_7c1d;
/// No answer for this long is more than a busy machine needs, and may be the beginning of silence.
const LATE: Duration = Duration::from_millis(200);

type Number = (u32, Instant);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// The kernel that was there before.
    Same,
    /// A kernel that started since. It knows none of the connections.
    Another,
    /// The kernel is there, and nothing listens on this port.
    Closed(u16),
}

#[derive(Debug)]
struct Round {
    number: u64,
    began: Instant,
    sent: Instant,
    /// How often it was asked without an answer. Time alone would count when the gate itself stood still.
    tries: u32,
    heard: [Option<Number>; 3],
}

/// Another port that clients come to.
struct Door {
    port: u16,
    /// It was seen to listen.
    open: bool,
    /// What it says in this round is known.
    heard: bool,
}

/// By what the kernel is known: how far the second and the third number are from the first.
struct Kernel {
    by: Option<[u32; 2]>,
    /// Two rounds in a row have shown the same. One alone may have been read while the gate or the
    /// machine was held still, and the right numbers would look like another kernel's for ever after.
    sure: bool,
    /// How many rounds in a row did not fit.
    odd: u32,
    odd_since: Instant,
}

impl Kernel {
    /// What a round shows. Nothing if one more has to tell.
    fn shows(&mut self, is: [u32; 2], now: Instant) -> Option<Verdict> {
        let same = self.by.is_some_and(|by| alike(&by, &is));
        if same || !self.sure {
            (self.by, self.sure, self.odd) = (self.by.filter(|_| same).or(Some(is)), same, 0);
            return same.then_some(Verdict::Same);
        }
        self.odd_since = if self.odd == 0 { now } else { self.odd_since };
        self.odd += 1;
        (self.odd >= ODD && now.saturating_duration_since(self.odd_since) >= ODD_FOR).then_some(Verdict::Another)
    }
}

pub struct Pulse {
    prober: Prober,
    /// Known once there is a way to the machine.
    us: Option<Addr>,
    machine: Addr,
    doors: Vec<Door>,
    kernel: Kernel,
    round: Option<Round>,
    rounds: u64,
    wanted: bool,
    every: Duration,
    next: Instant,
    answered: Instant,
    /// The machine, or the copy that took its place, has answered at all.
    met: bool,
    round_trip: Option<Duration>,
    /// Asks from one port after the other. With a very short backlog, Linux answers a second attempt
    /// that comes beside the first with numbers of another kind.
    careful: bool,
}

impl Pulse {
    /// The kernel is known by the first of the ports. Without `us` it speaks from the address that leads to the machine.
    pub fn new(machine: Ipv4Addr, ports: &[u16], us: Option<Ipv4Addr>) -> Result<Self> {
        let now = Instant::now();
        let mut doors: Vec<Door> = Vec::new();
        for &port in &ports[1..] {
            if port != ports[0] && doors.iter().all(|d| d.port != port) {
                doors.push(Door { port, open: false, heard: false });
            }
        }
        Ok(Self {
            prober: Prober::new(us)?.only(&PORTS)?,
            us: us.map(|ip| Addr { ip, port: 0 }),
            machine: Addr { ip: machine, port: ports[0] },
            doors,
            kernel: Kernel { by: None, sure: false, odd: 0, odd_since: now },
            round: None,
            rounds: 0,
            wanted: false,
            every: EVERY,
            next: now,
            answered: now,
            met: false,
            round_trip: None,
            careful: true,
        })
    }

    pub fn fd(&self) -> RawFd {
        self.prober.fd()
    }

    /// By what the kernel is known, if it answered often enough.
    pub fn known(&self) -> Option<[u32; 2]> {
        self.kernel.by.filter(|_| self.kernel.sure)
    }

    /// The kernel was known before the gate was started again.
    pub fn recognise(&mut self, by: [u32; 2]) {
        (self.kernel.by, self.kernel.sure) = (Some(by), true);
    }

    /// A copy takes the address. The secret is in its memory too, so its numbers have to fit as well.
    pub fn start_over(&mut self) {
        self.kernel.odd = 0;
        self.round = None;
        self.wanted = true;
        self.answered = Instant::now();
        self.met = false;
        self.round_trip = None;
        // At the time of its point a program may not have been that far yet.
        self.doors.iter_mut().for_each(|d| d.open = false);
    }

    /// The shortest time so far that a question took to this kernel, with its answer. One that was asked again counts from
    /// the first time, so it is never too short.
    pub fn round_trip(&self) -> Option<Duration> {
        self.round_trip
    }

    /// Whether there is a second machine.
    pub fn hurry(&mut self, yes: bool) {
        self.every = if yes { EVERY_BESIDE } else { EVERY };
        self.next = self.next.min(Instant::now() + self.every);
    }

    /// Asks for a look that begins from now on, and says which one that will be.
    pub fn look(&mut self) -> u64 {
        self.wanted = true;
        self.rounds + 1
    }

    /// The machine has not answered for half a second, and was asked all the while. One that never
    /// answered may still be on its way up.
    pub fn is_silent(&self) -> bool {
        self.met && self.unanswered(20, SILENT)
    }

    /// It has not answered for a moment, and the second machine has. So neither the gate nor the way is what is slow.
    pub fn is_silent_beside(&self, second: &Self) -> bool {
        self.met && self.unanswered(3, SILENT_BESIDE) && second.met && second.answered.elapsed() < 2 * EVERY_BESIDE
    }

    pub fn is_late(&self) -> bool {
        self.met && self.unanswered(8, LATE)
    }

    fn unanswered(&self, tries: u32, time: Duration) -> bool {
        self.round.as_ref().is_some_and(|r| r.tries >= tries) && self.answered.elapsed() > time
    }

    pub fn wait(&self) -> Duration {
        let at = self.round.as_ref().map_or(self.next, |r| r.sent + AGAIN);
        if self.wanted && self.round.is_none() { Duration::ZERO } else { at.saturating_duration_since(Instant::now()) }
    }

    /// Sends what is due.
    pub fn beat(&mut self) {
        let now = Instant::now();
        let Some(us) = self.us.or_else(|| address_towards(self.machine.ip).ok().map(|ip| Addr { ip, port: 0 })) else {
            return;
        };
        self.us = Some(us);
        match &mut self.round {
            Some(r) if now >= r.sent + AGAIN => (r.sent, r.tries) = (now, r.tries + 1),
            None if self.wanted || now >= self.next => {
                self.wanted = false;
                self.rounds += 1;
                self.round = Some(Round { number: self.rounds, began: now, sent: now, tries: 0, heard: [None; 3] });
                self.doors.iter_mut().for_each(|d| d.heard = false);
            }
            _ => return,
        }
        self.ask(us);
        self.try_doors(us);
        let round = self.round.as_ref().expect("just set");
        if round.tries >= DEAF {
            let _ = self.prober.send(Addr { port: PORTS[0], ..us }, self.machine, round.number as u32, NOTHING, ACK, 0);
        }
    }

    fn ask(&self, us: Addr) {
        let Some(round) = &self.round else { return };
        let missing = PORTS.iter().zip(&round.heard).filter(|(_, heard)| heard.is_none());
        for (port, _) in missing.take(if self.careful { 1 } else { 3 }) {
            let _ = self.prober.send(Addr { port: *port, ..us }, self.machine, round.number as u32, 0, SYN, 0);
        }
    }

    /// A port whose backlog is full does not answer an attempt to connect, and nobody else should wait for that. So it is
    /// sent an acknowledgement of nothing right behind it, on the same way. If only that one is answered, the port listens.
    fn try_doors(&self, us: Addr) {
        let Some(round) = &self.round else { return };
        for door in self.doors.iter().filter(|d| !d.heard) {
            let to = Addr { port: door.port, ..self.machine };
            let _ = self.prober.send(Addr { port: PORTS[0], ..us }, to, round.number as u32, 0, SYN, 0);
            let _ = self.prober.send(Addr { port: PORTS[0], ..us }, to, round.number as u32, nothing(round), ACK, 0);
        }
    }

    /// Reads what one of the other ports says. Says so if it listened before and does not any more.
    fn hear_door(&mut self, said: &Said) -> Option<Verdict> {
        let door = self.doors.iter_mut().find(|d| d.port == said.from.port)?;
        (self.answered, self.met) = (Instant::now(), true);
        if said.syn {
            let _ = self.prober.send(said.to, said.from, said.next_in, 0, RST, 0);
        }
        let round = self.round.as_ref().filter(|_| !door.heard)?;
        if said.reset && said.next_out == nothing(round) {
            door.heard = true;
        } else if said.next_in == (round.number as u32).wrapping_add(1) && (said.reset || said.syn) {
            door.heard = true;
            if said.reset && door.open {
                return Some(Verdict::Closed(door.port));
            }
            door.open = said.syn;
        }
        None
    }

    /// Reads the answers. Gives the number of a round that is complete, and what it showed.
    pub fn hear(&mut self) -> Option<(u64, Verdict)> {
        while let Some(said) = self.prober.hear() {
            let Some(i) = PORTS.iter().position(|p| *p == said.to.port).filter(|_| said.from.ip == self.machine.ip) else {
                continue;
            };
            if said.from.port != self.machine.port {
                if let Some(closed) = self.hear_door(&said) {
                    return Some((self.over()?, closed));
                }
                if let Some(seen) = self.complete() {
                    return Some(seen);
                }
                continue;
            }
            let now = Instant::now();
            (self.answered, self.met) = (now, true);
            if said.reset && said.next_out == NOTHING {
                continue;
            }
            let Some(r) = self.round.as_mut().filter(|r| said.next_in == (r.number as u32).wrapping_add(1)) else {
                // An answer to an earlier round. Call that attempt off as well.
                let _ = self.prober.send(said.to, said.from, said.next_in, 0, RST, 0);
                continue;
            };
            if said.reset {
                return Some((self.over()?, Verdict::Closed(self.machine.port)));
            }
            if !said.syn {
                continue;
            }
            let took = now - r.began;
            self.round_trip = Some(self.round_trip.map_or(took, |t| t.min(took)));
            let _ = self.prober.send(said.to, said.from, said.next_in, 0, RST, 0);
            r.heard[i].get_or_insert((said.next_out, now));
            if r.heard.contains(&None) {
                if self.careful {
                    self.ask(Addr { port: 0, ..said.to });
                }
            } else if let Some(seen) = self.complete() {
                return Some(seen);
            }
        }
        None
    }

    /// What the round shows, once all have answered that have to.
    fn complete(&mut self) -> Option<(u64, Verdict)> {
        let Some(Round { heard: [Some(a), Some(b), Some(c)], .. }) = self.round else { return None };
        if self.doors.iter().any(|d| d.open && !d.heard) {
            return None;
        }
        let now = Instant::now();
        let verdict = self.kernel.shows([difference(a, b), difference(a, c)], now);
        self.careful = verdict != Some(Verdict::Same);
        let number = self.over()?;
        if verdict.is_none() {
            self.next = now + AGAIN;
        }
        verdict.map(|v| (number, v))
    }

    fn over(&mut self) -> Option<u64> {
        self.next = Instant::now() + self.every;
        self.round.take().map(|r| r.number)
    }
}

/// The number of an acknowledgement that belongs to nothing. What answers it says of which round it was.
fn nothing(round: &Round) -> u32 {
    NOTHING.wrapping_add(round.number as u32)
}

fn alike(a: &[u32; 2], b: &[u32; 2]) -> bool {
    a.iter().zip(b).all(|(a, b)| (a.wrapping_sub(*b) as i32).saturating_abs() < SLACK)
}

fn difference(a: Number, b: Number) -> u32 {
    let later = |x: Instant, y: Instant| (x.saturating_duration_since(y).as_nanos() / 64) as u32;
    a.0.wrapping_sub(b.0).wrapping_sub(later(a.1, b.1)).wrapping_add(later(b.1, a.1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_difference_does_not_move_with_the_clock() {
        let start = Instant::now();
        let at = |ns: u64| start + Duration::from_nanos(ns);
        let (a, b) = (4_294_967_000u32, 77u32);
        let number = |hash: u32, ns: u64| (hash.wrapping_add((ns / 64) as u32), at(ns));
        let known = difference(number(a, 0), number(b, 0));
        assert_eq!(known, a.wrapping_sub(b));
        for ns in [64, 6_400_000, 275_000_000_000, 3_600_000_000_000] {
            assert_eq!(difference(number(a, ns), number(b, ns)), known);
            assert_eq!(difference(number(a, ns), number(b, ns + 1_280_000)), known, "the second came a little later");
            assert_eq!(difference(number(a, ns + 1_280_000), number(b, ns)), known, "the first came a little later");
        }
        let another = difference(number(a ^ 0x5a5a_0000, 64), number(b ^ 0x0101_1010, 64));
        assert!(alike(&[known, 5], &[known.wrapping_add(500_000), 5]));
        assert!(!alike(&[known, 5], &[another, 5]) && !alike(&[known, 5], &[known, another]), "both have to fit");
    }

    #[test]
    fn a_kernel_is_known_once_two_rounds_agree() {
        let start = Instant::now();
        let at = |ms: u64| start + Duration::from_millis(ms);
        let mut kernel = Kernel { by: None, sure: false, odd: 0, odd_since: start };
        let (it, late, other) = ([70_000_000, 5], [70_000_000, 5 + 2 * SLACK as u32], [9, 4_000_000_000]);
        assert_eq!(kernel.shows(late, at(0)), None, "the gate was held still while it read the first round");
        assert_eq!(kernel.shows(it, at(20)), None);
        assert_eq!(kernel.shows(it, at(40)), Some(Verdict::Same));
        assert_eq!(kernel.by, Some(it));
        for n in 0..4 {
            assert_eq!(kernel.shows(other, at(60 + 20 * n)), None, "a few odd rounds say nothing yet");
        }
        assert_eq!(kernel.shows(it, at(140)), Some(Verdict::Same));
        assert_eq!([150, 200, 250].map(|ms| kernel.shows(other, at(ms))), [None, None, Some(Verdict::Another)]);
        assert_eq!(kernel.by, Some(it), "the one that came after it is never taken for it");
    }
}
