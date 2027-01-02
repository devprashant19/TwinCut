//! One rule at a time, where the simulated world of `model.rs` comes by too rarely.

use std::collections::BTreeMap;
use twincut_gate::core::*;
use twincut_gate::journal::Entry;
use twincut_gate::sys::{Addr, Ends};

const NOBODY: Addr = Addr { ip: std::net::Ipv4Addr::UNSPECIFIED, port: 0 };
const ENDS: Ends = Ends { us: NOBODY, them: NOBODY, first_out: 0, first_in: 0, mss: 0, scale_out: 0, scale_in: 0, options: 0 };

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
fn a_copy_at_the_original_pace_gets_each_request_as_late_as_the_machine_did() {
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
    drain(&mut c);
    c.restored("p", true, &[(a, Answer::Holds { read: 0, written: 0 })].into()).unwrap();
    c.go_on();
    let q = Action::SendNear(a, b"q\n".into());
    assert_eq!(drain(&mut c), std::slice::from_ref(&q));
    c.near_bytes(a, b"r\n");
    assert_eq!(c.next_tick(), Some(15_000));
    c.tick(14_999);
    assert_eq!(drain(&mut c), [], "five seconds went by between the two");
    c.tick(15_000);
    assert_eq!(drain(&mut c), [q]);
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
        assert_eq!(c.cut, []);
        back(&mut c, "p", false, &[(listener, 10, 3), (x, 0, 0)]);
        c.near_bytes(listener, b"hi\n");
        assert_eq!(c.state, State::Live);
    }
}

#[test]
fn a_copy_has_to_be_where_the_machine_was_at_its_point() {
    let mut c = core();
    let a = client(&mut c);
    let round = |c: &mut Core| {
        ask(c, a, b"q\n");
        c.near_bytes(a, b"r\n");
    };
    point(&mut c, "old");
    round(&mut c);
    point(&mut c, "p");
    round(&mut c);
    c.lost();
    let holds = |read, written| Some(Answer::Holds { read, written });
    let mut refused = |answer: Option<Answer>, why: &str| {
        let said = c.restored("p", false, &answer.map(|answer| (a, answer)).into_iter().collect()).unwrap_err();
        assert!(said.contains(why), "{answer:?}: {said}");
    };
    refused(None, "did not answer");
    refused(Some(Answer::Silent), "did not answer");
    refused(Some(Answer::Unknown), "does not know it");
    refused(holds(0, 2), "older than p");
    refused(holds(2, 0), "older than p");
    // Four bytes went in, and one more would be the end.
    refused(holds(6, 4), "do not fit the log");
    c.forget("old").unwrap();
    let why = c.restored("p", false, &[(a, Answer::Holds { read: 2, written: 1 })].into()).unwrap_err();
    assert!(why.contains("do not fit the log"), "{why}");
    back(&mut c, "p", false, &[(a, 4, 2)]);
    c.near_bytes(a, b"r\n");
    assert_eq!(c.state, State::Live);
}

#[test]
fn a_copy_that_ends_or_breaks_a_connection_where_the_machine_did_not_is_refused() {
    let world = || {
        let mut c = core();
        let (a, b) = (client(&mut c), client(&mut c));
        point(&mut c, "p");
        for id in [a, b] {
            ask(&mut c, id, b"q\n");
            c.near_bytes(id, b"r\n");
        }
        ask(&mut c, a, b"q\n");
        c.near_bytes(a, b"r\n");
        c.lost();
        back(&mut c, "p", false, &[(a, 0, 0), (b, 0, 0)]);
        (c, a)
    };
    let refused = |c: &Core, why: &str| assert!(matches!(&c.state, State::Refused(is) if is.contains(why)), "{why}: {:?}", c.state);
    let (mut c, a) = world();
    c.near_ended(a);
    refused(&c, "ended it after 0 bytes, before after 4");
    let (mut c, a) = world();
    c.near_broke(a);
    refused(&c, "broke it off after 0 bytes, before after 4");
    // It said all that it had to by then, and the next request finds nobody.
    let mut c = core();
    let (a, b) = (client(&mut c), client(&mut c));
    point(&mut c, "p");
    ask(&mut c, b, b"q\n");
    c.near_bytes(b, b"r\n");
    ask(&mut c, a, b"q\n");
    c.lost();
    back(&mut c, "p", false, &[(a, 0, 0), (b, 0, 0)]);
    c.near_broke(a);
    refused(&c, "had not before");
}

#[test]
fn a_request_that_came_after_an_end_waits_for_that_end() {
    let mut c = core();
    let (a, b) = (client(&mut c), client(&mut c));
    point(&mut c, "p");
    ask(&mut c, a, b"quit\n");
    c.near_bytes(a, b"bye\n");
    c.near_ended(a);
    ask(&mut c, b, b"who is there?\n");
    c.lost();
    back(&mut c, "p", false, &[(a, 0, 0), (b, 0, 0)]);
    c.near_bytes(a, b"bye\n");
    assert_eq!(drain(&mut c), [], "the first one may still be there");
    c.near_ended(a);
    assert_eq!(drain(&mut c), [Action::SendNear(b, b"who is there?\n".into())]);
}

#[test]
fn what_a_lost_machine_still_says_is_for_nobody() {
    let mut c = core();
    let a = client(&mut c);
    point(&mut c, "p");
    ask(&mut c, a, b"q\n");
    let end = c.end();
    c.lost();
    assert!(drain(&mut c).contains(&Action::DropNear(a)), "the copy gets its address, and must not hear from it");
    c.near_bytes(a, b"late\n");
    c.near_ended(a);
    c.near_broke(a);
    assert_eq!((drain(&mut c), c.end()), (vec![], end));
    back(&mut c, "p", false, &[(a, 0, 0)]);
    c.near_bytes(a, b"r\n");
    assert!(drain(&mut c).contains(&Action::SendFar(a, b"r\n".into())));
}

#[test]
fn what_a_copy_answers_before_it_is_believed_is_heard_before_it_breaks_off() {
    let mut c = core();
    let a = client(&mut c);
    point(&mut c, "p");
    ask(&mut c, a, b"q\n");
    c.lost();
    c.doubt();
    back(&mut c, "p", false, &[(a, 0, 0)]);
    c.near_bytes(a, b"error\n");
    c.near_broke(a);
    assert!(
        !drain(&mut c).iter().any(|did| matches!(did, Action::SendFar(..) | Action::ResetFar(_))),
        "nobody hears a copy that is not believed"
    );
    c.vouch();
    let heard: Vec<Action> = drain(&mut c).into_iter().filter(|did| matches!(did, Action::SendFar(..) | Action::ResetFar(_))).collect();
    assert_eq!(heard, [Action::SendFar(a, b"error\n".into()), Action::ResetFar(a)]);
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
fn the_oldest_point_goes_first() {
    let mut c = core();
    c.limit = 100_000;
    let a = client(&mut c);
    point(&mut c, "old");
    ask(&mut c, a, &[7; 60_000]);
    c.near_bytes(a, b"ok");
    point(&mut c, "young");
    ask(&mut c, a, &[7; 60_000]);
    assert!(c.relieve());
    assert_eq!(c.points.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), ["young"]);
}

#[test]
fn a_long_request_keeps_its_turn_and_not_for_ever() {
    let mut c = core();
    let (a, b) = (client(&mut c), client(&mut c));
    ask(&mut c, a, b"a part");
    c.far_ready(b);
    assert_eq!(drain(&mut c), []);
    for at in (50..=150).step_by(50) {
        c.tick(at);
        c.far_ready(a);
        assert_eq!(drain(&mut c), [Action::ReadFar(a)], "at {at}");
        c.far_bytes(a, b"another");
        drain(&mut c);
    }
    c.tick(202);
    assert_eq!(drain(&mut c), [Action::ReadFar(b)]);
}

#[test]
fn a_client_that_ends_after_its_request_keeps_the_turn_until_the_answer() {
    for capture in [false, true] {
        let mut c = core();
        let (a, b) = (client(&mut c), client(&mut c));
        if capture {
            c.mark_begin("p", |_| 0).unwrap();
        }
        ask(&mut c, a, b"a question");
        c.far_ready(b);
        c.far_ready(a);
        c.far_ended(a);
        assert!(!drain(&mut c).contains(&Action::ReadFar(b)), "capture: {capture}");
        c.near_bytes(a, b"the answer");
        assert!(drain(&mut c).contains(&Action::ReadFar(b)), "capture: {capture}");
    }
}

#[test]
fn a_client_that_only_ends_holds_the_others_up_for_a_moment() {
    let mut c = Core::new(Turns::Strict { patience: 5_000 });
    let (a, b) = (client(&mut c), client(&mut c));
    c.far_ready(a);
    c.far_ended(a);
    c.far_ready(b);
    assert!(!drain(&mut c).contains(&Action::ReadFar(b)), "the machine may do something about it");
    c.tick(101);
    assert_eq!(drain(&mut c), [Action::ReadFar(b)]);
}

#[test]
fn newcomers_speak_in_the_order_in_which_they_were_let_in() {
    let mut c = core();
    let [a, b, d] = [(); 3].map(|()| client(&mut c));
    c.pause(true);
    [d, b, a].into_iter().for_each(|id| c.far_ready(id));
    c.pause(false);
    for id in [a, b, d] {
        let read: Vec<_> = drain(&mut c).into_iter().filter(|a| matches!(a, Action::ReadFar(_))).collect();
        assert_eq!(read, [Action::ReadFar(id)]);
        c.far_bytes(id, b"q");
        c.near_bytes(id, b"a");
    }
}

#[test]
fn a_service_that_never_answers_makes_only_its_own_request_wait_longer() {
    let mut c = core();
    let (a, b) = (client(&mut c), client(&mut c));
    let s = c.near_opened(9);
    ask(&mut c, a, b"write this to the log");
    c.near_bytes(s, b"a line");
    c.near_bytes(a, b"done");
    c.tick(500);
    ask(&mut c, a, b"wait for a job");
    c.far_ready(b);
    c.tick(601);
    assert_eq!(drain(&mut c), [Action::ReadFar(b)]);
    assert_eq!(c.overtaken, 1);
    c.far_bytes(b, b"ask the service");
    c.near_bytes(s, b"a question");
    c.far_ready(a);
    c.tick(900);
    assert_eq!(drain(&mut c).iter().filter(|x| matches!(x, Action::ReadFar(_))).count(), 0);
}

#[test]
fn a_machine_that_is_lost_is_not_worth_a_point() {
    let mut c = core();
    point(&mut c, "p");
    c.lost();
    assert!(c.mark_begin("late", |_| 0).unwrap_err().contains("not live"));
    c.restored("p", false, &BTreeMap::new()).unwrap();
    assert!(c.mark_begin("early", |_| 0).unwrap_err().contains("not live"), "nor is one that has not caught up");
    c.go_on();
    c.mark_begin("p2", |_| 0).unwrap();
}

#[test]
fn a_point_that_nobody_ends_is_given_up() {
    let mut c = core();
    point(&mut c, "good");
    c.mark_begin("orphan", |_| 0).unwrap();
    let a = client(&mut c);
    c.far_ended(a);
    assert!(!drain(&mut c).contains(&Action::EndNear(a)));
    c.abandon();
    assert!(drain(&mut c).contains(&Action::EndNear(a)));
    assert_eq!(c.points.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), ["good"]);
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

#[test]
fn a_request_that_kills_each_copy_before_it_caught_up_is_taken_out_of_an_old_log_too() {
    let mut c = core();
    let start = 100_000;
    c.tick(start);
    let a = client(&mut c);
    point(&mut c, "p");
    ask(&mut c, a, b"q\n");
    c.near_bytes(a, b"r\n");
    ask(&mut c, a, b"BOOM\n");
    // Someone comes after it, so no copy that dies of it has caught up by then.
    client(&mut c);
    c.lost();
    assert_eq!(c.cut, [], "once is not enough");
    c.tick(start + 1_000);
    c.restored("p", false, &[(a, Answer::Holds { read: 0, written: 0 })].into()).unwrap();
    c.doubt();
    c.go_on();
    c.near_bytes(a, b"r\n");
    c.fall("the machine started again".into());
    c.lost();
    assert_eq!(c.cut, [(a, b"BOOM\n".to_vec())]);
}

#[test]
fn a_copy_that_never_ran_is_no_death() {
    let mut c = core();
    let a = client(&mut c);
    point(&mut c, "p");
    ask(&mut c, a, b"q\n");
    for _ in 0..4 {
        c.lost();
        assert_eq!(c.cut, []);
    }
}

#[test]
fn a_point_does_not_have_to_know_a_client_that_was_still_at_the_door() {
    let mut c = core();
    let a = client(&mut c);
    ask(&mut c, a, b"sleep\n");
    let x = c.far_opened(1);
    c.far_ready(x);
    assert!(!drain(&mut c).contains(&Action::ReadFar(x)), "it has to wait until the machine lets it in");
    point(&mut c, "p");
    c.near_bytes(a, b"ok\n");
    c.near_connected(x);
    assert!(drain(&mut c).contains(&Action::ReadFar(x)));
    c.far_bytes(x, b"q\n");
    c.near_bytes(x, b"r\n");
    c.lost();
    c.restored("p", false, &[(a, Answer::Holds { read: 6, written: 0 }), (x, Answer::Unknown)].into()).unwrap();
    c.go_on();
    c.near_bytes(a, b"ok\n");
    c.near_connected(x);
    c.near_bytes(x, b"r\n");
    assert_eq!(c.state, State::Live);
}

#[test]
fn a_client_is_read_once_the_machine_has_let_it_in() {
    let mut c = core();
    let a = c.far_opened(1);
    c.far_ready(a);
    assert!(!drain(&mut c).contains(&Action::ReadFar(a)), "a machine that serves one at a time may never come to it");
    c.near_connected(a);
    assert_eq!(drain(&mut c), [Action::ReadFar(a)]);
}

#[test]
fn a_client_that_leaves_from_the_door_holds_nobody_up() {
    let mut c = core();
    let a = client(&mut c);
    let x = c.far_opened(1);
    c.far_broke(x);
    ask(&mut c, a, b"q\n");
    assert_eq!(c.cursor(), c.end(), "the machine got the question");
    c.near_connected(x);
    assert!(drain(&mut c).contains(&Action::ResetNear(x)));
}

#[test]
fn a_log_on_disk_begins_where_the_one_in_memory_did() {
    let mut c = core();
    let mut disk = Vec::new();
    let a = c.far_opened(1);
    c.near_connected(a);
    c.mark_begin("old", |_| 0).unwrap();
    c.mark_end("old").unwrap();
    ask_and_keep(&mut c, a, &mut disk);
    // Nothing of what is on its way at the next point may be missing.
    c.lost();
    c.restored("old", false, &[(a, Answer::Holds { read: 0, written: 0 })].into()).unwrap();
    c.go_on();
    c.near_bytes(a, b"r\n");
    c.far_ready(a);
    c.far_bytes(a, b"q\n");
    c.mark_begin("p", |_| 2).unwrap();
    c.mark_end("p").unwrap();
    c.forget("old").unwrap();
    c.near_bytes(a, b"r\n");
    disk.extend(c.take_entries());
    let mut again = Core::resume(Turns::Free, disk);
    assert_eq!((again.first(), again.end(), &again.points), (c.first(), c.end(), &c.points));
    // It heard less than was certain when its point was taken.
    let older = again.restored("p", false, &[(a, Answer::Holds { read: 0, written: 0 })].into());
    assert!(older.is_err(), "{older:?}");
    again.restored("p", false, &[(a, Answer::Holds { read: 2, written: 2 })].into()).unwrap();
}

fn ask_and_keep(c: &mut Core, id: Id, disk: &mut Vec<Entry>) {
    c.far_ready(id);
    c.far_bytes(id, b"q\n");
    c.near_bytes(id, b"r\n");
    disk.extend(c.take_entries());
}

#[test]
fn a_replay_at_the_original_pace_begins_at_the_point_also_when_its_first_record_is_void() {
    let mut c = core();
    c.tick(50_000);
    let a = client(&mut c);
    point(&mut c, "p");
    c.lost();
    c.restored("p", false, &[(a, Answer::Holds { read: 0, written: 0 })].into()).unwrap();
    c.doubt();
    c.go_on();
    c.near_opened(9);
    c.lost();
    ask(&mut c, a, b"q\n");
    let mut disk = Vec::new();
    let _: Result<(), ()> = c.snapshot(|e| {
        disk.push(e);
        Ok(())
    });
    let mut again = Core::resume(Turns::Strict { patience: 100 }, disk);
    again.tick(60_000);
    back(&mut again, "p", true, &[(a, 0, 0)]);
    again.tick(60_001);
    assert_eq!(again.state, State::Live, "nothing in the log was later than the point");
}

#[test]
fn nobody_is_read_while_the_machine_may_be_gone() {
    let mut c = core();
    let a = client(&mut c);
    c.pause(true);
    c.far_ready(a);
    assert_eq!(drain(&mut c), []);
    c.pause(false);
    assert_eq!(drain(&mut c), [Action::ReadFar(a)]);
}

/// A client that asks once, and the machine ends the connection.
fn guest(c: &mut Core) -> Id {
    let id = client(c);
    ask(c, id, b"q\n");
    c.near_bytes(id, b"r\n");
    c.near_ended(id);
    c.far_ended(id);
    c.near_closed(id);
    drain(c);
    id
}

/// The copy's kernel knows none of the connections that the gate asks it about.
fn knows_nobody(c: &mut Core, name: &str) -> Result<(), String> {
    let answers = c.to_ask(name)?.into_iter().map(|id| (id, Answer::Unknown)).collect();
    c.restored(name, false, &answers)
}

/// Takes a point while one client comes and goes, and loses the machine. The copy does not know that
/// client: was it before its time, or has it been forgotten?
fn crossing(c: &mut Core, name: &str) -> Result<(), String> {
    c.mark_begin(name, |_| 0)?;
    guest(c);
    c.mark_end(name)?;
    c.lost();
    knows_nobody(c, name)
}

#[test]
fn a_kernel_that_ended_many_connections_may_have_forgotten_one() {
    let mut c = core();
    (0..400).for_each(|_| _ = guest(&mut c));
    crossing(&mut c, "few").unwrap();
    // None of these is in the log any more when the point is taken.
    let mut c = core();
    (0..600).for_each(|_| _ = guest(&mut c));
    // The first time it is no point. The second time it is one, and no copy from it is used if it does not know them.
    for (name, state) in [("many", State::Live), ("again", State::Lost)] {
        let why = crossing(&mut c, name).unwrap_err();
        assert!(why.contains("came and went"), "{why}");
        assert_eq!(c.state, state);
    }
    // A minute later its kernel has let go of them itself.
    let mut c = core();
    (0..600).for_each(|_| _ = guest(&mut c));
    c.tick(60_001);
    crossing(&mut c, "later").unwrap();
}

#[test]
fn a_kernel_remembers_nothing_of_a_connection_that_broke() {
    let mut c = core();
    for name in ["p", "q"] {
        c.mark_begin(name, |_| 0).unwrap();
        let a = client(&mut c);
        ask(&mut c, a, b"q\n");
        c.near_bytes(a, b"r\n");
        c.near_broke(a);
        assert_eq!(c.mark_end(name).is_ok(), name == "q");
    }
    c.lost();
    let why = knows_nobody(&mut c, "q").unwrap_err();
    assert!(why.contains("came and went"), "the request may have been done before the point or not: {why}");
}

#[test]
fn a_copy_remembers_what_it_ended_before_its_point_and_since() {
    let mut c = core();
    (0..300).for_each(|_| _ = guest(&mut c));
    point(&mut c, "p");
    let again: Vec<Id> = (0..300).map(|_| guest(&mut c)).collect();
    // Long after that it is brought back, and ends the last 300 once more.
    c.tick(600_000);
    c.lost();
    knows_nobody(&mut c, "p").unwrap();
    c.go_on();
    for id in again {
        c.near_connected(id);
        c.near_bytes(id, b"r\n");
        c.near_ended(id);
        drain(&mut c);
    }
    assert_eq!(c.state, State::Live);
    let why = crossing(&mut c, "q").unwrap_err();
    assert!(why.contains("came and went"), "{why}");
}

#[test]
fn nobody_comes_and_goes_during_the_point_of_a_machine_that_forgets() {
    let mut c = core();
    (0..600).for_each(|_| _ = guest(&mut c));
    assert!(c.forgets());
    let (a, b) = (client(&mut c), client(&mut c));
    ask(&mut c, a, b"q\n");
    c.calm(true);
    assert!(!c.is_at_rest(), "one of them waits for its answer");
    c.near_bytes(a, b"r\n");
    c.far_ready(b);
    assert_eq!((c.is_at_rest(), drain(&mut c)), (true, vec![Action::SendFar(a, b"r\n".into())]));
    c.mark_begin("p", |_| 0).unwrap();
    c.calm(false);
    assert_eq!(drain(&mut c), [], "nor while it is taken");
    c.mark_end("p").unwrap();
    assert_eq!(drain(&mut c), [Action::ReadFar(b)]);
    // If nobody says that it is ready, they do not wait for long.
    c.far_bytes(b, b"q\n");
    c.near_bytes(b, b"r\n");
    c.calm(true);
    c.mark_begin("q", |_| 0).unwrap();
    c.calm(false);
    c.far_ready(b);
    drain(&mut c);
    c.tick(2_000);
    assert_eq!(drain(&mut c), [Action::ReadFar(b)]);
}

#[test]
fn a_point_that_was_spoilt_is_none_and_the_next_one_is_taken_in_silence() {
    let mut c = core();
    let spoil = |c: &mut Core, name: &str| {
        c.mark_begin(name, |_| 0).unwrap();
        let a = client(c);
        ask(c, a, b"q\n");
        c.near_bytes(a, b"r\n");
        c.near_broke(a);
        c.mark_end(name)
    };
    assert!(!c.forgets());
    assert!(spoil(&mut c, "p").unwrap_err().contains("came and went"));
    assert!(c.points.is_empty() && c.forgets());
    // One that came and went although nobody could ask: this machine does that on its own.
    spoil(&mut c, "q").unwrap();
    assert_eq!(c.points.len(), 1, "it is better than none");
    assert!(spoil(&mut c, "r").is_err());
    c.tick(60_001);
    assert!(!c.forgets());
}

/// Two clients, a point, and a request of the second one that takes the machine a while to die of. The
/// first client asks something meanwhile.
fn dying_slowly() -> (Core, Id, Id) {
    let mut c = core();
    let (a, s) = (client(&mut c), client(&mut c));
    point(&mut c, "p");
    ask(&mut c, s, b"BOOM\n");
    c.tick(200);
    ask(&mut c, a, b"q\n");
    c.lost();
    assert_eq!(c.cut, [], "once is not enough");
    c.tick(1_000);
    back(&mut c, "p", false, &[(a, 0, 0), (s, 0, 0)]);
    // The copy has both requests before it, and takes the other one first.
    c.near_bytes(a, b"r\n");
    drain(&mut c);
    assert_eq!(c.state, State::Live);
    (c, a, s)
}

#[test]
fn a_request_that_kills_slowly_is_found_by_what_waited_at_each_death() {
    let (mut c, a, s) = dying_slowly();
    c.tick(1_200);
    ask(&mut c, a, b"q2\n");
    // A point of a machine that is dying is no way back.
    point(&mut c, "dying");
    c.lost();
    assert_eq!(c.cut, [(s, b"BOOM\n".to_vec())]);
    assert_eq!(c.points.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), ["p"]);
}

#[test]
fn a_request_that_waits_long_is_not_blamed_when_the_machine_lived_on() {
    let (mut c, a, _) = dying_slowly();
    c.tick(9_000);
    ask(&mut c, a, b"q2\n");
    c.near_bytes(a, b"r\n");
    c.lost();
    assert_eq!(c.cut, [], "it said something new, and it did not die at once");
}

#[test]
fn a_request_that_waited_before_all_this_is_blamed_last() {
    let mut c = core();
    let (w, a) = (client(&mut c), client(&mut c));
    point(&mut c, "p");
    ask(&mut c, w, b"wait for a job\n");
    c.tick(200);
    ask(&mut c, a, b"q\n");
    c.near_bytes(a, b"r\n");
    for death in 1..=3 {
        ask(&mut c, a, b"q\n");
        c.lost();
        // Two deaths may be chance. At the third one nothing else is left that waited each time.
        assert_eq!(c.cut, Vec::from_iter((death > 2).then(|| (w, b"wait for a job\n".to_vec()))), "death {death}");
        c.restored("p", false, &[(w, Answer::Holds { read: 0, written: 0 }), (a, Answer::Holds { read: 0, written: 0 })].into()).unwrap();
        c.go_on();
        (0..=death).for_each(|_| c.near_bytes(a, b"r\n"));
        assert_eq!(c.state, if death > 2 { State::Replaying } else { State::Live });
    }
    // Nobody hears of it before the copy has lived on without that request.
    assert!(!drain(&mut c).contains(&Action::ResetFar(w)));
    c.tick(c.next_tick().expect("it waits for that"));
    assert_eq!(c.state, State::Live);
    assert!(drain(&mut c).contains(&Action::ResetFar(w)));
}

#[test]
fn a_request_that_an_answer_depended_on_is_put_back() {
    let mut c = core();
    let (a, b) = (client(&mut c), client(&mut c));
    point(&mut c, "p");
    ask(&mut c, a, b"start a job\n");
    c.lost();
    c.tick(1_000);
    back(&mut c, "p", false, &[(a, 0, 0), (b, 0, 0)]);
    c.tick(1_500);
    ask(&mut c, b, b"jobs?\n");
    c.near_bytes(b, b"1\n");
    c.tick(2_500);
    c.lost();
    assert_eq!(c.cut, [(a, b"start a job\n".to_vec())]);
    back(&mut c, "p", false, &[(a, 0, 0), (b, 0, 0)]);
    c.near_bytes(b, b"0\n");
    assert!(matches!(c.state, State::Refused(_)), "without the job the copy counts none");
    c.lost();
    assert_eq!(c.cut, []);
    back(&mut c, "p", false, &[(a, 0, 0), (b, 0, 0)]);
    c.near_bytes(b, b"1\n");
    assert_eq!(c.state, State::Live);
    assert_eq!(c.conns[&a].fed, 12, "the job is back");
}

#[test]
fn one_that_waits_for_a_job_is_not_blamed_for_what_another_one_sent() {
    let mut c = core();
    let (w, s) = (client(&mut c), client(&mut c));
    point(&mut c, "p");
    ask(&mut c, w, b"wait for a job\n");
    c.tick(10_000);
    ask(&mut c, s, b"BOOM\n");
    c.lost();
    assert_eq!(c.cut, [], "once is not enough");
    back(&mut c, "p", false, &[(w, 0, 0), (s, 0, 0)]);
    c.tick(10_200);
    c.lost();
    assert_eq!(c.cut, [(s, b"BOOM\n".to_vec())]);
}

#[test]
fn two_requests_that_kill_are_both_taken_out() {
    let mut c = core();
    let (a, b, w) = (client(&mut c), client(&mut c), client(&mut c));
    point(&mut c, "p");
    for id in [w, a, b] {
        ask(&mut c, id, if id == w { b"wait\n" } else { b"BOOM\n" });
        c.tick(c.now() + 200);
    }
    let mut left_out = Vec::new();
    for _ in 0..12 {
        c.lost();
        left_out = c.cut.iter().map(|(id, _)| *id).collect();
        back(&mut c, "p", false, &[(a, 0, 0), (b, 0, 0), (w, 0, 0)]);
        if left_out.contains(&a) && left_out.contains(&b) {
            break;
        }
        c.tick(c.now() + 200);
    }
    assert!(left_out.contains(&a) && left_out.contains(&b), "{left_out:?}");
    c.tick(c.now() + 2_000);
    assert_eq!(c.state, State::Live);
}

#[test]
fn a_request_that_kills_is_found_behind_another_one_of_the_same_client() {
    let mut c = core();
    let a = client(&mut c);
    point(&mut c, "p");
    ask(&mut c, a, b"get\n");
    ask(&mut c, a, b"BOOM\n");
    c.near_bytes(a, b"r\n");
    drain(&mut c);
    for _ in 0..4 {
        c.lost();
        back(&mut c, "p", false, &[(a, 0, 0)]);
        if c.is_trying() {
            // What the client was told since is not forgotten.
            assert_eq!(c.state, State::Replaying);
            c.near_bytes(a, b"r\n");
            c.tick(c.now() + 2_000);
            assert_eq!(c.state, State::Live);
            assert!(drain(&mut c).contains(&Action::ResetFar(a)));
            assert_eq!(c.conns[&a].input.end(), 4, "only the second one is gone");
            return;
        }
        c.near_bytes(a, b"r\n");
        assert_eq!(c.state, State::Live);
    }
    panic!("it was never found");
}

#[test]
fn a_request_whose_answer_was_that_the_connection_ended_stays() {
    let mut c = core();
    point(&mut c, "p");
    let a = client(&mut c);
    ask(&mut c, a, b"metric 1\n");
    c.near_ended(a);
    c.far_ended(a);
    c.near_closed(a);
    for _ in 0..4 {
        c.lost();
        assert_eq!(c.cut, [], "its client saw a clean end");
        let asked = c.to_ask("p").unwrap();
        c.restored("p", false, &asked.into_iter().map(|id| (id, Answer::Unknown)).collect()).unwrap();
        c.go_on();
        c.near_connected(a);
        c.near_ended(a);
        c.near_closed(a);
        assert_eq!(c.state, State::Live);
    }
}

#[test]
fn a_copy_that_goes_on_where_the_answer_ended_is_refused() {
    let mut c = core();
    let a = client(&mut c);
    point(&mut c, "p");
    ask(&mut c, a, b"incr\n");
    c.near_bytes(a, b"1");
    c.near_ended(a);
    c.lost();
    back(&mut c, "p", false, &[(a, 0, 0)]);
    c.near_bytes(a, b"10");
    assert!(matches!(&c.state, State::Refused(why) if why.contains("goes on with \"0\"")), "{:?}", c.state);
}

#[test]
fn a_service_keeps_what_it_says_while_there_is_no_machine() {
    let mut c = core();
    let s = c.near_opened(9);
    c.near_bytes(s, b"GET /big\n");
    c.far_connected(s);
    point(&mut c, "p");
    c.lost();
    drain(&mut c);
    c.far_ready(s);
    assert_eq!(drain(&mut c), []);
    back(&mut c, "p", false, &[(s, 0, 9)]);
    c.far_ready(s);
    c.lost();
    back(&mut c, "p", false, &[(s, 0, 9)]);
    assert_eq!(c.state, State::Live);
}

#[test]
fn going_back_keeps_what_came_in_one_piece_with_the_mistake() {
    let mut c = core();
    let a = client(&mut c);
    point(&mut c, "p");
    ask(&mut c, a, b"set k 1\nflushall\n");
    c.near_bytes(a, b"ok\nok\n");
    c.rewind(To::Before(b"flushall")).unwrap();
    assert_eq!(c.conns[&a].input.copy(0, 8), b"set k 1\n");
    assert_eq!((c.conns[&a].input.end(), c.end()), (8, 2));
    back(&mut c, "p", false, &[(a, 0, 0)]);
    assert_eq!((c.state.clone(), c.conns[&a].fed), (State::Live, 8));
}

/// How long a client takes that comes, asks and goes, with this many that did so before and are still in the log.
fn a_visit_after(before: usize) -> std::time::Duration {
    let mut c = core();
    point(&mut c, "p");
    let visit = |c: &mut Core| {
        let id = client(c);
        ask(c, id, b"q\n");
        c.near_bytes(id, b"r\n");
        c.far_ended(id);
        c.near_ended(id);
        c.near_closed(id);
        drain(c);
    };
    (0..before).for_each(|_| visit(&mut c));
    let some = |_| {
        let began = std::time::Instant::now();
        (0..50).for_each(|_| visit(&mut c));
        began.elapsed() / 50
    };
    let fastest = (0..5).map(some).min().unwrap();
    assert_eq!(c.conns.len(), before + 250);
    fastest
}

#[test]
fn those_who_left_long_ago_slow_nobody_down() {
    let (few, many) = (a_visit_after(100), a_visit_after(20_000));
    assert!(many < few * 20, "{few:?} with a hundred in the log, {many:?} with twenty thousand");
}

fn service(c: &mut Core) -> Id {
    let s = c.near_opened(9001);
    assert!(drain(c).contains(&Action::ConnectFar(s)));
    c.far_connected(s);
    s
}

#[test]
fn half_an_answer_does_not_pass_for_a_whole_one() {
    let mut c = core();
    point(&mut c, "p");
    let s = service(&mut c);
    c.near_bytes(s, b"get\n");
    c.far_ready(s);
    c.far_bytes(s, b"half of an ans");
    drain(&mut c);
    c.far_broke(s);
    assert_eq!(drain(&mut c), [Action::ResetNear(s)], "a break, and not an end");
    // A copy asks again, gets the same half, and sees the same break.
    c.lost();
    back(&mut c, "p", false, &[]);
    assert_eq!(c.near_opened(9001), s);
    c.near_bytes(s, b"get\n");
    assert_eq!(drain(&mut c), [Action::SendNear(s, b"half of an ans".into()), Action::ResetNear(s)]);
    assert_eq!(c.state, State::Live);
}

#[test]
fn a_service_that_is_not_there_is_not_one_that_has_nothing_to_say() {
    let mut c = core();
    let s = c.near_opened(9001);
    drain(&mut c);
    c.far_broke(s);
    assert_eq!(drain(&mut c), [Action::ResetNear(s)]);
}

#[test]
fn a_machine_that_talks_to_a_client_that_left_is_told() {
    let mut c = core();
    let a = client(&mut c);
    ask(&mut c, a, b"stream\n");
    c.near_bytes(a, b"tick\n");
    c.far_ended(a);
    drain(&mut c);
    c.near_bytes(a, b"tick\n");
    drain(&mut c);
    // The client's kernel answers that with a reset.
    c.far_broke(a);
    assert_eq!(drain(&mut c), [Action::ResetNear(a)]);
    c.near_bytes(a, b"tick\n");
    assert_eq!(c.conns[&a].output.end(), 10, "what it said before it knew is for nobody");
}

#[test]
fn a_break_waits_for_the_answer_to_the_last_request() {
    let mut c = core();
    let (a, b) = (client(&mut c), client(&mut c));
    ask(&mut c, a, b"incr\n");
    c.far_broke(a);
    c.far_ready(b);
    assert_eq!(drain(&mut c), [], "the next request could overtake it otherwise");
    c.near_bytes(a, b":1\n");
    assert_eq!(drain(&mut c), [Action::ResetNear(a), Action::ReadFar(b)]);
    // It does not wait for ever.
    c.far_silent(b);
    ask(&mut c, b, b"wait\n");
    c.far_broke(b);
    assert_eq!(drain(&mut c), []);
    c.tick(200);
    assert_eq!(drain(&mut c), [Action::ResetNear(b)]);
}

#[test]
fn a_client_that_broke_off_costs_nobody_a_turn() {
    let mut c = core();
    let (a, b) = (client(&mut c), client(&mut c));
    c.far_ready(a);
    c.far_broke(a);
    c.far_silent(a);
    c.far_ready(b);
    assert!(drain(&mut c).contains(&Action::ReadFar(b)), "without waiting for any time to go by");
}

#[test]
fn what_a_copy_says_after_a_break_is_not_believed() {
    let mut c = core();
    let a = client(&mut c);
    point(&mut c, "p");
    ask(&mut c, a, b"stream\n");
    c.near_bytes(a, b"tick\n");
    c.far_broke(a);
    drain(&mut c);
    let b = client(&mut c);
    ask(&mut c, b, b"q\n");
    c.lost();
    back(&mut c, "p", false, &[(a, 0, 0)]);
    c.near_bytes(a, b"tick\ntick\n");
    c.near_ended(a);
    c.near_connected(b);
    assert_eq!(c.state, State::Live);
    assert_eq!((c.conns[&a].output.end(), c.conns[&a].out_end), (5, None));
}

#[test]
fn a_request_that_kills_is_found_when_its_client_has_gone() {
    let mut c = core();
    let a = client(&mut c);
    point(&mut c, "p");
    ask(&mut c, a, b"BOOM\n");
    c.far_broke(a);
    for death in 1..=2 {
        // Its turn is over by then, so the break is in the log as well.
        c.tick(c.now() + 150);
        assert!(c.records().any(|(_, r)| r.kind == Kind::Break), "death {death}");
        c.lost();
        assert_eq!(c.is_trying(), death == 2);
        back(&mut c, "p", false, &[(a, 0, 0)]);
    }
    c.tick(c.now() + 2_000);
    assert_eq!(c.state, State::Live);
    assert_eq!(c.conns[&a].input.end(), 0);
}

#[test]
fn a_break_is_put_back_with_the_request_before_it() {
    let mut c = core();
    let (a, b) = (client(&mut c), client(&mut c));
    point(&mut c, "p");
    ask(&mut c, a, b"start a job\n");
    c.far_broke(a);
    c.tick(150);
    drain(&mut c);
    c.lost();
    back(&mut c, "p", false, &[(a, 0, 0), (b, 0, 0)]);
    ask(&mut c, b, b"jobs?\n");
    c.near_bytes(b, b"1\n");
    c.lost();
    assert!(c.is_trying());
    back(&mut c, "p", false, &[(a, 0, 0), (b, 0, 0)]);
    c.near_bytes(b, b"0\n");
    c.lost();
    assert!(!c.is_trying());
    let answers = [(a, Answer::Holds { read: 0, written: 0 }), (b, Answer::Holds { read: 0, written: 0 })].into();
    c.restored("p", false, &answers).unwrap();
    drain(&mut c);
    c.go_on();
    assert_eq!(drain(&mut c)[..2], [Action::SendNear(a, b"start a job\n".into()), Action::ResetNear(a)]);
}

/// What the machine says at port 1, or to a service at port 9, has to be in a point before it leaves.
fn covered(answers: Option<u32>) -> (Core, Id) {
    let mut c = core();
    c.covers = [1, 9].map(|port| Cover { port, answers }).into();
    let a = client(&mut c);
    point(&mut c, "p");
    (c, a)
}

#[test]
fn an_answer_waits_for_a_point_that_was_begun_after_it() {
    let (mut c, a) = covered(None);
    ask(&mut c, a, b"q\n");
    c.mark_begin("early", |_| 0).unwrap();
    c.near_bytes(a, b"r1\n");
    c.mark_end("early").unwrap();
    assert_eq!((drain(&mut c), c.waits_for_point()), (vec![], 1), "the point may be from before the answer");
    c.mark_begin("late", |_| 0).unwrap();
    assert_eq!(drain(&mut c), []);
    c.mark_end("late").unwrap();
    assert_eq!((drain(&mut c), c.waits_for_point()), (vec![Action::SendFar(a, b"r1\n".into())], 0));
}

#[test]
fn nobody_asks_where_answers_wait_for_a_point_that_is_about_to_begin() {
    let (mut c, a) = covered(None);
    let other = c.far_opened(2);
    c.near_connected(other);
    drain(&mut c);
    c.calm(true);
    c.far_ready(a);
    c.far_ready(other);
    assert_eq!(drain(&mut c), [Action::ReadFar(other)], "only this one waits for no point");
    c.far_bytes(other, b"q\n");
    c.near_bytes(other, b"r\n");
    drain(&mut c);
    c.calm(false);
    assert_eq!(drain(&mut c), [Action::ReadFar(a)]);
    c.far_bytes(a, b"q\n");
    c.calm(true);
    c.tick(60_000);
    drain(&mut c);
    c.far_ready(other);
    assert_eq!(drain(&mut c), [], "the turn lasts as long as the machine is kept from answering");
    c.near_bytes(a, b"r\n");
    assert_eq!(drain(&mut c), [Action::ReadFar(other)]);
}

#[test]
fn a_copy_may_say_another_thing_where_nobody_heard_the_first() {
    let (mut c, a) = covered(None);
    ask(&mut c, a, b"q\n");
    c.near_bytes(a, b"r1\n");
    c.lost();
    back(&mut c, "p", false, &[(a, 0, 0)]);
    c.near_bytes(a, b"r2, and more\n");
    assert_eq!((c.state.clone(), drain(&mut c)), (State::Live, vec![]));
    point(&mut c, "p2");
    // The first point is as good as before, but somebody heard the second answer by now.
    c.lost();
    back(&mut c, "p", false, &[(a, 0, 0)]);
    c.near_bytes(a, b"r3\n");
    assert!(matches!(c.state, State::Refused(_)), "{:?}", c.state);
}

#[test]
fn what_a_copy_took_back_is_there_again_for_the_next_one() {
    let (mut c, a) = covered(None);
    ask(&mut c, a, b"q\n");
    c.near_bytes(a, b"r1\n");
    let b = client(&mut c);
    ask(&mut c, b, b"q\n");
    c.mark_begin("p2", |_| 0).unwrap();
    c.mark_end("p2").unwrap();
    assert_eq!(drain(&mut c), [], "the machine may die of the other request");
    c.lost();
    back(&mut c, "p", false, &[(a, 0, 0)]);
    c.near_bytes(a, b"r2\n");
    // No request holds this, and the copy that is on its way does not notice the question.
    assert!(c.rewind(To::Before(b"nothing")).is_err());
    c.lost();
    back(&mut c, "p2", false, &[(a, 2, 3), (b, 2, 0)]);
    c.near_bytes(b, b"s\n");
    // The copy had said the first answer before, and the second one is newer than any point.
    assert_eq!((drain(&mut c), c.waits_for_point()), (vec![Action::SendFar(a, b"r1\n".into())], 1));
}

#[test]
fn only_the_opening_of_a_connection_waits() {
    let (mut c, a) = covered(Some(1));
    ask(&mut c, a, b"q\n");
    c.near_bytes(a, b"r1");
    c.near_bytes(a, b"\n");
    ask(&mut c, a, b"q\n");
    c.near_bytes(a, b"r2\n");
    assert_eq!(drain(&mut c), [], "nothing overtakes it");
    c.mark_begin("p2", |_| 0).unwrap();
    c.mark_end("p2").unwrap();
    assert_eq!(drain(&mut c), [Action::SendFar(a, b"r1\nr2\n".into())]);
    c.far_ready(a);
    drain(&mut c);
    c.far_bytes(a, b"q\n");
    c.near_bytes(a, b"r3\n");
    assert!(drain(&mut c).contains(&Action::SendFar(a, b"r3\n".into())));
}

#[test]
fn a_service_is_not_called_before_the_call_is_in_a_point() {
    let (mut c, a) = covered(None);
    ask(&mut c, a, b"q\n");
    let s = c.near_opened(9);
    c.near_bytes(s, b"key 1\n");
    assert_eq!(drain(&mut c), []);
    c.lost();
    back(&mut c, "p", false, &[(a, 0, 0)]);
    assert_eq!(c.state, State::Live, "nobody waits for a call that nobody heard of");
    let s = c.near_opened(9);
    c.near_bytes(s, b"key 2\n");
    c.tick(3_000);
    c.mark_begin("p2", |_| 0).unwrap();
    c.mark_end("p2").unwrap();
    assert_eq!(drain(&mut c), [Action::ConnectFar(s)]);
    c.far_connected(s);
    assert_eq!(drain(&mut c), [Action::SendFar(s, b"key 2\n".into())]);
}

/// Otherwise the answer is out, and the only point that has it kills every copy.
#[test]
fn only_the_time_in_which_the_machine_works_has_to_be_made_up_for() {
    let mut c = core();
    let a = client(&mut c);
    assert_eq!(c.behind(), None);
    point(&mut c, "p");
    c.tick(10_000);
    assert_eq!(c.behind(), Some(0));
    ask(&mut c, a, b"q\n");
    c.tick(10_040);
    c.near_bytes(a, b"r\n");
    c.tick(20_000);
    assert_eq!(c.behind(), Some(40));
    // One that waits for something that may never come is no work.
    ask(&mut c, a, b"wait\n");
    for now in (20_000..60_000).step_by(100) {
        c.tick(now);
    }
    assert_eq!(c.behind(), Some(1_040));
    point(&mut c, "p2");
    assert_eq!(c.behind(), Some(0));
}

#[test]
fn a_point_counts_once_the_machine_has_outlived_what_is_in_it() {
    let (mut c, a) = covered(None);
    let (b, r1) = (client(&mut c), Action::SendFar(a, b"r1\n".into()));
    for outlived in [false, true] {
        ask(&mut c, a, b"q\n");
        c.near_bytes(a, b"r1\n");
        ask(&mut c, b, b"dangerous\n");
        c.mark_begin("p2", |_| 0).unwrap();
        c.mark_end("p2").unwrap();
        assert_eq!(drain(&mut c), []);
        if outlived {
            c.tick(c.next_tick().unwrap());
        } else {
            c.near_bytes(b, b"fine\n");
        }
        assert!(drain(&mut c).contains(&r1), "after {} ms", c.now());
        point(&mut c, "p3");
        c.forget("p2").unwrap();
        c.forget("p3").unwrap();
        c.near_bytes(b, b"fine\n");
        drain(&mut c);
    }
}

/// A second machine goes on from this point. Each connection has read and written this much there.
fn beside(c: &mut Core, name: &str, holds: &[(Id, u64, u64)]) {
    let answers = holds.iter().map(|(id, read, written)| (*id, Answer::Holds { read: *read, written: *written })).collect();
    c.follow(name, &answers).unwrap();
    c.go_on_beside();
}

fn fed(c: &mut Core) -> Vec<u8> {
    let sent = |a| if let Action::SendNear(_, bytes) = a { bytes } else { Vec::new() };
    c.take_second_actions().into_iter().flat_map(sent).collect()
}

#[test]
fn the_second_machine_gets_a_request_once_the_first_one_answered_or_outlived_it() {
    let mut c = core();
    let a = client(&mut c);
    point(&mut c, "p");
    beside(&mut c, "p", &[(a, 0, 0)]);
    ask(&mut c, a, b"one\n");
    assert_eq!(fed(&mut c), b"");
    c.near_bytes(a, b"1\n");
    assert_eq!(fed(&mut c), b"one\n");
    c.second_bytes(a, b"1\n");
    ask(&mut c, a, b"wait\n");
    c.tick(1_900);
    assert_eq!(fed(&mut c), b"");
    c.tick(2_100);
    assert_eq!(fed(&mut c), b"wait\n");
    assert_eq!(c.following().map(|f| f.compared), Some(2));
}

#[test]
fn a_second_machine_that_differs_or_stands_still_costs_the_first_one_nothing() {
    for quiet in [false, true] {
        let mut c = core();
        let a = client(&mut c);
        point(&mut c, "p");
        beside(&mut c, "p", &[(a, 0, 0)]);
        ask(&mut c, a, b"one\n");
        c.near_bytes(a, b"1\n");
        if quiet {
            (1..=13).for_each(|s| c.tick(s * 900));
        } else {
            c.second_bytes(a, b"2\n");
        }
        assert_eq!(c.following(), None);
        assert!(
            c.second_why().is_some_and(|why| why.contains(if quiet { "said nothing" } else { "now says \"2" })),
            "{:?}",
            c.second_why()
        );
        assert_eq!(c.state, State::Live);
        c.lost();
        assert!(c.take_over().is_err());
        back(&mut c, "p", false, &[(a, 0, 0)]);
        c.near_bytes(a, b"1\n");
        assert_eq!(c.state, State::Live);
    }
}

#[test]
fn a_second_machine_that_takes_over_answers_what_the_first_one_left_open() {
    let mut c = core();
    let a = client(&mut c);
    point(&mut c, "p");
    beside(&mut c, "p", &[(a, 0, 0)]);
    ask(&mut c, a, b"one\n");
    c.near_bytes(a, b"1\n");
    c.second_bytes(a, b"1\n");
    ask(&mut c, a, b"two\n");
    drain(&mut c);
    c.lost();
    drain(&mut c);
    c.take_over().unwrap();
    c.go_on();
    let sent = drain(&mut c);
    assert!(sent.contains(&Action::SendNear(a, b"two\n".to_vec())), "{sent:?}");
    assert_eq!(c.state, State::Live);
    c.near_bytes(a, b"2\n");
    assert!(drain(&mut c).contains(&Action::SendFar(a, b"2\n".to_vec())));
    // The point is still one of this machine, as it did all that the first one did.
    c.lost();
    back(&mut c, "p", false, &[(a, 0, 0)]);
    c.near_bytes(a, b"1\n2\n");
    assert_eq!(c.state, State::Live);
}

#[test]
fn a_second_machine_goes_on_behind_what_nobody_had_read_at_its_point() {
    for heard in [true, false] {
        let mut c = core();
        let a = client(&mut c);
        ask(&mut c, a, b"one\n");
        // The first machine had said the answer by then, and it was still in the kernel here.
        point(&mut c, "p");
        beside(&mut c, "p", &[(a, 4, 2)]);
        if heard {
            c.near_bytes(a, b"1\n");
            assert_eq!(c.following().map(|f| f.cursor), Some(c.end()), "{:?}", c.second_why());
        }
        c.lost();
        assert_eq!(c.take_over().is_ok(), heard);
    }
}

#[test]
fn a_second_machine_may_have_said_half_an_answer_or_one_that_came_first_here() {
    let mut c = core();
    let (a, b) = (client(&mut c), client(&mut c));
    ask(&mut c, a, b"slow\n");
    c.tick(c.now() + 200);
    ask(&mut c, b, b"slow\n");
    point(&mut c, "p");
    beside(&mut c, "p", &[(a, 5, 0), (b, 5, 0)]);
    c.near_bytes(a, b"1\n");
    // Here the second machine is the quicker one, and then the first one says that too.
    c.second_bytes(b, b"2\n");
    c.near_bytes(b, b"2\n");
    c.lost();
    drain(&mut c);
    c.take_over().unwrap();
    c.go_on();
    c.near_bytes(a, b"1\n");
    assert_eq!(c.state, State::Live);

    ask(&mut c, b, b"next\n");
    point(&mut c, "q");
    beside(&mut c, "q", &[(a, 5, 2), (b, 10, 2)]);
    c.second_bytes(b, b"hal");
    c.lost();
    drain(&mut c);
    c.take_over().unwrap();
    c.go_on();
    c.near_bytes(b, b"f\n");
    assert_eq!((drain(&mut c), c.state), (vec![Action::SendFar(b, b"hal".into()), Action::SendFar(b, b"f\n".into())], State::Live));
}

#[test]
fn a_second_machine_is_no_use_if_no_point_would_be_one_of_it() {
    let (mut c, a) = covered(None);
    let b = client(&mut c);
    beside(&mut c, "p", &[(a, 0, 0), (b, 0, 0)]);
    ask(&mut c, a, b"q\n");
    c.near_bytes(a, b"r1\n");
    ask(&mut c, b, b"q\n");
    point(&mut c, "p2");
    assert_eq!(drain(&mut c), [], "the machine may die of the other request");
    c.forget("p").unwrap();
    c.lost();
    let why = c.take_over().unwrap_err();
    assert!(why.contains("no point would be left"), "{why}");
    back(&mut c, "p2", false, &[(a, 2, 3), (b, 2, 0)]);
    c.near_bytes(b, b"s\n");
    assert_eq!((drain(&mut c), c.state), (vec![Action::SendFar(a, b"r1\n".into())], State::Live));
}

#[test]
fn a_second_machine_that_falls_behind_goes_before_any_point_does() {
    let mut c = core();
    c.limit = 100_000;
    let a = client(&mut c);
    point(&mut c, "p");
    beside(&mut c, "p", &[(a, 0, 0)]);
    // It never answers the first of these, so it needs all that comes after it.
    for size in [10, 60_000] {
        ask(&mut c, a, &vec![7; size]);
        c.near_bytes(a, b"ok");
    }
    point(&mut c, "q");
    c.forget("p").unwrap();
    c.relieve();
    assert!(c.following().is_some());
    ask(&mut c, a, &[7; 60_000]);
    c.near_bytes(a, b"ok");
    c.relieve();
    assert_eq!(c.following(), None);
    assert_eq!(c.points.iter().map(|p| &p.name).collect::<Vec<_>>(), ["q"]);
}

// --- Queued turns ---

/// Three clients that were answered once.
fn queued() -> (Core, [Id; 3]) {
    let mut c = Core::new(Turns::Queued { patience: 1_000 });
    c.tick(1);
    let ids = [0; 3].map(|_| client(&mut c));
    for id in ids {
        says(&mut c, id, b"hello\n");
        c.near_bytes(id, b"yes\n");
    }
    (c, ids)
}

/// Whether the gate asks this client now for what it has to say.
fn may_speak(core: &mut Core, id: Id) -> bool {
    core.far_ready(id);
    drain(core).contains(&Action::ReadFar(id))
}

fn says(core: &mut Core, id: Id, bytes: &[u8]) {
    assert!(may_speak(core, id), "{id} has to wait");
    core.far_bytes(id, bytes);
    drain(core);
}

#[test]
fn an_answered_client_speaks_beside_others_once_a_later_request_was_answered() {
    let (mut c, [a, b, d]) = queued();
    says(&mut c, a, b"1\n");
    says(&mut c, b, b"1\n");
    // The last one that was answered may still be on the list, ahead of both.
    assert!(!may_speak(&mut c, d));
    c.near_bytes(a, b"1\n");
    assert!(drain(&mut c).contains(&Action::ReadFar(d)));
}

#[test]
fn a_request_that_a_server_may_read_in_parts_has_the_machine_to_itself() {
    for (length, alone) in [(4_096, false), (4_097, true)] {
        let (mut c, [a, b, _]) = queued();
        says(&mut c, a, &vec![b'x'; length]);
        assert_eq!(!may_speak(&mut c, b), alone, "{length} bytes");
        c.near_bytes(a, b"1\n");
        assert_eq!(drain(&mut c).contains(&Action::ReadFar(b)), alone, "{length} bytes");
    }
}

#[test]
fn half_a_request_keeps_its_sender_waiting_for_two_answers_to_others() {
    let (mut c, [a, b, d]) = queued();
    // This one does not wait for answers, and the gate has seen that.
    says(&mut c, a, b"1\n2\n");
    c.near_bytes(a, b"1\n");
    c.near_bytes(a, b"2\n");
    says(&mut c, a, b"3\n4\n");
    c.near_bytes(a, b"3\n");
    says(&mut c, a, b"5");
    c.near_bytes(a, b"4\n");
    c.tick(20);
    // A copy may read this one together with the half before it. Then that one is still on the list.
    says(&mut c, b, b"1\n");
    c.near_bytes(b, b"1\n");
    says(&mut c, d, b"1\n");
    assert!(!may_speak(&mut c, a));
    c.near_bytes(d, b"1\n");
    assert!(drain(&mut c).contains(&Action::ReadFar(a)));
}

#[test]
fn that_a_machine_was_quick_to_read_says_nothing_of_its_copies() {
    let (mut c, [a, b, d]) = queued();
    says(&mut c, a, b"1\n2\n");
    says(&mut c, b, b"1\n");
    c.near_bytes(a, b"1\n");
    c.near_bytes(b, b"1\n");
    c.near_bytes(a, b"2\n");
    says(&mut c, a, b"3\n");
    c.near_bytes(a, b"3\n");
    // By now it has read that surely, and so it has waited since it answered the other one. A copy may not have.
    c.tick(20);
    says(&mut c, d, b"1\n");
    assert!(!may_speak(&mut c, b));
}

/// What the next gate finds, after this one died.
fn next_gate(c: &mut Core, disk: &mut Vec<Entry>) -> Core {
    disk.extend(c.take_entries());
    let mut again = Core::resume(Turns::Strict { patience: 100 }, disk.iter().cloned());
    again.tick(c.now());
    again
}

/// The log on disk as it is when it was just written anew.
fn anew(c: &mut Core) -> Vec<Entry> {
    let mut disk = Vec::new();
    c.take_entries();
    let put: Result<(), ()> = c.snapshot(|e| {
        disk.push(e);
        Ok(())
    });
    put.unwrap();
    disk
}

#[test]
fn what_a_client_does_not_have_yet_outlives_its_point_and_the_gate() {
    let mut c = core();
    let a = client(&mut c);
    c.far_known(a);
    let mut disk = anew(&mut c);
    disk.push(Entry::Far { id: a, cookie: 0, ends: ENDS });
    point(&mut c, "p");
    ask(&mut c, a, b"q\n");
    c.near_bytes(a, b"0123456789");
    c.far_lacks(a, 6);
    point(&mut c, "q");
    c.forget("p").unwrap();
    assert_eq!(c.first(), c.end(), "no point needs any of it");
    let mut disk = [anew(&mut c), disk.split_off(disk.len() - 1)].concat();
    let mut again = next_gate(&mut c, &mut disk);
    again.far_is_back(a, 5);
    assert_eq!(again.take_actions(), [Action::SendFar(a, b"56789".into())], "without waiting for the machine");
    again.far_lacks(a, 0);
    back(&mut again, "q", false, &[(a, 2, 10)]);
    point(&mut again, "r");
    assert_eq!(again.conns[&a].output.base(), 10, "now nobody needs it");
}

#[test]
fn who_reads_slowly_costs_no_point() {
    let mut c = core();
    c.limit = 100_000;
    let a = client(&mut c);
    c.far_known(a);
    for name in ["o", "p", "q"] {
        ask(&mut c, a, b"q\n");
        c.near_bytes(a, &[7; 60_000]);
        point(&mut c, name);
        if c.points.len() > 1 {
            let oldest = c.points[0].name.clone();
            c.forget(&oldest).unwrap();
        }
    }
    c.relieve();
    assert_eq!((c.points.len(), c.conns[&a].output.base()), (1, 0));
}

#[test]
fn whoever_had_the_turn_when_the_gate_died_has_it_again() {
    for written_anew in [false, true] {
        let mut c = core();
        let (a, b) = (c.far_opened(1), c.far_opened(1));
        c.near_connected(a);
        c.near_connected(b);
        c.mark_begin("p", |_| 0).unwrap();
        c.mark_end("p").unwrap();
        let mut disk = c.take_entries();
        c.far_ready(a);
        c.far_bytes(a, b"q\n");
        if written_anew {
            // The point has the question, so the log begins after it.
            c.mark_begin("q", |_| 0).unwrap();
            c.mark_end("q").unwrap();
            c.forget("p").unwrap();
            disk = anew(&mut c);
        }
        let mut again = next_gate(&mut c, &mut disk);
        again.far_is_back(a, 0);
        again.far_is_back(b, 0);
        back(&mut again, if written_anew { "q" } else { "p" }, false, &[(a, if written_anew { 2 } else { 0 }, 0), (b, 0, 0)]);
        assert_eq!(again.state, State::Live);
        again.far_ready(b);
        assert_eq!(again.take_actions(), [], "the first question has no answer yet");
        again.near_bytes(a, b"r\n");
        assert!(again.take_actions().contains(&Action::ReadFar(b)));
    }
}

#[test]
fn a_service_is_called_by_the_next_gate_if_the_last_one_did_not_get_to_it() {
    let mut c = core();
    point(&mut c, "p");
    let mut disk = anew(&mut c);
    let s = c.near_opened(2);
    c.near_bytes(s, b"charge\n");
    let mut again = next_gate(&mut c, &mut disk);
    again.far_unasked(s);
    assert_eq!(again.take_actions(), [Action::ConnectFar(s)]);
    // The machine dies once more before it caught up, and the call stays in the log.
    again.lost();
    assert!(again.conns.contains_key(&s));
    again.far_connected(s);
    back(&mut again, "p", false, &[]);
    assert_eq!(again.near_opened(2), s);
    again.near_bytes(s, b"charge\n");
    assert_eq!(again.take_actions(), [Action::SendFar(s, b"charge\n".into())]);
}

#[test]
fn what_was_heard_is_not_taken_back_by_a_gate_that_counts_answers_anew() {
    let (mut c, a) = covered(Some(1));
    c.far_known(a);
    ask(&mut c, a, b"q\n");
    c.near_bytes(a, b"secret\n");
    c.tick(5_000);
    point(&mut c, "q");
    c.tick(10_000);
    c.forget("p").unwrap();
    // The first answer is in no record any more, and the second one leaves at once.
    let mut disk = anew(&mut c);
    ask_and_keep(&mut c, a, &mut disk);
    assert_eq!(c.owed().count(), 0);
    assert_eq!(next_gate(&mut c, &mut disk).owed().count(), 0);
}

#[test]
fn what_nobody_had_read_when_the_gate_died_is_in_the_log() {
    let mut c = core();
    let (a, b) = (client(&mut c), client(&mut c));
    let mut disk = anew(&mut c);
    for id in [a, b] {
        ask(&mut c, id, b"q\n");
        c.near_bytes(id, b"01");
        disk.extend(c.take_entries());
        disk.push(Entry::Unread { id, at: 2, bytes: b"2345".to_vec() });
    }
    // Some of it was read later, and then there was more.
    c.near_bytes(a, b"23");
    disk.extend(c.take_entries());
    disk.push(Entry::Unread { id: a, at: 6, bytes: b"67".to_vec() });
    c.far_broke(b);
    let again = next_gate(&mut c, &mut disk);
    let said = |id| again.conns[&id].output.copy(0, again.conns[&id].output.end());
    assert_eq!((said(a), said(b)), (b"01234567".to_vec(), b"01".to_vec()));
}

#[test]
fn a_point_goes_that_may_hold_what_was_taken_back_though_it_was_read_after_it() {
    for ahead in [true, false] {
        let (mut c, a) = covered(None);
        ask(&mut c, a, b"q\n");
        c.mark_begin("q", |_| 0).unwrap();
        if ahead {
            // The machine had said something by then, and it was still in the kernel here.
            c.is_ahead("q");
        }
        c.mark_end("q").unwrap();
        c.near_bytes(a, b"one\n");
        c.lost();
        back(&mut c, "p", false, &[(a, 0, 0)]);
        c.near_bytes(a, b"two\n");
        assert_eq!(c.state, State::Live);
        let left: Vec<_> = c.points.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(left, if ahead { vec!["p"] } else { vec!["p", "q"] });
    }
}

#[test]
fn queued_requests_that_the_last_gate_let_through_keep_the_others_waiting() {
    let (mut c, [a, b, d]) = queued();
    point(&mut c, "p");
    let mut disk = anew(&mut c);
    for id in [a, b] {
        assert!(may_speak(&mut c, id));
        c.far_bytes(id, b"1\n");
        disk.extend(c.take_entries());
    }
    let mut c = Core::resume(Turns::Queued { patience: 1_000 }, disk);
    c.tick(c.now());
    [a, b, d].iter().for_each(|id| c.far_is_back(*id, 4));
    back(&mut c, "p", false, &[(a, 6, 4), (b, 6, 4), (d, 6, 4)]);
    assert_eq!(c.state, State::Live);
    assert!(!may_speak(&mut c, d));
    c.near_bytes(a, b"1\n");
    assert!(!may_speak(&mut c, d), "the machine may have both on its list, in any order");
    c.near_bytes(b, b"1\n");
    // No more of these answers comes.
    c.tick(c.now() + 20);
    assert!(drain(&mut c).contains(&Action::ReadFar(d)));
}
