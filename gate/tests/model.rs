//! The core against a simulated world: a small server with shared state, clients, a payment service,
//! captures at any moment, and deaths at any moment. Every run is one seed.
//!
//! The world keeps its own books. A client accepts an answer only if it is the next one it is owed,
//! and at the end the answers of all clients together must be what one server, asked each question
//! once, would have said.
//!
//! The gate dies at any moment as well, between any two of its deeds. What it wrote down is there for the next one,
//! and the connections of the clients are open still.
//!
//! There is a second world, in which every answer and every call to the service carries a number that no
//! copy says again. There the clients and the service have to hold what the machine remembers.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use twincut_gate::core::*;
use twincut_gate::journal::Entry;
use twincut_gate::sys::{Addr, Ends};

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        (self.next() >> 11) % n
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }
}

/// The machine's end of one connection, with what TCP would remember of it.
#[derive(Clone, Default)]
struct Socket {
    read: u64,
    unread: VecDeque<u8>,
    line: Vec<u8>,
    written: u64,
    unsent: VecDeque<u8>,
    heard_end: bool,
    ended: bool,
    /// Its end is on the wire, and its kernel counts that as well.
    end_sent: bool,
    /// Its kernel forgot it. What came in before that can still be read.
    broken: bool,
    /// How many answers it gave, or how many calls it made.
    said: u32,
}

impl Socket {
    /// What its kernel says it will say next: after the bytes, and one more for the end.
    fn stands_at(&self) -> u64 {
        self.written + u64::from(self.end_sent)
    }
}

/// Counts orders. `add` answers with the shared count; `pay` asks the service first; `quit` ends.
#[derive(Clone, Default)]
struct Machine {
    count: u64,
    sockets: BTreeMap<Id, Socket>,
    /// The connection to the service, and who waits for its answers, in order.
    service: Option<Id>,
    wants_service: bool,
    to_service: VecDeque<String>,
    payers: VecDeque<Id>,
    /// Makes this copy answer differently from now on.
    odd: bool,
    /// It handled a request that kills it.
    dead: bool,
    /// How many answers of each connection, and calls to the service, carry a number that no copy says again.
    random: u32,
    dice: u64,
    /// What it remembers to have told whom.
    told: BTreeSet<String>,
}

impl Machine {
    /// Says a line, and remembers it. It may end with a number that comes from nowhere.
    fn say(&mut self, id: Id, mut line: String) {
        let Some(s) = self.sockets.get_mut(&id) else { return };
        if s.said < self.random {
            self.dice += 1;
            line += &format!(" ~{}", self.dice);
        }
        s.said += 1;
        s.unsent.extend(format!("{line}\n").bytes());
        self.told.insert(line);
    }

    /// Handles one byte of one connection.
    fn step(&mut self, id: Id) {
        let Some(byte) = self.sockets.get_mut(&id).and_then(|s| s.unread.pop_front()) else {
            if self.sockets.get(&id).is_some_and(|s| s.broken) {
                self.sockets.remove(&id);
                return;
            }
            if let Some(s) = self.sockets.get_mut(&id).filter(|s| s.heard_end && !s.ended)
                && !self.payers.contains(&id)
            {
                s.ended = true;
            }
            return;
        };
        let s = self.sockets.get_mut(&id).unwrap();
        if byte != b'\n' {
            s.line.push(byte);
            return;
        }
        let line = String::from_utf8(std::mem::take(&mut s.line)).unwrap();
        if Some(id) == self.service {
            let payer = self.payers.pop_front().expect("an answer nobody asked for");
            self.count += 1;
            self.say(payer, format!("{line} {}", self.count));
        } else if let Some(order) = line.strip_prefix("pay ") {
            self.payers.push_back(id);
            self.to_service.push_back(format!("charge {order}"));
            self.wants_service = self.service.is_none();
        } else if line.starts_with("boom") {
            self.dead = true;
        } else if line.starts_with("wait") {
            // For something that never comes.
        } else if line == "quit" {
            s.unsent.extend(b"bye\n");
            s.ended = true;
        } else {
            self.count += 1 + u64::from(self.odd);
            self.say(id, format!("{line} {}", self.count));
        }
        self.pass_on();
    }

    fn pass_on(&mut self) {
        if let Some(id) = self.service.filter(|id| self.sockets.contains_key(id)) {
            std::mem::take(&mut self.to_service).into_iter().for_each(|line| self.say(id, line));
        }
    }
}

#[derive(Default)]
struct Client {
    to_ask: VecDeque<String>,
    asked: VecDeque<String>,
    outbox: VecDeque<u8>,
    inbox: Vec<u8>,
    numbers: Vec<u64>,
    heard: Vec<String>,
    /// What its socket at the gate counts: how much was taken from it, and written to it.
    taken: u64,
    given: u64,
    ready: bool,
    leaves: bool,
    left: bool,
    said_bye: bool,
    /// It broke off, and this many of its requests may have been counted without a word to anyone.
    broke: bool,
    owed: u64,
    /// It asked for something that never comes.
    waits: bool,
    /// Its connection broke while it waited for an answer, because the machine died of the question, or
    /// was killed twice before it answered.
    reset: bool,
}

/// A second machine, with its own wire and its own door.
#[derive(Default)]
struct Body {
    machine: Option<Machine>,
    wire: BTreeMap<Id, VecDeque<u8>>,
    wire_end: BTreeMap<Id, bool>,
    arrived: BTreeMap<Id, Vec<u8>>,
    door: VecDeque<Id>,
}

/// Longer than any request takes that is answered at all.
const PATIENCE: u64 = 1_000_000;

struct World {
    rng: Rng,
    turns: Turns,
    core: Core,
    machine: Option<Machine>,
    /// On the wire to the machine: bytes it has not yet acknowledged.
    wire: BTreeMap<Id, VecDeque<u8>>,
    wire_end: BTreeMap<Id, bool>,
    /// What the machine said and its kernel takes for delivered, while the gate has not read it.
    arrived: BTreeMap<Id, Vec<u8>>,
    /// Clients that the machine has yet to let in.
    door: VecDeque<Id>,
    clients: BTreeMap<Id, Client>,
    service_in: Vec<u8>,
    service_out: VecDeque<u8>,
    service: Option<Id>,
    service_taken: u64,
    service_given: u64,
    /// What was read and is not written down yet, so it is still in the socket.
    seen: Vec<(Id, usize)>,
    /// The gate dies after so many more deeds. At 0 it is dead, and the next one starts at the end of the step.
    dies_after: Option<u64>,
    gate_deaths: u64,
    /// The next one gives the turn back to whoever asked last, and that one waits for something that never comes.
    turn_is_back: bool,
    charges: Vec<String>,
    points: Vec<(String, Option<Machine>)>,
    copies: BTreeMap<String, Machine>,
    /// Where the machine was when the newest point was begun, and from whom nothing is taken until it is ready.
    stood: BTreeMap<Id, u64>,
    hushed: BTreeSet<Id>,
    now: u64,
    deaths: u64,
    cuts: u64,
    broke: u64,
    /// Requests that were taken out and killed nobody.
    innocent: u64,
    /// The machine has a request that it will not answer. Time goes by until the next one may ask.
    idle: bool,
    /// All that was written down so far, as a gate finds it that has to start again.
    disk: Vec<Entry>,
    reread: u64,
    given_up: u64,
    /// Clients ask before they were answered, and requests arrive in pieces.
    hasty: bool,
    calm: bool,
    /// How many of its answers the machine makes up, and copies that said another than what was heard.
    random: u32,
    dice: u64,
    refused: u64,
    /// Whether the machine that runs now is from the newest point.
    newest: bool,
    /// The machine that would take the place of the first. While `beside` is set, the two have changed places here,
    /// and all that happens to the machine happens to that one.
    second: Body,
    beside: bool,
    followed: u64,
    takeovers: u64,
    /// How often it was given up for what it said.
    differed: u64,
}

impl World {
    fn new(seed: u64, turns: Turns) -> Self {
        World {
            rng: Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1),
            turns,
            core: Core::new(turns),
            machine: Some(Machine::default()),
            wire: BTreeMap::new(),
            wire_end: BTreeMap::new(),
            arrived: BTreeMap::new(),
            door: VecDeque::new(),
            clients: BTreeMap::new(),
            service_in: Vec::new(),
            service_out: VecDeque::new(),
            service: None,
            service_taken: 0,
            service_given: 0,
            seen: Vec::new(),
            dies_after: None,
            gate_deaths: 0,
            turn_is_back: false,
            charges: Vec::new(),
            points: Vec::new(),
            copies: BTreeMap::new(),
            stood: BTreeMap::new(),
            hushed: BTreeSet::new(),
            now: 0,
            deaths: 0,
            cuts: 0,
            broke: 0,
            innocent: 0,
            idle: false,
            disk: Vec::new(),
            reread: 0,
            given_up: 0,
            hasty: turns != Turns::Strict { patience: PATIENCE },
            calm: false,
            random: 0,
            dice: 0,
            refused: 0,
            newest: true,
            second: Body::default(),
            beside: false,
            followed: 0,
            takeovers: 0,
            differed: 0,
        }
    }

    fn change_places(&mut self) {
        std::mem::swap(&mut self.machine, &mut self.second.machine);
        std::mem::swap(&mut self.wire, &mut self.second.wire);
        std::mem::swap(&mut self.wire_end, &mut self.second.wire_end);
        std::mem::swap(&mut self.arrived, &mut self.second.arrived);
        std::mem::swap(&mut self.door, &mut self.second.door);
        self.beside = !self.beside;
    }

    /// Does this to one of the two machines.
    fn with_one(&mut self, what: impl FnOnce(&mut Self)) {
        let second = self.second.machine.is_some() && self.rng.chance(50);
        if second {
            self.change_places();
        }
        what(self);
        if second {
            self.change_places();
        }
    }

    fn near_closed(&mut self, id: Id) {
        if self.beside { self.core.second_closed(id) } else { self.core.near_closed(id) }
    }

    /// The machine makes up a part of so many answers on each connection, and of all if that is none.
    fn make_up(&mut self, answers: Option<u32>) {
        self.core.covers = [6379, 9001].map(|port| Cover { port, answers }).into();
        self.random = answers.unwrap_or(u32::MAX);
        self.machine.as_mut().unwrap().random = self.random;
    }

    fn is_dead(&self) -> bool {
        self.dies_after == Some(0)
    }

    /// First the log, and only then is anything taken from a socket.
    fn write_down(&mut self) {
        let entries = self.core.take_entries();
        let seen = std::mem::take(&mut self.seen);
        if self.is_dead() {
            return;
        }
        self.disk.extend(entries);
        for (id, n) in seen {
            self.take(id, n);
        }
    }

    fn take(&mut self, id: Id, n: usize) {
        let (from, taken) = match self.clients.get_mut(&id) {
            Some(c) => (&mut c.outbox, &mut c.taken),
            None => (&mut self.service_out, &mut self.service_taken),
        };
        // Whoever broke off took the rest along.
        from.drain(..n.min(from.len()));
        *taken += n as u64;
    }

    /// From here on the connection can be taken up again.
    fn know(&mut self, id: Id) {
        self.core.far_known(id);
        self.write_down();
        if !self.is_dead() {
            self.disk.push(Self::far(id));
        }
    }

    fn far(id: Id) -> Entry {
        let nobody = Addr { ip: [0, 0, 0, 0].into(), port: 0 };
        let ends = Ends { us: nobody, them: nobody, first_out: 0, first_in: 0, mss: 0, scale_out: 0, scale_in: 0, options: 0 };
        Entry::Far { id, cookie: 0, ends }
    }

    /// The next gate finds the log, and the sockets of everyone. The machine lost its connections with the last one.
    fn start_again(&mut self) {
        self.dies_after = None;
        self.gate_deaths += 1;
        (self.machine, self.wire, self.wire_end, self.arrived) = Default::default();
        self.second = Body::default();
        self.door.clear();
        self.points.clear();
        let mut core = Core::resume(self.turns, self.disk.iter().cloned());
        (core.limit, core.covers) = (self.core.limit, self.core.covers.clone());
        self.core = core;
        let (mut known, mut seen, mut last) = (BTreeSet::new(), BTreeSet::new(), None);
        for e in &self.disk {
            match e {
                Entry::Far { id, .. } => _ = (known.insert(*id), seen.insert(*id)),
                Entry::FarOver { id } => _ = (known.remove(id), seen.insert(*id)),
                Entry::In { id, .. } | Entry::Turn { id } if self.clients.contains_key(id) => last = self.clients.get(id),
                _ => {}
            }
        }
        for id in
            self.core.conns.iter().filter(|(id, c)| c.side == Side::Service && !seen.contains(id)).map(|(id, _)| *id).collect::<Vec<_>>()
        {
            self.core.far_unasked(id);
        }
        self.turn_is_back = last.is_some_and(|c| c.outbox.is_empty() && c.asked.front().is_some_and(|a| a.starts_with("wait")));
        self.disk.clear();
        let disk = &mut self.disk;
        let put: Result<(), ()> = self.core.snapshot(|e| {
            disk.push(e);
            Ok(())
        });
        put.unwrap();
        self.disk.extend(known.iter().map(|id| Self::far(*id)));
        for (id, mut c) in std::mem::take(&mut self.clients) {
            let there = !c.broke && !c.reset;
            c.ready = false;
            if seen.contains(&id) || !there {
                self.clients.insert(id, c);
                continue;
            }
            // Nobody wrote down that it came.
            assert_eq!((c.taken, c.given), (0, 0));
            let id = self.core.far_opened(6379);
            self.clients.insert(id, c);
            self.know(id);
        }
        if self.service.is_some_and(|id| !known.contains(&id)) {
            assert_eq!((self.service_taken, self.service_given), (0, 0));
            self.service = None;
        }
        for id in known {
            let (taken, given) = match self.clients.get(&id) {
                Some(c) if c.broke || c.reset => {
                    self.core.far_left(id);
                    continue;
                }
                Some(c) => (c.taken, c.given),
                None => (self.service_taken, self.service_given),
            };
            let logged = self.core.conns[&id].input.end() - taken;
            self.take(id, logged as usize);
            self.core.far_is_back(id, given);
        }
        self.core.tick(self.now);
        let ended = |id: &Id| self.core.conns.get(id).is_none_or(|c| c.in_end.is_some());
        let speaks = |id: &Id, c: &Client| !c.broke && !c.reset && (c.left || !c.outbox.is_empty()) && !ended(id);
        for id in self.clients.iter().filter(|(id, c)| speaks(id, c)).map(|(id, _)| *id).collect::<Vec<_>>() {
            self.clients.get_mut(&id).unwrap().ready = true;
            self.core.far_ready(id);
        }
        self.copies.retain(|name, _| self.core.points.iter().any(|p| p.name == *name));
    }

    fn act(&mut self) {
        loop {
            self.write_down();
            let mut actions = self.core.take_actions();
            let second = actions.is_empty();
            if second {
                actions = self.core.take_second_actions();
            }
            if actions.is_empty() {
                break;
            }
            if second {
                self.change_places();
            }
            for a in actions {
                if let Some(left @ 1..) = self.dies_after.as_mut().filter(|_| !self.copies.is_empty()) {
                    *left -= 1;
                }
                // A machine that is gone was heard to the end, and nobody gets what follows from that.
                let near = matches!(a, Action::ConnectNear(_) | Action::SendNear(..) | Action::EndNear(_) | Action::CloseNear(_));
                if self.is_dead() || (near && self.machine.is_none()) {
                    continue;
                }
                match a {
                    Action::ConnectNear(id) => self.door.push_back(id),
                    Action::SendNear(id, bytes) => self.wire.entry(id).or_default().extend(bytes),
                    Action::EndNear(id) => _ = self.wire_end.insert(id, true),
                    Action::CloseNear(id) => {
                        if self.wire.get(&id).is_none_or(|w| w.is_empty()) && !self.wire_end.contains_key(&id) {
                            self.machine.as_mut().unwrap().sockets.remove(&id);
                            self.near_closed(id);
                        } else {
                            self.settle(id);
                            self.machine.as_mut().unwrap().sockets.remove(&id);
                            self.near_closed(id);
                        }
                    }
                    Action::ResetNear(id) => {
                        self.door.retain(|waits| *waits != id);
                        self.settle(id);
                        self.wire.remove(&id);
                        self.wire_end.remove(&id);
                        self.arrived.remove(&id);
                        if let Some(s) = self.machine.as_mut().and_then(|m| m.sockets.get_mut(&id)) {
                            s.broken = true;
                        }
                    }
                    Action::DropNear(id) => {
                        self.door.retain(|waits| *waits != id);
                        self.wire.remove(&id);
                        self.wire_end.remove(&id);
                        self.arrived.remove(&id);
                    }
                    Action::ConnectFar(id) => {
                        assert!(self.service.replace(id).is_none(), "the service was called twice");
                        self.know(id);
                        self.core.far_connected(id);
                    }
                    Action::ReadFar(id) => {
                        if Some(id) == self.service {
                            let bytes: Vec<u8> = self.service_out.iter().copied().collect();
                            self.seen.push((id, bytes.len()));
                            if bytes.is_empty() {
                                self.core.far_silent(id)
                            } else {
                                self.core.far_bytes(id, &bytes)
                            }
                            continue;
                        }
                        let c = self.clients.get_mut(&id).unwrap();
                        c.ready = false;
                        if c.broke {
                            self.core.far_silent(id);
                            continue;
                        }
                        let n = if self.hasty { 1 + self.rng.below(40) as usize } else { usize::MAX }.min(c.outbox.len());
                        let bytes: Vec<u8> = c.outbox.range(..n).copied().collect();
                        self.seen.push((id, n));
                        let (more, left) = (c.outbox.len() > n, c.left);
                        if !bytes.is_empty() {
                            self.idle |= bytes.starts_with(b"wait");
                            self.core.far_bytes(id, &bytes);
                        } else if left {
                            self.core.far_ended(id);
                            continue;
                        } else {
                            self.core.far_silent(id);
                        }
                        if more || left {
                            self.clients.get_mut(&id).unwrap().ready = true;
                            self.core.far_ready(id);
                        }
                    }
                    Action::SendFar(id, bytes) => {
                        if Some(id) == self.service {
                            self.service_given += bytes.len() as u64;
                            self.service_in.extend(bytes);
                        } else {
                            let c = self.clients.get_mut(&id).unwrap();
                            assert!(!c.broke, "client {id} is not there any more");
                            c.given += bytes.len() as u64;
                            c.inbox.extend(bytes);
                        }
                        // Some of it is on its way for a while.
                        let left = self.rng.below(40);
                        self.core.far_lacks(id, left);
                    }
                    Action::EndFar(id) => {
                        if let Some(c) = self.clients.get_mut(&id) {
                            assert!(
                                !c.broke && (c.left || c.said_bye || String::from_utf8_lossy(&c.inbox).contains("bye\n")),
                                "client {id} was cut off"
                            );
                        }
                    }
                    Action::ResetFar(id) => {
                        let c = self.clients.get_mut(&id).unwrap();
                        assert!(!c.asked.is_empty(), "client {id} was reset, and waited for nothing");
                        self.innocent += u64::from(!c.asked.iter().any(|a| a.starts_with("boom")));
                        c.reset = true;
                        c.owed = 0;
                        c.asked.clear();
                        c.to_ask.clear();
                        self.cuts += 1;
                        self.core.far_left(id);
                    }
                }
            }
            if second {
                self.change_places();
            }
        }
        if self.second.machine.is_some() && self.core.following().is_none() {
            let why = self.core.second_why().unwrap();
            if !["it died", "MiB behind", "took the place"].iter().any(|usual| why.contains(usual)) {
                assert!(self.random > 0 || self.hasty, "{why}");
                self.differed += 1;
            }
            self.second = Body::default();
        }
    }

    /// A copy from any point begins to do everything again beside the machine.
    fn follow(&mut self) {
        let names: Vec<String> = self.core.points.iter().map(|p| p.name.clone()).filter(|name| self.copies.contains_key(name)).collect();
        if names.is_empty() || self.core.state != State::Live || self.second.machine.is_some() {
            return;
        }
        let name = &names[self.rng.below(names.len() as u64) as usize];
        let copy = self.copies[name].clone();
        let asked = self.core.may_hold(name).unwrap();
        self.core.follow(name, &answers_of(&copy, asked)).unwrap_or_else(|e| panic!("{name}: {e}"));
        self.second.machine = Some(copy);
        self.followed += 1;
        self.act();
    }

    /// The second machine takes the place of the lost one. Says whether it could.
    fn take_over(&mut self) -> bool {
        if self.second.machine.is_none() {
            return false;
        }
        if let Err(why) = self.core.take_over() {
            let usual = ["left out", "nobody else", "no point"].iter().any(|known| why.contains(known));
            assert!(usual || self.random > 0 || self.hasty, "{why}");
            self.second = Body::default();
            return false;
        }
        let Body { machine, wire, wire_end, arrived, door } = std::mem::take(&mut self.second);
        (self.machine, self.wire, self.wire_end, self.arrived, self.door) = (machine, wire, wire_end, arrived, door);
        // It does not hold what only a point can.
        self.newest = self.random == 0;
        self.takeovers += 1;
        self.core.go_on();
        true
    }

    /// Everything on the wire of one connection arrives.
    fn settle(&mut self, id: Id) {
        let Some(s) = self.machine.as_mut().and_then(|m| m.sockets.get_mut(&id)) else {
            return;
        };
        if let Some(w) = self.wire.get_mut(&id) {
            s.read += w.len() as u64;
            s.unread.append(w);
        }
        if self.wire_end.remove(&id).is_some() {
            s.read += 1;
            s.heard_end = true;
        }
    }

    fn pick(&mut self, ids: Vec<Id>) -> Option<Id> {
        (!ids.is_empty()).then(|| ids[self.rng.below(ids.len() as u64) as usize])
    }

    fn step(&mut self) {
        if self.core.state == State::Live && std::mem::take(&mut self.turn_is_back) {
            self.idle = true;
        }
        // Nobody waits that long for a copy that is about to say something, and no time counts in which nobody is heard.
        let idle = self.core.state == State::Live && !self.core.window_open() && std::mem::take(&mut self.idle);
        self.now += self.rng.below(3) + if idle { PATIENCE } else { 0 };
        if self.core.is_trying() && self.core.cursor() == self.core.end() && self.rng.chance(2) {
            self.now = self.core.next_tick().unwrap_or(0).max(self.now);
        }
        // Some of what clients wait for only takes time.
        if self.random > 0
            && self.core.state == State::Live
            && !self.deadly()
            && let Some(soon) = self.core.next_tick().filter(|at| *at < self.now + PATIENCE / 2)
            && self.rng.chance(2)
        {
            self.now = soon.max(self.now);
        }
        if matches!(self.core.state, State::Refused(_)) && (self.core.is_trying() || !self.newest) {
            self.refused += u64::from(!self.newest);
            self.die();
        }
        self.core.tick(self.now);
        self.act();
        self.with_one(|w| {
            if w.rng.chance(20)
                && let Some(id) = w.door.pop_front()
            {
                w.machine.as_mut().expect("nobody waits at the door of a dead machine").sockets.insert(id, Socket::default());
                if w.beside { w.core.second_connected(id) } else { w.core.near_connected(id) }
            }
        });
        self.act();
        if self.rng.below(300) == 0 {
            self.follow();
        }
        if !self.calm && self.rng.below(150) == 0 {
            self.break_off();
        }
        if !self.calm && self.dies_after.is_none() && !self.copies.is_empty() && self.rng.below(600) == 0 {
            self.dies_after = Some(self.rng.below(8));
        }
        if self.is_dead() {
            return self.start_again();
        }
        match self.rng.below(if self.calm { 86 } else { 100 }) {
            0..15 => {
                // A client asks, or leaves.
                let ids = self
                    .clients
                    .iter()
                    .filter(|(_, c)| !c.left && !c.to_ask.is_empty() && (self.hasty || c.asked.is_empty()))
                    .map(|(id, _)| *id)
                    .collect();
                if let Some(id) = self.pick(ids) {
                    let c = self.clients.get_mut(&id).unwrap();
                    let ask = c.to_ask.pop_front().unwrap();
                    c.outbox.extend(format!("{ask}\n").bytes());
                    c.asked.push_back(ask);
                    c.ready = true;
                    self.core.far_ready(id);
                }
                let ids = self
                    .clients
                    .iter()
                    .filter(|(_, c)| c.leaves && !c.left && !c.reset && c.to_ask.is_empty() && c.asked.is_empty())
                    .map(|(id, _)| *id);
                let ids = ids.collect();
                if let Some(id) = self.pick(ids) {
                    self.clients.get_mut(&id).unwrap().left = true;
                    self.core.far_ready(id);
                }
            }
            15..30 => self.with_one(Self::arrive),
            30..55 => self.with_one(Self::work),
            55..75 => self.with_one(Self::write),
            75..80 => {
                // The service charges and answers.
                while let Some(i) = self.service_in.iter().position(|b| *b == b'\n') {
                    let line: Vec<u8> = self.service_in.drain(..=i).collect();
                    let line = String::from_utf8(line).unwrap();
                    self.charges.push(line.trim().into());
                    self.service_out.extend(format!("paid {}\n", line.split_whitespace().nth(1).unwrap()).bytes());
                }
                if let Some(id) = self.service.filter(|_| !self.service_out.is_empty()) {
                    self.core.far_ready(id);
                }
            }
            80..86 => {
                // A capture: asked for, taken at some later moment, ready later still.
                match self.points.last_mut() {
                    Some((_, taken @ None)) if self.machine.is_some() => *taken = self.machine.clone(),
                    Some((name, Some(_))) if !self.copies.contains_key(name) => {
                        let (name, taken) = self.points.pop().unwrap();
                        self.note_unread();
                        if self.arrived.values().any(|bytes| !bytes.is_empty()) {
                            self.core.is_ahead(&name);
                        }
                        let mut said = self.stands_at();
                        self.hushed.extend(said.keys().filter(|id| !self.stood.contains_key(*id) && self.core.is_hushed(**id)));
                        said.retain(|id, at| self.hushed.contains(id) || self.stood.get(id) == Some(at));
                        // It is where the capture found it, whenever that was.
                        let taken = taken.unwrap();
                        said.iter()
                            .for_each(|(id, at)| assert_eq!(*at, taken.sockets.get(id).map_or(0, Socket::stands_at), "connection {id}"));
                        self.core.had_said(&name, said);
                        if self.core.mark_end(&name).is_ok() {
                            self.copies.insert(name, taken);
                        }
                    }
                    _ if self.core.state == State::Live && self.machine.is_some() && !self.core.window_open() => {
                        let name = format!("p{}", self.now);
                        let on_wire: BTreeMap<Id, u64> = self
                            .core
                            .conns
                            .keys()
                            .map(|id| (*id, self.wire.get(id).map_or(0, |w| w.len() as u64) + u64::from(self.wire_end.contains_key(id))))
                            .collect();
                        if self.core.mark_begin(&name, |id| on_wire[&id]).is_ok() {
                            self.points.push((name, None));
                            self.stood = self.stands_at();
                            self.hushed = self.stood.keys().copied().filter(|id| self.core.is_hushed(*id)).collect();
                        }
                        // Points are taken all the time where answers wait for them.
                        let dying = if self.random > 0 { self.deadly() } else { self.doomed() };
                        if self.copies.len() > if dying { 40 } else { 3 } {
                            // Only the newest point holds all that was made up.
                            let oldest = self.core.points.iter().map(|p| &p.name).find(|name| self.copies.contains_key(*name));
                            let old = oldest.filter(|_| self.random > 0).or(self.copies.keys().next()).unwrap().clone();
                            self.copies.remove(&old);
                            if self.core.points.iter().any(|p| p.name == old) {
                                self.core.forget(&old).unwrap();
                            }
                        }
                    }
                    _ => {}
                }
            }
            86..90 => {
                let quits = self.rng.chance(30);
                self.connect(3, !quits, quits);
            }
            90..92 if self.machine.is_some() && !self.copies.is_empty() => {
                self.die();
            }
            92..100 if self.machine.is_none() && !(self.rng.chance(70) && self.take_over()) => self.recover(false),
            _ => {}
        }
        self.act();
        self.collect();
        // Requests come in for longer than the gate can remember.
        if !self.is_dead() && !self.doomed() && self.core.relieve() {
            let before = self.copies.len();
            self.copies.retain(|name, _| self.core.points.iter().any(|p| p.name == *name));
            self.given_up += u64::from(self.copies.len() < before);
        }
        self.write_down();
        if self.is_dead() {
            return self.start_again();
        }
        // Points that may hold a request that is gone went with it.
        if !self.core.is_trying() && self.core.state == State::Live {
            self.copies.retain(|name, _| self.core.points.iter().any(|p| p.name == *name));
        }
        // What a copy takes back is not on the disk before it has caught up.
        let settled = self.random == 0 || matches!(self.core.state, State::Live | State::Lost);
        if self.rng.below(2_400) == 0 && !self.core.is_trying() && settled {
            self.reread();
        }
    }

    /// Bytes reach the machine, all of a segment or part of it.
    fn arrive(&mut self) {
        let ids = self.wire.iter().filter(|(_, w)| !w.is_empty()).map(|(id, _)| *id).chain(self.wire_end.keys().copied()).collect();
        if let Some(id) = self.pick(ids) {
            let n = 1 + self.rng.below(30);
            if let Some(s) = self.machine.as_mut().and_then(|m| m.sockets.get_mut(&id)) {
                let w = self.wire.entry(id).or_default();
                let n = n.min(w.len() as u64);
                s.read += n;
                s.unread.extend(w.drain(..n as usize));
                if w.is_empty() && self.wire_end.remove(&id).is_some() {
                    s.read += 1;
                    s.heard_end = true;
                }
            }
        }
    }

    /// The program works.
    fn work(&mut self) {
        let n = 1 + self.rng.below(20);
        for _ in 0..n {
            let busy = |s: &Socket| !s.unread.is_empty() || (s.heard_end && !s.ended) || s.broken;
            let ids = self.machine.iter().flat_map(|m| m.sockets.iter().filter(|(_, s)| busy(s)).map(|(id, _)| *id)).collect();
            if let (Some(id), Some(m)) = (self.pick(ids), self.machine.as_mut()) {
                m.dice = self.dice;
                m.step(id);
                self.dice = m.dice;
            }
            if self.machine.as_ref().is_some_and(|m| m.dead) {
                if self.beside {
                    self.machine = None;
                    self.core.leave_second("it died");
                } else {
                    self.die();
                }
            }
        }
        if self.machine.as_ref().is_some_and(|m| m.wants_service)
            && (self.beside || matches!(self.core.state, State::Live | State::Replaying))
        {
            let id = if self.beside { self.core.second_opened(9001) } else { Some(self.core.near_opened(9001)) };
            // The first machine has not called the service yet.
            let Some(id) = id else { return };
            let m = self.machine.as_mut().unwrap();
            (m.wants_service, m.service) = (false, Some(id));
            m.sockets.insert(id, Socket::default());
            m.dice = self.dice;
            m.pass_on();
            self.dice = m.dice;
        }
    }

    /// What it wrote reaches the gate's kernel, and mostly the gate as well.
    fn write(&mut self) {
        let ids = self
            .machine
            .iter()
            .flat_map(|m| {
                m.sockets.iter().filter(|(_, s)| !s.broken && (!s.unsent.is_empty() || (s.ended && !s.end_sent))).map(|(id, _)| *id)
            })
            .chain(self.arrived.keys().copied())
            .collect();
        if let Some(id) = self.pick(ids) {
            let n = 1 + self.rng.below(30);
            let s = self.machine.as_mut().unwrap().sockets.get_mut(&id).unwrap();
            // The gate takes nothing from some of them while a point is taken, and from new ones not from the start.
            if !self.beside && !self.stood.contains_key(&id) && self.core.is_hushed(id) {
                self.hushed.insert(id);
            }
            let hushed = !self.beside && self.core.window_open() && self.hushed.contains(&id);
            let mut n = if hushed { 0 } else { n.min(s.unsent.len() as u64) };
            // A number that was made up leaves in one piece. Another copy could guess its first digit.
            let made_up = |s: &Socket, n: u64| s.unsent.range(..n as usize).rev().find(|b| b"~\n".contains(b)) == Some(&b'~');
            while made_up(s, n) {
                n += 1;
            }
            let bytes: Vec<u8> = s.unsent.drain(..n as usize).collect();
            s.written += n;
            let ended = s.ended && s.unsent.is_empty() && !hushed;
            s.end_sent |= ended;
            self.arrived.entry(id).or_default().extend(bytes);
            // Behind some of them everything waits for long.
            if ended || self.rng.chance(if id % 4 == 0 { 10 } else { 90 }) {
                self.hear(id);
            }
            if ended {
                if self.beside { self.core.second_ended(id) } else { self.core.near_ended(id) }
            }
        }
    }

    /// What a gate finds on the disk has to say the same as the one that wrote it, as far as any point needs it.
    fn reread(&mut self) {
        let ready = |core: &Core| core.points.iter().filter(|p| p.end.is_some()).cloned().collect::<Vec<_>>();
        let points = ready(&self.core);
        let Some(low) = points.iter().map(|p| p.low).min() else { return };
        let told = |core: &Core| -> Vec<_> {
            let bytes = |r: &Record| match r.kind {
                Kind::In { from, to } => core.conns[&r.id].input.copy(from, to),
                Kind::Out { from, to } => core.conns[&r.id].output.copy(from, to),
                _ => Vec::new(),
            };
            let id = |r: &Record| if r.kind == Kind::Void { 0 } else { r.id };
            // What nobody has read yet comes after that.
            core.records().filter(|(lsn, _)| (low..self.core.end()).contains(lsn)).map(|(lsn, r)| (lsn, id(r), r.kind, bytes(r))).collect()
        };
        // Of those that are over and gone, the disk may still say what they were owed.
        let known = |(id, lsn): &(Id, u64)| self.core.conns.contains_key(id) && *lsn < self.core.end();
        let owed = |core: &Core| core.owed().filter(known).collect::<Vec<_>>();
        let again = Core::resume(Turns::Free, self.disk.iter().cloned());
        assert_eq!(ready(&again), points);
        assert_eq!(told(&again), told(&self.core));
        assert_eq!(owed(&again), owed(&self.core));
        let mut short = Vec::new();
        again
            .snapshot(|e| {
                short.push(e);
                Ok::<_, ()>(())
            })
            .unwrap();
        let anew = Core::resume(Turns::Free, short);
        assert_eq!(told(&anew), told(&self.core), "after it was written anew");
        assert_eq!(owed(&anew), owed(&self.core), "after it was written anew");
        self.reread += 1;
    }

    /// The host of a client is gone, or it had enough. What the gate has not read is gone with it.
    fn break_off(&mut self) {
        self.collect();
        let ids = self.clients.iter().filter(|(_, c)| !c.broke && !c.reset && !c.said_bye).map(|(id, _)| *id).collect();
        let Some(id) = self.pick(ids) else { return };
        let c = self.clients.get_mut(&id).unwrap();
        if !self.hasty && !c.outbox.is_empty() {
            c.asked.clear();
        }
        c.broke = true;
        c.owed = c.asked.len() as u64;
        c.outbox.clear();
        c.to_ask.clear();
        self.core.far_left(id);
        self.core.far_broke(id);
        self.broke += 1;
        self.act();
    }

    fn hear(&mut self, id: Id) {
        if let Some(bytes) = self.arrived.remove(&id).filter(|b| !b.is_empty()) {
            if self.beside { self.core.second_bytes(id, &bytes) } else { self.core.near_bytes(id, &bytes) }
        }
    }

    /// A copy will take this for delivered, so the log says it before the point counts.
    fn note_unread(&mut self) {
        self.write_down();
        if !self.is_dead() {
            let at = |id: &Id| self.core.conns[id].output.end();
            self.disk.extend(self.arrived.iter().map(|(id, bytes)| Entry::Unread { id: *id, at: at(id), bytes: bytes.clone() }));
        }
    }

    /// Where the machine is in what it says on each connection.
    fn stands_at(&self) -> BTreeMap<Id, u64> {
        let sockets = self.machine.iter().flat_map(|m| &m.sockets).filter(|(_, s)| !s.broken);
        sockets.map(|(id, s)| (*id, s.stands_at())).collect()
    }

    /// The copy gets on with what it has, and says things to nobody, before the gate asks it where it is.
    /// Where it is not known where it was, that is no harm as long as requests do not race.
    fn run_ahead(&mut self, copy: &mut Machine, known: &BTreeMap<Id, u64>) -> BTreeMap<Id, Vec<u8>> {
        let mut said: BTreeMap<Id, Vec<u8>> = BTreeMap::new();
        for _ in 0..self.rng.below(200) {
            let busy = |s: &Socket| !s.broken && !s.unread.is_empty();
            let ids =
                copy.sockets.iter().filter(|(id, s)| busy(s) && (!self.hasty || known.contains_key(*id))).map(|(id, _)| *id).collect();
            let Some(id) = self.pick(ids) else { break };
            let before = copy.clone();
            copy.dice = self.dice;
            copy.step(id);
            self.dice = copy.dice;
            if copy.dead {
                *copy = before;
                break;
            }
        }
        for (id, s) in copy.sockets.iter_mut().filter(|(_, s)| !s.broken) {
            if self.rng.chance(50) && (!self.hasty || known.contains_key(id)) {
                s.written += s.unsent.len() as u64;
                said.entry(*id).or_default().extend(s.unsent.drain(..));
                s.end_sent |= s.ended;
            }
        }
        said
    }

    /// With everything on the wire.
    fn die(&mut self) {
        self.arrived.keys().copied().collect::<Vec<_>>().into_iter().for_each(|id| self.hear(id));
        self.machine = None;
        self.wire.clear();
        self.wire_end.clear();
        self.points.clear();
        self.core.lost();
        self.deaths += 1;
    }

    fn connect(&mut self, asks: u64, leaves: bool, quits: bool) {
        let id = self.core.far_opened(6379);
        let mut c = Client { leaves, ..Client::default() };
        for i in 0..asks {
            let kind = if self.rng.chance(25) { "pay" } else { "add" };
            c.to_ask.push_back(format!("{kind} c{id}n{i}"));
        }
        if !self.hasty && self.rng.chance(8) {
            c.waits = true;
            c.to_ask.push_back(format!("wait c{id}"));
        } else if !self.hasty && !self.copies.is_empty() && self.rng.chance(10) {
            c.to_ask.push_back(format!("boom c{id}"));
        } else if quits {
            c.to_ask.push_back("quit".into());
        }
        self.clients.insert(id, c);
        self.know(id);
    }

    /// A request that kills the machine is on its way.
    fn doomed(&self) -> bool {
        self.clients.values().any(|c| c.asked.front().is_some_and(|a| a.starts_with("boom")))
    }

    /// The gate has read it.
    fn deadly(&self) -> bool {
        self.clients.values().any(|c| c.asked.front().is_some_and(|a| a.starts_with("boom")) && c.outbox.is_empty())
    }

    fn recover(&mut self, odd: bool) {
        // From any point while the world is wild, and from the newest one once it is calm, as a keeper does.
        let names: Vec<String> = self.core.points.iter().map(|p| p.name.clone()).filter(|name| self.copies.contains_key(name)).collect();
        // An older one than the newest does not hold all that was made up. It is refused, or nobody heard of that.
        let newest = self.calm || (self.random > 0 && self.rng.chance(70));
        let i = if newest { names.len() - 1 } else { self.rng.below(names.len() as u64) as usize };
        self.newest = self.random == 0 || i == names.len() - 1;
        let name = names[i].clone();
        let mut copy = self.copies[&name].clone();
        copy.odd = odd;
        let had_ended = copy.sockets.iter().filter(|(_, s)| s.end_sent).map(|(id, _)| *id).collect::<BTreeSet<_>>();
        let known = self.core.points.iter().find(|p| p.name == name).unwrap().said.clone();
        let said = self.run_ahead(&mut copy, &known);
        let answers = answers_of(&copy, self.core.to_ask(&name).unwrap());
        let ends: BTreeMap<Id, u64> =
            self.core.conns.iter().filter(|(_, c)| c.out_end.is_some()).map(|(id, c)| (*id, c.output.end())).collect();
        self.core.restored(&name, false, &answers).unwrap_or_else(|e| panic!("{name}: {e}"));
        // What the copy had said and nobody has taken is said again by its TCP.
        for (id, s) in copy.sockets.iter_mut().filter(|(_, s)| !s.broken) {
            let taken = self.core.conns.get(id).map_or(s.written, |c| c.written);
            let again = s.written.saturating_sub(taken) as usize;
            let said = said.get(id).map_or(&[][..], |bytes| bytes);
            // On a connection that was broken off nobody waits for the rest.
            let broke = self.core.conns.get(id).is_some_and(|c| c.reset.is_some());
            assert!(again <= said.len() || broke, "a gap on connection {id}");
            let again = again.min(said.len());
            s.written -= again as u64;
            for b in said[said.len() - again..].iter().rev() {
                s.unsent.push_front(*b);
            }
            s.end_sent &= had_ended.contains(id) || (again == 0 && !known.contains_key(id) && ends.get(id) == Some(&s.written));
        }
        self.machine = Some(copy);
        self.core.go_on();
    }

    /// Clients read what they were sent, and hold it against what they are owed.
    fn collect(&mut self) {
        for (id, c) in &mut self.clients {
            while let Some(i) = c.inbox.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = c.inbox.drain(..=i).collect();
                let line = String::from_utf8(line).unwrap();
                // A hasty client's `add` may overtake its `pay`, which waits for the service.
                let name = line.split_whitespace().nth(1).unwrap_or("quit");
                let i = if self.hasty { c.asked.iter().position(|a| a.ends_with(name)).unwrap_or(0) } else { 0 };
                let owed = c.asked.remove(i).unwrap_or_else(|| panic!("client {id} got {line:?} for nothing"));
                if owed == "quit" {
                    assert_eq!(line, "bye\n");
                    c.said_bye = true;
                    continue;
                }
                c.heard.push(line.trim().into());
                let line = line.split(" ~").next().unwrap();
                let owed = owed.replace("pay ", "paid ");
                let number = line.strip_prefix(&format!("{owed} ")).unwrap_or_else(|| panic!("client {id} is owed {owed:?}, got {line:?}"));
                c.numbers.push(number.trim().parse().unwrap());
            }
        }
    }

    fn finish(&mut self) {
        self.calm = true;
        for _ in 0..1_000_000 {
            if self.machine.is_none() && !self.take_over() {
                self.recover(false);
            }
            self.step();
            if self.clients.values().all(|c| c.to_ask.is_empty() && (c.waits || c.broke || c.asked.is_empty())) {
                break;
            }
        }
        let mut numbers: Vec<u64> = self.clients.values().flat_map(|c| c.numbers.iter().copied()).collect();
        let unanswered: usize = self.clients.values().map(|c| c.to_ask.len() + if c.waits || c.broke { 0 } else { c.asked.len() }).sum();
        if unanswered > 0 {
            for (id, c) in self.clients.iter().filter(|(_, c)| !c.asked.is_empty() || !c.to_ask.is_empty()) {
                let Some(k) = self.core.conns.get(id) else { continue };
                println!(
                    "client {id}: asked {:?}, outbox {}, near {:?}, fed {} of {}, written {} of {}",
                    c.asked,
                    c.outbox.len(),
                    k.near,
                    k.fed,
                    k.input.end(),
                    k.written,
                    k.output.end()
                );
                let s = &self.machine.as_ref().unwrap().sockets.get(id);
                println!("  machine: {:?}", s.map(|s| (s.read, s.unread.len(), s.line.len(), s.written, s.unsent.len(), s.ended)));
            }
        }
        assert_eq!(unanswered, 0, "state {:?}, cursor {} of {}", self.core.state, self.core.cursor(), self.core.end());
        numbers.sort_unstable();
        // A number is missing only where its client was not there any more to hear it.
        let owed: u64 = self.clients.values().map(|c| c.owed).sum();
        assert!(numbers.windows(2).all(|n| n[0] < n[1]), "an answer was given twice");
        assert!(numbers.last().is_none_or(|last| *last <= numbers.len() as u64 + owed), "an answer is missing");
        // Whoever was told something was told what the machine still remembers.
        let told = &self.machine.as_ref().unwrap().told;
        for line in self.clients.values().flat_map(|c| &c.heard).chain(&self.charges) {
            assert!(told.contains(line), "someone heard {line:?}, and the machine never said that");
        }
        let mut charges: Vec<_> = self.charges.iter().map(|c| c.split(" ~").next().unwrap()).collect();
        charges.sort_unstable();
        charges.dedup();
        assert_eq!(charges.len(), self.charges.len(), "an order was charged twice");
    }
}

/// What the kernel of this copy says of these connections.
fn answers_of(copy: &Machine, asked: Vec<Id>) -> BTreeMap<Id, Answer> {
    let answer = |id: &Id| match copy.sockets.get(id) {
        Some(s) if !s.broken => Answer::Holds { read: s.read, written: s.stands_at() },
        _ => Answer::Unknown,
    };
    asked.into_iter().map(|id| (id, answer(&id))).collect()
}

fn run(seed: u64, turns: Turns) -> World {
    run_in(World::new(seed, turns), seed)
}

fn run_in(mut w: World, seed: u64) -> World {
    if seed.is_multiple_of(3) {
        w.core.limit = 3_000 + 1_000 * (seed % 7);
    }
    for _ in 0..3 {
        w.connect(12, false, false);
    }
    for _ in 0..if w.hasty { 600 } else { 3_000 } {
        w.step();
        if matches!(w.core.state, State::Refused(_)) && (w.random == 0 || (w.newest && !w.core.is_trying())) {
            break;
        }
    }
    w
}

#[test]
fn no_answer_is_lost_or_given_twice() {
    let seeds: u64 = std::env::var("SEEDS").ok().and_then(|s| s.parse().ok()).unwrap_or(200);
    let (mut deaths, mut cuts, mut broke, mut innocent, mut reread, mut given_up) = (0, 0, 0, 0, 0, 0);
    let (mut takeovers, mut gate_deaths) = (0, 0);
    for seed in 1..=seeds {
        let r = std::panic::catch_unwind(|| {
            let mut w = run(seed, Turns::Strict { patience: PATIENCE });
            assert!(!matches!(w.core.state, State::Refused(_)), "{:?}", w.core.state);
            w.finish();
            (w.deaths, w.cuts, w.broke, w.innocent, w.reread, w.given_up, w.takeovers, w.gate_deaths)
        });
        let (d, c, b, i, r, g, t, a) = r.unwrap_or_else(|_| panic!("seed {seed}"));
        (deaths, cuts, broke, innocent, reread, given_up) = (deaths + d, cuts + c, broke + b, innocent + i, reread + r, given_up + g);
        (takeovers, gate_deaths) = (takeovers + t, gate_deaths + a);
    }
    println!(
        "{seeds} runs, {deaths} deaths, {gate_deaths} of the gate, {cuts} requests taken out ({innocent} of them killed nobody), {broke} clients that broke off, {reread} logs read again, {given_up} times over the limit, {takeovers} times a second machine took over"
    );
    assert!(takeovers > seeds && deaths > seeds && gate_deaths > seeds);
    assert!(cuts > 0 && broke > seeds && reread > seeds && given_up > 0);
}

/// The same where no copy could say again what the machine said.
#[test]
fn what_nobody_can_say_again_is_held_until_a_point_has_it() {
    let seeds: u64 = std::env::var("SEEDS").ok().and_then(|s| s.parse().ok()).unwrap_or(200);
    let (mut deaths, mut refused, mut cuts, mut reread, mut heard) = (0, 0, 0, 0, 0);
    let (mut differed, mut gate_deaths) = (0, 0);
    for seed in 1..=seeds {
        let r = std::panic::catch_unwind(|| {
            let mut w = World::new(seed, Turns::Strict { patience: PATIENCE });
            w.make_up([None, Some(1), Some(3)][seed as usize % 3]);
            let mut w = run_in(w, seed);
            assert!(!w.newest || w.core.is_trying() || !matches!(w.core.state, State::Refused(_)), "{:?}", w.core.state);
            w.finish();
            let heard = w.clients.values().flat_map(|c| &c.heard).filter(|line| line.contains('~')).count();
            (w.deaths, w.refused, w.cuts, w.reread, heard, w.differed, w.gate_deaths)
        });
        let (d, f, c, r, h, o, a) = r.unwrap_or_else(|_| panic!("seed {seed}"));
        (differed, gate_deaths) = (differed + o, gate_deaths + a);
        (deaths, refused, cuts, reread, heard) = (deaths + d, refused + f, cuts + c, reread + r, heard + h);
    }
    println!(
        "{seeds} runs, {deaths} deaths, {gate_deaths} of the gate, {heard} answers that no copy could say again, {refused} copies from an older point refused, {cuts} requests taken out, {reread} logs read again, {differed} second machines given up for what they said"
    );
    assert!(differed > 0 && deaths > seeds && gate_deaths > seeds && refused > 0);
    assert!(cuts > 0 && reread > seeds && heard > 10 * seeds as usize);
}

fn refused_or_right(turns: Turns) {
    let (mut right, mut refused) = (0, 0);
    for seed in 1..=300 {
        let mut w = run(seed, turns);
        if matches!(w.core.state, State::Refused(_)) {
            refused += 1;
        } else {
            w.collect();
            let mut seen = std::collections::HashSet::new();
            assert!(w.clients.values().flat_map(|c| &c.numbers).all(|n| seen.insert(*n)), "seed {seed}: a number was given twice");
            right += 1;
        }
    }
    println!("{turns:?}: {right} right, {refused} refused");
    assert!(right > 0 && refused > 0);
}

#[test]
fn racing_requests_are_refused_or_right() {
    refused_or_right(Turns::Free);
}

/// Here the machine is mostly slower than a turn may last, so requests race with strict turns as well.
#[test]
fn requests_that_outlast_their_turn_are_refused_or_right() {
    refused_or_right(Turns::Strict { patience: 3 });
}
