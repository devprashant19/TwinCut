"""The gate itself is lost: tests for run.py."""
import contextlib, os, random, socket, subprocess, sys, threading, time
from __main__ import GATE, HERE, ask, good, hear, restarted, sh, silent, talk, worker

def dies(l):
    "Kills the process that is the gate. The one that holds the connections starts another, which goes on from the log."
    was = next_one(l); os.kill(was, 9); return again(l, was)
def next_one(l):
    # Ten in a row that lived for less than a second are taken for a gate that cannot live.
    l.deaths = getattr(l, "deaths", 0) + 1; l.deaths % 8 or time.sleep(1); return worker(l)
def again(l, was):
    end = time.time() + 10
    while True:
        try: s = l.ctl("status")
        except ValueError: s = {}  # It died before it had answered.
        if "state" in s and worker(l) != was: return s
        assert time.time() < end and l.gate.poll() is None, (s, l.gate.poll()); time.sleep(.005)

@contextlib.contextmanager
def disk_full(at):
    "Nothing more fits on this disk."
    with open(at + "/rest", "wb", buffering=0) as f:
        for piece in (1 << 20, 4096):
            try:
                while f.write(bytes(piece)): pass
            except OSError: pass
    try: yield
    finally: os.remove(at + "/rest")
CALLS = "write", "send", "take", "ask", "hear"
def dies_at(l, call, when):
    "The same, right before it asks its kernel for this, or right after."
    was = next_one(l); subprocess.run([sys.executable, HERE + "/strike.py", str(was), call, when], check=True, timeout=20); return again(l, was)

def lines(start, n): return b"".join(b"%015d\n" % i for i in range(start, start + n))
class Traffic:
    "All kinds of clients at once. None of them ever connects again, and each knows every byte that it has to get."
    def __init__(self, l, seconds, seed=1, pays=True):
        self.l, self.stop, self.bad, self.up, self.down, self.short, self.orders, self.r = l, time.time() + seconds, [], 0, 0, [], [], random.Random(seed); self.broke = self.may_break = 0
        l.clients(n=4, seconds=seconds); self.ts = [threading.Thread(target=self.sure, args=(f, i), daemon=True) for f in (self.uploads, self.slow, self.come_and_go, self.pays)[:None if pays else -1] for i in range(2)]; [t.start() for t in self.ts]
    def sure(self, f, i):
        try: f(i)
        except BaseException as e: self.bad.append(f"{f.__name__} {i}: {type(e).__name__} {e}")
    def get(self, s, want):
        got = b""
        while len(got) < len(want): d = s.recv(1 << 20); assert d, f"ended after {len(got)} of {len(want)}"; got += d
        assert got == want, next(i for i in range(len(want)) if got[i] != want[i])
    def uploads(self, i):
        s, n = None, 0
        while time.time() < self.stop:
            n += 1; b = lines(n * 1000000, random.Random(n + i).randrange(5000, 60000)); s = s or talk("INCR", "warm"); hear(s) if n == 1 else None; s.settimeout(60)
            s.sendall(b"*3\r\n$3\r\nSET\r\n$3\r\nup%d\r\n$%d\r\n" % (i, len(b)) + b + b"\r\n"); a = hear(s); assert a == b"+OK\r\n", a; talk("GET", f"up{i}", s=s); self.get(s, b"$%d\r\n" % len(b) + b + b"\r\n"); self.up += len(b)
    def slow(self, i):
        s = None
        while time.time() < self.stop:
            n = 200000; s = talk("LINES", n, s=s); s.settimeout(60); want, at = lines(0, n), 0
            while at < len(want): d = s.recv(60000); assert d and want[at:at + len(d)] == d, (at, len(d)); at += len(d); time.sleep(.004)
            self.down += at
    def come_and_go(self, i):
        while time.time() < self.stop:
            try: s = socket.create_connection(("10.77.0.2", 6379), timeout=60)
            except OSError: time.sleep(.01); continue  # The network goes with the gate's machine here. This one was never connected.
            try:
                talk("INCR", "short", s=s); self.short.append(int(hear(s)[1:]))
                if len(self.short) % 2: talk("QUIT", s=s); assert hear(s) == b"+OK\r\n"; assert s.recv(9) == b""
            except ConnectionResetError: self.broke += 1
            s.close(); time.sleep(.01)
    def pays(self, i):
        s = None
        while time.time() < self.stop: o = f"o{i}-{len(self.orders)}"; s = talk("PAY", o, s=s); s.settimeout(60); a = hear(s); assert a == b"+paid %s\r\n" % o.encode(), (o, a); self.orders.append(o); time.sleep(.02)
    def end(self):
        [t.join(20) for t in self.ts]; v = good(self.l.verdict(), self.l); assert self.broke <= self.may_break, (self.broke, self.may_break); assert not self.bad and not any(t.is_alive() for t in self.ts), (self.bad, [t for t in self.ts if t.is_alive()], self.l.ctl("status"))
        assert len(set(self.short)) == len(self.short) and max(self.short) <= len(self.short) + self.broke, (len(self.short), max(self.short), [n for n in self.short if self.short.count(n) > 1]); c = self.l.charges; assert sorted(c) == sorted(self.orders), (len(c), len(set(c)), len(self.orders))
        return f"{v['acknowledged_writes']} writes, {self.up >> 20} MB up, {self.down >> 20} MB down, {len(self.short)} short connections, {len(c)} charges, the longest wait {v['longest_wait_s']} s"

def worker_dies(l):
    "the gate's process is killed under load, and the next one goes on with every connection"
    t = Traffic(l, 6); time.sleep(1.5); p = l.point(); time.sleep(1); s = dies(l); assert s["state"] == "lost" and s["clients"] >= 8, s
    l.die(); s = l.recover(p); assert s["state"] == "live", s; return t.end()
def both_die(l):
    "the machine is gone, and before the gate finds that out its process is killed as well"
    t = Traffic(l, 6); time.sleep(1); p = l.point(); time.sleep(.5); l.die(); dies(l); s = l.recover(p); assert s["state"] == "live", s; return t.end()
def worker_dies_full(l):
    "clients read nothing for a while, so the gate leaves what the machine says to them in its kernel, which the machine takes for delivered; then a point is taken, and the gate's process is killed"
    slow = []; sh("ip netns exec box sh -c 'echo 0 >/proc/sys/net/ipv4/tcp_max_tw_buckets'")  # So the machine's kernel forgets at once who has ended.
    sh("ip netns exec gate sh -c 'echo 4096 16384 65536 >/proc/sys/net/ipv4/tcp_wmem'")
    # One gets far more than fits anywhere. The others get it bit by bit, until some of it stays in the gate's kernel, and with it the end.
    for n, times in ((200000, 1), *((2500, n) for n in range(24, 36))):
        s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 20000); s.connect(("10.77.0.2", 6379)); s.settimeout(10); slow.append((s, lines(0, n) * times + (b"+OK\r\n" if times > 1 else b""), times > 1))
        for _ in range(times): talk("LINES", n, s=s); time.sleep(.005)
    [talk("QUIT", s=s) for s, _, ends in slow if ends]; time.sleep(.5)
    p = l.point(); dies(l); l.die(); s = l.recover(p); assert s["state"] == "live", s
    for s, want, ends in slow:
        got = b""
        while len(got) < len(want): d = s.recv(1 << 20); assert d, len(got); got += d
        assert got == want; assert not ends or s.recv(9) == b""
    return f"{sum(len(w) for _, w, _ in slow)} bytes"
def worker_dies_anywhere(l):
    "the gate's process is killed right before and right after each kind of call that it makes of its kernel"
    t = Traffic(l, 24); time.sleep(.5); p = l.point()
    for call in CALLS * 2:
        for when in ("before", "after"): dies_at(l, call, when); l.die(); s = l.recover(p); assert s["state"] == "live", (call, when, s); time.sleep(.1)
        q = l.point(); time.sleep(.02); l.ctl("forget", p); p = q
    assert time.time() < t.stop, "nothing was going on any more"
    return t.end()
def worker_dies_often(l):
    "the gate's process is killed twenty times: while all is well, while a point is taken, while a copy is asked, and while it catches up"
    t = Traffic(l, 24); r = random.Random(5); time.sleep(.5); p = l.point(); n = {}
    for i in range(20):
        how = ("well", "point", "asked", "behind")[i % 4]
        if how == "well": time.sleep(r.random() * .6)
        if how == "point": time.sleep(r.random() * .3); q = l.point(); time.sleep(.02); l.ctl("forget", p); p = q; l.ctl("mark-begin", "never")
        if how in ("asked", "behind"): time.sleep(r.random() * .3); l.die(); l.back(p); l.ctl("restored", p); time.sleep(0 if how == "asked" else r.random() * .3)
        at = l.ctl("status")["state"]; n[at] = n.get(at, 0) + 1; dies(l); l.die(); s = l.recover(p); assert s["state"] == "live", (i, how, s)
    return f"{t.end()}; killed while {n}"
def worker_dies_writing(l):
    "the same, each time in the middle of the log: what it had read is not lost with it, and what it had half written does not count"
    t = Traffic(l, 20); r = random.Random(6); time.sleep(.5); p = l.point()
    for i in range(20):
        if i > 8 and time.time() > t.stop - 3: break  # On a busy machine. Soon nothing would be written any more.
        if i % 8 == 7: time.sleep(1)
        # A process that writes beyond this is killed by the kernel, right there.
        was = worker(l); room = os.path.getsize(l.dir + "/log") + r.choice((1, 60, 500, 5_000, 100_000)) + r.randrange(100); sh(f"prlimit --pid {was} --fsize={room}:{room}"); again(l, was)
        l.die(); s = l.recover(p); assert s["state"] == "live", (i, s)
        if i % 3 == 2: q = l.point(); time.sleep(.02); l.ctl("forget", p); p = q
    return f"{t.end()}, {i + 1} times"
def holder_dies(l):
    "the process that holds the connections is killed: the gate goes with it, and another one can start at once, but never two"
    s = talk("INCR", "a"); hear(s); p = l.point(); its = worker(l)
    two = subprocess.run(["ip", "netns", "exec", "gate", GATE, "run", "--machine", "10.77.1.2", "--listen", "10.77.0.2:6380", "--log", l.dir + "/log", "--control", l.dir + "/ctl2"], capture_output=True, text=True, timeout=5); assert "another gate writes it" in two.stderr, two
    talk("INCR", "a", s=s); assert hear(s) == b":2\r\n"; l.gate.kill(); l.gate.wait(); os.remove(l.dir + "/ctl"); l.gate = l.start_gate("--resume"); assert not os.path.exists(f"/proc/{its}") and l.gate.poll() is None
    try: assert False, s.recv(9)
    except ConnectionResetError: pass
    except AssertionError as e: assert e.args == (b"",), e
    l.die(); r = l.recover(p); assert r["state"] == "live", r; assert ask("INCR", "a") == b":3\r\n"; return two.stderr.strip()

def gate_gives_up(l):
    "the gate's process cannot read its log for a while, says so and ends, and so do the next ones: nobody is cut off, and one that can read it goes on"
    s = talk("INCR", "a"); hear(s); p = l.point(); was = worker(l); log = l.dir + "/log"; os.rename(log, log + "-aside"); os.mkdir(log); os.kill(was, 9); time.sleep(.5); assert l.gate.poll() is None; os.rmdir(log); os.rename(log + "-aside", log)
    again(l, was); why = open(l.dir + "/gate.err").read(); assert "Is a directory" in why, why; l.die(); r = l.recover(p); assert r["state"] == "live", r; talk("INCR", "a", s=s); assert hear(s) == b":2\r\n"; return f"{why.count('Is a directory')} of them"

LOG = ["--log", "{dir}/log"]
MUCH = [*LOG, "--hold", "256"]
def link(l):
    sh("ip -n box link del m0", ok=True); sh("ip -n gate link add g1 type veth peer name m0; ip -n gate link set m0 netns box; ip -n gate addr add 10.77.1.1/24 dev g1; ip -n gate link set g1 up; ip netns exec gate sh -c 'echo 0 >/proc/sys/net/ipv4/conf/g1/rp_filter'; ip -n box addr add 10.77.1.2/24 dev m0; ip -n box link set m0 up")
def starts_again(l, lost, then=link, spoil=None):
    # The gate's own machine, with what its disk has of the log. The link goes with it, and the machine behind it stays.
    l.kill_gate(); log = l.dir + "/log"; os.truncate(log, os.path.getsize(log) - lost)
    if spoil:
        with open(log, "r+b") as f: spoil(f)
    open(l.dir + "/log.boot", "w").write("another"); then(l); l.gate = l.start_gate("--resume")
def state_is(l, state, why="", seconds=3):
    end = time.time() + seconds
    while (r := l.ctl("status"))["state"] != state or why not in (r["why"] or ""): assert time.time() < end, r; time.sleep(.02)
    return r
def short_log(l):
    "the gate's own machine starts again and the end of its log is gone: it goes on with the machine, which has all that was told, and not with a copy, which would not"
    s = talk("INCR", "a"); hear(s); p = l.point(); before = os.path.getsize(l.dir + "/log")
    for n in range(2, 9): talk("INCR", "a", s=s); assert hear(s) == b":%d\r\n" % n
    time.sleep(.3); starts_again(l, os.path.getsize(l.dir + "/log") - before); r = state_is(l, "live"); assert r["points"] == [], r
    assert ask("INCR", "a") == b":9\r\n"; p = l.point(); ask("INCR", "a"); l.die(); r = l.recover(p); assert r["state"] == "live", r; assert ask("INCR", "a") == b":11\r\n"; return "11, and a loss after that"
def spoiled_log(l):
    "the same when the log is all there and something in the middle of it is not what was written: that is no reason to stop for good"
    s = talk("INCR", "a"); hear(s); p = l.point(); at = os.path.getsize(l.dir + "/log")
    for n in range(2, 9): talk("INCR", "a", s=s); assert hear(s) == b":%d\r\n" % n
    def spoil(f): f.seek(at + 40); b = f.read(1); f.seek(at + 40); f.write(bytes([b[0] ^ 16]))
    time.sleep(.3); starts_again(l, 0, spoil=spoil); r = state_is(l, "live"); assert r["points"] == [], r
    assert ask("INCR", "a") == b":9\r\n"; p = l.point(); ask("INCR", "a"); l.die(); r = l.recover(p); assert r["state"] == "live", r; assert ask("INCR", "a") == b":11\r\n"; return "11, and a loss after that"
def log_with_a_hole(l):
    "with --sync nothing leaves before the disk has it. The blocks of what it did not have yet are written in any order, and one may be missing in the middle: the point and everything after it are still good"
    s = talk("INCR", "a"); hear(s); p = l.point()
    for n in range(2, 9): talk("INCR", "a", s=s); assert hear(s) == b":%d\r\n" % n
    def spoil(f): f.seek(0, 2); f.write(bytes(512) + b"and what came behind it")
    starts_again(l, 0, spoil=spoil); r = state_is(l, "lost"); assert [x["name"] for x in r["points"]] == [p], r
    l.die(); r = l.recover(p); assert r["state"] == "live", r; assert ask("INCR", "a") == b":9\r\n"; return "9, from the same point"
def short_log_lost(l):
    "the same when the machine is lost meanwhile as well: an empty one in its place is not taken for it, and nobody is told anything"
    s = talk("INCR", "a"); hear(s); l.point(); time.sleep(.3); l.die(); starts_again(l, 1, restarted); new = talk("GET", "a")
    r = state_is(l, "suspect", "started again"); assert not r["passes"], r; silent(new); return r["why"]
def short_log_of_a_copy(l):
    "the same while a copy is brought back: it does not have everything yet, and the log cannot say so any more"
    s = talk("INCR", "a"); hear(s); p = l.point(); time.sleep(.3); l.die(); l.back(p); l.ctl("status"); time.sleep(.3); starts_again(l, 1); new = talk("GET", "a")
    r = state_is(l, "suspect", "brought back"); assert not r["passes"], r; time.sleep(.7); silent(new); assert l.ctl("status")["state"] == "suspect"; return r["why"]
def too_early(l):
    "the program is started again before there is any point to go back to: its clients lose their connections, as they would without a gate, and everybody else goes on"
    s = talk("INCR", "a"); hear(s); l.machine.kill(); l.machine.wait(); r = state_is(l, "suspect", "nothing listens"); assert r["passes"], r
    l.machine = l.start(); state_is(l, "live"); assert ask("INCR", "a") == b":1\r\n"
    try: assert s.recv(99) == b""
    except ConnectionResetError: pass
    # With a point there is a way back, and it is taken.
    p = l.point(); l.machine.kill(); l.machine.wait(); r = state_is(l, "suspect", "nothing listens"); assert not r["passes"], r
    l.machine = l.start(); time.sleep(.5); assert l.ctl("status")["state"] == "suspect"; return r["why"]

GATE_LOST = dict(gate_gives_up=LOG, worker_dies=MUCH, both_die=MUCH, worker_dies_full=(*MUCH, "--turns", "free"), worker_dies_often=MUCH, worker_dies_anywhere=MUCH, worker_dies_writing=MUCH, holder_dies=LOG, short_log=LOG, spoiled_log=LOG, log_with_a_hole=(*LOG, "--sync"), short_log_lost=LOG, short_log_of_a_copy=LOG, too_early=[])
