#!/usr/bin/env bash
# A Virtax cluster of servers that are really apart: one with the control node and the pool, and workers. It is made
# for the runners of GitHub, which nobody can reach from outside. So they first join an encrypted network of their
# own, over a way through the firewalls that link.py finds. Not every runner has one, and their processors differ, so a
# few more than it takes are asked, and those that go together get the roles. The servers are changed for good.
#
#   on each server:
#   live/servers.sh card N        its keys, and the card by which the others find it
#   live/servers.sh role N        reads the cards of N servers, and says which one this is: ctl, one, two, three or spare
#   live/servers.sh meet          joins the network, once the others do too
#   on each worker:
#   live/servers.sh stay          is there until ctl is done with it
#   live/servers.sh bury          ends the run on GitHub, once ctl's job is over
#   on ctl:
#   live/servers.sh up            makes the cluster
#   live/servers.sh who           what tells the servers apart, as JSON
#   live/servers.sh kill NAME     the server is reset at once: nothing is ended, written to a disk or said to anybody
#   live/servers.sh off NAME      it loses its power in the same way, for good
#   live/servers.sh cut NAME      the server lives on, and none of the others can reach it
#   live/servers.sh join NAME     it is back, after kill or cut
#   live/servers.sh logs          what Virtax said on each of them, to find out why something failed
#   live/servers.sh done          lets the workers go
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/shared.sh"
work=${VIRTAX_WORK:-$HOME/virtax-servers}
dead_after=${DEAD_AFTER:-}
region() { curl -sf -m 2 -H Metadata:true 'http://169.254.169.254/metadata/instance/compute/location?api-version=2021-02-01&format=text' || echo unknown; }
workers=(one two three)
servers=(ctl "${workers[@]}")

mkdir -p "$work/all" "$work/cards"; cd "$work"
on() { local s=$1; shift; ssh -o ConnectTimeout=5 "${at[$s]}" "$@"; }

case ${1:-} in
card)
  echo "$2" > number
  sudo apt-get install -y -qq wireguard-tools >/dev/null 2>&1 || { sudo apt-get update -qq && sudo apt-get install -y -qq wireguard-tools >/dev/null; }
  (umask 077; wg genkey > key)
  mkdir -p ~/.ssh; chmod 700 ~/.ssh; chmod go-w ~
  [ -f ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519
  jq -n --argjson number "$2" --arg key "$(wg pubkey < key)" --arg host "$(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)" \
    --arg ssh "$(cat ~/.ssh/id_ed25519.pub)" --arg processor "$(awk -F': ' '/^model name/{print $2; exit}' /proc/cpuinfo)" \
    --arg maker "$(awk '/^vendor_id/{print $3; exit}' /proc/cpuinfo)" --arg can "$(awk -F': ' '/^flags/{print $2; exit}' /proc/cpuinfo)" \
    --arg place "$(region)" '$ARGS.named | .can /= " "' > "$2.json"
  # It goes on in the background, since the way out that it found is closed when nothing is sent there.
  (python3 "$here/link.py" --me "$2" --card "$2.json" --cards cards --others ${#workers[@]} > ways.new && mv ways.new ways) >/dev/null 2> link.log &
  echo $! > link.pid
  timeout 30 sh -c "until grep -q doors $2.json; do sleep 0.1; done" || { cat link.log >&2; exit 1; }
  ;;

role)
  # The cards are artifacts of this run. Everyone reads all of them, and so comes to the same end.
  for n in $(seq "$2"); do
    for _ in $(seq 60); do
      [ ! -e "all/$n.json" ] || break
      id=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/artifacts?name=card-$GITHUB_RUN_ATTEMPT-$n" --jq '.artifacts[0].id // empty') || true
      [ -n "$id" ] && gh api "repos/$GITHUB_REPOSITORY/actions/artifacts/$id/zip" > "$n.zip" && unzip -qod all "$n.zip" || sleep 3
    done
    [ ! -e "all/$n.json" ] || jq -r '"server \(.number): \(.processor)\(if .steady then "" else ", seen at another port by everyone it speaks to" end)"' "all/$n.json"
  done
  # A machine goes on only where the processor has all that it has seen. Here the kept one starts on two, and its gate
  # may start on one and go to two. So those have the same, and three has that as well. Of those that go together, the
  # ones in the fewest regions are taken, as one would for a cluster.
  jq -rs '[.[] | select(.steady)] | sort_by(.number) as $all
    | [$all[] as $two
        | [$all[] | select(. != $two and .maker == $two.maker and $two.can - .can == [])] as $fit
        | ($fit[] | select(.can - $two.can == [])) as $one
        | ($fit[] | select(. != $one)) as $three
        | ($all[] | select([.] - [$one, $two, $three] != [])) as $ctl
        | [$ctl, $one, $two, $three]]
    | min_by([(.[1:] | map(.place) | unique | length), (map(.place) | unique | length)])[]?.number' all/*.json > chosen
  [ "$(wc -l < chosen)" = ${#servers[@]} ] || { echo "not enough servers that the others can find, or their processors differ too much: run it again" >&2; exit 1; }
  me=$(cat number); mine=spare
  for s in "${servers[@]}"; do
    read -r n; echo "server $n is $s"; echo "$s $n" >> roles; cp "all/$n.json" "$s.json"
    if [ "$n" = "$me" ]; then mine=$s; else cp "all/$n.json" cards/.new; mv cards/.new "cards/$n.json"; fi
  done < chosen
  echo "$mine" > me; [ -z "${GITHUB_OUTPUT:-}" ] || echo "name=$mine" >> "$GITHUB_OUTPUT"
  [ "$mine" != spare ] || kill "$(cat link.pid)"
  ;;

meet)
  me=$(cat me)
  until [ -e ways ]; do
    kill -0 "$(cat link.pid)" 2>/dev/null || [ -e ways ] || { cat link.log >&2; exit 1; }
    sleep 0.5
  done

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
  while read -r n door; do s=$(awk -v n="$n" '$2 == n {print $1}' roles); cat <<E
[Peer]
# $s
PublicKey = $(jq -r .key "$s.json")
AllowedIPs = ${at[$s]}/32
Endpoint = $door
PersistentKeepalive = 5
E
  done < ways; } | sudo tee /etc/wireguard/mesh.conf >/dev/null
  # It comes back by itself when the server starts again.
  sudo systemctl enable -q --now wg-quick@mesh

  # Only ctl may log in, and it knows whom to expect.
  jq -r .ssh ctl.json >> ~/.ssh/authorized_keys; chmod 600 ~/.ssh/authorized_keys
  for s in "${servers[@]}"; do echo "${at[$s]} $(jq -r .host "$s.json")"; done >> ~/.ssh/known_hosts
  printf 'Host 172.30.0.*\n  User %s\n  ServerAliveInterval 2\n' "$USER" >> ~/.ssh/config; chmod 600 ~/.ssh/config
  sudo systemctl start ssh
  for s in "${servers[@]}"; do
    [ "$s" != "$me" ] || continue
    timeout 60 sh -c "until ping -qc 1 -W 1 ${at[$s]} >/dev/null; do :; done" || { echo "no packet comes back from $s" >&2; exit 1; }
    echo "$me to $s: $(ping -qc 10 -i 0.2 "${at[$s]}" | tail -1)"
  done
  # A reset takes what the disk does not have yet, and these files are seconds old.
  sync
  ;;

stay)
  # When ctl is gone, there is nobody to wait for.
  ctl=$(jq -r .key ctl.json)
  until [ -e done ]; do
    heard=$(sudo wg show mesh latest-handshakes | awk -v key="$ctl" '$1 == key {print $2}')
    [ $(($(date +%s) - heard)) -lt 400 ] || { echo "ctl has said nothing for a while" >&2; exit 1; }
    sleep 3
  done
  ;;

bury)
  # Nobody is left on a server that was lost to end its job, and GitHub would wait for it until the time is up. Whoever
  # is still there does it, and GitHub calls the jobs that it ends here cancelled.
  name="server $(awk '$1 == "ctl" {print $2}' roles)"
  run=repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID
  until [ "$(gh api "$run/attempts/$GITHUB_RUN_ATTEMPT/jobs?per_page=100" --jq ".jobs[] | select(.name == \"$name\") | .status")" = completed ]; do sleep 5; done
  # GitHub may take note of it only when it is asked again. It ends this job too.
  while :; do gh api -X POST "$run/force-cancel" >/dev/null || true; sleep 20; done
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
    { declare -f region; cat <<'E'; } | on "$s" bash -s "$s" "${ways[@]}"  || jq -n --arg name "$s" '{name: $name, gone: true}'
name=$1; shift
ms=$(for o; do echo "${o%=*} $(ping -qc 5 -i 0.2 -W 1 "${o#*=}" | awk -F/ '/^rtt/{print $5}')"; done | jq -Rn '[inputs / " " | {(.[0]): (.[1] | tonumber?)}] | add')
place=$(region)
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
  # AppArmor lets wg read nothing that is elsewhere.
  before=/etc/wireguard/mesh.before
  key=$(jq -r .key "$2.json")
  for s in "${servers[@]}"; do
    [ "$s" = "$2" ] || on "$s" "sudo sh -c 'umask 077; wg showconf mesh > $before; wg set mesh peer $key remove'" &
  done
  wait
  ;;

join)
  before=/etc/wireguard/mesh.before
  for s in "${servers[@]}"; do
    [ "$s" = "$2" ] || on "$s" "sudo sh -c '[ ! -e $before ] || { wg syncconf mesh $before && rm $before; }'" || echo "$s cannot be told"
  done
  ;;

logs)
  for s in "${servers[@]}"; do
    echo "::group::$s"
    on "$s" "journalctl -q --no-hostname -o short-iso-precise -b -u 'virtax-*' -n 400 | cut -c 1-600" || echo "$s is gone"
    echo "::endgroup::"
  done
  ;;

done)
  # One that is still cut off would wait for long.
  "$here/servers.sh" join any
  for s in "${workers[@]}"; do on "$s" "touch $work/done" || echo "$s is gone"; done
  ;;

*) echo "card, role, meet, stay, bury, up, who, kill, off, cut, join, logs or done?" >&2; exit 2 ;;
esac
