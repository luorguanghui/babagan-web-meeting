# Babagan Windows desktop client

The client uses a native WinForms window with Microsoft WebView2. The meeting UI loads from `https://meet.babagan.cloud`. It uses an authenticated local capture helper and supports NVENC screen sharing over GStreamer WebRTC RTP. The public website also provides a separate native capture component for Edge.

Minimizing the meeting window keeps it available from the Windows taskbar. Closing it keeps Babagan running in the notification area. Double-click its tray icon to restore the same window, or right-click it to enable startup for the current Windows account or exit the client. With startup enabled, Babagan starts in the tray when you sign in. To apply a prepared update immediately, exit from the tray menu and then start Babagan again. [Windows sign-in startup](https://learn.microsoft.com/en-us/windows/win32/setupapi/run-and-runonce-registry-keys)

Personal-device control has separate account, device and session checks. It can use a TURN relay. Meeting control requires a verified direct path and a fresh grant. For shared sound, compare the running receiver version with the [release baseline](../../../docs/runbooks/babagan-handoff.md). See the [Opus clock regression](../../../docs/acceptance/meeting-audio-2026-12-16.md) for startup order and output timing checks.

The Windows client uses interface-scoped DNS and binds its first-party HTTPS and WebSocket connections, the updater, and native P2P UDP sockets to eligible physical interfaces. Windows PPPoE is supported when the active dial-up entry and its negotiated address match the interface. WebView2 validates the original server certificate. Starting with 0.1.90 the native receiver binds its ICE agent to physical adapter addresses. The meeting page requests a per-meeting, authenticated loopback TURN/TCP endpoint for the first-party LiveKit room. The Windows worker sends encrypted media through the selected IPv4 interface only to the RTC host's UDP ports 50000–60000. This requires physical IPv4 connectivity and allowed UDP to the SFU. The local endpoint is independent of the screen punch process and expires on room exit. Browser-only P2P fallback video can still follow Windows routes. [Windows PPPoE connections](https://learn.microsoft.com/en-us/windows/win32/rras/point-to-point-protocol-over-ethernet-connections) · [Windows interface-scoped DNS](https://learn.microsoft.com/en-us/windows/desktop/api/windns/ns-windns-dns_query_request) · [Windows VPN routing](https://learn.microsoft.com/en-us/windows/security/operating-system-security/network-security/vpn/vpn-routing)

Windows 0.1.109 adds two independent meeting routes. `meeting.moq` starts `Babagan.MoqTransport.exe`, which accepts one authenticated loopback QMux session for the trusted meeting origin. It races physical IPv4 and IPv6 QUIC handshakes to the fixed Cloudflare draft-18 relay. Only the TLS winner receives the short-lived connection token. `meeting.sfu` uses a separate instance of the P2P worker for browser WebRTC. Its only allowed media endpoint is the observed Cloudflare SFU candidate `141.101.90.0:1473/udp`. A change in the provider's SDP falls back to regular ICE. Native GStreamer still binds its own adapters. Neither route changes the system proxy or VPN settings.

Build the Windows package for the version in [Package.cs](Package.cs) from the repository root with PowerShell 7. Install Go 1.26.1 or later and Visual Studio C++ x64 Build Tools. Add `go.exe` to PATH or set `BABAGAN_GO` to its absolute path. For a new release, choose a sequence above the current signed feed.

```powershell
./scripts/prepare-gstreamer-runtime.ps1
$sequence = [long](Read-Host "Enter the verified next Windows release sequence")
./scripts/build-desktop-client.ps1 -Sequence $sequence -GStreamerRuntime output/gstreamer-portable
```

Fresh builds use `output/development`. Set `BABAGAN_DEVELOPMENT_ROOT` to share a persistent development directory across checkouts. The default resolver also recognizes existing Go, Android and Rust tools in `%LOCALAPPDATA%/BabaganDevelopment`. The independent `BABAGAN_GST_RTP_BUILD_ROOT` override still takes an ASCII path. Keep toolchains separate from disposable `pacer-cargo-target` output. Run `./scripts/gst-rust-cache.test.ps1` to check recovery after a junction target or toolchain binary disappears.

The GStreamer build compiles libnice 0.1.24 for the native UDP adapter with MSVC x64, Python 3.12 and Git. It compares export ordinals and imported DLLs with the stock library and verifies which DLL webrtcbin actually loads. The build checks the files selected from the pinned wheels and the final payload against `scripts/windows-payload.mjs`. Review changes to this inventory and rerun media tests when updating the runtime. License texts and the versioned source URL ship with the application.

The build pins and verifies the WebView2 SDK NuGet archive and embeds the repository's **public** update key. It requires the existing workspace Node dependencies and the Windows .NET Framework compiler; it does not require a .NET SDK or install a global runtime. The private release key is never packaged.

Outputs under `output/desktop-client/`:

- `BabaganClientSetup-<version>.exe` installs the embedded client payload for the current Windows user and can install or upgrade the optional privileged remote assistance service.
- `client.zip`: immutable update payload, without Node/FFmpeg or mutable WebView profile data.
- `third-party-sources.zip` contains the original media library sources, patches and rebuild scripts. Publish it alongside the installer and update ZIP. The release manifest authenticates all three files.
- `release.json`: artifact hashes, sizes, source commit, dirty flag, and release sequence.

The installer reuses compatible Node 24, FFmpeg with `ddagrab dup_frames`, and an existing Evergreen WebView2 Runtime. It also searches the previous Edge helper installation for reusable dependencies. Missing dependencies are downloaded only from pinned Babagan HTTPS URLs. `runtime-artifacts.json` identifies the unchanged, Microsoft-signed WebView2 installer that the server must mirror.

Update staging removes the consumed archive after the verified candidate is saved. The client removes obsolete versions after the launcher confirms a healthy start. Active runtime dependencies and pending updates are retained.

Installation uses `%LOCALAPPDATA%/Babagan/DesktopClient`. The root `Babagan.exe` is a stable bootstrap. Versioned application files live beneath `versions/` and `current.json` is replaced atomically. The preceding version is retained until startup succeeds. An owned child must initialize WebView2 and the helper within 35 seconds before the bootstrap accepts a pending version. Otherwise it restores the preceding version while retaining the highest sequence.

The installer registers `Babagan.Uninstall.exe` under the current user's Windows Uninstall key. A healthy client refreshes this registration after an update, including migration from older launchers. A confirmation dialog offers separate choices for local data and the machine-wide service. Cancelling elevation keeps the client installed. The diagnostic `--verify-package` mode never registers a product, creates shortcuts or requests a service change.

The homepage installers since version 0.1.7 embed `scripts/windows-update-public-key.json` and use `/downloads/clients/windows-current/stable.json`. Use the current installer to migrate from a build using the original signing key. The verifier checks RSASSA-PKCS1-v1_5/SHA-256 over the exact decoded payload bytes, the pinned key ID, product, platform, channel, protocol, versioned artifact URL, size, and SHA-256. A signature or network error leaves the installed application usable. Windows applies its own publisher checks to the installer. [Download the current client](https://meet.babagan.cloud/#downloads) · [Release workflow](../../../docs/runbooks/client-releases.md)

Only a small manifest check is allowed during active meetings, screen capture, and personal-device sessions. A meeting, capture or personal session cancels an in-progress payload download. Once idle, the client hands a verified update to its bundled launcher, closes cleanly and restarts. The launcher waits for the old process to exit before switching the version pointer and restores window or tray mode. An older client must be exited and reopened once to start the first release with automatic restart.

`DesktopHelper` uses private parent-owned JSONL pipes. The Share screen button opens WebView2's picker for screens, windows and computer audio. On a single display, an approved monitor track can authorize one helper token for that share. Its browser audio and Stop sharing action stay with the chosen source. WebView2 creates the sharing bar as a separate top-level window, so Windows can give it its own taskbar button. The client removes that button with the Windows Shell while the sharing bar and its Stop sharing control stay visible. The helper stops the matching capture when screen permission ends. External HTTPS navigation opens in the system browser. Camera and microphone requests use an explicit native permission prompt.

In-meeting remote assistance requires a single, unrotated shared display and a direct P2P connection. A modeless Windows prompt grants one per-request input lease. The native Stop button and the `Ctrl+Alt+F11` hotkey, when registered, end it locally. The watchdog expires the lease after five seconds without a heartbeat. Capture loss, display changes, and Windows session changes also revoke it.

Since Windows 0.1.33, the client runs backend input checks and submission serially off the WebView2 UI thread. Local revocation invalidates the current grant immediately, discards queued input and schedules held-button and key release after the current operation. This addresses the reproduced timeout when the elevated input response depended on the meeting window processing messages. The packaged client passed simulated input regressions and isolated startup. The reported click scenario on the affected computer still needs a device retest.

The optional privileged service enables remote input to administrator windows and the Windows session's UAC secure desktop after local approval. An enrolled personal device can accept a connection while its signed-in Windows session is locked if its privileged capture and input service is connected. The controller can interact with the regular Windows sign-in screen and complete Windows authentication. Starting with 0.1.87, the build embeds a revision of the service, Agent and secure desktop capture sources. The client uses that revision to decide whether an installed service needs an update. A client-only release with the same service revision skips the Windows administrator prompt. A service update starts after the new client is healthy and idle on the ordinary desktop. If you defer the prompt, use the service update link in the status bar. The installer offers to enable the optional service on a new installation. [Remote assistance steps](../../../README.md#p2p-远程协助)

The dedicated `/client` meeting workspace carries the app version in its URL to separate cached document versions. Since 0.1.8, the workspace URL carries no capture token. Ordinary browser visitors see the public homepage.

The build tests update verification and rollback, remote control authorization, and the input events passed to Win32. Set `$isolatedTestRoot` and `$downloadCache` to separate, disposable absolute directory paths. Verify the installer named in the build manifest.

```powershell
$build = Get-Content -Raw ./output/desktop-client/release.json | ConvertFrom-Json
$setup = Join-Path ./output/desktop-client $build.installer.file
& $setup --verify-package $isolatedTestRoot $downloadCache
```

This checks dependency reuse and starts/stops the actual helper without requesting frames. Performance acceptance must additionally run the existing synthetic 1080p60 pipeline in WebView2, including background/minimized windows and DXGI recovery; a successful build or smoke test does not establish a framerate claim.

The build runs the taskbar and tray window lifecycle tests. Run the WebView2 sharing regression on a signed-in Windows desktop after building with tests enabled:

```powershell
./output/desktop-client/player-tests/PlayerWindowTests.exe --sharing-taskbar ./output/desktop-client
```

The fixture opens a local page and a synthetic source on an isolated Windows desktop, uses the native picker, and checks that only the WebView2 sharing notification is selected for taskbar removal. It invokes the notification's Stop sharing button and checks that the track ends and the window is destroyed. The isolated desktop has no Explorer taskbar.
