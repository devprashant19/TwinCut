#!/usr/bin/env python3
"""Finds a way between servers that nobody can reach from outside, such as the runners of GitHub.

Each one asks public STUN servers at which addresses its UDP port is seen, and writes them on its card. Once it
has the cards of the others, all send to each other at once: each firewall takes what comes in for the answer to
what went out. WireGuard gets the same port afterwards. What it needs is printed: for each server, its name and
the address at which it answered.

That takes a firewall that shows a port to everybody under one number. Some give it a new number for each
destination, which nobody else can know. The card says so ("steady": false), and such a server is of no use here.

    link.py --me 1 --card mine.json --cards DIRECTORY --others 3
"""
import argparse, glob, json, os, secrets, socket, struct, sys, time

STUN = [("stun.l.google.com", 19302), ("stun.cloudflare.com", 3478)]
MAGIC = 0x2112A442

p = argparse.ArgumentParser()
p.add_argument("--me", required=True); p.add_argument("--port", type=int, default=51820)
p.add_argument("--card", required=True, help="gets the addresses of this server"); p.add_argument("--cards", required=True, help="where the others' cards come in, as NAME.json"); p.add_argument("--others", type=int, required=True, help="how many there will be")
p.add_argument("--patience", type=float, default=420); p.add_argument("--stun", nargs="+", help="HOST:PORT")
a = p.parse_args()

def address(text):
    host, port = text.rsplit(":", 1)
    return host, int(port)

def question():
    return struct.pack("!HHI", 1, 0, MAGIC) + secrets.token_bytes(12)

def seen_at(answer):
    """The address in a STUN server's answer, or None if it is something else."""
    if len(answer) < 20 or struct.unpack("!HHI", answer[:8])[::2] != (0x0101, MAGIC): return None
    at = 20
    while at + 4 <= len(answer):
        kind, length = struct.unpack("!HH", answer[at:at + 4])
        if kind == 0x0020 and answer[at + 5] == 1:
            port, ip = struct.unpack("!HI", answer[at + 6:at + 12])
            return f"{socket.inet_ntoa(struct.pack('!I', ip ^ MAGIC))}:{port ^ MAGIC >> 16}"
        at += 4 + (length + 3 & ~3)

def inside():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.connect(("1.1.1.1", 53))
        return s.getsockname()[0]

def receive(s, until):
    """What comes in until then, one packet after the other."""
    while time.monotonic() < until:
        # Nothing may come for a while, and an earlier packet may have been turned away.
        try: yield s.recvfrom(2048)
        except OSError: pass

def send(s, data, to):
    try: s.sendto(data, to)
    except OSError: pass  # No such network here.

s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind(("", a.port)); s.settimeout(.05)
servers = [(socket.gethostbyname(host), port) for host, port in (map(address, a.stun) if a.stun else STUN)]
outside = {}
for _ in range(10):
    for server in servers: send(s, question(), server)
    for data, at in receive(s, time.monotonic() + .5):
        if seen_at(data): outside[at] = seen_at(data)
        if len(outside) == len(servers): break
    if len(outside) == len(servers): break
if not outside: sys.exit("no STUN server answers")
seen = sorted(set(outside.values()))
card = {**json.load(open(a.card)), "doors": [*seen, f"{inside()}:{a.port}"], "steady": len(seen) == 1 and len(outside) == len(servers)}
with open(a.card + ".new", "w") as f: json.dump(card, f)
os.rename(a.card + ".new", a.card)

cards, way, met = {}, {}, set()
end, asked, done = time.monotonic() + a.patience, 0, None
# The others may need a little longer to hear that this one heard them.
while done is None or time.monotonic() < done + 3:
    now = time.monotonic()
    if now > end: sys.exit(f"{len(met)} of {a.others} were met. Cards came from {', '.join(cards) or 'nobody'}, packets from {', '.join(way) or 'nobody'}")
    for file in glob.glob(f"{a.cards}/*.json"): cards.setdefault(os.path.basename(file)[:-5], json.load(open(file)))
    for name in cards:
        for door in [way[name]] if name in way else cards[name]["doors"]:
            send(s, f"link {a.me} {int(name in way)}".encode(), address(door))
    # A door that nothing goes through is closed after a while.
    if now > asked + 10:
        send(s, question(), servers[0]); asked = now
    for data, at in receive(s, now + .3):
        words = data.decode(errors="replace").split()
        if len(words) != 3 or words[0] != "link" or words[1] not in cards: continue
        way.setdefault(words[1], f"{at[0]}:{at[1]}")
        if words[2] == "1": met.add(words[1])
    if done is None and len(met) == a.others: done = time.monotonic()
for name in way: print(name, way[name])
