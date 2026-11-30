# Windows NVENC 与 GStreamer WebRTC RTP

## 媒体链路

从 Windows 0.1.23 起，原生整屏共享使用选源窗口授权的单显示器。GStreamer 通过 `d3d11screencapturesrc` 采集 DXGI 纹理，`d3d11convert` 在 GPU 上转成目标尺寸的 NV12，同一 NVIDIA 适配器上的 D3D11 NVENC 编码器直接接收显存帧。采集、转换输出和编码器输入都核对实际分配器。每名观看者使用独立码率和 WebRTC 会话。

GStreamer 通过对应的 RTP payloader 和 `webrtcbin` 发送标准媒体轨。共享端网页复用会议信令转发 SDP 和 ICE。本地预览和浏览器 RTP 兜底使用选源窗口已有的视频轨。纯原生发送时预览限为 15 fps，浏览器 RTP 或 SFU 有需求时恢复原始采集约束。

系统声音来自用户在现有选源窗口授权的音轨。网页复用现有 Opus 编码，把带时间戳的音频块交给同一个 GStreamer 媒体会话。键鼠继续使用独立的远控 DataChannel 和原有授权。只有核实 ICE 选中的两端都是直连候选时，才可发起或继续远控。

原生自动模式按已探测的 D3D11 NVENC 编码器和 RTP payloader 尝试 AV1、H.265、H.264。HEVC 优先模式先试 H.265。观看端拒绝某种 RTP 格式时尝试下一种，原生管线运行失败时使用浏览器 RTP。D3D11 路径要求显示器连接在选中的 NVIDIA 适配器上，多适配器设备需实测。旧版助手仍可使用 FFmpeg/NVENC 加 GStreamer RTP。RTC 面板分别列出实际视频编码格式、编码器和媒体传输协议。

当前 GStreamer 码率估计扣除 Opus 和分包开销后，更新运行中的 NVENC `bitrate` 属性。是否原地重配置由驱动能力决定。初始 VBV 按 100 ms 配置，调码率时沿用初始缓冲字节数。关键帧请求沿 RTP 会话传到编码器的 `GstForceKeyUnit` 事件。 [GStreamer D3D11 NVENC](https://gstreamer.freedesktop.org/documentation/nvcodec/nvd3d11av1enc.html) · [NVIDIA 码率重配置](https://docs.nvidia.com/video-technologies/video-codec-sdk/13.1/nvenc-video-encoder-api-prog-guide/index.html#reconfigure-api)

## 本机验证

在 Windows x64 安装 Python 3.12 和项目依赖。以下命令把官方 GStreamer 1.28.9 wheels 和嵌入式 Python 装到工作树的 `output` 目录。下载校验在脚本内执行。

```powershell
pnpm install --frozen-lockfile
pwsh -NoProfile -File scripts/prepare-gstreamer-runtime.ps1
$env:BABAGAN_GSTREAMER_PYTHON = (Resolve-Path 'output/gstreamer-portable/python.exe').Path
& $env:BABAGAN_GSTREAMER_PYTHON -I -B apps/native-capture/gstreamer/sender.py --probe
```

D3D11 的复现使用受保护的 Windows 合成窗口，记录静止转拖动、进程资源和短时限速。 [D3D11 实测与复现](../acceptance/windows-d3d11-native-rtp-2026-12-01.md)

以下命令覆盖旧版助手的 FFmpeg/NVENC 兼容路径。验证要求 GStreamer 会话保持建立、助手有实际 NVENC 输出、浏览器通过 RTP 解出所选编码。加 `--audio` 时也检查共享音频有输出。原始结果保存在 `output/native-validation`。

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

## 编码器验证

同一 RTX 4070 Ti 的独立 D3D11 合成纹理验证覆盖 AV1、H.265 和 H.264。设定 8→4 Mbps 时，NVML 观察到三个编码各自的硬件会话 ID 保持不变。RTP payloader 发出的上行关键帧请求之后，下一次进入 NVENC 的图像对应带完整头部的独立帧，三种编码均通过。驱动声明支持动态码率。原始记录位于 `output/gstreamer-gpu/synthetic-rtp-qpc-av1-h265-h264.json` 与 `output/gstreamer-gpu/nvenc-session-ids.txt`。

## Windows 0.1.22 的已测条件

- 真实 FFmpeg/NVENC、RTX、Edge 158、双观看端、1080p60、AV1 直连和 Opus。最终码率预算下两路经 GStreamer 发送标准媒体轨，实际呈现了 629 和 626 帧，首画后的最大间隔约 50 和 53 ms。远控授权后交付了一条输入。记录 `output/native-validation/cold-1796058556699`。
- HEVC 优先在同一 Edge 上被拒绝，随后改用 GStreamer AV1 继续输出视频和 Opus。记录 `output/native-validation/cold-1796057983629`。支持整条 HEVC RTP 路径的目标设备仍待实测。
- H.264 的 1080p60 独立直连复测确认了浏览器 RTP 解码、Opus 和协商的控制通道。记录 `output/gstreamer-runtime/direct-smoke-1080p60-av1-h264-h265.json`。
- GStreamer 的关键帧反馈接到既有编码池。正在运动时由原编码器的周期关键帧提供恢复，静止时可重放仍对应当前桌面的独立帧。码率切换仍以现有 NVENC 进程的就绪关键帧交接，编码池满时保留原流。需要现场测量持续公网拥塞时的恢复和清晰度。
- 会话选择的是总发送上限。GStreamer 按总上限和估算带宽调度，FFmpeg/NVENC 的目标为扣除分包开销和已选 Opus 音轨之后的预算。调小总上限会尝试一次就绪关键帧交接，即使降幅小于自动调速阈值。
- 中继验证使用了授权的本机 TURN 夹具。旧 `node-turn` 在回环地址下无法与 libnice 完成分配。绑定本机私有接口后 ICE 能完成，旧夹具仍缺少正确的 ChannelBind 完整性校验和入站 ChannelData 转发，网页按计划回退到浏览器 RTP。在单独更正夹具后，原 GStreamer 发送器与 Edge 的 relay 对 relay 流完成 DTLS，实际呈现 109 张 AV1 画面，收到全部 191 个 Opus 包，远控不可用。生产 coturn 和公网仍待复测。记录 `output/gstreamer-runtime/private-turn-media-av1-relay-ingress.json`。

## 生产发布

接手时通过交接页核对签名归档、生产构建和下一步实测。 [当前发布交接](babagan-handoff.md)

2026-12-01 02:21（UTC+8），D3D11 网页、日志 API 和 Windows 0.1.23（序号 24）在同一次发布上线。三者构建提交为 `40de64285c3c4a9765f897f2ed5ad0b4380129e6`，相对 `e93c8c2` 仅更新 Windows 版本元数据。发布记录为 `var/releases/update-20261130T182002Z-2632145/release.json`。已核验生产容器、实际运行的日志契约、网页资源、签名清单及两份 Windows 下载的 SHA-256。

上线后清理了 40 个未受现行签名清单引用的历史 Windows 安装与更新文件、23 份已核验的旧上传归档及 3 个旧暂存目录。保留 Windows 0.1.23、0.1.22 和旧签名渠道引用的 0.1.6。三个安装地址和生产回滚资料均通过清理后检查。通用 Git bundle 继续保留。

2026-12-01 01:20（UTC+8）发布配套网页和 Windows 0.1.22，稳定更新序号为 23。网页和客户端构建提交均为 `64188c329c509ae1355fb6d5a8212050c5dcbd16`，生产 API 为 `8704ddce812b41cdb9184b19cca1a5b36b87fcf5`。发布前确认没有活动会议。生产发布记录位于 `var/releases/update-20261130T171950Z-2615470/release.json`。发布后五个生产容器均通过健康检查。

Windows 0.1.22 保留用于 FFmpeg/NVENC 与 GStreamer RTP 的对照和最近一次回滚。现场实测使用当前 Windows 0.1.23。生产 coturn 和目标设备的 H.265 RTP 兼容性留待现场验证。 [Windows 0.1.22 安装包](https://meet.babagan.cloud/downloads/clients/windows/0.1.22/BabaganClientSetup-0.1.22.exe)

0.1.23 已移除项目软件视频编码及对应的 OpenH264 下载资产。本次发布从已复核的独立检出运行更新器，按新清单校验现行媒体资产。 [独立检出更新器](../04-deployment-and-operations.md#41-旧服务器首次获取更新器)
