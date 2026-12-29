# Windows NVENC 与 GStreamer WebRTC RTP

## 原生播放与时间戳

本工作树的 [Windows 接收器](../../apps/native-capture/gstreamer/receiver.py)对 RTP 会话设置 250 ms 的 TWCC 反馈间隔，RTCP 最小报告间隔超过 55 ms 时下调。P2P 自动带宽会话收到第一条流时，先按 2.5 Mbps 的媒体速率估计安排 RTCP 报告，5 秒后恢复自动估算。该值仅用于接收端反馈调度，发送码率仍受用户上限和原有拥塞策略控制。SFU 和已有显式带宽设置的会话保持原值。

普通观看的基础抖动缓冲目标为 100 ms，视频密集修复时可扩展至 208 ms。协商启用 RS-FEC 时优先利用冗余校验，结合已协商的 NACK/RTX 补包。普通观看也可用修复能力。反馈周期、丢包等待和最终呈现延迟分别测量。[共享声与远控回环验收](../acceptance/screen-audio-control-2026-12-29.md)

| 环节 | 0.1.93 行为 | 诊断要点 |
| --- | --- | --- |
| 共享端 Opus | 每个观看连接独立校准。映射到管线时间后，早于当前时间超过 240 ms 或超前超过 20 ms 时，重新定位到最近一个音频包的起点 | 包间跨度保留，校准不会主动填补音频间隙。视频时钟保持独立 |
| 接收端 RTP | `rtpbin.max-ts-offset` 设为 80 ms。拒绝过大的跨流校正。Opus 乱序窗口也设有 80 ms 上限 | 两个限制作用不同。不能把 80 ms 当作音画偏差的验收阈值 |
| 原生输出 | 两轨正常时共享校正。单轨超前差异超过解码队列窗口时，核对 PCM 自己的时间段和设备等待，保留可用的播放位置 | 避免把视频单轨跳时带入 WASAPI。音频先到或后到都要测 |
| 远控 | 授权、健康低延迟、需要修复和退出控制分别处理。仅在有证据的健康状态给视频额外提前量 | [交互播放](../../apps/web/src/meeting/interactive-video-playout.ts)检查候选对、抖动、帧进度及有声时的音画关系 |

普通 P2P 和 TURN 观看的 Opus 乱序窗口为 100 ms，Cloudflare SFU 的上限为 80 ms，跨轨校正上限保持 80 ms。

会议远控期间，Windows 原生接收器在稳定直连上只保留最新一张解码画面并立即显示。有声远控切回修复模式时，正常画面安排最多 16 ms 时钟等待。视频时钟明显超前时，等待上限可逐步增至 32 ms。远控共享声保留 45 ms 的乱序窗口。项目原生低延迟 Opus 配合 RED 时目标为 65 ms，其他路径保留 80 ms 和带内纠错的后续包等待。短时校正按采样时长平滑处理，明确的流中断和超过 100 ms 的跳变保留原时间戳。退出远控后逐步恢复普通观看。[此前的会议远控本机对照](../acceptance/meeting-control-audio-2026-12-22.md)

Windows GPU RTP 共享声在连接就绪后从实时位置起播。原生发送器仅在对端接受 Opus RED 后才启用单份冗余。已确认的原生 RS-FEC 观看端将备份间隔设为 40 ms。授予控制时改为 20 ms，控制结束后恢复。其他兼容端使用 20 ms。当前带宽预算达到 1.5 Mbps 时可启用，低于 1 Mbps 时暂停。128 kbps 的主音频外，额外预留 130 kbps，再按原规则计入传输开销。浏览器 P2P 优先协商运行时已有的 RED，实际发送由浏览器决定。会议麦克风独立处理。

排查断音时，先看发送端的本地连接和原生输入队列丢弃数，再比较接收端同一音轨的丢包、RED 重建、迟到、缓冲后仍缺包、解码补偿和队列溢出增量。迟到的原包可能已有副本代替。RED 重建发生在乱序缓冲之前，重建数不能当作成功播放数。对照时同时记录视频帧间隔和音画时间戳差。

原生接收端在 Opus 解码前保留有上限的队列。普通观看时音画同步最多等待 150 ms，视频修复时可达 214 ms。队列容量按 214 ms 和当前观看等待上限中较大的一项，再加 100 ms 乱序余量计算。这样可以接住集中到达的音频包，播放无需等队列填满。启动时只有协商出有效延迟后才逐步调整音频时钟。[共享音频连续性复测](../acceptance/meeting-audio-2026-12-22.md)

`nativeAudioVideoOffsetMs` 取音频最后样本 PTS 减视频最后样本 PTS，单位为毫秒。接收器可见、两端样本及 PTS 都有效时才提供。负数表示音频样本时间较早。缺字段不等于零，正数也不能直接推算可听音频领先画面多少。连续数秒的大幅负偏差要结合音轨、音量、持续输出和设备状态排查。[无声回归与对照数据](../acceptance/meeting-audio-2026-12-16.md)

## Windows 0.1.74 的历史拥塞反馈

当时的 GStreamer 原生接收端以 150 ms 周期汇总 RTP 的 TWCC 反馈。高动态画面的帧尾包提前到达时，较迟的分片有机会进入同一份反馈，减少发送端因乱序误判拥塞后降低 NVENC 目标码率。会议共享和个人远控共用该 Windows 原生接收器，覆盖 P2P 直连和 TURN 中继。SFU、MoQ 和浏览器播放走各自的接收链路。

同一 H.265 NVENC 发送端和可控乱序链路的本机复测中，实收码率从 3.25 Mbps 提升到 6.78 Mbps，渲染约 60 fps，采样期间零渲染掉帧。另一组测试在真实限速时触发降速，解除限速后码率回升。复核历史结果时需保留该版运行环境。现行版本另测并对照实际接收码率、完整帧接收速率和抖动缓冲时长。远控输入确认 P90/P99 另行排查。上述数字来自本机受控对照。迁移到实机时同时记录发送和观看版本、实际选中的接收器/候选对、乱序或限速窗口，以及实收、呈现和输入确认各自的样本。 [GStreamer RTPSession](https://gstreamer.freedesktop.org/documentation/rtpmanager/RTPSession.html) · [客户端发布记录](client-releases.md#windows-0174-和-0173-发布记录)

## 媒体链路

Windows 原生整屏共享使用选源窗口授权的单个显示器。GStreamer 通过 `d3d11screencapturesrc` 采集 DXGI 纹理，由显示器所在 GPU 的 `d3d11convert` 缩放并转成目标尺寸的 NV12。系统以适配器 LUID 选择采集和编码设备，优先使用显示器所在的合格 NVIDIA 适配器。每名观看者使用独立 NVENC 实例、码率和 WebRTC 会话。

- 同一适配器直接把 D3D11 显存帧交给 NVENC。诊断记录为 `adapterTransfer=direct`。
- 显示器和 NVENC 分属不同适配器时，运行时先探测 D3D12 桥接。可用时通过跨适配器共享缓冲区复制 NV12 的 Y、UV 两个平面，用 GPU fence 同步后在目标 NVIDIA GPU 上封装 D3D11 纹理。诊断记录为 `dma-buffer`。
- 桥接不可用或运行中失败时，经系统内存暂存已经缩放的 NV12，再上传到 NVIDIA GPU。诊断记录为 `staging`。采集、转色和编码输入分别核对实际分配器。排查双显卡机器时，同时核对 `captureAdapterLuid`、`encoderAdapterLuid` 和 `adapterTransfer`。

从 Windows 0.1.59 起，DXGI Desktop Duplication 不受支持时，随包的 GStreamer 1.28.9 可以在同一台已授权显示器上改用 Windows Graphics Capture（WGC）。原生管线继续核对实际采集和编码适配器，并通过原有的 NV12 跨适配器传输交给 NVENC。以 WGC 为整屏帧源时，鼠标指针随画面传输。原生助手启动探测未识别到 NVENC 时，每次经授权发起原生共享可重试一次探测。

已授权的高权限服务为 UAC 和锁屏登录界面提供单独帧源。安全桌面帧与普通 DXGI 帧在 NVENC 编码器前切换，沿用同一媒体会话。同一适配器支持共享纹理时优先走 `gpu-shared`。显示器与 NVENC 分属不同适配器或共享纹理不可用时走 `cpu-pipe`，将 NV12 或旧服务的 BGRA 帧从管道直接读入映射的 GStreamer 缓冲区，读完后再获取桌面切换锁。

若只有安全桌面卡顿，查看被控端 `secure-capture` 事件的 `transfer`、`pipeFps`、`uploadFps` 和 `encodedFps`。`grabMs` 只计服务端抓帧耗时，安全桌面的 `captureToRtpP95Ms` 从上传后的探针开始计时，两者都不包含管道读取和缓冲区填充。在 Windows 上用随包 Python 运行 [SecureDesktopHandoffTest](../../apps/native-capture/gstreamer/test_gpu_video.py)，覆盖 1080p60 动态帧、旧服务回退和普通桌面恢复。模拟管道时应保留实际的读取逻辑，直接返回 `bytes` 会漏掉 0.1.103 中 `Gst.Buffer.fill` 逐字节处理 `bytearray` 的性能问题。

Windows 0.1.39 的普通桌面远控为获准的观看者单独启动 WGC，在开始采集前关闭系统光标。WebView2 的选屏预览同时运行时，DXGI 的原始桌面纹理可能已带有系统指针。这时用同一已授权显示器的 WGC 纹理作为 NVENC 输入，沿用 DXGI 帧时间戳。静止时复用最近的无光标纹理。主控收到首个对应的 RTP 帧后显示虚拟指针。退出远控时释放 WGC 会话；安全桌面继续按原有握手切换。

复测双光标时，同时开启同一显示器的 WGC 预览，用手机触控界面检查两处：解码视频中 Windows 箭头所在的像素，以及视频上方可见的虚拟指针。分别测试桌面箭头、网页文本指针、静止超过 5 秒和游戏自绘光标。单独采集 DXGI 只能验证没有并发预览时的行为。

GStreamer 通过对应的 RTP payloader 和 `webrtcbin` 发送标准媒体轨。共享端网页复用会议信令转发 SDP 和 ICE。本地预览和浏览器 RTP 兜底使用选源窗口已有的视频轨。纯原生发送时预览限为 15 fps，浏览器 RTP 或 SFU 有需求时恢复原始采集约束。

系统声音来自用户在选源窗口授权的音轨。网页复用 Opus 编码，把带时间戳的音频块交给同一个 GStreamer 媒体会话。键鼠走独立的远控 DataChannel 并沿用本机授权。会议内远控要求 ICE 两端选中直连候选。已授权的个人设备远控允许使用直连或服务器 TURN 中继。

原生自动模式按已探测的 D3D11 NVENC 编码器和 RTP payloader 尝试 AV1、H.265、H.264。HEVC 优先模式按 H.265、H.264、AV1 的顺序尝试。Android 观看端会用 WebRTC 解码能力检查 1080p60 的 AV1。浏览器未确认 AV1 可流畅且高效解码时，观看端优先使用双方共同支持的其他格式，或拒绝仅提供 AV1 的原生提议以触发下一种编码。原生管线运行失败时使用浏览器 RTP 兜底。旧版助手仍可使用 FFmpeg/NVENC 加 GStreamer RTP。RTC 面板分别列出实际视频编码格式、编码器和媒体传输协议。

共享端选择 HEVC 优先且采集助手支持 HEVC 数据通道时，拒绝 H.265 RTP 的 Windows 观看端可在 WebCodecs 能力检查通过后请求该通道。NVENC 使用原有已授权的屏幕，只有该观看者的视频改走 WebRTC 数据通道，电脑声音走同一连接的 Opus RTP。数据通道直连从不超过 4 Mbps 的发送预算起步，再按接收反馈和发送队列调节，总码率受共享设置限制。编码或解码失败、持续丢失动态画面时继续尝试 H.264 或其他剩余的编码。验收时对照两端的 `actualVideo`，它会记录 `H265`、`nvenc` 和 `webrtc-datachannel`。

## 个人远控的编码重试

按 `generation` 对照受控端的启动、offer、answer 和观看端的 `media-route`。若首次 offer 之前已报错，对端当时尚未收到该轮编码提议。每次只有唯一可识别的主视频编码时才从 SDP 记录 `codec`，多个候选时以实际接收统计为准。切换为 TURN 本身不会修改原生编码偏好。

Windows 发送和接收的 ICE 域名预解析最多并行处理 4 个域名，共用 2 秒。超时保留原始域名供 libnice 解析。未能绑定允许的物理网卡时，发送端在启动编码器前报告 ICE 初始化失败。原生助手的 offer 超时仍是 8 秒。

个人设备主连接在发出 offer 前遇到助手超时、ICE 初始化失败或本地连接中断，优先沿用当前编码。一次启动最多尝试 3 次，共用 30 秒，剩余时间不足 8 秒不会再启动同一轮重试。若一直失败，仍可进入浏览器回退。缺少 answer、ICE 刚连通或重连不再直接触发下一编码。明确拒绝、编码管线失败，或已收到 answer 且连续连通至少 8 秒仍没有画面确认时，保留原有兼容处理。

Web 请求 `native-startup-errors=1` 且 API 在 `ready` 中回应 `nativeStartupErrors` 后，可在受控端 `personal_remote_diagnostics` 中区分 `offer-timeout` 和 `ice-setup-error`。旧版只能记录 `sender-error`，不能据此认定编码器或 DNS 单独导致失败。

## 码率恢复与诊断

Windows 原生 RTP 远控发送端以 2 秒为固定窗口，按原始视频 `video`、RS-FEC 校验包 `fec` 和视频重传包 `rtx` 记录 `sent`、`lost` 和 `unknown`。发送数在 RTP 交给传输层时累计。丢失数来自接收端 TWCC 反馈，窗口结束后预留 1 秒收集反馈。到期仍未反馈的发送包计为 `unknown`。当 `sent > unknown` 时，按 `lost / (sent - unknown)` 统计已知包的丢失率。没有已知反馈时标为不可用，同时保留反馈覆盖率。没有发出该类包时三个计数均为零。

会议远控在 `screen_share_quality.samples[].links[].rtpLossWindows` 记录，个人远控在受控端的 `personal_remote_diagnostics.rtpLossWindows` 记录。查询滚动 API 日志时，用 `streamId` 和 `startedAt` 去重，按相邻窗口的计数求和再计算丢包率。新 Windows 客户端配合新 Web/API 提供此字段。浏览器发送和 HEVC DataChannel 不提供这组原生 RTP 计数。

[GStreamer 发送器](../../apps/native-capture/gstreamer/sender.py)的普通自适应路径使用 GCC 估计和该观看者上限的较低值。GPU RTP 在启用远控通道且未使用 HEVC 数据通道时使用 `fixed_rtp_rate`，按分配额度留出修复空间，不能把 GCC 估计直接视为该分支的编码目标。扣除 RTP 分包预算和已选 Opus 音轨后，发送端更新运行中的 NVENC `bitrate`。初始 VBV 按约 100 ms 配置，常规调码率保留 VBV。RTP 会话的关键帧请求以 `GstForceKeyUnit` 传到编码器。 [GStreamer D3D11 NVENC](https://gstreamer.freedesktop.org/documentation/nvcodec/nvd3d11av1enc.html) · [NVIDIA 编码器重配置](https://docs.nvidia.com/video-technologies/video-codec-sdk/13.1/nvenc-video-encoder-api-prog-guide/index.html#reconfigure-api)

原生 GPU 路径使用 UDP IPv6 直连、双方协商了视频 RTX，且 TWCC 显示持续丢包、队列时延稳定、当前估计偏低时，可发送有上限的短时 RTX 探测。只有两次基线相近的探测都显示实际发送量和确认量提升，才临时抬高 GCC 下限。队列压力、交付恶化、反馈超时或所选 ICE 路径改变会撤销或重置本轮验证。对 AV1 和 H.265，编码目标曾在 300 kbps 或以下至少 4 秒，恢复后视频预算达到 450 kbps 且距上次尝试满 30 秒，才随实际升码率尝试一次按新目标重设 VBV。H.264 继续沿用常规码率更新。

独立的 RTP 分包检查对比同一条 IPv6 UDP 直连上的长包与短包丢失。两次窗口均符合长包选择性丢失特征时，才将视频 payloader 的 MTU 从 1200 调为 1160。切换路径后重新取证。

按 `viewerLinkKey` 对齐发送端和接收端。发送端同时看编码目标、`rtc.encoderOutputMbps` 和 `rtc.rtpRateRecovery`。其中 `lastTrial.requests` 为本轮主动重传请求数，`lastTrial.rtxPackets` 是同一探测期间实际发出的 RTX 包数，也可能计入观看端正常请求的重传。接收端看实际接收视频码率、解码帧率和平均抖动缓冲时长。 [掉帧日志与恢复字段](../04-deployment-and-operations.md#屏幕共享掉帧日志)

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
pnpm --filter '@meeting/native-capture' build
node apps/native-capture/diagnostics/cold-nvenc.mjs --gstreamer-rtp --routes=direct --codecs=av1 --repeats=1 --viewers=2 --seconds=14 --audio --remote-control
```

`--remote-control` 使用正常浏览器授权流程及隔离的 Windows 宿主测试替身，交付测试输入，避免移动实机鼠标。对支持 H.265 RTP 的浏览器可用 `--codecs=h265`。如果浏览器的 SDP 拒绝 H.265，可加 `--expect-rtp-codec=h264` 验证经 GStreamer 回退到 H.264。

构建前编译依赖的 contracts 包。向桌面构建脚本同时传入发布序号和便携 GStreamer 目录，生成包含 GStreamer 与混合 GPU 桥接的 ZIP 和安装器。正式发布前先验签并核对当前 Windows 稳定清单，输入更高且尚未发布的序号。签名沿用构建时的同一序号。 [签名发布流程](client-releases.md#构建和签名-windows-下一版本)

```powershell
pnpm --filter '@meeting/contracts' build
$releaseSequence = [int](Read-Host '输入已核对的 Windows 发行序号')
pwsh -NoProfile -File scripts/build-desktop-client.ps1 -Sequence $releaseSequence -GStreamerRuntime output/gstreamer-portable
```

## Windows 0.1.33 的历史实测证据

0.1.33 隔离安装通过启动检查，随包探测识别 AV1、H.265、H.264 硬件编码，D3D12 桥接插件加载通过。0.1.33 沿用 0.1.32 的媒体实现。0.1.32 签名包在本机 IPv6 直连、约 15% 受控随机丢包的 NVENC AV1 测试中执行了一次 VBV 重设。该场景末段接收视频码率中位数约 1.11 Mbps，0.1.31 对照约 0.66 Mbps。

用户曾在实际 IPv6 直连会议的接收端看到约 8.9 Mbps。这是该次会话的现场采样值。用同场次的发送端编码输出、接收端实收、丢包和缓冲记录判断后续波动。 [现场日志查询](../04-deployment-and-operations.md#屏幕共享掉帧日志)

## Windows 0.1.23 的编码器验证

同一 RTX 4070 Ti 的独立 D3D11 合成纹理验证覆盖 AV1、H.265 和 H.264。设定 8→4 Mbps 时，NVML 观察到三个编码各自的硬件会话 ID 保持不变。RTP payloader 发出的上行关键帧请求之后，下一次进入 NVENC 的图像对应带完整头部的独立帧，三种编码均通过。驱动声明支持动态码率。原始记录位于 `output/gstreamer-gpu/synthetic-rtp-qpc-av1-h265-h264.json` 与 `output/gstreamer-gpu/nvenc-session-ids.txt`。

## Windows 0.1.22 的已测条件

- 真实 FFmpeg/NVENC、RTX、Edge 158、双观看端、1080p60、AV1 直连和 Opus。最终码率预算下两路经 GStreamer 发送标准媒体轨，实际呈现了 629 和 626 帧，首画后的最大间隔约 50 和 53 ms。远控授权后交付了一条输入。记录 `output/native-validation/cold-1796058556699`。
- HEVC 优先在同一 Edge 上被拒绝，随后改用 GStreamer AV1 继续输出视频和 Opus。记录 `output/native-validation/cold-1796057983629`。支持整条 HEVC RTP 路径的目标设备仍待实测。
- H.264 的 1080p60 独立直连复测确认了浏览器 RTP 解码、Opus 和协商的控制通道。记录 `output/gstreamer-runtime/direct-smoke-1080p60-av1-h264-h265.json`。
- GStreamer 的关键帧反馈接到既有编码池。正在运动时由原编码器的周期关键帧提供恢复，静止时可重放仍对应当前桌面的独立帧。码率切换仍以现有 NVENC 进程的就绪关键帧交接，编码池满时保留原流。需要现场测量持续公网拥塞时的恢复和清晰度。
- 会话选择的是总发送上限。GStreamer 按总上限和估算带宽调度，FFmpeg/NVENC 的目标为扣除分包开销和已选 Opus 音轨之后的预算。调小总上限会尝试一次就绪关键帧交接，即使降幅小于自动调速阈值。
- 中继验证使用了授权的本机 TURN 夹具。旧 `node-turn` 在回环地址下无法与 libnice 完成分配。绑定本机私有接口后 ICE 能完成，旧夹具仍缺少正确的 ChannelBind 完整性校验和入站 ChannelData 转发，网页按计划回退到浏览器 RTP。在单独更正夹具后，原 GStreamer 发送器与 Edge 的 relay 对 relay 流完成 DTLS，实际呈现 109 张 AV1 画面，收到全部 191 个 Opus 包，远控不可用。生产 coturn 和公网仍待复测。记录 `output/gstreamer-runtime/private-turn-media-av1-relay-ingress.json`。

## 生产发布

当前版本与签名清单见[客户端发布记录](client-releases.md#当前版本与安装)。以下为各次发布的历史证据。

2026-12-02（香港时间），Windows 0.1.33（发布序号 34）进入生产稳定渠道，构建提交为 `5d4a58a91cd62cc3a69ca4ee2e2057c4e4293116`。接手时核对公开发布证明和签名清单，并从交接页查找本地归档。 [公开发布证明](https://meet.babagan.cloud/downloads/clients/windows-current/release-proof.json) · [签名更新清单](https://meet.babagan.cloud/downloads/clients/windows-current/stable.json) · [发布交接](babagan-handoff.md)

### 历史发布

2026-12-01 02:21（UTC+8），D3D11 网页、日志 API 和 Windows 0.1.23（序号 24）在同一次发布上线。三者构建提交为 `40de64285c3c4a9765f897f2ed5ad0b4380129e6`，相对 `e93c8c2` 仅更新 Windows 版本元数据。发布记录为 `var/releases/update-20261130T182002Z-2632145/release.json`。已核验生产容器、实际运行的日志契约、网页资源、签名清单及两份 Windows 下载的 SHA-256。

0.1.23 上线后清理了 40 个未受当时签名清单引用的历史 Windows 安装与更新文件、23 份已核验的旧上传归档及 3 个旧暂存目录。保留 Windows 0.1.23、0.1.22 和旧签名渠道引用的 0.1.6。三个安装地址和生产回滚资料均通过清理后检查。通用 Git bundle 继续保留。

2026-12-01 01:20（UTC+8）发布配套网页和 Windows 0.1.22，稳定更新序号为 23。网页和客户端构建提交均为 `64188c329c509ae1355fb6d5a8212050c5dcbd16`，生产 API 为 `8704ddce812b41cdb9184b19cca1a5b36b87fcf5`。发布前确认没有活动会议。生产发布记录位于 `var/releases/update-20261130T171950Z-2615470/release.json`。发布后五个生产容器均通过健康检查。

Windows 0.1.22 的记录用于对照旧 FFmpeg/NVENC 与 GStreamer RTP 路径。与 0.1.23 同期记录的生产 coturn 和 H.265 兼容性验证范围见上方历史测试。 [Windows 0.1.22 安装包](https://meet.babagan.cloud/downloads/clients/windows/0.1.22/BabaganClientSetup-0.1.22.exe)

0.1.23 已移除项目软件视频编码及对应的 OpenH264 下载资产。本次发布从已复核的独立检出运行更新器，按新清单校验现行媒体资产。 [独立检出更新器](../04-deployment-and-operations.md#41-旧服务器首次获取更新器)
