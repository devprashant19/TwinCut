#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"; ms(){ echo $((${EPOCHREALTIME/./}/1000)); }
vx machine --help; vx machine kill --help || vx machine stop --help
net=$(vx network create --name stitch --json | jq -r .id)
img(){ local d; d=$(vx disk from-image "$1" --name "$2" --json | jq -r .id); vx disk wait "$d" >/dev/null; echo "$d"; }
r=$(img docker.io/library/redis:7.4-alpine redis); g=$(img docker.io/library/python:3.12-alpine gate)
R=$(vx machine create "$r" --name redis --memory 256M --net "eth0=$net" --wait --json -- redis-server --save "" --appendonly no --protected-mode no | jq -r .id)
G=$(vx machine create "$g" --name gate --memory 256M --net "eth0=$net" --wait --json -- sleep infinity | jq -r .id)
x(){ local m=$1; shift; vx machine exec "$m" -- sh -c "$*"; }
ip(){ x "$1" "ip -4 -o addr show dev eth0" | awk '{sub("/.*","",$4);print $4;exit}'; }
rip=$(ip "$R"); gip=$(ip "$G"); echo "redis $rip gate $gip"
x "$G" "apk add -q --no-progress iproute2; uname -r; echo 0 >/proc/sys/net/ipv4/tcp_timestamps; for f in /proc/sys/net/ipv4/conf/*/rp_filter; do echo 0 >\$f; done; ip rule add fwmark 0x7c lookup main pref 100; ip rule add to $rip blackhole pref 200; ip rule; mkdir -p /s"
for f in tcp.py gate.py; do vx machine fs write "$G" /s/$f --input $f; done
x "$G" "cd /s && setsid python3 -u gate.py $gip $rip >/tmp/log 2>&1 </dev/null &"
at(){ for _ in $(seq 300); do x "$G" "test -e /tmp/at$1" && return; sleep .1; done; x "$G" "cat /tmp/log"; exit 1; }
at 1; t=$(ms); P=$(vx machine capture "$R" --name old --json | jq -r .id); echo "capture call $(($(ms)-t)) ms"; vx point wait "$P" >/dev/null; echo "point ready $(($(ms)-t)) ms"
x "$G" "touch /tmp/go1"; at 2
ps -eo pid,args | grep -i "$R" | grep -v grep | cut -c1-200 || true
t=$(ms); vx machine kill "$R" || vx machine stop --force "$R" || vx machine stop "$R"; echo "dead $(($(ms)-t)) ms"
for _ in $(seq 50); do vx machine remove "$R" && break; sleep .1; done; echo "removed $(($(ms)-t)) ms"
d=$(vx point get "$P" --json | jq -r '.disks[]|select(.name=="boot").disk'); c=$(vx disk copy "$d" --name again --json | jq -r .id); vx disk wait "$c" >/dev/null
for _ in $(seq 40); do N=$(vx machine create "$c" --point "$P" --name redis-again --memory 256M --net "eth0=$net:$rip" --wait --json 2>/tmp/err | jq -r .id) && [ -n "$N" ] && break; cat /tmp/err; sleep .5; done
echo "copy runs $(($(ms)-t)) ms after the removal began"
x "$G" "touch /tmp/go2"; for _ in $(seq 150); do x "$G" "test -e /tmp/at3 || grep -q Traceback /tmp/log" && break; sleep .2; done
x "$G" "cat /tmp/log" | tee log; grep -q ^PASS log
