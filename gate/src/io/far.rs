//! The connections of clients and services, when the gate before this one died. See [`crate::hold`].

use super::*;
use crate::acks::CALLS;
use crate::core::Conn;
use crate::hold::Held;

/// How often to look how far everyone is that was sent something.
const LOOK: Duration = Duration::from_millis(100);

/// What is known of a far side for when the gate is lost.
#[derive(Default)]
pub struct Known {
    /// Those that can be taken up again. Each has the name of its socket and how it began.
    pub ends: HashMap<Id, (u64, Ends)>,
    /// All that this was ever written down of, also if they are over.
    pub seen: HashSet<Id>,
    /// Up to where some were told that their bytes arrived, while there was no mirror.
    pub acked: HashMap<Id, u64>,
    /// Those that called and were not let in yet. Each is asked whether it is still there, so these are not more than could
    /// be at it at once.
    pub calls: VecDeque<Ends>,
    /// What the log says of a mirror, if it says anything.
    pub mirror: Option<Option<(Addr, u64, bool)>>,
}

impl Known {
    /// Takes one entry of the log.
    pub fn recall(&mut self, e: &Entry) {
        match e {
            Entry::Far { id, cookie, ends } => {
                self.let_in(ends);
                self.ends.insert(*id, (*cookie, *ends));
                self.seen.insert(*id);
            }
            Entry::Acked { id, to } => _ = self.acked.insert(*id, *to),
            Entry::Call { ends } => {
                self.let_in(ends);
                self.calls.push_back(*ends);
                if self.calls.len() > CALLS {
                    self.calls.pop_front();
                }
            }
            Entry::Mirror { at } => self.mirror = Some(*at),
            Entry::FarOver { id } => {
                self.ends.remove(id);
                self.seen.insert(*id);
            }
            _ => {}
        }
    }

    fn let_in(&mut self, ends: &Ends) {
        self.calls.retain(|e| (e.us, e.them) != (ends.us, ends.them));
    }

    /// Has the services called that the last gate was about to call.
    pub fn call(&self, core: &mut Core) {
        let unasked = |(id, c): (&Id, &Conn)| (c.side == Side::Service && !self.seen.contains(id)).then_some(*id);
        for id in core.conns.iter().filter_map(unasked).collect::<Vec<_>>() {
            core.far_unasked(id);
        }
    }
}

impl Gate {
    pub(super) fn let_in(&mut self, i: usize, fd: OwnedFd, cookie: u64) -> std::io::Result<()> {
        sys::keep_asking(fd.as_raw_fd(), self.config.silence);
        let id = self.core.far_opened(self.config.listen[i].1);
        self.far.insert(id, Sock::named(fd, false, cookie));
        self.watch_far(id);
        self.know_far(id)
    }

    /// Writes down how this connection began, before anything is sent on it. If it is over already, nobody will ever
    /// have to know.
    pub(super) fn know_far(&mut self, id: Id) -> std::io::Result<()> {
        let Some(s) = self.far.get(&id) else { return Ok(()) };
        let Ok(ends) = sys::ends(s.fd.as_raw_fd()) else { return Ok(()) };
        let cookie = s.cookie;
        self.known.let_in(&ends);
        self.known.ends.insert(id, (cookie, ends));
        self.core.far_known(id);
        let mut entries = vec![Entry::Far { id, cookie, ends }];
        if let Some(said) = self.acks.as_mut().and_then(|a| a.know(&ends, ends.first_in)) {
            let to = said.wrapping_sub(ends.first_in).into();
            self.known.acked.insert(id, to);
            entries.push(Entry::Acked { id, to });
        }
        self.write_down()?;
        self.journal.iter_mut().for_each(|j| j.write(&entries));
        Ok(())
    }

    /// Goes on with the connections that were open when the last gate died.
    pub(super) fn take_up(&mut self, held: Vec<Held>) -> std::io::Result<()> {
        let names: HashMap<u64, Id> = self.known.ends.iter().map(|(id, (cookie, _))| (*cookie, *id)).collect();
        for Held { fd, cookie, at } in held {
            match (names.get(&cookie), at) {
                (Some(id), _) => self.take_up_one(*id, fd, cookie)?,
                // It came in, and the gate died before it wrote that down.
                (None, Some(i)) => self.let_in(i, fd, cookie)?,
                // The same for a service. It was told nothing, so it is called anew.
                (None, None) => self.hands.let_go(cookie)?,
            }
        }
        let missing: Vec<Id> = self.known.ends.keys().filter(|id| !self.far.contains_key(id)).copied().collect();
        if self.acks.is_some() && self.known.mirror != Some(None) {
            // The kernel said nothing to them when the last gate was lost, so they are still there. Without a mirror it
            // may have told them that something arrived which is lost now.
            return self.seek(missing);
        }
        missing.into_iter().for_each(|id| self.forget_far(id));
        Ok(())
    }

    fn take_up_one(&mut self, id: Id, fd: OwnedFd, cookie: u64) -> std::io::Result<()> {
        let raw = fd.as_raw_fd();
        let e = self.known.ends[&id].1;
        // Where the socket stands: how much was written to it, and how much was read from it.
        let stands = self.core.conns.get(&id).filter(|_| !sys::is_broken(raw)).and_then(|c| {
            let (next_out, next_in) = sys::place(raw).ok()?;
            let written = u64::try_from(sys::distance(next_out, e.first_out, c.output.end())).ok()?;
            let read = u64::try_from(sys::distance(next_in, e.first_in, c.input.end())).ok()?;
            // Whoever knows more than the log cannot be told what follows from the log.
            ((c.output.base()..=c.output.end()).contains(&written) && read <= c.input.end()).then_some((
                written,
                c.input.end() - read,
                c.in_end,
            ))
        });
        let Some((written, logged, in_end)) = stands else {
            sys::reset_on_close(raw);
            return self.hands.let_go(cookie);
        };
        // This is in the log, and the last gate died before it took it from the socket.
        if sys::skip(raw, logged as usize).is_err() {
            return self.hands.let_go(cookie);
        }
        let mut s = Sock::named(fd, false, cookie);
        (s.reading, s.ended) = (in_end.is_none(), in_end.is_some());
        self.far.insert(id, s);
        self.watch_far(id);
        let heard = self.core.conns.get(&id).map_or(0, Conn::heard_with_end);
        self.acks.iter_mut().for_each(|a| _ = a.know(&e, e.first_in.wrapping_add(heard as u32)));
        self.core.far_is_back(id, written);
        self.sent.insert(id);
        Ok(())
    }

    /// Takes what was read from the sockets, now that it is in the log.
    pub(super) fn take_heard(&mut self) {
        for (id, n) in self.heard.drain(..) {
            if let Some(s) = self.far.get(&id) {
                // An error shows again at the next read.
                let _ = sys::skip(s.fd.as_raw_fd(), n);
            }
        }
    }

    /// Nothing more goes to this far side, and nothing comes from it.
    pub(super) fn forget_far(&mut self, id: Id) {
        if let Some((_, ends)) = self.known.ends.remove(&id) {
            self.acks.iter_mut().for_each(|a| a.forget(&ends));
        }
        self.known.acked.remove(&id);
        self.core.far_left(id);
    }

    /// Looks how much everyone has got. Nobody has to keep that for them any more.
    pub(super) fn look_far(&mut self) {
        if self.looked.elapsed() < LOOK && !self.core.is_longer() {
            return;
        }
        self.looked = Instant::now();
        let (core, far) = (&mut self.core, &self.far);
        self.sent.retain(|id| {
            let Some(s) = far.get(id) else { return false };
            let left = (s.out.len() + s.held_bytes) as u64 + sys::unacknowledged(s.fd.as_raw_fd());
            core.far_lacks(*id, left);
            left > 0
        });
        self.look_who_goes();
    }
}
