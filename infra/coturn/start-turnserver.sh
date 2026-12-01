#!/bin/sh
set -eu

fail() {
  echo "coturn startup: $1" >&2
  exit 1
}

valid_ipv6() {
  awk -v address="$1" -v public="$2" 'BEGIN {
    if (address !~ /^[[:xdigit:]:]+$/ || address ~ /:::/) exit 1
    compressed = index(address, "::")
    left = compressed ? substr(address, 1, compressed - 1) : address
    right = compressed ? substr(address, compressed + 2) : ""
    if (index(right, "::")) exit 1
    left_count = left == "" ? 0 : split(left, head, ":")
    right_count = right == "" ? 0 : split(right, tail, ":")
    count = left_count + right_count
    if (compressed ? count >= 8 : count != 8) exit 1
    for (i = 1; i <= left_count; i++) if (head[i] == "" || length(head[i]) > 4) exit 1
    for (i = 1; i <= right_count; i++) if (tail[i] == "" || length(tail[i]) > 4) exit 1
    global = head[1] ~ /^[23][[:xdigit:]][[:xdigit:]][[:xdigit:]]$/
    if (!global && (public || head[1] !~ /^[Ff][CcDd][[:xdigit:]][[:xdigit:]]$/)) exit 1
    # RFC 5180 benchmarking space is also used by TUN Fake-IP implementations.
    if (public && head[1] == "2001" && head[2] ~ /^0*2$/ && (left_count == 2 || head[3] ~ /^0+$/)) exit 1
  }'
}

secret="${TURN_SHARED_SECRET:-}"
external_ip="${TURN_EXTERNAL_IP:-}"
relay_ip="${TURN_RELAY_IP:-}"
external_ipv6="${TURN_EXTERNAL_IPV6:-}"
relay_ipv6="${TURN_RELAY_IPV6:-}"
turnserver_bin="${TURN_SERVER_BIN:-turnserver}"
cert_path="${TURN_CERT_PATH:-/caddy-data/caddy/certificates/acme-v02.api.letsencrypt.org-directory/turn.babagan.cloud/turn.babagan.cloud.crt}"
pkey_path="${TURN_PKEY_PATH:-/caddy-data/caddy/certificates/acme-v02.api.letsencrypt.org-directory/turn.babagan.cloud/turn.babagan.cloud.key}"

[ "${#secret}" -ge 32 ] || fail 'TURN_SHARED_SECRET must be at least 32 characters'
[ -n "$external_ip" ] || fail 'TURN_EXTERNAL_IP is required'
[ -n "$relay_ip" ] || fail 'TURN_RELAY_IP is required'
if [ -n "$external_ipv6" ] || [ -n "$relay_ipv6" ]; then
  valid_ipv6 "$external_ipv6" 1 || fail 'TURN_EXTERNAL_IPV6 must be a bare global IPv6 address'
  valid_ipv6 "$relay_ipv6" 0 || fail 'TURN_RELAY_IPV6 must be a bare global or unique-local IPv6 address'
fi

attempt=0
while [ ! -s "$cert_path" ] || [ ! -s "$pkey_path" ]; do
  attempt=$((attempt + 1))
  [ "$attempt" -le 90 ] || fail 'Caddy TURN certificate was not ready within 180 seconds'
  sleep 2
done

set -- -c /etc/coturn/turnserver.conf \
  "--static-auth-secret=$secret" \
  "--external-ip=$external_ip/$relay_ip" \
  "--relay-ip=$relay_ip" \
  "--cert=$cert_path" \
  "--pkey=$pkey_path"
if [ -n "$relay_ipv6" ]; then
  set -- "$@" "--relay-ip=$relay_ipv6"
  if [ "$external_ipv6" != "$relay_ipv6" ]; then
    set -- "$@" "--external-ip=$external_ipv6/$relay_ipv6"
  fi
fi
exec "$turnserver_bin" "$@"
