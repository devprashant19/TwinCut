//! The core against a simulated world: a small server with shared state, clients, a payment service,
//! captures at any moment, and deaths at any moment. Every run is one seed.
//!
//! The world keeps its own books. A client accepts an answer only if it is the next one it is owed,
//! and at the end the answers of all clients together must be what one server, asked each question
//! once, would have said.

use std::collections::{BTreeMap, VecDeque};
use twincut_gate::core::*;
use twincut_gate::journal::Entry;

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
    /// Its kernel forgot it. What came in before that can still be read.
    broken: bool,
}

/// Counts orders. `add` answers with the shared count; `pay` asks the service first; `quit` ends.
#[derive(Clone, Default)]
struct Machine {
    count: u64,
    sockets: BTreeMap<Id, Socket>,
    /// The connection to the service, and who waits for its answers, in order.
    service: Option<Id>,
    wants_service: bool,
    to_service: VecDeque<u8>,
    payers: VecDeque<Id>,
    /// Makes this copy answer differently from now on.
    odd: bool,
    /// It handled a request that kills it.
    dead: bool,
}

impl Machine {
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
            let answer = format!("{line} {}\n", self.count);
            if let Some(s) = self.sockets.get_mut(&payer) {
                s.unsent.extend(answer.bytes());
            }
        } else if let Some(order) = line.strip_prefix("pay ") {
            self.payers.push_back(id);
            self.to_service.extend(format!("charge {order}\n").bytes());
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
            let answer = format!("{line} {}\n", self.count);
            self.sockets.get_mut(&id).unwrap().unsent.extend(answer.bytes());
        }
        self.pass_on();
    }

    fn pass_on(&mut self) {
        if let Some(s) = self.service.and_then(|id| self.sockets.get_mut(&id)) {
            s.unsent.append(&mut self.to_service);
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

/// Longer than any request takes that is answered at all.
const PATIENCE: u64 = 1_000_000;

struct World {
    rng: Rng,
    core: Core,
    machine: Option<Machine>,
    /// On the wire to the machine: bytes it has not yet acknowledged.
    wire: BTreeMap<Id, VecDeque<u8>>,
    wire_end: BTreeMap<Id, bool>,
    /// Clients that the machine has yet to let in.
    door: VecDeque<Id>,
    clients: BTreeMap<Id, Client>,
    service_in: Vec<u8>,
    service_out: VecDeque<u8>,
    service: Option<Id>,
    charges: Vec<String>,
    points: Vec<(String, Option<Machine>)>,
    copies: BTreeMap<String, Machine>,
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
}

impl World {
    fn new(seed: u64, turns: Turns) -> Self {
        World {
            rng: Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1),
            core: Core::new(turns),
            machine: Some(Machine::default()),
            wire: BTreeMap::new(),
            wire_end: BTreeMap::new(),
            door: VecDeque::new(),
            clients: BTreeMap::new(),
            service_in: Vec::new(),
            service_out: VecDeque::new(),
            service: None,
            charges: Vec::new(),
            points: Vec::new(),
            copies: BTreeMap::new(),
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
        }
    }

    fn act(&mut self) {
        loop {
            let actions = self.core.take_actions();
            if actions.is_empty() {
                return;
            }
            for a in actions {
                match a {
                    Action::ConnectNear(id) => {
                        assert!(self.machine.is_some(), "connect to a dead machine");
                        self.door.push_back(id);
                    }
                    Action::SendNear(id, bytes) => self.wire.entry(id).or_default().extend(bytes),
                    Action::EndNear(id) => _ = self.wire_end.insert(id, true),
                    Action::CloseNear(id) => {
                        if self.wire.get(&id).is_none_or(|w| w.is_empty()) && !self.wire_end.contains_key(&id) {
                            self.machine.as_mut().unwrap().sockets.remove(&id);
                            self.core.near_closed(id);
                        } else {
                            self.settle(id);
                            self.machine.as_mut().unwrap().sockets.remove(&id);
                            self.core.near_closed(id);
                        }
                    }
                    Action::ResetNear(id) => {
                        self.door.retain(|waits| *waits != id);
                        self.settle(id);
                        self.wire.remove(&id);
                        self.wire_end.remove(&id);
                        if let Some(s) = self.machine.as_mut().and_then(|m| m.sockets.get_mut(&id)) {
                            s.broken = true;
                        }
                    }
                    Action::DropNear(id) => {
                        self.door.retain(|waits| *waits != id);
                        self.wire.remove(&id);
                        self.wire_end.remove(&id);
                    }
                    Action::ConnectFar(id) => {
                        assert!(self.service.replace(id).is_none(), "the service was called twice");
                        self.core.far_connected(id);
                    }
                    Action::ReadFar(id) => {
                        if Some(id) == self.service {
                            let bytes: Vec<u8> = self.service_out.drain(..).collect();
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
                        let bytes: Vec<u8> = c.outbox.drain(..n).collect();
                        let (more, left) = (!c.outbox.is_empty(), c.left);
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
                            self.service_in.extend(bytes);
                        } else {
                            let c = self.clients.get_mut(&id).unwrap();
                            assert!(!c.broke, "client {id} is not there any more");
                            c.inbox.extend(bytes);
                        }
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
                    }
                }
            }
        }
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
        self.now += self.rng.below(3) + if std::mem::take(&mut self.idle) { PATIENCE } else { 0 };
        if self.core.is_trying() && self.rng.chance(2) {
            self.now = self.core.next_tick().unwrap_or(0).max(self.now);
        }
        if matches!(self.core.state, State::Refused(_)) && self.core.is_trying() {
            self.die();
        }
        self.core.tick(self.now);
        self.act();
        if self.rng.chance(20)
            && let Some(id) = self.door.pop_front()
        {
            self.machine.as_mut().expect("nobody waits at the door of a dead machine").sockets.insert(id, Socket::default());
            self.core.near_connected(id);
            self.act();
        }
        if !self.calm && self.rng.below(150) == 0 {
            self.break_off();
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
            15..30 => {
                // Bytes reach the machine, all of a segment or part of it.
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
            30..55 => {
                // The program works.
                let n = 1 + self.rng.below(20);
                for _ in 0..n {
                    let busy = |s: &Socket| !s.unread.is_empty() || (s.heard_end && !s.ended) || s.broken;
                    let ids = self.machine.iter().flat_map(|m| m.sockets.iter().filter(|(_, s)| busy(s)).map(|(id, _)| *id)).collect();
                    if let (Some(id), Some(m)) = (self.pick(ids), self.machine.as_mut()) {
                        m.step(id);
                    }
                    if self.machine.as_ref().is_some_and(|m| m.dead) {
                        self.die();
                    }
                }
                if self.machine.as_ref().is_some_and(|m| m.wants_service) && matches!(self.core.state, State::Live | State::Replaying) {
                    let id = self.core.near_opened(9001);
                    let m = self.machine.as_mut().unwrap();
                    (m.wants_service, m.service) = (false, Some(id));
                    m.sockets.insert(id, Socket::default());
                    m.pass_on();
                }
            }
            55..75 => {
                // What it wrote reaches the gate.
                let ids = self
                    .machine
                    .iter()
                    .flat_map(|m| m.sockets.iter().filter(|(_, s)| !s.broken && (!s.unsent.is_empty() || s.ended)).map(|(id, _)| *id))
                    .collect();
                if let Some(id) = self.pick(ids) {
                    let n = 1 + self.rng.below(30);
                    let s = self.machine.as_mut().unwrap().sockets.get_mut(&id).unwrap();
                    let n = n.min(s.unsent.len() as u64);
                    let bytes: Vec<u8> = s.unsent.drain(..n as usize).collect();
                    s.written += n;
                    let ended = s.ended && s.unsent.is_empty();
                    if !bytes.is_empty() {
                        self.core.near_bytes(id, &bytes);
                    }
                    if ended {
                        self.core.near_ended(id);
                    }
                }
            }
            75..80 => {
                // The service charges and answers.
                while let Some(i) = self.service_in.iter().position(|b| *b == b'\n') {
                    let line: Vec<u8> = self.service_in.drain(..=i).collect();
                    let line = String::from_utf8(line).unwrap();
                    self.charges.push(line.trim().into());
                    self.service_out.extend(format!("paid {}", line.strip_prefix("charge ").unwrap()).bytes());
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
                        if self.core.mark_end(&name).is_ok() {
                            self.copies.insert(name, taken.unwrap());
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
                        }
                        if self.copies.len() > 3 && !self.doomed() {
                            let old = self.copies.keys().next().unwrap().clone();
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
            92..100 if self.machine.is_none() => self.recover(false),
            _ => {}
        }
        self.act();
        self.collect();
        // Requests come in for longer than the gate can remember.
        if !self.doomed() && self.core.relieve() {
            let before = self.copies.len();
            self.copies.retain(|name, _| self.core.points.iter().any(|p| p.name == *name));
            self.given_up += u64::from(self.copies.len() < before);
        }
        self.disk.extend(self.core.take_entries());
        // Points that may hold a request that is gone went with it.
        if !self.core.is_trying() && self.core.state == State::Live {
            self.copies.retain(|name, _| self.core.points.iter().any(|p| p.name == *name));
        }
        if self.rng.below(800) == 0 && !self.core.is_trying() {
            self.reread();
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
            core.records().filter(|(lsn, _)| *lsn >= low).map(|(lsn, r)| (lsn, id(r), r.kind, bytes(r))).collect()
        };
        let again = Core::resume(Turns::Free, self.disk.iter().cloned());
        assert_eq!(ready(&again), points);
        assert_eq!(told(&again), told(&self.core));
        let mut short = Vec::new();
        again
            .snapshot(|e| {
                short.push(e);
                Ok::<_, ()>(())
            })
            .unwrap();
        assert_eq!(told(&Core::resume(Turns::Free, short)), told(&self.core), "after it was written anew");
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
        self.core.far_broke(id);
        self.broke += 1;
        self.act();
    }

    /// With everything on the wire.
    fn die(&mut self) {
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
    }

    /// A request that kills the machine is on its way.
    fn doomed(&self) -> bool {
        self.clients.values().any(|c| c.asked.front().is_some_and(|a| a.starts_with("boom")))
    }

    fn recover(&mut self, odd: bool) {
        // From any point while the world is wild, and from the newest one once it is calm, as a keeper does.
        let names: Vec<String> = self.core.points.iter().map(|p| p.name.clone()).filter(|name| self.copies.contains_key(name)).collect();
        let i = if self.calm { names.len() - 1 } else { self.rng.below(names.len() as u64) as usize };
        let name = names[i].clone();
        let mut copy = self.copies[&name].clone();
        copy.odd = odd;
        let answers = self
            .core
            .to_ask(&name)
            .unwrap()
            .into_iter()
            .map(|id| {
                let answer = match copy.sockets.get(&id) {
                    Some(s) if !s.broken => Answer::Holds { read: s.read, written: s.written },
                    _ => Answer::Unknown,
                };
                (id, answer)
            })
            .collect();
        // Bytes the copy had written but the gate had not logged are sent again by its TCP.
        self.core.restored(&name, false, &answers).unwrap_or_else(|e| panic!("{name}: {e}"));
        for (id, s) in copy.sockets.iter_mut().filter(|(_, s)| !s.broken) {
            let logged = self.core.conns.get(id).map_or(s.written, |c| c.written);
            assert!(s.written <= logged || self.core.conns[id].output.end() == logged, "a gap on connection {id}");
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
                let owed = owed.replace("pay ", "paid ");
                let number = line.strip_prefix(&format!("{owed} ")).unwrap_or_else(|| panic!("client {id} is owed {owed:?}, got {line:?}"));
                c.numbers.push(number.trim().parse().unwrap());
            }
        }
    }

    fn finish(&mut self) {
        self.calm = true;
        for _ in 0..200_000 {
            if self.machine.is_none() {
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
                let k = &self.core.conns[id];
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
        let mut charges = self.charges.clone();
        charges.sort();
        charges.dedup();
        assert_eq!(charges.len(), self.charges.len(), "an order was charged twice");
    }
}

fn run(seed: u64, turns: Turns) -> World {
    let mut w = World::new(seed, turns);
    if seed.is_multiple_of(3) {
        w.core.limit = 3_000 + 1_000 * (seed % 7);
    }
    for _ in 0..3 {
        w.connect(12, false, false);
    }
    for _ in 0..if w.hasty { 600 } else { 3_000 } {
        w.step();
        if matches!(w.core.state, State::Refused(_)) {
            break;
        }
    }
    w
}

#[test]
fn no_answer_is_lost_or_given_twice() {
    let seeds: u64 = std::env::var("SEEDS").ok().and_then(|s| s.parse().ok()).unwrap_or(200);
    let (mut deaths, mut cuts, mut broke, mut innocent, mut reread, mut given_up) = (0, 0, 0, 0, 0, 0);
    for seed in 1..=seeds {
        let r = std::panic::catch_unwind(|| {
            let mut w = run(seed, Turns::Strict { patience: PATIENCE });
            assert!(!matches!(w.core.state, State::Refused(_)), "{:?}", w.core.state);
            w.finish();
            (w.deaths, w.cuts, w.broke, w.innocent, w.reread, w.given_up)
        });
        let (d, c, b, i, r, g) = r.unwrap_or_else(|_| panic!("seed {seed}"));
        (deaths, cuts, broke, innocent, reread, given_up) = (deaths + d, cuts + c, broke + b, innocent + i, reread + r, given_up + g);
    }
    println!(
        "{seeds} runs, {deaths} deaths, {cuts} requests taken out ({innocent} of them killed nobody), {broke} clients that broke off, {reread} logs read again, {given_up} times over the limit"
    );
    assert!(deaths > seeds && cuts > 0 && broke > seeds && reread > seeds && given_up > 0);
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
