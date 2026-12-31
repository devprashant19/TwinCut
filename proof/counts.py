#!/usr/bin/env python3
"""Clients of several kinds of server, each over one connection for as long as it lasts. All of them do the same: they
have a number of their own counted up, again and again, and every answer has to be the next number. One that is lost,
or done twice, shows at once. In the end the server is asked for the sum.

    counts.py redis HOST:PORT --clients 4 --seconds 20

The protocols are spoken here and not by a library, which might connect again without a word about it.
"""
import argparse, base64, hashlib, hmac, http.client, json, os, socket, ssl, struct, threading, time


class Line:
    """A connection, and what came in on it."""
    def __init__(self, at, tls=False):
        self.s = socket.create_connection(at, timeout=120)
        self.s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        if tls:
            context = ssl.create_default_context(); context.check_hostname = False; context.verify_mode = ssl.CERT_NONE
            self.s = context.wrap_socket(self.s)
        self.f = self.s.makefile("rb")
    def exactly(self, n):
        got = self.f.read(n)
        if len(got) < n: raise ConnectionError("the connection ended")
        return got
    def line(self):
        got = self.f.readline()
        if not got.endswith(b"\n"): raise ConnectionError("the connection ended")
        return got.rstrip(b"\r\n")


class Redis(Line):
    tls = False
    def __init__(self, at): super().__init__(at, self.tls)
    def ask(self, *q):
        q = [str(x).encode() for x in q]
        self.s.sendall(b"*%d\r\n" % len(q) + b"".join(b"$%d\r\n%s\r\n" % (len(x), x) for x in q))
        kind = self.line()
        if kind[:1] == b"-": raise ValueError(kind.decode())
        if kind[:1] == b"$": return None if kind == b"$-1" else self.exactly(int(kind[1:]) + 2)[:-2]
        return kind[1:]
    def up(self, key): return int(self.ask("INCR", key))
    def read(self, key): return int(self.ask("GET", key) or 0)

class RedisTls(Redis): tls = True


class Memcached(Line):
    def up(self, key):
        self.s.sendall(f"incr {key} 1\r\n".encode()); said = self.line()
        if said != b"NOT_FOUND": return int(said)
        self.s.sendall(f"add {key} 0 0 1\r\n1\r\n".encode()); assert self.line() == b"STORED"
        return 1
    def read(self, key):
        self.s.sendall(f"get {key}\r\n".encode())
        if self.line() == b"END": return 0
        n = int(self.line()); assert self.line() == b"END"
        return n


class Postgres(Line):
    # The time and a random number are in each answer.
    count = "insert into counts values ('{}', 1, gen_random_uuid(), clock_timestamp()) on conflict (k) do update set n = counts.n + 1, id = excluded.id, at = excluded.at returning n, id, at"
    def __init__(self, at):
        super().__init__(at)
        self.said = b"user\0postgres\0database\0postgres\0\0"
        self.s.sendall(struct.pack("!II", len(self.said) + 8, 196608) + self.said); self.login()
    def send(self, kind, body): self.s.sendall(kind + struct.pack("!I", len(body) + 4) + body)
    def hear(self):
        kind, n = struct.unpack("!cI", self.exactly(5)); body = self.exactly(n - 4)
        if kind == b"E": raise ValueError(body.decode(errors="replace"))
        return kind, body
    def login(self):
        password, nonce = os.environ.get("PASSWORD", "").encode(), base64.b64encode(os.urandom(18)).decode()
        first = f"n=,r={nonce}"
        while True:
            kind, body = self.hear()
            if kind == b"Z": return
            if kind != b"R": continue
            what, rest = struct.unpack("!I", body[:4])[0], body[4:]
            if what == 10:
                said = f"n,,{first}".encode(); self.send(b"p", b"SCRAM-SHA-256\0" + struct.pack("!I", len(said)) + said)
            elif what == 11:
                known = dict(part.split("=", 1) for part in rest.decode().split(","))
                salted = hashlib.pbkdf2_hmac("sha256", password, base64.b64decode(known["s"]), int(known["i"]))
                mac = lambda key, text: hmac.new(key, text, "sha256").digest()
                last = f"c=biws,r={known['r']}"; text = f"{first},{rest.decode()},{last}".encode(); key = mac(salted, b"Client Key")
                proof = bytes(a ^ b for a, b in zip(key, mac(hashlib.sha256(key).digest(), text)))
                self.send(b"p", f"{last},p={base64.b64encode(proof).decode()}".encode())
            elif what not in (0, 12): raise ValueError(f"another way to log in: {what}")
    def ask(self, text):
        self.send(b"Q", text.encode() + b"\0"); row = None
        while True:
            kind, body = self.hear()
            if kind == b"Z": return row
            if kind == b"D":
                n = struct.unpack("!i", body[2:6])[0]; row = body[6:6 + n].decode()
    def prepare(self): self.ask("create table if not exists counts (k text primary key, n bigint, id uuid, at timestamptz)")
    def up(self, key): return int(self.ask(self.count.format(key)))
    def read(self, key): return int(self.ask(f"select coalesce(sum(n), 0) from counts where k = '{key}'"))


class MySql(Line):
    def __init__(self, at):
        super().__init__(at); hello = self.packet()
        if hello[0] == 255: raise ValueError(hello[3:].decode(errors="replace"))
        # Protocol 4.1, plain answers, a plugin for the password, and there is none.
        flags = 0x1 | 0x200 | 0x8000 | 0x2000 | 0x80000 | 0x8
        self.put(struct.pack("<IIB23x", flags, 1 << 24, 45) + b"root\0" + b"\0" + b"test\0" + b"mysql_native_password\0", 1)
        while (said := self.packet())[0] != 0:
            if said[0] == 255: raise ValueError(said[3:].decode(errors="replace"))
            if said[0] == 254: self.put(b"", self.n + 1)
    def packet(self):
        head = self.exactly(4); self.n = head[3]
        return self.exactly(int.from_bytes(head[:3], "little"))
    def put(self, body, n): self.s.sendall(len(body).to_bytes(3, "little") + bytes([n]) + body)
    def ask(self, text):
        self.put(b"\3" + text.encode(), 0); first = self.packet()
        if first[0] == 255: raise ValueError(first[3:].decode(errors="replace"))
        if first[0] == 0: return None
        ends = 0; row = None
        while ends < 2:
            p = self.packet()
            if p[0] == 254 and len(p) < 9: ends += 1
            elif ends == 1: row = p[1:1 + p[0]].decode()
        return row
    def prepare(self): self.ask("create table if not exists counts (k varchar(20) primary key, n bigint, id char(36), at datetime(6)) engine=innodb")
    def up(self, key):
        self.ask(f"insert into counts values ('{key}', last_insert_id(1), uuid(), now(6)) on duplicate key update n = last_insert_id(n + 1), id = uuid(), at = now(6)")
        return int(self.ask(f"select n from counts where k = '{key}'"))
    def read(self, key): return int(self.ask(f"select coalesce(sum(n), 0) from counts where k = '{key}'"))


class Mongo(Line):
    def __init__(self, at): super().__init__(at); self.n = 0
    def bson(self, d):
        out = b""
        for k, v in d.items():
            name = k.encode() + b"\0"
            if isinstance(v, bool): out += b"\x08" + name + bytes([v])
            elif isinstance(v, int): out += b"\x10" + name + struct.pack("<i", v)
            elif isinstance(v, str): out += b"\x02" + name + struct.pack("<i", len(v) + 1) + v.encode() + b"\0"
            else: out += b"\x03" + name + self.bson(v)
        return struct.pack("<i", len(out) + 5) + out + b"\0"
    def number(self, doc, name):
        # The first number that is called so, whatever is around it.
        for kind, form in ((b"\x10", "<i"), (b"\x12", "<q"), (b"\x01", "<d")):
            i = doc.find(kind + name.encode() + b"\0")
            if i >= 0: return int(struct.unpack_from(form, doc, i + len(name) + 2)[0])
        return None
    def ask(self, **q):
        self.n += 1; body = struct.pack("<IB", 0, 0) + self.bson({**q, "$db": "test"})
        self.s.sendall(struct.pack("<iiii", 16 + len(body), self.n, 0, 2013) + body)
        size, _, to, _ = struct.unpack("<iiii", self.exactly(16)); doc = self.exactly(size - 16); assert to == self.n
        if self.number(doc, "ok") != 1: raise ValueError(repr(doc[:200]))
        return doc
    def up(self, key): return self.number(self.ask(findAndModify="counts", query={"_id": key}, update={"$inc": {"n": 1}}, upsert=True, new=True).split(b"\3value\0")[1], "n")
    def read(self, key): return self.number(self.ask(find="counts", filter={"_id": key}, limit=1, singleBatch=True), "n") or 0


class Http:
    def __init__(self, at): self.c = http.client.HTTPConnection(*at, timeout=120); self.c.connect(); self.c.auto_open = 0
    def ask(self, how, key):
        self.c.request(how, f"/{key}"); r = self.c.getresponse(); return json.loads(r.read())["n"]
    def up(self, key): return self.ask("POST", key)
    def read(self, key): return self.ask("GET", key)


KINDS = dict(redis=Redis, redis_tls=RedisTls, memcached=Memcached, postgres=Postgres, mysql=MySql, mongo=Mongo, http=Http)

def client(kind, at, i, until, rate, told):
    key, n, mine = f"c{i}", 0, dict(answers=0, wrong=[], broken=None, longest_ms=0.0); told[i] = mine
    try:
        c = kind(at)
        while time.monotonic() < until:
            asked = time.monotonic(); said = c.up(key); took = time.monotonic() - asked
            mine["longest_ms"] = max(mine["longest_ms"], took * 1000); n += 1; mine["answers"] += 1
            if said != n: mine["wrong"].append([n, said]); n = said
            time.sleep(max(0, 1 / rate - took) if rate else 0)
    except (OSError, ConnectionError, ValueError, AssertionError, http.client.HTTPException) as e: mine["broken"] = f"after {mine['answers']} answers: {type(e).__name__}: {e}"

def main():
    p = argparse.ArgumentParser(); p.add_argument("kind", choices=KINDS); p.add_argument("at"); p.add_argument("--clients", type=int, default=4); p.add_argument("--seconds", type=float, default=20); p.add_argument("--rate", type=float, default=100); p.add_argument("--wait", type=float, default=0, help="only wait until it answers, so many seconds at most")
    a = p.parse_args(); host, port = a.at.split(":"); at, kind, told = (host, int(port)), KINDS[a.kind], {}
    end = time.monotonic() + max(a.wait, 1)
    while True:
        try:
            first = kind(at); getattr(first, "prepare", lambda: None)(); first.read("c0"); break
        except (OSError, ConnectionError, ValueError, AssertionError, http.client.HTTPException):
            if time.monotonic() > end: raise
            time.sleep(.2)
    if a.wait: return print("up")
    until = time.monotonic() + a.seconds
    threads = [threading.Thread(target=client, args=(kind, at, i, until, a.rate, told)) for i in range(a.clients)]
    [t.start() for t in threads]; [t.join() for t in threads]
    # The last word: what is there now, asked on the connection that was opened before all others.
    there = {f"c{i}": first.read(f"c{i}") for i in range(a.clients)}
    count = {f"c{i}": told[i]["answers"] for i in range(a.clients)}
    all_ = lambda f: [x for x in map(f, told.values()) if x]
    print(json.dumps(dict(answers=sum(count.values()), broken=all_(lambda m: m["broken"]), wrong=sum(all_(lambda m: m["wrong"][:3]), []), there=there == count, longest_wait_s=round(max(m["longest_ms"] for m in told.values()) / 1000, 3))))

if __name__ == "__main__": main()
