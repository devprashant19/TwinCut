//! What the machine has said and nobody has read yet, when a point is taken.
//!
//! The kernel here has told the machine that it arrived. So the machine never says it again, and neither does a copy
//! that begins at this point. A gate that lives reads all of it once the machine is lost. If the gate dies too,
//! only the log can say it.

use super::*;

/// A point that is said to be ready.
pub(super) struct Mark {
    /// The look that has to find the same machine.
    pub from: u64,
    pub stream: UnixStream,
    pub name: String,
    /// Whether the ends that came before it were heard.
    pub heard: bool,
}

impl Gate {
    /// Reads to the end wherever the machine has ended, also if whoever gets that is far behind.
    pub(super) fn hear_ends(&mut self) {
        let in_there = |id: &Id| self.core.conns.get(id).is_some_and(|c| c.near == Near::Up);
        let ended = |(id, s): (&Id, &Sock)| (in_there(id) && !s.ended && sys::has_ended(s.fd.as_raw_fd())).then_some(*id);
        for id in self.near.iter().filter_map(ended).collect::<Vec<_>>() {
            while self.read_near(id) {}
        }
    }

    /// Writes down what is unread. It stays in the kernel, so whoever is slow still slows the machine down.
    pub(super) fn note_unread(&mut self) -> std::io::Result<()> {
        if self.core.state != State::Live || self.journal.is_none() {
            return Ok(());
        }
        self.write_down()?;
        for id in self.near.keys().copied().collect::<Vec<_>>() {
            let from = self.noted.get(&id).copied().unwrap_or(0);
            if let Some(e) = self.unread(id, from) {
                if let Entry::Unread { at, bytes, .. } = &e {
                    self.noted.insert(id, at + bytes.len() as u64);
                }
                self.journal.iter_mut().for_each(|j| j.write(std::slice::from_ref(&e)));
            }
        }
        Ok(())
    }

    /// What is unread on this connection, without what comes before `from` in its output.
    pub(super) fn unread(&self, id: Id, from: u64) -> Option<Entry> {
        let fd = self.near.get(&id)?.fd.as_raw_fd();
        let end = self.core.conns.get(&id).filter(|c| c.near == Near::Up)?.output.end();
        let long = u64::from(sys::unread(fd));
        let at = from.max(end);
        if end + long <= at {
            return None;
        }
        let mut bytes = vec![0; long as usize];
        let n = sys::peek(fd, &mut bytes).ok()?;
        bytes.truncate(n);
        bytes.drain(..((at - end) as usize).min(n));
        Some(Entry::Unread { id, at, bytes })
    }
}
