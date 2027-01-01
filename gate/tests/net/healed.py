"""Somebody changes the machine from inside, where the gate sees nothing of it: tests for run.py."""
import os, signal, subprocess, sys, threading, time
from __main__ import good, hear, scene, sh, talk, talk_bytes, unscene, within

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
def closed(): return sorted(w.split()[4] for w in sh("ip -n gate rule").split("\n") if "blackhole" in w)
def next_one(l):
    "the second machine is removed for another one, and the gate notices that only once it expects that one: whose connections nobody resets meanwhile"
    l.clients("--rate", "150", seconds=6); hear(talk("SET", "a", "1")); p = l.point(); l.beside(p); l.in_step(); old = l.second
    sh("ip -n gate link del g3"); l.place(4); assert "10.77.1.4" in closed(), closed(); time.sleep(1); assert l.ctl("status")["second"] is None; assert closed() == ["10.77.1.2", "10.77.1.4"], closed(); old.kill(); old.wait()
    l.other = 4; l.second = l.start("--from", p, n=4); time.sleep(.3); r = l.ctl("follow", p, "at", "10.77.1.4"); assert "error" not in r, r; l.in_step(); s = change(l); assert s["machine"] == "10.77.1.4", s; assert asks(l, "a") == "1"; v = good(l.verdict(), l); return f"{v['acknowledged_writes']} writes"
def newcomer(l):
    "a machine is gone, and the next one on its network gets its address: it is a client like any other"
    def calls(at): return subprocess.run(["ip", "netns", "exec", "box", sys.executable, "-c", f"import socket; s=socket.create_connection(('10.77.0.2',6379),2,('{at}',0)); s.sendall({talk_bytes('GET', 'a')!r}); print(s.recv(99).decode().split()[1])"], capture_output=True, text=True).stdout.strip()
    hear(talk("SET", "a", "first")); p = l.point(); assert closed() == ["10.77.1.2"], closed(); l.beside(p); l.in_step(); assert closed() == ["10.77.1.2", "10.77.1.3"], closed(); s = change(l); assert s["machine"] == "10.77.1.3" and closed() == ["10.77.1.3"], (s, closed())
    l.wire(); sh("ip -n box route add 10.77.0.0/24 via 10.77.1.1"); assert (a := calls("10.77.1.2")) == "first", a; q = l.point()
    # One that nobody needs any more, and one that is somewhere else after a loss.
    l.beside(q, 4); l.in_step(); l.second.kill(); l.second.wait(); end = time.time() + 20
    while l.ctl("status")["second"]: assert time.time() < end; time.sleep(.05)
    l.second = None; assert closed() == ["10.77.1.3"], closed(); l.die(); l.ctl("lost"); l.place(5); l.box = 5; l.machine = l.start("--from", q); l.ctl("restored", q, "at", "10.77.1.5"); s = l.settle()
    assert s["state"] == "live" and closed() == ["10.77.1.5"], (s, closed()); assert (a := calls("10.77.1.2")) == "first", a; return "it is served at the address of the first machine"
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
HEALED = dict(healed=["--log", "{dir}/log"], newcomer=[], next_one=[], told_already=["--log", "{dir}/log"], told_at_last=["--log", "{dir}/log"], not_even=[], half_way=[], passed_on=[])
