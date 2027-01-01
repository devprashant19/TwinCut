//! Finds everyone who was connected to a gate on another machine, and goes on with them.
//!
//! The log says how each connection began and what crossed it. How much of that the other side has, its kernel says when
//! it is asked, just as the kernel of a restored machine does. It cannot have more than the log, since nothing was sent
//! before the mirror had it. And what it was told has arrived is in the log as well.

use super::*;
use crate::sys::Said;

/// How often to ask those that did not answer.
const AGAIN: Duration = Duration::from_millis(100);

struct Sought {
    /// None for someone who called and was not let in yet.
    id: Option<Id>,
    ends: Ends,
    /// Two answers: a keepalive that crosses the question states a number that is one too low.
    heard: Vec<Said>,
}

pub(super) struct Seeking {
    prober: Prober,
    open: HashMap<(Addr, Addr), Sought>,
    began: Instant,
    asked: Option<Instant>,
}

impl Gate {
    /// Looks for these, and for all who called the last gate and were told that they are connected.
    pub(super) fn seek(&mut self, mut ids: Vec<Id>) -> std::io::Result<()> {
        let mut open = HashMap::new();
        ids.sort_unstable();
        for id in ids {
            let ends = self.known.ends[&id].1;
            self.core.far_sought(id);
            // Two between the same ends: the first one was over, or there could not be a second.
            if let Some(over) = open.insert((ends.them, ends.us), Sought { id: Some(id), ends, heard: Vec::new() }) {
                self.is_gone(&over);
            }
        }
        for ends in self.known.calls.drain(..) {
            open.insert((ends.them, ends.us), Sought { id: None, ends, heard: Vec::new() });
        }
        if open.is_empty() {
            return Ok(());
        }
        open.values().for_each(|s| self.acks.iter_mut().for_each(|a| a.seek(&s.ends)));
        let prober = Prober::new(None)?;
        self.poll.watch(prober.fd(), SOUGHT, libc::EPOLLIN)?;
        self.seeking = Some(Seeking { prober, open, began: Instant::now(), asked: None });
        Ok(())
    }

    /// How many are looked for.
    pub(super) fn sought(&self) -> usize {
        self.seeking.as_ref().map_or(0, |s| s.open.len())
    }

    /// Asks again, or gives up on those who said nothing for as long as anyone may.
    pub(super) fn ask_far(&mut self) -> std::io::Result<()> {
        let may = self.may_call_far();
        let Some(s) = &mut self.seeking else { return Ok(()) };
        if !may {
            s.began = Instant::now();
            return Ok(());
        }
        if s.open.is_empty() {
            self.seeking = None;
            return Ok(());
        }
        if s.began.elapsed() > Duration::from_secs(self.config.silence.into()) {
            for sought in std::mem::take(&mut s.open).into_values() {
                self.is_gone(&sought);
            }
            return Ok(());
        }
        if s.asked.is_none_or(|at| at.elapsed() > AGAIN) {
            s.asked = Some(Instant::now());
            let anew: Vec<Sought> = s.open.extract_if(|_, sought| called_anew(&self.acks, &sought.ends)).map(|(_, s)| s).collect();
            for sought in s.open.values() {
                let (said, heard) = crossed(&self.core, sought.id);
                // It may not be possible to reach them yet.
                let _ = s.prober.ask(&sought.ends, said, heard);
            }
            anew.iter().for_each(|sought| self.is_gone(sought));
        }
        Ok(())
    }

    pub(super) fn hear_far(&mut self) -> std::io::Result<()> {
        let may = self.may_call_far();
        while let Some(said) = self.seeking.as_ref().and_then(|s| s.prober.hear()) {
            if !may {
                continue;
            }
            let s = self.seeking.as_mut().expect("just seen");
            let pair = (said.from, said.to);
            let Some(sought) = s.open.get_mut(&pair) else { continue };
            // One who begins anew does not go on with the old connection either. This may be about the new one already.
            if said.reset || said.syn || called_anew(&self.acks, &sought.ends) {
                let sought = s.open.remove(&pair).expect("just seen");
                self.is_gone(&sought);
                continue;
            }
            sought.heard.push(said);
            if sought.heard.len() < 2 {
                let (sent, heard) = crossed(&self.core, sought.id);
                let _ = s.prober.ask(&sought.ends, sent, heard);
                continue;
            }
            let sought = s.open.remove(&pair).expect("just seen");
            self.found(sought)?;
        }
        Ok(())
    }

    fn found(&mut self, sought: Sought) -> std::io::Result<()> {
        let Sought { id, ends, heard } = &sought;
        let (said, read) = crossed(&self.core, *id);
        let has = heard.iter().map(|s| sys::distance(s.next_in, ends.first_out, said)).max().unwrap_or(0);
        let last = heard.last().expect("there are two");
        let acked = id.and_then(|id| self.known.acked.get(&id).copied()).unwrap_or(0);
        // One more is the end.
        let sane = (0..=i128::from(said) + 1).contains(&has) && acked <= read;
        if !sane {
            // It was told more than the log has, or that something arrived which is lost.
            let _ = self.seeking.as_ref().map(|s| s.prober.send(ends.us, ends.them, last.next_in, last.next_out, sys::RST | sys::ACK, 0));
            self.is_gone(&sought);
            return Ok(());
        }
        let has = (has as u64).min(said);
        let built = sys::rebuild_far(ends, has, read, last.window, last.echoed)
            .and_then(|fd| sys::cookie(fd.as_raw_fd()).map(|cookie| (fd, cookie)));
        let Ok((fd, cookie)) = built else {
            // It is asked again.
            if let Some(s) = &mut self.seeking {
                s.open.insert((ends.them, ends.us), Sought { heard: Vec::new(), ..sought });
            }
            return Ok(());
        };
        if heard.iter().any(|s| sys::distance(s.next_out, ends.first_in, read) > read.into()) {
            // It spoke while there was no gate, and its kernel may sleep for many seconds before it says that again.
            let told = self.seeking.as_ref().map_or(Ok(()), |s| s.prober.acknowledge(ends, has, read));
            let _ = told.and_then(|()| sys::wake(ends, read));
        }
        let port = self.config.listen.iter().find(|(at, _)| at.port == ends.us.port).map_or(0, |(_, port)| *port);
        let id = id.unwrap_or_else(|| self.core.far_opened(port));
        self.known.ends.insert(id, (cookie, *ends));
        self.core.far_known(id);
        self.write_down()?;
        self.journal.iter_mut().for_each(|j| j.write(&[Entry::Far { id, cookie, ends: *ends }]));
        self.hands.keep(&fd, cookie)?;
        sys::keep_asking(fd.as_raw_fd(), self.config.silence);
        sys::reset_on_close(fd.as_raw_fd());
        if let Some(a) = &mut self.acks {
            a.forget(ends);
            a.know(ends, ends.first_in.wrapping_add(read as u32));
        }
        let mut s = Sock::named(fd, false, cookie);
        s.ended = self.core.conns.get(&id).is_none_or(|c| c.in_end.is_some());
        s.reading = !s.ended;
        self.far.insert(id, s);
        self.watch_far(id);
        self.core.far_is_back(id, has);
        self.sent.insert(id);
        Ok(())
    }

    fn is_gone(&mut self, sought: &Sought) {
        // One who called may have been let in meanwhile, and another one may have begun between the same two ends. What
        // the kernel says to these goes on, and still waits for the mirror.
        let other = called_anew(&self.acks, &sought.ends);
        if let Some(a) = self.acks.as_mut().filter(|_| !other) {
            a.forget(&sought.ends);
        }
        if let Some(id) = sought.id {
            if other {
                self.known.ends.remove(&id);
            }
            self.forget_far(id);
            self.core.far_broke(id);
        }
    }
}

/// Whether the kernel said yes to a new call between the same two ends. Then this one is over, or its client was never
/// told that it was connected.
fn called_anew(acks: &Option<Acks>, ends: &Ends) -> bool {
    acks.as_ref().is_some_and(|a| !a.seeks(ends))
}

/// What was said to this one, and what was heard from them with their end.
fn crossed(core: &Core, id: Option<Id>) -> (u64, u64) {
    id.and_then(|id| core.conns.get(&id)).map_or((0, 0), |c| (c.output.end(), c.heard_with_end()))
}
