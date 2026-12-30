//! Tells whether the machine is still the one the gate knows.
//!
//! A machine that crashed can be back at the same address within a second, empty, and answer as if
//! nothing had happened. Linux gives it away: the first sequence number of a connection is a hash of
//! its addresses, keyed with a secret drawn at boot, plus a clock. The gate asks for a connection from
//! two fixed ports, reads both numbers and calls the attempts off. The clock is the same in both, so
//! their difference stays the same for as long as that kernel lives, whatever happens to its clock.
//! The software in the machine never hears of it.

use crate::sys::{Addr, Prober, RST, SYN, address_towards};
use std::io::Result;
use std::os::fd::RawFd;
use std::time::{Duration, Instant};

/// Nothing uses these: 1 is tcpmux, 2 was never given to anything in use.
const PORTS: [u16; 2] = [1, 2];
/// Between two looks while nothing asks for one.
const EVERY: Duration = Duration::from_millis(100);
const AGAIN: Duration = Duration::from_millis(20);
/// The clock in the numbers ticks once in 64 ns. The two are taken this close together: 4 ms.
const SLACK: i32 = 4 * 15_625;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// The kernel that was there before.
    Same,
    /// A kernel that started since. It knows none of the connections.
    Another,
    /// The kernel is there, and nothing listens on the port.
    Closed,
}

#[derive(Debug)]
struct Round {
    number: u64,
    sent: Instant,
    heard: [Option<(u32, Instant)>; 2],
}

pub struct Pulse {
    prober: Prober,
    /// Known once there is a way to the machine.
    us: Option<Addr>,
    machine: Addr,
    /// The difference between the two numbers.
    known: Option<u32>,
    /// The last round did not fit. One can be off when the machine is held still between its two answers.
    odd: bool,
    round: Option<Round>,
    rounds: u64,
    wanted: bool,
    next: Instant,
    answered: Instant,
}

impl Pulse {
    pub fn new(machine: Addr) -> Result<Self> {
        let now = Instant::now();
        Ok(Self {
            prober: Prober::new()?.only(PORTS)?,
            us: None,
            machine,
            known: None,
            odd: false,
            round: None,
            rounds: 0,
            wanted: false,
            next: now,
            answered: now,
        })
    }

    pub fn fd(&self) -> RawFd {
        self.prober.fd()
    }

    /// Another machine takes the address, and it is the right one.
    pub fn forget(&mut self) {
        self.known = None;
        self.odd = false;
        self.round = None;
        self.answered = Instant::now();
    }

    /// Asks for a look that begins from now on, and says which one that will be.
    pub fn look(&mut self) -> u64 {
        self.wanted = true;
        self.rounds + 1
    }

    /// How long the machine has not answered at all.
    pub fn silent_for(&self) -> Duration {
        self.answered.elapsed()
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
            Some(r) if now >= r.sent + AGAIN => r.sent = now,
            None if self.wanted || now >= self.next => {
                self.wanted = false;
                self.rounds += 1;
                self.round = Some(Round { number: self.rounds, sent: now, heard: [None; 2] });
            }
            _ => return,
        }
        let round = self.round.as_ref().expect("just set");
        for (port, _) in PORTS.iter().zip(&round.heard).filter(|(_, heard)| heard.is_none()) {
            let _ = self.prober.send(Addr { port: *port, ..us }, self.machine, round.number as u32, 0, SYN, 0);
        }
    }

    /// Reads the answers. Gives the number of a round that is complete, and what it showed.
    pub fn hear(&mut self) -> Option<(u64, Verdict)> {
        while let Some(said) = self.prober.hear() {
            let Some(i) = PORTS.iter().position(|p| *p == said.to.port).filter(|_| said.from == self.machine) else {
                continue;
            };
            let now = Instant::now();
            self.answered = now;
            let Some(r) = self.round.as_mut().filter(|r| said.next_in == (r.number as u32).wrapping_add(1)) else {
                // An answer to an earlier round. Call that attempt off as well.
                let _ = self.prober.send(said.to, said.from, said.next_in, 0, RST, 0);
                continue;
            };
            if said.reset {
                return Some((self.over()?, Verdict::Closed));
            }
            if !said.syn {
                continue;
            }
            let _ = self.prober.send(said.to, said.from, said.next_in, 0, RST, 0);
            r.heard[i].get_or_insert((said.next_out, now));
            if let [Some(a), Some(b)] = r.heard {
                let is = difference(a, b);
                let same = (is.wrapping_sub(*self.known.get_or_insert(is)) as i32).saturating_abs() < SLACK;
                let twice = std::mem::replace(&mut self.odd, !same);
                let number = self.over()?;
                if !same && !twice {
                    self.wanted = true;
                    continue;
                }
                return Some((number, if same { Verdict::Same } else { Verdict::Another }));
            }
        }
        None
    }

    fn over(&mut self) -> Option<u64> {
        self.next = Instant::now() + EVERY;
        self.round.take().map(|r| r.number)
    }
}

fn difference(a: (u32, Instant), b: (u32, Instant)) -> u32 {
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
        assert!((another.wrapping_sub(known) as i32).abs() > SLACK);
    }
}
