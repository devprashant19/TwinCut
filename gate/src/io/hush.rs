//! Where the machine was in what it says when a point was taken, for answers that nobody can give again.
//!
//! A request may be half done in a point. The machine goes on and answers it, and so does a copy, maybe before the gate
//! can ask it how far it is. If the two answers differ, the gate has to know that the copy's is a new one: it may be
//! longer, and the client must hear one of them whole. The kernel of the copy only says where it is now, and no longer
//! where it was in the point. And what the kernel here had acknowledged by then, a copy never says again.
//!
//! Where the machine said nothing around the capture, the place is known. What the copy says after it is compared with
//! the log like everything else. On those connections whose answers wait for a point anyway the gate makes sure of that,
//! and takes nothing from the machine meanwhile. Its kernel drops what comes, and the machine keeps it. It costs them
//! little: what they ask in that time could only be answered to them after the next point. Nobody else notices.
//!
//! What is left is an answer that came in just then and that nobody said could differ. There the word of the copy counts
//! for how far it was.

use super::*;

impl Gate {
    /// Whether answers on this port wait for a point.
    pub(super) fn is_covered(&self, port: u16) -> bool {
        self.config.covers.iter().any(|c| c.port == port)
    }

    pub(super) fn sift_listener(&self, i: usize) -> std::io::Result<()> {
        let hushed = self.hushed && self.is_covered(self.config.services[i].0.port);
        sys::sift(self.service_listeners[i].as_raw_fd(), self.deaf_to, hushed)
    }

    /// A call has from its listener what that one sees at the moment.
    pub(super) fn sift_call(&self, i: usize, fd: &OwnedFd, hushed: bool) {
        if self.is_covered(self.config.services[i].0.port) {
            let _ = sys::sift(fd.as_raw_fd(), None, hushed);
        }
    }

    /// A capture may come from now on.
    pub(super) fn hush(&mut self) -> std::io::Result<()> {
        self.stood = self.near.iter().filter_map(|(id, s)| Some((*id, self.heard_from(*id, s)?))).collect();
        if self.config.covers.is_empty() {
            return Ok(());
        }
        self.hushed = true;
        for i in 0..self.service_listeners.len() {
            self.sift_listener(i)?;
            // Whoever called before that is heard already.
            self.accept_machine(i);
        }
        for (_, _, claim) in &self.claims {
            if let Claim::Opened(i, fd, _) = claim {
                self.sift_call(*i, fd, true);
            }
        }
        self.near.keys().copied().collect::<Vec<_>>().into_iter().try_for_each(|id| self.hush_one(id))?;
        self.leave_room(false)
    }

    pub(super) fn hush_one(&mut self, id: Id) -> std::io::Result<()> {
        if let Some(s) = self.near.get_mut(&id).filter(|_| self.core.is_hushed(id)) {
            sys::sift(s.fd.as_raw_fd(), None, true)?;
            s.hushed = true;
        }
        Ok(())
    }

    /// How much the kernel here has acknowledged on each connection where that has not changed since the capture could
    /// first have been, with one more for an end.
    pub(super) fn stood_still(&mut self) -> BTreeMap<Id, u64> {
        let stood = std::mem::take(&mut self.stood);
        let heard = self.near.iter().filter_map(|(id, s)| Some((*id, self.heard_from(*id, s)?, s.hushed)));
        heard.filter(|(id, at, hushed)| *hushed || stood.get(id) == Some(at)).map(|(id, at, _)| (id, at)).collect()
    }

    fn heard_from(&self, id: Id, s: &Sock) -> Option<u64> {
        let (c, fd) = (self.core.conns.get(&id)?, s.fd.as_raw_fd());
        Some(c.output.end() + u64::from(sys::unread(fd)) + u64::from(c.out_end.is_some() || sys::has_ended(fd)))
    }

    /// Tells the machine that there is no room here for what it says, so that it does not try in vain and then wait for
    /// a while. Or that there is room again, and it says all of it at once.
    fn leave_room(&self, room: bool) -> std::io::Result<()> {
        // It hears nothing.
        let prober = Prober::new(self.config.inside)?.only([0; 3])?;
        for (id, s) in self.near.iter().filter(|(_, s)| s.hushed && !s.connecting) {
            if let (Some(c), Some(e), Some(heard)) = (self.core.conns.get(id), self.ends.get(id), self.heard_from(*id, s)) {
                let waits = s.out.len() as u64 + u64::from(s.end_after) + if s.end_known { 0 } else { sys::unsent(s.fd.as_raw_fd()) };
                let _ = prober.leave_room(e, c.sent_with_end().saturating_sub(waits), heard, room);
            }
        }
        Ok(())
    }

    /// The point is taken, or there is none. Whatever was held back is said now.
    pub(super) fn listen_again(&mut self) {
        if !self.hushed || self.core.window_open() {
            return;
        }
        self.hushed = false;
        (0..self.service_listeners.len()).for_each(|i| _ = self.sift_listener(i));
        for (_, _, claim) in &self.claims {
            if let Claim::Opened(i, fd, _) = claim {
                self.sift_call(*i, fd, false);
            }
        }
        self.near.values().filter(|s| s.hushed).for_each(|s| _ = sys::sift(s.fd.as_raw_fd(), None, false));
        let _ = self.leave_room(true);
        self.near.values_mut().for_each(|s| s.hushed = false);
        for port in self.config.covers.iter().map(|c| c.port).collect::<Vec<_>>() {
            self.knock(port);
        }
    }
}
