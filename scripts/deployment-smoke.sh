#!/usr/bin/env bash
set -Eeuo pipefail

usage() {
  echo "Usage: $0 COMPOSE_FILE ENV_FILE API_IMAGE PUBLIC_BASE RTC_URL" >&2
  exit 64
}

[[ $# -eq 5 ]] || usage
compose_file=$1
env_file=$2
api_image=$3
public_base=$4
rtc_url=$5
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

[[ -s "$compose_file" ]] || { echo 'deployment smoke compose file is missing' >&2; exit 1; }
[[ -s "$env_file" ]] || { echo 'deployment smoke environment file is missing' >&2; exit 1; }
[[ "$(grep -c '^P2P_STUN_URLS=' "$env_file")" == 1 ]] \
  || { echo 'production environment must contain exactly one P2P_STUN_URLS entry' >&2; exit 1; }
p2p_stun_urls="$(sed -n 's/^P2P_STUN_URLS=//p' "$env_file")"
[[ "$p2p_stun_urls" == stun:* || "$p2p_stun_urls" == stuns:* ]] \
  || { echo 'production P2P_STUN_URLS is invalid' >&2; exit 1; }
for key in P2P_TURN_URLS P2P_TURN_SECRET P2P_TURN_TTL_SECONDS TURN_SHARED_SECRET; do
  [[ "$(grep -c "^${key}=" "$env_file")" == 1 ]] \
    || { echo "production environment must contain exactly one $key entry" >&2; exit 1; }
done
p2p_turn_urls="$(sed -n 's/^P2P_TURN_URLS=//p' "$env_file")"
turn_external_ipv6="$(sed -n 's/^TURN_EXTERNAL_IPV6=//p' "$env_file")"
p2p_turn_secret="$(sed -n 's/^P2P_TURN_SECRET=//p' "$env_file")"
turn_shared_secret="$(sed -n 's/^TURN_SHARED_SECRET=//p' "$env_file")"
turn_ttl="$(sed -n 's/^P2P_TURN_TTL_SECONDS=//p' "$env_file")"
turn_provider="$(sed -n 's/^P2P_TURN_PROVIDER=//p' "$env_file")"; turn_provider="${turn_provider:-coturn}"
[[ "$turn_provider" == coturn ]] \
  || { echo 'production P2P_TURN_PROVIDER is invalid' >&2; exit 1; }
[[ "$p2p_turn_urls" == turn:* || "$p2p_turn_urls" == turns:* ]] \
  || { echo 'production P2P_TURN_URLS is invalid' >&2; exit 1; }
[[ ${#p2p_turn_secret} -ge 32 && "$p2p_turn_secret" == "$turn_shared_secret" ]] \
  || { echo 'API and coturn secrets must match and contain at least 32 characters' >&2; exit 1; }
[[ "$turn_ttl" == 600 ]] || { echo 'production TURN credential TTL must be 600 seconds' >&2; exit 1; }

probe_output="$(docker run --rm --network none --env-file "$env_file" \
  -e DATABASE_PATH=/data/meetings.sqlite \
  -v babagan-meeting_api-data:/data --entrypoint node "$api_image" \
  dist/smoke/deployment-smoke-session-cli.js create)"
[[ "$(grep -c '^SMOKE_MEETING_SLUG=' <<<"$probe_output")" == 1 ]] \
  || { echo 'deployment smoke session did not return one slug' >&2; exit 1; }
smoke_slug="$(sed -n 's/^SMOKE_MEETING_SLUG=//p' <<<"$probe_output")"
[[ "$smoke_slug" =~ ^[A-Za-z0-9_-]+$ && ${#smoke_slug} -ge 22 && ${#smoke_slug} -le 256 ]] \
  || { echo 'deployment smoke session returned an invalid slug' >&2; exit 1; }

# Once its exact slug is known, every later failure must remove only this probe.
cleanup_probe() {
  docker run --rm --network none --env-file "$env_file" \
    -e DATABASE_PATH=/data/meetings.sqlite \
    -v babagan-meeting_api-data:/data --entrypoint node "$api_image" \
    dist/smoke/deployment-smoke-session-cli.js delete "$smoke_slug" >/dev/null
}
cleanup_on_exit() {
  status=$?
  trap - EXIT
  cleanup_probe || status=1
  exit "$status"
}
trap cleanup_on_exit EXIT

[[ "$(grep -c '^SMOKE_PARTICIPANT_COOKIE=' <<<"$probe_output")" == 1 ]] \
  || { echo 'deployment smoke session did not return one cookie' >&2; exit 1; }
[[ "$(grep -c '^SMOKE_LIVEKIT_TOKEN=' <<<"$probe_output")" == 1 ]] \
  || { echo 'deployment smoke session did not return one LiveKit token' >&2; exit 1; }
smoke_cookie="$(sed -n 's/^SMOKE_PARTICIPANT_COOKIE=//p' <<<"$probe_output")"
smoke_livekit_token="$(sed -n 's/^SMOKE_LIVEKIT_TOKEN=//p' <<<"$probe_output")"
[[ "$smoke_cookie" =~ ^(wm_participant|__Host-wm_participant_[a-f0-9]{32})=[A-Za-z0-9._~%+-]+$ ]] \
  || { echo 'deployment smoke session returned an invalid cookie' >&2; exit 1; }
[[ "$smoke_livekit_token" =~ ^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$ ]] \
  || { echo 'deployment smoke session returned an invalid LiveKit token' >&2; exit 1; }
unset probe_output

SMOKE_REQUESTED_TURN_PROVIDER=coturn \
SMOKE_MEETING_SLUG="$smoke_slug" \
SMOKE_PARTICIPANT_COOKIE="$smoke_cookie" \
SMOKE_LIVEKIT_TOKEN="$smoke_livekit_token" \
P2P_STUN_URLS="$p2p_stun_urls" \
P2P_TURN_URLS="$p2p_turn_urls" \
TURN_EXTERNAL_IPV6="$turn_external_ipv6" \
P2P_TURN_PROVIDER="$turn_provider" \
SMOKE_NODE_IMAGE="$api_image" \
  "$script_dir/smoke-test.sh" "$public_base" "$rtc_url"
if grep -Eq '^CLOUDFLARE_SFU_GATEWAY_URL=.+$' "$env_file" || { grep -Eq '^CLOUDFLARE_SFU_APP_ID=.+$' "$env_file" && grep -Eq '^CLOUDFLARE_SFU_APP_SECRET=.+$' "$env_file"; }; then
  # Verify the configured control path. Direct-mode secrets remain in the API;
  # gateway mode uses the existing Worker's credentials without reading them.
  docker exec babagan-meeting-api-1 node dist/smoke/cloudflare-sfu-check-cli.js
  sfu_status=$(curl --fail --silent --show-error --proto '=https' --tlsv1.2 \
    -H "Origin: $public_base" -H "Cookie: $smoke_cookie" \
    "$public_base/api/v1/meetings/$smoke_slug/screen-sfu")
  grep -Eq '"available"[[:space:]]*:[[:space:]]*true' <<<"$sfu_status" \
    || { echo 'configured Cloudflare SFU is not available through the authenticated API' >&2; exit 1; }
  echo 'CLOUDFLARE_SFU_API_OK'
fi

cleanup_probe
trap - EXIT
unset smoke_cookie
unset smoke_livekit_token
echo 'Authenticated deployment smoke session cleaned up'
