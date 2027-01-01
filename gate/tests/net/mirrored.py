"""The gate's machine is lost, or the one that has a copy of its log: tests for run.py."""
import fcntl, os, random, select, signal, socket, struct, subprocess, sys, termios, time
from __main__ import GATE, HERE, ask, hear, sh, talk, worker
from gate_lost import MUCH, Traffic, again, dies, lines, next_one

AT = "10.77.0.1:7000"; PORTS = "--listen", "10.77.0.2:6379", "--service", "10.77.1.1:9001=10.77.0.1:9001"
def until(l, seconds=10, **want):
    end = time.time() + seconds
    while True:
        s = l.ctl("status")
        if all(s.get(k) == v for k, v in want.items()): return s
        assert time.time() < end and l.gate.poll() is None, (want, s, l.gate.poll()); time.sleep(.01)
class Mirror:
    def __init__(self, l, at=AT):
        self.l, self.at = l, at; l.mirrors.append(self); self.log = f"{l.dir}/mirror{len(l.mirrors)}"; self.run()
    def run(self):
        self.p = subprocess.Popen([GATE, "mirror", "--listen", self.at, "--log", self.log], stderr=open(self.l.dir + "/mirror.err", "a"))
        while True:
            try: return socket.create_connection(self.at.split(":")).close()
            except ConnectionRefusedError: assert self.p.poll() is None; time.sleep(.01)
    def stop(self): self.p.send_signal(signal.SIGSTOP)
    def go_on(self): self.p.send_signal(signal.SIGCONT)
    def kill(self): self.p.kill(); self.p.wait()
def mirrored(l):
    "A mirror, and a gate that begins with it."
    m = Mirror(l); l.flags = (*l.flags, "--mirror", AT); l.new_gate(); until(l, mirror="whole"); return m
def house_burns(l):
    "The gate's machine is gone from one moment to the next. Its network goes first, so that its kernel cannot say goodbye."
    sh("ip link del c0"); l.gate.kill(); l.gate.wait(); os.path.exists(l.dir + "/ctl") and os.remove(l.dir + "/ctl"); sh("ip netns del gate")
def new_house(l, wait=.3, same=False):
    "Another machine with the same address, or the same one started again without the end of its log. It says nothing from the first moment on, and the new gate comes a while later."
    if same: os.truncate(l.dir + "/log", os.path.getsize(l.dir + "/log") // 2); open(l.dir + "/log.boot", "w").write("another")
    elif os.path.exists(l.dir + "/log"): os.remove(l.dir + "/log")
    sh("ip netns add gate; ip link add c0 type veth peer name g0; ip link set g0 netns gate; ip addr add 10.77.0.1/24 dev c0; ip link set c0 up; ip -n gate addr add 10.77.0.2/24 dev g0; ip -n gate link set lo up")
    sh(f"ip netns exec gate {GATE} shut {' '.join(PORTS)}; ip -n gate link set g0 up"); time.sleep(wait); l.gate = l.start_gate("--resume")
def machine_goes(l): l.machine.kill(); l.machine.wait(); sh("ip netns del box", ok=True)

def gate_burns(l):
    "the gate's machine is lost under load: another one with the same address goes on with every connection, also with a client that spoke while there was none"
    mirrored(l); t = Traffic(l, 6); c = talk("INCR", "late"); hear(c); time.sleep(1.5); p = l.point(); time.sleep(1); house_burns(l); talk("INCR", "late", s=c); new_house(l, wait=1); machine_goes(l); s = l.recover(p); assert s["state"] == "live", s
    c.settimeout(10); assert hear(c) == b":2\r\n"
    return t.end()
def woken(l):
    "a client speaks while there is no gate for seven seconds, and its kernel would say that again only after twelve: the next gate has it do so at once"
    mirrored(l); t = Traffic(l, 6); c = talk("INCR", "late"); hear(c); time.sleep(.5); p = l.point(); house_burns(l); said = time.time(); talk("INCR", "late", s=c); new_house(l, wait=7)
    machine_goes(l); s = l.recover(p); assert s["state"] == "live", s; c.settimeout(20); assert hear(c) == b":2\r\n"; took = time.time() - said; assert took < 10, took
    return f"heard after {took:.1f} s; {t.end()}"
def both_burn(l):
    "the gate's machine and the one behind it are lost together, and then the gate's machine starts again without the end of its log"
    mirrored(l); t = Traffic(l, 6); time.sleep(1.5); p = l.point(); time.sleep(1); machine_goes(l); house_burns(l); new_house(l, same=True); s = l.recover(p); assert s["state"] == "live", s
    return t.end()

def burns_often(l):
    "the gate's machine is lost eight times, at any moment: also before the last one had found everybody, while a copy is asked, and while it catches up"
    mirrored(l); t = Traffic(l, 24); r = random.Random(8); time.sleep(.5); p = l.point(); n = {}
    for i in range(8):
        how = ("well", "asked", "behind", "sought")[i % 4]; time.sleep(r.random() * .5)
        if how in ("asked", "behind"): l.die(); l.back(p); l.ctl("restored", p); time.sleep(0 if how == "asked" else r.random() * .3)
        if how == "sought": house_burns(l); new_house(l, wait=0); time.sleep(r.random() * .03)
        at = l.ctl("status").get("state"); n[at] = n.get(at, 0) + 1; house_burns(l); machine_goes(l); new_house(l, wait=r.random() * .4); s = l.recover(p); assert s["state"] == "live", (i, how, s)
        until(l, mirror="whole", sought=0); q = l.point(); assert "error" not in l.ctl("forget", p); p = q
    return f"{t.end()}; lost while {n}"
def unsaid(l):
    "the mirror hangs for a second, and then the gate's machine is lost: whatever it had received meanwhile nobody was told that it arrived"
    m = mirrored(l); t = Traffic(l, 6); time.sleep(1); p = l.point(); time.sleep(.5); m.stop(); cs = []
    # Their calls reach the mirror, and nobody says yes to them. They call again after a second, so some do while the next gate starts.
    for _ in range(280): c = socket.socket(); c.setblocking(False); c.connect_ex(("10.77.0.2", 6379)); cs.append(c); time.sleep(.0025)
    house_burns(l); m.go_on(); new_house(l); machine_goes(l); s = l.recover(p); assert s["state"] == "live", s
    for c in cs: c.settimeout(20); select.select([], [c], [], 20); talk("INCR", "caller", s=c)
    n = sorted(int(hear(c)[1:]) for c in cs); assert n == list(range(1, len(cs) + 1)), n
    return t.end()
def cut_off(l):
    "the way to the mirror breaks right before a point counts, and then the gate's machine is lost: nobody was told anything that the mirror does not have, nor that the point counts"
    mirrored(l); t = Traffic(l, 6); time.sleep(1); p = l.point(); time.sleep(.5); steps = iter((lambda: None, lambda: sh("ip -n gate rule add to 10.77.0.1 ipproto tcp dport 7000 pref 10 blackhole")))
    l.point(lambda: next(steps)()); assert "mirror" in l.marked.get("error", ""), l.marked; house_burns(l); new_house(l); machine_goes(l); s = l.recover(p); assert s["state"] == "live", s
    return t.end()
def burns_late(l):
    "clients that have said their last word, and the gate everything that they get, when its machine is lost: they still get all of it"
    mirrored(l); slow = []; p = l.point()
    for _ in range(4): s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096); s.connect(("10.77.0.2", 6379)); talk("LINES", 3000, s=s); talk("QUIT", s=s); s.shutdown(socket.SHUT_WR); s.settimeout(10); slow.append(s)
    time.sleep(1); house_burns(l); new_house(l); machine_goes(l); s = l.recover(p); assert s["state"] == "live", s; want = lines(0, 3000) + b"+OK\r\n"
    for s in slow:
        got = b""
        while d := s.recv(1 << 20): got += d
        assert got == want, len(got)
    return f"{len(slow)} clients"
def mirror_hangs(l):
    "the mirror says nothing for three seconds: nobody hears anything meanwhile, no point is taken, and then all go on"
    m = mirrored(l); s = talk("INCR", "one"); hear(s); m.stop(); s.settimeout(1); new = socket.socket(); new.settimeout(1)
    # Neither an answer, nor a yes to who calls.
    for what in (lambda: hear(talk("INCR", "one", s=s)), lambda: new.connect(("10.77.0.2", 6379))):
        try: assert False, what()
        except TimeoutError: pass
    a = l.ctl("status")["mirror"]; b = l.ctl("mark-begin", "p9"); assert a == "away" and "mirror" in b["error"], (a, b); m.go_on(); s.settimeout(15); assert hear(s) == b":2\r\n"; until(l, mirror="whole")
    t = Traffic(l, 6); time.sleep(1); p = l.point(); m.stop(); time.sleep(3); m.go_on(); until(l, mirror="whole"); l.die(); r = l.recover(p); assert r["state"] == "live", r
    return t.end()
def mirror_burns(l):
    "the mirror's machine is lost: the gate waits until it is told to go on alone, then has another mirror, and then its own machine is lost"
    m = mirrored(l); t = Traffic(l, 9); time.sleep(1); p = l.point(); m.kill(); time.sleep(1); assert l.ctl("status")["mirror"] == "away"; s = l.ctl("mirror", "none"); assert s["mirror"] == "alone", s
    time.sleep(1); w = worker(l); q = l.point(); assert "error" not in l.ctl("forget", p); dies(l); l.die(); s = l.recover(q); assert s["state"] == "live" and s["mirror"] == "alone", s
    Mirror(l, "10.77.0.1:7001"); s = l.ctl("mirror", "10.77.0.1:7001"); assert "error" not in s, s; until(l, mirror="whole"); time.sleep(.3); l.flags = (*l.flags[:-1], "10.77.0.1:7001"); house_burns(l); new_house(l); machine_goes(l); s = l.recover(q); assert s["state"] == "live", s
    return t.end()
def mirror_restarts(l):
    "the mirror's process is killed twice and starts again with the log that it had: it gets all of the log anew, and takes the new one only when that is whole"
    m = mirrored(l); t = Traffic(l, 6); time.sleep(1); p = l.point()
    for wait in (.5, 0): time.sleep(.5); m.kill(); time.sleep(wait); m.run(); until(l, mirror="whole")
    m.kill(); m.run(); house_burns(l); new_house(l); machine_goes(l); s = l.recover(p); assert s["state"] == "live", s
    return t.end()
def only_one(l):
    "another gate takes over from the mirror while the first one still runs: that one stops, and neither ends a connection nor says a word"
    m = mirrored(l); t = Traffic(l, 6); time.sleep(1); p = l.point(); time.sleep(.5)
    s = socket.create_connection(("10.77.0.1", 7000)); s.sendall(b"1tucniwt" + struct.pack("<5Q", 2, 0, 0, 0, 0)); log = b""
    while (d := s.recv(1 << 20)): log += d
    yes, long, name = struct.unpack("<3Q", log[:24]); assert yes == 0 and name and long == len(log) - 24, (yes, long, len(log)); assert l.gate.wait(3) == 1; why = open(l.dir + "/gate.err").read(); assert "another gate has taken over" in why, why
    os.remove(l.dir + "/ctl"); time.sleep(.3); assert not t.bad, t.bad; house_burns(l); new_house(l); machine_goes(l); s = l.recover(p); assert s["state"] == "live", s; return t.end()
def called(l):
    "clients that were told that they are connected, and the gate's machine is lost before the gate let them in"
    m = mirrored(l); hear(talk("INCR", "a")); p = l.point(); n = 0
    for when in ("before", "after"):
        # The process that holds the connections is the one that lets them in.
        k = subprocess.Popen([sys.executable, HERE + "/strike.py", str(l.gate.pid), "let-in", when]); time.sleep(.3); s = talk("INCR", "a"); k.wait(5); house_burns(l); new_house(l); machine_goes(l); r = l.recover(p); assert r["state"] == "live", r
        n += 1; assert hear(s) == b":%d\r\n" % (n + 1); q = l.point(); l.ctl("forget", p); p = q
    return f"{n} clients"

def all_die(l):
    "every process of the gate is killed. Its kernel tells nobody, and the next one builds the connections again"
    mirrored(l); t = Traffic(l, 8); time.sleep(1); p = l.point()
    for _ in range(3): time.sleep(.5); l.gate.kill(); l.gate.wait(); os.remove(l.dir + "/ctl"); time.sleep(.2); l.gate = l.start_gate("--resume"); l.die(); s = l.recover(p); assert s["state"] == "live" and s["mirror"] == "whole", s
    return t.end()
def told_too_much(l):
    "without a mirror for a while, the kernel says yes to a request that nobody has read; the gate's machine is lost, and only whoever sent that is cut off"
    m = mirrored(l); a, b = talk("INCR", "a"), talk("INCR", "b"); hear(a); hear(b); p = l.point(); m.kill(); l.die(); l.ctl("mirror", "none"); talk("INCR", "b", s=b); time.sleep(.1); talk("INCR", "a", s=a); time.sleep(.3)  # One has the turn, so the other is not read.
    Mirror(l, "10.77.0.1:7001"); s = l.ctl("mirror", "10.77.0.1:7001"); assert "error" not in s, s; until(l, mirror="whole"); l.flags = (*l.flags[:-1], "10.77.0.1:7001"); house_burns(l); new_house(l); s = l.recover(p); assert s["state"] == "live", s
    try: assert False, a.recv(9)
    except ConnectionResetError: pass
    assert hear(b) == b":2\r\n" and ask("INCR", "a") == b":2\r\n"; return "one of two"

def let_in_twice(l):
    "a client was told that it is connected, and the gate's process dies right before or after it has it let in. The next one does, and then the mirror hangs: the client is told of nothing that arrives until the mirror has it, and then it gets its answer at once"
    m = mirrored(l); hear(talk("INCR", "a")); p = l.point(); n = 1
    for when in ("before", "after"):
        for call in ("ask", "hear"):
            was = next_one(l); k = subprocess.Popen([sys.executable, HERE + "/strike.py", str(was), call, when]); time.sleep(.3); s = socket.create_connection(("10.77.0.2", 6379), timeout=5); k.wait(5); again(l, was); time.sleep(.5)
            m.stop(); talk("INCR", "a", s=s); time.sleep(.5); left = struct.unpack("i", fcntl.ioctl(s, termios.TIOCOUTQ, b"\0" * 4))[0]; m.go_on(); n += 1; assert left > 0, (call, when, "it was told that all arrived")
            l.die(); r = l.recover(p); assert r["state"] == "live", r; at = time.time(); assert hear(s) == b":%d\r\n" % n; assert time.time() - at < 2, (call, when, time.time() - at); q = l.point(); l.ctl("forget", p); p = q
    return "four times"

MIRRORED = dict(gate_burns=MUCH, woken=MUCH, both_burn=MUCH, burns_often=MUCH, unsaid=MUCH, cut_off=MUCH, burns_late=MUCH, mirror_hangs=MUCH, mirror_burns=MUCH, mirror_restarts=MUCH, only_one=MUCH, called=MUCH, all_die=MUCH, told_too_much=MUCH, let_in_twice=MUCH)
