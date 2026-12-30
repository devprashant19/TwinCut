import os,sys,time,socket,json
from tcp import *
me,B=sys.argv[1],sys.argv[2]
def wait(n):
    print('at',n,flush=True); open('/tmp/at'+n,'w').close()
    while not os.path.exists('/tmp/go'+n): time.sleep(.02)
s=socket.socket(); s.setsockopt(1,36,MARK); s.connect((B,6379)); s.setsockopt(6,1,1); base=seqs(s); print(base)
sent=b'';got=b''
def call(i):
    global sent,got
    m=b'INCRBY n %d\r\n'%i; sent+=m; s.sendall(m); r=b''
    while not r.endswith(b'\r\n'): r+=s.recv(4096)
    got+=r; return r
for i in range(1,101): call(i)
wait('1')
t=time.time()
for i in range(1,5001): last=call(i)
print('5000 calls in %.2f s, client holds %r'%(time.time()-t,last))
wait('2')
u=lambda a,b:(a-b)&0xffffffff
p=probe(base,(base['snd']+len(sent))&0xffffffff,(base['rcv']+len(got))&0xffffffff,20); print('probe',p)
i0=u(p[2],base['snd']); o0=u(p[1],base['rcv'])
print('restored copy has read',i0,'of',len(sent),'and written',o0,'of',len(got))
t=time.time(); drop(s); s=build(base,p[2],p[1]); s.setsockopt(6,1,1)
import threading
threading.Thread(target=lambda:s.sendall(sent[i0:]),daemon=True).start(); r=b''
while len(r)<len(got)-o0:
    d=s.recv(65536)
    if not d: break
    r+=d
print('replayed in %.1f ms, identical: %s'%((time.time()-t)*1e3,r==got[o0:]))
ok=r==got[o0:]; a=call(1); print('next answer',a,'expected',int(last[1:])+1); ok=ok and int(a[1:])==int(last[1:])+1
print('PASS' if ok else 'FAIL',flush=True); wait('3')
