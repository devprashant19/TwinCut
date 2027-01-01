"""The gate's machine is lost, or the one that has a copy of its log: tests for run.py."""
import contextlib, fcntl, hmac, json, os, random, select, signal, socket, struct, subprocess, sys, termios, threading, time
from __main__ import GATE, HERE, ask, hear, sh, talk, worker
from gate_lost import MUCH, Traffic, again, dies, disk_full, lines, next_one

AT = "10.77.0.1:7000"; KEY = bytes(range(32)); PORTS = "--listen", "10.77.0.2:6379", "--service", "10.77.1.1:9001=10.77.0.1:9001"
def until(l, seconds=10, **want):
    end = time.time() + seconds
    while True:
        s = l.ctl("status")
        s["log_stuck"] = s.get("log", {}).get("stuck", "?")
        if all(s.get(k) == v for k, v in want.items()): return s
        assert time.time() < end and l.gate.poll() is None, (want, s, l.gate.poll()); time.sleep(.01)
class Mirror:
    def __init__(self, l, at=AT):
        self.l, self.at, self.key = l, at, l.dir + "/key"; l.mirrors.append(self); self.log = f"{l.dir}/mirror{len(l.mirrors)}"; open(self.key, "wb").write(KEY); self.run()
    def run(self):
        self.p = subprocess.Popen([GATE, "mirror", "--listen", self.at, "--log", self.log, "--key", self.key], stderr=open(self.l.dir + "/mirror.err", "a"))
        while True:
            try: return socket.create_connection(self.at.split(":")).close()
            except ConnectionRefusedError: assert self.p.poll() is None; time.sleep(.01)
    def stop(self): self.p.send_signal(signal.SIGSTOP)
    def go_on(self): self.p.send_signal(signal.SIGCONT)
    def kill(self): self.p.kill(); self.p.wait()
def mirrored(l):
    "A mirror, and a gate that begins with it."
    m = Mirror(l); l.flags = (*l.flags, "--key", m.key, "--mirror", AT); l.new_gate(); until(l, mirror="whole"); return m
def proof(key, *parts): return hmac.digest(key, b"".join(parts), "sha256")
class Caller:
    "Calls a mirror as a gate does, if it has the key."
    def __init__(self, key=KEY, at=AT):
        ip, port = at.split(":"); self.s = socket.create_connection((ip, port), timeout=5); mine = os.urandom(32); self.s.sendall(b"twincut2" + mine); first = self.take(64)
        say = lambda what: proof(key, what, socket.inet_aton(ip), struct.pack(">H", int(port)), mine, first[:32])
        self.sure = first[32:] == say(b"this is the mirror"); self.n = 0; self.hello = say(b"this is the gate"); self.says, self.hears = say(b"what the gate says"), say(b"what the mirror says")
    def take(self, n):
        got = b""
        while len(got) < n: d = self.s.recv(n - len(got)); assert d, f"it hung up after {len(got)} of {n} bytes"; got += d
        return got
    def say(self, *words): body = struct.pack(f"<{len(words)}Q", *words); long = struct.pack("<I", len(body)); self.s.sendall(self.hello + long + body + proof(self.says, struct.pack("<Q", 0), long, body))
    def hear(self): long = self.take(4); body = self.take(*struct.unpack("<I", long)); assert self.take(32) == proof(self.hears, struct.pack("<Q", self.n), long, body); self.n += 1; return body
    def take_over(self):
        self.say(2, 0, 0, 0, 0); yes, long, name = struct.unpack("<3Q", self.hear()); got = 0
        while yes == 0 and got < long: got += len(self.hear())
        return yes == 0 and name and got == long
def hung_up(s, seconds=5):
    "Everything that somebody hears until the other side hangs up."
    got = b""; s.settimeout(seconds)
    try:
        while d := s.recv(1 << 16): got += d
    except ConnectionResetError: pass
    return got
@contextlib.contextmanager
def on_the_wire(which):
    "What crosses between the gate's machine and the others, as far as `which` wants it: from, to, number, what arrived, data."
    w = socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, socket.htons(3)); w.bind(("c0", 0)); w.settimeout(.05); all, go = [], [1]
    def look():
        while go:
            try: p, at = w.recvfrom(1 << 16)
            except TimeoutError: continue
            if at[1] != 0x800 or p[9] != 6: continue
            t = p[(p[0] & 15) * 4:struct.unpack(">H", p[2:4])[0]]; a, b, seq, ack = struct.unpack(">HHII", t[:12]); x = (socket.inet_ntoa(p[12:16]), a), (socket.inet_ntoa(p[16:20]), b), seq, ack, t[(t[12] >> 4) * 4:]
            if which(*x): all.append(x)
    th = threading.Thread(target=look); th.start()
    try: yield all
    finally: time.sleep(.1); go.clear(); th.join(); w.close()
def packet(a, b, seq, ack=0, data=b"", flags=24):
    "What `a` would say to `b`."
    t = struct.pack(">HHIIBBHHH", a[1], b[1], seq & 0xffffffff, ack & 0xffffffff, 80, flags, 500, 0, 0) + data; ends = socket.inet_aton(a[0]) + socket.inet_aton(b[0]); p = ends + struct.pack(">HH", 6, len(t)) + t + bytes(len(t) % 2)
    n = sum(struct.unpack(f">{len(p) // 2}H", p)); n = (n >> 16) + (n & 65535); n += n >> 16; return struct.pack(">BBHHHBBH", 69, 0, 20 + len(t), 0, 0, 64, 6, 0) + ends + t[:16] + struct.pack(">H", ~n & 65535) + t[18:]
def inject(a, b, *what):
    "Says this to `b` in the name of `a`, from where such a packet may come."
    where = ["ip", "netns", "exec", "gate"] if a[0] == "10.77.0.2" else []; say = f"import socket; socket.socket(2, 3, 255).sendto({packet(a, b, *what)!r}, {(b[0], 0)!r})"; subprocess.run([*where, sys.executable, "-c", say], check=True)
def house_burns(l):
    "The gate's machine is gone from one moment to the next. Its network goes first, so that its kernel cannot say goodbye."
    sh("ip link del c0"); l.gate.kill(); l.gate.wait(); os.path.exists(l.dir + "/ctl") and os.remove(l.dir + "/ctl"); sh("ip netns del gate")
def new_house(l, wait=.3, same=False):
    "Another machine with the same address, or the same one started again without the end of its log. It says nothing from the first moment on, and the new gate comes a while later."
    if same: os.truncate(l.dir + "/log", os.path.getsize(l.dir + "/log") // 2); open(l.dir + "/log.boot", "w").write("another")
    elif os.path.exists(l.dir + "/log"): os.remove(l.dir + "/log")
    sh("ip netns add gate; ip link add c0 type veth peer name g0; ip link set g0 netns gate; ip addr add 10.77.0.1/24 dev c0; ip link set c0 up; ip -n gate addr add 10.77.0.2/24 dev g0; ip -n gate link set lo up")
    sh(f"ip netns exec gate {GATE} shut {' '.join(PORTS)}; ip -n gate link set g0 up"); wait() if callable(wait) else time.sleep(wait); l.gate = l.start_gate("--resume")
def machine_goes(l): l.machine.kill(); l.machine.wait(); sh("ip netns del box", ok=True)

def gate_burns(l):
    "the gate's machine is lost under load: another one with the same address goes on with every connection, also with a client that spoke while there was none"
    mirrored(l); t = Traffic(l, 6); c = talk("INCR", "late"); hear(c); time.sleep(1.5); p = l.point(); time.sleep(1); house_burns(l); talk("INCR", "late", s=c); new_house(l, wait=1); machine_goes(l); s = l.recover(p); assert s["state"] == "live", s
    c.settimeout(10); assert hear(c) == b":2\r\n"
    return t.end()
def woken(l):
    "a client speaks while there is no gate for some seconds, and its kernel has just said that again and would do so next only after six more: the next gate has it do so at once"
    mirrored(l); t = Traffic(l, 6); c = talk("INCR", "late"); hear(c); time.sleep(.5); p = l.point(); house_burns(l); said = time.time(); talk("INCR", "late", s=c)
    # How long its kernel waits now, in seconds. It is twice as long after each time.
    def its(): return struct.unpack_from("I", c.getsockopt(socket.IPPROTO_TCP, socket.TCP_INFO, 64), 8)[0] / 1e6
    def until_it_waits():
        while its() < 6: assert time.time() < said + 30, its(); time.sleep(.01)
    new_house(l, wait=until_it_waits); next_try, began = its(), time.time(); machine_goes(l); s = l.recover(p); assert s["state"] == "live", s; c.settimeout(20); assert hear(c) == b":2\r\n"; took = time.time() - began; assert took < next_try - 2, (took, next_try)
    return f"heard {took:.1f} s after the gate began, and not after {next_try:.1f}; {t.end()}"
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
    "another gate takes over from the mirror while the first one still runs: that one says so, and neither ends a connection nor says a word, also when all of it dies and it starts again on the same machine"
    m = mirrored(l); t = Traffic(l, 6); time.sleep(1); p = l.point(); time.sleep(.5)
    c = Caller(); assert c.sure and c.take_over(); until(l, 3, mirror="fenced"); e = l.ctl("mark-begin", "p9"); assert "mirror" in e["error"], e
    # A connection that only the other gate knows. The kernel here would end it.
    stray = lambda: inject(("10.77.0.1", 4444), ("10.77.0.2", 6379), 1, 1, b"for the other one")
    with on_the_wire(lambda a, b, *_: a == ("10.77.0.2", 6379)) as said: time.sleep(.5); stray(); dies(l); until(l, 3, mirror="fenced"); time.sleep(.3); l.gate.kill(); l.gate.wait(); os.remove(l.dir + "/ctl"); l.gate = l.start_gate("--resume"); until(l, 3, mirror="fenced"); stray(); time.sleep(.3)
    assert not said and not t.bad, (len(said), said[:3], t.bad); house_burns(l); new_house(l); machine_goes(l); s = l.recover(p); assert s["state"] == "live", s; return t.end()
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
    for _ in range(3): time.sleep(.5); l.gate.kill(); l.gate.wait(); os.remove(l.dir + "/ctl"); time.sleep(.2); l.gate = l.start_gate("--resume"); l.die(); s = l.recover(p); assert s["state"] == "live", s; until(l, mirror="whole")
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

def disk_fills(l):
    "the gate's disk is full six times under load, and sometimes the gate's process is killed then: everybody waits for room and goes on, and the mirror has the same log in the end"
    sh("mkdir /run/some; mount -t tmpfs -o size=300m t /run/some"); l.flags = ("--hold", "64", "--log", "/run/some/log"); mirrored(l); t = Traffic(l, 14); time.sleep(.5); p = l.point()
    for i in range(6):
        time.sleep(.4)
        with disk_full("/run/some"):
            end = time.time() + 5
            while l.ctl("status")["log"]["stuck"] is None: assert time.time() < end; time.sleep(.01)
            time.sleep(.3)
            if i % 3 == 2: dies(l); time.sleep(.3); assert l.ctl("status")["log"]["stuck"]
        until(l, log_stuck=None, mirror="whole")
        if i % 3 == 2: l.die(); s = l.recover(p); assert s["state"] == "live", s
        q = l.point(); assert "error" not in l.ctl("forget", p); p = q
    house_burns(l); os.remove("/run/some/log"); new_house(l); machine_goes(l); s = l.recover(p); assert s["state"] == "live", s; return t.end()
def fenced(l):
    "somebody who has the key takes the log and is gone. The gate is told that no other one is there, goes on alone, and then has another mirror"
    m = mirrored(l); t = Traffic(l, 8); time.sleep(1); p = l.point(); assert Caller().take_over(); until(l, 3, mirror="fenced"); time.sleep(.5); m.kill(); s = l.ctl("mirror", "none"); assert s["mirror"] == "alone", s; time.sleep(.5)
    Mirror(l, "10.77.0.1:7001"); s = l.ctl("mirror", "10.77.0.1:7001"); assert "error" not in s, s; until(l, mirror="whole"); time.sleep(.3); l.flags = (*l.flags[:-1], "10.77.0.1:7001"); house_burns(l); new_house(l); machine_goes(l); s = l.recover(p); assert s["state"] == "live", s
    return t.end()
def strangers(l):
    "others in the network ask the mirror for the log, as it was done without a key, with another key, and with all that the true gate said: they get nothing, and nobody notices"
    with on_the_wire(lambda a, b, *_: b == ("10.77.0.1", 7000)) as said: m = mirrored(l); time.sleep(.2)
    calls = [b"".join(x[4] for x in said if x[0] == a) for a in dict.fromkeys(x[0] for x in said)]; [true] = [c for c in calls if len(c) > 72 and c.startswith(b"twincut2")]; t = Traffic(l, 6); time.sleep(.5)
    with on_the_wire(lambda a, b, seq, ack, data: b == ("10.77.0.1", 7000) and b"twincut2" in data) as anew:
        for i in range(20):
            s = socket.create_connection(("10.77.0.1", 7000)); s.sendall(b"1tucniwt" + struct.pack("<5Q", 2, 0, 0, 0, 0)); got = hung_up(s); assert got == b"", got
            c = Caller(bytes(32)); assert not c.sure; c.say(2, 0, 0, 0, 0); got = hung_up(c.s); assert got == b"", got
            s = socket.create_connection(("10.77.0.1", 7000)); s.sendall(true); got = hung_up(s); assert len(got) == 64, got
            assert l.ctl("status")["mirror"] == "whole"
        # The same one as in the live test.
        r = subprocess.run([sys.executable, HERE + "/../../../live/stranger.py", AT, "--seconds", "1.5"], capture_output=True, text=True); n = json.loads(r.stdout or "{}"); assert n and min(n["old_greeting"], n["wrong_key"], n["said_nothing"]) > 0 == n["told"] == n["not_there"], (n, r.stderr); assert l.ctl("status")["mirror"] == "whole"
    assert not anew, "the gate had to call again"; p = l.point(); house_burns(l); new_house(l); machine_goes(l); s = l.recover(p); assert s["state"] == "live", s
    return f"{60 + sum(n.values())} were refused; {t.end()}"
def silent_callers(l):
    "four hundred call the mirror and say nothing, or one byte now and then, and more come all the time: nobody waits for that, and a gate that starts meanwhile has its mirror at once"
    mirrored(l); p = l.point(); go, n, waits, told = [1], [0], [], []; begun = time.time()
    def stranger(i):
        while go:
            try: s = socket.create_connection(("10.77.0.1", 7000), timeout=5, source_address=(f"127.0.{i % 40}.9", 0)); n[0] += 1; s.settimeout(.2)
            except OSError: continue
            while go:
                try: i % 2 or s.send(b"t"); told.append(s.recv(9)); break
                except TimeoutError: pass
                except OSError: break
            s.close()
    ts = [threading.Thread(target=stranger, args=(i,), daemon=True) for i in range(400)]; [t.start() for t in ts]; c = talk("INCR", "a"); hear(c); k = 1
    while time.time() < begun + 4: at = time.time(); talk("INCR", "a", s=c); k += 1; assert hear(c) == b":%d\r\n" % k; waits.append(time.time() - at)
    assert l.ctl("status")["mirror"] == "whole"; at = time.time(); dies(l); until(l, mirror="whole"); back = time.time() - at; l.die(); s = l.recover(p); assert s["state"] == "live", s; go.clear(); [t.join() for t in ts]; talk("INCR", "a", s=c); assert hear(c) == b":%d\r\n" % (k + 1)
    assert not any(told), set(told); assert max(waits) < .5 and back < 2, (max(waits), back); return f"{n[0]} callers, {k} requests, the longest wait {max(waits) * 1000:.0f} ms, and {back:.2f} s for the next gate"
def forged(l):
    "somebody on the way says something in the name of the gate to the mirror, or the other way round, and all numbers are right: nothing of it is believed, and nothing of it is in the log"
    mirrored(l); p = l.point(); c = talk("INCR", "a"); hear(c); waits = []
    with on_the_wire(lambda a, b, *_: 7000 in (a[1], b[1])) as said:
        for i in range(12):
            # These words meant "another one is the gate", and "I have all of it", when there were no proofs.
            talk("INCR", "a", s=c); assert hear(c) == b":%d\r\n" % (2 * i + 2); time.sleep(.15); a, b, seq, ack, data = [x for x in said if x[4] and (x[0][1] == 7000) == bool(i % 2)][-1]; n = len(said)
            inject(a, b, seq + len(data), ack, struct.pack("<Q", (1, 1 << 63 | 1 << 40)[i // 2 % 2]) * 8); at = time.time(); talk("INCR", "a", s=c); assert hear(c) == b":%d\r\n" % (2 * i + 3); waits.append(time.time() - at)
            time.sleep(.1); assert any(x[4].startswith(b"twincut2") for x in said[n:]), f"{i}: nobody noticed"; until(l, 3, mirror="whole")
    why = open(l.dir + "/mirror.err").read(); assert why.count("a message is not what the other side said") == 6, why; t = Traffic(l, 5); time.sleep(.5); house_burns(l); new_house(l); machine_goes(l); s = l.recover(p); assert s["state"] == "live", s
    talk("INCR", "a", s=c); assert hear(c) == b":26\r\n"; return f"12 times, after which a client waited {max(waits) * 1000:.0f} ms at most; {t.end()}"
def only_calls(l):
    "somebody calls twenty thousand times and never answers, and then a whole network does: no more of them are in the log than may be at it at once, and others are let in meanwhile, or soon after"
    mirrored(l); hear(talk("INCR", "a")); raw = socket.socket(socket.AF_INET, socket.SOCK_RAW, 255); raw.setsockopt(1, 7, 4 << 20); gate = "10.77.0.2", 6379; n, waits = 1, []; size = lambda: os.path.getsize(l.dir + "/log"); was = [size()]
    def flood(who):
        for i in range(20000): raw.sendto(packet((who(i), 1024 + i), gate, i * 7919, flags=2), ("10.77.0.2", 0)); i % 50 or time.sleep(.002)
    def let_in(timeout):
        nonlocal n; at = time.time(); s = socket.create_connection(gate, timeout=timeout); waits.append(time.time() - at); talk("INCR", "a", s=s); n += 1; assert hear(s) == b":%d\r\n" % n; s.close()
    t = threading.Thread(target=flood, args=(lambda i: "10.77.0.77",)); t.start()
    while t.is_alive(): let_in(1); time.sleep(.02)
    was.append(size()); flood(lambda i: f"10.77.0.{20 + i % 200}"); time.sleep(.3); was.append(size()); one, all = was[1] - was[0], was[2] - was[0]; assert one < 300_000 and all < 1_000_000, was; assert max(waits) < .9, max(waits); began = time.time()
    while True:
        try: let_in(.5); break
        except TimeoutError: assert time.time() < began + 14, "nobody gets in any more"
    until(l, mirror="whole"); return f"{one >> 10} kB of one and {all >> 10} kB of all in the log; {len(waits) - 1} others waited {max(waits[:-1]) * 1000:.0f} ms at most, and the next one {time.time() - began:.1f} s"
MIRRORED = dict(disk_fills=[], only_calls=MUCH, fenced=MUCH, strangers=MUCH, silent_callers=MUCH, forged=MUCH, gate_burns=MUCH, woken=MUCH, both_burn=MUCH, burns_often=MUCH, unsaid=MUCH, cut_off=MUCH, burns_late=MUCH, mirror_hangs=MUCH, mirror_burns=MUCH, mirror_restarts=MUCH, only_one=MUCH, called=MUCH, all_die=MUCH, told_too_much=MUCH, let_in_twice=MUCH)
