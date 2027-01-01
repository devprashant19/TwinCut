//! Where the machine was in what it says when a point was taken, for answers that nobody can give again.
//!
//! A request may be half done in a point. The machine goes on and answers it, and so does a copy, maybe before the gate
//! can ask it how far it is. If the two answers differ, the gate has to know that the copy's is a new one: it may be
//! longer, and the client must hear one of them whole. The kernel of the copy only says where it is now, and no longer
//! where it was in the point. And what the kernel here had acknowledged by then, a copy never says again.
//!
//! Where the machine said nothing around the capture, the place is known. What the copy says after it is compared with
//! the log like everything else. On those connections whose answers wait for a point anyway the gate makes sure of that,
//! and takes nothing from the machine meanwhile. It costs them little: what they ask in that time could only be answered
//! to them after the next point. Nobody else notices.
//!
//! What comes all the same is dropped by the kernel here. The machine has it still, but says it again only after a while,
//! and with one point right after the other that may be in the next capture, and after twice that time in one more. So
//! the gate first tells the machine that there is no room for more, and lets the capture begin only once the machine's
//! kernel has answered to that: nothing is on its way then. And what was dropped before must have come as well.
//!
//! What is left is an answer that came in just then and that nobody said could differ. There the word of the copy counts
//! for how far it was.

use super::*;

/// How long a capture waits for that. What was dropped comes again after a fifth of a second.
const CALM: Duration = Duration::from_millis(300);

/// A point that was asked for, and does not begin yet.
pub(super) struct Calming {
    name: String,
    stream: UnixStream,
    prober: Prober,
    until: Instant,
    /// Whether the machine has to be done with everything that it was asked.
    at_rest: bool,
    /// Those that may still say something.
    open: HashMap<(Addr, Addr), Talker>,
}

struct Talker {
    id: Id,
    /// By what the answer to the last question is known. There is none while it has to say again what was dropped.
    asked: Option<u32>,
    /// How much had come from it by then.
    heard: u64,
    /// Whether it knew by then that there is no room.
    told: bool,
}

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

    /// Somebody wants to take a point.
    pub(super) fn want_point(&mut self, name: String, stream: UnixStream) -> std::io::Result<()> {
        if let Some(c) = self.calming.take() {
            self.poll.forget(c.prober.fd());
            control::answer(&c.stream, Err("another point was asked for".into()));
        }
        let talks = |(id, s): (&Id, &Sock)| (!s.connecting && !s.ended && self.core.conns.get(id)?.is_covered()).then_some(*id);
        let talkers: Vec<Id> = self.near.iter().filter_map(talks).collect();
        let at_rest = self.core.forgets();
        if (talkers.is_empty() && !at_rest) || self.may_begin().is_err() {
            return self.begin_point(&name, &stream);
        }
        let ports: Vec<u16> = self.config.covers.iter().map(|c| c.port).collect();
        let prober = Prober::new(self.config.inside)?.around(&ports)?;
        self.poll.watch(prober.fd(), CALMING, libc::EPOLLIN)?;
        self.core.calm(true);
        let mut open = HashMap::new();
        for id in talkers {
            if let Some(e) = self.ends.get(&id).copied() {
                let mut t = Talker { id, asked: None, heard: 0, told: false };
                self.ask_talker(&prober, &mut t);
                open.insert((e.them, e.us), t);
            }
        }
        self.calming = Some(Calming { name, stream, prober, until: Instant::now() + CALM, at_rest, open });
        // There may be nothing to wait for.
        self.calm_down()
    }

    fn ask_talker(&mut self, prober: &Prober, t: &mut Talker) {
        let (Some(c), Some(e), Some(s)) = (self.core.conns.get(&t.id), self.ends.get(&t.id), self.near.get(&t.id)) else { return };
        t.heard = self.heard_from(t.id, s).unwrap_or(0);
        if t.told {
            self.leave_room(prober, t.id, s, false);
        }
        self.questions = self.questions.wrapping_add(1);
        t.asked = prober.ask_as(e, c.input.end(), t.heard, self.questions).ok();
    }

    /// Lets the capture begin once all have answered, or too late.
    pub(super) fn calm_down(&mut self) -> std::io::Result<()> {
        let Some(mut c) = self.calming.take() else { return Ok(()) };
        let mut answers = HashMap::new();
        while let Some(said) = c.prober.hear() {
            if let Some(had) = said.had {
                answers.insert((said.from, said.to), (had, said));
            }
        }
        c.open.retain(|ends, t| {
            let Some(heard) = self.near.get(&t.id).filter(|s| !s.ended).and_then(|s| self.heard_from(t.id, s)) else { return false };
            match (t.asked, answers.get(ends)) {
                (Some(number), Some((had, said))) if *had == number => {
                    let missing = sys::distance(said.next_out, self.ends[&t.id].first_in, heard) > i128::from(heard);
                    if missing && !t.told {
                        // It was dropped. The machine tries again, and waits twice as long after each time, but for this.
                        let _ = sys::wake(&self.ends[&t.id], heard);
                        (t.asked, t.heard) = (None, heard);
                        return true;
                    }
                    if t.told && heard == t.heard {
                        return false;
                    }
                }
                (None, _) if heard > t.heard => {}
                _ => return true,
            }
            t.told = true;
            self.ask_talker(&c.prober, t);
            true
        });
        let calm = c.open.is_empty() && (!c.at_rest || self.core.is_at_rest());
        if !calm && Instant::now() < c.until && self.may_begin().is_ok() {
            self.calming = Some(c);
            return Ok(());
        }
        self.poll.forget(c.prober.fd());
        self.begin_point(&c.name, &c.stream)
    }

    fn may_begin(&self) -> Result<(), String> {
        if let Some(why) = &self.suspect {
            return Err(why.clone());
        }
        self.may_take_point()
    }

    fn begin_point(&mut self, name: &str, stream: &UnixStream) -> std::io::Result<()> {
        let result = self.may_begin().and_then(|()| {
            let near = &self.near;
            let left = |id| {
                near.get(&id).map_or(0, |s| {
                    s.out.len() as u64 + u64::from(s.end_after) + if s.end_known { 0 } else { sys::unacknowledged(s.fd.as_raw_fd()) }
                })
            };
            self.begun = Instant::now();
            self.core.mark_begin(name, left)?;
            self.hush().or_else(|e| {
                self.core.forget(name)?;
                Err(format!("the machine cannot be hushed: {e}"))
            })
        });
        self.core.calm(false);
        if result.is_err() {
            self.make_room();
        }
        self.answer(stream, result, true)
    }

    /// A capture may come from now on.
    fn hush(&mut self) -> std::io::Result<()> {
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
        let prober = Prober::new(self.config.inside)?.only(&[])?;
        self.near.iter().filter(|(_, s)| s.hushed).for_each(|(id, s)| self.leave_room(&prober, *id, s, false));
        Ok(())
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
    fn leave_room(&self, prober: &Prober, id: Id, s: &Sock, room: bool) {
        if s.connecting {
            return;
        }
        // Word of this that came after ours would be that there is room.
        sys::acknowledge_now(s.fd.as_raw_fd());
        if let (Some(c), Some(e), Some(heard)) = (self.core.conns.get(&id), self.ends.get(&id), self.heard_from(id, s)) {
            let waits = s.out.len() as u64 + u64::from(s.end_after) + if s.end_known { 0 } else { sys::unsent(s.fd.as_raw_fd()) };
            let _ = prober.leave_room(e, c.sent_with_end().saturating_sub(waits), heard, room);
        }
    }

    fn make_room(&mut self) {
        // It hears nothing.
        if let Ok(prober) = Prober::new(self.config.inside).and_then(|p| p.only(&[])) {
            let covered = |id: &Id| self.core.conns.get(id).is_some_and(crate::core::Conn::is_covered);
            self.near.iter().filter(|(id, _)| covered(id)).for_each(|(id, s)| self.leave_room(&prober, *id, s, true));
        }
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
        self.make_room();
        self.near.values_mut().for_each(|s| s.hushed = false);
        for port in self.config.covers.iter().map(|c| c.port).collect::<Vec<_>>() {
            self.knock(port);
        }
    }
}
