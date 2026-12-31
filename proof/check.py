#!/usr/bin/env python3
"""Reads a history and says whether one server, asked every question once, could have given it.
It shares no code with the gate or the clients.

    check.py history.jsonl [--clients 8]
"""
import json, sys, argparse, collections

p = argparse.ArgumentParser()
p.add_argument("history"); p.add_argument("--clients", type=int)
a = p.parse_args()
rows = [json.loads(l) for l in open(a.history)]
asked = [r for r in rows if "ask" in r and "unknown" not in r]
# Asked over a connection that broke before the answer: it may have been done, once, or not at all.
unknown = [r for r in rows if "unknown" in r]
wrong = collections.Counter()
examples = {}
def bad(kind, r):
    wrong[kind] += 1
    examples.setdefault(kind, r)

ends = [r for r in rows if "end" in r and "client" in r]
reconnected = {str(r["client"]).split(".")[0] for r in rows if "." in str(r.get("client", ""))}
broken = sum(r["end"] != "whole" and str(r["client"]).split(".")[0] not in reconnected for r in ends) + sum(r["clients"] for r in rows if r.get("end") == "stuck" and "clients" in r)
clients = a.clients or len({str(r["client"]).split(".")[0] for r in asked})

# Every INCR of the shared counter was told a number. Together they are 1..N, each once.
totals = sorted(((r["answer"], r) for r in asked if r["ask"][:2] == ["INCR", "total"]), key=lambda x: (isinstance(x[0], str), x[0] if not isinstance(x[0], str) else 0))
numbers = [n for n, _ in totals if isinstance(n, int)]
missing = len(set(range(1, max(numbers, default=0) + 1)) - set(numbers))
lost = max(0, missing - sum(r["ask"][:2] == ["INCR", "total"] for r in unknown))
# Every one of them counts in the end as well: none was forgotten after it was told.
final = next((r["final"] for r in rows if "final" in r), None)
forgotten = max(0, len(numbers) - final) if final is not None else None
doubled = len(numbers) - len(set(numbers))
for n, r in totals:
    if not isinstance(n, int): bad("error", r)

# Real time holds too: a question asked after an answer was told gets a larger number.
done = sorted((r["told"], r["answer"]) for _, r in totals if isinstance(r["answer"], int))
begun = sorted((r["asked"], r["answer"], r) and (r["asked"], r["answer"]) for _, r in totals if isinstance(r["answer"], int))
i = high = 0
for at, n in begun:
    while i < len(done) and done[i][0] < at:
        high = max(high, done[i][1]); i += 1
    if n <= high: bad("back in time", dict(asked=at, answer=n, told_before=high))

# Each client's own list and key hold exactly what it was told they hold.
lists, keys, maybe = collections.defaultdict(list), {}, collections.defaultdict(list)
for r in unknown:
    if r["ask"][0] == "RPUSH": maybe[r["ask"][1]] = [r["ask"][2]]
for r in asked:
    op, key, *rest = r["ask"]
    if op == "RPUSH":
        lists[key].append(rest[0])
        if r["answer"] != len(lists[key]): bad("list length", r)
    elif op == "LRANGE" and r["answer"] not in (lists[key][int(rest[0]):], (lists[key] + maybe[key])[int(rest[0]):]): bad("list", dict(client=r["client"], n=r["n"], has=len(r["answer"]), told=len(lists[key])))
    elif op == "SET":
        keys[key] = rest[0]
        if r["answer"] != "+OK": bad("set", r)
    elif op == "GET" and r["answer"] != keys.get(key): bad("get", r)

# How long anyone waited: from a question to the answer, or to the next answer that this client got at all.
since, longest = {}, 0.0
for r in rows:
    if "ask" not in r: continue
    who = str(r["client"]).split(".")[0]
    since.setdefault(who, r["asked"])
    if "told" in r: longest = max(longest, r["told"] - since.pop(who))

tail = rows[-1]
result = dict(ok=not (lost or forgotten or forgotten is None or doubled or broken or wrong) and len(numbers) > 0 and len(ends) + broken >= clients, answers=len(asked), acknowledged_writes=sum(r["ask"][0] in ("INCR", "RPUSH", "SET") for r in asked), counted=len(numbers),
              lost=lost, forgotten=forgotten, unanswered=len(unknown), doubled=doubled, connections=clients, broken=broken, breaks=sum(r["end"] == "broken" for r in ends), wrong=dict(wrong), longest_wait_s=round(longest, 3), answers_per_second=round(len(asked) / tail["seconds"]) if tail.get("seconds") else None)
print(json.dumps(result))
for kind, r in examples.items(): print(f"  first {kind}: {json.dumps(r)[:300]}", file=sys.stderr)
sys.exit(not result["ok"])
