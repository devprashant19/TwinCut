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
asked = [r for r in rows if "ask" in r]
wrong = collections.Counter()
examples = {}
def bad(kind, r):
    wrong[kind] += 1
    examples.setdefault(kind, r)

ends = [r for r in rows if "end" in r and "client" in r]
broken = sum(r["end"] != "whole" for r in ends) + sum(r["clients"] for r in rows if r.get("end") == "stuck" and "clients" in r)
clients = a.clients or len({r["client"] for r in asked})

# Every INCR of the shared counter was told a number. Together they are 1..N, each once.
totals = sorted(((r["answer"], r) for r in asked if r["ask"][:2] == ["INCR", "total"]), key=lambda x: (isinstance(x[0], str), x[0] if not isinstance(x[0], str) else 0))
numbers = [n for n, _ in totals if isinstance(n, int)]
lost = len(set(range(1, max(numbers, default=0) + 1)) - set(numbers))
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
lists, keys = collections.defaultdict(list), {}
for r in asked:
    op, key, *rest = r["ask"]
    if op == "RPUSH":
        lists[key].append(rest[0])
        if r["answer"] != len(lists[key]): bad("list length", r)
    elif op == "LRANGE" and r["answer"] != lists[key]: bad("list", dict(client=r["client"], n=r["n"], has=len(r["answer"]), told=len(lists[key])))
    elif op == "SET":
        keys[key] = rest[0]
        if r["answer"] != "+OK": bad("set", r)
    elif op == "GET" and r["answer"] != keys.get(key): bad("get", r)

tail = rows[-1]
result = dict(ok=not (lost or doubled or broken or wrong) and len(numbers) > 0 and len(ends) + broken >= clients, answers=len(asked), acknowledged_writes=sum(r["ask"][0] in ("INCR", "RPUSH", "SET") for r in asked),
              lost=lost, doubled=doubled, connections=clients, broken=broken, wrong=dict(wrong), longest_silence_s=tail.get("longest_silence"), answers_per_second=round(len(asked) / tail["seconds"]) if tail.get("seconds") else None)
print(json.dumps(result))
for kind, r in examples.items(): print(f"  first {kind}: {json.dumps(r)[:300]}", file=sys.stderr)
sys.exit(not result["ok"])
