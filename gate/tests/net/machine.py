"""Stands in for a machine in tests without Virtax: a small Redis-like server whose memory and
connections can be saved while it runs, and started again from any save. SIGUSR1 saves to the file
named in ./save-as. The sockets are saved with TCP repair, unacknowledged bytes included."""
import os, pickle, random, select, signal, socket, struct, sys, time

T, MINE = socket.IPPROTO_TCP, (sys.argv[sys.argv.index("--at") + 1] if "--at" in sys.argv else "10.77.1.2", 6379)
SERVICE = ("10.77.1.1", 9001)
def opt(s, name, value): s.setsockopt(T, name, value)
def outq(s, what=0x5411):
    import fcntl; return struct.unpack("i", fcntl.ioctl(s, what, b"\0" * 4))[0]

def inq(s):
    import fcntl; return struct.unpack("i", fcntl.ioctl(s, 0x541b, b"\0" * 4))[0]

class Conn:
    def __init__(self, s): self.s, self.inb, self.outb, self.sent, self.ended, self.quit, self.fin, self.stream = s, b"", b"", b"", False, False, False, False; self.hirer = None
    def save(self, read=True):
        s = self.s
        try:
            while read and (d := s.recv(1 << 20)): self.inb += d
            self.ended = self.ended or read
        except BlockingIOError: pass
        opt(s, 19, 1)
        opt(s, 20, 2); snd = struct.unpack("I", s.getsockopt(T, 21, 4))[0]
        opt(s, 20, 1); before = -1
        while True:
            # What came in since the loop above is not in the save, so the save says it was not received.
            rcv, unread = struct.unpack("I", s.getsockopt(T, 21, 4))[0], inq(s)
            if (rcv, unread) == before: break
            before = rcv, unread
        rcv = (rcv - unread) & 0xffffffff
        # Without the window it was given, a kernel says nothing for the first three seconds.
        window = list(struct.unpack("5I", s.getsockopt(T, 29, 20)))
        for i in (0, 4): window[i] = min(window[i], rcv, key=lambda at: (at - rcv + (1 << 31)) & 0xffffffff)
        opt(s, 19, -1); s.setsockopt(1, 2, 1)
        info = s.getsockopt(T, socket.TCP_INFO, 24); left = min(max(outq(s) - self.fin, 0), len(self.sent)); snd = (snd - self.fin) & 0xffffffff
        # An end that was sent is sent again by the copy, whatever room there is now.
        if self.fin and not outq(s, 0x894b): window[1] = max(window[1], left + 1)
        # What the kernel has not sent for the first time yet is the program's again. Its place is after all that was sent.
        waits = min(max(outq(s, 0x894b) - self.fin, 0), left); cut = len(self.sent) - waits; sent, wait = self.sent[:cut], self.sent[cut:]; snd = (snd - waits) & 0xffffffff; left -= waits
        return dict(window=window, me=s.getsockname(), peer=s.getpeername(), snd=snd, rcv=rcv, ws=info[6], opts=info[5], mss=struct.unpack("I", info[16:20])[0],
                    inb=self.inb, outb=wait + self.outb, sent=sent, left=left, ended=self.ended, quit=self.quit, fin=self.fin and not wait)
    @staticmethod
    def load(d):
        s = socket.socket(); s.setsockopt(1, 2, 1); opt(s, 19, 1); s.bind(d["me"])
        opt(s, 20, 2); opt(s, 21, struct.pack("I", (d["snd"] - d["left"]) & 0xffffffff))
        opt(s, 20, 1); opt(s, 21, struct.pack("I", d["rcv"]))
        s.connect(d["peer"])
        o = struct.pack("II", 2, d["mss"])
        if d["opts"] & 4: o += struct.pack("II", 3, (d["ws"] & 15) | (d["ws"] >> 4) << 16)
        if d["opts"] & 2: o += struct.pack("II", 4, 0)
        opt(s, 22, o)
        opt(s, 29, struct.pack("5I", *d["window"]))
        if d["left"]: opt(s, 20, 2); s.sendall(d["sent"][-d["left"]:])
        opt(s, 19, 0); s.setsockopt(1, 2, 1); s.setblocking(False)
        c = Conn(s); c.inb, c.outb, c.sent, c.ended, c.quit, c.fin = d["inb"], d["outb"], d["sent"], d["ended"], d["quit"], d["fin"]
        if c.fin: s.shutdown(1)
        return c

data, conns, payers, later, first, service, doom = {}, [], [], [], [], None, None
odd = "--odd" in sys.argv
# Like a server with a thread for each client: which of two requests is served first is chance.
shuffle = "--shuffle" in sys.argv
def parse(b):
    if not b.startswith(b"*"): return None, b
    parts, i = [], b.find(b"\r\n")
    if i < 0: return None, b
    n, at = int(b[1:i]), i + 2
    for _ in range(n):
        i = b.find(b"\r\n", at)
        if i < 0: return None, b
        k = int(b[at + 1:i]); at = i + 2 + k + 2
        if len(b) < at: return None, b
        parts.append(b[at - k - 2:at - 2].decode())
    return parts, b[at:]
def bulk(x): return b"$%d\r\n%s\r\n" % (len(x), x.encode())
def handle(c, w):
    global service, doom
    op, k = w[0].upper(), w[1] if len(w) > 1 else None
    if op == "INCR": data[k] = data.get(k, 0) + (2 if odd and data.get(k, 0) > 50 else 1); return b":%d\r\n" % data[k]
    if op == "RPUSH": data.setdefault(k, []).append(w[2]); return b":%d\r\n" % len(data[k])
    if op == "LRANGE": v = data.get(k, [])[int(w[2]):]; return b"*%d\r\n" % len(v) + b"".join(map(bulk, v))
    if op == "SET": data[k] = w[2]; return b"+OK\r\n"
    if op == "GET": return bulk(str(data[k])) if k in data else b"$-1\r\n"
    if op == "BIG": return bulk("x" * int(k))
    if op == "DATE": return bulk("200 OK\r\nDate: " + time.strftime("%a, %d %b %Y %H:%M:%S GMT", time.gmtime()) + "\r\nLength: 0")
    if op == "RANDOM": return bulk(os.urandom(8).hex())
    if op == "TOKEN": v = os.urandom(8).hex(); data.setdefault(k, []).append(v); return bulk(v)
    if op in ("PAY", "ORDER"):
        if op == "ORDER": k = os.urandom(8).hex()
        if service is None or service.ended:
            s = socket.create_connection(SERVICE); s.setblocking(False); service = Conn(s); conns.append(service)
        payers.append(c); service.outb += f"charge {k}\n".encode(); return b""
    # Like most programs: one call for one request.
    if op == "HIRE": later.append((time.time() + int(w[2]) / 1000, c, ["HIRED", k])); return b""
    if op == "HIRED": s = socket.create_connection(SERVICE); s.setblocking(False); h = Conn(s); h.hirer = c; conns.append(h); h.outb = f"charge {k}\n".encode(); return b""
    if op == "BOOM": os._exit(1)
    if op == "DOOM": doom = time.time() + int(k) / 1000; return b""
    if op == "SLEEP": time.sleep(int(k) / 1000); return b"+OK\r\n"
    if op == "NOTE": data[k] = data.get(k, 0) + 1; return b""
    if op == "NEVER": return b""
    # Like a server with a thread for each request: the slower one gets the later number.
    if op == "LATER": later.append((time.time() + int(w[2]) / 1000, c, ["INCR", k])); return b""
    # The same for an answer that no copy could say again, and that is not always as long.
    if op == "DRAW": later.append((time.time() + int(w[2]) / 1000, c, ["DRAWN", k])); return b""
    if op == "CALL": later.append((time.time() + int(w[2]) / 1000, c, ["ORDER", k])); return b""
    if op == "DRAWN": v = os.urandom(random.randrange(4, 12)).hex(); data.setdefault(k, []).append(v); return bulk(v)
    if op == "MUTE":
        if service is None: s = socket.create_connection(SERVICE); s.setblocking(False); service = Conn(s); conns.append(service)
        service.outb += b"mute\n"; return b"+OK\r\n"
    if op == "LAST": data[k] = 10 if odd else 1; c.outb += str(data[k]).encode(); return None
    if op == "FLOOD":
        if service is None: s = socket.create_connection(SERVICE); s.setblocking(False); service = Conn(s); conns.append(service)
        service.outb += b"flood\n"; return b"+OK\r\n"
    if op == "LINES": return b"".join(b"%015d\n" % i for i in range(int(k)))
    if op == "HANGUPS":
        for _ in range(int(k)):
            s = socket.create_connection(SERVICE); s.setsockopt(1, 13, struct.pack("ii", 1, 0)); s.close()
        return b"+OK\r\n"
    # Like a server that learns only from a failed write that nobody listens any more.
    if op == "STREAM": c.stream = True; return b"+OK\r\n"
    if op == "PART":
        s = socket.create_connection(SERVICE); s.settimeout(5); got = b""
        try:
            s.sendall(b"part\n")
            while (d := s.recv(100)): got += d
            how = "end"
        except OSError as e: how = type(e).__name__
        s.close(); return b"+%s after %d\r\n" % (how.encode(), len(got))
    if op == "CONNS": return b":%d\r\n" % len(conns)
    if op == "QUIT": c.outb += b"+OK\r\n"; return None
    return b"-ERR\r\n"
def gone(c, e): print("dropped", c.s, e, file=sys.stderr, flush=True); c.s.close(); conns.remove(c); c.outb, payers[:] = b"", [p if p is not c else Conn(None) for p in payers]
def save(first=(), read=True):
    name = open("save-as").read().strip()
    # A machine's memory holds those as well that its kernel let in and the program has not seen yet.
    while select.select([l], [], [], 0)[0]: s, _ = l.accept(); s.setblocking(False); conns.append(Conn(s))
    saved = []
    for c in list(conns):
        try: saved.append(c.save(read))
        except OSError as e: gone(c, e)
    pickle.dump((data, saved, [conns.index(c) for c in payers], conns.index(service) if service in conns else None, doom and doom - time.time(), [(at - time.time(), conns.index(c) if c in conns else None, k) for at, c, k in later], [conns.index(c) for c in first if c in conns], {conns.index(c): conns.index(c.hirer) for c in conns if c.hirer in conns}), open(name + ".part", "wb"))
    os.rename(name + ".part", name)
want = []
signal.signal(signal.SIGUSR1, lambda *_: want.append(1))
# Somebody inside changes a value, and no request tells of it.
signal.signal(signal.SIGUSR2, lambda *_: data.update([open("meddle").read().split(" ", 1)]))
# A program beside it, with a port of its own. SIGHUP kills it: its connections end, and nothing listens there any more.
# With "stuck" it takes nobody in, until its kernel has no room for another one.
side, hangs = None, []
signal.signal(signal.SIGHUP, lambda *_: hangs.append(1))
if "--from" in sys.argv:
    data, saved, p, i, left, late, first, *hired = pickle.load(open(sys.argv[sys.argv.index("--from") + 1], "rb"))
    # All that was sent and not acknowledged has to fit into the new sockets at once.
    room = "/proc/sys/net/ipv4/tcp_wmem"; usual = open(room).read(); open(room, "w").write("4096 8388608 8388608"); conns = [Conn.load(d) for d in saved]; open(room, "w").write(usual); payers = [conns[j] for j in p]; service = conns[i] if i is not None else None; doom = left and time.time() + left; later = [(time.time() + at, conns[j] if j is not None else Conn(None), k) for at, j, k in late]
    for i, j in hired[0].items() if hired else (): conns[i].hirer = conns[j]
l = socket.socket(); l.setsockopt(1, 2, 1); l.bind(MINE); l.listen(int(sys.argv[sys.argv.index("--backlog") + 1]) if "--backlog" in sys.argv else 5 if "--one-by-one" in sys.argv else 100)
if "--side" in sys.argv: stuck = "--stuck" in sys.argv; side = socket.socket(); side.setsockopt(1, 2, 1); side.bind((MINE[0], 6380)); side.listen(0 if stuck else 100); side.setblocking(False)
open("up", "w").close()
while "--one-by-one" in sys.argv:
    s, _ = l.accept(); b, q = b"", None
    while q is None and (d := s.recv(65536)): q, b = parse(b + d)
    if q: time.sleep(.005); s.sendall(handle(None, q))
    s.close()
l.setblocking(False)
# Like Redis: whose turn it is comes from Linux, in the order in which Linux has them on its list.
if "--epoll" in sys.argv:
    ep, known = select.epoll(), {l.fileno(): None}; ep.register(l, select.EPOLLIN)
    def know():
        for c in conns:
            if known.get(c.s.fileno()) is not c: known[c.s.fileno()] = c; ep.register(c.s, select.EPOLLIN)
    know(); turn = [conns[j] for j in first]
    while True:
        for c in turn or [known[n] for n, _ in ep.poll(.005)]:
            if c is None: s, _ = l.accept(); s.setblocking(False); conns.append(Conn(s)); know(); continue
            try:
                if not turn: d = c.s.recv(65536); c.inb += d; c.ended = not d
                while (q := parse(c.inb))[0]: c.inb = q[1]; c.outb += handle(c, q[0])
                while c.outb: select.select([], [c.s], []); n = c.s.send(c.outb); c.sent = (c.sent + c.outb[:n])[-(4 << 20):]; c.outb = c.outb[n:]
            except OSError: c.ended = True
            if c.ended: conns.remove(c); del known[c.s.fileno()]; c.s.close()
        turn = []
        if want:
            # Who is next is in a machine's memory as well. And this one may not notice that it is saved: whoever
            # speaks meanwhile keeps its place, and is not in the save.
            want.clear(); turn = [c for c in (known[n] for n, _ in ep.poll(0)) if c]
            for c in turn: d = c.s.recv(65536); c.inb += d; c.ended = not d
            save(turn, read=False); know()
while True:
    if want: want.clear(); save()
    if hangs and side:
        side.close(); side = None
        for c in [c for c in conns if c.s.getsockname()[1] == 6380]: conns.remove(c); c.s.close()
    if doom and time.time() > doom: os._exit(1)
    for x in sorted((x for x in later if x[0] <= time.time()), key=lambda x: x[0]): later.remove(x); x[1].outb += handle(x[1], x[2])
    r, w, _ = select.select([l] + [side] * bool(side and not stuck) + [c.s for c in conns if not c.ended], [c.s for c in conns if c.outb and not c.stream], [], 0 if any(c.inb.startswith(b"*") for c in conns if c is not service) else .0005 if shuffle and later else .005 if later or any(c.stream for c in conns) else .05)
    for c in conns: c.outb = c.outb or b"tick\r\n" * c.stream
    for l_ in [x for x in (l, side) if x in r]: s, _ = l_.accept(); s.setblocking(False); conns.append(Conn(s))
    for c in list(conns):
        try:
            if c.s in r:
                d = c.s.recv(65536); c.inb += d; c.ended = not d
            if c is service:
                while b"\n" in c.inb:
                    line, c.inb = c.inb.split(b"\n", 1); payers.pop(0).outb += b"+" + line + b"\r\n"
            elif c.hirer:
                if b"\n" in c.inb: c.hirer.outb += b"+" + c.inb.replace(b"\n", b"\r\n"); c.inb = b""; c.quit = True
            else:
                while True:
                    q, c.inb = parse(c.inb)
                    if q is None: break
                    if shuffle: later.append((time.time() + random.random() / 500, c, q)); continue
                    a = handle(c, q)
                    if a is None: c.quit = True; break
                    c.outb += a
            if c.outb:
                n = c.s.send(c.outb); c.sent = (c.sent + c.outb[:n])[-(4 << 20):]; c.outb = c.outb[n:]
            if c.quit and not c.outb and not c.fin: c.s.shutdown(1); c.fin = True
            # A machine's memory also holds what its kernel still has to do for a program that is done: until the other
            # side has all of it, and has said its last word too.
            if c.ended and (c.fin or not c.stream and not c.outb and c not in payers and not any(x[1] is c for x in later)) and not outq(c.s):
                c.s.close(); conns.remove(c)
        except BlockingIOError: pass
        except OSError as e: gone(c, e)
