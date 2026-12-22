# Cloudflare TURN observation acceptance — 2026-09-03

> Archived decision for the September 2026 Cloudflare TURN provider. Its observation gate remained open at the time. The current TURN credential route serves coturn. Use the current [P2P design](../07-p2p-screen-share-design.md) and [acceptance plan](../05-test-and-acceptance.md) for new releases.

## Decision

**Manual observation was pending at the time.** The real-provider loopback feasibility
gate is recorded in
[the loopback report](./cloudflare-turn-loop-probe-2026-09-03.md), but this run
did not have an authenticated live meeting with an active Cloudflare screen
share.

On 2026-09-05 the operator explicitly selected `control` despite the pending
observation gate. The candidate constructor enabled control. This task recorded no deployment of that change. The candidate's rollback was the single
`cloudflareTurnControlMode: 'observe'` setting.

## Why the observation gate is pending

The available Edge session had no authenticated meeting tab at the time of
the code verification, and no new external meeting was created as part of
this continuation. Without a real sharer/viewer session, there is no honest
evidence for media FPS, output resolution, dynamic transport cap, or cleanup
after stopping a share.

## Manual evidence requested at the time

Run one Cloudflare TURN screen share in current Chrome or Edge and record only
sanitized values:

- selected provider and relay protocol;
- probe status and three stable capacity results, with median dispersion;
- fixed profile target and observed dynamic transport cap;
- actual outgoing bitrate, encoder target, FPS, output resolution, and scale;
- sender parameter writes in observation mode (the probe must not change them);
- closed state for both probe connections, both DataChannels, timers, and TURN
  allocations after the share stops.

Do not record ICE credentials, participant identities, candidate addresses,
SDP, screen content, or cookies. A probe error must leave the TURN media
connection and the current sender parameters untouched. If any check fails,
restore observation mode before deployment.
