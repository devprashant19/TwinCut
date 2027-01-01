#!/usr/bin/env python3
"""Somebody in the same network who wants the log of a gate, and does not have its key.

Calls the gate's mirror again and again: asks for the log as it was done before there was a key, proves to have another
key, and says nothing at all. Prints how often each of these was turned away, and how often one was told something.

    stranger.py HOST:PORT --seconds 4
"""
import argparse, collections, hashlib, hmac, json, os, socket, struct, threading, time

p = argparse.ArgumentParser()
p.add_argument("mirror"); p.add_argument("--seconds", type=float, default=4)
a = p.parse_args()
host, port = a.mirror.rsplit(":", 1)
TAKE_OVER = struct.pack("<5Q", 2, 0, 0, 0, 0)
turned_away, other = collections.Counter(old_greeting=0, wrong_key=0, said_nothing=0), collections.Counter(told=0, not_there=0)

def old_greeting(s):
    s.sendall(b"1tucniwt" + TAKE_OVER)

def wrong_key(s):
    key, ours, first = os.urandom(32), os.urandom(32), b""
    s.sendall(b"twincut2" + ours)
    # What the mirror thought of, and its own proof. Everybody hears that.
    while len(first) < 64:
        d = s.recv(64 - len(first))
        if not d: raise ConnectionError("it hung up before it had greeted")
        first += d
    about = socket.inet_aton(s.getpeername()[0]) + struct.pack(">H", int(port)) + ours + first[:32]
    prove = lambda key, *what: hmac.new(key, b"".join(what), hashlib.sha256).digest()
    long = struct.pack("<I", len(TAKE_OVER))
    s.sendall(prove(key, b"this is the gate", about) + long + TAKE_OVER + prove(prove(key, b"what the gate says", about), bytes(8), long, TAKE_OVER))

def said_nothing(s):
    pass

def call(how):
    while time.time() < end:
        try:
            with socket.create_connection((host, int(port)), timeout=5) as s:
                how(s)
                try: said = s.recv(1)
                except ConnectionResetError: said = b""
            if said: other["told"] += 1
            else: turned_away[how.__name__] += 1
        except OSError: other["not_there"] += 1
        time.sleep(.02)

end = time.time() + a.seconds
threads = [threading.Thread(target=call, args=(how,)) for how in (old_greeting, wrong_key, said_nothing)]
for t in threads: t.start()
for t in threads: t.join()
print(json.dumps({**turned_away, **other}))
