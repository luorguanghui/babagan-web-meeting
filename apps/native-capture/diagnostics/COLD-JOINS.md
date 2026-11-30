# Cold NVENC viewer joins

This diagnostic opens a 1920×1080 high-motion synthetic screen through the production native helper, waits half a second, and joins one or two fresh viewers. Each viewer has its own foreground headless Edge process. Signaling uses local Playwright IPC. Media uses real ICE, DTLS, SCTP, the native NVENC child, and the browser decoder. The test uses generated pixels only.

From the repository root, set `BABAGAN_TEST_FFMPEG` to the bundled executable. TURN trials use the optional loopback-only server dependency described in [TRANSITIONS.md](TRANSITIONS.md).

```powershell
$env:BABAGAN_TEST_FFMPEG = Join-Path $env:LOCALAPPDATA 'Babagan/NativeShare/runtime/ffmpeg-9.0.2-essentials_build/bin/ffmpeg.exe'
node apps/native-capture/diagnostics/cold-nvenc.mjs --revision=34649e3 --routes=cold,direct,turn --codecs=av1,h265 --repeats=2 --seconds=12 --viewers=2
node apps/native-capture/diagnostics/cold-nvenc.mjs --routes=cold,direct,turn --codecs=av1,h265 --repeats=2 --seconds=12 --viewers=2
```

The first invocation compiles the specified release from Git. The second compiles the working tree. Both request the 10 Mbps policy and use the real capability probes. The `av1` treatment requests normal native-auto negotiation. The `h265` treatment requests HEVC-first negotiation. The attempted protocol, actual helper encoder(s), decoder configuration, RTP offers, and final active mode show whether the requested codec survived negotiation.

For a text and chart workload with rapid viewport movement and cuts, generate the fixed fixture and use it for both versions. The manifest records the fixture hash along with the compiled source hashes.

```powershell
python apps/native-capture/diagnostics/make-pan-source.py
$env:BABAGAN_TEST_PAN_SOURCE = (Resolve-Path 'output/native-pan-source/pan-source.png').Path
foreach ($viewerCount in 1,2) {
  node apps/native-capture/diagnostics/cold-nvenc.mjs --revision=ed06959 --routes=direct,hostcold --codecs=av1,h265 --repeats=2 --seconds=18 "--viewers=$viewerCount"
  node apps/native-capture/diagnostics/cold-nvenc.mjs --routes=direct,hostcold --codecs=av1,h265 --repeats=2 --seconds=18 "--viewers=$viewerCount"
}
node apps/native-capture/diagnostics/cold-nvenc.mjs --routes=hoststall --codecs=av1 --repeats=1 --seconds=16 --viewers=1
```

To compare text detail, append `--quality` with the pan fixture set. A fixed grayscale text patch overlays the moving chart. The raw capture supplies the reference, and the viewer samples luma PSNR in the same pixels of the actual 1920×1080 video element. Each entry in `quality` contains time after join in milliseconds, PSNR in dB, transport path, and the video element's presented-frame counter. The first sample includes the first presented picture when it has full resolution. Samples repeat about every 160 ms. Higher PSNR means the text patch is closer to the source. No pixel data is put in the trace.

```powershell
node apps/native-capture/diagnostics/cold-nvenc.mjs --revision=5add902 --routes=direct --codecs=av1,rtp-av1 --repeats=2 --seconds=25 --viewers=1 --quality
node apps/native-capture/diagnostics/cold-nvenc.mjs --routes=direct --codecs=av1 --repeats=2 --seconds=25 --viewers=1 --quality
```

`rtp-av1` uses the browser encoder from the first offer, on the same native capture track as the NVENC trial. The diagnostic records an error when the negotiated RTP codec differs from AV1. A native trial that changes to RTP keeps the two paths separate. `drawAgeP95` measures native capture to the renderer's draw call, in milliseconds. `firstNativeMs` separately measures the first observed presentation from viewer join.

### Shared audio during video interruptions

Append `--audio` to send a continuous generated tone over the normal Opus path. `--video-pauses` stops synthetic video acquisition for 1.25 seconds every five seconds and simulates a short video backlog after capture resumes. Audio capture continues. For example:

```powershell
node apps/native-capture/diagnostics/cold-nvenc.mjs --revision=68f6591 --routes=direct,hostcold --codecs=av1,h265 --repeats=1 --seconds=18 --viewers=2 --audio --video-pauses
node apps/native-capture/diagnostics/cold-nvenc.mjs --routes=direct,hostcold --codecs=av1,h265 --repeats=1 --seconds=18 --viewers=2 --audio --video-pauses
```

`audioMaxReceiveGapMs` measures the longest interval between complete Opus packets. `audioGaps` records completed gaps of at least 20 ms in the outgoing audio track after the test tone first becomes audible. `audioWorkletGaps` records gaps at the PCM worklet output, before the audio track. `audioProbe` and `audioWorkletProbe` count audible and total sample frames and report the current trailing gap, so a silent track cannot be mistaken for a run with continuous audio.

For a release comparison run `--routes=cold,direct,turn,hostcold,lowrtt,weak --repeats=2 --seconds=12 --final-matrix`. This repeats the primary routes, runs each supplementary constrained route once for both codecs, then watches one dual-viewer AV1 join for 30 seconds after the cold bottleneck clears. All trials use the same compiled code. The output manifest records hashes of the compiled helper and browser JavaScript.

| Route | Local media treatment |
|---|---|
| `direct` | Host candidates, no TURN |
| `turn` | Real TURN allocations on loopback, no artificial shaping |
| `cold` | Shared relay egress of 3.6 Mbps for the first 4.2 seconds, then 30 Mbps. Added base RTT 12 ms and maximum queue 35 ms |
| `weak` | 3.6 Mbps throughout a 12-second observation, with the same delay and queue |
| `lowrtt` | Same capacity schedule as `cold`; short ICE checks have priority over the shaped media queue. Actual ICE RTT is in each peer's stats |
| `hostcold` | Same capacity schedule without TURN. ICE advertises a host-side UDP proxy bound to the test machine; the harness verifies both remote candidate ports against the proxy. The local candidate can be peer-reflexive because the proxy rewrites ports. |
| `hostpulse` | The same direct UDP proxy starts at 30 Mbps. Five seconds after the first media packets it drops to 6 Mbps for 1.25 seconds, then returns to 30 Mbps. ICE checks retain priority. |
| `hoststall` | The same direct UDP proxy starts at 30 Mbps for 2.5 seconds and then drops to 0.35 Mbps for the rest of the trial. ICE checks retain priority. |
| `wan` | Shared 4 Mbps for 4.2 seconds, then 14 Mbps, with added base RTT 80 ms and maximum queue 45 ms |

The shaper acts on UDP ChannelData returned by node-turn to clients, including SCTP retransmissions. Its capacity is shared across peers and directions. Queue overflow drops whole datagrams. The first ChannelData packet larger than 600 bytes starts the capacity timer. The network configuration of the host is unchanged.

Observations are saved to `output/native-validation/cold-<timestamp>`, with one JSON file per completed or failed trial plus a rolling summary. No frame is required before observation starts. Each viewer gets per-second presentation counts, time to first frame, interval before the first RTP offer, worst observed native presentation gap (including terminal silence), and chosen transport. Presentation totals use the HTML video element’s presented-frame counter and account for skipped callbacks or a reset on stream replacement. The confirmed interior gap separately bounds the longest hold between observations when the counter advances by more than one. Native frames and reconstructed payload bytes are counted before the first RTP offer, including the wait for the first native picture in the rate denominator. The last five seconds report reassembled video frames and HTML video presentations separately for a viewer that keeps the native path. Actual browser RTP presentations use the video track source and have their own time to first picture, count and rate. Codec rejection before a first native picture can therefore produce zero native presentations.

Raw events carry wall-clock milliseconds. Sender events include frame admission/result, video fragment submissions, generation, queue size, control messages, codec errors, offers and policy decisions. `dispatch.maxGapMs` measures the longest interval between video fragment submissions on a channel. A longer gap between complete frames can include work spent sending the next frame's fragments. Receiver events include codec probes and configurations, reconstructed access units, video drawn to the canvas and HTML video presentations. Helper rows contain output time, codec, target bitrate, source index, capture time in microseconds, keyframe flag, length in bytes and encoder instance. Only metadata is saved.

With negotiated native recovery, the sender has 200 ms from queuing a keyframe and the receiver has 200 ms from its first fragment. The pacer applies framing, queued work and its current budget to predict each frame's last fragment. A delta held behind a pending keyframe may also use up to 200 ms from its own enqueue time. Delta assembly, regular delta submission and audio still use 150 ms. SCTP can try each individual message for up to 150 ms. The NVENC VBV setting and the per-viewer bitrate cap are separate.

One native video frame is one dispatch burst. Video fragments carry the sender's monotonic submit time, and the receiver averages the differences between arrival and submit times for each burst. Pearson correlation on a four-second window relates that relative delay to the fraction of missing fragments. It uses gaps below a received higher index as evidence of missing fragments. A whole missing burst or a missing tail cannot establish which fragments the sender dispatched. SCTP losses recovered before reaching the application are outside these samples. The receiver requests at most two missing keyframe fragments once, after a 25 ms reorder grace period, when recent sparse loss has no meaningful association with delay. The sender then checks fresh delivered bytes, its queue, and the original pacing deadline. Repair that misses the deadline uses the existing keyframe recovery path.
