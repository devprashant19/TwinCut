//! A second machine that does everything again while the first one lives.
//!
//! It begins as a copy from a point and is fed from the same log. It gets a request only once the first machine has
//! answered it or outlived it, so one that is deadly kills the first machine alone. Every byte it says is compared
//! with what the first one said. When that one is lost, the second has nearly everything behind it, takes its place,
//! and [`Core::advance`] does the rest as after any loss.
//!
//! Nothing depends on it. Whatever does not fit, it is given up, and the points are still there. And a second machine
//! that says something else is good to know of: a copy from that point would have been refused as well.

use super::*;

/// What takes the place of `AT_ONCE_MS` while clients wait for the second machine to get even.
const HURRIED_MS: u64 = 50;

/// How far the second machine is with one connection.
#[derive(Clone, Debug, Default)]
struct Track {
    near: Near,
    fed: u64,
    /// So much of what it said was compared.
    written: u64,
    in_end_sent: bool,
    out_end_seen: bool,
    /// It broke it off, and the first machine had not yet.
    broke: bool,
    /// What it said before the first machine did.
    early: Vec<u8>,
}

pub(super) struct Second {
    point: String,
    tracks: BTreeMap<Id, Track>,
    pub(super) cursor: Lsn,
    /// When it last got on, or had nothing to do.
    pub(super) progress: u64,
    compared: u64,
    actions: Vec<Action>,
}

/// How the second machine is doing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Following {
    pub point: String,
    pub cursor: Lsn,
    /// How old the oldest thing is that it has not done yet, in milliseconds.
    pub late: u64,
    pub compared: u64,
}

impl Core {
    /// The copy from `point` has answered, and does everything after that point again from now on.
    pub fn follow(&mut self, point: &str, answers: &BTreeMap<Id, Answer>) -> Result<(), String> {
        if self.state != State::Live {
            return Err("the machine is not live".into());
        }
        let next = self.places(point, answers)?;
        let low = self.points.iter().find(|p| p.name == point).expect("checked by places").low;
        // It never says again what the first machine had said by then, also where nobody has read that yet.
        let written = |id: &Id, p: &Place| match answers.get(id) {
            Some(Answer::Holds { written, .. }) if p.near == Near::Up && self.conns[id].out_end.is_none() => *written,
            _ => p.written,
        };
        let track = |id: &Id, p: Place| Track {
            near: p.near,
            fed: p.fed,
            written: written(id, &p),
            in_end_sent: p.in_end,
            out_end_seen: p.ended,
            ..Track::default()
        };
        let tracks = next.into_iter().map(|(id, p)| (id, track(&id, p))).collect();
        self.second_why = None;
        self.second = Some(Second { point: point.into(), tracks, cursor: low, progress: self.now, compared: 0, actions: Vec::new() });
        Ok(())
    }

    /// Those it holds from the start, each with what it was fed, with one more for an end, and what it has said.
    pub fn second_holds(&self) -> Vec<(Id, u64, u64, bool)> {
        let up = self.second.iter().flat_map(|s| &s.tracks).filter(|(_, t)| t.near == Near::Up);
        up.map(|(id, t)| (*id, t.fed + u64::from(t.in_end_sent), t.written, t.in_end_sent)).collect()
    }

    pub fn following(&self) -> Option<Following> {
        let s = self.second.as_ref()?;
        let late = self.log.get((s.cursor - self.first) as usize).map_or(0, |r| self.now.saturating_sub(r.at));
        Some(Following { point: s.point.clone(), cursor: s.cursor, late, compared: s.compared })
    }

    /// Why the last one was given up.
    pub fn second_why(&self) -> Option<&str> {
        self.second_why.as_deref()
    }

    pub fn take_second_actions(&mut self) -> Vec<Action> {
        self.second.as_mut().map_or(Vec::new(), |s| std::mem::take(&mut s.actions))
    }

    /// The second machine is no use any more.
    pub fn leave_second(&mut self, why: impl Into<String>) {
        if self.second.take().is_some() {
            self.second_why = Some(why.into());
            self.trim();
        }
    }

    /// It gets what is due once its sockets are there.
    pub fn go_on_beside(&mut self) {
        self.second_advance();
    }

    // --- What happened on its side ---

    pub fn second_connected(&mut self, id: Id) {
        if let Some(t) = self.track(id).filter(|t| t.near == Near::Connecting) {
            t.near = Near::Up;
        }
        self.second_advance();
    }

    /// It opened a connection to a service. Says which one of the first machine's that is, if that one was there already.
    pub fn second_opened(&mut self, port: u16) -> Option<Id> {
        let s = self.second.as_mut()?;
        let missing = |id: &Id| s.tracks.get(id).is_none_or(|t| t.near == Near::None);
        let id = self.conns.iter().find(|(id, c)| c.side == Side::Service && c.port == port && missing(id)).map(|(id, _)| *id)?;
        s.tracks.entry(id).or_default().near = Near::Up;
        self.second_advance();
        Some(id)
    }

    pub fn second_bytes(&mut self, id: Id, bytes: &[u8]) {
        if let Some(t) = self.track(id).filter(|t| t.near == Near::Up) {
            t.early.extend(bytes);
            if let Err(why) = self.compare_second(id) {
                return self.leave_second(why);
            }
            self.second_advance();
        }
    }

    pub fn second_ended(&mut self, id: Id) {
        let end = self.conns.get(&id).map_or(0, |c| c.output.end());
        let Some(t) = self.track(id).filter(|t| t.near == Near::Up && !t.out_end_seen) else { return };
        t.out_end_seen = true;
        let said = t.written + t.early.len() as u64;
        if said < end {
            return self.leave_second(format!("connection {id}: the second machine ended it after {said} bytes, the first after {end}"));
        }
        self.second_advance();
    }

    pub fn second_broke(&mut self, id: Id) {
        let Some(c) = self.conns.get(&id) else { return };
        let (end, over, input) = (c.output.end(), c.reset.is_some(), c.input.end());
        let Some(t) = self.track(id).filter(|t| matches!(t.near, Near::Up | Near::Connecting)) else { return };
        let said = t.written + t.early.len() as u64;
        if said < end || (!over && t.fed < input) {
            return self.leave_second(format!("connection {id}: the second machine broke it off, and the first did not"));
        }
        (t.near, t.broke) = (Near::Gone, !over);
        self.second_advance();
    }

    /// It has acknowledged everything on a connection that ended both ways.
    pub fn second_closed(&mut self, id: Id) {
        if let Some(t) = self.track(id).filter(|t| t.near == Near::Up) {
            t.near = Near::Gone;
        }
        self.second_advance();
    }

    /// How much it said here before the first machine did.
    pub fn second_ahead(&self, id: Id) -> usize {
        self.second.as_ref().and_then(|s| s.tracks.get(&id)).map_or(0, |t| t.early.len())
    }

    // --- Taking over ---

    /// The first machine lives and is to make way, so the second one does not wait long to see whether it outlives a request.
    pub fn hurry(&mut self, yes: bool) {
        self.hurried = yes;
    }

    /// The second machine has done all that the first one has, and every byte that one said was compared.
    pub fn is_even(&self) -> bool {
        let ahead = |(id, t): (&Id, &Track)| self.conns.get(id).is_some_and(|c| t.written > c.output.end());
        self.second.as_ref().is_some_and(|s| s.cursor == self.end() && !s.tracks.iter().any(ahead))
    }

    /// The first machine has made way. It did not die of anything that it was asked.
    pub fn made_way(&mut self) {
        self.let_go();
    }

    /// Lets go of all points that are newer than this one.
    pub fn forget_after(&mut self, name: &str) {
        let newer = self.points.iter().skip_while(|p| p.name != name).skip(1).map(|p| p.name.clone()).collect::<Vec<_>>();
        newer.iter().for_each(|name| _ = self.forget(name));
    }

    /// The first machine is lost, and the second one is the machine from now on. It is brought up to date like any copy.
    pub fn take_over(&mut self) -> Result<(), String> {
        if self.state != State::Lost {
            return Err("the machine was not reported lost".into());
        }
        // It may have said some of it before the first machine did, and is not asked for that again.
        let ids: Vec<Id> = self.second.iter().flat_map(|s| s.tracks.keys().copied()).collect();
        if let Some(why) = ids.into_iter().find_map(|id| self.compare_second(id).err()) {
            self.second = None;
            return Err(why);
        }
        let mut s = self.second.take().ok_or("there is no second machine")?;
        if self.trial.is_some() {
            return Err("the second machine knows the request that is left out".into());
        }
        // Closed for the first machine, and all but closed for this one.
        s.tracks.retain(|id, t| self.conns.contains_key(id) || !(t.in_end_sent && t.out_end_seen));
        let unknown = s.tracks.iter().find(|(id, t)| !self.conns.contains_key(id) && matches!(t.near, Near::Up | Near::Connecting));
        if let Some((id, _)) = unknown {
            return Err(format!("the second machine has connection {id}, and nobody else has"));
        }
        // Where the client broke off, nobody is owed that.
        let unheard = |(id, t): &(&Id, &Track)| {
            t.near == Near::Up && self.conns.get(id).is_some_and(|c| c.output.end() < t.written && c.reset.is_none())
        };
        if let Some((id, _)) = s.tracks.iter().find(unheard) {
            return Err(format!("connection {id}: what the first machine said last is lost, and the second one never says it again"));
        }
        let mut next = BTreeMap::new();
        for (id, c) in &self.conns {
            let t = s.tracks.get(id).cloned().unwrap_or_default();
            next.insert(
                *id,
                Place { near: t.near, fed: t.fed, written: t.written.min(c.output.end()), in_end: t.in_end_sent, ended: t.out_end_seen },
            );
        }
        self.take_back(&mut next);
        let gone = self.unsaid.iter().flat_map(|b| &b.records).map(|(lsn, _)| *lsn).fold(Lsn::MAX, Lsn::min);
        if self.without(&s.point, gone).is_empty() {
            self.say_again();
            return Err("no point would be left, since each holds what this machine did not say".into());
        }
        for (id, p) in next {
            let t = s.tracks.remove(&id).unwrap_or_default();
            let c = self.conn(id);
            (c.near, c.fed, c.written, c.in_end_sent, c.out_end_seen) = (p.near, p.fed, p.written, p.in_end, p.ended);
            // What it said before the first machine did counts once all of the log is behind it.
            if p.near != Near::Gone || t.broke {
                c.written += t.early.len() as u64;
                (c.early, c.early_end) = (t.early, p.ended && c.out_end.is_none());
                c.early_reset = t.broke && c.reset.is_none();
            }
        }
        // It is no point itself: what waits for one still does.
        self.begin_replay(s.point, s.cursor, false, true);
        Ok(())
    }

    // --- Inside ---

    fn track(&mut self, id: Id) -> Option<&mut Track> {
        self.second.as_mut()?.tracks.get_mut(&id)
    }

    /// The first request that the machine may yet die of.
    fn deadly_from(&self) -> Lsn {
        let outlived = if self.hurried { HURRIED_MS } else { AT_ONCE_MS };
        self.asking.iter().find(|(_, at)| *at + outlived > self.now).map_or(Lsn::MAX, |(lsn, _)| *lsn)
    }

    /// Compares what the second machine said on this connection with what the first one did, as far as that goes.
    fn compare_second(&mut self, id: Id) -> Result<(), String> {
        let (Some(s), Some(c)) = (self.second.as_mut(), self.conns.get(&id)) else { return Ok(()) };
        let Some(t) = s.tracks.get_mut(&id) else { return Ok(()) };
        let n = (c.output.end().saturating_sub(t.written) as usize).min(t.early.len());
        compare(&self.excuses, c, t.written, &t.early, n).map_err(|why| format!("connection {id}, {why}"))?;
        t.written += n as u64;
        s.compared += n as u64;
        t.early.drain(..n);
        if !t.early.is_empty() && c.out_end.is_some() {
            return Err(format!("connection {id}: the first machine ended it after {} bytes, and the second goes on", c.output.end()));
        }
        Ok(())
    }

    /// Gives the second machine as much of the log as it may have.
    pub(super) fn second_advance(&mut self) {
        if self.state != State::Live {
            return;
        }
        let deadly = self.deadly_from();
        let Some(mut s) = self.second.take() else { return };
        let result = self.follow_on(&mut s, deadly);
        self.second = Some(s);
        if let Err(why) = result {
            self.leave_second(why);
        }
    }

    fn follow_on(&mut self, s: &mut Second, deadly: Lsn) -> Result<(), String> {
        loop {
            let Some(r) = self.log.get((s.cursor - self.first) as usize).copied() else {
                s.progress = self.now;
                break;
            };
            let Some(c) = self.conns.get(&r.id).filter(|_| r.kind != Kind::Void) else {
                s.cursor += 1;
                continue;
            };
            let t = s.tracks.entry(r.id).or_default();
            match r.kind {
                Kind::Out { .. } | Kind::OutEnd if t.broke => {
                    return Err(format!("connection {}: the second machine broke it off, and the first goes on", r.id));
                }
                _ if t.near == Near::Gone => {}
                Kind::Open => match (c.side, t.near) {
                    (Side::Client, Near::None) => {
                        t.near = Near::Connecting;
                        s.actions.push(Action::ConnectNear(r.id));
                    }
                    (Side::Service, Near::None) => break,
                    _ => {}
                },
                Kind::In { to, .. } if t.fed < to => {
                    if s.cursor >= deadly {
                        s.progress = self.now;
                        break;
                    }
                    if t.near != Near::Up {
                        break;
                    }
                    s.actions.push(Action::SendNear(r.id, c.input.copy(t.fed, to)));
                    t.fed = to;
                }
                Kind::Out { to, .. } if t.written < to => {
                    if t.early.is_empty() && t.out_end_seen {
                        return Err(format!(
                            "connection {}: the second machine ended it after {} bytes, and the first goes on",
                            r.id, t.written
                        ));
                    }
                    if t.early.is_empty() {
                        break;
                    }
                    let n = (to - t.written).min(t.early.len() as u64) as usize;
                    compare(&self.excuses, c, t.written, &t.early, n).map_err(|why| format!("connection {}, {why}", r.id))?;
                    t.written += n as u64;
                    s.compared += n as u64;
                    t.early.drain(..n);
                    if t.written < to {
                        break;
                    }
                }
                Kind::InEnd if !t.in_end_sent => {
                    if t.near != Near::Up {
                        break;
                    }
                    t.in_end_sent = true;
                    s.actions.push(Action::EndNear(r.id));
                }
                Kind::OutEnd if !t.early.is_empty() => {
                    return Err(format!(
                        "connection {}: the first machine ended it after {} bytes, and the second goes on",
                        r.id, t.written
                    ));
                }
                Kind::OutEnd if !t.out_end_seen => break,
                Kind::Reset | Kind::Break => {
                    s.actions.push(Action::ResetNear(r.id));
                    (t.near, t.broke) = (Near::Gone, false);
                    t.early.clear();
                }
                Kind::Unsaid { .. } => return Err("what the machine said there is known to a newer point only".into()),
                _ => {}
            }
            s.cursor += 1;
            s.progress = self.now;
            if matches!(r.kind, Kind::InEnd | Kind::OutEnd) && t.near == Near::Up && t.in_end_sent && t.out_end_seen {
                s.actions.push(Action::CloseNear(r.id));
            }
        }
        if self.now > s.progress + self.stall {
            let r = self.log.get((s.cursor - self.first) as usize).expect("it waits for something");
            return Err(format!("the second machine said nothing for {} ms at connection {}, {:?}", self.stall, r.id, r.kind));
        }
        // Those that nobody has any more.
        s.tracks.retain(|id, t| t.near != Near::Gone || self.conns.contains_key(id));
        Ok(())
    }
}
