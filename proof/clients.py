#!/usr/bin/env python3
"""Clients that never reconnect, unless --again says so. Each asks one question at a time, over one
connection, and writes down every answer. What the answers mean is for check.py to say.

    clients.py HOST:PORT --clients 8 --seconds 20 --out history.jsonl
"""
import argparse, asyncio, json, os, sys, time

def words(*w):
    return b"*%d\r\n" % len(w) + b"".join(b"$%d\r\n%s\r\n" % (len(x), x) for x in w)

async def answer(r):
    line = await r.readuntil(b"\r\n")
    kind, rest = line[:1], line[1:-2]
    if kind == b"$":
        n = int(rest)
        return None if n < 0 else (await r.readexactly(n + 2))[:-2].decode()
    if kind == b"*":
        return [await answer(r) for _ in range(int(rest))]
    if kind == b":":
        return int(rest)
    return (line[:-2]).decode()

def clock():
    # Microseconds, as the history keeps them.
    return round(time.time(), 6)

class Book:
    def __init__(self, path):
        self.f, self.count = open(path, "w", buffering=1 << 16), 0
    def write(self, **k):
        self.f.write(json.dumps(k) + "\n")

async def client(i, host, port, book, until, mix, rate, again, tickets, stop):
    n = life = 0
    while True:
        n, whole = await one_life(f"{i}.{life}" if life else i, f"list:{i}" + (f".{life - 1}" if life > 1 else "") if life else None, host, port, book, until, mix, rate, n, again, tickets, stop)
        if whole or not again: return
        life += 1

async def one_life(i, before, host, port, book, until, mix, rate, n, again, tickets, stop):
    open_question = None
    try:
        while again:
            # The gate itself may be away for a moment.
            try: (await asyncio.wait_for(asyncio.open_connection(host, port), 1))[1].close(); break
            except (OSError, asyncio.TimeoutError):
                if time.monotonic() > until + 30: raise
                await asyncio.sleep(.1)
        r, w = await asyncio.open_connection(host, port, limit=1 << 26)
        async def ask(*q):
            nonlocal open_question
            asked = clock()
            open_question = dict(client=i, n=n, ask=[str(x) for x in q], unknown=True, asked=asked)
            w.write(words(*(str(x).encode() for x in q)))
            await w.drain()
            a = await (asyncio.wait_for(answer(r), 2) if again else answer(r))
            open_question = None
            book.count += 1
            book.write(client=i, n=n, ask=[str(x) for x in q], answer=a, asked=asked, told=clock())
            return a
        if before: await ask("LRANGE", before, 0, -1)
        while time.monotonic() < until and not (stop and os.path.exists(stop)):
            n += 1
            await ask("INCR", "total")
            await ask("RPUSH", f"list:{i}", n)
            if tickets: await ask("RPUSH", "tickets", f"{i}-{n}")
            if mix and n % 5 == 0:
                await ask("SET", f"last:{i}", f"{i}-{n}")
                await ask("GET", f"last:{i}")
            if mix and n % 50 == 0:
                await ask("LRANGE", f"list:{i}", -1000, -1)
            if rate:
                await asyncio.sleep(1 / rate)
        await ask("LRANGE", f"list:{i}", 0, -1)
        w.close()
        book.write(client=i, end="whole", rounds=n)
        return n, True
    except asyncio.CancelledError:
        if open_question: book.write(**open_question)
        raise
    except Exception as e:
        if open_question: book.write(**open_question)
        book.write(client=i, end="broken", rounds=n, why=repr(e), at=clock())
        return n, False

async def main():
    p = argparse.ArgumentParser()
    p.add_argument("at"); p.add_argument("--clients", type=int, default=8); p.add_argument("--seconds", type=float, default=20)
    p.add_argument("--out", default="history.jsonl"); p.add_argument("--plain", action="store_true"); p.add_argument("--rate", type=float, default=0)
    p.add_argument("--grace", type=float, default=60, help="how long they wait for what they still asked when the time is up"); p.add_argument("--again", action="store_true", help="connect again when a connection breaks")
    p.add_argument("--stop", help="a file: once it is there, the time is up")
    p.add_argument("--tickets", action="store_true", help="draw tickets from one list as well, and see in the end who holds which")
    a = p.parse_args()
    host, port = a.at.rsplit(":", 1)
    book, began = Book(a.out), time.monotonic()
    until = began + a.seconds
    tasks = [asyncio.create_task(client(i, host, int(port), book, until, not a.plain, a.rate, a.again, a.tickets, a.stop)) for i in range(a.clients)]
    late = set(tasks)
    while late and time.monotonic() < until and not (a.stop and os.path.exists(a.stop)): late = (await asyncio.wait(late, timeout=.1))[1]
    if late: late = (await asyncio.wait(late, timeout=a.grace))[1]
    for t in late:
        t.cancel()
    if late:
        await asyncio.wait(late)
        book.write(end="stuck", clients=len(late))
    took = time.monotonic() - began
    # What is there in the end, asked by someone who was not part of it.
    try:
        r, w = await asyncio.wait_for(asyncio.open_connection(host, int(port), limit=1 << 26), 5)
        w.write(words(b"GET", b"total")); await w.drain()
        end = dict(final=int(await asyncio.wait_for(answer(r), 5) or 0))
        if a.tickets:
            w.write(words(b"LRANGE", b"tickets", b"0", b"-1")); await w.drain()
            end["tickets"] = await asyncio.wait_for(answer(r), 5)
        book.write(**end); w.close()
    except Exception as e: book.write(final=None, why=repr(e))
    book.write(answers=book.count, seconds=round(took, 3))
    book.f.close()
    print(json.dumps(dict(answers=book.count, per_second=round(book.count / took), stuck=len(late))))

asyncio.run(main())
