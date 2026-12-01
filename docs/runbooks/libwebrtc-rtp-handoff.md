# Windows libwebrtc RTP 实验交接

截至 2026-12-02（香港时间），Windows 生产基线仍为签名版 **0.1.33，发布序号 34**，构建提交 `5d4a58a91cd62cc3a69ca4ee2e2057c4e4293116`。libwebrtc 候选的功能检查已通过，实测未满足同时保持画面连续性和交互延迟的上线门槛。实验未更新生产网页、服务器、签名清单或客户端渠道。源码归档使用分支 `codex/libwebrtc-rtp-handoff`，原始工作树及现有修改予以保留。 [客户端发布记录](client-releases.md)

## 实现状态

- Windows 整屏候选保留 GStreamer 的 D3D11 显存采集、转色和 NVENC。Python 编码进程把编码访问单元交给 Node，再通过本地管道交给独立的 `babagan_rtp.exe`。原生 libwebrtc 负责 RTP、拥塞估计、ICE 和远控 DataChannel。诊断检查了两类进程的实际模块，Python 进程加载 GStreamer 与 NVENC，RTP 进程独立运行。 [运行时分派](../../apps/native-capture/src/gstreamer-rtp.ts) · [编码访问单元交接](../../apps/native-capture/src/gpu-encoded-source.ts) · [原生发送器](../../apps/native-capture/libwebrtc/rtp_sender.cc)
- 编码交接以稳定的媒体 PTS 计算导出时间，同时保留采集时钟诊断。Windows pacer 补丁提供高精度唤醒和有界突发参数。`BABAGAN_RTP_PACER_BURST_MS=17` 和 `BABAGAN_RTP_TEST_PLAYOUT_MAX_MS=40` 均为实验配置。桌面启动代码清理继承的实验环境变量。 [采集与编码](../../apps/native-capture/gstreamer/sender.py) · [Windows pacer 补丁](../../apps/native-capture/libwebrtc/patches/0001-windows-low-latency-pacer.patch) · [外部编码帧呈现时间戳补丁](../../apps/native-capture/libwebrtc/patches/0002-external-frame-presentation-timestamp.patch) · [桌面助手](../../apps/desktop/windows/Helper.cs)
- ICE 使用会议信令、标准 Trickle ICE 与双端验证的候选。原生端启用 `WebRTC-ExtraICEPing`、持续收集和备选候选探测。观看状态下，确认另一条直连的 RTT 低至少 10 ms，并收到三次新响应后，才可尝试同一 PeerConnection 的直连重启。直连重启的双端配置只收集 STUN/直连候选，重启代次过滤中继。远控请求或授权存在时暂停这种自动迁移。TURN 只用于观看，远控仍受本机确认与已选直连路径约束。参考文档中以高延迟或丢包触发 UDP/TLS 中继的逐级切换未在本轮作为远控策略启用。 [原生 ICE 补丁](../../apps/native-capture/libwebrtc/ice-direct-rtt.patch) · [共享端控制器](../../apps/web/src/meeting/p2p-share-controller.ts) · [观看端控制器](../../apps/web/src/meeting/p2p-viewer-controller.ts)
- 远控心跳与 Windows 输入桥接分开等待，按键和鼠标按钮仍按序处理。可验证的普通桌面采集支持本地光标与视频内光标交接。合成测试验证了授权前不交付输入、首个可见像素与已确认的 RTP 帧边界、光标复位和输入继续有效。该光标能力需要采集端验证，安全桌面、不同 GPU 跨适配器和真实公网环境仍需按现场场景复测。 [远控发送与接收](../../apps/web/src/meeting/remote-control-host.ts) · [观看端光标](../../apps/web/src/meeting/remote-control-viewer.ts) · [现有安全桌面与 GPU 链路](gstreamer-native-rtp.md#媒体链路)

## 实测与结论

窗口对照采用单显示器和不透明合成窗口，两端运行本机 Edge，固定 AV1、60 fps、10 Mbps 上限。捕获和编码均报告 `D3D11Memory`，配对内使用同一适配器与 `adapterTransfer=direct`。后半段系统显示为 2510×1156，实际捕获为 2344×1080。此前 1920×1080 数据用于各自配对，跨分辨率数字用于定位问题。首帧以启动指令为起点，帧率及帧间隔用拖动第 1 至第 7 秒的呈现数据，`receive→expectedDisplay` 来自浏览器呈现回调。实际到屏和输入到画面的端到端延迟尚无对应实测。

| 实验 | 主要结果 | 原始数据 |
| --- | --- | --- |
| 1920×1080，修正导出 PTS 后三组交替配对 | 源及导出时间戳 P95 均为 16.67 ms。GStreamer→候选中位数为 60.12→58.85 fps，P99 帧间隔 28.14→46.87 ms，最长间隔 31.25→59.39 ms，平均抖动缓冲 7.01→30.11 ms。 | `output/native-validation/d3d11-rtp-ab-1796155482838.json` |
| 1920×1080，到包和组帧诊断 | 候选 33 次 ≥25 ms 的呈现间隔均伴随对应帧接收间隔拉长。其中 25 次的 RTP 时间戳差仍小于 25 ms。平均多包组帧耗时 0.30→15.86 ms，解码耗时两侧均低于 0.4 ms，呈现回调迟到低于 0.2 ms。 | `output/native-validation/d3d11-rtp-ab-1796155826620.json` |
| 2344×1080，同一二进制，5→17 ms pacer | 59.57→60.07 fps，P99 27.79→21.56 ms，平均多包组帧 11.03→6.93 ms。单组诊断，采用 RTP 和交接日志。 | `E:/babagan-libwebrtc-build/pacer-device-ab/20261201-201436-10mbps-r5-2344x1080/` 内的 `burst5/output/d3d11-rtp-ab-1796156628002.json` 和 `burst17/output/d3d11-rtp-ab-1796156647889.json` |
| 2344×1080，关可选日志，GStreamer→17 ms 候选 | 首帧 4678→3614 ms，57.57→58.97 fps，P99 34.93→27.82 ms，最长 35.14→55.81 ms。平均接收抖动缓冲 0.47→47.00 ms，到包至预计呈现中位数 11.97→64.12 ms。按门槛停止后续配对。 | `E:/babagan-libwebrtc-build/pacer-acceptance/20261201-202636-2344x1080-10mbps/pair1/output/d3d11-rtp-ab-1796156797522.json` |
| 2344×1080，17 ms pacer，编码进程定时器普通→1 ms | 原始采集间隔 P95 中位数 30.82→17.79 ms，Node 到达间隔 P95 中位数 30.80→17.89 ms。约 59.97 fps，两侧实际接收码率约 5.24、5.32 Mbps。P99 27.82→21.24 ms，最长 41.59→34.88 ms，平均接收抖动缓冲 54.20→65.66 ms，到包至预计呈现中位数 70.50→83.62 ms。`timer-workers.jsonl` 证实目标进程启用成功。 | `E:/babagan-libwebrtc-build/capture-timer-ab/20261201-202948-pacer17-2344x1080-10mbps/` 内的 `ordinary/output/d3d11-rtp-ab-1796156990030.json` 和 `timer1ms/output/d3d11-rtp-ab-1796157011911.json` |
| 最后一轮，GStreamer→17 ms pacer 加 1 ms 定时器及 10–40 ms 播放延迟 | 候选双方协商 RTP 扩展 ID 5，编码进程成功启用 1 ms 定时器。首帧 4351→3750 ms，到包至预计呈现中位数 11.93→11.88 ms。呈现帧率 59.14→47.11 fps，P99 34.82→55.80 ms，最长 35.01→111.20 ms。候选六秒解码 359 帧，呈现 281 帧，未通过连续性门槛。 | `E:/babagan-libwebrtc-build/playout-delay-ab/20261201-203335-pacer17-timer1-max40-2344x1080-10mbps/output/d3d11-rtp-ab-1796157216776.json` |

同一 10 Mbps 上限下，GStreamer 和候选的实际编码及 RTP 负载常有差异。4 Mbps 诊断缩小了实际码率差，候选仍有呈现帧率和接收抖动缓冲差异。候选交接计数和浏览器统计也发现，在若干配对的稳态中，Node 写入没有丢帧，RTP 丢包和解码丢帧计数为零，呈现仍有空档。需要用相同实际编码负载的对照和每帧 RTP 首包、末包间隔，进一步区分注入、发包与接收端释放时机。10 Mbps 和 4 Mbps 的本机分段数据分别在 `output/native-validation/d3d11-rtp-ab-1796155269406.json` 和 `output/native-validation/d3d11-rtp-ab-1796155333039.json`。

## 本机复现

libwebrtc 源位于 `E:/babagan-libwebrtc-build/src`，固定提交 `db2fab0f9df9c556dee402ada2004c44c9c68472`。从项目根目录运行构建脚本。脚本会校验上游提交、应用仓库补丁并测试可用编码。Windows SDK 及 MSVC 指定路径为本机布局。 [构建脚本](../../scripts/build-libwebrtc-rtp.ps1)

```powershell
$rtcLab = 'E:/babagan-libwebrtc-build'
pwsh -NoProfile -File scripts/build-libwebrtc-rtp.ps1 `
  -WebRtcSource "$rtcLab/src" -DepotTools "$rtcLab/depot_tools" `
  -VisualStudio 'E:/visual_studio' -WindowsSdk "$rtcLab/windows-sdk/Windows Kits/10" `
  -MsvcTools 'E:/visual_studio/VC/Tools/MSVC/14.43.34808' -IncludeTests
pnpm --filter @meeting/native-capture build
```

最后一轮使用的 `babagan_rtp.exe` 位于 `E:/babagan-libwebrtc-build/src/out/babagan-native`，SHA-256 为 `E64B04619977D8047891AFECFC44B227A9959E88733BBE1A404C2992968AA4AF`。重编后记录新哈希。旧运行时使用从签名版 0.1.33 下载 ZIP 核对哈希后提取的 GStreamer Python。最后一轮的 `inputs.json` 和 `timer-workers.jsonl` 位于 `E:/babagan-libwebrtc-build/playout-delay-ab/20261201-203335-pacer17-timer1-max40-2344x1080-10mbps/`。以上本机实验数据和已提取运行时保留在测量机上。

以下命令复现最后一轮。先确认桌面处于固定单显示器模式，当前输出尺寸为 2344×1080。一次只运行一个受保护的合成窗口测试。脚本启动时核对显示尺寸，各轮采集中发现遮挡或显示变化就停止并释放采集，结束后检查鼠标位置恢复。火绒 `HipsTray` 曾遮挡合成窗口并触发中止，遇到此情况先退出测试，按现有安全软件提示处理后再运行。 [诊断脚本和数据口径](../../apps/native-capture/diagnostics/TRANSITIONS.md#compare-d3d11-rtp-senders-on-the-same-windows-machine)

```powershell
$rtcLab = 'E:/babagan-libwebrtc-build'
$run = Join-Path $rtcLab ('handoff-repro/' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $run -Force | Out-Null
$released = (Resolve-Path 'output/native-validation/release-0.1.33-baseline-bef007e2c7ad4e528b3d69430a542143').Path
$env:BABAGAN_GSTREAMER_PYTHON = Join-Path $released 'runtime/gstreamer/python.exe'
$env:BABAGAN_GSTREAMER_SCRIPT = (Resolve-Path 'apps/native-capture/diagnostics/capture-timer-wrapper.py').Path
$env:BABAGAN_TEST_REAL_GSTREAMER_SCRIPT = (Resolve-Path 'apps/native-capture/gstreamer/sender.py').Path
$env:BABAGAN_TEST_FFMPEG = Join-Path $env:LOCALAPPDATA 'Babagan/NativeShare/runtime/ffmpeg-9.0.2-essentials_build/bin/ffmpeg.exe'
$env:BABAGAN_LIBWEBRTC_RTP = "$rtcLab/src/out/babagan-native/babagan_rtp.exe"
$env:BABAGAN_TEST_RTP_EXPECTED_VIDEO = '2344x1080'
$env:BABAGAN_TEST_RTP_WORK_ROOT = Join-Path $run 'work'
$env:BABAGAN_TEST_RTP_REPORT_ROOT = Join-Path $run 'output'
$env:BABAGAN_TEST_TIMER_REPORT = Join-Path $run 'timer-workers.jsonl'
$env:BABAGAN_TEST_ENCODED_TIMER_PERIOD_MS = '1'
$env:BABAGAN_RTP_PACER_BURST_MS = '17'
$env:BABAGAN_RTP_TEST_PLAYOUT_MAX_MS = '40'
Remove-Item Env:BABAGAN_RTP_EVENT_LOG_DIR,Env:BABAGAN_GPU_HANDOFF_DIAGNOSTICS -ErrorAction SilentlyContinue
node apps/native-capture/diagnostics/window-transitions.mjs --local-dwm --modes=native --drag-benchmark --gpu-capture --rtp-ab=both --rtp-repeats=1
```

回看逐包发送时，使用隔离目录单独运行并设置 `BABAGAN_RTP_EVENT_LOG_DIR`。`rtc_event_log_to_text.exe` 在同一上游构建输出目录。用 RTP 帧时间戳及 marker 包对齐发送与浏览器接收，正式配对保持两端日志开关一致。定时器 wrapper 源自本机实验工具，归档副本在 `apps/native-capture/diagnostics/capture-timer-wrapper.py`，仅供诊断。调用时为 `BABAGAN_TEST_REAL_GSTREAMER_SCRIPT` 指定可信的发送器源码。

## 接手关注点

1. 保持 0.1.33 GStreamer 路径为生产基线。`scripts/build-desktop-client.ps1` 可选打包 libwebrtc 运行时。候选执行文件、GStreamer 以及能力探测同时可用时会进入混合路径。性能门槛达到前，不将实验运行时写入生产发布包。 [Windows 打包脚本](../../scripts/build-desktop-client.ps1)
2. 同码率、同显卡、同分辨率验证原生发送端发包跨度以及浏览器实际呈现。控制发送端实际编码负载，比较平均和尾部分位。帧间隔、首帧、到包至呈现、持续音频及真实授权输入均保留验收记录。现有证据支持继续细分编码输出后的排队与组帧，尚不足以用接收播放上限替代发包修复。
3. 保留 GStreamer 的 D3D11/NVENC 采集和编码，按实际设备场景验证双显卡、真实公网、UAC 安全桌面和活动远控授权连续性。单机合成夹具结果只覆盖本机受控场景。

## 建议使用的技能

- `mattpocock-skills:diagnose` 用于按采集、交接、RTP 和呈现逐段缩小延迟来源。
- `superpowers:verification-before-completion` 用于在给出性能或发布结论前核对本次运行的构建、产物和验收数据。
