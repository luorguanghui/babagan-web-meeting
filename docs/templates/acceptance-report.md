# Meeting Acceptance Report

## Release identity

| Field | Value |
|---|---|
| Web Git SHA and public asset digest | |
| API Git SHA, image ID, and Compose chain | |
| Windows build SHA, version, update sequence, runtime, and installed Agent version | |
| Android build SHA, version, version code, WebView, and APK signing identity | |
| Release record and signed client manifests | |
| Deployment timestamp (UTC) | |
| Environment / target URL | |
| Operator | |

## Test environment

| Field | Value |
|---|---|
| Server specification (CPU, RAM, disk, OS) | |
| Public network paths (HTTPS, WSS, UDP direct, TURN/UDP 443, RTC/TCP 7881) | |
| Each sender and receiver's role, OS, app/browser version, runtime, and GPU | |
| Requested capture source, engine, codec, quality, bitrate cap, and transport | |
| Observed selected candidate pair, address family, media protocol, encoder, decoder, and renderer | |
| Foreground/background and shared audio state, content stimulus, and sampling interval | |
| Test admin credential source (do not record the secret) | |

## Automated and manual evidence

| Check | Command / evidence path | Result | UTC timestamp |
|---|---|---|---|
| Unit, integration, typecheck, lint and build | | | |
| Chrome E2E | | | |
| Edge E2E | | | |
| HTTPS/WSS/health/ports and authenticated coturn smoke | | | |
| Optional SFU direct/gateway authentication, or MoQ capability | | | |
| Three-room admission, fourth-room conflict, and room isolation | | | |
| Five-way microphone acceptance | | | |
| Standard 1080p30 screen share | | | |
| Motion 1080p60 screen share | | | |
| System/tab audio guidance | | | |
| Reconnect within 10 seconds | | | |
| Direct UDP, coturn, and RTC/TCP paths | | | |
| On-demand LiveKit publication and last subscriber leaving | | | |
| Optional Cloudflare SFU/MoQ media, audio, and recovery | | | |
| Windows native RTP, browser/WebView, and physical Android | | | |
| Two receivers during a route change, including unaffected receiver | | | |
| Meeting remote-control consent, revocation, and reconnect | | | |
| Personal device control, relay, and supported clipboard/file actions | | | |

## Media and motion statistics

Use matched sender and receiver samples for each viewer and media generation. Record the content, capture conditions, warm-up exclusions, resets, missing fields and valid sample counts.

| Field | Value / evidence file |
|---|---|
| Viewer link key and media generation | |
| Selected ICE pair RTT and arrival jitter | |
| Inbound packet loss | |
| Outbound packet loss | |
| Requested bitrate cap, available outgoing estimate, encoding target, and actual sent/received video rates | |
| Distinct source frames, encoded FPS, frames sent, complete frames received, decoded FPS, and presented FPS | |
| QP and resolution, encode/decode time, and pacing or queue drops | |
| Jitter-buffer delay, first frame, longest presentation gap, and recovery time | |
| Motion and background detail before, during, and after identical drag, scroll, or scene change | |
| Concealed audio samples / quality observations | |

## Remote input and visible feedback

Match the input sequence, grant, media generation, clock alignment method and actual route. Measure visible response to the target application's change and record failures.

| Field | Value / evidence file |
|---|---|
| Input type, scheduling or coalescing, host queue, and native submission | |
| Active-grant input confirmation P90/P99, valid samples, and unconfirmed inputs | |
| Input-to-first-visible-response P50/P95/P99, dropouts, and timeouts | |
| Target application redraw, source capture, encoding, receive, decode, and presentation | |
| Direct/relay route, native/browser playback, audio state, consent and re-grant | |

## Two-hour load and stability evidence

| Field | Value / evidence file |
|---|---|
| Scenario (five microphones, one 1080p60 screen, four subscribers) | |
| Three concurrent full rooms, shared screens, and forced coturn | |
| CPU sustained / peak | |
| RSS sustained / peak | |
| First and last 30-minute memory averages | |
| Container restarts / OOM events | |
| Outbound bandwidth / packet loss | |
| TURN allocations, relay port occupancy, first frames and route recovery by room | |
| API 5xx count | |
| Result against release thresholds | |

## Failure and recovery evidence

| Field | Value / evidence path |
|---|---|
| Failed checks, traces and correlation IDs (no secrets or media) | |
| SQLite backup checksum | |
| Restore rehearsal result | |
| Rollback rehearsal result | |
| Rollback result / final health and smoke result | |

## Approval

| Role | Name | Decision | Date |
|---|---|---|---|
| Technical approver | | Approved / rejected | |
| Service owner | | Approved / rejected | |
