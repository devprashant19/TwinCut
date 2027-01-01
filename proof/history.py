#!/usr/bin/env python3
"""Packs what clients.py wrote down into a small file, with nothing left out, and gives it back line by line.

    history.py pack history.jsonl history.json.gz
    history.py show history.json.gz

The file is one JSON object under gzip. Each question has one place in each of these columns, in the order in
which the lines were written:

    client   who asked, as a place in `clients`
    round    how many rounds after its question before
    ask      what it asked, as a place in `asks`, where {client} and {round} stand for the two above
    asked    microseconds from the last answer that this client was told, or from `began`, until it asked
    told     microseconds from the line before, or from `began`, until the answer was there. null: there never was one
    answer   a number: how much more than the last number that anyone was told for the same key
             text: as it was, with {client} and {round} as above
             a list: its runs of numbers, as [first, how many]. {"is": X}: just X

`others` has the lines that are no question, each with how many questions come before it.
"""
import gzip, itertools, json, re, sys

FORMAT = "clients 1"
NUMBER = re.compile(r"(\d+(?:\.\d+)*)")

def shorten(word, client, n):
    pieces = NUMBER.split(word)
    if pieces[0] in ("", "-") and pieces[2:] == [""]: return "{round}" if word == str(n) else word
    for at, its, name in ((1, client, "{client}"), (3, n, "{round}")):
        if at < len(pieces) and pieces[at] == str(its): pieces[at] = name
    return "".join(pieces)

def lengthen(word, client, n):
    return word.replace("{client}", str(client)).replace("{round}", str(n))

def micros(t): return round(t * 1e6)

def runs(items):
    """[["1", "2", "3", "7"]] is [[1, 3], [7, 1]]. None if anything in it is not a number."""
    out = []
    for x in items:
        if not (isinstance(x, str) and x.isdigit() and str(int(x)) == x): return None
        if out and out[-1][0] + out[-1][1] == int(x): out[-1][1] += 1
        else: out.append([int(x), 1])
    return out

def pack(lines):
    columns = {name: [] for name in ("client", "round", "ask", "asked", "told", "answer")}
    clients, asks, others = {}, {}, []
    began = at = None
    rounds, last, high = {}, {}, {}
    for r in lines:
        if "ask" not in r:
            others.append([len(columns["ask"]), r]); continue
        who, n, words = r["client"], r["n"], r["ask"]
        if began is None: began = at = micros(r["asked"])
        put = lambda name, x: columns[name].append(x)
        put("client", clients.setdefault(who, len(clients)))
        put("round", n - rounds.get(who, 0)); rounds[who] = n
        put("ask", asks.setdefault(tuple(shorten(w, who, n) for w in words), len(asks)))
        put("asked", micros(r["asked"]) - last.get(who, began))
        if "told" not in r:
            put("told", None); put("answer", None); continue
        told, a = micros(r["told"]), r["answer"]
        put("told", told - at); at = last[who] = told
        key = tuple(words[:2])
        if type(a) is int:
            put("answer", a - high.get(key, 0)); high[key] = a
        elif isinstance(a, str) and lengthen(shorten(a, who, n), who, n) == a: put("answer", shorten(a, who, n))
        elif isinstance(a, list) and runs(a) is not None: put("answer", runs(a))
        else: put("answer", a if a is None else {"is": a})
    return dict(format=FORMAT, began=began, clients=list(clients), asks=list(asks), others=others, **columns)

def unpack(h):
    others = iter(h["others"] + [[None, None]])
    before, other = next(others)
    at = h["began"]
    rounds, last, high = {}, {}, {}
    for i, (c, more, q, asked, told, a) in enumerate(zip(*(h[name] for name in ("client", "round", "ask", "asked", "told", "answer")))):
        while before == i: yield other; before, other = next(others)
        who = h["clients"][c]
        n = rounds[who] = rounds.get(who, 0) + more
        words = [lengthen(w, who, n) for w in h["asks"][q]]
        asked += last.get(who, h["began"])
        if told is None:
            yield dict(client=who, n=n, ask=words, unknown=True, asked=asked / 1e6); continue
        at = last[who] = at + told
        if type(a) is int: a = high[tuple(words[:2])] = high.get(tuple(words[:2]), 0) + a
        elif isinstance(a, str): a = lengthen(a, who, n)
        elif isinstance(a, list): a = [str(x) for first, many in a for x in range(first, first + many)]
        elif isinstance(a, dict): a = a["is"]
        yield dict(client=who, n=n, ask=words, answer=a, asked=asked / 1e6, told=at / 1e6)
    while other is not None: yield other; before, other = next(others)

def load(path):
    with gzip.open(path, "rt") as f: return json.load(f)

def plain(path):
    with open(path) as f: yield from map(json.loads, f)

def read(path):
    """The lines of a history, packed or not."""
    return unpack(load(path)) if str(path).endswith(".gz") else plain(path)

def write(path, h):
    # The same history always makes the same file.
    with open(path, "wb") as f, gzip.GzipFile("", "wb", 9, f, 0) as z: z.write(json.dumps(h, separators=(",", ":")).encode())

if __name__ == "__main__":
    if sys.argv[1:2] == ["pack"] and len(sys.argv) == 4:
        write(sys.argv[3], pack(plain(sys.argv[2])))
        lines = 0
        for a, b in itertools.zip_longest(plain(sys.argv[2]), read(sys.argv[3])):
            if a != b: sys.exit(f"line {lines + 1} would be lost: {str(a)[:200]} came back as {str(b)[:200]}")
            lines += 1
        print(json.dumps(dict(lines=lines)))
    elif sys.argv[1:2] == ["show"] and len(sys.argv) == 3:
        for r in read(sys.argv[2]): print(json.dumps(r))
    else: sys.exit(__doc__)
