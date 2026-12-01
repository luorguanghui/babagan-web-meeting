#!/usr/bin/env bash
set -Eeuo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
temp_dir="$(mktemp -d)"
trap 'rm -rf "$temp_dir"' EXIT
mkdir -p "$temp_dir/bin"

cat >"$temp_dir/bin/getent" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF

cat >"$temp_dir/bin/node" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF

cat >"$temp_dir/bin/timeout" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF

cat >"$temp_dir/bin/curl" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
args="$*"
case "$args" in
  */health/live*) printf '%s\n' '{"status":"ok"}' ;;
  */health/ready*) printf '%s\n' '{"status":"ready"}' ;;
  */api/v1/meetings/*/ice-servers*turnProvider=coturn*)
    stun_ipv6= turn_ipv6=
    if [[ "${MOCK_ADVERTISE_IPV6:-}" == 1 ]]; then
      stun_ipv6=',"stun:[2001:db8::10]:3478"'
      turn_ipv6=',"turn:[2001:db8::10]:3478?transport=udp"'
    fi
    if [[ "${MOCK_ADVERTISE_STANDALONE_IPV6:-}" == 1 ]]; then
      stun_ipv6=',"stun:[2001:db8::20]:3478"'
      turn_ipv6=',"turns:turn6.vps.example.com:5349?transport=tcp"'
    fi
    cat <<JSON
HTTP/1.1 200 OK
cache-control: no-store

{"iceServers":[{"urls":["stun:stun.example.com:3478"$stun_ipv6]},{"urls":["turn:turn.example.com:3478?transport=udp","turns:turn.example.com:5349?transport=tcp"$turn_ipv6],"username":"1234567890:expiry-user","credential":"c21va2U="}],"turnProvider":"${MOCK_TURN_PROVIDER:-coturn}","turnCredentialsExpiresAt":9999999999}
JSON
    ;;
  */api/v1/meetings/*/p2p*) printf '403' ;;
  */) printf '%s\n' '<div id="root"></div>' ;;
  *) echo "unexpected curl request: $args" >&2; exit 1 ;;
esac
EOF
chmod 700 "$temp_dir/bin"/*

PATH="$temp_dir/bin:$PATH" \
SMOKE_LIVEKIT_TOKEN=fresh.header.signature \
SMOKE_MEETING_SLUG=abcdefghijklmnopqrstuvwx \
SMOKE_PARTICIPANT_COOKIE=wm_participant=signed%2Fcookie.value \
P2P_STUN_URLS=stun:stun.example.com:3478 \
P2P_TURN_URLS=turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp \
P2P_TURN_PROVIDER=coturn \
SMOKE_REQUESTED_TURN_PROVIDER=coturn \
SMOKE_NODE_IMAGE=meeting-api:test \
  bash "$root/scripts/smoke-test.sh" https://meet.example.com wss://rtc.example.com

if PATH="$temp_dir/bin:$PATH" MOCK_TURN_PROVIDER=unexpected \
SMOKE_LIVEKIT_TOKEN=fresh.header.signature \
SMOKE_MEETING_SLUG=abcdefghijklmnopqrstuvwx \
SMOKE_PARTICIPANT_COOKIE=wm_participant=signed%2Fcookie.value \
P2P_STUN_URLS=stun:stun.example.com:3478 \
P2P_TURN_URLS=turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp \
P2P_TURN_PROVIDER=coturn \
SMOKE_REQUESTED_TURN_PROVIDER=coturn \
SMOKE_NODE_IMAGE=meeting-api:test \
  bash "$root/scripts/smoke-test.sh" https://meet.example.com wss://rtc.example.com; then
  echo 'coturn provider smoke unexpectedly accepted mismatched turnProvider metadata' >&2
  exit 1
fi

ipv6_smoke() {
  PATH="$temp_dir/bin:$PATH" MOCK_ADVERTISE_IPV6="$1" TURN_EXTERNAL_IPV6='2001:db8::10' \
    SMOKE_LIVEKIT_TOKEN=fresh.header.signature SMOKE_MEETING_SLUG=abcdefghijklmnopqrstuvwx \
    SMOKE_PARTICIPANT_COOKIE=wm_participant=signed%2Fcookie.value P2P_STUN_URLS=stun:stun.example.com:3478 \
    P2P_TURN_URLS='turn:turn.example.com:3478?transport=udp' P2P_TURN_PROVIDER=coturn \
    SMOKE_REQUESTED_TURN_PROVIDER=coturn SMOKE_NODE_IMAGE=meeting-api:test \
    bash "$root/scripts/smoke-test.sh" https://meet.example.com wss://rtc.example.com
}
ipv6_smoke 1
if ipv6_smoke 0; then
  echo 'dual-stack smoke incorrectly accepted missing IPv6 ICE endpoints' >&2
  exit 1
fi

standalone_ipv6_smoke() {
  PATH="$temp_dir/bin:$PATH" MOCK_ADVERTISE_STANDALONE_IPV6="$1" TURN_EXTERNAL_IPV6= \
    SMOKE_LIVEKIT_TOKEN=fresh.header.signature SMOKE_MEETING_SLUG=abcdefghijklmnopqrstuvwx \
    SMOKE_PARTICIPANT_COOKIE=wm_participant=signed%2Fcookie.value \
    P2P_STUN_URLS='stun:stun.example.com:3478, stun:[2001:db8::20]:3478' \
    P2P_TURN_URLS='turn:turn.example.com:3478?transport=udp, turns:turn6.vps.example.com:5349?transport=tcp' \
    P2P_TURN_PROVIDER=coturn SMOKE_REQUESTED_TURN_PROVIDER=coturn SMOKE_NODE_IMAGE=meeting-api:test \
    bash "$root/scripts/smoke-test.sh" https://meet.example.com wss://rtc.example.com
}
standalone_ipv6_smoke 1
if standalone_ipv6_smoke 0; then
  echo 'smoke incorrectly accepted missing separately configured IPv6 VPS endpoints' >&2
  exit 1
fi

echo 'coturn provider smoke regression passed'
