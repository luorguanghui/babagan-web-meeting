#!/usr/bin/env bash

verify_dns_attestation() {
  grep -Fqx 'Cloudflare: meet DNS-only; rtc DNS-only; turn DNS-only' "$1"
}

verify_firewall_attestation() {
  local evidence_file=$1 allow_public_ssh=$2 witness_port=${3:-} udp
  [[ -z "$witness_port" || "$witness_port" =~ ^[0-9]{1,5}$ ]] || return 1
  udp="443,3478${witness_port:+,$witness_port},49160-49200,50000-60000"
  if (( allow_public_ssh )); then
    grep -Fqx "Alibaba inbound: TCP 80,443,3478,5349,7881; UDP $udp; SSH public by operator decision" "$evidence_file" || return 1
    grep -Fqx "Host firewall: TCP 80,443,3478,5349,7881; UDP $udp; SSH public by operator decision; default deny inbound" "$evidence_file" || return 1
    printf 'WARNING: public SSH exposure explicitly accepted by operator\n' >&2
    return 0
  fi

  grep -Fqx "Alibaba inbound: TCP 80,443,3478,5349,7881; UDP $udp; SSH restricted" "$evidence_file" || return 1
  grep -Fqx "Host firewall: TCP 80,443,3478,5349,7881; UDP $udp; SSH restricted; default deny inbound" "$evidence_file" || return 1
}

# Derive the recorded policy from matching cloud and host evidence.
resolve_firewall_attestation() {
  local evidence_file=$1 witness_port=${2:-}
  if verify_firewall_attestation "$evidence_file" 0 "$witness_port" || verify_firewall_attestation "$evidence_file" 0; then
    printf 'restricted\n'
  elif verify_firewall_attestation "$evidence_file" 1 "$witness_port" || verify_firewall_attestation "$evidence_file" 1; then
    printf 'public-operator-waiver\n'
  else
    return 1
  fi
}

verify_turn_ipv6_firewall_attestation() {
  local witness_port=${2:-} udp
  for udp in "3478${witness_port:+,$witness_port},49160-49200" '3478,49160-49200'; do
    if grep -Fqx "Alibaba TURN IPv6 inbound: TCP 80,443,3478,5349; UDP $udp" "$1" &&
        grep -Fqx "Host TURN IPv6 firewall: TCP 80,443,3478,5349; UDP $udp; default deny inbound" "$1"; then return 0; fi
  done
  return 1
}

verify_turn_ipv6_network() {
  local external=$1 relay=$2 canonical
  [[ "$external" =~ ^[23][0-9a-fA-F]{3}:[0-9a-fA-F:]+$ ]] || return 1
  [[ "$relay" =~ ^([23][0-9a-fA-F]{3}|[fF][cCdD][0-9a-fA-F]{2}):[0-9a-fA-F:]+$ ]] || return 1
  canonical="$(getent ahostsv6 "$external" | awk 'NR==1 {print $1}')" || return 1
  [[ -n "$canonical" && ! "$canonical" =~ ^2001:2:(0:|:) ]] || return 1
  ip -6 -o addr show to "$relay/128" scope global |
    awk '$3 == "inet6" && $0 !~ /(^| )(tentative|dadfailed)( |$)/ { found=1 } END { exit !found }' || return 1
  getent ahostsv6 turn.babagan.cloud |
    awk -v target="$canonical" '$1 == target { found=1 } END { exit !found }'
}
