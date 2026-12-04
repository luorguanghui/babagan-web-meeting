#!/usr/bin/env bash
set -Eeuo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
# shellcheck source=firewall-attestation.sh
source "$root/scripts/firewall-attestation.sh"

temp_dir="$(mktemp -d)"
trap 'rm -rf "$temp_dir"' EXIT

restricted="$temp_dir/restricted.txt"
cat >"$restricted" <<'EOF'
Alibaba inbound: TCP 80,443,3478,5349,7881; UDP 443,3478,49160-49200,50000-60000; SSH restricted
Host firewall: TCP 80,443,3478,5349,7881; UDP 443,3478,49160-49200,50000-60000; SSH restricted; default deny inbound
EOF

public="$temp_dir/public.txt"
cat >"$public" <<'EOF'
Alibaba inbound: TCP 80,443,3478,5349,7881; UDP 443,3478,49160-49200,50000-60000; SSH public by operator decision
Host firewall: TCP 80,443,3478,5349,7881; UDP 443,3478,49160-49200,50000-60000; SSH public by operator decision; default deny inbound
EOF

verify_firewall_attestation "$restricted" 0
punched="$temp_dir/punched.txt"
sed 's/UDP 443,3478,/UDP 443,3478,3479,/' "$restricted" >"$punched"
[[ "$(resolve_firewall_attestation "$punched" 3479)" == restricted ]]
if resolve_firewall_attestation "$punched" 3480; then
  echo 'unexpected witness port was accepted' >&2
  exit 1
fi

# Deployment automatically records the policy supported by both evidence lines.
[[ "$(resolve_firewall_attestation "$restricted")" == restricted ]]
[[ "$(resolve_firewall_attestation "$public" 2>/dev/null)" == public-operator-waiver ]]
mixed="$temp_dir/mixed.txt"
{ head -n 1 "$restricted"; tail -n 1 "$public"; } >"$mixed"
if resolve_firewall_attestation "$mixed"; then
  echo 'inconsistent firewall evidence was accepted' >&2
  exit 1
fi

if verify_firewall_attestation "$public" 0; then
  echo 'public SSH evidence was accepted without an explicit waiver' >&2
  exit 1
fi

warning="$(verify_firewall_attestation "$public" 1 2>&1)"
[[ "$warning" == *'WARNING: public SSH exposure explicitly accepted by operator'* ]] || {
  echo 'public SSH waiver did not emit an audit warning' >&2
  exit 1
}

if verify_firewall_attestation "$restricted" 1; then
  echo 'public SSH waiver incorrectly accepted restricted evidence' >&2
  exit 1
fi

ipv6="$temp_dir/ipv6.txt"
cp "$restricted" "$ipv6"
printf '%s\n' \
  'Alibaba TURN IPv6 inbound: TCP 80,443,3478,5349; UDP 3478,49160-49200' \
  'Host TURN IPv6 firewall: TCP 80,443,3478,5349; UDP 3478,49160-49200; default deny inbound' >>"$ipv6"
verify_turn_ipv6_firewall_attestation "$ipv6"
sed 's/UDP 3478,/UDP 3478,3479,/' "$ipv6" >"$punched"
verify_turn_ipv6_firewall_attestation "$punched" 3479
if verify_turn_ipv6_firewall_attestation "$restricted"; then
  echo 'IPv4-only evidence was accepted for an IPv6 TURN relay' >&2
  exit 1
fi

ip() {
  [[ "$*" == '-6 -o addr show to fd01::8/128 scope global' ]] || return 1
  printf '%s\n' "${MOCK_LOCAL_IPV6-2: eth0 inet6 fd01::8/64 scope global}"
}
getent() {
  case "$*" in
    'ahostsv6 2001:db8:0000::10') printf '%s STREAM\n' '2001:db8::10' ;;
    'ahostsv6 turn.babagan.cloud') printf '%s STREAM\n' "${MOCK_TURN_AAAA-2001:db8::10}" ;;
    *) return 1 ;;
  esac
}
verify_turn_ipv6_network '2001:db8:0000::10' 'fd01::8'
if MOCK_TURN_AAAA='::ffff:192.0.2.10' verify_turn_ipv6_network '2001:db8:0000::10' 'fd01::8'; then
  echo 'TURN IPv6 validation accepted an IPv4-mapped DNS answer instead of AAAA' >&2
  exit 1
fi
if MOCK_LOCAL_IPV6='2: eth0 inet6 fd01::8/64 scope global tentative' verify_turn_ipv6_network '2001:db8:0000::10' 'fd01::8'; then
  echo 'TURN IPv6 validation accepted an address that cannot bind yet' >&2
  exit 1
fi

printf 'Firewall attestation tests passed.\n'
