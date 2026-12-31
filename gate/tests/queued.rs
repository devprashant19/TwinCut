//! Requests of many clients in the machine at once, and a copy that has to take them in the same order.
//!
//! The machine is a server with one thread, on a model of the list from which Linux hands out connections that have
//! something to read. A connection that was handed out goes back to the end of the list, and is taken off only when the
//! server waits for the next ones and nothing more came in on it. When each packet arrives, how fast the server gets on,
//! and when the machine is copied or lost is a matter of dice, and other ones for each copy.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use twincut_gate::core::*;

struct Dice(u64);
impl Dice {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 11) % n
    }
}

/// The door stands in the list as well.
const DOOR: Id = 0;

#[derive(Clone, Default)]
struct Socket {
    read: u64,
    written: u64,
    unread: Vec<u8>,
    line: Vec<u8>,
}

#[derive(Clone, Default)]
struct Server {
    sockets: BTreeMap<Id, Socket>,
    door: VecDeque<Id>,
    list: VecDeque<Id>,
    /// What it was handed when it last waited, and the answers that it sends once it is through with that.
    handed: VecDeque<Id>,
    answers: VecDeque<(Id, String)>,
    count: u64,
}

impl Server {
    fn is_idle(&self) -> bool {
        self.handed.is_empty() && self.answers.is_empty() && !self.list.iter().any(|id| self.is_ready(*id))
    }

    fn is_ready(&self, id: Id) -> bool {
        if id == DOOR { !self.door.is_empty() } else { !self.sockets[&id].unread.is_empty() }
    }

    fn arrive(&mut self, id: Id, bytes: &[u8]) {
        let s = self.sockets.get_mut(&id).unwrap();
        s.read += bytes.len() as u64;
        s.unread.extend(bytes);
        if !self.door.contains(&id) {
            self.enlist(id);
        }
    }

    fn enlist(&mut self, id: Id) {
        if !self.list.contains(&id) {
            self.list.push_back(id);
        }
    }

    /// One small step. Says what it sends, if anything.
    fn step(&mut self) -> Option<(Id, String)> {
        if let Some(id) = self.handed.pop_front() {
            if id == DOOR {
                let new = self.door.pop_front().unwrap();
                if self.is_ready(new) {
                    self.enlist(new);
                }
                return None;
            }
            let s = self.sockets.get_mut(&id).unwrap();
            for byte in std::mem::take(&mut s.unread) {
                if byte != b'\n' {
                    s.line.push(byte);
                    continue;
                }
                self.count += 1;
                let line = String::from_utf8(std::mem::take(&mut s.line)).unwrap();
                self.answers.push_back((id, format!("{line} {}\n", self.count)));
            }
        } else if let Some((id, answer)) = self.answers.pop_front() {
            self.sockets.get_mut(&id).unwrap().written += answer.len() as u64;
            return Some((id, answer));
        } else {
            for id in std::mem::take(&mut self.list) {
                if self.is_ready(id) {
                    self.handed.push_back(id);
                    self.list.push_back(id);
                }
            }
        }
        None
    }
}

#[derive(Default)]
struct Client {
    to_ask: u32,
    asked: u32,
    answered: u32,
    outbox: Vec<u8>,
    inbox: Vec<u8>,
    /// It sends its requests in two parts, or the next one before it has an answer.
    in_parts: bool,
    hasty: bool,
    rest: Vec<u8>,
}

struct World {
    dice: Dice,
    core: Core,
    server: Option<Server>,
    wire: VecDeque<(Id, Vec<u8>)>,
    clients: BTreeMap<Id, Client>,
    taking: Option<(String, Option<Server>)>,
    copies: BTreeMap<String, Server>,
    told: BTreeSet<u64>,
    names: u32,
    now: u64,
    lives: u64,
    losses: u32,
    waits: u32,
    /// The most requests that were with the machine at once.
    beside: usize,
}

impl World {
    fn new(seed: u64, turns: Turns) -> Self {
        let mut w = Self {
            dice: Dice(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1),
            core: Core::new(turns),
            server: Some(Server::default()),
            wire: VecDeque::new(),
            clients: BTreeMap::new(),
            taking: None,
            copies: BTreeMap::new(),
            told: BTreeSet::new(),
            names: 0,
            now: 0,
            lives: 0,
            losses: 0,
            waits: 0,
            beside: 0,
        };
        for _ in 0..2 + w.dice.below(7) {
            w.connect();
        }
        w
    }

    fn connect(&mut self) {
        let id = self.core.far_opened(6379);
        let (in_parts, hasty) = (self.dice.below(8) == 0, self.dice.below(8) == 0);
        self.clients.insert(id, Client { to_ask: 40, in_parts, hasty, ..Client::default() });
        self.act();
    }

    fn act(&mut self) {
        loop {
            let actions = self.core.take_actions();
            if actions.is_empty() {
                break;
            }
            for a in actions {
                match a {
                    Action::ConnectNear(id) => {
                        let s = self.server.as_mut().unwrap();
                        s.sockets.insert(id, Socket::default());
                        s.door.push_back(id);
                        s.enlist(DOOR);
                        self.core.near_connected(id);
                    }
                    Action::SendNear(id, bytes) => self.wire.push_back((id, bytes)),
                    Action::ReadFar(id) => {
                        let bytes = std::mem::take(&mut self.clients.get_mut(&id).unwrap().outbox);
                        if bytes.is_empty() { self.core.far_silent(id) } else { self.core.far_bytes(id, &bytes) }
                    }
                    Action::SendFar(id, bytes) => {
                        let c = self.clients.get_mut(&id).unwrap();
                        c.inbox.extend(bytes);
                        while let Some(i) = c.inbox.iter().position(|b| *b == b'\n') {
                            let line = String::from_utf8(c.inbox.drain(..=i).collect()).unwrap();
                            let (question, number) = line.trim().split_once(' ').unwrap();
                            assert_eq!(question, format!("{id}.{}", c.answered), "an answer to something else");
                            c.answered += 1;
                            assert!(self.told.insert(number.parse().unwrap()), "{number} was told twice");
                        }
                    }
                    Action::DropNear(_) => {}
                    other => panic!("{other:?}"),
                }
            }
        }
        self.core.take_entries();
        if let Some(s) = &self.server {
            let waits = |id: &Id| self.wire.iter().any(|(on, _)| on == id) || s.is_ready(*id);
            self.beside = self.beside.max(self.clients.keys().filter(|id| s.sockets.contains_key(id) && waits(id)).count());
        }
    }

    /// Says whether there is more to do.
    fn step(&mut self) -> bool {
        match self.dice.below(100) {
            // It is quick at times, and at others it does not get on at all.
            0..45 => {
                for _ in 0..1 + self.dice.below(4) {
                    if let Some((id, answer)) = self.server.as_mut().and_then(Server::step) {
                        self.core.near_bytes(id, answer.as_bytes());
                        self.act();
                    }
                }
            }
            45..70 => {
                for _ in 0..1 + self.dice.below(3) {
                    if let (Some(s), Some((id, bytes))) = (&mut self.server, self.wire.pop_front()) {
                        s.arrive(id, &bytes);
                    }
                }
            }
            70..94 => self.ask(),
            94..98 => self.take(),
            98 if self.losses < 4 && self.dice.below(6) == 0 => self.lose(),
            99 if self.clients.len() < 12 && self.dice.below(8) == 0 => self.connect(),
            _ => {}
        }
        self.act();
        // Somebody's time is up only when the machine has nothing left to do and no part of a request is on its way.
        let idle =
            self.wire.is_empty() && self.server.as_ref().is_some_and(Server::is_idle) && self.clients.values().all(|c| c.rest.is_empty());
        if idle && self.core.state == State::Live {
            if let Some(at) = self.core.next_tick() {
                self.waits += 1;
                self.now = self.now.max(at);
            }
            self.now = self.now.max(self.lives);
            self.core.tick(self.now);
            self.act();
        }
        self.clients.values().any(|c| c.answered < c.asked + c.to_ask)
    }

    fn ask(&mut self) {
        // From its first two answers the gate learns that a hasty one asks for more than one thing at a time.
        let can = |c: &Client| !c.rest.is_empty() || (c.to_ask > 0 && ((c.hasty && c.answered > 1) || c.answered == c.asked));
        let ids: Vec<Id> = self.clients.iter().filter(|(_, c)| can(c)).map(|(id, _)| *id).collect();
        if ids.is_empty() {
            return;
        }
        let id = ids[self.dice.below(ids.len() as u64) as usize];
        let c = self.clients.get_mut(&id).unwrap();
        if c.rest.is_empty() {
            c.rest = format!("{id}.{}\n", c.asked).into_bytes();
            (c.asked, c.to_ask) = (c.asked + 1, c.to_ask - 1);
            let first = if c.in_parts { 1 } else { c.rest.len() };
            c.outbox.extend(c.rest.drain(..first));
            if c.hasty && c.asked == 1 {
                c.outbox.append(&mut c.rest);
                c.outbox.extend(format!("{id}.1\n").bytes());
                (c.asked, c.to_ask) = (2, c.to_ask - 1);
            }
        } else {
            c.outbox.append(&mut c.rest);
        }
        self.core.far_ready(id);
    }

    /// A point begins, is taken, or is ready.
    fn take(&mut self) {
        match &mut self.taking {
            None => {
                self.names += 1;
                let name = format!("p{}", self.names);
                let on_wire = |id| self.wire.iter().filter(|(on, _)| *on == id).map(|(_, b)| b.len() as u64).sum();
                if self.core.mark_begin(&name, on_wire).is_ok() {
                    self.taking = Some((name, None));
                }
            }
            Some((_, taken @ None)) => *taken = self.server.clone(),
            Some((name, Some(taken))) => {
                self.core.mark_end(name).unwrap();
                self.copies.insert(name.clone(), taken.clone());
                self.taking = None;
                if self.copies.len() > 3 {
                    let oldest = self.core.points[0].name.clone();
                    self.core.forget(&oldest).unwrap();
                    self.copies.remove(&oldest);
                }
            }
        }
    }

    /// The machine is gone, and a copy from any point takes its place.
    fn lose(&mut self) {
        // One that was killed soon after it came back would be taken for one that died of a request.
        if self.copies.is_empty() || self.core.state != State::Live || self.now < self.lives {
            return;
        }
        (self.server, self.taking) = (None, None);
        self.wire.clear();
        self.core.lost();
        self.losses += 1;
        let names: Vec<&String> = self.copies.keys().collect();
        let name = names[self.dice.below(names.len() as u64) as usize].clone();
        let copy = self.copies[&name].clone();
        let holds = |id: Id| copy.sockets.get(&id).map_or(Answer::Unknown, |s| Answer::Holds { read: s.read, written: s.written });
        let asked = self.core.to_ask(&name).unwrap();
        let answers = asked.into_iter().map(|id| (id, holds(id))).collect();
        self.server = Some(copy);
        self.lives = self.now + 60_000;
        self.core.restored(&name, false, &answers).unwrap();
        self.core.go_on();
        self.act();
    }
}

/// Runs one world to its end, or until a copy is refused.
fn run(seed: u64, turns: Turns) -> (World, Option<String>) {
    let mut w = World::new(seed, turns);
    let mut steps = 0;
    while w.step() || w.core.state != State::Live {
        if let State::Refused(why) = &w.core.state {
            let why = why.clone();
            return (w, Some(why));
        }
        steps += 1;
        assert!(steps < 200_000, "seed {seed}: somebody waits forever");
    }
    let told = w.told.len() as u64;
    assert_eq!(w.told.last(), (told > 0).then_some(&told), "seed {seed}: a number is missing");
    (w, None)
}

fn seeds() -> u64 {
    std::env::var("SEEDS").ok().and_then(|s| s.parse().ok()).unwrap_or(400)
}

#[test]
fn a_copy_takes_queued_requests_in_the_same_order() {
    let (mut losses, mut beside, mut waits, mut answers) = (0, 0, 0, 0);
    for seed in 1..=seeds() {
        let (w, refused) = run(seed, Turns::Queued { patience: 1_000_000 });
        assert_eq!(refused, None, "seed {seed}");
        losses += w.losses;
        beside = beside.max(w.beside);
        (waits, answers) = (waits + w.waits, answers + w.told.len());
    }
    let sum = format!("{losses} losses, {answers} answers, {waits} waits, and at most {beside} requests at once");
    assert!(losses as u64 > seeds() && beside > 4 && (waits as usize) < answers / 20, "{sum}");
    println!("{sum}");
}

#[test]
fn without_a_queue_it_often_does_not() {
    let refused = (1..=seeds()).filter(|seed| run(*seed, Turns::Free).1.is_some()).count();
    assert!(refused as u64 > seeds() / 4, "only {refused} were refused");
    println!("{refused} of {} worlds came to an end that way", seeds());
}
