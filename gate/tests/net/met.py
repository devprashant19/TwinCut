"""The gate steps in front of a machine that is in use: tests for run.py."""
import json, os, pickle, signal, socket, struct, subprocess, threading, time
import __main__ as run
from __main__ import GATE, hear, sh, talk
from gate_lost import MUCH, Traffic, dies
from mirrored import AT, Mirror, house_burns, machine_goes, new_house, until

WAS = "10.77.0.2"
def in_use(l):
    "There is no gate yet. The machine has the address that clients know, and they speak with it directly."
    l.gate.kill(); l.gate.wait(); os.remove(l.dir + "/ctl"); machine_goes(l); sh("ip netns del gate; ip netns del first; ip link del c0", ok=True); l.words += ["--at", WAS]; l.met = l.dir + "/met"
    sh("ip netns add first; ip link add c0 type veth peer name f0; ip link set f0 netns first; ip addr add 10.77.0.1/24 dev c0; ip addr add 10.77.0.3/24 dev c0; ip link set c0 up; ip -n first addr add 10.77.0.2/24 dev f0; ip -n first link set f0 up; ip -n first link set lo up")
    l.names = lambda n: ("first", "f0", "f0") if n == 9 else type(l).names(l, n); l.machine = l.start(n=9)
def halt(l, seconds=20): r = subprocess.run(["ip", "netns", "exec", "first", GATE, "halt", "--ports", "6379", "--for", str(seconds)], capture_output=True, text=True); assert r.returncode == 0, r.stderr; return json.loads(r.stdout)
def dress(l, box="box", card="m0", own="10.77.1.2"):
    "A copy goes by the address that the machine had, and takes the gate for each client that was there before."
    words = ["ip", "netns", "exec", box, GATE, "mask", "--as", WAS, "--own", own, "--gate", "10.77.1.1", "--met", l.met, "--open"]
    sh(f"ip netns exec {box} sh -c 'for i in all {card}; do echo 0 >/proc/sys/net/ipv4/conf/$i/rp_filter; done'; ip -n {box} route add 10.77.0.0/24 via 10.77.1.1")
    if not (why := subprocess.run(words, capture_output=True, text=True).stderr): return
    # As in run.py: this kernel lets no namespace change addresses in packet rules, so the same is put together by hand.
    assert "not permitted" in why, why; l.by_hand = True; end = " action csum ip4h and tcp; "
    rule = lambda way, prio, match, *to: f"tc -n {box} filter add dev {card} {way} protocol ip prio {prio} flower ip_proto tcp {match} action pedit ex " + " ".join(f"munge {what} set {value}" for what, value in to) + " pipe" + end
    rules = [rule("ingress", 2, f"dst_ip {own}", ("ip dst", WAS)), rule("egress", 2, f"src_ip {WAS}", ("ip src", own))]
    for by, us, them in (m.split()[:3] for m in open(l.met)):
        ip, port = them.split(":"); rules.append(rule("ingress", 1, f"src_ip 10.77.1.1 src_port {by}", ("ip dst", WAS), ("ip src", ip), ("tcp sport", port))); rules.append(rule("egress", 1, f"dst_ip {ip} dst_port {port}", ("ip src", own), ("ip dst", "10.77.1.1"), ("tcp dport", by)))
    sh(f"set -e; ip netns exec {box} sh -c 'echo 1 >/proc/sys/net/ipv4/conf/{card}/arp_ignore; echo 2 >/proc/sys/net/ipv4/conf/{card}/arp_announce'; tc -n {box} qdisc add dev {card} clsact; " + "".join(rules) + f"ip -n {box} addr add {WAS}/32 dev lo; ip -n {box} route add 10.77.1.1/32 dev {card} src {WAS}")
def save(l, name):
    open(l.dir + "/save-as", "w").write(name); os.kill(l.machine.pid, signal.SIGUSR1)
    while not os.path.exists(f"{l.dir}/{name}"): time.sleep(.005)
def house(l):
    "The gate's machine, at the address that was the other one's. Its kernel says nothing from the first moment on."
    sh("ip netns add gate; ip link add c0 type veth peer name g0; ip link set g0 netns gate; ip addr add 10.77.0.1/24 dev c0; ip addr add 10.77.0.3/24 dev c0; ip link set c0 up; ip -n gate addr add 10.77.0.2/24 dev g0; ip -n gate link set lo up")
    sh(f"ip netns exec gate {GATE} shut --listen {WAS}:6379 --machine 10.77.1.2; ip -n gate link set g0 up")
def begin(l, halted):
    l.gate = l.start_gate("--met", l.met + ".first"); r = l.ctl("restored", "p0"); assert "error" not in r, r; s = l.settle(); assert s["state"] == "live", s; return halted
def write_met(l, halted): open(l.met, "w").write("".join(m + "\n" for m in halted["met"] + halted["passing"])); open(l.met + ".first", "w").write("p0\n" + open(l.met).read())
def step_in(l, meanwhile=lambda: None, saved=False):
    "What a keeper does."
    halted = halt(l); saved or save(l, "p0"); sh("ip link del c0"); l.machine.kill(); l.machine.wait(); sh("ip netns del first"); write_met(l, halted); meanwhile(); house(l)
    wire = l.wire; l.wire = lambda: (wire(), dress(l)); l.wire(); l.machine = l.start("--from", "p0"); return begin(l, halted)
def move_in(l, meanwhile=lambda: None):
    "The same with the machine itself in the place of its copy. What its kernel was about to do it still is, as in a copy of a whole computer."
    halted = halt(l); write_met(l, halted); meanwhile(); sh("ip link del c0"); house(l)
    sh("ip -n gate link add g1 type veth peer name m0; ip -n gate link set m0 netns first; ip -n gate addr add 10.77.1.1/24 dev g1; ip -n gate link set g1 up; ip netns exec gate sh -c 'echo 0 >/proc/sys/net/ipv4/conf/g1/rp_filter'; ip -n first addr add 10.77.1.2/24 dev m0; ip -n first link set m0 up")
    dress(l, box="first"); sh(f"ip netns exec first {GATE} go-on"); return begin(l, halted)
def called_from(ip, port=0): s = socket.socket(); s.setsockopt(1, 2, 1); s.bind((ip, port)); s.settimeout(15); s.connect((WAS, 6379)); return s

def steps_in(l):
    "a gate steps in front of a machine that is in use, at its address and under load: every connection that is open stays so, and then the machine dies twice"
    in_use(l); t = Traffic(l, 8, pays=False); same = [called_from(ip, 4711) for ip in ("10.77.0.1", "10.77.0.3")]; [hear(talk("INCR", "same", s=s)) for s in same]; time.sleep(1.5); halted = step_in(l); t.may_break = len(halted["passing"])
    assert [hear(talk("INCR", "same", s=s)) for s in same] == [b":3\r\n", b":4\r\n"]; p = l.point(); time.sleep(.5)
    for _ in range(2): l.die(); time.sleep(.2); s = l.recover(p); assert s["state"] == "live", s; time.sleep(.5); q = l.point(); l.ctl("forget", p); p = q
    assert [hear(talk("INCR", "same", s=s)) for s in same] == [b":5\r\n", b":6\r\n"]
    return f"{len(halted['met'])} were open; {t.end()}"
def pause(l):
    "a client and the machine were each in the middle of a word when a gate began to step in, two seconds before it was done. Both kernels would have waited for longer and longer, and have to say it again at once"
    in_use(l); asks, waits = talk("INCR", "n"), talk("INCR", "n"); hear(asks), hear(waits); talk("LATER", "later", 250, s=waits); heard = {}
    def listen(name, s): hear(s); heard[name] = time.time()
    ts = [threading.Thread(target=listen, args=a) for a in (("the answer", waits), ("the question", asks))]; [t.start() for t in ts]
    move_in(l, lambda: (talk("INCR", "n", s=asks), time.sleep(2))); live = time.time(); [t.join(20) for t in ts]; late = {k: v - live for k, v in heard.items()}; assert len(late) == 2 and max(late.values()) < .3, late
    return ", ".join(f"{k} {max(v, 0):.2f} s after it" for k, v in late.items())
def left(l):
    "three clients leave while a gate steps in: one says goodbye, one breaks off and one is gone without a word. The machine hears of each, and the others go on"
    in_use(l); stay, bye, broke, gone = (called_from(ip) for ip in ("10.77.0.1",) * 3 + ("10.77.0.3",)); [hear(talk("INCR", "n", s=s)) for s in (stay, bye, broke, gone)]
    def leave(): bye.close(); broke.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0)); broke.close(); sh("iptables -A OUTPUT -s 10.77.0.3 -j DROP")
    try: halted = step_in(l, leave); assert len(halted["met"]) == 4, halted; until(l, clients=1); assert hear(talk("INCR", "n", s=stay)) == b":5\r\n"; told = open(l.dir + "/machine.err").read().count("reset by peer"); assert told == 2, told; p = l.point(); l.die(); s = l.recover(p); assert s["state"] == "live", s; assert hear(talk("INCR", "n", s=stay)) == b":6\r\n"; return "one of four is left"
    finally: sh("iptables -D OUTPUT -s 10.77.0.3 -j DROP", ok=True)
def older(l):
    "the point is older than what one client has heard: it is cut off and told nothing else, and the one that heard nothing since goes on"
    in_use(l); one, other = talk("INCR", "n"), talk("INCR", "n"); hear(one), hear(other); save(l, "p0"); assert hear(talk("INCR", "n", s=one)) == b":3\r\n"; halted = step_in(l, saved=True); assert len(halted["met"]) == 2, halted
    assert hear(talk("INCR", "n", s=other)) == b":3\r\n"; one.settimeout(5)
    try: said = (one.sendall(b"*2\r\n$4\r\nINCR\r\n$1\r\nn\r\n"), one.recv(99))[1]
    except ConnectionError: said = b""
    assert said == b"", said; return "one of two is left"
def late(l):
    "the copy says nothing for longer than a gate waits for it. That gate gives up and has told nobody anything, and the next one finds every connection as it was"
    in_use(l); all = [talk("INCR", "n") for _ in range(4)]; [hear(s) for s in all]; l.flags = (*l.flags, "--probe-timeout", "700"); wire, start, tried = l.wire, l.start_gate, []
    def again(*more):
        while "error" in (g := start(*more), l.ctl("status"))[1]: tried.append(g.wait(20)); len(tried) == 2 and sh("ip netns exec box iptables -F OUTPUT")
        return g
    l.wire = lambda: (wire(), sh("ip netns exec box iptables -A OUTPUT -j DROP")); l.start_gate = again; step_in(l); l.wire, l.start_gate = wire, start; assert tried == [1, 1], tried
    assert sorted(hear(talk("INCR", "n", s=s)) for s in all) == [b":%d\r\n" % n for n in range(5, 9)]; return f"{len(tried)} gates gave up"
def let_go(l):
    "a machine is halted and nobody comes for it: it goes on by itself, and its clients only saw a pause. And once more, when it is told to go on"
    in_use(l); t = Traffic(l, 6, pays=False); time.sleep(.5); a = halt(l, 1); at = time.time(); s = talk("INCR", "n"); assert hear(s) == b":1\r\n" and .5 < time.time() - at < 5
    halt(l, 20); sh(f"ip netns exec first {GATE} go-on"); assert hear(talk("INCR", "n", s=s)) == b":2\r\n"; return f"{len(a['met'])} were open; {t.end()}"
def then_gate(l):
    "a gate that stepped in is lost with its machine, and the one behind it at the same moment: another one goes on with the connections that are older than any gate"
    in_use(l); m = Mirror(l); l.flags = (*l.flags, "--key", m.key, "--mirror", AT); t = Traffic(l, 8, pays=False); old = called_from("10.77.0.1"); hear(talk("INCR", "old", s=old)); time.sleep(1); t.may_break = len(step_in(l)["passing"]); until(l, mirror="whole"); p = l.point(); time.sleep(.5); dies(l); time.sleep(.5)
    house_burns(l); machine_goes(l); new_house(l); s = l.recover(p); assert s["state"] == "live", s; assert hear(talk("INCR", "old", s=old)) == b":2\r\n"
    return t.end()
def breaks(s, seconds=5):
    "How soon this client hears that its connection broke, or what else it hears."
    s.settimeout(seconds); at = time.time()
    try: return s.recv(99)
    except ConnectionResetError: return time.time() - at
def inside(box, what): p = subprocess.Popen(["ip", "netns", "exec", box, "/usr/bin/python3", "-c", "import socket, time\n" + what], stdout=subprocess.PIPE, text=True); assert p.stdout.readline() == "up\n"; return p
def halt_as(files, *words): return subprocess.run(["ip", "netns", "exec", "first", "prlimit", f"--nofile={files}", GATE, *words], capture_output=True, text=True)

def called_off(l):
    "a halt is called off, and then there is another one: it lasts as long as it should, and not only until the first one would have ended"
    in_use(l); s = talk("INCR", "n"); hear(s); halt(l, 2); sh(f"ip netns exec first {GATE} go-on"); assert hear(talk("INCR", "n", s=s)) == b":2\r\n"
    at = time.time(); halt(l, 5); talk("INCR", "n", s=s); assert hear(s) == b":3\r\n"; took = time.time() - at; assert 4.5 < took < 12, took
    at = time.time(); halt(l, 2); sh(f"ip netns exec first {GATE} halt --for 5"); talk("INCR", "n", s=s); assert hear(s) == b":4\r\n"; longer = time.time() - at; assert 4.5 < longer < 12, longer; return f"{took:.1f} s, and {longer:.1f} s when it was made longer"
def half_in(l):
    "a client has asked and the machine has not let it in yet when a gate steps in, and another one has said its last word and waits for the answer. Neither can go on, and both hear that at once, as the machine does. The one between them goes on"
    in_use(l); stay, last = talk("INCR", "n"), talk("LATER", "later", 3000); hear(stay); last.shutdown(socket.SHUT_WR); time.sleep(.2); l.machine.send_signal(signal.SIGSTOP); new = talk("INCR", "n"); time.sleep(.2); halted = move_in(l); l.machine.send_signal(signal.SIGCONT)
    assert (len(halted["met"]), len(halted["passing"])) == (1, 2), halted; took = [breaks(s) for s in (new, last)]; assert all(isinstance(t, float) and t < 2 for t in took), took
    assert hear(talk("INCR", "n", s=stay)) in (b":2\r\n", b":3\r\n"); said, till = "", time.time() + 5
    while "reset by peer" not in said and time.time() < till: time.sleep(.02); said = open(l.dir + "/machine.err").read()
    assert "reset by peer" in said, said; return "both broke"
def left_and_lost(l):
    "a client leaves while a gate steps in, and then the machine is lost before there is a point but the first: a copy from that one hears as well that the client left, and says what the machine said of it"
    in_use(l); stay, gone = talk("INCR", "n"), talk("INCR", "n"); hear(stay), hear(gone); gone.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0)); step_in(l, gone.close); time.sleep(.3); left = hear(talk("CONNS", s=stay))
    for _ in range(2): l.die(); s = l.recover("p0", paced=True); assert s["state"] == "live", s; assert hear(talk("CONNS", s=stay)) == left
    return f"it says {left} each time"
def own_call(l):
    "the machine has called somebody itself, and has a connection with itself as well, when a gate steps in: what called hears that the other side is gone, and the other one goes on"
    in_use(l); s = talk("INCR", "n"); hear(s)
    out = inside("first", "s = socket.create_connection(('10.77.0.1', 9001)); s.sendall(b'mute\\n'); print('up', flush=True)\ntry: print('heard', s.recv(9), flush=True)\nexcept ConnectionError: print('broke', flush=True)")
    own = inside("first", f"s = socket.create_connection(('{WAS}', 6379)); ask = lambda: (s.sendall(b'*2\\r\\n$4\\r\\nINCR\\r\\n$1\\r\\nn\\r\\n'), s.recv(99))[1]; ask(); print('up', flush=True); time.sleep(3); print(ask(), flush=True)")
    try:
        halted = move_in(l); assert (len(halted["met"]), halted["passing"], halted["called"]) == (1, [], ["10.77.0.1:9001"]), halted; out.wait(5); assert out.stdout.read() == "broke\n"
        assert own.stdout.readline() == "b':3\\r\\n'\n"; assert hear(talk("INCR", "n", s=s)) == b":4\r\n"; return "one broke"
    finally: [(p.kill(), p.wait()) for p in (out, own)]
def not_named(l):
    "somebody is connected at a port that nobody named: the machine is not halted at all, and the port is told"
    in_use(l); s = talk("INCR", "n"); hear(s); p = inside("first", "l = socket.create_server(('0.0.0.0', 22)); print('up', flush=True); c = l.accept(); time.sleep(60)"); other = socket.create_connection((WAS, 22))
    try: r = halt_as(1024, "halt", "--ports", "6379", "--for", "20"); assert r.returncode and r.stderr.strip().endswith("connections: 22"), r; at = time.time(); assert hear(talk("INCR", "n", s=s)) == b":2\r\n" and time.time() - at < .15; return r.stderr.strip()
    finally: p.kill(); p.wait(); other.close()
def crowd(l):
    "more clients are connected than the program that halts the machine may have files open, and it finds them all; and the packet rules for ten thousand of them go in"
    in_use(l); p = inside("first", "l = socket.create_server(('0.0.0.0', 6380), backlog=900); print('up', flush=True); all = [l.accept() for _ in range(900)]; print('in', flush=True); time.sleep(60)")
    try: cs = [socket.create_connection((WAS, 6380)) for _ in range(900)]; p.stdout.readline(); r = halt_as(64, "halt", "--ports", "6379,6380", "--for", "20"); assert r.returncode == 0, r; n = len(json.loads(r.stdout)["met"]); assert n == 900, n
    finally: p.kill(); p.wait()
    with open(l.met, "w") as f: f.writelines(f"{2000 + i} {WAS}:6379 10.77.0.1:{2000 + i} 7 7 1448 7\n" for i in range(10_000))
    sh("ip -n first route add default via 10.77.0.1")
    at = time.time(); r = halt_as(64, "mask", "--as", "10.77.0.50", "--own", WAS, "--gate", "10.77.0.50", "--met", l.met, "--open"); took = time.time() - at; assert r.returncode == 0 or "not permitted" in r.stderr, r.stderr; return f"{n} were found, and the rules for 10000 took {took:.2f} s"
def no_scales(l):
    "a client whose kernel shifts no windows sends and gets 300 KB after a gate has stepped in, in no more time than others"
    in_use(l); how = "/proc/sys/net/ipv4/tcp_window_scaling"; open(how, "w").write("0")
    try: s = talk("INCR", "n"); hear(s)
    finally: open(how, "w").write("1")
    halted = move_in(l); assert halted["met"][0].split()[3:5] == ["0", "0"], halted; s.settimeout(30); at = time.time(); talk("SET", "big", "x" * 300_000, s=s); hear(s); up = time.time() - at; talk("BIG", 300_000, s=s); got = 0
    while got < 300_010: got += len(s.recv(1 << 20))
    down = time.time() - at - up; assert max(up, down) < 1, (up, down); return f"{up:.2f} s up, {down:.2f} s down"
def firewalled(l):
    "the clients' host drops what its firewall finds invalid, as many do. Most clients are idle, one has just asked, and one has yet to take in most of a long answer: each is found all the same, and goes on"
    sh("iptables -A INPUT -m conntrack --ctstate INVALID -j DROP")
    try:
        in_use(l); asks, reads, *idle = all = [talk("INCR", "n") for _ in range(20)]; [hear(s) for s in all]; talk("BIG", 3_000_000, s=reads); time.sleep(.3); halted = move_in(l, lambda: talk("INCR", "n", s=asks)); assert len(halted["met"]) == 20, halted
        assert hear(asks) == b":21\r\n" and [hear(talk("INCR", "n", s=s)) for s in idle] == [b":%d\r\n" % n for n in range(22, 40)]; got = 0
        while got < 3_000_010: got += len(reads.recv(1 << 20))
        assert hear(talk("INCR", "n", s=reads)) == b":40\r\n"; return "20 of 20"
    finally: sh("iptables -D INPUT -m conntrack --ctstate INVALID -j DROP")
def round_the_end(l):
    "the numbers of both sides begin anew within the next bytes, or have just done so, with words on their way in both directions when a gate steps in: nobody misses one"
    in_use(l); l.machine.kill(); l.machine.wait(); cs, known = [], []; number = lambda n: struct.pack("I", n)
    for i, (out, back) in enumerate([(0xfffffffe, 0xfffffff0), (0xffffffff, 0x7ffffff8), (0x7ffffff0, 0xffffffff), (0, 0), (0x80000000, 0x80000000)]):
        # Both ends are put together by hand, as machine.py does it with those of a copy, since a kernel would choose the numbers itself.
        c = socket.socket(); c.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); c.setsockopt(6, 19, 1); c.bind(("10.77.0.1", 30000 + i))
        for queue, n in ((2, back), (1, out)): c.setsockopt(6, 20, queue); c.setsockopt(6, 21, number(n))
        c.connect((WAS, 6379)); c.setsockopt(6, 22, struct.pack("6I", 2, 1448, 3, 7 | 7 << 16, 4, 0)); w = list(struct.unpack("5I", c.getsockopt(6, 29, 20)))
        w[0], w[1], w[2], w[4] = out, 65535, 65535, out; c.setsockopt(6, 29, struct.pack("5I", *w)); c.setsockopt(6, 19, -1); c.settimeout(15); cs.append(c)
        known.append(dict(window=(back, 65535, 65535, 65535, back), me=(WAS, 6379), peer=("10.77.0.1", 30000 + i), snd=out, rcv=back, ws=7 | 7 << 4, opts=6, mss=1448, inb=b"", outb=b"", sent=b"", left=0, ended=False, quit=False, fin=False))
    with open(l.dir + "/made", "wb") as f: pickle.dump(({}, known, [], None, None, [], []), f)
    l.machine = l.start("--from", "made", n=9); [talk("LATER", "n", 300, s=c) for c in cs]; time.sleep(.1); move_in(l, lambda: ([talk("INCR", "m", s=c) for c in cs], time.sleep(.5))); got = []
    for c in cs:
        said = hear(c)
        got.append(said if said.count(b"\n") == 2 else said + hear(c))
    assert sorted(g[:4] for g in got) == sorted(g[4:] for g in got) == [b":%d\r\n" % n for n in range(1, 6)], got; return "five of five"
MET = dict(steps_in=MUCH, pause=MUCH, left=MUCH, older=MUCH, late=MUCH, let_go=MUCH, then_gate=MUCH, called_off=MUCH, half_in=MUCH, left_and_lost=MUCH, own_call=MUCH, not_named=MUCH, crowd=MUCH, no_scales=MUCH, firewalled=MUCH, round_the_end=MUCH)
