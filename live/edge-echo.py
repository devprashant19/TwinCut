"""Answers each line, and says where each of its connections is."""
import json, socket, subprocess, sys, threading, time
def serve(c, peer):
    talk = c.makefile("rwb")
    for l in talk:
        talk.write(b"A " + l); talk.flush(); time.sleep(0.2)
        c.setsockopt(socket.IPPROTO_TCP, 19, 1)
        at = {}
        for name, n in (("ack", 1), ("seq", 2)):
            c.setsockopt(socket.IPPROTO_TCP, 20, n); at[name] = c.getsockopt(socket.IPPROTO_TCP, 21) & 0xffffffff
        c.setsockopt(socket.IPPROTO_TCP, 19, -1)
        gw = open("/proc/net/arp").read().split("\n")[1].split()[3].replace(":", "")
        print(json.dumps({"ip": peer[0], "port": peer[1], "gw": gw, **at}), flush=True)
s = socket.create_server(("", int(sys.argv[1])))
while True: threading.Thread(target=serve, args=s.accept(), daemon=True).start()
