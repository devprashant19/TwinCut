#!/usr/bin/env python3
"""The gate on real Linux TCP, without Virtax. Needs only unprivileged namespaces:

    gate/tests/net/run.py [NAME ...]

As root, copies get the packet rules that they get in a cluster. Most kernels let nobody else change addresses in these.
"""
import contextlib, ctypes, itertools, json, os, random, shutil, signal, socket, struct, subprocess, sys, tempfile, threading, time, zlib
HERE = os.path.dirname(os.path.abspath(__file__)); ROOT = os.path.abspath(HERE + "/../../.."); GATE = os.environ.get("GATE", ROOT + "/gate/target/release/twincut-gate")
if os.environ.get("IN_NS") != "1":
    os.execvpe("unshare", ["unshare", "-nm" if os.geteuid() == 0 else "-rnm", "--", sys.executable, os.path.abspath(__file__), *sys.argv[1:]], {**os.environ, "IN_NS": "1"})

def sh(c, ok=False): return subprocess.run(c, shell=True, check=not ok, capture_output=True, text=True).stdout
sh("mount --make-rprivate /; mount -t tmpfs t /run; mkdir /run/small; mount -t tmpfs -o size=1m t /run/small; ip link set lo up")

class Lab:
    def __init__(self, *flags):
        # What is said behind "--" is for the machine.
        flags, self.words = [list(x) for _, x in itertools.groupby(flags, lambda f: f == "--")][::2] if "--" in flags else (flags, [])
        self.dir = tempfile.mkdtemp(prefix="gate-"); self.n = 0; self.flags = flags; self.charges = []; self.scenes = []; self.mirrors = []
        self.machine = self.second = None; self.box = 2; self.house(); self.wire(); self.machine = self.start(); self.gate = self.start_gate()
        self.server = socket.create_server(("10.77.0.1", 9001)); threading.Thread(target=self.serve, daemon=True).start()
    def house(self):
        sh("ip netns add gate; ip link add c0 type veth peer name g0; ip link set g0 netns gate; ip addr add 10.77.0.1/24 dev c0; ip link set c0 up")
        sh("ip -n gate addr add 10.77.0.2/24 dev g0; ip -n gate link set g0 up; ip -n gate link set lo up")
    def kill_gate(self):
        self.gate.kill(); self.gate.wait(); self.kill_gate_net()
    def kill_gate_net(self):
        if os.path.exists(self.dir + "/ctl"): os.remove(self.dir + "/ctl")
        sh("ip netns del gate; ip link del c0", ok=True); time.sleep(.05); self.house()
    def new_gate(self):
        self.gate.kill(); self.gate.wait(); os.remove(self.dir + "/ctl"); self.gate = self.start_gate()
    def wire(self):
        sh("ip netns add box; ip -n gate link add g1 type veth peer name m0; ip -n gate link set m0 netns box; ip -n gate addr add 10.77.1.1/24 dev g1; ip -n gate link set g1 up; ip netns exec gate sh -c 'echo 0 >/proc/sys/net/ipv4/conf/g1/rp_filter'")
        sh("ip -n box addr add 10.77.1.2/24 dev m0; ip -n box link set m0 up; ip -n box link set lo up")
    def serve(self):
        while True:
            try: s, _ = self.server.accept()
            except OSError: return
            threading.Thread(target=self.one, args=(s,), daemon=True).start()
    def one(self, s):
        try:
            for line in s.makefile("rb"):
                if line.startswith(b"flood"): return [s.sendall(bytes(1 << 20)) for _ in range(600)]
                if line.startswith(b"mute"): continue
                if line.startswith(b"part"): s.sendall(b"half of an ans"); time.sleep(.2); return broken(s)
                self.charges.append(line.decode().split()[1]); time.sleep(.01); s.sendall(b"paid " + line.split()[1] + b"\n")
        except OSError: pass  # The machine at the other end was killed.
    def names(self, n): return ("box", "g1", "m0") if n == 2 else (f"box{n}", f"g{n}", f"m{n}")
    def start(self, *a, n=None):
        p = subprocess.Popen(["ip", "netns", "exec", self.names(n or self.box)[0], "/usr/bin/python3", HERE + "/machine.py", *self.words, *a], cwd=self.dir, stderr=open(self.dir + "/machine.err", "a"))
        # A machine from a point has its connections from the first moment. This one has to make them first.
        while p.poll() is None and not os.path.exists(self.dir + "/up"): time.sleep(.005)
        os.remove(self.dir + "/up"); return p
    def gate_words(self): return [GATE, "run", "--machine", "10.77.1.2", "--listen", "10.77.0.2:6379", *([] if "--epoll" in self.words else ["--service", "10.77.1.1:9001=10.77.0.1:9001"])]
    def start_gate(self, *more):
        p = subprocess.Popen(["ip", "netns", "exec", "gate", *self.gate_words(), "--control", self.dir + "/ctl", *self.flags, *more], stderr=open(self.dir + "/gate.err", "a"))
        for _ in range(100):
            if os.path.exists(self.dir + "/ctl"): break
            time.sleep(.02)
        time.sleep(.05); return p
    def ctl(self, *w):
        r = subprocess.run([GATE, "ctl", "--control", self.dir + "/ctl", *w], capture_output=True, text=True, timeout=30); return json.loads(r.stdout or '{"error":"%s"}' % r.stderr.strip())
    def point(self, wait=.0):
        self.n += 1; p = f"p{self.n}"; assert "error" not in self.ctl("mark-begin", p); wait = wait if callable(wait) else lambda s=wait: time.sleep(s); wait()
        open(self.dir + "/save-as", "w").write(p); os.kill(self.machine.pid, signal.SIGUSR1)
        while not os.path.exists(f"{self.dir}/{p}"): time.sleep(.005)
        wait(); self.marked = self.ctl("mark-end", p); return p
    def die(self):
        # Its network goes first, so that its kernel cannot say goodbye.
        box, card, _ = self.names(self.box); sh(f"ip -n gate link del {card}"); self.machine.kill(); self.machine.wait(); sh(f"ip netns del {box}")
    def place(self, n):
        # Another address, for a copy that keeps the machine's own one behind it.
        box, card, inner = self.names(n); assert "error" not in self.ctl("expect", f"10.77.1.{n}")
        sh(f"ip netns add {box}; ip -n gate link add {card} type veth peer name {inner}; ip -n gate link set {inner} netns {box}; ip -n gate addr add 10.77.1.1/32 dev {card}; ip -n gate link set {card} up; ip -n gate route add 10.77.1.{n}/32 dev {card}")
        sh(f"ip netns exec gate sh -c 'echo 0 >/proc/sys/net/ipv4/conf/{card}/rp_filter'; ip -n {box} addr add 10.77.1.{n}/24 dev {inner}; ip -n {box} link set {inner} up; ip -n {box} link set lo up"); mask(box, inner, f"10.77.1.{n}")
    def beside(self, p, n=3, *a):
        self.place(n); self.other = n; self.second = self.start("--from", p, *a, n=n); r = self.ctl("follow", p, "at", f"10.77.1.{n}"); assert "error" not in r, r
    def in_step(self, seconds=15):
        end = time.time() + seconds
        while (s := self.ctl("status"))["second"] is None or s["second"]["state"] != "following" or s["second"]["late"] > 300: assert time.time() < end and s["second_why"] is None, s; time.sleep(.01)
        return s["second"]
    def change(self):
        # What a keeper does: the second machine is the machine now, and the first one is removed.
        r = self.ctl("take-over"); assert "error" not in r, r; self.die(); self.machine, self.second, self.box = self.second, None, self.other; return self.settle()
    def back(self, p, *a, tell=True):
        # Nothing may take the address before the gate has let go of the old machine: a kernel without
        # the connections would answer its last retransmissions with resets.
        if tell: self.ctl("lost")
        # The address may have been let go of since.
        assert "error" not in self.ctl("expect", "10.77.1.2")
        self.wire()
        self.machine = self.start("--from", p, *a)
    def recover(self, p, *a, paced=False, tell=True):
        self.back(p, *a, tell=tell); self.ctl("restored", p, *(["paced"] if paced else [])); return self.settle()
    def settle(self, seconds=20):
        end = time.time() + seconds
        while time.time() < end:
            s = self.ctl("status")
            if s.get("state") in ("live", "refused"): return s
            time.sleep(.02)
        return self.ctl("status")
    def clients(self, *a, n=8, seconds=6):
        self.history = self.dir + "/history.jsonl"
        self.load = subprocess.Popen([sys.executable, ROOT + "/proof/clients.py", "10.77.0.2:6379", "--clients", str(n), "--seconds", str(seconds), "--grace", "15", "--out", self.history, *a], stdout=subprocess.PIPE, text=True)
    def verdict(self):
        self.load.wait(); r = subprocess.run([sys.executable, ROOT + "/proof/check.py", self.history], capture_output=True, text=True); self.why = r.stderr; return json.loads(r.stdout)
    def close(self):
        for p in filter(None, (self.gate, self.machine, self.second, *(m.p for m in self.mirrors))):
            p.kill(); p.wait()
        for p, box in self.scenes: p.kill(); p.wait(); sh(f"ip netns pids {box} | xargs -r kill")
        self.server.shutdown(2); self.server.close(); sh("for n in gate box box3 box4; do ip netns del $n; done; ip link del c0", ok=True); time.sleep(.05)
        for f in ("gate.err", "machine.err", *["mirror.err"][:len(self.mirrors)]):
            t = open(f"{self.dir}/{f}").read()
            if t: print(f"   {f}: {t[-1500:]}")
        shutil.rmtree(self.dir)

def put_on(box, own, *more): return subprocess.run(["ip", "netns", "exec", box, GATE, "mask", "--as", "10.77.1.2", "--own", own, "--gate", "10.77.1.1", *more], capture_output=True, text=True).stderr
def mask(box, card, own):
    # Newer kernels let nobody but the computer's own root change addresses in packet rules. There the same is put together by hand.
    global by_hand
    if why := put_on(box, own):
        assert "not permitted" in why, why; by_hand = True
        change = lambda way, at, was, now: f"tc -n {box} filter add dev {card} {way} protocol ip flower {at}_ip {was} action pedit ex munge ip {at} set {now} pipe action csum ip4h and tcp; "
        sh(f"set -e; ip netns exec {box} sh -c 'echo 1 >/proc/sys/net/ipv4/conf/{card}/arp_ignore; echo 2 >/proc/sys/net/ipv4/conf/{card}/arp_announce'; tc -n {box} qdisc add dev {card} clsact; "
           + change("ingress", "dst", own, "10.77.1.2") + change("egress", "src", "10.77.1.2", own) + f"ip -n {box} addr add 10.77.1.2/32 dev lo; ip -n {box} route add 10.77.1.1/32 dev {card} src 10.77.1.2")
by_hand = False
def worker(l):
    # With a log, one process holds the connections and its child is the gate. That one's own children have a lower priority.
    pid = l.gate.pid; its = [int(p) for p in open(f"/proc/{pid}/task/{pid}/children").read().split()]; return its[0] if its else pid

def talk_bytes(*q): return b"*%d\r\n" % len(q) + b"".join(b"$%d\r\n%s\r\n" % (len(str(x)), str(x).encode()) for x in q)
def talk(*q, s=None, at=("10.77.0.2", 6379)): s = s or socket.create_connection(at, timeout=15); s.sendall(talk_bytes(*q)); return s
def hear(s, end=b"\r\n"):
    b = b""
    while not b.endswith(end): 
        d = s.recv(1 << 16)
        if not d: raise EOFError(b)
        b += d
    return b
def broken(s): s.setsockopt(1, 13, struct.pack("ii", 1, 0)); s.shutdown(0); s.close()
def good(v, l): assert v["ok"], (v, l.why); return v

def under_load(l):
    "dies under load, comes back from a point that is seconds old"
    l.clients(); time.sleep(1.5); p = l.point(); time.sleep(2); l.die(); time.sleep(.3); s = l.recover(p); assert s["state"] == "live", s
    v = good(l.verdict(), l); return f"{v['acknowledged_writes']} writes, {s['recovery']}"
def synced(l): return under_load(l)
synced.__doc__ = "the same, when nothing leaves before the log is on the disk"
def crash(l):
    "the process is killed, its kernel ends every connection, and an empty one takes its place: nobody hears either"
    l.clients(); time.sleep(1); p = l.point(); time.sleep(1); l.machine.kill(); l.machine.wait(); time.sleep(.05); l.machine = l.start(); time.sleep(.7)
    s = l.ctl("status"); assert s["state"] == "suspect", s
    late = talk("INCR", "late"); late.settimeout(.5)
    try: assert False, hear(late)
    except TimeoutError: late.settimeout(15)
    l.ctl("lost"); l.die(); s = l.recover(p); assert s["state"] == "live", s
    assert hear(late) == b":1\r\n"; good(v := l.verdict(), l); return f"{v['acknowledged_writes']} writes"
def taken(l):
    "the copy's kernel remembers another connection between the same two ports: what it says of that one is not taken for this one"
    hear(talk("INCR", "a")); held = []
    def wait():
        # After the capture, and before the point is ready.
        if os.path.exists(f"{l.dir}/p1"): held.append(talk("INCR", "x")); assert hear(held[0]) == b":1\r\n"
    p = l.point(wait); ports = [x.split()[2].rsplit(":", 1)[1] for x in sh("ip netns exec gate ss -Htn state established dst 10.77.1.2").splitlines()] or [x.split()[2] for x in sh("ip netns exec gate ss -Htn").splitlines()]
    l.die(); l.back(p)
    for port in ports:
        subprocess.run(["ip", "netns", "exec", "gate", sys.executable, "-c", f"import socket; s = socket.socket(); s.setsockopt(1, 2, 1); s.setsockopt(1, 36, 0x7c1d); s.settimeout(3); s.bind(('', {port})); s.connect(('10.77.1.2', 6379)); s.sendall({talk_bytes('QUIT')!r}); [0 for _ in iter(lambda: s.recv(99), b'')]"], check=False, capture_output=True)
    assert "TIME-WAIT" in sh("ip netns exec box ss -Htan"), ports
    l.ctl("restored", p); s = l.settle(); assert s["state"] == "live", s; assert hear(talk("INCR", "x", s=held[0])) == b":2\r\n"
def far(l):
    "a copy that is 20 ms away: the gate says so while that one catches up, and how much is left, and nothing of it afterwards"
    c = socket.create_connection(("10.77.0.2", 6379), timeout=30); p = l.point()
    for i in range(1, 101): talk("INCR", "a", s=c); assert hear(c) == b":%d\r\n" % i
    l.die(); l.back(p); sh("tc -n gate qdisc add dev g1 root netem delay 20ms"); l.ctl("restored", p); seen = []
    while (s := l.ctl("status"))["state"] in ("probing", "replaying"): seen.append((s["recovery"]["round_trip_us"], s["log"]["cursor"])); time.sleep(.02)
    assert s["state"] == "live" and s["recovery"]["round_trip_us"] is None, s
    told = [us for us, _ in seen if us]; assert len(told) > 20 and all(20_000 <= us < 30_000 for us in told), told; assert len({at for _, at in seen}) > 20, seen
    talk("INCR", "a", s=c); assert hear(c) == b":101\r\n"; return f"{min(told) / 1000:.1f} ms"
def side(l):
    "two programs in one machine, each with a port of its own: the second one is killed, and nobody hears of it"
    there = ("10.77.0.2", 6380); l.clients(seconds=4); time.sleep(.5); c = talk("INCR", "aside", at=there); assert hear(c) == b":1\r\n"
    time.sleep(.3); p = l.point(); talk("INCR", "aside", s=c); assert hear(c) == b":2\r\n"; t = time.time(); l.machine.send_signal(signal.SIGHUP)
    while (s := l.ctl("status"))["state"] != "suspect": assert time.time() < t + 1, s; time.sleep(.005)
    t = time.time() - t; assert "port 6380" in s["why"], s
    talk("INCR", "aside", s=c); l.ctl("lost"); l.die(); s = l.recover(p); assert s["state"] == "live", s
    assert hear(c) == b":3\r\n"; d = talk("INCR", "aside", at=there); assert hear(d) == b":4\r\n"; good(l.verdict(), l); return f"seen after {t * 1000:.0f} ms"
def side_stuck(l):
    "a program that takes nobody in, in a machine with two: who comes to the other one does not wait for it"
    there = ("10.77.0.2", 6380); l.clients(seconds=3); stuck = [socket.create_connection(there, timeout=15) for _ in range(4)]; time.sleep(.5); longest = 0
    for i in range(1, 20): t = time.time(); c = talk("INCR", "short"); assert hear(c) == b":%d\r\n" % i; c.shutdown(1); assert c.recv(1) == b""; longest = max(longest, time.time() - t)
    assert l.ctl("status")["state"] == "live" and longest < .3, longest; l.point(); assert "error" not in l.marked, l.marked; [c.close() for c in stuck]; good(l.verdict(), l); return f"{longest * 1000:.0f} ms at most"
def no_goodbye(l):
    "the gate lets go of a machine that still runs and hears it: that one is told nothing, and neither is a client"
    talkers = [talk("INCR", "a") for _ in range(4)]; [hear(s) for s in talkers]; p = l.point(); [hear(talk("INCR", "a", s=s)) for s in talkers]
    open_ = lambda: [x.split()[0] for x in sh("ip netns exec box ss -Htan sport = :6379").splitlines() if not x.startswith("LISTEN")]
    assert open_() == ["ESTAB"] * 4, open_(); l.ctl("lost"); time.sleep(.5); assert open_() == ["ESTAB"] * 4, open_()
    l.die(); s = l.recover(p, tell=False); assert s["state"] == "live", s; talk("INCR", "a", s=talkers[0]); assert hear(talkers[0]) == b":9\r\n"; return "4 connections are still open there"
def many_deaths(l):
    "six deaths, each from a random one of the last points, the newest or not"
    l.clients(seconds=12); r = random.Random(4); ps = [l.point()]
    for i in range(6):
        for _ in range(r.randrange(3)): time.sleep(r.random() * .4); ps.append(l.point(r.random() * .05))
        while len(ps) > 3: l.ctl("forget", ps.pop(0))
        time.sleep(r.random() * .8); l.die(); p = r.choice(ps); s = l.recover(p); assert s["state"] == "live", (i, p, s)
    v = good(l.verdict(), l); return f"{v['acknowledged_writes']} writes"
def twice(l):
    "dies again while it is being brought up to date"
    l.clients(); time.sleep(.5); p = l.point(); time.sleep(3); l.die(); l.back(p); l.ctl("restored", p); time.sleep(.12); at = l.ctl("status")["state"]; l.die(); s = l.recover(p); assert s["state"] == "live", s
    good(l.verdict(), l); return f"second death while {at}"
def silenced(l):
    "the copy goes away without a word while it is being brought up to date: that is noticed at once"
    l.clients(); time.sleep(.5); p = l.point(); time.sleep(3); l.die(); l.back(p); l.ctl("restored", p); time.sleep(.3); assert l.ctl("status")["state"] == "replaying"
    sh("ip -n gate link set g1 down"); t = time.time(); s = l.settle(); t = time.time() - t; assert s["state"] == "refused" and "does not answer" in s["why"] and t < 2, (t, s)
    l.die(); s = l.recover(p); assert s["state"] == "live" and s["recovery"]["down_ms"] > 0, s; good(l.verdict(), l); return f"after {t:.1f} s"
def payments(l):
    "calls to a service are made once"
    p, orders, n = l.point(), [], [0]; stop = time.time() + 5; bad = []
    def shop(i):
        s = None
        while time.time() < stop:
            n[0] += 1; o = f"o{i}-{n[0]}"; s = talk("PAY", o, s=s); a = hear(s); orders.append(o)
            if a != b"+paid %s\r\n" % o.encode(): bad.append((o, a))
    ts = [threading.Thread(target=shop, args=(i,)) for i in range(4)]; [t.start() for t in ts]
    time.sleep(1.2); p2 = l.point(); time.sleep(.8); l.die(); s1 = l.recover(p); assert s1["state"] == "live", s1
    time.sleep(.6); l.die(); s = l.recover(p2); assert s["state"] == "live", s; [t.join() for t in ts]
    assert not bad, bad[:3]; assert len(l.charges) == len(set(l.charges)), "charged twice"; assert sorted(l.charges) == sorted(orders), (len(l.charges), len(orders)); return f"{len(orders)} orders, {len(l.charges)} charges"
def crowded(l):
    "a machine that ends hundreds of connections a second, each after one request: its kernel forgets most of them, and still each point can be used"
    ended, stop, waits = [0] * 12, threading.Event(), []
    def one(i):
        while not stop.is_set():
            t = time.time(); s = talk("INCR", f"c{i}"); assert hear(s) == b":%d\r\n" % (ended[i] + 1); ended[i] += 1; talk("QUIT", s=s); hear(s); assert s.recv(9) == b""; s.close(); waits.append(time.time() - t)
    ts = [threading.Thread(target=one, args=(i,)) for i in range(12)]; [t.start() for t in ts]; began = time.time()
    while sum(ended) < 600: assert time.time() < began + 30, ended; time.sleep(.01)
    p, back, spoilt = None, [], 0
    for i in range(8):
        while True:
            n = sum(ended); q = l.point(.05)
            if "error" not in l.marked: break
            assert "came and went" in l.marked["error"], l.marked; spoilt += 1
        if p: l.ctl("forget", p)
        p = q; time.sleep(.3); l.die(); time.sleep(.05); s = l.recover(p); assert s["state"] == "live", (i, s); back.append(s["recovery"]["down_ms"])
    stop.set(); [t.join(60) for t in ts]; each = sum(ended) / (time.time() - began); assert spoilt < 3, spoilt; assert max(waits) < 3, max(waits)
    return f"{each:.0f} connections a second, 8 losses, {spoilt} points spoilt, the longest wait {max(waits) * 1000:.0f} ms"
def odd(l):
    "a machine that answers differently is refused, and nobody hears it"
    l.clients("--rate", "50", seconds=3); time.sleep(.3); p = l.point(); time.sleep(1); l.die(); s = l.recover(p, "--odd"); assert s["state"] == "refused", s; why = s["why"]
    l.die(); s = l.recover(p); assert s["state"] == "live", s; good(l.verdict(), l); return why
def chance(l):
    "answers made of fresh randomness are refused"
    s = talk("INCR", "a"); hear(s); p = l.point(); talk("RANDOM", s=s); hear(s); l.die(); r = l.recover(p); assert r["state"] == "refused", r; return r["why"]
def dated(l):
    "the time of day may differ where the gate was told so, and nothing else may"
    s = talk("INCR", "a"); hear(s); p = l.point(); was = hear(talk("DATE", s=s), b"Length: 0\r\n"); time.sleep(1.1); l.die(); r = l.recover(p)
    assert r["state"] == "live" and r["recovery"]["excused"] > 0, r; assert hear(talk("INCR", "a", s=s)) == b":2\r\n" and hear(talk("DATE", s=s), b"Length: 0\r\n") != was
    p = l.point(); talk("RANDOM", s=s); hear(s); l.die(); r = l.recover(p); assert r["state"] == "refused", r; return r["why"]
def big(l):
    "a large answer to a slow client, cut in the middle"
    s = talk("INCR", "a"); hear(s); p = l.point(); talk("BIG", 30_000_000, s=s); time.sleep(.3); l.die(); got = len(s.recv(1 << 20)); r = l.recover(p); 
    while got < 30_000_000 + 13: got += len(s.recv(1 << 20))
    talk("INCR", "a", s=s); assert hear(s) == b":2\r\n"; return f"{got} bytes"
def leaves(l):
    "clients come and go while the machine is away"
    a, b = talk("INCR", "a"), talk("INCR", "a"); hear(a); hear(b); p = l.point(); talk("INCR", "a", s=b); hear(b); l.die(); l.ctl("lost"); a.close(); c = talk("INCR", "a"); time.sleep(.2); s = l.recover(p); assert s["state"] == "live", s
    assert hear(c) == b":4\r\n"; talk("INCR", "a", s=b); assert hear(b) == b":5\r\n"; return "4, 5"
def short(l):
    "hundreds of connections of one request each, across a point and a death"
    seen, stop = [], time.time() + 4
    def one():
        while time.time() < stop:
            s = talk("INCR", "t"); seen.append(int(hear(s)[1:])); time.sleep(.03)
            if len(seen) % 2: talk("QUIT", s=s); hear(s)
            s.close()
    ts = [threading.Thread(target=one) for _ in range(6)]; [t.start() for t in ts]; time.sleep(.8); p = l.point(.1); time.sleep(.7); l.die(); s = l.recover(p); assert s["state"] == "live", s
    time.sleep(.3); p = l.point(.05); l.die(); s = l.recover(p); assert s["state"] == "live", s; [t.join() for t in ts]
    assert sorted(seen) == list(range(1, len(seen) + 1)), "a number is missing or doubled"; return f"{len(seen)} connections"
def deadly(l):
    "a request that kills the machine kills its copy too, and is then taken out: only its own connection breaks"
    w = talk("NEVER"); time.sleep(4.5); l.clients(seconds=5); time.sleep(.6); p = l.point(); time.sleep(.5); s = talk("INCR", "own"); hear(s); talk("BOOM", s=s); cuts = []
    for _ in range(2):
        end = time.time() + 10
        while l.ctl("status")["state"] != "suspect": assert time.time() < end, l.ctl("status"); time.sleep(.02)
        l.die(); cuts.append(l.ctl("lost")["cut"]); l.back(p, tell=False); l.ctl("restored", p)
    assert cuts[0] is None and "BOOM" in cuts[1], cuts; r = l.settle(); assert r["state"] == "live", r
    try: assert False, s.recv(10)
    except ConnectionResetError: pass
    # The one that has waited since before all this still does.
    w.settimeout(.2)
    try: assert False, w.recv(10)
    except TimeoutError: pass
    v = good(l.verdict(), l); assert hear(talk("INCR", "own")) == b":2\r\n"; return f"{v['acknowledged_writes']} writes; {cuts[1]}"
def doomed(l):
    "the same, but the machine takes a while to die of it, answers others meanwhile, and points are taken of it"
    a, s = talk("INCR", "a"), talk("INCR", "own"); hear(a); hear(s); p, told, cuts = l.point(), 1, []; talk("DOOM", 400, s=s)
    while not any(cuts):
        assert len(cuts) < 4, cuts; time.sleep(.15); talk("INCR", "a", s=a); told += 1; assert hear(a) == b":%d\r\n" % told
        if cuts: l.point()
        end = time.time() + 10
        while l.ctl("status")["state"] != "suspect": assert time.time() < end, l.ctl("status"); time.sleep(.02)
        l.die(); r = l.ctl("lost"); cuts.append(r["cut"]); l.back(p, tell=False); l.ctl("restored", p); r = l.settle(); assert r["state"] == "live", r
    assert "DOOM" in cuts[-1], cuts
    try: assert False, s.recv(10)
    except ConnectionResetError: pass
    time.sleep(.6); talk("INCR", "a", s=a); assert hear(a) == b":%d\r\n" % (told + 1); return f"found at death {len(cuts)}: {cuts[-1]}"
def rewound(l):
    "back to right before a request, between two points; and the log on disk says so too"
    s = talk("SET", "early", "1"); hear(s); [hear(talk("INCR", "a", s=s)) for _ in range(5)]; p = l.point(); [hear(talk("INCR", "a", s=s)) for _ in range(3)]
    t = talk("SET", "k", "mistake"); hear(t); [hear(talk("INCR", "a", s=s)) for _ in range(2)]; l.point(); hear(talk("INCR", "a", s=s))
    assert "no request" in l.ctl("rewind", b"early".hex())["error"] and "no request" in l.ctl("rewind", b"never".hex())["error"] and l.ctl("status")["state"] == "live"
    r = l.ctl("rewind", b"mistake".hex()); assert r["state"] == "lost" and "mistake" in r["why"] and [q["name"] for q in r["points"]] == [p], r
    try: assert False, s.recv(10)
    except ConnectionResetError: pass
    l.die(); l.back(p, tell=False); l.ctl("restored", p); r = l.settle(); assert r["state"] == "live", r
    s = talk("GET", "a"); a = hear(s, b"8\r\n"); assert hear(talk("GET", "k", s=s)) == b"$-1\r\n" and hear(talk("INCR", "a", s=s)) == b":9\r\n"
    l.die(); l.kill_gate(); l.gate = l.start_gate("--resume"); l.back(p); l.ctl("restored", p); r = l.settle(); assert r["state"] == "live", r
    assert hear(talk("INCR", "a")) == b":10\r\n"; return "a counter is 8 again, a key is gone"
def gate_dies(l):
    "gate and machine die together; the log on disk rebuilds every answer"
    l.clients(seconds=3); time.sleep(.6); p = l.point(); time.sleep(1); l.die(); l.kill_gate(); l.load.wait()
    told = max(json.loads(x)["answer"] for x in open(l.history) if '"total"' in x and '"answer"' in x); l.gate = l.start_gate("--resume"); l.back(p); l.ctl("restored", p); s = l.settle(); assert s["state"] == "live", s
    n = talk("GET", "total"); hear(n); n = int(hear(talk("INCR", "total"))[1:]); assert told < n <= told + 9, (told, n); return f"told {told}, next {n}"
def packed(l):
    "what clients wrote down while they were cut off and came back is packed with nothing left out, and judged the same"
    l.clients("--again", "--rate", "100", seconds=4); time.sleep(1); p = l.point(); time.sleep(.5); l.die(); l.kill_gate(); l.gate = l.start_gate("--resume"); l.back(p); l.ctl("restored", p); s = l.settle(); assert s["state"] == "live", s
    v = good(l.verdict(), l); assert v["unanswered"] > 0 and v["breaks"] == 8, v; small = l.dir + "/history.json.gz"
    run = lambda *a: subprocess.run([sys.executable, ROOT + "/proof/" + a[0], *a[1:]], capture_output=True, text=True); r = run("history.py", "pack", l.history, small); assert r.returncode == 0, r.stderr
    assert json.loads(run("check.py", small).stdout) == v; return f"{v['answers']} answers in {os.path.getsize(small) >> 10} KiB instead of {os.path.getsize(l.history) >> 10}"
def tampered(l):
    "a log that was changed on disk is refused, with its checksum wrong or made right"
    s = talk("INCR", "a"); hear(s); p = l.point(); talk("SET", "k", "abc", s=s); hear(s); talk("GET", "k", s=s); hear(s); l.die(); l.kill_gate()
    f = l.dir + "/log"; b = open(f, "rb").read(); i = b.rindex(b"$3\r\nabc") + 4; bad = b[:i] + b"X" + b[i + 1:]; open(f, "wb").write(bad)
    r = subprocess.run(["ip", "netns", "exec", "gate", GATE, "run", "--machine", "10.77.1.2", "--listen", "10.77.0.2:6379", "--log", f, "--resume", "--control", l.dir + "/ctl"], capture_output=True, text=True, timeout=5)
    assert "damaged" in r.stderr, r; at, out = 0, b""
    while at < len(bad):
        n = struct.unpack("<I", bad[at:at + 4])[0]; body = bad[at + 12:at + 12 + n]; out += struct.pack("<III", n, n ^ 0xffffffff, zlib.crc32(body)) + body; at += 12 + n
    open(f, "wb").write(out); l.kill_gate_net(); l.gate = l.start_gate("--resume"); l.back(p); l.ctl("restored", p); r = l.settle(); assert r["state"] == "refused", r; return r["why"]

def ask(*q):
    s = talk(*q); a = hear(s); s.close(); return a
def restarted(l):
    # All stand-ins share this computer's kernel. With cookies its numbers are others, as after a real restart.
    l.wire(); sh("ip netns exec box sh -c 'echo 2 >/proc/sys/net/ipv4/tcp_syncookies'"); l.machine = l.start()
def ordered(l):
    "bytes leave in order while the disk is behind"
    want, bad = b"".join(b"%015d\n" % i for i in range(60000)), []
    def one():
        for _ in range(12):
            s, b = talk("LINES", 60000), b""
            while len(b) < len(want): b += s.recv(1 << 20)
            s.close(); bad.extend([i for i in range(len(want)) if b[i] != want[i]][:1] if b != want else [])
    ts = [threading.Thread(target=one) for _ in range(6)]; [t.start() for t in ts]; [t.join() for t in ts]; assert not bad, bad; return "72 answers of 1 MB"
def empty_point(l):
    "a point that was taken after the machine had started again, empty, does not count"
    for _ in range(5): ask("INCR", "a")
    p = l.point(); assert ask("INCR", "a") == b":6\r\n"; time.sleep(.3); l.die(); assert "error" not in l.ctl("mark-begin", "bad"); restarted(l)
    open(l.dir + "/save-as", "w").write("bad"); os.kill(l.machine.pid, signal.SIGUSR1)
    while not os.path.exists(l.dir + "/bad"): time.sleep(.002)
    r = l.ctl("mark-end", "bad"); assert "error" in r, r; l.die(); s = l.recover(p); assert s["state"] == "live", s; assert ask("INCR", "a") == b":7\r\n"; return r["error"]
def lives_on(l):
    "a machine that started again by itself was asked who it is right before it was given up, and answers after that: this is not held against the copy"
    s = talk("INCR", "a"); hear(s); p = l.point(); talk("INCR", "a", s=s); hear(s); l.die(); restarted(l); sh("tc -n gate qdisc add dev g1 root netem delay 40ms"); end = time.time() + 5
    while "started again" not in (l.ctl("status")["why"] or ""): assert time.time() < end, l.ctl("status"); time.sleep(.02)
    time.sleep(.13); l.ctl("lost"); time.sleep(.3); l.die(); began = time.time(); l.back(p, tell=False); l.ctl("restored", p); r = l.settle(); assert r["state"] == "live", r
    assert (a := hear(talk("INCR", "a", s=s))) == b":3\r\n", a; return f"back in {(time.time() - began) * 1000:.0f} ms"
def empty_copy(l):
    "a copy that came up empty is refused, also when no connection is open that could tell"
    for _ in range(5): ask("INCR", "a")
    time.sleep(.2); p = l.point(); time.sleep(.2); l.die(); l.kill_gate(); l.gate = l.start_gate("--resume"); l.ctl("lost"); restarted(l); l.ctl("restored", p)
    late = talk("INCR", "a"); s = l.settle(); assert s["state"] == "refused", s; l.die(); r = l.recover(p); assert r["state"] == "live", r; assert hear(late) == b":6\r\n"; return s["why"]
def no_room(l):
    "more clients than the gate has descriptors for: some wait, and nothing ends"
    sh(f"prlimit --pid {worker(l)} --nofile=100:100"); first = talk("INCR", "a"); hear(first)
    # They are all at its door when it looks.
    os.kill(worker(l), signal.SIGSTOP); cs = [talk("INCR", "a") for _ in range(150)]; os.kill(worker(l), signal.SIGCONT); time.sleep(.5); assert l.gate.poll() is None
    talk("INCR", "b", s=first); assert hear(first) == b":1\r\n"; got = []
    for c in cs: c.settimeout(10); got.append(int(hear(c)[1:])); c.close()
    assert sorted(got) == list(range(2, 152)), got; return "150 waited their turn"
def hangups(l):
    "the machine calls a service and hangs up at once, before and after a loss"
    s = talk("INCR", "a"); hear(s); p = l.point(); talk("HANGUPS", 20, s=s); assert hear(s) == b"+OK\r\n"; time.sleep(.3); assert l.gate.poll() is None
    l.die(); r = l.recover(p); assert r["state"] == "live", r; talk("INCR", "a", s=s); assert hear(s) == b":2\r\n"; return "20 calls"
def slow_leaves(l):
    "a client asks for much, reads nothing and leaves: the machine is rid of it"
    s = talk("CONNS"); assert hear(s) == b":1\r\n"; b = talk("BIG", 60_000_000); time.sleep(.7); b.close(); end = time.time() + 8
    while hear(talk("CONNS", s=s)) != b":1\r\n": assert time.time() < end, l.ctl("status"); time.sleep(.05)
    return f"{8 - end + time.time():.1f} s after it left"
def upload(l):
    "one large request takes one turn, not a hundred"
    t = time.time(); assert ask("SET", "k", "x" * 5_000_000) == b"+OK\r\n"; t = time.time() - t; assert t < 3, t; return f"5 MB in {t:.1f} s"
def busy(l):
    "a machine that lets nobody in for a while is not lost"
    s = talk("INCR", "a"); hear(s); time.sleep(.3); talk("SLEEP", 1500, s=s); time.sleep(.05); cs = [talk("INCR", "b") for _ in range(110)]; end = time.time() + 1.5; seen = set()
    while time.time() < end: seen.add(l.ctl("status")["state"]); time.sleep(.01)
    assert seen == {"live"}, seen; assert sorted(int(hear(c)[1:]) for c in cs) == list(range(1, 111)); return "110 waited at the door"
def lost_knock(l):
    "an attempt to connect is lost on the way: the gate makes another one as soon as the machine answers again, and its kernel only after a second"
    hear(talk("INCR", "a")); time.sleep(.2); sh("ip -n box route add blackhole 10.77.1.1"); t = time.time(); s = talk("INCR", "a"); time.sleep(.25); sh("ip -n box route del blackhole 10.77.1.1"); assert hear(s) == b":2\r\n"; t = time.time() - t; assert t < .8, t; return f"after {t * 1000:.0f} ms"
def held_still(l):
    "the gate stands still while the machine starts again, and hears of no silence: it knows the new kernel for another one, and no client hears that one"
    l.clients(); time.sleep(1); p = l.point(); time.sleep(1)
    # It has just asked something, and has no answer yet.
    sh("ip -n gate link del g1"); time.sleep(.15); l.gate.send_signal(signal.SIGSTOP); l.machine.kill(); l.machine.wait(); sh("ip netns del box"); time.sleep(.5); restarted(l); sh("ip -n gate neigh flush dev g1"); l.gate.send_signal(signal.SIGCONT); t = time.time()
    while (s := l.ctl("status"))["state"] == "live": assert time.time() < t + 2, s; time.sleep(.01)
    t = time.time() - t; assert s["state"] == "suspect" and "started again" in s["why"], s
    l.die(); r = l.recover(p); assert r["state"] == "live", r; v = good(l.verdict(), l); return f"{s['why']}, after {t * 1000:.0f} ms, {v['acknowledged_writes']} writes"
def shuffled(l):
    "a server in which chance says who is served first, lost three times: the clients hold the tickets that they drew"
    l.machine.kill(); l.machine.wait(); l.machine = l.start("--shuffle"); l.new_gate(); l.clients("--tickets", seconds=5)
    for _ in range(3): time.sleep(.7); p = l.point(); time.sleep(.5); l.die(); r = l.recover(p, "--shuffle"); assert r["state"] == "live", r
    v = good(l.verdict(), l); return f"{v['acknowledged_writes']} writes"
def shuffled_free(l):
    "the same with several requests in the machine at a time: a copy that goes another way is refused, and nobody hears it"
    l.machine.kill(); l.machine.wait(); l.machine = l.start("--shuffle"); l.new_gate(); l.clients("--tickets", "--grace", "4", seconds=4)
    # From here on all numbers have as many digits. Otherwise a copy that goes another way could be told by its lengths.
    while int(ask("GET", "total").split(b"\r\n")[1] or 0) < 100: time.sleep(.05)
    p = l.point(); time.sleep(.5); l.die(); r = l.recover(p, "--shuffle")
    v = l.verdict(); assert not (v["lost"] or v["doubled"] or v["breaks"] or v["wrong"]), (v, l.why, r); assert r["state"] == "refused" and v["unanswered"] == 8, (r, v); return r["why"]
def queued(l):
    "an epoll server with many requests in it at a time, lost six times: each copy takes them in the same order"
    l.clients("--rate", "0", n=16, seconds=10); r, ps = random.Random(), [l.point()]
    for i in range(6):
        time.sleep(r.random() * .6); ps = (ps + [l.point(r.random() * .02)])[-2:]; time.sleep(r.random() * .6); l.die(); p = r.choice(ps); s = l.recover(p); assert s["state"] == "live", (i, p, s); ps = [p]
    v = good(l.verdict(), l); most = l.ctl("status")["most_at_once"]; assert most > 3, most; return f"{v['acknowledged_writes']} writes, up to {most} requests at once"
def queued_beside(l):
    "a second machine takes them in the same order as well, all the time, and then takes over"
    l.clients("--rate", "0", n=16, seconds=8); time.sleep(.5); l.beside(l.point()); l.in_step(); time.sleep(3); s = l.ctl("status"); assert s["second"], s; s = l.change(); assert s["state"] == "live", s; v = good(l.verdict(), l); return f"{v['acknowledged_writes']} writes, {s['recovery']}"
def unqueued(l):
    "the same server and clients without a queue: a copy goes another way and is refused, and nobody hears it"
    l.clients("--rate", "0", "--grace", "4", n=16, seconds=14)
    while int(ask("GET", "total").split(b"\r\n")[1] or 0) < 1000: time.sleep(.05)
    for _ in range(4):
        # By chance a copy goes the same way, and then there is nothing to refuse.
        p = l.point(); time.sleep(2); l.die(); r = l.recover(p)
        if r["state"] == "refused": break
    v = l.verdict(); assert not (v["lost"] or v["doubled"] or v["breaks"] or v["wrong"]), (v, l.why, r); assert r["state"] == "refused", r; return r["why"]
def older_first(l):
    "back from an older point, then a new point, and then the gate is lost as well"
    hear(talk("INCR", "z")); p0 = l.point(); s = talk("INCR", "a"); hear(s); p1 = l.point(); l.die(); assert (r := l.recover(p0))["state"] == "live", r
    talk("INCR", "a", s=s); assert hear(s) == b":2\r\n"; p2 = l.point(); l.die(); l.kill_gate(); l.gate = l.start_gate("--resume"); l.back(p2); l.ctl("restored", p2); r = l.settle(); assert r["state"] == "live", r
    assert ask("INCR", "a") == b":3\r\n"; return "3"
def younger_again(l):
    "back from an older point and then from a younger one, in which a client has the connection that it had at first"
    hear(talk("INCR", "z")); p0 = l.point(); s = talk("INCR", "a"); hear(s); p1 = l.point(); l.die(); r = l.recover(p0); assert r["state"] == "live", r; l.die(); r = l.recover(p1); assert r["state"] == "live", r; talk("INCR", "a", s=s); return hear(s).decode().strip()
def long_log(l):
    "the log stays within its limit, in memory and on disk, and the machine comes back from a point after that"
    s = talk("INCR", "a"); hear(s); p = l.point()
    def much():
        talk("BIG", 10_000_000, s=s); g = 0
        while g < 10_000_013: g += len(s.recv(1 << 20))
    peak = lambda: int(next(x for x in open(f"/proc/{worker(l)}/status") if x.startswith("VmHWM")).split()[1]) >> 10
    for _ in range(30): much()
    r = l.ctl("status"); assert r["log"]["bytes"] < 40 << 20 and r["points"] == [], r; size = os.path.getsize(l.dir + "/log") >> 20; assert size < 160, size; p = l.point(); much(); live = peak()
    l.die(); l.kill_gate(); l.gate = l.start_gate("--resume"); again = peak(); l.back(p); l.ctl("restored", p); r = l.settle(); assert r["state"] == "live", r; assert live < 150 and again < 100, (live, again)
    assert ask("INCR", "a") == b":2\r\n"; return f"300 MB went by, {size} MB on disk, {live} MB in memory, {again} MB when it started again"
def shorter_log(l):
    "a log of 220 MB is written anew with the 100 MB that are still needed, and nobody waits for that; then gate and machine are lost"
    s = talk("INCR", "a"); hear(s); p1 = l.point()
    def much(times):
        for _ in range(times):
            talk("BIG", 10_000_000, s=s); g = 0
            while g < 10_000_013: g += len(s.recv(1 << 20))
    much(12); p2 = l.point(); much(10); before = os.path.getsize(l.dir + "/log"); waits = []; n = 1; end = time.time() + 4; told = threading.Thread(target=lambda: (time.sleep(.5), l.ctl("forget", p1))); told.start()
    while time.time() < end: t = time.time(); talk("INCR", "a", s=s); n += 1; assert hear(s) == b":%d\r\n" % n; waits.append(time.time() - t)
    told.join(); after = os.path.getsize(l.dir + "/log"); assert before > 219e6 and after < 110e6, (before, after)
    l.die(); l.kill_gate(); l.gate = l.start_gate("--resume"); l.back(p2); l.ctl("restored", p2); r = l.settle(); assert r["state"] == "live", r; assert ask("INCR", "a") == b":%d\r\n" % (n + 1)
    waits.sort(); assert waits[-1] < .1, waits[-3:]; return f"{n} requests meanwhile, the longest took {waits[-1] * 1000:.0f} ms, half of them less than {waits[len(waits) // 2] * 1000:.2f}"
def keepers(l):
    "only one keeper at a time brings the machine back"
    assert l.ctl("hold", "a")["keeper"] == "a" and l.ctl("hold", "b")["keeper"] == "a"; r = l.ctl("lost", "b"); assert "keeper a is at work" in r["error"] and l.ctl("status")["state"] == "live", r
    l.ctl("release", "b"); assert l.ctl("status")["keeper"] == "a"; time.sleep(3.1); assert l.ctl("status")["keeper"] is None and l.ctl("hold", "b")["keeper"] == "b"
    assert "keeper b is at work" in l.ctl("restored", "p", "by", "a")["error"]; l.ctl("release", "b"); assert l.ctl("lost", "a")["state"] == "lost"; return "a, then b"

def rss(l): return int(next(x for x in open(f"/proc/{worker(l)}/status") if x.startswith("VmRSS")).split()[1]) >> 10
def cpu(l): f = open(f"/proc/{worker(l)}/stat").read().split(); return (int(f[13]) + int(f[14])) / 100
def one_by_one(l):
    "a server that takes one connection at a time, with more clients than it lets wait at its door, twice"
    l.machine.kill(); l.machine.wait(); l.machine = l.start("--one-by-one"); l.new_gate(); seen = []
    def one(i): time.sleep(i * .001); seen.append(int(ask("INCR", "a")[1:]))
    for n in (40, 150):
        seen.clear(); t = time.time(); ts = [threading.Thread(target=one, args=(i,)) for i in range(n)]; [x.start() for x in ts]; [x.join() for x in ts]; t = time.time() - t
        assert len(seen) == n and len(set(seen)) == n, (n, sorted(seen)); assert t < 6, (n, t)
    return f"150 clients in {t:.1f} s"
def goodbyes(l):
    "the process dies, its kernel says goodbye and the clients leave: the gate waits without a sweat"
    cs = [talk("INCR", "a") for _ in range(20)]; [hear(c) for c in cs]; p = l.point(); l.machine.kill(); l.machine.wait(); time.sleep(.7); assert l.ctl("status")["state"] == "suspect"
    [c.close() for c in cs]; time.sleep(.2); a = rss(l), cpu(l); time.sleep(3); b = rss(l), cpu(l); assert b[0] - a[0] < 5 and b[1] - a[1] < .5, (a, b); l.die(); r = l.recover(p); assert r["state"] == "live", r; assert ask("INCR", "a") == b":21\r\n"; return f"{b[1] - a[1]:.2f} s of work in 3 s"
def set_big(n, s=None, pause=0):
    got = []
    def send():
        u = s or socket.create_connection(("10.77.0.2", 6379)); u.settimeout(60); b = b"*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$%d\r\n" % n + b"x" * n + b"\r\n"
        for at in range(0, len(b), 50_000): u.sendall(b[at:at + 50_000]); pause and time.sleep(pause)
        got.append(hear(u))
    t = threading.Thread(target=send, daemon=True); t.start(); return lambda: (t.join(30), got)[1]
def dead_upload(l):
    "clients send more than the log holds to a machine that is dead, before anyone has said so: its point stays"
    # With the buffers of a small machine, the gate has more to send than its kernel takes at once.
    small = "sysctl -qw net.ipv4.tcp_rmem='4096 131072 6291456'"; sh(f"ip netns exec gate {small}; ip netns exec box {small}")
    s = talk("INCR", "a"); hear(s); p = l.point(); l.die(); a, b = set_big(20_000_000, s), set_big(20_000_000); time.sleep(1.5); r = l.ctl("status"); assert [q["name"] for q in r["points"]] == [p], r; m = rss(l)
    r = l.recover(p); assert r["state"] == "live", r; got = a() + b(); assert got == [b"+OK\r\n"] * 2, (got, l.ctl("status")); assert m < 30, m; return f"{m} MB in memory"
def dead_uploads(l):
    "thirty clients do that at once, a second long, and each with less than the gate takes from one"
    cs = [talk("INCR", "a") for _ in range(30)]; [hear(c) for c in cs]; p = l.point(); l.die(); all_of = [set_big(1_000_000, c, pause=.08) for c in cs]; time.sleep(1.5); r = l.ctl("status"); assert [q["name"] for q in r["points"]] == [p], r
    r = l.recover(p); assert r["state"] == "live", r; got = sum((one() for one in all_of), []); assert got == [b"+OK\r\n"] * 30, got; return f"{r['log']['bytes'] >> 20} MB in the log"
def noted(l):
    "a request whose only answer was the end of its connection stays, whatever happens after it"
    p = l.point(); s = talk("NOTE", "n"); s.shutdown(1); assert s.recv(10) == b""; s.close(); time.sleep(.3); assert l.ctl("status")["state"] == "live"; cuts = []
    for _ in range(3): l.die(); cuts.append(l.ctl("lost")["cut"]); l.back(p, tell=False); l.ctl("restored", p); r = l.settle(); assert r["state"] == "live", r; time.sleep(.3)
    a = hear(talk("GET", "n"), b"\r\n1\r\n"); assert a == b"$1\r\n1\r\n" and not any(cuts), (a, cuts); return "3 losses"
def longer(l):
    "a copy that says more than the machine did before it ended the connection is refused"
    p = l.point(); t = talk("LAST", "k"); assert t.recv(10) == b"1" and t.recv(10) == b""; time.sleep(.3); l.die(); r = l.recover(p, "--odd"); assert r["state"] == "refused" and "goes on with" in r["why"], r; return r["why"]
def flood(l):
    "a service sends much to a machine that is gone: that stays with the service"
    s = talk("INCR", "k"); hear(s); p = l.point(); talk("FLOOD", "1", s=s); hear(s); time.sleep(.05); l.die(); l.ctl("lost"); peak = 0
    for _ in range(100): time.sleep(.02); peak = max(peak, rss(l))
    assert peak < 60, peak; return f"{peak} MB in memory"
def slow_reader(l):
    "a client sends faster than the machine reads: the rest stays with the client"
    s = talk("INCR", "a"); hear(s); talk("SLEEP", 2000, s=s); time.sleep(.1); a = set_big(40_000_000); time.sleep(1.5); m = rss(l); got = a(); assert got == [b"+OK\r\n"] and m < 30, (got, m, l.ctl("status")); return f"{m} MB in memory"
def shortest_door(l):
    "a healthy server that lets only one wait is not taken for another one"
    l.machine.kill(); l.machine.wait(); l.machine = l.start("--backlog", "1"); l.new_gate(); seen = set(); end = time.time() + 3
    while time.time() < end: seen.add(l.ctl("status")["state"]); time.sleep(.01)
    assert seen == {"live"}, seen; assert ask("INCR", "a") == b":1\r\n"; return "live for 3 s"
def at_the_door(l):
    "a point of a machine that keeps clients waiting at its door brings it back"
    s = talk("INCR", "a"); hear(s); time.sleep(.2); talk("SLEEP", 1500, s=s); time.sleep(.05); cs = [talk("INCR", "b") for _ in range(130)]; time.sleep(.3)
    p = l.point(); [hear(c) for c in (s, *cs)]; l.die(); r = l.recover(p); assert r["state"] == "live", r; assert hear(talk("INCR", "b", s=cs[-1])) == b":131\r\n"; return "130 clients"
def asked_and_forgotten(l):
    "the point of a copy that is being asked cannot be forgotten"
    s = talk("INCR", "a"); hear(s); p = l.point(); l.die(); l.ctl("lost"); l.ctl("restored", p); assert "being asked" in l.ctl("forget", p)["error"]; assert "error" not in l.ctl("lost"); l.wire(); l.machine = l.start("--from", p); l.ctl("restored", p); r = l.settle(); assert r["state"] == "live", r
    talk("INCR", "a", s=s); assert hear(s) == b":2\r\n"; return "2"
def late_network(l):
    "a copy whose network takes a second longer is waited for, also when no connection is open"
    p = l.point(); assert ask("INCR", "a") == b":1\r\n"; l.die(); l.back(p); sh("ip -n box link set m0 down"); l.ctl("restored", p); time.sleep(1.2); assert (r := l.ctl("status"))["state"] == "replaying", r; sh("ip -n box link set m0 up"); r = l.settle(); assert r["state"] == "live", r; assert ask("INCR", "a") == b":2\r\n"; return "after 1.2 s"

def slow(l):
    "requests that take 50 to 300 ms and run side by side in the machine, six clients, some of which end right after they ask"
    p = l.point(); stop = time.time() + 4; told = []
    def one(ends):
        s = None
        while time.time() < stop:
            s = talk("LATER", "a", random.randrange(50, 300), s=None if ends else s); ends and s.shutdown(1); told.append(int(hear(s)[1:]))
    ts = [threading.Thread(target=one, args=(i < 2,)) for i in range(6)]; [t.start() for t in ts]; time.sleep(1); assert "error" not in l.ctl("mark-begin", "w"); [t.join() for t in ts]
    l.die(); r = l.recover(p); assert r["state"] == "live", r; assert sorted(told) == list(range(1, len(told) + 1)); assert hear(talk("INCR", "a")) == b":%d\r\n" % (len(told) + 1); return f"{len(told)} answers"
def raced(l):
    "the same when a turn is over before they are done: a copy is right or refused, and then the refusal says why it may be"
    p = l.point(); cs = [talk("LATER", "a", 300 - 40 * i) for i in range(6)]; told = [hear(c) for c in cs]; assert l.ctl("status")["overtaken"] > 0; l.die(); r = l.recover(p); assert r["state"] == "live" or "raced" in r["why"], r; return r["state"]
def mute(l):
    "a service that never answers, and a request that is never answered: the others wait for one turn and no longer"
    s = talk("MUTE"); hear(s); time.sleep(1.2); t = time.time(); w = talk("NEVER"); time.sleep(.05); hear(talk("INCR", "a", s=s)); t = time.time() - t; assert .5 < t < 2, t; return f"{t:.2f} s"
def orphan(l):
    "a keeper dies while it takes a point: clients that end wait for a while and not for ever"
    assert "error" not in l.ctl("mark-begin", "p"); s = talk("NOTE", "n"); s.shutdown(1); s.settimeout(20); t = time.time(); assert s.recv(9) == b""; t = time.time() - t; assert 5 < t < 12, t; assert "not marked" in l.ctl("mark-end", "p")["error"]; return f"{t:.1f} s"
def vanished(l):
    "the hosts of 20 clients are gone without a word: the machine is told, also of those that wait for an answer"
    sh("ip addr add 10.77.0.9/24 dev c0"); cs = [socket.create_connection(("10.77.0.2", 6379), timeout=15, source_address=("10.77.0.9", 0)) for _ in range(20)]
    for c in cs: talk("INCR", "a", s=c); hear(c)
    talk("NEVER", s=cs[0]); w = talk("CONNS"); assert hear(w) == b":21\r\n"; sh("ip addr del 10.77.0.9/24 dev c0"); t = time.time()
    while (n := hear(talk("CONNS", s=w))) != b":1\r\n": assert time.time() < t + 15, n; time.sleep(.2)
    t = time.time() - t; assert t > 4, t; p = l.point(); l.die(); s = l.recover(p); assert s["state"] == "live", s; assert hear(talk("CONNS", s=w)) == b":1\r\n"; return f"{t:.1f} s"
def streams(l):
    "clients leave while the machine goes on talking to them: it is told, and a copy hears of it at the same place"
    p = l.point(); cs = [talk("STREAM") for _ in range(5)]; [hear(c) for c in cs]; w = talk("CONNS"); assert hear(w) == b":6\r\n"; [c.close() for c in cs]; t = time.time()
    while (n := hear(talk("CONNS", s=w))) != b":1\r\n": assert time.time() < t + 5, n; time.sleep(.05)
    t = time.time() - t; l.die(); s = l.recover(p); assert s["state"] in ("live", "refused"), s; return f"{t:.2f} s, then {s['state']}"
def half(l):
    "a service breaks off in the middle of an answer, or is not there: neither passes for an end, also in a replay"
    p = l.point(); s = talk("PART"); assert (a := hear(s)) == b"+ConnectionResetError after 14\r\n", a; l.server.shutdown(2); l.server.close(); assert (a := hear(talk("PART", s=s))) in (b"+ConnectionResetError after 0\r\n", b"+BrokenPipeError after 0\r\n"), a
    l.die(); r = l.recover(p); assert r["state"] == "live", r; l.server = socket.create_server(("10.77.0.1", 9001)); return hear(talk("INCR", "a", s=s)).decode().strip()
def cut_short(l):
    "a client breaks off right behind a large request that the machine has no time for yet: the machine gets all of it first"
    a, b = talk("INCR", "a"), talk("INCR", "a"); hear(a); hear(b); talk("SLEEP", 1500, s=a); time.sleep(.3); b.sendall(b"*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$900000\r\n" + b"x" * 900_000 + b"\r\n"); time.sleep(.3); broken(b)
    hear(a); time.sleep(.3); talk("GET", "k", s=a); n = len(hear(a, b"x\r\n")); assert n == 900_011, n; assert hear(talk("CONNS", s=a)) == b":1\r\n"; return "900 kB"
def last_words(l):
    "the server has ended a connection, and its client says something more and ends too while it is not its turn, or while the machine is being brought back: the machine gets that"
    a = talk("INCR", "a"); hear(a)
    def ended(): s = talk("QUIT"); assert hear(s) == b"+OK\r\n" and s.recv(9) == b""; time.sleep(.2); return s
    def last(s): s.sendall(talk_bytes("NOTE", "k")); s.shutdown(1); time.sleep(.2)
    def noted(n): talk("GET", "k", s=a); got = hear(a, b"\n%d\r\n" % n); assert got == b"$1\r\n%d\r\n" % n, got
    s = ended(); talk("SLEEP", 1000, s=a); time.sleep(.3); last(s); hear(a); time.sleep(.3); noted(1)
    s = ended(); p = l.point(); l.die(); last(s); r = l.recover(p); assert r["state"] == "live", r; time.sleep(.3); noted(2); return "both"
def urgent(l):
    "a client marks a byte of its request as urgent: the machine gets it in its place, and it counts after a loss too"
    s, ask, oob = talk("INCR", "a"), talk_bytes("INCR", "a"), 0; hear(s)
    def marked(): nonlocal oob; oob = oob % (len(ask) - 1) + 1; s.sendall(ask[:oob]); s.send(ask[oob:oob + 1], socket.MSG_OOB); s.sendall(ask[oob + 1:]); return hear(s)
    for n in range(2, 12, 2):
        assert (a := marked()) == b":%d\r\n" % n, a; p = l.point(); assert (a := marked()) == b":%d\r\n" % (n + 1), a; l.die(); r = l.recover(p); assert r["state"] == "live", r
    assert (a := hear(talk("INCR", "a", s=s))) == b":12\r\n", a; return "10 of them and 5 losses"
def breakers(l):
    "clients break off all the time, most of them before they have their answer, and the machine dies"
    l.clients(); stop = time.time() + 5; n = [0]
    def one(r):
        while time.time() < stop:
            try: s = talk("INCR", "z"); r.random() < .3 and hear(s); time.sleep(r.random() * .02); broken(s); n[0] += 1
            except OSError: pass
    ts = [threading.Thread(target=one, args=(random.Random(i),)) for i in range(4)]; [t.start() for t in ts]; time.sleep(1); p = l.point(); time.sleep(1.5); l.die(); time.sleep(.2); r = l.recover(p); assert r["state"] == "live", r
    [t.join() for t in ts]; v = good(l.verdict(), l); w = talk("CONNS"); c = hear(w); assert c == b":1\r\n", c; assert 0 < int(hear(talk("INCR", "z", s=w))[1:]) <= n[0] + 1; return f"{n[0]} broke off, {v['acknowledged_writes']} writes"

def silent(s, seconds=.4):
    s.settimeout(seconds)
    try: assert False, s.recv(1000)
    except TimeoutError: s.settimeout(15)
@contextlib.contextmanager
def disk_held(l):
    # The gate waits for the disk in a thread of its own. That one is held like in a debugger, and the gate goes on.
    trace = ctypes.CDLL(None, use_errno=True).ptrace; trace.argtypes = [ctypes.c_long, ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p]; SEIZE, INTERRUPT, DETACH, ANY_THREAD = 0x4206, 0x4207, 17, 0x40000000
    FUTEX, WAIT = {"x86_64": 202, "aarch64": 98}[os.uname().machine], 9
    its = worker(l); [disk] = [int(t) for t in os.listdir(f"/proc/{its}/task") if int(t) != its]
    while True:
        assert trace(SEIZE, disk, None, None) == 0 and trace(INTERRUPT, disk, None, None) == 0, ctypes.get_errno(); os.waitpid(disk, ANY_THREAD)
        # It has to be where it waits for work. Right after its last work it still has the lock, and no disk ever stops it there.
        call = open(f"/proc/{its}/task/{disk}/syscall").read().split(); waits = call[0] == str(FUTEX) and int(call[2], 16) & 127 == WAIT
        if waits: break
        trace(DETACH, disk, None, None); time.sleep(.01)
    try: yield
    finally: trace(DETACH, disk, None, None)
def slow_disk(l):
    "the disk takes its time: nobody has an answer before the log is on it"
    s = talk("INCR", "a"); hear(s)
    with disk_held(l): talk("INCR", "a", s=s); silent(s); r = l.ctl("status"); assert r["state"] == "live", r
    assert hear(s) == b":2\r\n"; return "2"
def new_log(l):
    "a request comes in after the log was written anew and before the new one has its name: it is in that one too"
    s = talk("INCR", "a"); hear(s); p1 = l.point(); hear(talk("BIG", 30_000_000), b"x\r\n"); p2 = l.point(); new = l.dir + "/log.new"
    with disk_held(l): l.ctl("forget", p1); time.sleep(.5); assert os.path.exists(new); talk("INCR", "a", s=s); time.sleep(.2); assert os.path.exists(new)
    assert hear(s) == b":2\r\n"; end = time.time() + 5
    while os.path.exists(new): assert time.time() < end; time.sleep(.01)
    size = os.path.getsize(l.dir + "/log"); assert size < 1e6, size; l.die(); l.kill_gate(); l.gate = l.start_gate("--resume"); l.back(p2); l.ctl("restored", p2); r = l.settle(); assert r["state"] == "live", r; assert ask("INCR", "a") == b":3\r\n"; return f"{size} bytes instead of 30 MB"
def full_disk(l):
    "the disk takes no more: nobody is told what is not in the log, everybody stays connected, and the gate says why it waits. Once there is room again they all go on with the same machine, or with a copy if the gate's process was killed meanwhile"
    s = talk("INCR", "a"); hear(s); p = l.point(); waits = []
    def full(): why = l.ctl("status")["log"]["stuck"]; assert "No space left" in (why or ""), why
    def next_gate(): until(l, log_stuck=None); l.die(); r = l.recover(p); assert r["state"] == "live", r
    for killed in (False, True):
        with disk_full("/run/small"):
            # What the machine says to this does not fit, or only the first part of it does.
            talk("BIG", 20_000, s=s); new = talk("INCR", "b"); silent(s, 1); silent(new, .2); full(); e = l.ctl("forget", p)["error"]; assert "cannot be written" in e, e
            if killed: dies(l); full(); silent(s); silent(new, .2)
        if killed: next_gate()
        at = time.time(); got = hear(s, b"x\r\n"); assert len(got) > 20_000, len(got); waits.append(time.time() - at); assert hear(new) == b":%d\r\n" % (1 + killed), killed; assert l.ctl("status")["log"]["stuck"] is None
    # And what a client says does not fit.
    with disk_full("/run/small"): talk("SET", "c", "c" * 20_000, s=s); silent(s, 1); full(); dies(l); full(); silent(s)
    next_gate(); assert hear(s) == b"+OK\r\n"; talk("INCR", "a", s=s); assert hear(s) == b":2\r\n"; return f"the answer came {waits[0] * 1000:.0f} ms after there was room"
def held(l):
    "what no copy could say again waits for a point that has it, and a copy may say another as long as nobody heard the first"
    s = talk("INCR", "a"); silent(s); l.point(); hear(s); p = l.point(); talk("RANDOM", s=s); silent(s); assert l.ctl("status")["held"] > 0
    for _ in range(2): l.die(); r = l.recover(p); assert r["state"] == "live" and r["recovery"]["fed_again"] > 0, r; silent(s)
    p2 = l.point(); a = hear(s, b"\r\n"); a = a if len(a) > 10 else a + hear(s); assert l.ctl("status")["held"] == 0
    l.die(); r = l.recover(p2); assert r["state"] == "live", r; l.die(); r = l.recover(p); assert r["state"] == "refused", r; return "after a point it is refused: " + r["why"]
def opening(l):
    "only the first answer of a connection waits, as for a handshake: the rest is told at once"
    s = talk("RANDOM"); silent(s); p = l.point(); hear(s); t = time.time(); told = [hear(talk("INCR", "a", s=s)) for _ in range(200)]; t = time.time() - t; assert t < 2, t
    l.die(); u = talk("RANDOM"); r = l.recover(p); assert r["state"] == "live", r; assert hear(talk("INCR", "a", s=s)) == b":201\r\n"; silent(u); l.point(); hear(u); assert hear(talk("INCR", "a", s=u)) == b":202\r\n"
    return f"200 answers in {t * 1000:.0f} ms"
def ordered_once(l):
    "a call with a number that was made up on the spot is made once, whenever the machine is lost"
    hear(talk("INCR", "a")); p = l.point(); s = talk("ORDER", "x"); silent(s); assert not l.charges, l.charges; l.die(); r = l.recover(p); assert r["state"] == "live", r; time.sleep(.3); assert not l.charges, l.charges
    p = l.point(); a = hear(s); assert [b"+paid %s\r\n" % l.charges[0].encode()] == [a] and len(l.charges) == 1, (a, l.charges); l.die(); r = l.recover(p); assert r["state"] == "live", r
    talk("ORDER", "x", s=s); time.sleep(.2); l.point(); b = hear(s); assert len(l.charges) == 2 and b.split()[1].decode() == l.charges[1], (b, l.charges); return "2 orders, 2 calls, 3 losses"
def tokens(l):
    "six clients are given random tokens while the machine is lost ten times: it knows each one that anybody heard"
    told, stop = [], threading.Event()
    def one():
        s = None
        while not stop.is_set():
            s = talk("TOKEN", "t", s=s); b = hear(s)
            while b.count(b"\r\n") < 2: b += hear(s)
            told.append(b.split(b"\r\n")[1].decode())
    p = l.point(); r = random.Random(7); ts = [threading.Thread(target=one) for _ in range(6)]; [t.start() for t in ts]; n = lost = 0
    while lost < 10:
        time.sleep(r.random() * .05)
        if r.random() < .2: l.die(); lost += 1; s = l.recover(p); assert s["state"] == "live", (lost, s)
        else: p = l.point(); n += 1
    stop.set()
    while any(t.is_alive() for t in ts): time.sleep(.05); p = l.point(); n += 1
    s = talk("LRANGE", "t", 0); time.sleep(.2); l.point(); b = hear(s)
    while b.count(b"\r\n") < 1 + 2 * int(b[1:b.index(b"\r")]): b += hear(s)
    known = [x.decode() for x in b.split(b"\r\n")[2::2]]; assert len(told) > 50 and sorted(known) == sorted(told), (len(known), len(told), set(told) - set(known)); return f"{len(told)} tokens, {n} points"

def beside(l):
    "a second machine does everything again beside the first, and is the machine when that one dies under load"
    l.clients(); time.sleep(1); p = l.point(); time.sleep(.5); l.beside(p); at = l.in_step(); time.sleep(1.5); t = time.time(); r = l.ctl("take-over"); assert "error" not in r, r; l.die(); l.machine, l.second, l.box = l.second, None, 3
    s = l.settle(); assert s["state"] == "live" and s["machine"] == "10.77.1.3" and s["recovery"]["down_ms"] < 500, s; v = good(l.verdict(), l); return f"{v['acknowledged_writes']} writes, {s['recovery']}"
def beside_crash(l):
    "the first machine's process is killed: its kernel's goodbyes reach nobody, and the second one goes on"
    l.clients(); time.sleep(1); l.beside(l.point()); l.in_step(); time.sleep(.5); l.machine.kill(); end = time.time() + 3
    while l.ctl("status")["state"] != "suspect": assert time.time() < end; time.sleep(.005)
    s = l.change(); assert s["state"] == "live", s; v = good(l.verdict(), l); return f"{v['acknowledged_writes']} writes, {s['recovery']}"
def beside_noted(l):
    "the disk goes on saying that the first machine has everything: the second one does not take its place, and no copy does, until that is gone"
    l.clients(seconds=8); time.sleep(.8); p = l.point(); l.beside(p); l.in_step(); note = l.dir + "/log.machine"; end = time.time() + 3
    while not os.path.exists(note): assert time.time() < end; time.sleep(.01)
    os.remove(note); os.mkdir(note); l.die(); r = l.ctl("take-over"); assert "write down" in r.get("error", ""), r; r = l.ctl("restored", p); assert "write down" in r.get("error", ""), r
    os.rmdir(note); s = l.recover(p); assert s["state"] == "live", s; v = good(l.verdict(), l); return f"{v['acknowledged_writes']} writes"
def beside_quiet(l):
    "the first machine goes away without a word: with a second one in step, that is noticed much sooner"
    l.clients(); time.sleep(1); l.beside(l.point()); l.in_step(); time.sleep(.5)
    sh("ip -n gate link set g1 down"); t = time.time()
    while l.ctl("status")["state"] != "suspect": assert time.time() < t + 3; time.sleep(.002)
    seen = time.time() - t; s = l.change(); assert s["state"] == "live" and seen < .3, (seen, s); v = good(l.verdict(), l); assert v["longest_wait_s"] < .6, v; return f"noticed after {seen * 1000:.0f} ms, longest wait of a client {v['longest_wait_s'] * 1000:.0f} ms"
def beside_pays(l):
    "with a second machine calls to a service are made once too, and the one that took over gets a second one of its own"
    orders, bad, n, stop = [], [], [0], time.time() + 8
    def shop(i):
        s = None
        while time.time() < stop:
            n[0] += 1; o = f"o{i}-{n[0]}"; s = talk("PAY", o, s=s); a = hear(s); orders.append(o)
            if a != b"+paid %s\r\n" % o.encode(): bad.append((o, a))
    ts = [threading.Thread(target=shop, args=(i,)) for i in range(4)]; [t.start() for t in ts]
    for n_ in (3, 4): time.sleep(.6); l.beside(l.point(), n_); l.in_step(); time.sleep(.8); s = l.change(); assert s["state"] == "live" and s["machine"] == f"10.77.1.{n_}", s
    [t.join() for t in ts]; assert not bad, bad[:3]; assert len(l.charges) == len(set(l.charges)), "charged twice"; assert sorted(l.charges) == sorted(orders), (len(l.charges), len(orders)); return f"{len(orders)} orders, {len(l.charges)} charges, two machines lost"
def beside_deadly(l):
    "a request that kills the machine kills the second one only once that has its place, and is then known: only its own connection breaks"
    l.clients(seconds=6); time.sleep(.6); s = talk("INCR", "own"); hear(s); p = l.point(); l.beside(p); l.in_step(); talk("BOOM", s=s)
    def gone():
        end = time.time() + 5
        while l.ctl("status")["state"] != "suspect": assert time.time() < end, l.ctl("status"); time.sleep(.005)
    gone(); r = l.ctl("take-over"); assert "error" not in r and r["cut"] is None, r; l.die(); l.machine, l.second, l.box = l.second, None, 3; l.machine.wait(); l.die()
    r = l.ctl("lost"); assert "BOOM" in r["cut"], r; l.box = 2; s2 = l.recover(p, tell=False); assert s2["state"] == "live", s2
    try: assert False, s.recv(10)
    except ConnectionResetError: pass
    v = good(l.verdict(), l); assert hear(talk("INCR", "own")) == b":2\r\n"; return f"{v['acknowledged_writes']} writes; {r['cut']}"
def beside_odd(l):
    "a second machine that answers otherwise is given up while the first one lives, and nobody hears it"
    l.clients("--rate", "50", seconds=5); time.sleep(.3); p = l.point(); l.beside(p, 3, "--odd"); end = time.time() + 10
    while (s := l.ctl("status"))["second_why"] is None: assert time.time() < end, s; time.sleep(.02)
    why = s["second_why"]; assert s["state"] == "live" and s["second"] is None, s; r = l.ctl("take-over"); assert "error" in r, r; l.die(); s = l.recover(p); assert s["state"] == "live", s; good(l.verdict(), l); return why
def beside_gone(l):
    "the second machine goes away without a word: that is noticed, and costs nobody anything"
    l.clients(seconds=4); time.sleep(.3); p = l.point(); l.beside(p); l.in_step(); sh("ip -n gate link set g3 down"); t = time.time()
    while (s := l.ctl("status"))["second_why"] is None: assert time.time() < t + 3, s; time.sleep(.01)
    t = time.time() - t; assert s["state"] == "live", s; good(l.verdict(), l); return f"after {t:.1f} s: {s['second_why']}"
def beside_point(l):
    "a point of the machine that took over brings it back at its own address, and one of the first machine at the first"
    l.clients(seconds=7); time.sleep(.5); p = l.point(); l.beside(p); l.in_step(); time.sleep(.5); s = l.change(); assert s["state"] == "live", s; q = l.point(); time.sleep(.8); l.die()
    l.ctl("lost"); l.place(3); l.machine = l.start("--from", q); r = l.ctl("restored", q, "at", "10.77.1.3"); assert "error" not in r, r; s = l.settle(); assert s["state"] == "live" and s["machine"] == "10.77.1.3", s
    time.sleep(.3); l.die(); l.box = 2; s = l.recover(p); assert s["state"] == "live" and s["machine"] == "10.77.1.2", s; v = good(l.verdict(), l); return f"{v['acknowledged_writes']} writes"
def beside_streams(l):
    "a large answer goes on in the middle, connections come and go, and one that waits still does"
    w, b = talk("NEVER"), talk("INCR", "a"); hear(b); l.beside(l.point()); l.in_step(); talk("BIG", 30_000_000, s=b); time.sleep(.3)
    for _ in range(20): s = talk("INCR", "c"); hear(s); talk("QUIT", s=s); hear(s); s.close()
    r = l.change(); assert r["state"] == "live", r; got = 0
    while got < 30_000_000 + 13: got += len(b.recv(1 << 20))
    talk("INCR", "a", s=b); assert hear(b) == b":2\r\n" and hear(talk("INCR", "c")) == b":21\r\n"; w.settimeout(.2)
    try: assert False, w.recv(10)
    except TimeoutError: return f"{got} bytes, {r['recovery']}"
def beside_ahead(l):
    "the second machine runs far ahead in an answer that a client takes slowly, and goes on once the first one is there too"
    b = talk("INCR", "a"); hear(b); l.beside(l.point()); l.in_step(); talk("BIG", 60_000_000, s=b); time.sleep(1); got = 0
    while got < 30_000_000: got += len(b.recv(1 << 16))
    time.sleep(.5); r = l.ctl("status"); assert r["second"], r; r = l.change(); assert r["state"] == "live", r
    while got < 60_000_000 + 13: got += len(b.recv(1 << 20))
    talk("INCR", "a", s=b); assert hear(b) == b":2\r\n"; return f"{got} bytes, {r['recovery']}"
def scene(l, p, *moment, n=3, sure=True):
    # A copy in a place of its own, without the address that its connections have, as after a restore elsewhere.
    past = json.loads(subprocess.run([GATE, "slice", "--log", l.dir + "/log", "--to", l.dir + "/slice", *map(str, moment)], capture_output=True, text=True, check=True).stdout); assert past["point"] == p, past
    box, card, inner = l.names(n); sh(f"ip netns add {box}; ip -n {box} link set lo up; ip -n {box} addr add 10.77.1.2/32 dev lo; ip -n {box} route add 10.77.1.1/32 dev lo"); m = l.start("--from", p, n=n)
    sh(f"ip -n {box} addr del 10.77.1.2/32 dev lo; ip -n {box} route del 10.77.1.1/32; ip -n gate link add {card} type veth peer name {inner}; ip -n gate link set {inner} netns {box}; ip -n gate addr add 10.77.{n}.1/24 dev {card}; ip -n gate link set {card} up; ip -n {box} addr add 10.77.{n}.2/24 dev {inner}; ip -n {box} link set {inner} up; ip -n {box} route add default via 10.77.{n}.1", ok=True)
    r = subprocess.run(["ip", "netns", "exec", box, *l.gate_words(), "--log", l.dir + "/slice", "--inside", p], capture_output=True, text=True)
    assert not sure or r.returncode == 0, r.stderr; l.scenes.append((m, box)); return past, json.loads(r.stdout) if r.stdout else r.stderr
def within(box, *q): r = subprocess.run(["ip", "netns", "exec", box, sys.executable, "-c", f"import socket; s=socket.create_connection(('10.77.1.2',6379),2); s.sendall({talk_bytes(*q)!r}); print(s.recv(1<<16).decode().split(chr(13)+chr(10))[-2])"], capture_output=True, text=True); return (r.stdout or r.stderr).split(chr(10))[-2]
def unscene(l): m, box = l.scenes.pop(); m.kill(); m.wait(); sh(f"ip -n gate link del g{box[3:]}; ip netns pids {box} | xargs -r kill; sleep .05; ip netns del {box}")
def looked_at(l):
    "right before any request a copy of its own shows how things stood, while the machine goes on and hears nothing of it"
    l.clients(seconds=7); time.sleep(.5); s = talk("SET", "note", "good"); hear(s); p = l.point(); time.sleep(.8); hear(talk("INCR", "own", s=s)); hear(talk("PAY", "one", s=s)); hear(talk("SET", "note", "spoiled", s=s)); hear(talk("PAY", "two", s=s)); time.sleep(.8)
    past, said = scene(l, p, "--before", b"spoiled".hex()); assert past["next"]["text"].endswith("$7\\r\\nspoiled\\r\\n"), past; notes = [within("box3", "GET", "note"), within("box3", "INCR", "own")]; assert notes == ["good", ":2"], notes
    # It would call the payment service, which is nowhere here.
    assert "TimeoutError" in within("box3", "PAY", "three") and l.charges == ["one", "two"], l.charges; assert hear(talk("GET", "note", s=s)) == b"$7\r\nspoiled\r\n" and hear(talk("INCR", "own", s=s)) == b":2\r\n"
    past, _ = scene(l, p, n=4); assert past["next"] is None and within("box4", "GET", "note") == "spoiled"; v = good(l.verdict(), l); return f"{v['acknowledged_writes']} writes, {said}"
def sealed(l):
    "a copy that is looked at calls nobody, and whoever wants to look can still call it"
    s = talk("INCR", "a"); hear(s); p = l.point(); hear(talk("INCR", "a", s=s)); scene(l, p); say = "import socket\nl=socket.create_server(('0.0.0.0',700))\nwhile True: s,a=l.accept(); s.sendall(a[0].encode()); s.close()"; who = "import socket; print(socket.create_connection(('{}',700),1).recv(99).decode())"
    run = lambda box, what: subprocess.Popen(["ip", "netns", "exec", box, sys.executable, "-c", what], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True); there = [run(box, say) for box in ("gate", "box3")]
    try:
        time.sleep(.3); out, inn = run("box3", who.format("10.77.3.1")).communicate()[0], run("gate", who.format("10.77.3.2")).communicate()[0]; assert (out, inn) == ("", "10.77.3.1\n"), (out, inn)
        ask = "import socket; s=socket.socket(2,2); s.sendto(b'x',('10.77.3.1',53))"; seen = lambda: int(sh("ip netns exec gate cat /sys/class/net/g3/statistics/rx_packets"))
        # The kernel now and then sends a word of its own, to neighbours.
        def quiet(): before = seen(); run("box3", ask).wait(); time.sleep(.1); return seen() == before
        assert any(quiet() for _ in range(5)); return "no call and no datagram got out"
    finally: [t.kill() or t.wait() for t in there]
def found(l):
    "among all that was asked since a point, the one request that spoiled something is found by looking at half of what is left each time; then the machine goes back to right before it"
    l.clients(seconds=4); s = talk("SET", "note", "good"); hear(s); time.sleep(.3); p = l.point(); r = l.ctl("pin", p, "60"); assert "no point" in l.ctl("pin", "p9", "60")["error"] and l.ctl("forget", p)["points"] == r["points"] and r["pinned"] == [p], r; time.sleep(1 + random.random()); hear(talk("SET", "note", "spoiled", s=s)); hear(talk("INCR", "own", s=s)); l.load.wait(); log = l.dir + "/kept"; shutil.copy(l.dir + "/log", log)
    inputs = lambda after, below, pick=1: json.loads(subprocess.run([GATE, "inputs", "--log", log, "--after", str(after), "--below", str(below), "--pick", str(pick)], capture_output=True, text=True, check=True).stdout)
    good_at, bad_at, looks, of = 0, 1 << 62, 0, inputs(0, 1 << 62)["count"]; three = inputs(0, 1 << 62, 3); places = [i["lsn"] for i in [three["first"], *three["inputs"]]]; assert len(set(places)) == 4 and places == sorted(places), places
    subprocess.run([GATE, "inputs", "--log", log, "--pick", "3", "--to", l.dir + "/many"], check=True, capture_output=True); subprocess.run([GATE, "slice", "--log", log, "--to", l.dir + "/one", "--at", str(places[2])], check=True, capture_output=True); assert os.path.getsize(l.dir + "/many1") == os.path.getsize(l.dir + "/one") > os.path.getsize(l.dir + "/many0")
    while (m := inputs(good_at, bad_at))["count"]:
        [it] = m["inputs"]; scene(l, p, "--at", it["lsn"]); looks += 1; fine = within("box3", "GET", "note") == "good"; unscene(l)
        if fine: good_at, last = it["lsn"], it
        else: bad_at = it["lsn"]
    it = last
    assert "spoiled" in it["text"], it; good(l.verdict(), l); r = l.ctl("rewind", "at", str(it["lsn"])); assert r["state"] == "lost" and str(it["lsn"]) in r["why"], r
    l.die(); l.back(p, tell=False); l.ctl("restored", p); r = l.settle(); assert r["state"] == "live" and hear(talk("GET", "note")) == b"$4\r\ngood\r\n", r; return f"request {it['lsn']} of {of}, after {looks} looks: {it['text']}"
def redrawn(l):
    "a request is half done when a point is taken, and the copy answers it before the gate has asked: the client hears what the copy said, to the byte"
    told, s = [], talk("INCR", "a"); time.sleep(.1); l.point(); hear(s); moments = ("after the point was ready", "after the capture", "before it", "before anyone asked for it")
    def value(s): return hear(s).split(b"\r\n")[1].decode()
    for i in range(12):
        # When the machine that is lost answers: the capture is between the two waits.
        how = i % 4; talk("DRAW", "k", (450, 150, 50, 1)[how], s=s); time.sleep(.1 if how == 3 else 0)
        p = l.point(.2 if how == 0 else .1); time.sleep(.4); silent(s) if how < 3 else told.append(value(s))
        if how == 3: talk("DRAW", "k", 1, s=s); time.sleep(.1)
        l.die(); l.back(p); time.sleep(.5); l.ctl("restored", p); r = l.settle(); assert r["state"] == "live", (moments[how], r)
        time.sleep(.3); silent(s); l.point(); told.append(value(s)); w = talk("LRANGE", "k", 0); time.sleep(.1); l.point(); there = hear(w, told[-1].encode() + b"\r\n").split(b"\r\n")[2::2]
        assert [x.decode() for x in there] == told, (moments[how], i, told[-2:], there[-2:])
    talk("INCR", "a", s=s); time.sleep(.1); l.point(); assert hear(s) == b":2\r\n"; return f"{len(told)} answers, each as the machine has it"
def said_after(l):
    "a request is half done when a point is taken, and the machine answers it before the point is ready: it is not taken for an answer that the copy has given already, and the copy is not refused"
    s = talk("INCR", "a"); hear(s)
    for n in range(2, 6):
        talk("LATER", "a", 300, s=s); p = l.point(.2); assert hear(s) == b":%d\r\n" % n; l.die(); r = l.recover(p); assert r["state"] == "live", r
    assert hear(talk("INCR", "a", s=s)) == b":6\r\n"; return "4 answers"
def recalled(l):
    "the same for a call to a service with a number that was made up on the spot: the service hears each call once, and the client of that one"
    told, s = [], talk("INCR", "a"); hear(s); l.point()
    for i in range(9):
        how = i % 3; talk("CALL", "k", (450, 150, 50)[how], s=s); p = l.point(.2 if how == 0 else .1); time.sleep(.4); silent(s); assert len(l.charges) == len(told), (i, l.charges, told)
        l.die(); l.back(p); time.sleep(.5); l.ctl("restored", p); r = l.settle(); assert r["state"] == "live", (i, r); time.sleep(.3); silent(s); assert len(l.charges) == len(told), (i, l.charges, told)
        # If it has to connect first, its kernel tries that again after a second.
        if not told: time.sleep(.6)
        l.point(); told.append(hear(s).split()[1].decode()); assert l.charges == told, (i, l.charges[-2:], told[-2:])
    return f"{len(told)} calls and as many losses"
def soon(l, asks=lambda i, n, s: hear(talk("INCR", f"k{i}", s=s)) == b":%d\r\n" % n, clients=8, twice=.1):
    "answers that wait for points come soon, with one point right after the other: one that was on its way when a capture began is said again when that is over, and not at some later try that falls into the next"
    stop, waits = threading.Event(), []; far = lambda: sh("tc -n gate qdisc add dev g1 root netem delay 8ms"); far()
    def one(i):
        s = socket.create_connection(("10.77.0.2", 6379), timeout=60); n = 0
        while not stop.is_set(): t = time.time(); n += 1; assert asks(i, n, s); waits.append(time.time() - t)
    ts = [threading.Thread(target=one, args=(i,)) for i in range(clients)]; [t.start() for t in ts]; end = time.time() + 12; before = l.point(); points = again = when = last = 0
    def count():
        # How often the machine had to say something twice, because it came while nobody listened, and at how many points. A computer that stands still for a moment makes it many at one.
        nonlocal again, when, last
        names, values = [row.split() for row in open(f"/proc/{l.machine.pid}/net/snmp") if row.startswith("Tcp:")]; now = int(values[names.index("RetransSegs")]); again += now - last; when += now > last; last = now
    while time.time() < end:
        while not l.ctl("status")["held"]: pass
        p = l.point(.06); l.ctl("forget", before); before = p; points += 1; count()
        if points % 40 == 0: l.die(); last = 0; time.sleep(.1); l.back(p); far(); l.ctl("restored", p); r = l.settle(); assert r["state"] == "live", r
    count(); stop.set(); more = threading.Thread(target=lambda: [l.point(.02) for _ in range(40)]); more.start(); [t.join(60) for t in ts]; more.join(); waits.sort()
    assert waits[-1] < 3, f"{waits[-5:]} of {len(waits)}, {points} points"; assert (again if twice > 1 else when) <= points * twice, f"{again} said twice at {when} of {points} points"; return f"{len(waits)} answers and {points} points, {again} said twice, half within {waits[len(waits) // 2] * 1000:.0f} ms, the last after {waits[-1] * 1000:.0f} ms"
def soon_slow(l):
    "the same where the machine takes a while to answer"
    return soon(l, lambda i, n, s: hear(talk("LATER", f"k{i}", random.randrange(90), s=s)) == b":%d\r\n" % n)
def soon_called(l):
    "the same where the machine takes a while, and then makes a new call to a service for each request"
    return soon(l, lambda i, n, s: (talk("HIRE", f"k{i}", random.randrange(90), s=s), hear(s))[1].startswith(b"+paid"), twice=3)
def listens(port, code):
    # To a copy's address goes only what has the gate's mark.
    p = subprocess.Popen(["ip", "netns", "exec", "gate", sys.executable, "-c", f"import socket\nl=socket.socket(); l.setsockopt(1,2,1); l.setsockopt(1,36,0x7c1d); l.bind(('0.0.0.0',{port})); l.listen(); l.settimeout(3); print(flush=True)\n{code}"], stdout=subprocess.PIPE, text=True); p.stdout.readline(); return p
def masked(l):
    "a copy speaks to the gate as the machine and is known by its own address; others it reaches only once it is the machine"
    l.place(3)
    if by_hand: return "NOT TESTED: this kernel lets no namespace change addresses in packet rules"
    sh("ip -n gate addr add 10.77.9.9/32 dev lo; ip -n box3 route add 10.77.9.9/32 via 10.77.1.1"); far = lambda: subprocess.run(["ip", "netns", "exec", "box3", sys.executable, "-c", "import socket; s=socket.create_connection(('10.77.9.9',700),.5); print(s.getsockname()[0], s.recv(99).decode())"], capture_output=True, text=True).stdout.split()
    other = listens(700, "while True: s,a=l.accept(); s.sendall(a[0].encode()); s.close()")
    try: closed = far(); assert not closed, closed; assert not put_on("box3", "10.77.1.3", "--open"); opened = far(); assert opened and opened[1] == "10.77.1.3", opened; return "closed, then open"
    finally: other.kill(); other.wait()
def masked_again(l):
    "a copy of a copy gets the address that the first machine had, which its loopback has as well: the gate hears it there too"
    l.place(3)
    if by_hand: return "NOT TESTED: this kernel lets no namespace change addresses in packet rules"
    def calls():
        with listens(701, "try: print(l.accept()[1][0])\nexcept TimeoutError: print('nobody')") as p: subprocess.run(["ip", "netns", "exec", "box3", sys.executable, "-c", "import socket; socket.create_connection(('10.77.1.1',701),1)"], capture_output=True); return p.stdout.read().strip()
    heard = [calls()]; l.die(); l.machine = None
    for own in ("10.77.1.2", "10.77.1.4"): sh(f"ip -n box3 addr flush dev m3; ip -n box3 addr add {own}/24 dev m3; ip -n gate route replace {own}/32 dev g3"); assert not (why := put_on("box3", own)), why; heard.append(calls())
    assert heard == ["10.77.1.3", "10.77.1.2", "10.77.1.4"], heard; return "from " + ", then ".join(heard)

from gate_lost import *
from mirrored import *
from met import *
from healed import *
TESTS = dict(vanished=["--silence", "6"], streams=[], half=[], cut_short=["--patience", "100"], last_words=[], urgent=[], breakers=[], slow=[], raced=["--patience", "20"], mute=[], orphan=[], under_load=[], synced=["--log", "{dir}/log", "--sync"], slow_disk=["--log", "{dir}/log", "--sync"], new_log=["--log", "{dir}/log", "--sync"], full_disk=["--log", "/run/small/log"], crash=[], no_goodbye=[], taken=[], far=[], side=["--listen", "10.77.0.2:6380", "--listen", "10.77.0.2:6381", "--", "--side"], side_stuck=["--listen", "10.77.0.2:6380", "--", "--side", "--stuck"], many_deaths=[], twice=[], silenced=[], payments=[], crowded=[], odd=[], chance=[], dated=["--excuse", "http-date"], big=[], leaves=[], short=[], deadly=[], doomed=["--patience", "100"], rewound=["--log", "{dir}/log"], gate_dies=["--log", "{dir}/log"], tampered=["--log", "{dir}/log"], packed=["--log", "{dir}/log"],
             queued=["--turns", "queued", "--", "--epoll"], queued_beside=["--turns", "queued", "--", "--epoll"], unqueued=["--turns", "free", "--", "--epoll"],
             ordered=["--log", "/run/log", "--sync"], empty_point=[], lives_on=[], empty_copy=["--log", "{dir}/log"], no_room=[], hangups=[], slow_leaves=[], upload=[], busy=[], lost_knock=[], held_still=[], shuffled=[], shuffled_free=["--turns", "free"], older_first=["--log", "{dir}/log"], younger_again=[],
             long_log=["--log", "{dir}/log", "--hold", "32"], shorter_log=["--log", "{dir}/log", "--hold", "256"], keepers=[], one_by_one=[], goodbyes=[], dead_upload=["--hold", "16"], dead_uploads=["--hold", "16", "--turns", "free"], noted=[], longer=[], flood=["--hold", "16"], slow_reader=[], shortest_door=[], at_the_door=[], asked_and_forgotten=[], late_network=[],
             beside=[], beside_crash=[], beside_quiet=[], beside_pays=[], beside_deadly=[], beside_odd=[], beside_gone=[], beside_noted=["--log", "{dir}/log"], beside_point=[], beside_streams=[], beside_ahead=[], masked=[], masked_again=[], looked_at=["--log", "{dir}/log"], sealed=["--log", "{dir}/log"], found=["--log", "{dir}/log"],
             held=["--cover", "6379"], redrawn=["--cover", "6379"], said_after=[], soon=["--cover", "6379"], soon_slow=["--cover", "6379", "--turns", "free"], soon_called=["--cover", "9001", "--turns", "free"], recalled=["--cover", "9001"], opening=["--cover-opening", "6379=1"], ordered_once=["--cover", "9001"], tokens=["--cover", "6379", "--log", "{dir}/log"], **GATE_LOST, **MIRRORED, **MET, **HEALED)
# What is measured here is less than half a second, and a busy machine may take that long for anything.
TIMED, failed = dict.fromkeys(("beside_quiet", "shorter_log", "side_stuck", "pause", "not_named"), 3), 0
def passes(name, tried):
    t = globals()[name]; l = None; began = time.time()
    try:
        flags = TESTS[name]; Lab.flagdir = None
        l = Lab.__new__(Lab); d = tempfile.mkdtemp(prefix="gate-"); mk = tempfile.mkdtemp; tempfile.mkdtemp = lambda **k: d
        l.__init__(*[f.replace("{dir}", d) for f in flags]); tempfile.mkdtemp = mk
        said = t(l); print(f"ok   {name}: {t.__doc__} ({said}{f', at try {tried}' if tried > 1 else ''}) [{time.time() - began:.1f} s]", flush=True); return True
    except BaseException as e:
        again = tried < TIMED.get(name, 1) and isinstance(e, AssertionError)
        print(f"{'slow' if again else 'FAIL'} {name}: {t.__doc__}: {type(e).__name__}: {str(e)[:1200]}", flush=True)
        if isinstance(e, KeyboardInterrupt): raise
        try: print("   status:", l.ctl("status"))
        except Exception: pass
        return None if again else False
    finally:
        if l: l.close()
for name in sys.argv[1:] or TESTS:
    tried = 1
    while (good_now := passes(name, tried)) is None: tried += 1
    failed += not good_now
if by_hand: print("The packet rules of the second machine were put together by hand here.")
print(f"{failed} failed"); sys.exit(failed > 0)
