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

## Compare the Windows I420 and D3D11 NVENC routes

Set `$release022` to the verified Windows 0.1.22 payload root and keep the same FFmpeg and GStreamer runtime for both commands. The test uses the guarded synthetic DWM window and moves only that window. It starts with 4.2 seconds of rest, then drags for 8 seconds and changes the selected RTP wire cap from 10 Mbps to 5 Mbps during movement. The sender and viewer run in separate Edge processes. The candidate test supplies a synthetic 1 fps track to the Windows picker as the local preview for this guarded test.

```powershell
$env:BABAGAN_GSTREAMER_PYTHON = Join-Path $release022 'runtime/gstreamer/python.exe'
$env:BABAGAN_GSTREAMER_SCRIPT = Join-Path $release022 'apps/native-capture/gstreamer/sender.py'
node apps/native-capture/diagnostics/window-transitions.mjs --local-dwm --modes=native --drag-benchmark --revision=64188c329c509ae1355fb6d5a8212050c5dcbd16

$env:BABAGAN_GSTREAMER_SCRIPT = (Resolve-Path 'apps/native-capture/gstreamer/sender.py').Path
node apps/native-capture/diagnostics/window-transitions.mjs --local-dwm --modes=native --drag-benchmark --gpu-capture
node apps/native-capture/diagnostics/window-transitions.mjs --local-dwm --modes=native --drag-benchmark --gpu-capture --drag-shaper
```

The shaped run drags for 26 seconds. A local UDP proxy drops the available rate from 30 Mbps to 4 Mbps for 4 seconds, then restores 30 Mbps and leaves about 20 seconds of continued motion. The receiver's selected candidate must use one of the proxy ports. The result keeps the RTP peer count, encoder telemetry, congestion estimates and observed picture cadence together.

Reports distinguish actual browser presentation callbacks from movement of the synthetic window's green marker. The latter counts horizontal-centroid changes of at least 0.25% of image width, so repeated static frames do not count as movement. Latency is measured at the first video RTP buffer entering the WebRTC sink. The 0.1.22 observer uses its FFmpeg-derived timestamp and the D3D11 path uses the source-pad observation clock. CPU sampling covers the helper tree and the separate sender Edge tree, excluding the receiver and stimulus. Windows GPU Engine counters report those trees by engine. Each failed run is retained with its guard or media error.

## Compare D3D11 RTP senders on the same Windows machine

Build `@meeting/native-capture` and set `BABAGAN_GSTREAMER_PYTHON`, `BABAGAN_GSTREAMER_SCRIPT`, `BABAGAN_TEST_FFMPEG` and `BABAGAN_LIBWEBRTC_RTP` to the known runtime paths. Run with the single-monitor guarded desktop free of other capture tests. The fixture temporarily positions its test cursor and verifies that the pointer returns to its original position after each run.

```powershell
node apps/native-capture/diagnostics/window-transitions.mjs --local-dwm --modes=native --drag-benchmark --gpu-capture --rtp-ab=both --rtp-repeats=3
```

`--rtp-ab=gstreamer` or `--rtp-ab=libwebrtc` runs one lane. The paired run alternates the order and keeps the same 1080p60 AV1, 10 Mbps setting and the same D3D11 capture and encoder adapters. The libwebrtc lane checks that GStreamer owns the NVENC encoder and a separate libwebrtc process owns RTP. Both lanes check the negotiated sender, the synthetic Opus tone, input released after host approval, and cursor visibility at the acknowledged video RTP timestamp. Reports under `output/native-validation/d3d11-rtp-ab-*.json` contain startup time from the start command, steady presentation FPS and p95, p99 and longest frame gaps. Cursor crops and audio samples stay in memory and only scalar observations enter the report.

The report also includes before-and-after inbound RTP counters for the same six-second presentation window and GPU/encoder handoff deltas from samples inside it. Each section includes its actual observation duration. `videoTiming` records presentation, expected display, callback, receive, RTP and media timestamps when available, plus decoder processing duration. The interval summary and ≥25 ms presentation gaps align those clocks without retaining frame content. Add `--rtp-bitrate=4000000` to run a lower-cap diagnostic. The 10 Mbps default remains the parity run.

For pacer experiments use distinct absolute `BABAGAN_TEST_RTP_WORK_ROOT`, `BABAGAN_TEST_RTP_REPORT_ROOT` and `BABAGAN_RTP_EVENT_LOG_DIR` directories per setting. Set `BABAGAN_GPU_HANDOFF_DIAGNOSTICS=1` on all comparison runs to include Node frame arrival and pipe-write summaries. An explicit `BABAGAN_TEST_RTP_EXPECTED_VIDEO=2344x1080` checks a different fixed capture layout without resizing the display. Use the same expected dimensions in all runs you compare.

## Force both synthetic peers through a local TURN allocation

Install the optional test relay into the ignored validation directory. The harness starts a fresh loopback-only UDP listener, gives each run random credentials and closes the server and helper on exit. The `--local-turn` test uses generated scrolling video. It checks for a selected relay candidate at each end, including the candidate reported for the remote peer.

```powershell
npm install --prefix output/native-validation/local-turn --ignore-scripts --no-audit --no-fund node-turn@0.0.6
node apps/native-capture/diagnostics/nvenc-p2p.mjs 8 10000000 auto --local-turn
```

Files named `output/native-validation/nvenc-p2p-auto-local-turn-*.json` contain encoder, receiver and presentation measurements plus transport statistics. Production coturn latency, loss and bandwidth depend on the actual user-to-server route.
