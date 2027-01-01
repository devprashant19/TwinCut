//! The sockets of the second machine. It has the connections of the first one and another address: its own kernel
//! puts that on whatever it sends to the gate, see [`crate::mask`].
//!
//! What it does counts at once. If it is the first machine's doing as well, it does not matter how it came about, and
//! if not, the second machine is given up. Before it takes over it is looked at like any other copy.

use super::*;

/// One that is no further behind than this can take over at any moment.
const IN_STEP_MS: u64 = 500;

/// How long a connection to it may take before it is tried again.
const DOOR: Duration = Duration::from_millis(200);

pub(super) struct Beside {
    pub(super) at: Ipv4Addr,
    /// Until its kernel has said how far each connection is.
    probing: Option<Probing>,
    near: HashMap<Id, Sock>,
    ends: HashMap<Id, Ends>,
    pulse: Pulse,
    /// It has answered at all.
    up: bool,
    closing: HashSet<Id>,
    breaking: HashSet<Id>,
    queue: VecDeque<Id>,
    doors: HashMap<u16, (Id, Instant)>,
    /// Calls to a service that the first machine has not made yet.
    strangers: Vec<(u16, OwnedFd, Ends)>,
    /// Those that are not read from until the first machine has caught up with them.
    ahead: HashSet<Id>,
}

impl Gate {
    /// There will be a copy at this address. It has connections that have no sockets here, and would hear resets.
    pub(super) fn expect(&mut self, at: Ipv4Addr) -> Result<(), String> {
        // That one is gone or about to go. If this was noticed only later, the new one's protection would end with it.
        self.leave_second("another one takes its place");
        self.guard(at).and_then(|()| self.turn_deaf(Some(at))).map_err(|e| e.to_string())
    }

    fn turn_deaf(&mut self, to: Option<Ipv4Addr>) -> std::io::Result<()> {
        self.deaf_to = to;
        (0..self.service_listeners.len()).try_for_each(|i| self.sift_listener(i))
    }

    /// A copy from `point` runs at this address, and does from now on what the machine does.
    pub(super) fn follow(&mut self, point: String, at: Ipv4Addr) -> Result<(), String> {
        if self.core.state != State::Live || self.suspect.is_some() {
            return Err("the machine is not live".into());
        }
        if at == self.machine {
            return Err(format!("{at} is the machine itself"));
        }
        let words = |e: std::io::Error| e.to_string();
        self.expect(at)?;
        let ask = self.core.may_hold(&point)?;
        let ends = self.ends_at.get(&point).cloned().unwrap_or_default();
        let probing = Probing::new(point, false, ask, moved(ends, at), self.now(), None).map_err(words)?;
        self.poll.watch(probing.prober.fd(), PROBE_2, libc::EPOLLIN).map_err(words)?;
        let mut pulse = Pulse::new(at, &self.config.ports(), None).map_err(words)?;
        if let Some(by) = self.pulse.known() {
            pulse.recognise(by);
        }
        self.poll.watch(pulse.fd(), PULSE_2, libc::EPOLLIN).map_err(words)?;
        self.beside = Some(Beside {
            at,
            probing: Some(probing),
            near: HashMap::new(),
            ends: HashMap::new(),
            pulse,
            up: false,
            closing: HashSet::new(),
            breaking: HashSet::new(),
            queue: VecDeque::new(),
            doors: HashMap::new(),
            strangers: Vec::new(),
            ahead: HashSet::new(),
        });
        self.beside_why = None;
        Ok(())
    }

    pub(super) fn leave_second(&mut self, why: &str) {
        if self.beside.is_some() {
            self.core.leave_second(why);
            self.let_second_go(why);
        }
    }

    /// Without a word on the wire. Whoever takes care of the machines removes it.
    fn let_second_go(&mut self, why: &str) {
        if let Some(b) = self.beside.take() {
            b.near.into_values().for_each(|s| sys::vanish(s.fd));
            b.strangers.into_iter().for_each(|(_, fd, _)| sys::vanish(fd));
            self.beside_why = Some(why.into());
            self.pulse.hurry(false);
            let _ = self.turn_deaf(None);
            self.unguard();
        }
    }

    /// Makes the second machine the one that counts. The first one is lost by then.
    pub(super) fn take_over(&mut self) -> Result<(), String> {
        if self.beside.as_ref().is_none_or(|b| b.probing.is_some()) {
            return Err("there is no second machine that keeps up".into());
        }
        if let Err(why) = self.let_none_stand().and_then(|()| self.core.take_over()) {
            self.let_second_go(&why);
            return Err(why);
        }
        let mut b = self.beside.take().expect("just seen");
        self.machine = b.at;
        self.core.conns.keys().for_each(|id| _ = self.ends.remove(id));
        self.ends.extend(b.ends);
        self.write_ends()?;
        self.pulse = b.pulse;
        self.pulse.hurry(false);
        self.look_at_copy();
        self.poll.watch(self.pulse.fd(), PULSE, libc::EPOLLIN).map_err(|e| e.to_string())?;
        b.strangers.into_iter().for_each(|(_, fd, _)| sys::reset_on_close(fd.as_raw_fd()));
        // Whoever was at the door knocks again.
        let mut waits: Vec<Id> = b.queue.into_iter().chain(b.doors.values().map(|(id, _)| *id)).collect();
        waits.sort_unstable();
        waits.iter().for_each(|id| _ = b.near.remove(id));
        for (id, s) in b.near {
            if self.core.conns.contains_key(&id) {
                self.near.insert(id, s);
                self.watch_near(id);
            } else {
                sys::vanish(s.fd);
            }
        }
        (self.closing, self.breaking) = (b.closing, b.breaking);
        for id in waits {
            self.do_one(Action::ConnectNear(id));
        }
        self.failed = None;
        (self.times.asked, self.times.answered) = (self.now(), self.now());
        self.unguard();
        self.core.go_on();
        b.ahead.into_iter().for_each(|id| self.pace_near(id));
        Ok(())
    }

    /// From now on nobody is let in with anything new, until the second machine is even with this one.
    pub(super) fn make_way(&mut self, within: u64) -> Result<(), String> {
        if self.core.state != State::Live || self.suspect.is_some() {
            return Err("the machine is not live".into());
        }
        if self.beside.as_ref().is_none_or(|b| b.probing.is_some()) {
            return Err("there is no second machine that keeps up".into());
        }
        if let Some(late) = self.core.following().map(|f| f.late).filter(|late| *late >= IN_STEP_MS) {
            return Err(format!("the second machine is {late} ms behind"));
        }
        self.changing = Some((self.now(), self.now() + within));
        self.core.hurry(true);
        Ok(())
    }

    /// Gives the second machine the place of the first one as soon as it is even with it. Until then the first one is the
    /// machine, and it stays that if the second one says anything else.
    pub(super) fn change_over(&mut self) -> std::io::Result<()> {
        let Some((began, until)) = self.changing else { return Ok(()) };
        // What the first one says is read first, so nothing of it is left that nobody compared.
        for id in self.near.keys().copied().collect::<Vec<_>>() {
            while self.near.get(&id).is_some_and(|s| s.reading && !s.paused && !s.connecting) && self.read_near(id) {}
        }
        self.carry_out()?;
        let lives = self.core.state == State::Live && self.suspect.is_none();
        let even = lives && self.core.is_even() && self.beside.as_ref().is_some_and(|b| b.strangers.is_empty());
        if lives && self.beside.is_some() && !even && self.now() < until {
            return Ok(());
        }
        self.changing = None;
        self.core.hurry(false);
        if lives && !even {
            self.leave_second(&format!("it was not even with the machine within {} ms", until - began));
        }
        let Some(point) = self.core.following().map(|f| f.point).filter(|_| even) else { return Ok(()) };
        self.core.made_way();
        self.clear_near();
        self.times.lost = began;
        // With that all sockets of the first machine are gone.
        self.carry_out()?;
        if self.take_over().is_ok() {
            self.core.forget_after(&point);
            self.tidy()?;
        }
        Ok(())
    }

    /// The first machine says nothing any more, while the second one is in step and answers.
    pub(super) fn second_outlives(&self) -> bool {
        let in_step = self.core.following().is_some_and(|f| f.late < IN_STEP_MS);
        in_step && self.beside.as_ref().is_some_and(|b| self.pulse.is_silent_beside(&b.pulse))
    }

    /// For `status`.
    pub(super) fn second_status(&self) -> String {
        let Some(b) = &self.beside else {
            let why = self.beside_why.as_ref().map_or("null".into(), |w| control::quote(w));
            return format!("null,\"second_why\":{why}");
        };
        let at = control::quote(&b.at.to_string());
        let (point, state) = match (&b.probing, self.core.following()) {
            (None, Some(f)) => {
                let behind = self.core.end().saturating_sub(f.cursor);
                (f.point, format!("\"state\":\"following\",\"behind\":{behind},\"late\":{},\"compared\":{}", f.late, f.compared))
            }
            (p, _) => (p.as_ref().map_or(String::new(), |p| p.point.clone()), "\"state\":\"asked\"".into()),
        };
        format!("{{\"at\":{at},\"point\":{},{state}}},\"second_why\":null", control::quote(&point))
    }

    // --- Events ---

    pub(super) fn second_event(&mut self, token: u64, what: i32) {
        let id = token & !KIND;
        match token & KIND {
            PROBE_2 => _ = self.beside.as_mut().and_then(|b| b.probing.as_mut()).map(|p| p.hear(&self.core)),
            PULSE_2 => self.feel_second(),
            _ => self.second_near_event(id, what),
        }
    }

    fn feel_second(&mut self) {
        let Some(b) = &mut self.beside else { return };
        while let Some((_, verdict)) = b.pulse.hear() {
            match verdict {
                Verdict::Same => b.up = true,
                Verdict::Closed(_) if !b.up => {}
                Verdict::Another | Verdict::Closed(_) => {
                    return self.leave_second("the second machine started again, or nothing listens on one of its ports");
                }
            }
        }
    }

    fn second_near_event(&mut self, id: Id, what: i32) {
        let Some(s) = self.beside.as_mut().and_then(|b| b.near.get_mut(&id)) else { return };
        let fd = s.fd.as_raw_fd();
        let over = libc::EPOLLERR | libc::EPOLLHUP;
        if s.connecting {
            if what & (libc::EPOLLOUT | over) == 0 {
                return;
            }
            s.connecting = false;
            match sys::take_error(fd).map_or_else(|| sys::ends(fd), Err) {
                Ok(ends) => {
                    self.beside.as_mut().expect("just seen").ends.insert(id, ends);
                    self.core.second_connected(id);
                    self.second_lets_in(id);
                }
                // It is tried again.
                Err(_) => _ = self.beside.as_mut().and_then(|b| b.near.remove(&id)),
            }
            return self.watch_second(id);
        }
        if what & libc::EPOLLOUT != 0 {
            s.flush();
        }
        if s.ended && what & over == libc::EPOLLHUP {
            return self.poll.forget(fd);
        }
        if what & (libc::EPOLLIN | over) != 0 {
            self.read_second(id);
        }
        self.watch_second(id);
    }

    fn read_second(&mut self, id: Id) {
        let Some(s) = self.beside.as_mut().and_then(|b| b.near.get_mut(&id)) else { return };
        match sys::read(s.fd.as_raw_fd(), &mut self.buffer) {
            Ok(0) => {
                s.reading = false;
                if !std::mem::replace(&mut s.ended, true) {
                    self.core.second_ended(id);
                }
            }
            Ok(n) => self.core.second_bytes(id, &self.buffer[..n]),
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {}
            Err(_) => {
                if let Some(b) = &mut self.beside {
                    b.near.remove(&id);
                    b.closing.remove(&id);
                }
                self.core.second_broke(id);
                self.second_lets_in(id);
            }
        }
        self.pace_second(id);
    }

    /// It may not run far ahead of the first machine.
    fn pace_second(&mut self, id: Id) {
        let ahead = self.core.second_ahead(id);
        let Some(b) = &mut self.beside else { return };
        let Some(s) = b.near.get_mut(&id) else {
            b.ahead.remove(&id);
            return;
        };
        if s.is_turned_by(ahead) {
            _ = if s.paused { b.ahead.insert(id) } else { b.ahead.remove(&id) };
            self.watch_second(id);
        }
    }

    fn watch_second(&self, id: Id) {
        if let Some(s) = self.beside.as_ref().and_then(|b| b.near.get(&id)) {
            let _ = self.poll.watch(s.fd.as_raw_fd(), NEAR_2 | id, s.events());
        }
    }

    /// It calls a service. The first machine did, or will soon.
    pub(super) fn second_calls(&mut self, port: u16, fd: OwnedFd) {
        if let (Some(b), Ok(ends)) = (&mut self.beside, sys::ends(fd.as_raw_fd())) {
            b.strangers.push((port, fd, ends));
            self.know_strangers();
        }
    }

    fn know_strangers(&mut self) {
        let mut i = 0;
        while let Some((port, ..)) = self.beside.as_ref().and_then(|b| b.strangers.get(i)) {
            let known = self.core.second_opened(*port);
            let Some(b) = &mut self.beside else { return };
            let Some(id) = known else {
                i += 1;
                continue;
            };
            let (_, fd, ends) = b.strangers.remove(i);
            b.ends.insert(id, ends);
            b.near.insert(id, Sock::new(fd, false));
            self.watch_second(id);
        }
    }

    // --- What it is told ---

    /// Everything that is due for the second machine. Says when to look again.
    pub(super) fn tend_second(&mut self) -> Option<Duration> {
        self.beside.as_ref()?;
        let now = self.now();
        let b = self.beside.as_mut().expect("just seen");
        b.pulse.beat();
        if b.pulse.is_silent() {
            self.leave_second("the second machine does not answer");
            return None;
        }
        let mut wait = b.pulse.wait() + Duration::from_millis(1);
        if let Some(p) = &mut b.probing {
            if !p.is_over(&self.core, now, self.config.probe_timeout) {
                return Some(wait.min(Duration::from_millis(20)));
            }
            let p = b.probing.take().expect("just seen");
            if let Err(why) = self.join_second(p) {
                self.core.leave_second(why.as_str());
                self.let_second_go(&why);
                return None;
            }
        }
        self.know_strangers();
        self.serve_second();
        let b = self.beside.as_mut()?;
        if !b.closing.is_empty() || !b.breaking.is_empty() {
            wait = wait.min(Duration::from_millis(2));
        }
        for at in b.doors.values().map(|(_, since)| *since + DOOR) {
            wait = wait.min(at.saturating_duration_since(Instant::now()) + Duration::from_millis(1));
        }
        Some(wait)
    }

    fn join_second(&mut self, p: Probing) -> Result<(), String> {
        self.core.follow(&p.point, &p.answers)?;
        let b = self.beside.as_mut().expect("it was asked");
        b.ends = p.ends;
        let mut up = Vec::new();
        for (id, sent, written, ended) in self.core.second_holds() {
            let ends = b.ends.get(&id).ok_or(format!("connection {id} has no ends"))?;
            let window = p.windows.get(&id).copied().unwrap_or(1024);
            let fd = sys::rebuild(ends, sent, written, window).map_err(|e| format!("connection {id} could not be built again: {e}"))?;
            b.near.insert(id, Sock { end_known: ended, ..Sock::new(fd, false) });
            up.push(id);
        }
        up.into_iter().for_each(|id| self.watch_second(id));
        self.turn_deaf(None).map_err(|e| e.to_string())?;
        self.pulse.hurry(true);
        self.beside.as_mut().expect("it was asked").pulse.hurry(true);
        self.core.go_on_beside();
        Ok(())
    }

    /// Carries out what the core decided for it, and lets go of it if the core did.
    pub(super) fn serve_second(&mut self) {
        loop {
            if self.core.following().is_none() {
                if self.beside.as_ref().is_some_and(|b| b.probing.is_none()) {
                    let why = self.core.second_why().unwrap_or("it was given up").to_owned();
                    self.let_second_go(&why);
                }
                return;
            }
            self.finish_second();
            let actions = self.core.take_second_actions();
            if actions.is_empty() {
                // The first machine may have said by now what the second one said before it.
                let ahead: Vec<Id> = self.beside.iter().flat_map(|b| &b.ahead).copied().collect();
                ahead.into_iter().for_each(|id| self.pace_second(id));
                return self.open_doors();
            }
            for a in actions {
                self.do_for_second(a);
            }
        }
    }

    fn do_for_second(&mut self, action: Action) {
        let Some(b) = &mut self.beside else { return };
        match action {
            Action::ConnectNear(id) => b.queue.push_back(id),
            Action::SendNear(id, bytes) => {
                if let Some(s) = b.near.get_mut(&id) {
                    s.out.extend(bytes);
                    s.flush();
                    self.watch_second(id);
                }
            }
            Action::EndNear(id) => {
                if let Some(s) = b.near.get_mut(&id) {
                    s.end_after = true;
                    s.flush();
                }
            }
            Action::CloseNear(id) => _ = b.closing.insert(id),
            Action::ResetNear(id) => {
                b.queue.retain(|waits| *waits != id);
                b.doors.retain(|_, (at, _)| *at != id);
                b.breaking.insert(id);
            }
            _ => unreachable!("the second machine has only a near side"),
        }
    }

    /// One at a time at each port, so that it accepts them in the same order as the first machine did.
    fn open_doors(&mut self) {
        let Some(b) = &mut self.beside else { return };
        let late = |(_, since): &(Id, Instant)| since.elapsed() > DOOR;
        let mut knock: Vec<(u16, Id)> = b.doors.iter().filter(|(_, d)| late(d)).map(|(port, (id, _))| (*port, *id)).collect();
        let mut i = 0;
        while let Some(id) = b.queue.get(i).copied() {
            match self.core.conns.get(&id).map(|c| c.port) {
                Some(port) if b.doors.contains_key(&port) || knock.iter().any(|(at, _)| *at == port) => i += 1,
                Some(port) => {
                    b.queue.remove(i);
                    knock.push((port, id));
                }
                None => _ = b.queue.remove(i),
            }
        }
        for (port, id) in knock {
            b.doors.insert(port, (id, Instant::now()));
            b.near.remove(&id);
            if let Ok(fd) = sys::connect(Addr { ip: b.at, port }, true, None) {
                b.near.insert(id, Sock::new(fd, true));
            }
        }
        b.doors.values().for_each(|(id, _)| {
            if let Some(s) = b.near.get(id).filter(|s| s.connecting) {
                let _ = self.poll.watch(s.fd.as_raw_fd(), NEAR_2 | *id, s.events());
            }
        });
    }

    fn second_lets_in(&mut self, id: Id) {
        if let Some(b) = &mut self.beside {
            b.doors.retain(|_, (at, _)| *at != id);
        }
    }

    fn finish_second(&mut self) {
        let Some(b) = &mut self.beside else { return };
        let sent = |s: &Sock| s.connecting || (s.out.is_empty() && sys::unsent(s.fd.as_raw_fd()) == 0);
        for id in b.breaking.iter().filter(|id| b.near.get(id).is_none_or(sent)).copied().collect::<Vec<_>>() {
            b.breaking.remove(&id);
            if let Some(s) = b.near.remove(&id) {
                sys::reset_on_close(s.fd.as_raw_fd());
            }
        }
        let heard = |s: &Sock| s.out.is_empty() && (s.end_known || sys::unacknowledged(s.fd.as_raw_fd()) == 0);
        for id in b.closing.iter().filter(|id| b.near.get(id).is_none_or(heard)).copied().collect::<Vec<_>>() {
            b.closing.remove(&id);
            if let Some(s) = b.near.remove(&id) {
                sys::vanish(s.fd);
            }
            self.core.second_closed(id);
        }
    }
}

/// The same connections, with the machine at this address.
pub(super) fn moved(mut ends: HashMap<Id, Ends>, at: Ipv4Addr) -> HashMap<Id, Ends> {
    ends.values_mut().for_each(|e| e.them.ip = at);
    ends
}
