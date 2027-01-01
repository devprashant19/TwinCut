//! The gate with a mirror. What leaves waits until the mirror has the log up to there, and so does what the kernel
//! acknowledges. See [`crate::mirror`] and [`crate::acks`].

use super::*;
use crate::mirror::{self, Mirror, Shape};

const NO_MIRROR: &str = "the mirror does not have the log";

impl Gate {
    /// Begins with the mirror that the log names, or the one that was asked for.
    pub(super) fn first_mirror(&mut self) -> std::io::Result<()> {
        let Some(acks) = &mut self.acks else { return Ok(()) };
        acks.free = self.known.mirror == Some(None);
        match (self.known.mirror.flatten(), &mut self.journal) {
            (Some((at, gate, known)), Some(j)) => {
                let key = self.config.key.clone().ok_or_else(|| std::io::Error::other(mirror::NO_KEY))?;
                let m = Mirror::new(at, key, gate, known)?;
                self.poll.watch(m.bell(), MIRROR, libc::EPOLLIN)?;
                j.mirror = Some(m);
                j.tend_mirror();
                Ok(())
            }
            _ => self.hear_kernel(),
        }
    }

    /// From here on the kernel is heard. Before, nobody knows how much of what it says the mirror has.
    fn hear_kernel(&mut self) -> std::io::Result<()> {
        self.open = true;
        self.acks.as_ref().map_or(Ok(()), |a| self.poll.watch(a.fd(), ACKS, libc::EPOLLIN))
    }

    /// What the kernel has to say to clients and services.
    pub(super) fn pass_on(&mut self) -> std::io::Result<()> {
        let (Some(acks), Some(j)) = (&mut self.acks, &mut self.journal) else { return Ok(()) };
        acks.turn(|ends| {
            j.write(&[Entry::Call { ends }]);
            j.written()
        });
        Ok(())
    }

    /// These entries were just written. What came from clients and services may be acknowledged once the mirror has it.
    pub(super) fn note_heard(&mut self, entries: &[Entry]) {
        let (Some(acks), Some(j)) = (&mut self.acks, &self.journal) else { return };
        for e in entries {
            if let Entry::In { id, .. } | Entry::InEnd { id, .. } = e
                && let (Some(c), Some((_, ends))) = (self.core.conns.get(id), self.known.ends.get(id))
            {
                acks.log(ends, ends.first_in.wrapping_add(c.heard_with_end() as u32), j.written());
            }
        }
    }

    /// Hears what the mirror has, and lets go what waited for that.
    pub(super) fn tend_mirror(&mut self) -> std::io::Result<()> {
        let Some(j) = self.journal.as_mut().filter(|j| j.mirror.is_some()) else { return Ok(()) };
        let before = j.at_mirror();
        j.tend_mirror();
        let at_mirror = j.at_mirror();
        let m = j.mirror.as_mut().expect("just seen");
        let shape = m.shape();
        if shape == Shape::Whole && !m.known {
            m.known = true;
            self.known.mirror = Some(Some((m.at, m.gate, true)));
            j.write(&[Entry::Mirror { at: self.known.mirror.flatten() }]);
        }
        match shape {
            Shape::Whole if !self.open => self.hear_kernel()?,
            Shape::Whole | Shape::Behind => {}
            Shape::Fenced | Shape::Away => {
                if shape == Shape::Fenced && self.open {
                    // Somebody who has the key took the log, and may speak to everyone here by now. So not even the kernel
                    // is heard any more. What to do about it only the keeper knows: see `mirror.ts`.
                    self.open = false;
                    self.acks.as_ref().map_or(Ok(()), |a| self.poll.watch(a.fd(), ACKS, 0))?;
                }
                for (_, stream) in self.told.drain(..) {
                    control::answer(&stream, Err(NO_MIRROR.into()));
                }
            }
        }
        if at_mirror > before {
            self.acks.iter_mut().for_each(|a| a.reach(at_mirror));
            self.let_go()?;
        }
        Ok(())
    }

    /// Whether those who were connected to another gate may be told anything by this one. If there is a mirror, it has to
    /// say first that no other one took the log since.
    pub(super) fn may_call_far(&self) -> bool {
        let shape = self.journal.as_ref().and_then(|j| j.mirror.as_ref()).map(Mirror::shape);
        matches!(shape, None | Some(Shape::Whole | Shape::Behind))
    }

    /// Whether a point may be taken. The mirror has to know of it before an older one is removed.
    pub(super) fn may_take_point(&self) -> Result<(), String> {
        let away = self.journal.as_ref().and_then(|j| j.mirror.as_ref()).is_some_and(|m| m.shape() != Shape::Whole);
        if away { Err(NO_MIRROR.into()) } else { Ok(()) }
    }

    /// Has another machine keep the log, or nobody. Only for whoever makes sure that the last one is asked by no gate.
    pub(super) fn mirror_to(&mut self, at: Option<Addr>) -> Result<(), String> {
        let (Some(acks), Some(j), Some(key)) = (&mut self.acks, &mut self.journal, &self.config.key) else {
            return Err("this gate was started without a mirror".into());
        };
        if j.mirror.as_ref().map(|m| m.at) == at {
            return Ok(());
        }
        let failed = |e: std::io::Error| format!("the log: {e}");
        j.mirror = None;
        let mut entries = Vec::new();
        self.known.mirror = Some(match at {
            None => {
                acks.free = true;
                None
            }
            Some(at) => {
                acks.free = false;
                for (id, (_, e)) in &self.known.ends {
                    let Some(c) = self.core.conns.get(id) else { continue };
                    let heard = c.heard_with_end();
                    let in_log = e.first_in.wrapping_add(heard as u32);
                    let fd = self.far.get(id).map(|s| s.fd.as_raw_fd());
                    let arrived = fd.and_then(|fd| Some(sys::place(fd).ok()?.1.wrapping_add(sys::unread(fd))));
                    if let Some(said) = acks.bind(e, in_log, arrived.unwrap_or(in_log)) {
                        let to = sys::distance(said, e.first_in, heard) as u64;
                        self.known.acked.insert(*id, to);
                        entries.push(Entry::Acked { id: *id, to });
                    }
                }
                entries.extend(acks.calls().into_iter().map(|ends| Entry::Call { ends }));
                Some((at, mirror::name().map_err(|e| e.to_string())?, false))
            }
        });
        entries.push(Entry::Mirror { at: self.known.mirror.flatten() });
        j.write(&entries);
        if let Some((at, gate, known)) = self.known.mirror.flatten() {
            let m = Mirror::new(at, key.clone(), gate, known).map_err(|e| e.to_string())?;
            self.poll.watch(m.bell(), MIRROR, libc::EPOLLIN).map_err(|e| e.to_string())?;
            j.mirror = Some(m);
            j.tend_mirror();
            return Ok(());
        }
        if !self.open {
            self.hear_kernel().map_err(|e| e.to_string())?;
        }
        self.acks.iter_mut().for_each(|a| a.reach(u64::MAX));
        self.let_go().map_err(failed)
    }

    /// What the log has to say of all this.
    pub(super) fn snapshot_mirror(&self, put: Sink) -> std::io::Result<()> {
        if let Some(at) = self.known.mirror {
            put(Entry::Mirror { at })?;
        }
        for ends in self.known.calls.iter().copied().chain(self.acks.iter().flat_map(Acks::calls)) {
            put(Entry::Call { ends })?;
        }
        for (id, to) in &self.known.acked {
            if self.core.conns.get(id).is_some_and(|c| c.heard_with_end() < *to) {
                put(Entry::Acked { id: *id, to: *to })?;
            }
        }
        Ok(())
    }

    /// Lets those go that have ended both ways, once they have said that they got it all. If the gate is lost before
    /// that, the next one has to tell them again.
    pub(super) fn look_who_goes(&mut self) {
        for id in self.going.iter().filter(|(_, s)| !sys::waits(s.fd.as_raw_fd())).map(|(id, _)| *id).collect::<Vec<_>>() {
            let s = self.going.remove(&id).expect("just seen");
            let _ = self.hands.let_go(s.cookie);
            self.forget_far(id);
        }
    }

    pub(super) fn mirror_status(&self) -> &'static str {
        match self.journal.as_ref().and_then(|j| j.mirror.as_ref()).map(Mirror::shape) {
            _ if self.acks.is_none() => "null",
            None => "\"alone\"",
            Some(Shape::Whole) => "\"whole\"",
            Some(Shape::Behind) => "\"behind\"",
            Some(Shape::Away) => "\"away\"",
            Some(Shape::Fenced) => "\"fenced\"",
        }
    }
}
