#!/usr/bin/env bash
# Regression checks for deployment transaction and rollback provenance guards.
set -Eeuo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
deploy="$root/scripts/deploy.sh"
image_policy="$root/scripts/image-policy.sh"
firewall_attestation="$root/scripts/firewall-attestation.sh"
deployment_smoke="$root/scripts/deployment-smoke.sh"
rollback="$root/scripts/rollback.sh"
compose_file="$root/infra/docker-compose.yml"
api_dockerfile="$root/apps/api/Dockerfile"
web_dockerfile="$root/apps/web/Dockerfile"
need() { grep -Fq -- "$2" "$1" || { echo "missing regression guard: $2" >&2; exit 1; }; }

# Every helper invoked as a command must retain Git's executable bit. This
# catches release bundles that would pass content tests but fail on the host
# before the protected database backup can be created.
for helper in backup.sh restore.sh smoke-test.sh deployment-smoke.sh; do
  mode="$(git -C "$root" ls-files -s "scripts/$helper" | awk '{print $1}')"
  [[ "$mode" == 100755 ]] || { echo "deployment helper is not executable in Git: scripts/$helper ($mode)" >&2; exit 1; }
done

# Failed candidate deployments retain this protected record before any pull/build
# or migration, and only archive it after smoke success.
need "$deploy" 'pending-release.env'
need "$deploy" 'acquire_release_lock'
need "$rollback" 'acquire_release_lock'
need "$root/scripts/release-provenance.sh" '/run/lock/babagan-meeting-update.lock'
need "$root/scripts/release-provenance.sh" 'flock -n "$update_lock_fd"'
mapfile -t idle_checks < <(grep -nF 'require_idle_database "$volume/meetings.sqlite"' "$deploy" | cut -d: -f1)
(( idle_checks[0] < $(grep -nF 'backup_output=' "$deploy" | cut -d: -f1) ))
(( idle_checks[1] > $(grep -nF 'compose build --pull' "$deploy" | cut -d: -f1) ))
(( idle_checks[1] < $(grep -nF 'compose run --rm --no-deps api' "$deploy" | cut -d: -f1) ))
(( idle_checks[2] < $(grep -nF 'compose -f "$override" up' "$deploy" | cut -d: -f1) ))
need "$deploy" 'compose pull --policy missing caddy livekit coturn'
need "$deploy" 'coturn_image='
need "$deploy" 'for service in caddy api livekit web coturn'
need "$deploy" 'compose run --rm --no-deps api'
need "$deploy" 'mv "$pending" "$state_dir/releases/$sha.pending-completed.env"'
need "$deploy" 'VERSION_ID'
need "$deploy" 'PREVIOUS_API_IMAGE_ID'
need "$deploy" 'DATABASE_BACKUP_SHA256'
need "$deploy" '(( mem_kib >= 1153434 ))'
need "$deploy" 'LIVEKIT_NODE_IP must equal the confirmed target IP'
need "$deploy" 'source "$script_dir/image-policy.sh"'
need "$deploy" 'assert_minimum_image_version "$livekit_image" 1.11.0'
need "$deploy" 'Caddy image must remain pinned to the approved digest'
need "$deploy" 'Node image must remain pinned to the approved digest'
need "$compose_file" 'NODE_IMAGE: "${NODE_IMAGE:-node:24.15.0-alpine3.23@sha256:'
need "$compose_file" 'ALPINE_MIRROR: "${ALPINE_MIRROR:-https://mirrors.aliyun.com/alpine}"'
[[ "$(grep -Fc 'NPM_REGISTRY: "${NPM_REGISTRY:-https://registry.npmmirror.com}"' "$compose_file")" == 2 ]] || { echo 'npm mirror must be passed to both application builds' >&2; exit 1; }
need "$compose_file" 'CADDY_IMAGE: "${CADDY_IMAGE:-caddy:2.10.2-alpine@sha256:'
need "$api_dockerfile" 'ARG NODE_IMAGE=node:24.15.0-alpine3.23@sha256:'
need "$api_dockerfile" 'FROM ${NODE_IMAGE} AS build'
need "$api_dockerfile" 'ARG ALPINE_MIRROR=https://mirrors.aliyun.com/alpine'
need "$api_dockerfile" 'ARG NPM_REGISTRY=https://registry.npmmirror.com'
need "$api_dockerfile" 'pnpm config set registry "$NPM_REGISTRY"'
need "$api_dockerfile" 's#https://dl-cdn.alpinelinux.org/alpine#${ALPINE_MIRROR}#g'
need "$api_dockerfile" 'FROM ${NODE_IMAGE} AS runtime'
need "$api_dockerfile" 'pnpm --filter @meeting/contracts build'
need "$api_dockerfile" 'pnpm --filter @meeting/api --prod deploy /opt/api --legacy'
need "$web_dockerfile" 'ARG NODE_IMAGE=node:24.15.0-alpine3.23@sha256:'
need "$web_dockerfile" 'ARG CADDY_IMAGE=caddy:2.10.2-alpine@sha256:'
need "$web_dockerfile" 'ARG NPM_REGISTRY=https://registry.npmmirror.com'
need "$web_dockerfile" 'pnpm config set registry "$NPM_REGISTRY"'
need "$web_dockerfile" 'FROM ${NODE_IMAGE} AS build'
need "$web_dockerfile" 'FROM ${CADDY_IMAGE}'
need "$web_dockerfile" 'pnpm --filter @meeting/contracts build'
need "$deploy" '"$script_dir/deployment-smoke.sh"'
need "$deployment_smoke" 'SMOKE_NODE_IMAGE="$api_image"'
need "$root/scripts/smoke-test.sh" 'SMOKE_NODE_IMAGE'
need "$root/scripts/smoke-test.sh" '--user 0:0'
need "$root/scripts/smoke-test.sh" '--cap-drop ALL --security-opt no-new-privileges --read-only'
need "$root/scripts/smoke-test.sh" 'SMOKE_CORE_ONLY'
need "$root/scripts/smoke-test.sh" 'for websocket_attempt in 1 2 3'
need "$root/scripts/smoke-test.sh" 'sleep 5'
need "$rollback" 'SMOKE_CORE_ONLY=1'
need "$rollback" 'SMOKE_NODE_IMAGE="$PREVIOUS_API_IMAGE_TAG"'
need "$deploy" 'wss://meet.babagan.cloud/rtc'
need "$rollback" 'wss://meet.babagan.cloud/rtc'
need "$deploy" 'compose config | awk -v service="$1"'
need "$deploy" 'image_ref="babagan-meeting-$1:latest"'
need "$root/scripts/smoke-test.sh" 'SMOKE_REQUESTED_TURN_PROVIDER'
need "$deployment_smoke" 'cloudflare-sfu-check-cli.js'
need "$deployment_smoke" 'CLOUDFLARE_SFU_API_OK'

# The recovery path must be explicit; a normal rollback cannot accidentally use
# a pending deployment. Both database and image provenance are checked before
# compose stop or the SQLite replacement.
need "$rollback" '--recover-pending-deploy'
need "$rollback" 'source_record="$state_dir/pending-release.env"'
need "$rollback" 'sha256sum "$DATABASE_BACKUP"'
need "$rollback" 'recorded image tag does not resolve to its immutable ID'
checksum_line="$(grep -nF 'sha256sum "$DATABASE_BACKUP"' "$rollback" | head -n1 | cut -d: -f1)"
stop_line="$(grep -nF 'compose stop api' "$rollback" | head -n1 | cut -d: -f1)"
[[ -n "$checksum_line" && -n "$stop_line" && "$checksum_line" -lt "$stop_line" ]] || { echo 'checksum guard must run before destructive rollback' >&2; exit 1; }

# Execute the shared validation used by deploy/rollback under a mock Docker
# binary. This proves a missing first-deploy baseline is rejected, while a
# complete baseline and a complete pending-recovery record are accepted.
temp_dir="$(mktemp -d)"; trap 'rm -rf "$temp_dir"' EXIT
export BABAGAN_UPDATE_LOCK_FILE="$temp_dir/shared-update.lock"
# Git Bash has no util-linux flock; real exclusion is covered on Linux by
# update-release.test.py. Only mock coordination for these parser tests.
if ! command -v flock >/dev/null; then
  mkdir -p "$temp_dir/lock-bin"
  printf '#!/bin/bash\nexit 0\n' >"$temp_dir/lock-bin/flock"
  chmod 700 "$temp_dir/lock-bin/flock"
  export PATH="$temp_dir/lock-bin:$PATH"
fi
mkdir -p "$temp_dir/bin"
# Execute deploy.sh itself from an otherwise empty app root. Its baseline gate
# must stop before Docker/host preflights and before it creates var/, backups,
# or release state.
mkdir -p "$temp_dir/no-baseline/scripts"
cp "$deploy" "$temp_dir/no-baseline/scripts/deploy.sh"
cp "$image_policy" "$temp_dir/no-baseline/scripts/image-policy.sh"
cp "$firewall_attestation" "$temp_dir/no-baseline/scripts/firewall-attestation.sh"
cp "$root/scripts/release-provenance.sh" "$temp_dir/no-baseline/scripts/release-provenance.sh"
if bash "$temp_dir/no-baseline/scripts/deploy.sh" \
  --confirm-deploy aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --target-ip 203.0.113.10 \
  --smoke-token-file /not-read --network-evidence /not-read --cloudflare-evidence /not-read; then
  echo 'deploy incorrectly accepted a missing baseline release record' >&2; exit 1
fi
[[ ! -e "$temp_dir/no-baseline/var" ]] || { echo 'missing-baseline deploy created release or backup state' >&2; exit 1; }
bootstrap_output="$(bash "$temp_dir/no-baseline/scripts/deploy.sh" \
  --bootstrap-empty --confirm-deploy aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --target-ip 203.0.113.10 \
  --smoke-token-file /not-read --network-evidence /not-read --cloudflare-evidence /not-read 2>&1 || true)"
[[ "$bootstrap_output" != *'baseline current-release'* ]] || { echo 'explicit bootstrap path did not bypass baseline requirement' >&2; exit 1; }
[[ ! -e "$temp_dir/no-baseline/var" ]] || { echo 'bootstrap host-preflight failure created release or backup state' >&2; exit 1; }
cat >"$temp_dir/bin/docker" <<'EOF'
#!/usr/bin/env bash
[[ "$1" == image && "$2" == inspect ]] || exit 90
printf '%s\n' sha256:immutable
EOF
chmod 700 "$temp_dir/bin/docker"
cat >"$temp_dir/bin/stat" <<'EOF'
#!/usr/bin/env bash
[[ "$1" == -c && "$2" == '%a' ]] && { printf '%s\n' 600; exit 0; }
exec /usr/bin/stat "$@"
EOF
chmod 700 "$temp_dir/bin/stat"
PATH="$temp_dir/bin:$PATH"
# shellcheck source=release-provenance.sh
source "$root/scripts/release-provenance.sh"
if load_verified_baseline_release "$temp_dir/no-current-release.env"; then
  echo 'missing baseline release record was incorrectly accepted' >&2; exit 1
fi
cat >"$temp_dir/current-release.env" <<'EOF'
RELEASE_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
API_IMAGE_TAG=meeting-api:baseline
API_IMAGE_ID=sha256:immutable
WEB_IMAGE_TAG=meeting-web:baseline
WEB_IMAGE_ID=sha256:immutable
CADDY_IMAGE_TAG=meeting-caddy:baseline
CADDY_IMAGE_ID=sha256:immutable
LIVEKIT_IMAGE_TAG=meeting-livekit:baseline
LIVEKIT_IMAGE_ID=sha256:immutable
EOF
sed -i 's/\r$//' "$temp_dir/current-release.env"
chmod 600 "$temp_dir/current-release.env"
load_verified_baseline_release "$temp_dir/current-release.env"
fail() { echo "$*" >&2; exit 1; }
occupancy="$temp_dir/meetings.sqlite"
sqlite3 "$occupancy" "CREATE TABLE meetings(status TEXT);"
require_idle_database "$occupancy"
for status in created active grace ended expired; do
  sqlite3 "$occupancy" "DELETE FROM meetings; INSERT INTO meetings VALUES ('$status');"
  if (require_idle_database "$occupancy"); then
    [[ "$status" == ended || "$status" == expired ]] || exit 1
  else
    [[ "$status" == created || "$status" == active || "$status" == grace ]] || exit 1
  fi
done
if (require_idle_database "$temp_dir/absent.sqlite"); then echo 'unreadable database accepted' >&2; exit 1; fi
[[ ! -e "$temp_dir/absent.sqlite" ]]

# Reconfirming B must retain its direct predecessor, even if the host could
# rebuild B into different images. No backup, build, or migration is needed.
same="$temp_dir/no-baseline"
mkdir -p "$same/var/releases" "$same/bin"
cp "$temp_dir/current-release.env" "$same/var/releases/current-release.env"
echo 'PREVIOUS_RELEASE_SHA=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' >>"$same/var/releases/current-release.env"
cp "$same/var/releases/current-release.env" "$same/expected.env"
printf '#!/bin/bash\necho aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' >"$same/bin/git"
printf '#!/bin/bash\n[[ "$1" == inspect || "$1 $2" == "image inspect" ]] || exit 1\necho sha256:immutable\n' >"$same/bin/docker"
chmod 700 "$same/bin/"*
PATH="$same/bin:$PATH" bash "$same/scripts/deploy.sh" --confirm-deploy aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  --target-ip 203.0.113.10 --smoke-token-file /not-read --network-evidence /not-read --cloudflare-evidence /not-read
cmp "$same/expected.env" "$same/var/releases/current-release.env"
[[ ! -e "$same/var/backups" && ! -e "$same/var/releases/pending-release.env" ]]
cat >"$temp_dir/pending-release.env" <<'EOF'
RECORD_STATE=pending
CANDIDATE_SHA=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
PREVIOUS_RELEASE_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
DATABASE_BACKUP=/protected/meetings.sqlite
DATABASE_BACKUP_SHA256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
PREVIOUS_API_IMAGE_TAG=meeting-api:baseline
PREVIOUS_API_IMAGE_ID=sha256:immutable
PREVIOUS_WEB_IMAGE_TAG=meeting-web:baseline
PREVIOUS_WEB_IMAGE_ID=sha256:immutable
PREVIOUS_CADDY_IMAGE_TAG=meeting-caddy:baseline
PREVIOUS_CADDY_IMAGE_ID=sha256:immutable
PREVIOUS_LIVEKIT_IMAGE_TAG=meeting-livekit:baseline
PREVIOUS_LIVEKIT_IMAGE_ID=sha256:immutable
EOF
sed -i 's/\r$//' "$temp_dir/pending-release.env"
chmod 600 "$temp_dir/pending-release.env"
load_verified_pending_deployment "$temp_dir/pending-release.env"
sed -i '/PREVIOUS_WEB_IMAGE_ID/d' "$temp_dir/pending-release.env"
if load_verified_pending_deployment "$temp_dir/pending-release.env"; then
  echo 'incomplete pending recovery record was incorrectly accepted' >&2; exit 1
fi
cat >"$temp_dir/bootstrap-pending.env" <<'EOF'
RECORD_STATE=bootstrap-pending
BOOTSTRAP_EMPTY=1
CANDIDATE_SHA=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
EOF
sed -i 's/\r$//' "$temp_dir/bootstrap-pending.env"
chmod 600 "$temp_dir/bootstrap-pending.env"
load_verified_pending_deployment "$temp_dir/bootstrap-pending.env"
[[ "$IS_BOOTSTRAP_PENDING" == 1 ]] || { echo 'bootstrap pending record was not identified' >&2; exit 1; }
# Cross-role schemas are mutually exclusive: a pending transaction cannot be
# accepted as a baseline release, and bootstrap cannot carry predecessor state.
if load_verified_baseline_release "$temp_dir/bootstrap-pending.env"; then echo 'bootstrap transaction was accepted as baseline' >&2; exit 1; fi
# A tampered baseline must never be sourced. The payload would create this
# sentinel if record parsing evaluated shell syntax. Run deploy.sh itself and
# ensure it fails without deployment state or any payload side effect.
mkdir -p "$temp_dir/tampered/scripts" "$temp_dir/tampered/var/releases"
cp "$deploy" "$temp_dir/tampered/scripts/deploy.sh"
cp "$image_policy" "$temp_dir/tampered/scripts/image-policy.sh"
cp "$firewall_attestation" "$temp_dir/tampered/scripts/firewall-attestation.sh"
cp "$root/scripts/release-provenance.sh" "$temp_dir/tampered/scripts/release-provenance.sh"
printf 'RELEASE_SHA=$(touch %s)\n' "$temp_dir/tampered-write-sentinel" >"$temp_dir/tampered/var/releases/current-release.env"
if bash "$temp_dir/tampered/scripts/deploy.sh" \
  --confirm-deploy aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --target-ip 203.0.113.10 \
  --smoke-token-file /not-read --network-evidence /not-read --cloudflare-evidence /not-read; then
  echo 'deploy incorrectly accepted a tampered baseline release record' >&2; exit 1
fi
[[ ! -e "$temp_dir/tampered-write-sentinel" ]] || { echo 'tampered record payload was executed' >&2; exit 1; }
[[ ! -e "$temp_dir/tampered/var/backups" && ! -e "$temp_dir/tampered/var/releases/pending-release.env" ]] || { echo 'tampered baseline deploy created deployment state' >&2; exit 1; }

# Invoke rollback.sh's destructive bootstrap branch with a Docker mock. A
# replaced/foreign volume must stop before compose down or volume rm; the exact
# recorded marker/label/mountpoint is the only case permitted to remove it.
recovery_app="$temp_dir/recovery-app"; mkdir -p "$recovery_app/scripts" "$recovery_app/infra" "$recovery_app/var/releases" "$recovery_app/bin"
cp "$rollback" "$recovery_app/scripts/rollback.sh"; cp "$root/scripts/release-provenance.sh" "$recovery_app/scripts/release-provenance.sh"
printf 'x\n' >"$recovery_app/infra/docker-compose.yml"; printf 'x\n' >"$recovery_app/infra/.env.production"; printf 'token\n' >"$recovery_app/token"
cat >"$recovery_app/bin/stat" <<'EOF'
#!/usr/bin/env bash
[[ "$1" == -c && "$2" == '%a' ]] && { printf '600\n'; exit 0; }; exec /usr/bin/stat "$@"
EOF
cat >"$recovery_app/bin/sqlite3" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat >"$recovery_app/bin/docker" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$MOCK_DOCKER_LOG"
if [[ "$1" == image && "$2" == inspect ]]; then echo sha256:immutable; exit 0; fi
if [[ "$1" == compose ]]; then
  [[ "$*" != *" ps -q "* ]] || echo test-container
  exit 0
fi
if [[ "$1" == inspect ]]; then echo healthy; exit 0; fi
if [[ "$1" == volume && "$2" == inspect ]]; then
  if [[ "$MOCK_VOLUME_MODE" == foreign ]]; then
    [[ "$4" == *Labels* ]] && { printf 'foreign-project\n'; exit 0; }; printf '%s\n' /foreign/replaced; exit 0
  fi
  if [[ "$MOCK_VOLUME_MODE" == replaced-after-down ]] && grep -Eq 'compose .* down' "$MOCK_DOCKER_LOG"; then
    [[ "$4" == *Labels* ]] && { printf 'foreign-project\n'; exit 0; }; printf '%s\n' /foreign/replaced; exit 0
  fi
  [[ "$4" == *Labels* ]] && { printf 'babagan-meeting\n'; exit 0; }; printf '%s\n' "$MOCK_CANDIDATE_MOUNT"; exit 0
fi
if [[ "$1" == volume && "$2" == rm ]]; then exit 0; fi
exit 90
EOF
chmod 700 "$recovery_app/bin"/*
candidate_sha=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
write_bootstrap_pending() {
  cat >"$recovery_app/var/releases/pending-release.env" <<EOF
RECORD_STATE=bootstrap-pending
BOOTSTRAP_EMPTY=1
CANDIDATE_SHA=$candidate_sha
BOOTSTRAP_VOLUME_NAME=babagan-meeting_api-data
BOOTSTRAP_VOLUME_MOUNTPOINT=$1
BOOTSTRAP_VOLUME_PROJECT=babagan-meeting
BOOTSTRAP_VOLUME_MARKER_ID=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
EOF
  sed -i 's/\r$//' "$recovery_app/var/releases/pending-release.env"
}
write_bootstrap_pending /candidate/recorded
refuse_rollback() {
  local output
  if output="$(PATH="$recovery_app/bin:$PATH" MOCK_DOCKER_LOG="$recovery_app/refused.log" \
    bash "$recovery_app/scripts/rollback.sh" --target-release-sha "$candidate_sha" --confirm-rollback "$candidate_sha" \
      --smoke-token-file "$recovery_app/token" 2>&1)"; then echo 'unsafe rollback accepted' >&2; exit 1; fi
  [[ "$output" == *"$1"* && ! -e "$recovery_app/refused.log" ]] || { echo "$output" >&2; exit 1; }
}
printf '#!/bin/bash\nexit 1\n' >"$recovery_app/bin/flock"; chmod 700 "$recovery_app/bin/flock"
refuse_rollback 'another deployment/update is running'
rm "$recovery_app/bin/flock"
refuse_rollback 'a deployment is pending'
touch "$recovery_app/var/releases/update-pending.json"
refuse_rollback 'an application update is pending'
rm "$recovery_app/var/releases/update-pending.json"
foreign_log="$recovery_app/foreign.log"
if PATH="$recovery_app/bin:$PATH" MOCK_DOCKER_LOG="$foreign_log" MOCK_VOLUME_MODE=foreign MOCK_CANDIDATE_MOUNT=/candidate/recorded \
  bash "$recovery_app/scripts/rollback.sh" --recover-pending-deploy --target-release-sha "$candidate_sha" --confirm-rollback "$candidate_sha" --smoke-token-file "$recovery_app/token"; then
  echo 'foreign bootstrap volume was incorrectly recovered' >&2; exit 1
fi
! grep -Eq 'compose .* down|volume rm' "$foreign_log" || { echo 'foreign bootstrap volume triggered destructive Docker action' >&2; exit 1; }
candidate_mount="$recovery_app/candidate-volume"; mkdir -p "$candidate_mount"
marker_id=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
printf 'CANDIDATE_SHA=%s\nMARKER_ID=%s\n' "$candidate_sha" "$marker_id" >"$candidate_mount/.babagan-bootstrap-$marker_id"
write_bootstrap_pending "$candidate_mount"
success_log="$recovery_app/success.log"
sed "s/^RELEASE_SHA=.*/RELEASE_SHA=$candidate_sha/" "$temp_dir/current-release.env" >"$recovery_app/var/releases/current-release.env"
PATH="$recovery_app/bin:$PATH" MOCK_DOCKER_LOG="$success_log" MOCK_VOLUME_MODE=candidate MOCK_CANDIDATE_MOUNT="$candidate_mount" \
  bash "$recovery_app/scripts/rollback.sh" --recover-pending-deploy --target-release-sha "$candidate_sha" --confirm-rollback "$candidate_sha" --smoke-token-file "$recovery_app/token"
grep -Eq 'compose .* down' "$success_log" && grep -Fq 'volume rm babagan-meeting_api-data' "$success_log" || { echo 'recorded bootstrap volume was not cleaned up' >&2; exit 1; }
[[ ! -e "$recovery_app/var/releases/current-release.env" && ! -e "$recovery_app/var/releases/pending-release.env" ]]
# Marker must exist and bind both candidate SHA and marker ID before down.
rm -f "$candidate_mount/.babagan-bootstrap-$marker_id"; write_bootstrap_pending "$candidate_mount"
unmarked_log="$recovery_app/unmarked.log"
if PATH="$recovery_app/bin:$PATH" MOCK_DOCKER_LOG="$unmarked_log" MOCK_VOLUME_MODE=candidate MOCK_CANDIDATE_MOUNT="$candidate_mount" \
  bash "$recovery_app/scripts/rollback.sh" --recover-pending-deploy --target-release-sha "$candidate_sha" --confirm-rollback "$candidate_sha" --smoke-token-file "$recovery_app/token"; then echo 'unmarked volume was incorrectly recovered' >&2; exit 1; fi
! grep -Eq 'compose .* down|volume rm' "$unmarked_log" || { echo 'unmarked volume triggered destructive action' >&2; exit 1; }
printf 'CANDIDATE_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nMARKER_ID=%s\n' "$marker_id" >"$candidate_mount/.babagan-bootstrap-$marker_id"; write_bootstrap_pending "$candidate_mount"
mismatch_log="$recovery_app/mismatch.log"
if PATH="$recovery_app/bin:$PATH" MOCK_DOCKER_LOG="$mismatch_log" MOCK_VOLUME_MODE=candidate MOCK_CANDIDATE_MOUNT="$candidate_mount" \
  bash "$recovery_app/scripts/rollback.sh" --recover-pending-deploy --target-release-sha "$candidate_sha" --confirm-rollback "$candidate_sha" --smoke-token-file "$recovery_app/token"; then echo 'mismatched marker was incorrectly recovered' >&2; exit 1; fi
! grep -Eq 'compose .* down|volume rm' "$mismatch_log" || { echo 'mismatched marker triggered destructive action' >&2; exit 1; }
printf 'CANDIDATE_SHA=%s\nMARKER_ID=%s\n' "$candidate_sha" "$marker_id" >"$candidate_mount/.babagan-bootstrap-$marker_id"; write_bootstrap_pending "$candidate_mount"
replaced_log="$recovery_app/replaced-after-down.log"
if PATH="$recovery_app/bin:$PATH" MOCK_DOCKER_LOG="$replaced_log" MOCK_VOLUME_MODE=replaced-after-down MOCK_CANDIDATE_MOUNT="$candidate_mount" \
  bash "$recovery_app/scripts/rollback.sh" --recover-pending-deploy --target-release-sha "$candidate_sha" --confirm-rollback "$candidate_sha" --smoke-token-file "$recovery_app/token"; then echo 'post-down replaced volume was incorrectly recovered' >&2; exit 1; fi
grep -Eq 'compose .* down' "$replaced_log" && ! grep -Fq 'volume rm babagan-meeting_api-data' "$replaced_log" || { echo 'post-down replacement did not stop before volume removal' >&2; exit 1; }
# Interrupt after installing B's current record. Recovery must atomically
# restore A's verified record before archiving the pending transaction.
state="$recovery_app/var/releases"
target_sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
mkdir -p "$state/releases"
cp "$temp_dir/current-release.env" "$state/releases/$target_sha.env"
sed "s/^RELEASE_SHA=.*/RELEASE_SHA=$candidate_sha/" "$temp_dir/current-release.env" >"$state/current-release.env"
echo old >"$recovery_app/old.sqlite"
echo new >"$candidate_mount/meetings.sqlite"
sha256sum "$recovery_app/old.sqlite" >"$recovery_app/old.sqlite.sha256"
{
  printf 'RECORD_STATE=pending\nCANDIDATE_SHA=%s\n' "$candidate_sha"
  printf 'DATABASE_BACKUP=%s\nDATABASE_BACKUP_SHA256=%s\n' "$recovery_app/old.sqlite" "$(awk '{print $1}' "$recovery_app/old.sqlite.sha256")"
  sed 's/^/PREVIOUS_/' "$temp_dir/current-release.env"
} >"$state/pending-release.env"
printf '#!/bin/bash\necho "Backup created: $1"\n' >"$recovery_app/scripts/backup.sh"
printf '#!/bin/bash\necho "Verified restore created: $1"\n' >"$recovery_app/scripts/restore.sh"
printf '#!/bin/bash\nexit 0\n' >"$recovery_app/scripts/smoke-test.sh"
printf '#!/bin/bash\nexit 0\n' >"$recovery_app/bin/chown"
chmod 700 "$recovery_app/scripts/"*.sh "$recovery_app/bin/chown"
PATH="$recovery_app/bin:$PATH" MOCK_DOCKER_LOG="$success_log" MOCK_VOLUME_MODE=candidate MOCK_CANDIDATE_MOUNT="$candidate_mount" \
  bash "$recovery_app/scripts/rollback.sh" --recover-pending-deploy --target-release-sha "$target_sha" --confirm-rollback "$target_sha" --smoke-token-file "$recovery_app/token"
cmp "$state/releases/$target_sha.env" "$state/current-release.env"
cmp "$recovery_app/old.sqlite" "$candidate_mount/meetings.sqlite"
[[ ! -e "$state/pending-release.env" ]]
echo 'deployment transaction/provenance regression checks passed'
