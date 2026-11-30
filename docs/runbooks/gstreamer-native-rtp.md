# Windows NVENC 与 GStreamer WebRTC RTP

## 媒体链路

Windows 整屏共享继续使用既有的授权、DXGI 采集和 FFmpeg/NVENC。采集助手将已编码的访问单元直接交给本机 GStreamer 进程。GStreamer 用对应的 RTP payloader、`webrtcbin` 和浏览器标准媒体轨完成传输。共享者的网页复用已经认证的会议信令，转发双方的 SDP 和 ICE。

系统声音来自用户在现有选源窗口授权的音轨。网页复用现有 Opus 编码，把带时间戳的音频块交给同一个 GStreamer 媒体会话。键鼠继续使用独立的远控 DataChannel 和原有授权。只有核实 ICE 选中的两端都是直连候选时，才可发起或继续远控。

原生自动模式按已探测的能力尝试 AV1、H.265、H.264。HEVC 优先模式先试 H.265。能力由 FFmpeg/NVENC 实际探测与 GStreamer RTP payloader 可用性的交集决定。没有可用原生发送器时走现有浏览器 RTP。显式选择的项目内 WASM、浏览器编码、SFU 和 MoQ 各走原有路线。

## 本机验证

在 Windows x64 安装 Python 3.12 和项目依赖。以下命令把官方 GStreamer 1.28.9 wheels 和嵌入式 Python 装到工作树的 `output` 目录。下载校验在脚本内执行。

```powershell
pnpm install --frozen-lockfile
pwsh -NoProfile -File scripts/prepare-gstreamer-runtime.ps1
$env:BABAGAN_GSTREAMER_PYTHON = (Resolve-Path 'output/gstreamer-portable/python.exe').Path
& $env:BABAGAN_GSTREAMER_PYTHON -I -B apps/native-capture/gstreamer/sender.py --probe
```

使用本机已有 FFmpeg 的实际路径，构建助手后跑合成屏幕。验证要求 GStreamer 会话保持建立、助手有实际 NVENC 输出、浏览器通过 RTP 解出所选编码。加 `--audio` 时也检查共享音频有输出。原始结果保存在 `output/native-validation`。

```powershell
$env:BABAGAN_TEST_FFMPEG = Join-Path $env:LOCALAPPDATA 'Babagan/NativeShare/runtime/ffmpeg-9.0.2-essentials_build/bin/ffmpeg.exe'
pnpm --filter @meeting/native-capture build
node apps/native-capture/diagnostics/cold-nvenc.mjs --gstreamer-rtp --routes=direct --codecs=av1 --repeats=1 --viewers=2 --seconds=14 --audio --remote-control
```

`--remote-control` 使用正常浏览器授权流程及隔离的 Windows 宿主测试替身，交付测试输入，避免移动实机鼠标。对支持 H.265 RTP 的浏览器可用 `--codecs=h265`。如果浏览器的 SDP 拒绝 H.265，可加 `--expect-rtp-codec=av1` 验证仍走 GStreamer AV1。

构建带 GStreamer 的 Windows 客户端时，向既有构建脚本传入便携运行时目录。部署仍使用既有签名发布流程。

```powershell
pwsh -NoProfile -File scripts/build-desktop-client.ps1 -GStreamerRuntime output/gstreamer-portable
```

## 已测条件

- 真实 FFmpeg/NVENC、RTX、Edge 158、双观看端、1080p60、AV1 直连和 Opus。最终码率预算下两路经 GStreamer 发送标准媒体轨，实际呈现了 629 和 626 帧，首画后的最大间隔约 50 和 53 ms。远控授权后交付了一条输入。记录 `output/native-validation/cold-1796058556699`。
- HEVC 优先在同一 Edge 上被拒绝，随后改用 GStreamer AV1 继续输出视频和 Opus。记录 `output/native-validation/cold-1796057983629`。支持整条 HEVC RTP 路径的目标设备仍待实测。
- H.264 的 1080p60 独立直连复测确认了浏览器 RTP 解码、Opus 和协商的控制通道。记录 `output/gstreamer-runtime/direct-smoke-1080p60-av1-h264-h265.json`。
- GStreamer 的关键帧反馈接到既有编码池。正在运动时由原编码器的周期关键帧提供恢复，静止时可重放仍对应当前桌面的独立帧。码率切换仍以现有 NVENC 进程的就绪关键帧交接，编码池满时保留原流。需要现场测量持续公网拥塞时的恢复和清晰度。
- 会话选择的是总发送上限。GStreamer 按总上限和估算带宽调度，FFmpeg/NVENC 的目标为扣除分包开销和已选 Opus 音轨之后的预算。调小总上限会尝试一次就绪关键帧交接，即使降幅小于自动调速阈值。
- 中继验证使用了授权的本机 TURN 夹具。旧 `node-turn` 在回环地址下无法与 libnice 完成分配。绑定本机私有接口后 ICE 能完成，旧夹具仍缺少正确的 ChannelBind 完整性校验和入站 ChannelData 转发，网页按计划回退到浏览器 RTP。在单独更正夹具后，原 GStreamer 发送器与 Edge 的 relay 对 relay 流完成 DTLS，实际呈现 109 张 AV1 画面，收到全部 191 个 Opus 包，远控不可用。生产 coturn 和公网仍待复测。记录 `output/gstreamer-runtime/private-turn-media-av1-relay-ingress.json`。

## 生产发布

2026-12-01 01:20（UTC+8）发布配套网页和 Windows 0.1.22，稳定更新序号为 23。网页和客户端构建提交均为 `64188c329c509ae1355fb6d5a8212050c5dcbd16`，生产 API 为 `8704ddce812b41cdb9184b19cca1a5b36b87fcf5`。发布前确认没有活动会议。生产发布记录位于 `var/releases/update-20261130T171950Z-2615470/release.json`。发布后五个生产容器均通过健康检查。

共享者升级至 Windows 0.1.22，所有参会端重新打开会议页后，可在 P2P 整屏共享中实测 GStreamer RTP。生产 coturn 和目标设备的 H.265 RTP 兼容性留待现场验证。 [Windows 0.1.22 安装包](https://meet.babagan.cloud/downloads/clients/windows/0.1.22/BabaganClientSetup-0.1.22.exe)
