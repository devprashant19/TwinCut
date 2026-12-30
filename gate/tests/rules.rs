//! One rule at a time, where the simulated world of `model.rs` comes by too rarely.

use std::collections::BTreeMap;
use twincut_gate::core::*;

fn core() -> Core {
    let mut core = Core::new(Turns::Strict { patience: 100 });
    core.tick(1);
    core
}

fn drain(core: &mut Core) -> Vec<Action> {
    core.take_entries();
    core.take_actions()
}

fn client(core: &mut Core) -> Id {
    let id = core.far_opened(1);
    core.near_connected(id);
    drain(core);
    id
}

fn ask(core: &mut Core, id: Id, bytes: &[u8]) {
    core.far_ready(id);
    core.far_bytes(id, bytes);
    drain(core);
}

fn point(core: &mut Core, name: &str) {
    core.mark_begin(name, |_| 0).unwrap();
    core.mark_end(name).unwrap();
    drain(core);
}

/// The machine is lost and a copy is there. Each connection has read and written this much.
fn back(core: &mut Core, name: &str, paced: bool, holds: &[(Id, u64, u64)]) {
    let answers: BTreeMap<Id, Answer> =
        holds.iter().map(|(id, read, written)| (*id, Answer::Holds { read: *read, written: *written })).collect();
    core.restored(name, paced, &answers).unwrap();
    core.go_on();
    drain(core);
}

#[test]
fn a_copy_that_says_nothing_is_refused_at_the_original_pace_too() {
    for paced in [false, true] {
        let mut c = core();
        let a = client(&mut c);
        point(&mut c, "p");
        for at in [1_000, 6_000] {
            c.tick(at);
            ask(&mut c, a, b"q\n");
            c.near_bytes(a, b"r\n");
        }
        c.lost();
        c.tick(10_000);
        back(&mut c, "p", paced, &[(a, 0, 0)]);
        c.near_bytes(a, b"r\n");
        // The second request is due as long after the first as it was before.
        let due = if paced { 15_000 } else { 10_000 };
        c.tick(due);
        c.tick(due + 9_999);
        assert_eq!(c.state, State::Replaying, "paced {paced}");
        c.tick(due + 10_001);
        assert!(matches!(&c.state, State::Refused(why) if why.contains("said nothing")), "paced {paced}: {:?}", c.state);
    }
}

#[test]
fn a_request_that_someone_else_heard_of_stays_after_two_losses() {
    let mut c = core();
    let listener = client(&mut c);
    ask(&mut c, listener, b"subscribe\n");
    c.near_bytes(listener, b"ok\n");
    let x = client(&mut c);
    point(&mut c, "p");
    c.tick(500);
    ask(&mut c, x, b"post hi\n");
    c.near_bytes(listener, b"hi\n");
    for _ in 0..2 {
        c.lost();
        assert_eq!(c.cut, None);
        back(&mut c, "p", false, &[(listener, 10, 3), (x, 0, 0)]);
        c.near_bytes(listener, b"hi\n");
        assert_eq!(c.state, State::Live);
    }
}

#[test]
fn a_break_does_not_hide_that_an_answer_is_missing() {
    let mut c = core();
    let a = client(&mut c);
    point(&mut c, "p");
    ask(&mut c, a, b"incr\n");
    c.near_bytes(a, b":5\n");
    c.near_broke(a);
    c.lost();
    back(&mut c, "p", false, &[(a, 0, 0)]);
    c.near_broke(a);
    assert!(matches!(&c.state, State::Refused(why) if why.contains("before after 3")), "{:?}", c.state);
}

#[test]
fn a_new_capture_ends_the_wait_for_one_that_never_became_ready() {
    let mut c = core();
    c.mark_begin("orphan", |_| 0).unwrap();
    let a = client(&mut c);
    c.far_ended(a);
    assert_eq!(c.conns[&a].in_end, None, "it could have come before or after the capture");
    c.mark_begin("p", |_| 0).unwrap();
    assert!(c.conns[&a].in_end.is_some());
    assert!(c.mark_end("orphan").is_err());
    c.mark_end("p").unwrap();
    assert_eq!(c.points.len(), 1);
}

#[test]
fn points_go_when_the_log_outgrows_its_place() {
    let mut c = core();
    c.limit = 100_000;
    let a = client(&mut c);
    point(&mut c, "old");
    point(&mut c, "young");
    let talk = |c: &mut Core, name: &str| {
        ask(c, a, &[7; 60_000]);
        c.near_bytes(a, b"ok");
        drain(c);
        c.relieve();
        assert!(c.held_bytes() <= 100_000, "{name}");
        c.points.iter().map(|p| p.name.clone()).collect::<Vec<_>>()
    };
    assert_eq!(talk(&mut c, "first"), ["old", "young"]);
    assert!(talk(&mut c, "second").is_empty(), "both need all of it");
    c.mark_begin("p", |_| 0).unwrap();
    talk(&mut c, "third");
    assert!(talk(&mut c, "fourth").is_empty());
    assert!(c.mark_end("p").unwrap_err().contains("went by"));
    point(&mut c, "q");
    assert_eq!(talk(&mut c, "fifth"), ["q"]);
}

#[test]
fn a_long_request_keeps_its_turn_and_not_for_ever() {
    let mut c = core();
    let (a, b) = (client(&mut c), client(&mut c));
    ask(&mut c, a, b"a part");
    c.far_ready(b);
    assert_eq!(drain(&mut c), []);
    for at in (50..=950).step_by(50) {
        c.tick(at);
        c.far_ready(a);
        assert_eq!(drain(&mut c), [Action::ReadFar(a)], "at {at}");
        c.far_bytes(a, b"another");
        drain(&mut c);
    }
    c.tick(1_002);
    assert_eq!(drain(&mut c), [Action::ReadFar(b)]);
}

#[test]
fn nothing_leaves_before_the_copy_was_looked_at() {
    let mut c = core();
    let a = client(&mut c);
    point(&mut c, "p");
    c.lost();
    ask(&mut c, a, b"q\n");
    c.restored("p", false, &[(a, Answer::Holds { read: 0, written: 0 })].into()).unwrap();
    c.doubt();
    c.go_on();
    c.near_bytes(a, b"r\n");
    assert!(!drain(&mut c).iter().any(|a| matches!(a, Action::SendFar(..))) && c.state == State::Replaying);
    c.vouch();
    assert!(drain(&mut c).contains(&Action::SendFar(a, b"r\n".to_vec())) && c.state == State::Live);
}
