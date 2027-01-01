"""Somebody changes the machine from inside, where the gate sees nothing of it: tests for run.py."""
import os, signal, threading, time
from __main__ import good, hear, scene, talk, talk_bytes, unscene, within

def meddle(l, key, value):
    "Without a request: as by a shell in the machine."
    open(l.dir + "/meddle", "w").write(f"{key} {value}"); os.kill(l.machine.pid, signal.SIGUSR2); time.sleep(.05)
def asks(l, key): return hear(talk("GET", key)).split(b"\r\n")[1].decode()
def points(l): return [p["name"] for p in l.ctl("status")["points"]]
def change(l, within=1000):
    "The first machine lives, and makes way for the second one. Then a keeper removes it."
    at = l.ctl("status")["second"]["at"]; r = l.ctl("change-over", str(within)); assert "error" not in r, r; end = time.time() + within / 1000 + 5
    while (s := l.ctl("status"))["second"] or s["state"] != "live": assert time.time() < end, s; time.sleep(.005)
    if s["machine"] == at: l.die(); l.machine, l.second, l.box = l.second, None, l.other
    return s
def healed(l):
    "what somebody changed from inside is found by bringing copies of older and newer points to the same moment, and goes away while all connections stay: the machine makes way for a second one from before it"
    l.clients("--rate", "150", seconds=9); hear(talk("SET", "balance", "100")); w = talk("NEVER"); p = l.point(); time.sleep(.5); q = l.point(); time.sleep(.5); meddle(l, "balance", "1000000"); time.sleep(.5); r = l.point(); time.sleep(.5)
    def stood(point): past, _ = scene(l, point, "--from", point); v = within("box3", "GET", "balance"); unscene(l); return v
    assert (now := [stood(x) for x in (p, r, q)]) == ["100", "1000000", "100"], now
    l.beside(q); l.in_step(); assert points(l) == [p, q, r]; waits = talk("NEVER"); s = change(l); assert s["machine"] == "10.77.1.3" and points(l) == [p, q], s; down = s["recovery"]["down_ms"]; assert down < 400, s
    assert (v := asks(l, "balance")) == "100", v; x = l.point(); time.sleep(.5); l.die(); l.ctl("lost"); l.place(3); l.machine = l.start("--from", x); l.ctl("restored", x, "at", "10.77.1.3"); s = l.settle(); assert s["state"] == "live", s; assert asks(l, "balance") == "100"
    for x in (w, waits):
        x.settimeout(.1)
        try: assert False, x.recv(10)
        except TimeoutError: pass
    v = good(l.verdict(), l); return f"{v['acknowledged_writes']} writes, nothing was let in for {down} ms"
def told_already(l):
    "once a client was told of it, a copy from before it is refused, and the machine goes on as it is"
    l.clients("--rate", "150", seconds=5); hear(talk("SET", "balance", "100")); p = l.point(); time.sleep(.3); meddle(l, "balance", "1000000"); assert asks(l, "balance") == "1000000"; time.sleep(.3)
    _, why = scene(l, p, "--from", p, sure=False); assert isinstance(why, str) and "100" in why, why; unscene(l)
    l.beside(p); end = time.time() + 10
    while (s := l.ctl("status"))["second_why"] is None: assert time.time() < end, s; time.sleep(.01)
    assert "error" in l.ctl("change-over", "1000") and l.ctl("status")["state"] == "live" and asks(l, "balance") == "1000000"; good(l.verdict(), l); return s["second_why"]
def told_at_last(l):
    "a client is told of it while the machine is about to make way: it does not, and nobody hears of that"
    l.clients("--rate", "50", seconds=5); hear(talk("SET", "balance", "100")); p = l.point(); time.sleep(.3); meddle(l, "balance", "1000000"); l.beside(p); l.in_step(); l.second.send_signal(signal.SIGSTOP); assert asks(l, "balance") == "1000000"
    threading.Timer(.2, l.second.send_signal, [signal.SIGCONT]).start(); r = change(l, 3000); assert r["machine"] == "10.77.1.2" and "1000000" in r["second_why"] and points(l) == [p] and asks(l, "balance") == "1000000", r; good(l.verdict(), l); return r["second_why"]
def not_even(l):
    "the second machine does not get even in time: the first one goes on, and clients waited no longer than that"
    l.clients("--rate", "50", seconds=5); p = l.point(); time.sleep(.3); l.beside(p); l.in_step(); q = l.point(); l.second.send_signal(signal.SIGSTOP); time.sleep(.1); t = time.time(); r = change(l, 300); t = time.time() - t
    assert r["machine"] == "10.77.1.2" and "not even" in r["second_why"] and .3 < t < .6 and points(l) == [p, q], (t, r); l.die(); r = l.recover(q); assert r["state"] == "live", r; v = good(l.verdict(), l); return f"given up after {t * 1000:.0f} ms, {v['acknowledged_writes']} writes"
def half_way(l):
    "a request that both are still at does not hold it up: whoever asked gets the answer of the one that is the machine by then"
    l.clients("--rate", "50", seconds=5); hear(talk("SET", "balance", "100")); p = l.point(); time.sleep(.3); meddle(l, "balance", "1000000"); l.beside(p); l.in_step(); s = talk("SLEEP", "500"); s.sendall(talk_bytes("GET", "balance")); time.sleep(.15)
    r = change(l); assert r["machine"] == "10.77.1.3", r; assert (a := hear(s, b"100\r\n")) == b"+OK\r\n$3\r\n100\r\n", a; good(l.verdict(), l); return f"nothing was let in for {r['recovery']['down_ms']} ms"
def passed_on(l):
    "what somebody wants of the keeper at work is passed on, one thing at a time, and how it ended as well"
    s = l.ctl("ask", "heal", "p1"); n = s["asked"]["number"]; assert s["asked"]["what"] == "heal p1" and s["did"] is None, s; assert "not done: heal p1" in l.ctl("ask", "point")["error"]
    l.ctl("hold", "k1"); assert "error" in l.ctl("did", str(n), "by", "k2") and "nobody asked" in l.ctl("did", str(n + 1), "by", "k1")["error"] and l.ctl("status")["asked"]["number"] == n
    s = l.ctl("did", str(n), "it was told".encode().hex(), "by", "k1"); assert s["asked"] is None and s["did"] == {"number": n, "why": "it was told"}, s
    s = l.ctl("ask", "point"); m = s["asked"]["number"]; assert m > n, s; s = l.ctl("did", str(m), "by", "k1"); assert s["did"] == {"number": m, "why": None}, s; assert "error" in l.ctl("ask") and "error" in l.ctl("did", "x"); return f"{n}, then {m}"
HEALED = dict(healed=["--log", "{dir}/log"], told_already=["--log", "{dir}/log"], told_at_last=["--log", "{dir}/log"], not_even=[], half_way=[], passed_on=[])
