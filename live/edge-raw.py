"""Takes over a TCP connection it never had: reads frames as they come, and answers with frames of its own."""
import json, socket, struct, subprocess, sys, time

port, first, me = int(sys.argv[1]), json.loads(sys.argv[2]), sys.argv[3]
subprocess.run("ip addr flush dev eth0", shell=True)
line = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(0x0800)); line.bind(("eth0", 0))

def total(b):
    b += b"\0" * (len(b) % 2); n = sum(struct.unpack(f"!{len(b)//2}H", b))
    while n >> 16: n = (n & 0xffff) + (n >> 16)
    return ~n & 0xffff

def send(eth, src, dst, sport, dport, seq, ack, data):
    tcp = struct.pack("!HHIIBBHHH", sport, dport, seq, ack, 5 << 4, 0x18, 65000, 0, 0) + data
    tcp = tcp[:16] + struct.pack("!H", total(src + dst + struct.pack("!BBH", 0, 6, len(tcp)) + tcp)) + tcp[18:]
    ip = struct.pack("!BBHHHBBH4s4s", 0x45, 0, 20 + len(tcp), 7, 0x4000, 64, 6, 0, src, dst)
    ip = ip[:10] + struct.pack("!H", total(ip)) + ip[12:]
    line.send(eth + b"\x08\x00" + ip + tcp)

print("ready", time.time(), flush=True)
mine = bytes.fromhex(open("/sys/class/net/eth0/address").read().strip().replace(":", ""))
end, line_up = time.time() + 20, time.time() + 6
line.settimeout(0.5)
while time.time() < end:
    if first and time.time() > line_up:
        send(bytes.fromhex(first["gw"]) + mine, socket.inet_aton(me), socket.inet_aton(first["ip"]), port, first["port"], first["seq"], first["ack"], b"B unasked\n")
        print("sent unasked", time.time(), flush=True); first = None
    try: f = line.recv(4096)
    except TimeoutError: continue
    ip = f[14:]; h = (ip[0] & 15) * 4
    if ip[9] != 6: continue
    t = ip[h:struct.unpack("!H", ip[2:4])[0]]; sport, dport, seq, ack = struct.unpack("!HHII", t[:12])
    if dport != port: continue
    data = t[(t[12] >> 4) * 4:]
    print("got", time.time(), socket.inet_ntoa(ip[12:16]), sport, "seq", seq, "ack", ack, "flags", t[13], data, flush=True)
    if data.strip(b"\0"): send(f[6:12] + f[:6], ip[16:20], ip[12:16], dport, sport, ack, (seq + len(data)) & 0xffffffff, b"B " + data)
