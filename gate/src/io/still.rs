//! What the gate does while its log cannot be written, because the disk is full or broken: nothing.
//!
//! What the log does not have must not be acknowledged, passed on or answered, since the next gate would know nothing of it.
//! So whatever anybody says stays in the kernel, as if the gate had stopped for a moment, and every connection stays open.
//! It goes on where it stood as soon as the disk takes the log again. Until then it says why in its status.

use super::*;

/// How often to look whether the log can be written again.
const LOOK: i32 = 20;

impl Gate {
    pub(super) fn is_stuck(&self) -> bool {
        self.stuck().is_some()
    }

    pub(super) fn stuck(&self) -> Option<&str> {
        self.journal.as_ref().and_then(Journal::stuck)
    }

    /// Waits for a question, or until it is time to try again. Says whether the gate should stop.
    pub(super) fn stand_still(&mut self) -> std::io::Result<bool> {
        let since = *self.still.get_or_insert_with(Instant::now);
        let asked = Poll::new()?;
        asked.watch(self.control.as_raw_fd(), CONTROL, libc::EPOLLIN)?;
        // SAFETY: all zeroes is a valid epoll_event.
        if asked.wait(&mut [unsafe { std::mem::zeroed() }], LOOK) > 0 && self.command()? {
            return Ok(true);
        }
        let mut j = self.journal.take().expect("it is stuck");
        let mut anew = false;
        j.try_again(|put| {
            anew = true;
            self.snapshot_all(put)
        });
        self.journal = Some(j);
        self.lacks |= anew && self.core.is_trying();
        if !self.is_stuck() {
            // Nobody had a chance to be in time meanwhile.
            self.started += since.elapsed();
            self.still = None;
            self.carry_out()?;
            self.let_go()?;
        }
        Ok(false)
    }

    /// Why this has to wait until the log can be written, if it has to. The gate can be asked, and it can be ended.
    pub(super) fn cannot_yet(&self, command: &Result<Command, String>) -> Option<String> {
        let may = matches!(command, Err(_) | Ok(Command::Status | Command::Hold(_) | Command::Release(_) | Command::Quit));
        self.stuck().filter(|_| !may).map(|why| format!("the log cannot be written: {why}"))
    }

    /// All that a new log has to say.
    pub(super) fn snapshot_all(&self, put: Sink) -> std::io::Result<()> {
        self.snapshot(put)?;
        self.noted.keys().filter_map(|id| self.unread(*id, 0)).try_for_each(put)
    }
}
