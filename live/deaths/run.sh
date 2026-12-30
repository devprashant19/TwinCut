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
# The process that runs a machine carries no name. It is the one that got a processor thread since.
busy(){ for p in $(pgrep -x virtax-vmm); do [ "$(sudo ls /proc/$p/task | wc -l)" -gt "${1:-0}" ] && echo "$p $(sudo cat /proc/$p/task/*/comm | sort | uniq -c | tr -s ' \n' ' ') rss $(awk '/VmRSS/{print $2}' /proc/$p/status)"; done; }
busy > before
die vmm 'busy; p=$(sudo sh -c "for p in \$(pgrep -x virtax-vmm); do echo \$(awk \"/VmRSS/{print \\\$2}\" /proc/\$p/status) \$p; done" | sort -n | tail -1 | cut -d" " -f2); echo "kill $p"; sudo kill -9 "$p"'
die panic 'timeout 5 vx machine exec "$m" -- sh -c "echo c > /proc/sysrq-trigger"'
die shutdown 'timeout 5 vx machine exec "$m" -- redis-cli shutdown nosave'
die reboot 'timeout 5 vx machine exec "$m" -- sh -c "echo b > /proc/sysrq-trigger"'
