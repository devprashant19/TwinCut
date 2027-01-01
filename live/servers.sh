#!/usr/bin/env bash
# A Virtax cluster of servers that are really apart: one with the control node and the pool, and workers. It is made
# for the runners of GitHub, which nobody can reach from outside. So they first join an encrypted network of their
# own, over a way through the firewalls that link.py finds. The servers are changed for good.
#
#   on each server:
#   live/servers.sh card NAME     its keys, and the card by which the others find it (NAME is ctl, one, two or three)
#   live/servers.sh meet          waits for the cards of the others, and joins the network
#   on each worker:
#   live/servers.sh stay          is there until ctl is done with it
#   on ctl:
#   live/servers.sh up            makes the cluster
#   live/servers.sh who           what tells the servers apart, as JSON
#   live/servers.sh kill NAME     the server is reset at once: nothing is ended, written to a disk or said to anybody
#   live/servers.sh off NAME      it loses its power in the same way, for good
#   live/servers.sh cut NAME      the server lives on, and none of the others can reach it
#   live/servers.sh join NAME     it is back, after kill or cut
#   live/servers.sh done          lets the workers go
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/shared.sh"
work=${VIRTAX_WORK:-$HOME/virtax-servers}
dead_after=${DEAD_AFTER:-}
read -ra workers <<< "${WORKERS:-one two three}"
servers=(ctl "${workers[@]}")

mkdir -p "$work/cards"; cd "$work"
me=${2:-}; [ "${1:-}" = card ] || me=$(cat me)
others=(); for s in "${servers[@]}"; do [ "$s" = "$me" ] || others+=("$s"); done
on() { local s=$1; shift; ssh "${at[$s]}" "$@"; }

case ${1:-} in
card)
  echo "$me" > me
  sudo apt-get install -y -qq wireguard-tools >/dev/null 2>&1 || { sudo apt-get update -qq && sudo apt-get install -y -qq wireguard-tools >/dev/null; }
  (umask 077; wg genkey > key)
  mkdir -p ~/.ssh; chmod 700 ~/.ssh; chmod go-w ~
  [ -f ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519
  jq -n --arg key "$(wg pubkey < key)" --arg host "$(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)" \
    --arg ssh "$(cat ~/.ssh/id_ed25519.pub)" '$ARGS.named' > "$me.json"
  # It goes on in the background, since the way out that it found is closed when nothing is sent there.
  (python3 "$here/link.py" --me "$me" --card "$me.json" --cards cards "${others[@]}" > ways.new && mv ways.new ways) >/dev/null 2> link.log &
  echo $! > link.pid
  timeout 30 sh -c "until grep -q doors $me.json; do sleep 0.1; done" || { cat link.log >&2; exit 1; }
  ;;

meet)
  # The cards are artifacts of this run.
  run=repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID
  until [ -e ways ]; do
    kill -0 "$(cat link.pid)" 2>/dev/null || [ -e ways ] || { cat link.log >&2; exit 1; }
    gh api "$run/artifacts?per_page=100" --jq '.artifacts[] | "\(.name) \(.id)"' > list || true
    for s in "${others[@]}"; do
      id=$(awk -v card="card-$GITHUB_RUN_ATTEMPT-$s" '$1 == card {print $2}' list)
      if [ -n "$id" ] && [ ! -e "cards/$s.json" ]; then
        gh api "repos/$GITHUB_REPOSITORY/actions/artifacts/$id/zip" > "$s.zip" && unzip -qo "$s.zip" && mv "$s.json" cards/ || true
      fi
    done
    sleep 4
  done
  cat link.log

  # A packet between two machines has up to 1450 bytes, and Virtax puts 50 around it. That is more than fits in
  # here, so the kernel cuts it in two before it is encrypted, and none is cut on its way through the internet.
  sudo install -m 600 /dev/null /etc/wireguard/mesh.conf
  { cat <<E
[Interface]
PrivateKey = $(cat key)
ListenPort = 51820
Address = ${at[$me]}/24
MTU = 1420
PostUp = sysctl -qw net.ipv4.conf.all.rp_filter=2
PostUp = iptables -I FORWARD -s 10.64.0.0/10 -j ACCEPT; iptables -I FORWARD -d 10.64.0.0/10 -j ACCEPT
E
  while read -r s door; do cat <<E
[Peer]
# $s
PublicKey = $(jq -r .key "cards/$s.json")
AllowedIPs = ${at[$s]}/32
Endpoint = $door
PersistentKeepalive = 5
E
  done < ways; } | sudo tee /etc/wireguard/mesh.conf >/dev/null
  # It comes back by itself when the server starts again.
  sudo systemctl enable -q --now wg-quick@mesh

  # Only ctl may log in, and it knows whom to expect.
  cp "$me.json" cards/
  jq -r .ssh cards/ctl.json >> ~/.ssh/authorized_keys; chmod 600 ~/.ssh/authorized_keys
  for s in "${servers[@]}"; do echo "${at[$s]} $(jq -r .host "cards/$s.json")"; done >> ~/.ssh/known_hosts
  printf 'Host 172.30.0.*\n  User %s\n  ConnectTimeout 5\n  ServerAliveInterval 2\n' "$USER" >> ~/.ssh/config; chmod 600 ~/.ssh/config
  sudo systemctl start ssh
  for s in "${others[@]}"; do
    timeout 60 sh -c "until ping -qc 1 -W 1 ${at[$s]} >/dev/null; do :; done" || { echo "no packet comes back from $s" >&2; exit 1; }
    echo "$me to $s: $(ping -qc 10 -i 0.2 "${at[$s]}" | tail -1)"
  done
  # A reset takes what the disk does not have yet, and these files are seconds old.
  sync
  ;;

stay)
  # When ctl is gone, there is nobody to wait for.
  ctl=$(jq -r .key cards/ctl.json)
  until [ -e done ]; do
    heard=$(sudo wg show mesh latest-handshakes | awk -v key="$ctl" '$1 == key {print $2}')
    [ $(($(date +%s) - heard)) -lt 400 ] || { echo "ctl has said nothing for a while" >&2; exit 1; }
    sleep 3
  done
  ;;

up)
  for s in "${servers[@]}"; do timeout 60 sh -c "until ssh ${at[$s]} true; do sleep 1; done"; done
  serve_pool "${at[ctl]}"
  fetch_installer
  card=$(ip -j -4 route get 1.1.1.1 | jq -r '.[0].dev')
  cluster_file "${at[ctl]}" "${workers[@]}" > cluster.toml
  "./$installer" up --state .virtax-state cluster.toml
  for s in "${workers[@]}"; do on "$s" sync; done
  hand_over
  ;;

who)
  for s in "${servers[@]}"; do
    ways=(); for o in "${servers[@]}"; do [ "$o" = "$s" ] || ways+=("$o=${at[$o]}"); done
    on "$s" bash -s "$s" "${ways[@]}" <<'E' || jq -n --arg name "$s" '{name: $name, gone: true}'
name=$1; shift
ms=$(for o; do echo "${o%=*} $(ping -qc 5 -i 0.2 -W 1 "${o#*=}" | awk -F/ '/^rtt/{print $5}')"; done | jq -Rn '[inputs / " " | {(.[0]): (.[1] | tonumber?)}] | add')
place=$(curl -sf -m 2 -H Metadata:true 'http://169.254.169.254/metadata/instance/compute/location?api-version=2021-02-01&format=text' || echo unknown)
jq -n --arg name "$name" --arg place "$place" --arg hardware "$(sudo cat /sys/class/dmi/id/product_uuid)" --arg boot_id "$(cat /proc/sys/kernel/random/boot_id)" \
  --arg up_since "$(uptime -s)" --arg kernel "$(uname -r)" \
  --arg processor "$(awk -F': ' '/^model name/{print $2; exit}' /proc/cpuinfo)" --argjson processors "$(nproc)" --argjson round_trip_ms "$ms" '$ARGS.named'
E
  done | jq -s .
  ;;

kill | off)
  # Nobody is left to say how that went, so nobody waits for it.
  [ "$1" = kill ] && key=b || key=o
  on "$2" "echo $key | sudo tee /proc/sysrq-trigger" >/dev/null 2>&1 </dev/null &
  ;;

cut)
  key=$(jq -r .key "cards/$2.json")
  for s in "${servers[@]}"; do
    [ "$s" = "$2" ] || on "$s" "sudo sh -c 'umask 077; wg showconf mesh > /run/mesh.before; wg set mesh peer $key remove'" &
  done
  wait
  ;;

join)
  for s in "${servers[@]}"; do
    [ "$s" = "$2" ] || on "$s" "sudo sh -c '[ ! -e /run/mesh.before ] || { wg syncconf mesh /run/mesh.before; rm /run/mesh.before; }'" || true
  done
  ;;

done)
  for s in "${workers[@]}"; do on "$s" "touch $work/done" || echo "$s is gone"; done
  ;;

*) echo "card, meet, stay, up, who, kill, off, cut, join or done?" >&2; exit 2 ;;
esac
