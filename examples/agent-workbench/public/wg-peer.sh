# Executed as root by the workbench. Peer shells and HTTP responders run as user 1000.
set -eu
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
state=/run/rvm-wireguard
a=rvm-peer-a
b=rvm-peer-b
ownership=$2
destroy() {
  # Only clean resources marked as created by this setup.
  [ -d "$state" ] || return 0
  [ ! -L "$state" ] && [ "$(stat -c %u:%a "$state")" = 0:700 ] || return 1
  [ "$(cat "$state/owner" 2>/dev/null)" = "$ownership" ] || return 0
  failed=0
  for ns in "$a" "$b"; do
    [ -e "$state/$ns" ] || continue
    if [ -e "/run/netns/$ns" ]; then
      for pid in $(ip netns pids "$ns"); do kill -KILL "$pid" 2>/dev/null || :; done
      ip netns del "$ns" || failed=1
    fi
  done
  [ "$failed" -eq 0 ] || return 1
  for dev in rvm-wga rvm-wgb; do
    if [ -e "$state/$dev.socket" ]; then rm -f "/run/wireguard/$dev.sock"; fi
  done
  rm -rf "$state"
}
namespace() {
  ip netns add "$1"
  touch "$state/$1"
  ip -n "$1" link set lo up
}
start_device() {
  ns=$1
  dev=$2
  addr=$3
  port=$4
  [ ! -e "/run/wireguard/$dev.sock" ] && [ ! -L "/run/wireguard/$dev.sock" ] || { echo "WireGuard interface name in use" >&2; exit 1; }
  touch "$state/$dev.socket"
  GOMAXPROCS=2 ip netns exec "$ns" wireguard-go -f "$dev" </dev/null >"$state/$ns.log" 2>&1 &
  daemon=$!
  i=0
  until ip netns exec "$ns" wg show "$dev" >/dev/null 2>&1; do
    if ! kill -0 "$daemon" 2>/dev/null || [ "$i" -gt 100 ]; then
      cat "$state/$ns.log" >&2
      echo "WireGuard device could not start." >&2
      exit 1
    fi
    i=$((i + 1)); sleep .1
  done
  wg genkey | ip netns exec "$ns" wg set "$dev" private-key /dev/stdin listen-port "$port"
  ip -n "$ns" addr add "$addr/32" dev "$dev"
  ip -n "$ns" link set dev "$dev" mtu 1380 up
}
serve() {
  ns=$1; addr=$2; label=$3
  ip netns exec "$ns" setpriv --reuid=1000 --regid=1000 --clear-groups --no-new-privs --bounding-set=-all \
    /opt/rvm/bin/node -e 'require("node:http").createServer((req,res)=>res.end(process.argv[2]+" "+req.socket.remoteAddress+"\n")).listen(8080,process.argv[1])' \
    "$addr" "$label" </dev/null >"$state/$ns-http.log" 2>&1 &
}
verify() {
  for row in 'rvm-peer-a rvm-wga 10.77.0.2 Peer-B 10.77.0.1' 'rvm-peer-b rvm-wgb 10.77.0.1 Peer-A 10.77.0.2'; do
    set -- $row; ns=$1; dev=$2; other=$3; label=$4; local_ip=$5
    reply=$(ip netns exec "$ns" curl -fsS --noproxy '*' --retry 5 --retry-all-errors --retry-delay 1 --retry-max-time 10 --max-time 2 "http://$other:8080/")
    [ "$reply" = "$label $local_ip" ] || { echo "Unexpected peer response" >&2; exit 1; }
    set -- $(ip netns exec "$ns" wg show "$dev" latest-handshakes)
    [ "$#" -eq 2 ] && [ "$2" -gt 0 ] || { echo "Peer handshake missing" >&2; exit 1; }
    public=$1; handshake=$2
    set -- $(ip netns exec "$ns" wg show "$dev" transfer)
    [ "$1" = "$public" ] && [ "$2" -gt 0 ] && [ "$3" -gt 0 ] || { echo "No encrypted transfer" >&2; exit 1; }
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$local_ip" "$other" "$public" "$handshake" "$2" "$3"
  done
}
case "$1" in
  up)
    umask 077
    mkdir "$state" || { echo "A WireGuard pair already exists." >&2; exit 1; }
    printf '%s' "$ownership" > "$state/owner"
    trap 'destroy' EXIT
    namespace "$a"
    namespace "$b"
    ip -n "$a" link add rvm-link-a type veth peer name rvm-link-b netns "$b"
    ip -n "$a" addr add 198.18.0.1/30 dev rvm-link-a
    ip -n "$b" addr add 198.18.0.2/30 dev rvm-link-b
    ip -n "$a" link set rvm-link-a up
    ip -n "$b" link set rvm-link-b up
    start_device "$a" rvm-wga 10.77.0.1 51821
    start_device "$b" rvm-wgb 10.77.0.2 51822
    ka=$(ip netns exec "$a" wg show rvm-wga public-key)
    kb=$(ip netns exec "$b" wg show rvm-wgb public-key)
    ip netns exec "$a" wg set rvm-wga peer "$kb" endpoint 198.18.0.2:51822 allowed-ips 10.77.0.2/32
    ip netns exec "$b" wg set rvm-wgb peer "$ka" endpoint 198.18.0.1:51821 allowed-ips 10.77.0.1/32
    ip -n "$a" route add 10.77.0.2/32 dev rvm-wga
    ip -n "$b" route add 10.77.0.1/32 dev rvm-wgb
    serve "$a" 10.77.0.1 Peer-A
    serve "$b" 10.77.0.2 Peer-B
    verify
    trap - EXIT
    ;;
  check) verify ;;
  down) destroy ;;
  *) exit 2 ;;
esac
