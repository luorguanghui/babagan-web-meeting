#!/usr/bin/env bash
set -Eeuo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
script="$root/infra/coturn/start-turnserver.sh"
temp_dir="$(mktemp -d)"
trap 'rm -rf "$temp_dir"' EXIT

printf '%s\n' certificate >"$temp_dir/cert.pem"
printf '%s\n' private-key >"$temp_dir/key.pem"
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\\n" "$@" >"$TURN_TEST_LOG"' >"$temp_dir/turnserver"
chmod +x "$temp_dir/turnserver"

if TURN_SERVER_BIN="$temp_dir/turnserver" TURN_CERT_PATH="$temp_dir/cert.pem" TURN_PKEY_PATH="$temp_dir/key.pem" \
  TURN_EXTERNAL_IP=203.0.113.10 TURN_RELAY_IP=10.0.0.8 TURN_TEST_LOG="$temp_dir/args" \
  sh "$script"; then
  echo 'startup incorrectly accepted a missing TURN_SHARED_SECRET' >&2
  exit 1
fi

TURN_SERVER_BIN="$temp_dir/turnserver" TURN_CERT_PATH="$temp_dir/cert.pem" TURN_PKEY_PATH="$temp_dir/key.pem" \
  TURN_SHARED_SECRET=0123456789abcdef0123456789abcdef TURN_EXTERNAL_IP=203.0.113.10 \
  TURN_RELAY_IP=10.0.0.8 TURN_TEST_LOG="$temp_dir/args" sh "$script"

grep -Fx -- '-c' "$temp_dir/args"
grep -Fx -- '/etc/coturn/turnserver.conf' "$temp_dir/args"
grep -Fx -- '--static-auth-secret=0123456789abcdef0123456789abcdef' "$temp_dir/args"
grep -Fx -- '--external-ip=203.0.113.10/10.0.0.8' "$temp_dir/args"
grep -Fx -- "--cert=$temp_dir/cert.pem" "$temp_dir/args"
grep -Fx -- "--pkey=$temp_dir/key.pem" "$temp_dir/args"

run_dual_stack() {
  TURN_SERVER_BIN="$temp_dir/turnserver" TURN_CERT_PATH="$temp_dir/cert.pem" TURN_PKEY_PATH="$temp_dir/key.pem" \
    TURN_SHARED_SECRET=0123456789abcdef0123456789abcdef TURN_EXTERNAL_IP=203.0.113.10 TURN_RELAY_IP=10.0.0.8 \
    TURN_EXTERNAL_IPV6="$1" TURN_RELAY_IPV6="$2" TURN_TEST_LOG="$temp_dir/args" sh "$script"
}

run_dual_stack '2001:db8::10' '2001:db8::10'
grep -Fx -- '--relay-ip=10.0.0.8' "$temp_dir/args"
grep -Fx -- '--relay-ip=2001:db8::10' "$temp_dir/args"

run_dual_stack '2001:db8::10' 'fd01::8'
grep -Fx -- '--external-ip=203.0.113.10/10.0.0.8' "$temp_dir/args"
grep -Fx -- '--external-ip=2001:db8::10/fd01::8' "$temp_dir/args"
grep -Fx -- '--relay-ip=fd01::8' "$temp_dir/args"

for relay in '' '2001:db8::1::2' 'fe80::1' '192.0.2.1'; do
  if run_dual_stack '2001:db8::10' "$relay"; then
    echo 'startup incorrectly accepted an incomplete or invalid IPv6 relay setting' >&2
    exit 1
  fi
done
if run_dual_stack '2001:2::10' 'fd01::8'; then
  echo 'startup incorrectly accepted a Fake-IP address as its public IPv6 endpoint' >&2
  exit 1
fi

echo 'coturn startup validation checks passed'
