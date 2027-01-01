//! Whose request goes to the machine next, while others still wait for their answers.
//!
//! A server with one thread takes requests in the order in which Linux hands it the connections that have something to
//! read. That is the order in which they came in, except for one thing. A connection stays in Linux's list after it was
//! handed out, until the server waits for the next ones. Whatever comes in on it before that has its old place, ahead of
//! others that were there first. Whether it is that early is a matter of microseconds, so a copy may do it differently.
//!
//! So a client that was answered may ask again beside others only once some request was answered that was given after its
//! own last answer. To read that one, the server has waited for new ones since, and this connection is off the list.
//! Until then it waits for its turn, alone. All of this can be read from the log, so it holds for a copy as well, which
//! gets an input only after the output that came before it.
//!
//! Some clients ask for the next thing before they have an answer, or send half of it. Then an answer does not say that
//! the server has read all they said. The next answer to anything that was given later does: that was read together with
//! the rest or after it. And one more of those has to come before the connection is surely off the list.

use super::{Conn, Id, Lsn};
use std::collections::{BTreeMap, VecDeque};

/// Every server reads this much of a request at once. What is longer may be read in parts, with others in between.
const AT_ONCE: usize = 4_096;

/// How long the end of a client may hold up others.
const END_PATIENCE_MS: u64 = 100;

/// How many times its patience a request may hold up others while more of it still comes in.
const LONG_REQUEST: u64 = 2;

/// If nothing else shows it, a server has read a request this long after it said something to that client. That is so for
/// this machine only. A copy gets things faster, so it says nothing of who may speak beside others.
const SETTLED_MS: u64 = 10;

struct Given {
    /// Where in the log it begins, and where its last part is.
    first: Lsn,
    last: Lsn,
    since: u64,
    until: u64,
    /// Whether it said anything yet, or is only being asked for it.
    asked: bool,
    /// What it hears next may belong to something that it said before the last part of this.
    more: bool,
    /// It has heard something since, and the last part may be unread all the same.
    heard: bool,
    /// Nothing goes to the machine after it until it has an answer.
    alone: bool,
    /// The next thing that it hears can only be an answer to this.
    proves: bool,
    /// It took longer than the patience, so nobody waits for it any more. And whether somebody went on for that reason.
    late: bool,
    passed: bool,
}

#[derive(Default)]
pub struct Queue {
    /// Requests that the machine may not have read yet.
    given: BTreeMap<Id, Given>,
    /// Those that said something to which no answer belongs for sure: from where on something has to be asked and
    /// answered, and whether that shows that the server has waited since it read this, or only that it read this.
    loose: BTreeMap<Id, (Lsn, bool)>,
    /// The newest request that has an answer. Everything before it was read as well.
    answered: Lsn,
    /// Whose bytes the gate fetches. Only then it is known how many they are.
    fetches: Option<Id>,
    /// How many were in the machine at once when it was the most.
    pub most: usize,
}

impl Queue {
    /// The first of `waiting` that may speak now. `may` says whether one could at all, and which client it is, if any.
    pub fn next<'a>(&self, waiting: &VecDeque<Id>, may: impl Fn(Id) -> Option<Option<&'a Conn>>) -> Option<usize> {
        if self.fetches.is_some() {
            return None;
        }
        let mut closed = self.given.values().any(|g| g.alone && !g.late);
        let mut new: Option<(Id, usize)> = None;
        for (i, id) in waiting.iter().enumerate() {
            let Some(client) = may(*id) else { continue };
            // A service's answer waits for nobody: a request may wait for it.
            let Some(c) = client else { return Some(i) };
            let free = !self.given.iter().any(|(other, g)| other != id && !g.late);
            if c.input.end() == 0 {
                // The server has to let it in before it can read from it. Others that ask after it could be read before.
                // Of several, it lets in the one first that came first.
                if new.is_some_and(|(first, _)| *id < first) || (new.is_none() && !closed) {
                    new = Some((*id, i));
                }
                closed = true;
            } else if self.goes_on(*id) {
                // The rest of a request that has begun, and the machine may wait for nothing else.
                if free {
                    return Some(i);
                }
                closed = true;
            } else if c.in_parts {
                if free && new.is_none() {
                    return Some(i);
                }
                closed = true;
            } else if free || !self.is_early(*id, c) {
                if !closed {
                    return Some(i);
                }
            } else if !self.given.values().any(|g| !g.late && !g.heard) {
                // It waits only for this, and nobody's answer will help it.
                closed = true;
            }
        }
        new.map(|(_, i)| i)
    }

    /// Whether it has begun a request and was not answered.
    fn goes_on(&self, id: Id) -> bool {
        self.given.get(&id).is_some_and(|g| g.asked && !g.heard)
    }

    /// Whether the server may still have this connection on its list since it last read from it.
    fn is_early(&self, id: Id, c: &Conn) -> bool {
        c.input.end() > 0 && (self.answered <= c.said_at || self.loose.contains_key(&id))
    }

    /// Asks a client for what it has to say. Says how many more requests may race with others from now on.
    pub fn fetch(&mut self, id: Id, c: &mut Conn, now: u64, patience: u64) -> u64 {
        let (new, early, goes_on) = (c.input.end() == 0, self.is_early(id, c), self.goes_on(id));
        c.in_parts |= goes_on;
        let mut races = 0;
        if early || c.in_parts {
            for (_, g) in self.given.iter_mut().filter(|(other, g)| **other != id && !g.passed) {
                (g.passed, races) = (true, races + 1);
            }
        }
        if !goes_on {
            // Between two requests of others, it has heard all that belongs to the one before.
            let (more, proves) = (early && self.given.contains_key(&id), !(early && c.runs_on));
            let (first, last, since, until) = (0, 0, now, 0);
            let (asked, heard, alone, late, passed) = (false, false, false, false, false);
            self.given.insert(id, Given { first, last, since, until, asked, more, heard, alone, proves, late, passed });
        }
        let g = self.given.get_mut(&id).expect("just seen");
        g.alone |= new || c.in_parts;
        g.until = g.until.max((now + patience).min(g.since + LONG_REQUEST * patience));
        g.late &= g.until <= now;
        self.fetches = Some(id);
        races
    }

    /// The gate was there, whatever it got.
    pub fn fetched(&mut self, id: Id) {
        self.fetches.take_if(|f| *f == id);
    }

    /// It said something, which stands at this place in the log.
    pub fn spoke(&mut self, id: Id, lsn: Lsn, length: usize) {
        if let Some(g) = self.given.get_mut(&id) {
            if !g.asked {
                g.first = lsn;
            }
            (g.more, g.asked, g.last) = (g.more || g.asked, true, lsn);
            g.alone |= length > AT_ONCE;
            self.most = self.most.max(self.given.values().filter(|g| g.asked && !g.heard).count());
        }
    }

    /// It had nothing to say after all.
    pub fn silent(&mut self, id: Id) {
        if self.given.get(&id).is_some_and(|g| !g.asked) {
            self.given.remove(&id);
        }
    }

    /// It ended. The server may do something about that, and then ends it as well.
    pub fn ended(&mut self, id: Id, now: u64, noticed: bool) {
        if let Some(g) = self.given.get_mut(&id).filter(|g| !g.asked) {
            (g.alone, g.until) = (true, now + END_PATIENCE_MS);
            if !noticed {
                self.given.remove(&id);
            }
        }
    }

    /// The machine says something to it. If more follows, or it has asked for more already, what it hears after its next
    /// request may still belong to this one.
    pub fn answer(&mut self, id: Id, c: &mut Conn, now: u64, asks_more: bool) {
        let given = self.given.get_mut(&id).filter(|g| g.asked && !g.heard);
        c.runs_on |= asks_more || given.is_none();
        let Some(g) = given else { return };
        (g.heard, g.alone, g.late, g.until) = (true, false, false, now + SETTLED_MS);
        let (read, whole) = (g.proves.then_some(g.first), g.proves && !g.more);
        if whole {
            self.drop(id);
        }
        if let Some(lsn) = read {
            self.has_read(lsn, c.said_at);
        }
    }

    /// The machine has read this, and so all that was given before it. The answer at `at` shows that.
    fn has_read(&mut self, lsn: Lsn, at: Lsn) {
        self.answered = self.answered.max(lsn);
        self.loose.retain(|_, (after, read)| {
            let goes = lsn > *after && *read;
            if lsn > *after {
                (*after, *read) = (at, true);
            }
            !goes
        });
        self.loose.extend(self.given.extract_if(.., |_, g| g.heard && g.last < lsn).map(|(id, _)| (id, (at, true))));
    }

    /// Nobody waits for an answer to it any more.
    pub fn drop(&mut self, id: Id) {
        self.given.remove(&id);
        self.loose.remove(&id);
    }

    pub fn waits_for(&self, id: Id) -> bool {
        self.given.get(&id).is_some_and(|g| g.asked && !g.heard && !g.late)
    }

    /// Says whether somebody is late now who was not before.
    pub fn tick(&mut self, now: u64) -> bool {
        let before = self.given.len();
        self.loose.extend(self.given.extract_if(.., |_, g| g.heard && g.until <= now).map(|(id, g)| (id, (g.last, false))));
        let mut any = self.given.len() < before;
        for g in self.given.values_mut().filter(|g| !g.late && g.until <= now) {
            (g.late, any) = (true, true);
        }
        self.given.retain(|_, g| g.asked || !g.late);
        any
    }

    pub fn next_tick(&self) -> Option<u64> {
        self.given.values().filter(|g| !g.late).map(|g| g.until).min()
    }

    /// Those that asked for something and have no answer, whether or not anybody still waits for that.
    pub fn unanswered(&self) -> impl Iterator<Item = Id> {
        self.given.iter().filter(|(_, g)| g.asked && !g.heard).map(|(id, _)| *id)
    }

    /// Takes a request back from the log on disk.
    pub fn recall(&mut self, id: Id, c: &mut Conn, lsn: Lsn) {
        if let Some(g) = self.given.get_mut(&id) {
            (g.last, c.in_parts) = (lsn, true);
            return;
        }
        let (asked, more, proves) = (true, true, false);
        let (since, until, heard, alone, late, passed) = (0, 0, false, false, false, false);
        self.given.insert(id, Given { first: lsn, last: lsn, since, until, asked, more, heard, alone, proves, late, passed });
    }

    /// That was all of the log, up to `end`. What was read by then is not known. So nobody speaks beside others before
    /// that is shown by requests that come from now on.
    pub fn recalled(&mut self, clients: impl Iterator<Item = Id>, end: Lsn) {
        (self.loose, self.answered) = (clients.map(|id| (id, (end, false))).collect(), 0);
    }

    /// So much time went by in which these could not get on.
    pub fn stand_still(&mut self, passed: u64, these: impl Fn(Id) -> bool) {
        for (_, g) in self.given.iter_mut().filter(|(id, _)| these(**id)) {
            (g.since, g.until) = (g.since + passed, g.until + passed);
        }
    }

    /// While there was no machine, no time went by for them.
    pub fn restart(&mut self, now: u64, until: u64) {
        for g in self.given.values_mut() {
            (g.since, g.until, g.late, g.passed) = (now, if g.heard { now + SETTLED_MS } else { until }, false, false);
        }
    }
}
