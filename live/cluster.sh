#!/usr/bin/env bash
# A Virtax cluster of three workers on this one host: each node in a container of its own, with its own address,
# disk and system, and one pool that all of them reach over NVMe/TCP. A worker can then be killed like a server.
# The host is changed for good: run it on a throwaway server only.
#
#   live/cluster.sh up            make the cluster
#   live/cluster.sh kill NAME     the server is gone at once, with all that runs on it
#   live/cluster.sh cut NAME      the server lives on, and nobody can reach it
#   live/cluster.sh join NAME     it is back, after either
set -euo pipefail
version=${VIRTAX_VERSION:-0.1.29}
base=https://storage.googleapis.com/virtax-releases
work=${VIRTAX_WORK:-$HOME/virtax-cluster}
# How long a worker is silent before the cluster calls it dead, in seconds. Virtax takes 30 unless told.
dead_after=${DEAD_AFTER:-15}
declare -A at=([ctl]=172.30.0.11 [one]=172.30.0.21 [two]=172.30.0.22 [three]=172.30.0.23)
workers=(one two three)
nqn=nqn.2026-12.twincut:pool
pool=00000000-0000-4000-8000-0000000000aa

# The host's end of the cable to a server.
cable() { grep -lx "$(docker exec "$1" cat /sys/class/net/eth0/iflink)" /sys/class/net/*/ifindex | cut -d/ -f5; }

case ${1:-up} in
kill) docker kill "$2" >/dev/null; exit ;;
cut) sudo ip link set "$(cable "$2")" nomaster; exit ;;
join)
  if [ "$(docker inspect -f '{{.State.Running}}' "$2")" = true ]; then sudo ip link set "$(cable "$2")" master servers; else docker start "$2" >/dev/null; fi
  exit ;;
up) ;;
*) echo "up, kill, cut or join?" >&2; exit 2 ;;
esac

[ -e /dev/kvm ] || { echo "this host has no /dev/kvm" >&2; exit 1; }
kernel=$(uname -r)
echo "kernel $kernel, $(awk -F': ' '/^model name/{print $2; exit}' /proc/cpuinfo), $(nproc) processors, $(free -m | awk '/^Mem/{print $2}') MiB"
mkdir -p "$work"; cd "$work"

mkdir -p ~/.ssh; chmod 700 ~/.ssh
[ -f ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519
printf 'Host 172.30.0.*\n  User root\n  StrictHostKeyChecking accept-new\n' >> ~/.ssh/config; chmod 600 ~/.ssh/config
sudo apt-get install -y -qq "linux-headers-$kernel" >/dev/null 2>&1

# --- The servers ---
cp ~/.ssh/id_ed25519.pub key.pub
cat > start <<'E'
#!/bin/sh
# What a server finds at its start: the host module's devices, as the kernel numbers them.
while read -r minor name; do case $name in virtax-*) mknod -m 600 "/dev/$name" c 10 "$minor" ;; esac; done < /proc/misc
mount -t bpf bpf /sys/fs/bpf
exec /sbin/init
E
cat > Dockerfile <<'E'
FROM ubuntu:26.04
ENV container=docker
RUN apt-get update -qq && apt-get install -y -qq systemd systemd-sysv dbus openssh-server sudo iproute2 iptables nftables \
  nvme-cli kmod curl ca-certificates udev jq procps dkms gcc make >/dev/null 2>&1 && systemctl enable ssh
COPY key.pub /root/.ssh/authorized_keys
COPY start /start
RUN chmod 700 /root/.ssh /start && chmod 600 /root/.ssh/authorized_keys
CMD ["/start"]
E
docker build -q -t server . >/dev/null
docker network create --subnet 172.30.0.0/24 -o com.docker.network.bridge.name=servers servers >/dev/null
for chain in DOCKER-USER FORWARD; do sudo iptables -I "$chain" -i servers -j ACCEPT; sudo iptables -I "$chain" -o servers -j ACCEPT; done
for s in ctl "${workers[@]}"; do
  dir=/srv/$s; sudo mkdir -p "$dir/modules" "$dir/src" "$dir/virtax"
  sudo cp -a "/lib/modules/$kernel" "$dir/modules/"; sudo cp -a /usr/src/. "$dir/src/"
  uuidgen | tr -d - | sudo tee "$dir/machine-id" >/dev/null
  docker run -d --name "$s" --hostname "$s" --privileged --cgroupns=private --network servers --ip "${at[$s]}" --tmpfs /run --tmpfs /run/lock \
    -v "$dir/modules:/lib/modules" -v "$dir/src:/usr/src" -v /boot:/boot:ro -v "$dir/virtax:/var/lib/virtax" -v "$dir/machine-id:/etc/machine-id" server >/dev/null
done
for s in ctl "${workers[@]}"; do timeout 60 sh -c "until ssh ${at[$s]} true 2>/dev/null; do sleep 0.5; done"; done

# --- The pool: one file of this host, which its kernel serves to all workers ---
for m in nvmet nvmet_tcp; do sudo modprobe $m; done
sudo mkdir -p /srv/pool; sudo truncate -s 400G /srv/pool/disk
sudo bash -se <<E
cd /sys/kernel/config/nvmet
mkdir subsystems/$nqn; echo 1 > subsystems/$nqn/attr_allow_any_host
mkdir subsystems/$nqn/namespaces/1; cd subsystems/$nqn/namespaces/1
echo -n /srv/pool/disk > device_path; echo 1 > buffered_io; echo $pool > device_nguid; echo 1 > enable
cd /sys/kernel/config/nvmet; mkdir ports/1
echo ipv4 > ports/1/addr_adrfam; echo tcp > ports/1/addr_trtype; echo 172.30.0.1 > ports/1/addr_traddr; echo 4420 > ports/1/addr_trsvcid
ln -s /sys/kernel/config/nvmet/subsystems/$nqn ports/1/subsystems/$nqn
E

# --- Virtax ---
installer=virtax-install-linux-x86_64
curl -fsSL --retry 3 -O "$base/releases/$version/$installer" -O "$base/releases/$version/SHA256SUMS"
grep " $installer\$" SHA256SUMS | sha256sum -c -
chmod +x "$installer"
cluster() { # with the first N workers
  cat <<E
[release]
url = "$base"
version = "$version"
[cluster]
name_servers = ["1.1.1.1", "8.8.8.8"]
dead_after = $dead_after
[cluster.worker]
outside = "eth0"
[cluster.worker.storage]
local = "/var/lib/virtax/storage"
[cluster.worker.storage.target]
paths = ["172.30.0.1:4420"]
subsystem = "$nqn"
[cluster.worker.storage.pools.shared]
nguid = "$pool"
[[control]]
name = "ctl"
ssh = "${at[ctl]}"
at = "${at[ctl]}"
E
  for s in "${workers[@]:0:$1}"; do cat <<E
[[worker]]
name = "$s"
ssh = "${at[$s]}"
at = "${at[$s]}"
[worker.storage.target]
host_nqn = "nqn.2014-08.twincut:$s"
host_id = "$(uuidgen --sha1 --namespace @dns --name "$s")"
E
  done
}
# The servers share one kernel, which holds one host module. The first worker builds and loads it, and the
# others are given what it built, or they would want to put their own in its place.
cluster 1 > first.toml
"./$installer" up --state .virtax-state first.toml
grep virtax- /proc/misc | while read -r minor name; do
  for s in "${workers[@]}"; do docker exec "$s" sh -c "[ -e /dev/$name ] || mknod -m 600 /dev/$name c 10 $minor"; done
done
for s in "${workers[@]:1}"; do
  sudo cp -a "/srv/${workers[0]}/modules/." "/srv/$s/modules/"; sudo cp -a "/srv/${workers[0]}/src/." "/srv/$s/src/"
  docker exec "${workers[0]}" tar -C / -cf - var/lib/dkms | docker exec -i "$s" tar -C / -xf -
done
cluster 3 > cluster.toml
"./$installer" up --state .virtax-state cluster.toml
curl -fsSL --retry 3 "$base/install-vx.sh" | VIRTAX_VERSION=$version sh

key=$(cat .virtax-state/api-key)
VIRTAX_API=${at[ctl]} VIRTAX_API_KEY=$key "$HOME/.local/bin/vx" node list
if [ -n "${GITHUB_ENV:-}" ]; then
  echo "::add-mask::$key"
  printf 'VIRTAX_API=%s\nVIRTAX_API_KEY=%s\nVIRTAX_VERSION=%s\n' "${at[ctl]}" "$key" "$version" >> "$GITHUB_ENV"
  echo "$HOME/.local/bin" >> "$GITHUB_PATH"
else
  printf '\nexport VIRTAX_API=%s VIRTAX_API_KEY=$(cat %s) VIRTAX_VERSION=%s\n' "${at[ctl]}" "$PWD/.virtax-state/api-key" "$version"
fi
