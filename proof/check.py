#!/usr/bin/env python3
"""Reads a history and says whether one server, asked every question once, could have given it.
It shares no code with the gate or the clients.

    check.py history.jsonl [--clients 8]     one history, as clients.py wrote it or packed by history.py
    check.py evidence/live/                  every history kept there, whether the saved verdict is what it shows, and
                                             whether clients were told anything wrong in a run that was not to show that

It needs Python and nothing else.
"""
import argparse, collections, hashlib, json, os, re, sys
from history import load, read, unpack

def base(client): return str(client).split(".")[0]

def judge(lines, clients=None):
    """The verdict, and the first example of each thing that is wrong."""
    wrong, examples = collections.Counter(), {}
    def bad(kind, r):
        wrong[kind] += 1
        examples.setdefault(kind, r)
    answers = writes = unknown = open_totals = stuck = 0
    ends, askers, reconnected, totals = [], set(), set(), []
    lists, keys, maybe = collections.defaultdict(list), {}, {}
    since, longest, final, seconds = {}, 0.0, None, None
    tickets, holds = [], None
    for r in lines:
        who = base(r.get("client", ""))
        if "." in str(r.get("client", "")): reconnected.add(who)
        if "ask" not in r:
            if "end" in r and "client" in r: ends.append((who, r["end"]))
            elif r.get("end") == "stuck": stuck += r["clients"]
            if final is None: final = r.get("final")
            if holds is None: holds = r.get("tickets")
            seconds = r.get("seconds")
            continue
        op, key, *rest = r["ask"]
        # How long anyone waited: from a question to the answer, or to the next answer that this client got at all.
        since.setdefault(who, r["asked"])
        # Asked over a connection that broke before the answer: it may have been done, once, or not at all.
        if "unknown" in r:
            unknown += 1
            open_totals += (op, key) == ("INCR", "total")
            if op == "RPUSH": maybe[key] = [rest[0]]
            continue
        longest = max(longest, r["told"] - since.pop(who))
        answers += 1; writes += op in ("INCR", "RPUSH", "SET"); askers.add(who)
        a = r["answer"]
        # Each client's own list and key hold exactly what it was told they hold.
        if op == "INCR":
            if key == "total" and type(a) is int: totals.append((r["asked"], r["told"], a))
            elif key == "total": bad("error", r)
        elif (op, key) == ("RPUSH", "tickets"): tickets.append((a, r))
        elif op == "RPUSH":
            lists[key].append(rest[0])
            if a != len(lists[key]): bad("list length", r)
        elif op == "LRANGE":
            first = int(rest[0])
            if a not in (lists[key][first:], (lists[key] + maybe.get(key, []))[first:]):
                bad("list", dict(client=r["client"], n=r["n"], has=len(a) if isinstance(a, list) else a, told=len(lists[key])))
        elif op == "SET":
            keys[key] = rest[0]
            if a != "+OK": bad("set", r)
        elif op == "GET" and a != keys.get(key): bad("get", r)

    # Every INCR of the shared counter was told a number. Together they are 1..N, each once. N is also what the
    # server says in the end: it counted nothing that nobody was told, and forgot nothing after it was told.
    numbers = [n for _, _, n in totals]
    known = set(numbers)
    top = max(max(numbers, default=0), final or 0)
    lost = max(0, top - sum(1 <= n <= top for n in known) - open_totals)
    forgotten = max(0, len(numbers) - final) if final is not None else None
    doubled = len(numbers) - len(known)

    # Real time holds too: a question asked after an answer was told gets a larger number.
    done, i, high = sorted((told, n) for _, told, n in totals), 0, 0
    for asked, n in sorted((asked, n) for asked, _, n in totals):
        while i < len(done) and done[i][0] < asked: high = max(high, done[i][1]); i += 1
        if n <= high: bad("back in time", dict(asked=asked, answer=n, told_before=high))

    # A number that somebody was told is theirs. In a machine that went another way, someone else may have it.
    if holds is not None:
        for a, r in tickets:
            if type(a) is not int or holds[a - 1:a] != [r["ask"][2]]: bad("ticket", dict(client=r["client"], n=r["n"], told=a, held_by=holds[a - 1:a] if type(a) is int else None))

    broken = sum(end != "whole" and who not in reconnected for who, end in ends) + stuck
    clients = clients or len(askers)
    ok = not (lost or forgotten or forgotten is None or doubled or broken or wrong) and len(numbers) > 0 and len(ends) + broken >= clients
    return dict(ok=ok, answers=answers, acknowledged_writes=writes, counted=len(numbers), lost=lost, forgotten=forgotten, unanswered=unknown,
                doubled=doubled, connections=clients, broken=broken, breaks=sum(end == "broken" for _, end in ends), wrong=dict(wrong),
                longest_wait_s=round(longest, 3), answers_per_second=round(answers / seconds) if seconds else None), examples

def judge_orders(h):
    """The buyers were told of orders, the shop has a list of them, and the payment service one of what it charged."""
    told, stored = h["told"], {o["id"]: o for o in h["list"]}
    charged = collections.Counter(c["order"] for c in h["charges"])
    receipts = {c["order"]: c["receipt"] for c in h["charges"]}
    return dict(confirmed=len(told), stored=len(h["list"]), charges=len(h["charges"]), charged_twice=sum(n > 1 for n in charged.values()),
                confirmed_and_not_charged=sum(o["id"] not in charged for o in told), confirmed_twice=len(told) - len({o["id"] for o in told}),
                wrong_receipt=sum(receipts.get(o["id"]) != o["receipt"] for o in told), confirmed_and_not_stored=sum(stored.get(o["id"]) != o for o in told),
                broken_connections=len(h["broken"]), longest_wait_ms=h["longest_wait_ms"])

def judge_pgbench(h):
    """What pgbench counted, against the rows of its history table and the accounts that these add up to."""
    out, owed = h["pgbench"], collections.Counter()
    for aid, delta in h["history"]: owed[aid] += delta
    number = lambda what: int((re.search(what + r": (\d+)", out) or [0, -1])[1])
    return dict(pgbench_counted=number("actually processed"), history_holds=len(h["history"]), failed=number("failed transactions"),
                clients_aborted=len(re.findall("aborted|terminated|closed the connection", out)),
                accounts_match_history={a: n for a, n in owed.items() if n} == dict(h["accounts"]), open_transaction_told=h["open_transaction"])

def judge_visits(h):
    """Each visitor came over a connection of their own and was given a number, and the door has a list of who came."""
    told, came = h["told"], h["list"]
    numbers = {n for _, n, _, _ in told}
    return dict(visits=len(told), visits_per_second=int(len(told) / h["seconds"] + .5), counted=len(came), number_given_twice=len(told) - len(numbers),
                number_of_somebody_else=sum(came[max(n - 1, 0):max(n, 0)] != [who] for who, n, _, _ in told), counted_and_not_told=len(came) - len(numbers),
                door_closed=len(h["broken"]), longest_wait_ms=int(max((at - asked for _, _, asked, at in told), default=0) + .5))

JUDGES = {"clients 1": lambda h: judge(unpack(h))[0], "orders 1": judge_orders, "pgbench 1": judge_pgbench, "visits 1": judge_visits}
COUNTS = {"acknowledged_writes", "confirmed", "pgbench_counted", "visits"}
# What nobody may ever be told, or lose after they were told. Connections that break are no harm of this kind.
HARM = ("lost", "forgotten", "doubled", "wrong", "charged_twice", "confirmed_and_not_charged", "confirmed_twice", "wrong_receipt", "confirmed_and_not_stored",
        "number_given_twice", "number_of_somebody_else")

def harm(v):
    done = {k: v[k] for k in HARM if v.get(k)}
    if v.get("pgbench_counted", 0) > v.get("history_holds", 0): done["transactions_gone"] = v["pgbench_counted"] - v["history_holds"]
    if v.get("accounts_match_history") is False: done["accounts_match_history"] = False
    return done

def well(v):
    """Whether everybody got through to the end, and could count then. Visitors and buyers come anew, pgbench and the clients stay."""
    return v.get("ok", True) and not v.get("clients_aborted") and not v.get("failed")

def is_meant(file, claim):
    """An ordinary restore, and a gate without one of its safeguards, are there to show what goes wrong then."""
    return file == "plain.json" or claim.get("on") is False

def may_stop(file, name, doc):
    """Here two requests raced before the loss, and it may take a copy in which the other one won. That copy is refused, and clients wait."""
    return file == "controls.json" and name.startswith("compare-nothing") or doc.get("turns") == "free" and bool(doc.get("refused"))

def claims(x, name=""):
    """Everything in an evidence file that says what clients were told."""
    if isinstance(x, list): x = dict(enumerate(x))
    if not isinstance(x, dict): return
    if "history" in x or (isinstance(x.get("verdict"), dict) and COUNTS & set(x["verdict"])):
        yield x.get("fault") or x.get("name") or name, x
    elif "answers" in x and "software" in x:
        yield x["software"], {"history": {"none": f"each of the {x['answers']} answers was compared with the one that had to come, while the clients were at it"}}
    else:
        for k, v in x.items(): yield from claims(v, name or (k if isinstance(k, str) else ""))

def again(folder, claim):
    """What the saved verdict says and the history does not, or why it cannot be said."""
    kept = claim["history"]
    path = os.path.join(folder, os.path.basename(kept["file"]))
    if not os.path.exists(path): return [f"{kept['file']} is not there"], None
    with open(path, "rb") as f: is_same = hashlib.sha256(f.read()).hexdigest() == kept["sha256"]
    if not is_same: return [f"{kept['file']} is not the file that this verdict was made from"], None
    h = load(path)
    if h["format"] not in JUDGES: return [f"nobody here can read a history of the form {h['format']}"], None
    shows = JUDGES[h["format"]](h)
    says = claim["verdict"]
    return [f"{k}: the verdict says {says.get(k)}, the history shows {shows.get(k)}" for k in {**shows, **says} if says.get(k) != shows.get(k)], shows

def on_what(about):
    if not about: return "it does not say with which Virtax, and on what kernel and processor"
    gate = about["gate"]
    return f"Virtax {about['virtax']} (build {about.get('build')}), gate {gate['commit'][:7]}{' with changes' if gate['changed'] else ''}, kernel {about['kernel']}, {about['processor']}, {about['date']}, run {about['run']}"

def in_words(v):
    if "charges" in v: return f"{v['confirmed']} orders confirmed, {v['charges']} charged, {v['charged_twice']} charged twice, {v['confirmed_and_not_stored']} gone, {v['broken_connections']} connections broken"
    if "visits" in v: return f"{v['visits']} visits over connections of their own, {v['visits_per_second']} a second, {v['number_given_twice']} numbers given twice, {v['number_of_somebody_else'] + v['counted_and_not_told']} wrong, {v['door_closed']} found the door closed"
    if "history_holds" in v: return f"{v['pgbench_counted']} transactions counted, {v['history_holds']} in the table, {v['clients_aborted']} clients cut off"
    said = f"{v['acknowledged_writes']} writes told, {'nobody could ask how many are' if v['forgotten'] is None else v['lost'] + v['forgotten']} gone, {v['doubled']} doubled, {v['breaks']} connections broken"
    return said + (f", {v['broken']} clients without an answer or cut off for good" if v["broken"] else "") + (f", wrong: {v['wrong']}" if v["wrong"] else "")

def evidence(folder):
    same = differ = without = meant = 0
    harmed, stopped = [], []
    files = sorted(os.listdir(folder))
    named = set()
    for file in files:
        if not file.endswith(".json"): continue
        with open(os.path.join(folder, file)) as f: doc = json.load(f)
        found = list(claims(doc))
        print(f"{file}: {on_what(doc.get('about'))}")
        if doc.get("failed"): print(f"  this run failed: {doc['failed']}")
        if not found: print("  no client in it wrote down what it was told")
        for plain, claim in found:
            name = f"  {plain}: " if plain else "  "
            if "history" not in claim:
                without += 1
                print(f"{name}no history was kept, so nobody can check this verdict here"); continue
            # A run that clients wrote a history in says why it is not here.
            if "none" in claim["history"]:
                without += 1
                print(f"{name}no history kept: {claim['history']['none']}"); continue
            named.add(os.path.basename(claim["history"]["file"]))
            faults, shows = again(folder, claim)
            differ += bool(faults); same += not faults
            if shows and harm(shows):
                if is_meant(file, claim): meant += 1
                else: harmed.append(f"{file},{name.rstrip()} {harm(shows)}")
            elif shows and not well(shows) and not is_meant(file, claim) and not may_stop(file, plain, doc): stopped.append(f"{file},{name.rstrip()} {in_words(shows)}")
            print(name + ("NOT THE SAME: " + "; ".join(faults) if faults else f"the same again from {claim['history']['file']}: {in_words(shows)}"))
    orphans = [f for f in files if f.endswith(".history.json.gz") and f not in named]
    for f in orphans: print(f"{f}: no verdict names this history")
    print(f"\n{same} verdicts are what their histories show, {differ} are not. {without} have no history and cannot be checked.")
    print(f"In {meant} of them clients were told something wrong, as those runs were to show. In {len(harmed)} others they were.")
    for one in harmed: print(f"  {one}")
    if stopped: print(f"In {len(stopped)} clients were left without an answer, and no run was to show that.")
    for one in stopped: print(f"  {one}")
    return not differ and not orphans and not harmed and not stopped

if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("history"); p.add_argument("--clients", type=int)
    a = p.parse_args()
    if os.path.isdir(a.history): sys.exit(not evidence(a.history))
    result, examples = judge(read(a.history), a.clients)
    print(json.dumps(result))
    for kind, r in examples.items(): print(f"  first {kind}: {json.dumps(r)[:300]}", file=sys.stderr)
    sys.exit(not result["ok"])
