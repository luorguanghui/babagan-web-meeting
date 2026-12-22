# Production rollback record

This file describes guarded recovery. It is not evidence that a rollback was executed. Do not roll back during an active meeting. Do not use git reset --hard, delete images, or delete backups as a recovery shortcut.

## One-click update rollback

For releases made by `scripts/update.sh`, use the release directory and `rollback.sh` referenced by `var/releases/current-update.json` or `var/releases/update-pending.json`. This restores the actual previous image IDs for the updated API and/or Web services with the recorded Compose chain. It does not replace the SQLite database. Retain the protected database backup and inspect migration compatibility before deciding on any database restoration. A failed update keeps its pending record until the operator has verified recovery and archived it.

New release directories include `rollback-helper.py`. Keep it alongside `pending.json`, `previous-images.yml` and the launch script. The helper takes the deployment lock, checks ownership and configuration, and refuses an API rollback while a meeting is open. After successful health and image checks it records `application-rolled-back` in `manual-rollback.json` and `current-update.json`. Earlier generated scripts lack these checks.

Do not use an older `current-release.env` to recover an installation changed by one-click updates or release overlays. The rest of this runbook applies to the guarded full-deployment `.env` records.

## Before any rollback

Confirm all of these first:

- Select the recovery record first. A committed release or an ordinary pending deployment names a direct predecessor. A bootstrap-pending record names the failed candidate.
- The confirmation argument repeats exactly the same full 40-character lowercase SHA.
- The production env file is mode 600 and Compose configuration validates.
- When there is a predecessor, verify its recorded database backup and checksum sidecar. An empty bootstrap uses the recorded volume identity and transaction marker.
- When there is a predecessor, verify that each image tag resolves to the recorded immutable ID.
- The smoke token file is non-empty, mode 600, and not expired. Generate a fresh token from the current API image before rollback if necessary.
- Preserve the failed release output, including the authenticated coturn ICE and any configured Cloudflare SFU API check, before changing state.
- There is no active meeting or planned destructive migration window.

Full rollback consumes the supplied smoke token directly, so confirm it remains valid. The core-only check covers the SPA, health, authenticated LiveKit WebSocket and blocked public TCP ports. Record authenticated coturn ICE, any configured SFU API check and actual media separately when verifying the recovered installation. Normal deployment smoke obtains a new token from a disposable meeting.

## Roll back a committed release

The current release record must name the requested SHA as its direct predecessor. Run from the confirmed installation directory. The examples below use `/opt/babagan-web-meeting`.

~~~bash
cd /opt/babagan-web-meeting
TARGET_SHA='<current-release.env 中的 PREVIOUS_RELEASE_SHA>'
sudo bash scripts/rollback.sh \
  --target-release-sha "$TARGET_SHA" \
  --confirm-rollback "$TARGET_SHA" \
  --smoke-token-file /root/babagan-secrets/smoke-token
~~~

The script:

1. Validates the current release record, direct-predecessor relationship, image IDs, env mode and smoke-token mode.
2. Creates an additional backup of the live database.
3. Verifies and restores the recorded pre-deploy SQLite backup into a new file.
4. Stops the API, swaps the reviewed database after checksum verification, and starts the recorded predecessor image tags.
5. Waits for caddy, api, livekit and web to become healthy.
6. Runs core-only smoke, including authenticated RTC WebSocket verification.
7. Updates current-release.env only after health and smoke pass, then writes a mode-600 rollback log.

A health or smoke failure can leave the predecessor images running against the restored database while the release record remains unchanged. The script retains the pre-rollback database, backup and logs. Keep the site in maintenance, identify the authoritative data and choose the image and database recovery together before reopening writes. [Recovery procedure](../04-deployment-and-operations.md#6-回滚备份与恢复)

## Recover a pending full deployment

When `pending-release.env` represents an ordinary full deployment, take `PREVIOUS_RELEASE_SHA` from that pending record. Use the same full-rollback arguments above and add `--recover-pending-deploy`. A successful recovery archives that pending record. Confirm the recovered services and release state before reopening writes.

## Recover a failed empty-server bootstrap

Use this only when var/releases/pending-release.env has RECORD_STATE=bootstrap-pending and the candidate volume/marker still matches the recorded Compose ownership. The target SHA is the failed candidate, not a predecessor:

~~~bash
cd /opt/babagan-web-meeting
FAILED_SHA='<pending-release.env 中的 CANDIDATE_SHA>'
sudo bash scripts/rollback.sh \
  --recover-pending-deploy \
  --target-release-sha "$FAILED_SHA" \
  --confirm-rollback "$FAILED_SHA" \
  --smoke-token-file /root/babagan-secrets/smoke-token
~~~

The script stops only the managed Compose stack, rechecks the candidate volume mountpoint, ownership label and marker, removes that recorded candidate volume, archives the pending record and leaves no release active. A replaced, foreign, unmarked or mismatched volume is refused and left intact.

## What to preserve

Keep these artifacts outside Git:

- failed release SHA, predecessor/candidate SHA, operator and UTC start/finish;
- rollback log under var/releases/rollback;
- the recorded pre-deploy backup and checksum;
- the additional pre-rollback backup and checksum;
- restored database path and integrity-check result;
- override file, image IDs, docker compose ps and service logs;
- health endpoint, smoke output and duration.

Do not delete old image tags or backups after a rollback. Retention cleanup is a separate, reviewed maintenance task.

## Backup and restore tools

Online SQLite backup:

~~~bash
sudo bash scripts/backup.sh \
  /var/lib/docker/volumes/babagan-meeting_api-data/_data/meetings.sqlite \
  /opt/babagan-web-meeting/var/backups 7
~~~

Verified restore creates a new file and never replaces the live database:

~~~bash
sudo bash scripts/restore.sh \
  /opt/babagan-web-meeting/var/backups/meetings-<UTC>.sqlite \
  /opt/babagan-web-meeting/var/restore
~~~

Review the checksum and `PRAGMA integrity_check` before any explicit file swap in a stopped-API maintenance window. For cross-host DNS rollback, use the [migration procedure](server-migration.md#验收与失败回退) to identify the authoritative database and prevent both sites from taking writes.
