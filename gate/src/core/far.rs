//! What it takes to go on with the connections of clients and services after the gate itself was lost.
//!
//! The log says all that crossed the gate. How much of the output the other side has is not in it, since nobody
//! waits for that. So the output stays until the other side is known to have it, and a gate that starts again is
//! told where each side stands, and sends the rest.

use super::*;

impl Core {
    /// This far side can be taken up again after the gate is lost. What it does not have yet has to stay.
    pub fn far_known(&mut self, id: Id) {
        if let Some(c) = self.conns.get_mut(&id) {
            c.far_kept = true;
        }
    }

    /// The far side has everything that it was sent but for the last `left` bytes, whatever happens to the gate.
    pub fn far_lacks(&mut self, id: Id, left: u64) {
        if let Some(sent) = self.conns.get(&id).map(|c| c.far_sent) {
            self.far_has(id, sent.saturating_sub(left));
        }
    }

    pub(super) fn far_has(&mut self, id: Id, got: u64) {
        if let Some(c) = self.conns.get_mut(&id) {
            c.far_got = c.far_got.max(got.min(c.output.end()));
        }
    }

    /// Nothing more goes to the far side, and nothing comes from it.
    pub fn far_left(&mut self, id: Id) {
        if self.conns.get_mut(&id).is_some_and(|c| std::mem::take(&mut c.far_kept)) {
            self.entries.push(Entry::FarOver { id });
        }
    }

    /// The gate was lost, and whether this far side is still there is not known yet.
    pub fn far_sought(&mut self, id: Id) {
        if let Some(c) = self.conns.get_mut(&id) {
            (c.far_up, c.far_gone, c.far_wanted) = (false, false, true);
        }
    }

    /// The machine had connected to this service, and the gate was lost before the service heard of it.
    pub fn far_unasked(&mut self, id: Id) {
        let Some(c) = self.conns.get_mut(&id).filter(|c| c.side == Side::Service && c.reset.is_none()) else { return };
        // The call itself may have to wait for a point.
        let waits = c.owed.front().is_some_and(|o| o.lsn == c.opened);
        (c.far_up, c.far_gone, c.far_wanted) = (false, false, !waits);
        if !waits {
            self.actions.push(Action::ConnectFar(id));
        }
    }

    /// The far side is there, and has the first `got` bytes of the output. What the log holds beyond that was said
    /// already, so it does not have to wait for the machine.
    pub fn far_is_back(&mut self, id: Id, got: u64) {
        let Some(c) = self.conns.get_mut(&id) else { return };
        (c.far_up, c.far_gone, c.far_wanted, c.far_kept) = (true, false, true, true);
        c.far_sent = got.min(c.output.end());
        c.far_got = c.far_got.max(c.far_sent);
        // Whatever it has it was told.
        while c.owed.pop_front_if(|o| o.from < got).is_some() {}
        if c.owed.is_empty() {
            self.owing.remove(&id);
        }
        if c.reset.is_some() && !c.reset_owed {
            self.actions.push(Action::ResetFar(id));
        } else {
            self.send_far(id);
        }
    }

    /// Writes down how much the far sides have, before the log is made shorter.
    pub(super) fn note_far(&mut self) {
        for (id, c) in self.conns.iter_mut().filter(|(_, c)| c.far_kept && c.far_got > c.far_noted) {
            c.far_noted = c.far_got;
            self.entries.push(Entry::Got { id: *id, to: c.far_got });
        }
    }
}

impl Conn {
    /// How much came from the far side. Its end counts as one more.
    pub fn heard_with_end(&self) -> u64 {
        self.input.end() + u64::from(self.in_end.is_some())
    }

    /// How much of the output nobody needs for the far side any more.
    pub(super) fn far_done(&self) -> u64 {
        match () {
            () if self.far_gone => self.written,
            () if self.far_kept => self.far_got,
            () => self.far_sent,
        }
    }
}
