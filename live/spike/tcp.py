import socket, struct, time, select
REPAIR,QUEUE,QSEQ,OPTS,TSTAMP=19,20,21,22,24
RECVQ,SENDQ=1,2
T=socket.IPPROTO_TCP
MARK=0x7c
def seqs(s):
    s.setsockopt(T,REPAIR,1)
    try:
        s.setsockopt(T,QUEUE,SENDQ); snd=s.getsockopt(T,QSEQ,4); snd=struct.unpack('I',snd)[0]
        s.setsockopt(T,QUEUE,RECVQ); rcv=struct.unpack('I',s.getsockopt(T,QSEQ,4))[0]
    finally: s.setsockopt(T,REPAIR,-1)   # off without window probe
    info=s.getsockopt(T,socket.TCP_INFO,104)
    ws=info[6]; opts=info[5]; mss=struct.unpack('I',info[16:20])[0]
    return dict(snd=snd,rcv=rcv,snd_ws=ws&15,rcv_ws=ws>>4,opts=opts,mss=mss,me=s.getsockname(),peer=s.getpeername())
def drop(s):
    s.setsockopt(T,REPAIR,1); s.close()
def build(st,snd,rcv,mark=True):
    s=socket.socket(); s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
    if mark: s.setsockopt(socket.SOL_SOCKET,36,MARK)
    s.setsockopt(T,REPAIR,1); s.bind(st['me'])
    s.setsockopt(T,QUEUE,SENDQ); s.setsockopt(T,QSEQ,struct.pack('I',snd))
    s.setsockopt(T,QUEUE,RECVQ); s.setsockopt(T,QSEQ,struct.pack('I',rcv))
    s.connect(st['peer'])
    o=struct.pack('II',2,st['mss'])
    if st['opts']&4: o+=struct.pack('II',3,st['snd_ws']|st['rcv_ws']<<16)
    if st['opts']&2: o+=struct.pack('II',4,0)
    s.setsockopt(T,OPTS,o)
    s.setsockopt(T,REPAIR,0)
    return s
def csum(b):
    if len(b)&1:b+=b'\0'
    x=sum(struct.unpack('!%dH'%(len(b)//2),b)); x=(x>>16)+(x&0xffff); x+=x>>16; return ~x&0xffff
def probe(st,snd,rcv,timeout=3):
    """An out-of-window byte makes the peer state its own snd_nxt and rcv_nxt."""
    r=socket.socket(socket.AF_INET,socket.SOCK_RAW,socket.IPPROTO_TCP); r.setsockopt(socket.SOL_SOCKET,36,MARK)
    (sa,sp),(da,dp)=st['me'],st['peer']; end=time.time()+timeout; n=0
    r.bind((sa,0))
    while time.time()<end:
        seq=(snd-0x3fffffff)&0xffffffff
        h=struct.pack('!HHIIBBHHH',sp,dp,seq,rcv,5<<4,0x10,1024,0,0)+b'\0'
        ph=socket.inet_aton(sa)+socket.inet_aton(da)+struct.pack('!BBH',0,6,len(h))
        c=csum(ph+h); h=h[:16]+struct.pack('!H',c)+h[18:]; r.sendto(h,(da,0)); n+=1
        t=time.time()+.3
        while time.time()<t:
            if not select.select([r],[],[],max(0,t-time.time()))[0]: break
            p,a=r.recvfrom(65535); p=p[(p[0]&15)*4:]
            if a[0]!=da or struct.unpack('!HH',p[:4])!=(dp,sp): continue
            q,k=struct.unpack('!II',p[4:12]); f=p[13]
            if f&4: return ('RST',q,k,n)
            return ('ACK',q,k,n)
    return ('NONE',0,0,n)
