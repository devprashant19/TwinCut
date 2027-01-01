#!/usr/bin/env bash
# One-node Virtax on this host. The host is changed for good: run it on a throwaway server only.
set -euo pipefail
version=${VIRTAX_VERSION:-0.1.30}
base=https://storage.googleapis.com/virtax-releases
work=${VIRTAX_WORK:-$HOME/virtax-node}
pool=${VIRTAX_POOL:-64GiB}

[ -e /dev/kvm ] || { echo "this host has no /dev/kvm" >&2; exit 1; }
echo "kernel $(uname -r), $(nproc) processors, $(free -m | awk '/^Mem/{print $2}') MiB"
mkdir -p "$work"; cd "$work"

read -r card addr < <(ip -j -4 route get 1.1.1.1 | jq -r '.[0]|"\(.dev) \(.prefsrc)"')

# The installer reaches the host over ssh, even when it is this one.
mkdir -p ~/.ssh; chmod 700 ~/.ssh; chmod go-w ~
[ -f ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519
cat ~/.ssh/id_ed25519.pub >> ~/.ssh/authorized_keys; chmod 600 ~/.ssh/authorized_keys
sudo systemctl start ssh
ssh-keyscan -H "$addr" >> ~/.ssh/known_hosts 2>/dev/null

# Docker's firewall on the host drops what it does not know.
sudo sysctl -qw net.ipv4.conf.all.rp_filter=2
sudo iptables -I FORWARD -s 10.64.0.0/10 -j ACCEPT
sudo iptables -I FORWARD -d 10.64.0.0/10 -j ACCEPT

installer=virtax-install-linux-x86_64
curl -fsSL --retry 3 -O "$base/releases/$version/$installer" -O "$base/releases/$version/SHA256SUMS"
grep " $installer\$" SHA256SUMS | sha256sum -c -
chmod +x "$installer"
[ -f cluster.toml ] || "./$installer" init --example single-node
sed -i -E -e "s/^version = .*/version = \"$version\"/" -e "s/^ssh = .*/ssh = \"$USER@$addr\"/" \
  -e "s/^outside = .*/outside = \"$card\"/" -e "/^#/! s/192\.0\.2\.10/$addr/g" -e "s/^size = .*/size = \"$pool\"/" cluster.toml
"./$installer" up cluster.toml
curl -fsSL --retry 3 "$base/install-vx.sh" | VIRTAX_VERSION=$version sh

key=$(cat .virtax-state/api-key)
VIRTAX_API=$addr VIRTAX_API_KEY=$key "$HOME/.local/bin/vx" node list
if [ -n "${GITHUB_ENV:-}" ]; then
  echo "::add-mask::$key"
  printf 'VIRTAX_API=%s\nVIRTAX_API_KEY=%s\nVIRTAX_VERSION=%s\n' "$addr" "$key" "$version" >> "$GITHUB_ENV"
  echo "$HOME/.local/bin" >> "$GITHUB_PATH"
else
  printf '\nexport VIRTAX_API=%s VIRTAX_API_KEY=$(cat %s) VIRTAX_VERSION=%s\n' "$addr" "$PWD/.virtax-state/api-key" "$version"
fi
