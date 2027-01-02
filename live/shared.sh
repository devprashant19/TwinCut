# What cluster.sh and servers.sh have in common. They read this file; it does nothing by itself.
version=${VIRTAX_VERSION:-0.1.30}
base=https://storage.googleapis.com/virtax-releases
installer=virtax-install-linux-x86_64
declare -A at=([ctl]=172.30.0.11 [edge]=172.30.0.12 [one]=172.30.0.21 [two]=172.30.0.22 [three]=172.30.0.23)
nqn=nqn.2026-12.twincut:pool
pool=00000000-0000-4000-8000-0000000000aa

# The pool: one file of this host, which its kernel serves to all workers at the address $1.
serve_pool() {
  for m in nvmet nvmet_tcp; do sudo modprobe $m; done
  sudo mkdir -p /srv/pool; sudo truncate -s 400G /srv/pool/disk
  sudo bash -se <<E
cd /sys/kernel/config/nvmet
mkdir subsystems/$nqn; echo 1 > subsystems/$nqn/attr_allow_any_host
mkdir subsystems/$nqn/namespaces/1; cd subsystems/$nqn/namespaces/1
echo -n /srv/pool/disk > device_path; echo 1 > buffered_io; echo $pool > device_nguid; echo 1 > enable
cd /sys/kernel/config/nvmet; mkdir ports/1
echo ipv4 > ports/1/addr_adrfam; echo tcp > ports/1/addr_trtype; echo $1 > ports/1/addr_traddr; echo 4420 > ports/1/addr_trsvcid
ln -s /sys/kernel/config/nvmet/subsystems/$nqn ports/1/subsystems/$nqn
E
}

fetch_installer() {
  curl -fsSL --retry 3 -O "$base/releases/$version/$installer" -O "$base/releases/$version/SHA256SUMS"
  grep " $installer\$" SHA256SUMS | sha256sum -c -
  chmod +x "$installer"
}

# The cluster's file, with the pool at the address $1 and the workers that follow. Without a $dead_after it is
# Virtax that says how long a worker may be silent.
cluster_file() {
  local pool_at=$1 s; shift
  cat <<E
[release]
url = "$base"
version = "$version"
[cluster]
name_servers = ["1.1.1.1", "8.8.8.8"]
${dead_after:+dead_after = $dead_after}
[cluster.worker]
outside = "${card:-eth0}"
[cluster.worker.storage]
local = "/var/lib/virtax/storage"
[cluster.worker.storage.target]
paths = ["$pool_at:4420"]
subsystem = "$nqn"
[cluster.worker.storage.pools.shared]
nguid = "$pool"
[[control]]
name = "ctl"
ssh = "${at[ctl]}"
at = "${at[ctl]}"
E
  for s in "$@"; do cat <<E
[[worker]]
name = "$s"
ssh = "${at[$s]}"
at = "${at[$s]}"
[worker.storage.target]
host_nqn = "nqn.2014-08.twincut:$s"
host_id = "$(uuidgen --sha1 --namespace @dns --name "$s")"
E
  done
  [ -z "${public:-}" ] || cat <<E
[[cluster.ranges]]
name = "ports"
use = "ports"
blocks = ["${at[edge]}/32"]
only = [{ from = 30000, to = 32767 }]
[[ingress]]
name = "edge"
ssh = "${at[edge]}"
at = "${at[edge]}"
addresses = ["${at[edge]}"]
edge = ["eth0"]
E
}

# Installs vx, and says where the cluster is.
hand_over() {
  curl -fsSL --retry 3 "$base/install-vx.sh" | VIRTAX_VERSION=$version sh
  local key; key=$(cat .virtax-state/api-key)
  [ -z "${GITHUB_ENV:-}" ] || echo "::add-mask::$key"
  VIRTAX_API=${at[ctl]} VIRTAX_API_KEY=$key "$HOME/.local/bin/vx" node list
  # Virtax takes 30 seconds unless it is told otherwise.
  if [ -n "${GITHUB_ENV:-}" ]; then
    printf 'VIRTAX_API=%s\nVIRTAX_API_KEY=%s\nVIRTAX_VERSION=%s\nDEAD_AFTER=%s\n' "${at[ctl]}" "$key" "$version" "${dead_after:-30}" >> "$GITHUB_ENV"
    echo "$HOME/.local/bin" >> "$GITHUB_PATH"
  else
    printf '\nexport DEAD_AFTER=%s VIRTAX_VERSION=%s VIRTAX_API=%s VIRTAX_API_KEY=$(cat %s)\n' "${dead_after:-30}" "$version" "${at[ctl]}" "$PWD/.virtax-state/api-key"
  fi
}
