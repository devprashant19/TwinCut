//! Plays a piece of the log to a copy of the machine from inside of it. The copy is cut off from the network, and its
//! own loopback has everyone it ever talked to: the clients and services are all here, and say what they said.
//!
//! It is the same replay as after a loss. But at the end of the log nobody goes on. The copy stands there as the machine
//! did at that moment, with its connections open and nothing more to hear on them, and can be looked at.

use super::*;

impl Gate {
    /// Brings the copy that this runs in, which is one of `point`, to the end of the log. Says what was done.
    pub fn play(&mut self, point: &str, paced: bool) -> Result<String, String> {
        self.core.stands = true;
        self.begin_probe(point.into(), paced, None)?;
        // SAFETY: all zeroes is a valid epoll_event.
        let mut events: Vec<libc::epoll_event> = vec![unsafe { std::mem::zeroed() }; 256];
        loop {
            self.round(&mut events).map_err(|e| e.to_string())?;
            match &self.core.state {
                State::Live if self.near.values().all(|s| s.out.is_empty()) => break,
                State::Refused(why) => return Err(why.clone()),
                State::Lost if self.failed.is_some() => return Err(self.failed.clone().expect("just seen")),
                _ => {}
            }
        }
        let (c, t) = (&self.core, &self.times);
        let up = c.conns.values().filter(|c| c.near == Near::Up).count();
        Ok(format!(
            "{{\"connections\":{up},\"fed_again\":{},\"compared\":{},\"excused\":{},\"probe_ms\":{},\"replay_ms\":{}}}",
            c.counts.fed_again,
            c.counts.compared,
            c.counts.excused,
            t.answered.saturating_sub(t.asked),
            self.now().saturating_sub(t.answered),
        ))
    }
}
