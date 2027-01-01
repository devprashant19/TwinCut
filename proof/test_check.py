#!/usr/bin/env python3
"""Whether check.py finds what is wrong with a history, and says the right thing about it.

    python3 proof/test_check.py

A history is made with clients.py and server.py, and then spoiled in one way after the other. The histories in
evidence/live are spoiled in the same ways, as long as they are not too long for that.
"""
import contextlib, copy, hashlib, io, json, os, socket, subprocess, sys, tempfile, time, unittest
import check, history

HERE = os.path.dirname(os.path.abspath(__file__))
LIVE = os.path.join(HERE, "../evidence/live")

def record():
    with tempfile.TemporaryDirectory() as d, subprocess.Popen([sys.executable, HERE + "/server.py", "0"], stdout=subprocess.PIPE, text=True) as server:
        try: subprocess.run([sys.executable, HERE + "/clients.py", f"127.0.0.1:{int(server.stdout.readline())}", "--clients", "4", "--seconds", "1.5", "--rate", "100", "--tickets", "--out", d + "/h"], check=True, capture_output=True)
        finally: server.kill()
        return list(history.plain(d + "/h"))

def is_total(r): return r.get("ask") == ["INCR", "total"]
def middle(rows, fits):
    at = [i for i, r in enumerate(rows) if fits(r)]
    return at[len(at) // 2]
def end_of(rows, who): return next(i for i, r in enumerate(rows) if r.get("client") == who and "end" in r)

def removed(rows):
    "one write that a client was told of is not in the history"
    del rows[middle(rows, is_total)]; return dict(lost=1)
def last_removed(rows):
    "the same with the last one, after which no other number shows the gap"
    top = max(r["answer"] for r in rows if is_total(r))
    del rows[middle(rows, lambda r: is_total(r) and r["answer"] == top)]; return dict(lost=1)
def forgotten(rows):
    "the server counts one write less in the end than it told its clients"
    next(r for r in rows if "final" in r)["final"] -= 1; return dict(forgotten=1)
def list_lost_one(rows):
    "one write that a client was told of is gone from its list in the end"
    r = [r for r in rows if r.get("ask", [""])[0] == "LRANGE"][-1]; del r["answer"][len(r["answer"]) // 2]; return dict(wrong={"list": 1})
def doubled(rows):
    "two clients are told the same number, and so nobody is told the one after it"
    at = middle(rows, is_total); n = rows[at]["answer"]
    after = next(r for r in rows if is_total(r) and r["answer"] == n + 1); after["answer"] = n
    # If it was asked for after the other one was told, that shows as well.
    return dict(doubled=1, lost=1, **(dict(wrong={"back in time": 1}) if after["asked"] > rows[at]["told"] else {}))
def done_twice(rows):
    "one write is carried out twice"
    who = rows[0]["client"]; mine = [r for r in rows if r.get("client") == who and r.get("ask", [""])[:2] == ["RPUSH", f"list:{who}"]]
    for r in mine[len(mine) // 2:]: r["answer"] += 1
    return dict(wrong={"list length": len(mine) - len(mine) // 2})
def from_the_future(rows):
    "a client is told a number that belongs to a question which nobody has asked yet"
    at = middle(rows, is_total); r = rows[at]
    later = next(x for x in rows[at:] if is_total(x) and x["asked"] > r["told"]); r["answer"], later["answer"] = later["answer"], r["answer"]
    late = sum(is_total(x) and x["asked"] > r["told"] and x["answer"] < r["answer"] for x in rows); assert late > 0
    return dict(wrong={"back in time": late})
def stale(rows):
    "a client reads what its key held before"
    at = middle(rows, lambda r: r.get("ask", [""])[0] == "GET"); who, n = rows[at]["client"], rows[at]["n"]; rows[at]["answer"] = f"{who}-{n - 5}"; return dict(wrong={"get": 1})
def broke(rows):
    "one connection broke, and its client did not connect again"
    who = rows[0]["client"]; rows[end_of(rows, who)].update(end="broken", why="ConnectionResetError()"); return dict(broken=1, breaks=1)
def silent(rows):
    "one client never got its last answer"
    who = rows[0]["client"]; del rows[end_of(rows, who)]; rows.append(dict(end="stuck", clients=1)); rows.append(rows.pop(-2)); return dict(broken=1)
def swapped(rows):
    "two tickets have changed hands since their clients drew them"
    held = next(r for r in rows if "tickets" in r)["tickets"]; held[3], held[4] = held[4], held[3]; return dict(wrong={"ticket": 2})
SPOILS = [removed, last_removed, forgotten, list_lost_one, doubled, done_twice, from_the_future, stale, broke, silent]
# What a verdict only counts, and does not hold against anyone.
COUNTS = {"ok", "answers", "acknowledged_writes", "counted", "longest_wait_s", "answers_per_second"}

class Histories(unittest.TestCase):
    @classmethod
    def setUpClass(cls): cls.rows = record()

    def spoil(self, rows):
        good, _ = check.judge(rows)
        self.assertTrue(good["ok"], good)
        ways = SPOILS + [swapped] * any("tickets" in r for r in rows)
        for way in ways:
            with self.subTest(way.__doc__):
                bad = copy.deepcopy(rows); faults = way(bad); found, _ = check.judge(bad)
                self.assertFalse(found["ok"])
                self.assertEqual({k: v for k, v in found.items() if v != good[k] and k not in COUNTS}, faults)
        print(f"{len(rows)} lines, spoiled in {len(ways)} ways: each was found, and nothing else")

    def test_each_spoiled_history_is_refused_for_what_is_wrong_with_it(self): self.spoil(self.rows)

    def test_the_saved_histories_too(self):
        for file in sorted(os.listdir(LIVE)):
            path = os.path.join(LIVE, file)
            if not file.endswith(".history.json.gz") or os.path.getsize(path) > 1 << 20: continue
            h = history.load(path)
            if h["format"] != history.FORMAT: continue
            rows = list(history.unpack(h))
            if check.judge(rows)[0]["ok"] and not any("unknown" in r for r in rows):
                with self.subTest(file): self.spoil(rows)

    def test_nothing_is_left_out_of_a_packed_history(self):
        odd = [dict(client="0.1", n=7, ask=["RPUSH", "list:0.1", "7"], answer="-ERR {client} 0.1 7", asked=5.000001, told=5.000002),
               dict(client="0.1", n=7, ask=["LRANGE", "list:0", "-7", "-1"], answer=["1", "2", "x", "07"], asked=4.0, told=4.5),
               dict(client=7, n=7, ask=["GET", "7-7"], answer=None, asked=6.0, told=6.25), dict(client=7, n=8, ask=["INCR", "total"], unknown=True, asked=7.5),
               dict(client=7, end="broken", rounds=8, why="'"), dict(final=None)]
        for rows in (self.rows, odd, odd[4:]):
            self.assertEqual(list(history.unpack(json.loads(json.dumps(history.pack(rows))))), rows)

    def test_a_question_without_an_answer_may_have_been_done_or_not(self):
        ask = lambda who, n, at, **k: dict(client=who, n=n, ask=["INCR", "total"], asked=at, **k)
        for final, ok in ((1, False), (2, True), (3, True), (4, False)):
            rows = [ask(0, 1, 1.0, answer=1, told=1.1), ask(0, 2, 1.2, unknown=True), dict(client=0, end="broken", rounds=2),
                    ask("0.1", 3, 2.0, answer=2 if final < 3 else 3, told=2.1), dict(client="0.1", end="whole", rounds=3), dict(final=final), dict(seconds=2)]
            self.assertEqual(check.judge(rows)[0]["ok"], ok, final)

class Clients(unittest.TestCase):
    def test_who_still_waits_once_they_are_told_to_stop_has_the_grace_and_no_longer(self):
        with tempfile.TemporaryDirectory() as d, socket.create_server(("127.0.0.1", 0)) as server:
            stop = d + "/done"
            clients = subprocess.Popen([sys.executable, HERE + "/clients.py", f"127.0.0.1:{server.getsockname()[1]}", "--clients", "2", "--seconds", "600", "--stop", stop, "--grace", "1", "--out", d + "/h"], stdout=subprocess.PIPE, text=True)
            self.addCleanup(clients.kill)
            # They are heard, and never answered.
            held = [server.accept()[0] for _ in range(2)]; server.close()
            time.sleep(1.5); self.assertIsNone(clients.poll())
            open(stop, "w").close(); began = time.monotonic()
            said = json.loads(clients.communicate(timeout=15)[0])
            self.assertEqual(said["stuck"], 2); self.assertGreater(time.monotonic() - began, .9)
            for s in held: s.close()
            verdict = check.judge(list(history.plain(d + "/h")))[0]
            self.assertEqual((verdict["ok"], verdict["broken"], verdict["unanswered"]), (False, 2, 2))

class Evidence(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory(); self.addCleanup(d.cleanup); self.dir = d.name

    def put(self, name, verdict, h, **more):
        file = f"{name}.history.json.gz"; history.write(os.path.join(self.dir, file), h)
        with open(os.path.join(self.dir, file), "rb") as f: digest = hashlib.sha256(f.read()).hexdigest()
        self.save(name, verdict=verdict, history=dict(file=file, sha256=digest), **more)
    def save(self, name, **k):
        with open(os.path.join(self.dir, name + ".json"), "w") as f: json.dump(k, f)
    def look(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out): ok = check.evidence(self.dir)
        return ok, out.getvalue()

    def test_a_verdict_is_held_against_its_history(self):
        rows = [dict(client=0, n=1, ask=["INCR", "total"], answer=1, asked=1.0, told=1.5), dict(client=0, end="whole", rounds=1), dict(final=1), dict(answers=1, seconds=1.0)]
        good, h = check.judge(rows)[0], history.pack(rows)
        self.save("old", verdict=good)
        self.put("new", good, h); ok, said = self.look()
        self.assertTrue(ok); self.assertIn("the same again", said); self.assertIn("no history was kept", said); self.assertIn("1 verdicts are what", said)
        self.put("new", {**good, "acknowledged_writes": 2}, h); ok, said = self.look()
        self.assertFalse(ok); self.assertIn("acknowledged_writes: the verdict says 2, the history shows 1", said)
        self.put("new", good, h); history.write(os.path.join(self.dir, "new.history.json.gz"), history.pack(rows[:3])); ok, said = self.look()
        self.assertFalse(ok); self.assertIn("is not the file", said)
        os.remove(os.path.join(self.dir, "new.history.json.gz")); ok, said = self.look()
        self.assertFalse(ok); self.assertIn("is not there", said)
        self.save("new", results=[]); history.write(os.path.join(self.dir, "spare.history.json.gz"), h); ok, said = self.look()
        self.assertFalse(ok); self.assertIn("no verdict names this history", said)

    def test_harm_is_harm_unless_the_run_was_to_show_it(self):
        rows = [dict(client=0, n=1, asked=0, told=1, ask=["INCR", "total"], answer=1), dict(client=0, n=2, asked=2, told=3, ask=["INCR", "total"], answer=2), dict(client=0, end="whole"), dict(final=1, seconds=3)]
        bad, h = check.judge(rows)[0], history.pack(rows)
        self.assertEqual((bad["ok"], bad["forgotten"]), (False, 1))
        self.put("rounds", bad, h); ok, said = self.look()
        self.assertFalse(ok); self.assertIn("1 verdicts are what", said); self.assertIn("In 1 others they were", said)
        self.save("rounds", results=[]); os.remove(os.path.join(self.dir, "rounds.history.json.gz"))
        self.put("plain", bad, h); ok, said = self.look()
        self.assertTrue(ok, said); self.assertIn("In 1 of them", said); self.assertIn("In 0 others", said)

    def test_clients_left_without_an_answer_are_a_fault_unless_the_run_was_to_show_it(self):
        rows = [dict(client=0, n=1, asked=0, told=1, ask=["INCR", "total"], answer=1), dict(client=0, n=2, asked=2, ask=["INCR", "total"], unknown=True), dict(client=0, end="stuck", clients=1)]
        bad, h = check.judge(rows)[0], history.pack(rows)
        self.assertEqual((bad["ok"], bad["forgotten"], check.harm(bad)), (False, None, {}))
        self.put("rounds", bad, h); ok, said = self.look()
        self.assertFalse(ok); self.assertIn("nobody could ask how many are gone", said); self.assertIn("In 1 clients were left without an answer", said)
        # With free turns a copy may be refused, and the run says so. In any other way it is a fault all the same.
        self.put("rounds", bad, h, turns="free"); self.assertFalse(self.look()[0])
        self.put("rounds", bad, h, turns="strict", refused="it says 7"); self.assertFalse(self.look()[0])
        self.put("rounds", bad, h, turns="free", refused="it says 7"); ok, said = self.look(); self.assertTrue(ok, said)

    def test_a_run_may_say_why_it_has_no_history(self):
        self.save("full", verdict=dict(ok=True, acknowledged_writes=5), history=dict(none="it has 9.0 MB even when it is packed, and up to 8 are kept"))
        self.save("rounds-failed-1", failed="no point brought it back", history=dict(none="the clients did not end")); ok, said = self.look()
        self.assertTrue(ok); self.assertIn("no history kept: it has 9.0 MB", said); self.assertIn("no history kept: the clients did not end", said)
        self.assertIn("0 verdicts are what their histories show, 0 are not. 2 have no history", said)
        # That it names one which is not there is something else.
        self.save("full", verdict=dict(ok=True, acknowledged_writes=5), history=dict(file="full.history.json.gz", sha256="")); self.assertFalse(self.look()[0])

    def test_the_orders_and_the_transactions_are_counted_again(self):
        order = dict(id=1, buyer=0, n=1, amount=1, receipt="r")
        h = dict(format="orders 1", told=[order], broken=[], list=[order], longest_wait_ms=3, charges=[dict(order=1, amount=1, receipt="r")])
        good = check.judge_orders(h); self.assertEqual((good["confirmed"], good["charged_twice"], good["wrong_receipt"]), (1, 0, 0))
        self.put("orders", good, h); self.assertTrue(self.look()[0])
        self.put("orders", good, {**h, "charges": h["charges"] * 2}); ok, said = self.look()
        self.assertFalse(ok); self.assertIn("charged_twice: the verdict says 0, the history shows 1", said)
        h = dict(format="pgbench 1", pgbench="number of transactions actually processed: 2\nnumber of failed transactions: 0 (0.000%)", history=[[1, 5], [2, 7]], accounts=[[1, 5], [2, 7]], open_transaction=["41", "42"])
        good = check.judge_pgbench(h); self.assertTrue(good["accounts_match_history"]); self.assertEqual((good["pgbench_counted"], good["failed"]), (2, 0))
        self.put("orders", good, h); self.assertTrue(self.look()[0])
        self.put("orders", good, {**h, "history": h["history"][:1]}); self.assertFalse(self.look()[0])

    def test_the_visits_are_counted_again(self):
        h = dict(format="visits 1", told=[["0.1", 1, 0, 2.5], ["1.1", 2, 1, 3], ["0.2", 3, 4, 5]], broken=[], seconds=1, list=["0.1", "1.1", "0.2"])
        faults = lambda **other: {k: v for k, v in check.judge_visits({**h, **other}).items() if k in ("number_given_twice", "number_of_somebody_else", "counted_and_not_told", "door_closed") and v}
        good = check.judge_visits(h); self.assertEqual((good["visits"], good["visits_per_second"], good["longest_wait_ms"], faults()), (3, 3, 3, {}))
        self.put("visits", good, h); self.assertTrue(self.look()[0])
        # One whom the door forgot, and whose number somebody else was given.
        self.assertEqual(faults(list=["0.1", "0.2"], told=[*h["told"][:2], ["0.2", 2, 4, 5]]), dict(number_given_twice=1, number_of_somebody_else=1))
        self.assertEqual(faults(list=[*h["list"], "1.2"]), dict(counted_and_not_told=1))
        self.assertEqual(faults(told=h["told"][:2], list=h["list"][:2], broken=[["0.2", "ECONNRESET", 4, 5]]), dict(door_closed=1))
        self.assertEqual(faults(list=["0.1", "1.1"])["number_of_somebody_else"], 1)

if __name__ == "__main__": unittest.main()
