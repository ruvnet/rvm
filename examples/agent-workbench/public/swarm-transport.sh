# Invoked by the workbench inside a guest, with no external network in this namespace.
set -eu
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
umask 077
action=$1
owner=$2
case "$3" in
  leader) ns=rvm-swarm-leader; ipaddr=10.78.0.1 ;;
  worker-1) ns=rvm-swarm-w1; ipaddr=10.78.0.2 ;;
  worker-2) ns=rvm-swarm-w2; ipaddr=10.78.0.3 ;;
  *) exit 2 ;;
esac
dev=rvm-swg0
state=/run/rvm-swarm-wg
socket=/run/wireguard/$dev.sock
owns() {
  [ -d "$state" ] && [ ! -L "$state" ] &&
    [ "$(stat -c %u:%a "$state")" = 0:700 ] &&
    [ "$(cat "$state/owner" 2>/dev/null)" = "$owner" ]
}
down() {
  owns || return 0
  if [ -f "$state/netns" ] && [ -e "/run/netns/$ns" ]; then
    for pid in $(ip netns pids "$ns"); do kill -KILL "$pid" 2>/dev/null || :; done
    ip netns del "$ns" || return 1
  fi
  if [ -f "$state/daemon" ]; then rm -f "$socket"; fi
  rm -rf "$state"
}
case "$action" in
  setup)
    mkdir "$state" || { echo "A swarm transport already owns this guest." >&2; exit 1; }
    printf '%s' "$owner" > "$state/owner"
    trap 'down' EXIT
    [ ! -e "$socket" ] && [ ! -L "$socket" ] || { echo 'WireGuard device in use' >&2; exit 1; }
    ip netns add "$ns"
    touch "$state/netns"
    ip -n "$ns" link set lo up
    touch "$state/daemon"
    GOMAXPROCS=2 ip netns exec "$ns" wireguard-go -f "$dev" </dev/null >"$state/daemon.log" 2>&1 &
    daemon=$!
    n=0
    until ip netns exec "$ns" wg show "$dev" >/dev/null 2>&1; do
      if ! kill -0 "$daemon" 2>/dev/null || [ "$n" -ge 100 ]; then cat "$state/daemon.log" >&2; exit 1; fi
      n=$((n+1)); sleep .1
    done
    wg genkey | ip netns exec "$ns" wg set "$dev" private-key /dev/stdin listen-port 51820
    ip -n "$ns" addr add "$ipaddr/32" dev "$dev"
    ip -n "$ns" link set "$dev" mtu 1280 up
    cat /proc/sys/kernel/random/boot_id
    ip netns exec "$ns" wg show "$dev" public-key
    trap - EXIT
    ;;
  join)
    owns || exit 1
    case "$3:$4" in
      leader:worker-1) remote=10.78.0.2; port=51831 ;;
      leader:worker-2) remote=10.78.0.3; port=51832 ;;
      worker-1:leader|worker-2:leader) remote=10.78.0.1; port=51831 ;;
      *) exit 2 ;;
    esac
    ip netns exec "$ns" wg set "$dev" peer "$5" endpoint "127.0.0.1:$port" allowed-ips "$remote/32"
    ip -n "$ns" route replace "$remote/32" dev "$dev"
    ;;
  probe)
    owns || exit 1
    # Sending from a worker to the leader initiates WireGuard without idle keepalives.
    ip netns exec "$ns" setpriv --reuid=1000 --regid=1000 --clear-groups --no-new-privs --bounding-set=-all \
      /opt/rvm/bin/node -e 'const s = require("node:dgram").createSocket("udp4"); s.send("ready",49998,"10.78.0.1",()=>s.close());'
    ;;
  stats)
    owns || exit 1
    ip netns exec "$ns" wg show "$dev" latest-handshakes
    printf '\n'
    ip netns exec "$ns" wg show "$dev" transfer
    ;;
  down) down ;;
  *) exit 2 ;;
esac
