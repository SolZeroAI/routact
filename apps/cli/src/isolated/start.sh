#!/bin/sh
set -eu
drop=""
if [ "${KINHIN_RELAY_LOCAL_NETWORK:-}" != 1 ]; then
  drop="--bounding-set -net_admin,-net_raw"
  dns=$(awk '$1 == "nameserver" && $2 ~ /^[0-9.]+$/ { printf "%s%s", sep, $2; sep = ", " }' /etc/resolv.conf)
  allow_dns=""
  [ -z "$dns" ] || allow_dns="ip daddr { $dns } meta l4proto { tcp, udp } th dport 53 accept"
  nft -f - <<EOF
table inet kinhin-relay {
  chain private {
    oifname { "lo", "docker0" } accept
    oifname "br-*" accept
    $allow_dns
    ip daddr { 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16 } drop
    meta nfproto ipv6 drop
  }
  chain out {
    type filter hook output priority 0; policy accept;
    jump private
  }
  chain forward {
    type filter hook forward priority 0; policy accept;
    jump private
  }
}
EOF
fi
# Docker sets kernel network settings under /proc/sys, which starts read-only. A job without
# Docker loses nothing if it can't start, so failures here only reach the Docker log.
dockerd=""
docker_disk=""
if command -v dockerd >/dev/null 2>&1; then
  # Docker's images and build cache from the Mac (src/isolated/cache.rs), on a disk of their own.
  # A new disk is empty and gets formatted here; one that won't mount leaves Docker on the VM's disk.
  disk=/kinhin-relay/docker.img
  if [ -f "$disk" ]; then
    [ "$(od -An -tx1 -j1080 -N2 "$disk" | tr -d ' \n')" = 53ef ] || mkfs.ext4 -q -F "$disk" || true
    mkdir -p /var/lib/docker
    # Only a job that saves keeps what it does to the disk; others have a copy that's deleted.
    mount -o loop "$disk" /var/lib/docker 2>/dev/null \
      && [ "${KINHIN_RELAY_CACHE:-}" = save ] && docker_disk=/var/lib/docker
  fi
  mount -o remount,rw /proc/sys 2>/dev/null || true
  dockerd >/var/log/dockerd.log 2>&1 &
  dockerd=$!
  tries=0
  until docker info >/dev/null 2>&1 || [ "$tries" -ge 50 ]; do
    tries=$((tries + 1))
    sleep 0.2
  done
  # A full disk would fail the job's builds, so it starts over instead.
  if [ -n "$docker_disk" ] && [ "$(df --output=pcent "$docker_disk" | tail -n 1 | tr -dc 0-9)" -ge 80 ]; then
    docker system prune -af >/dev/null 2>&1 || true
  fi
fi
# A new VM's DNS answers nothing for its first 2 seconds or so, and a lookup sent then waits 5
# seconds to ask again. So the runner starts once a lookup gets through, or after 5 tries.
tries=0
until RES_OPTIONS="timeout:1 attempts:1" getent hosts github.com >/dev/null 2>&1 || [ "$tries" -ge 4 ]; do
  tries=$((tries + 1))
done
# The repo's tool cache from the Mac (src/isolated/cache.rs). A job that can't save to it gets
# it under a layer on the VM's own disk, which goes with the VM.
cache=""
if [ -n "${KINHIN_RELAY_CACHE:-}" ] && [ -d /kinhin-relay/shared ]; then
  cache=/kinhin-relay/shared
  if [ "$KINHIN_RELAY_CACHE" != save ]; then
    cache=/kinhin-relay/cache
    mkdir -p /kinhin-relay/layer/up /kinhin-relay/layer/work "$cache"
    mount -t overlay overlay -o lowerdir=/kinhin-relay/shared,upperdir=/kinhin-relay/layer/up,workdir=/kinhin-relay/layer/work "$cache" || cache=""
  fi
fi
if [ -n "$cache" ]; then
  # In the shared folder, files show as owned by whoever looks at them. Under the layer they show
  # as root's, so the runner takes them over there; only their metadata is copied up.
  [ "$cache" = /kinhin-relay/shared ] || chown -R runner:runner "$cache"
  # Points a tool's cache folder in the runner's home at its folder in the cache.
  link() {
    mkdir -p "$cache/$1"
    chown runner:runner "$cache/$1"
    setpriv --reuid runner --regid runner --init-groups mkdir -p "$(dirname "$2")"
    rm -rf "$2"
    ln -s "$cache/$1" "$2"
    chown -h runner:runner "$2"
  }
  link npm /home/runner/.npm
  link cache /home/runner/.cache
  link pnpm /home/runner/.local/share/pnpm
  link yarn /home/runner/.yarn/berry/cache
  link cargo-registry /home/runner/.cargo/registry
  link cargo-git /home/runner/.cargo/git
  link go-mod /home/runner/go/pkg/mod
  link gradle /home/runner/.gradle/caches
  link m2 /home/runner/.m2/repository
  mkdir -p "$cache/tool"
  chown runner:runner "$cache/tool"
fi
cd /home/runner
# With arguments, runs them in place of the runner, to check the VM by hand.
[ $# -gt 0 ] || set -- ./run.sh --jitconfig "$RUNNER_JIT_CONFIG"
set -- setpriv --reuid runner --regid runner --init-groups $drop \
  env HOME=/home/runner USER=runner LOGNAME=runner ${cache:+RUNNER_TOOL_CACHE=$cache/tool} "$@"
[ -n "$docker_disk" ] || exec "$@"
status=0
"$@" || status=$?
# With Docker on the Mac's disk, Docker stops cleanly before the VM goes, so the disk is whole and
# gives back the space of what was deleted. (A VM that's killed instead relies on ext4's journal.)
kill "$dockerd" 2>/dev/null || true
tries=0
while kill -0 "$dockerd" 2>/dev/null && [ "$tries" -lt 75 ]; do
  tries=$((tries + 1))
  sleep 0.2
done
fstrim "$docker_disk" 2>/dev/null || true
umount "$docker_disk" 2>/dev/null || sync
exit "$status"
