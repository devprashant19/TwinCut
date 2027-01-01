#!/usr/bin/env python3
"""A small server with a thread for each client: chance says which of two requests is served first.

    server.py [PORT]

It speaks as much of Redis as clients.py asks for, and holds everything in memory.
"""
import random, socketserver, sys, threading, time

data, lock = {}, threading.Lock()

def answer(op, key, *rest):
    text = lambda x: b"$%d\r\n%s\r\n" % (len(x), x.encode())
    if op == "INCR": data[key] = data.get(key, 0) + 1; return b":%d\r\n" % data[key]
    if op == "RPUSH": data.setdefault(key, []).append(rest[0]); return b":%d\r\n" % len(data[key])
    if op == "SET": data[key] = rest[0]; return b"+OK\r\n"
    if op == "GET": return text(str(data[key])) if key in data else b"$-1\r\n"
    if op == "LRANGE": items = data.get(key, [])[int(rest[0]):]; return b"*%d\r\n" % len(items) + b"".join(map(text, items))
    return b"-ERR\r\n"

class Client(socketserver.StreamRequestHandler):
    def handle(self):
        while head := self.rfile.readline():
            words = [self.rfile.read(int(self.rfile.readline()[1:]) + 2)[:-2].decode() for _ in range(int(head[1:]))]
            # Some requests take longer than others, and the ones that wait do not know of each other.
            time.sleep(random.random() / 500)
            with lock: said = answer(*words)
            self.wfile.write(said)

class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = daemon_threads = True
    request_queue_size = 100

if __name__ == "__main__":
    with Server(("", int(sys.argv[1]) if sys.argv[1:] else 6379), Client) as s:
        print(s.server_address[1], flush=True)
        s.serve_forever()
