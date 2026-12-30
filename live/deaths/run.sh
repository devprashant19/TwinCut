#!/usr/bin/env bash
# What a machine looks like from outside after each way it can die. One line per change, in ms.
set -uo pipefail
ms(){ echo $((${EPOCHREALTIME/./}/1000)); }
net=$(vx network create --name deaths --json | jq -r .id)
disk=$(vx disk from-image docker.io/library/redis:7.4-alpine --name deaths-redis --json | jq -r .id); vx disk wait "$disk" >/dev/null
die(){ # name, how
  local d m t last="" now
  d=$(vx disk copy "$disk" --name "d-$1" --json | jq -r .id); vx disk wait "$d" >/dev/null
  m=$(vx machine create "$d" --name "d-$1" --memory 256M --net "eth0=$net" --wait --json -- redis-server --save "" --protected-mode no | jq -r .id)
  sleep 2; echo "== $1"; vx machine get "$m" --json | jq -c 'del(.devices,.env,.labels)'
  t=$(ms); eval "$2"
  while [ $(($(ms)-t)) -lt 15000 ]; do
    now=$(vx machine get "$m" --json | jq -c '{phase,wanted,waiting,ended,calledOff,on}'); [ "$now" = "$last" ] || { echo "$(($(ms)-t)) ms $now"; last=$now; }; sleep .05
  done
  vx machine exec "$m" -- sh -c 'cat /proc/sys/kernel/random/boot_id /proc/uptime' 2>&1 | tr '\n' ' '; echo
  vx machine logs "$m" 2>&1 | tail -4
}
vmm(){ pgrep -f "$1" | xargs -r ps -o pid=,comm=,args= -p | cut -c1-220; }
ps -eo pid,comm,args | grep -iE "vmm|hypervisor|virtax" | grep -v grep | cut -c1-200
die vmm 'vmm "$m"; sudo pkill -9 -f "$m"; echo "kill $?"'
die command 'vx machine exec "$m" -- sh -c "kill -SEGV 1; kill -9 1; pkill -9 redis-server; ps"'
die panic 'timeout 5 vx machine exec "$m" -- sh -c "echo c > /proc/sysrq-trigger"'
die forced 'vx machine stop --force "$m"'
vx events --help 2>&1 | head -20
