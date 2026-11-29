# Windows transition and local relay tests

Build the helper from the repository root and point the diagnostic at the FFmpeg bundled with the Windows client.

```powershell
pnpm --filter @meeting/native-capture build
$env:BABAGAN_TEST_FFMPEG = Join-Path $env:LOCALAPPDATA 'Babagan/NativeShare/runtime/ffmpeg-9.0.2-essentials_build/bin/ffmpeg.exe'
```

## Maximize and minimize a real window

The following commands temporarily cover the interactive screen. Use a single monitor with Windows minimize/maximize animations enabled and an aspect ratio that gives 1920×1080 helper output. Both peers run locally in headless Edge. The helper checks the active desktop and the fixture checks the bounds and top-level window order of its opaque backdrop before arming DXGI. A coverage loss stops capture. The JSON output contains scalar color coverage, timestamps, byte counts and WebRTC statistics.

```powershell
# Compare the 0.1.12 native NVENC path with its browser RTP encoder.
node apps/native-capture/diagnostics/window-transitions.mjs --local-dwm --revision=f632b69

# Exercise the current source with the same stimulus.
node apps/native-capture/diagnostics/window-transitions.mjs --local-dwm --modes=native
```

For AV1-first use `--codec=auto`. Both commands also accept `--codec=h265` and `--codec=h264`. A native result records whether both endpoints kept the requested encoder.

A WinForms window displays a synthetic inventory with text and charts surrounded by a green tracking border. After the viewer presents the window, the fixture issues five cycles of maximize, restore-to-normal, minimize and restore-from-minimized. The final two cycles add four seconds of idle time before maximize and minimize. The release comparison compiles the selected Git revision in a temporary directory, using the installed workspace dependencies.

Files named `output/native-validation/dwm-transitions-*.json` contain one row per transition. Time zero is the native window command. The diagnostic samples green coverage on a 160×90 grid and counts changes of at least 0.30 percentage points of the screen. Scaling, compression and antialiasing can produce different threshold crossings at capture and presentation. The central motion gap uses only changing samples between the first 10% and 90% crossings of that lane's own area change within 650 ms. The total distinct-change gap also includes late paints. These tests run the normal controllers with an empty ICE-server list.

## Force both synthetic peers through a local TURN allocation

Install the optional test relay into the ignored validation directory. The harness starts a fresh loopback-only UDP listener, gives each run random credentials and closes the server and helper on exit. The `--local-turn` test uses generated scrolling video. It checks for a selected relay candidate at each end, including the candidate reported for the remote peer.

```powershell
npm install --prefix output/native-validation/local-turn --ignore-scripts --no-audit --no-fund node-turn@0.0.6
node apps/native-capture/diagnostics/nvenc-p2p.mjs 8 10000000 auto --local-turn
```

Files named `output/native-validation/nvenc-p2p-auto-local-turn-*.json` contain encoder, receiver and presentation measurements plus transport statistics. Production coturn latency, loss and bandwidth depend on the actual user-to-server route.
