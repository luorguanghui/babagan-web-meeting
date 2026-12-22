# Babagan 客户端 P2P 屏幕共享与远程协助交付说明

这是 2026-12-04 的本地候选交付记录。构建路径和哈希对应当时暂存制品。复核这些制品需要保留的原件，当前安装包、配套 Web/API 和签名发布入口见[发布交接](runbooks/babagan-handoff.md)。

## 安装和启用

| 客户端 | 本次构建 | 当时的本机产物路径 |
| --- | --- | --- |
| Windows x64 | 0.1.52，更新序号 52，随包 GStreamer 1.28.9 和 libnice | `output/birthday-windows/BabaganClientSetup-0.1.52.exe` |
| Android | 0.1.9，versionCode 10，调试签名，arm64-v8a、armeabi-v7a、x86、x86_64 | `artifacts/android/Babagan-debug.apk` |

两端安装新客户端，同时部署本工作区的 Web 与 API。客户端壳加载服务器上的会议页面。API 默认关闭增强协商；启用后，新客户端会在允许直连的屏幕 P2P 会话上自动协商。使用已有代理或 CDN 的部署应配置独立 UDP 地址验证服务和至少三个不同的 UDP STUN 端点，以便识别线性步长。只取得不足量样本时仍可进行普通 ICE。具体域名、配置项、端口、双栈转发和关闭方法见[信令服务配置说明](p2p-punch-signaling.md)。

Android 最低 API 26，目标 API 36。已有正式签名安装需要同一签名的 Release APK 才能覆盖更新。Windows 需要项目支持的 WebView2 运行时。这里交付本地构建，线上网站、API、更新源与用户设备均未部署。

## 会议入口及组件

共同入口是 `apps/web/src/pages/meeting-room-page.tsx`。共享按钮取得会议共享权并选择采集来源。共享者的 `P2pShareController` 为每名观看者创建独立会话；观看者在同一页面经 `P2pViewerController.acceptOffer` 接收当前共享者的 offer。信令使用已鉴权的 `/api/v1/meetings/:slug/p2p` WebSocket。

| 共享端与入口 | 发送组件 | Windows 或 Android 客户端观看组件 |
| --- | --- | --- |
| Windows 原生整屏，共享引擎选中受支持的原生 RTP 编码 | 原生采集 helper、`NativeRtpPeer`、`gstreamer/sender.py` 内的 webrtcbin/libnice，发送视频 RTP 和获准的 Opus 屏幕音频 | 本机原生 UDP 适配器收包，WebView2 或 Android WebView 内的原有 PeerConnection 检查、解密、解码，交给会议共享画面 |
| Windows 客户端网页采集、窗口或标签页共享、原生采集后由客户端网页编码、编码器兼容回退 | 现有选择器或 `getDisplayMedia` 取得轨道，`P2pShareController.establishSession` 使用 WebView2 的媒体 PeerConnection，原生适配器持有跨网 socket | 同上；由本地播放路径处理获准的共享声音 |
| Android 共享 | 系统 MediaProjection 和 `ScreenCaptureService` 采集；`captureAndroidScreen` 将轨道送入本机 WebView，再由会议发布 PeerConnection 连接跨网适配器 | 同上；Android 10 及以上的设备播放音频仍受本机授权和被采集应用策略约束 |
| 对 Windows 共享屏幕请求远程协助 | 既有 Windows 原生整屏被控入口；浏览器媒体路径或 GStreamer 对应的已协商、有序 DataChannel，ID 24 | Windows、Android 观看端沿用现有控制器与可用操作。原生 UDP 适配器与视频共用同一会话 |

这涵盖 Windows→Windows、Windows→Android、Android→Windows、Android→Android 的屏幕收发。Android 共享者没有新增被控角色。Windows 网页标签页采集也不获得整机输入授权。远控就绪仅代表通道可以使用；每次请求仍需共享端本机同意。本机停止、撤销、断连和更换 PeerConnection 都沿用现有授权生命期。会议麦克风由 LiveKit 承载；显式 TURN、SFU、MoQ 和旧客户端或纯网页端各自使用原有路径。

| 接入位置 | 源文件 |
| --- | --- |
| 会议页面、共享者与观看者 | [会议页面](../apps/web/src/pages/meeting-room-page.tsx)、[共享控制器](../apps/web/src/meeting/p2p-share-controller.ts)、[观看控制器](../apps/web/src/meeting/p2p-viewer-controller.ts) |
| 公共会话与 WebSocket | [前端协调器](../apps/web/src/meeting/p2p-punch.ts)、[客户端信令](../apps/web/src/meeting/p2p-signaling.ts)、[服务端协调器](../apps/api/src/p2p/punch-coordinator.ts) |
| 各端原生桥及媒体栈 | [Windows 宿主](../apps/desktop/windows/P2pTransport.cs)、[Android 宿主](../apps/android/app/src/main/java/cloud/babagan/meeting/P2pTransport.java)、[Android 采集桥](../apps/web/src/client/android-capture.ts)、[GStreamer 发布](../apps/native-capture/gstreamer/sender.py) |
| 采样、策略、socket 接管 | [STUN 采样](../apps/p2p-transport/gather.go)、[NAT 分类与角色分工](../apps/p2p-transport/policy.go)、[探测循环](../apps/p2p-transport/probe.go)、[ICE 数据报桥](../apps/p2p-transport/bridge.go) |
| 远控授权与撤销 | [共享端](../apps/web/src/meeting/remote-control-host.ts)、[观看端](../apps/web/src/meeting/remote-control-viewer.ts)、[Windows 本机授权与输入](../apps/desktop/windows/RemoteControl.cs) |

## 实际 UDP 路径

1. 会议 WebSocket 收到双端同代能力后，为当前共享者与单个观看者生成会话 ID 和随机密钥。原生 worker 通过可信会议主文档的私有管道接收命令。地址证明、取消和代次都按该观看者隔离。
2. 在同一网卡、地址族和 UDP socket 上依次请求不同的 STUN 端点。相同映射、至少三个样本的有序步长和不规则映射分别用于选择锥形、线性、随机策略。重复的反射端点不增加证据。公网 IPv6 host 组可以在地址和端口通过验证后参与同族配对。普通 ICE 先启动，已有直连会终止额外探测。
3. 策略按双方角色安排预测、从多个本地 socket 发包或从已绑定 socket 向对端公网地址尝试随机端口。锥形双端轮换分工；锥形和线性先预测，双线性尝试预测落点；预测窗口结束后升级；线性与随机混合、双随机分别走碰撞分支。IPv6 优先，探测以 12 ms 为发送节拍，每轮 20 秒，最多 3 轮，按模式冷却 5 秒或 120 秒。网络可达性复查使用本轮成功的同族反射端点。
4. 单会话最多使用 6,200 个探测包，常规上限 100 个/秒，认证握手另有 8 个/秒余量。单个客户端进程合计上限为 200 个/秒、9,000 个/分钟、320 个 socket，最多同时持有 12 个会话。客户端宿主采用单实例。停止、代次作废、换网、退出或原生进程结束均释放所属任务和 socket。
5. 双方以本代密钥确认同一个往返路径。胜出的 UDP socket 保持打开，其他探测 socket 释放。双方在胜出 socket 上用独立派生的密钥互验 1,200 字节 SRTP 及 DTLS 类型测试记录。3.5 秒内未双向确认就结束补充路径，原播放继续。通过预检后，原生程序才把本机 ICE 数据报入口交给 GStreamer/libnice 或 WebView。原有 ICE agent 向候选发送标准 Binding 检查；适配器校验本机来源、ICE USERNAME 和 MESSAGE-INTEGRITY，使用胜出 socket 和实际对端地址传递检查。对端 ICE agent 的认证响应回来后，才允许承载会议 DTLS、SRTP/SRTCP 和 SCTP。媒体和控制保持端到端加密。
6. 统计面板将 ICE 的已选远端地址与本机适配入口逐一匹配，再核对该 socket 的流量及视频发送或解码计数。Windows 原生发送读取 libnice 的实际选中候选，网页媒体读取视频所属 ICE transport 的 `selectedCandidatePairId`。补充候选加入当前会话，保留原有 TURN 分配和媒体轨道。探测失败时继续原有线路。

该实现采用可随两个客户端构建的原生数据报适配器。WebView/GStreamer 仍持有各自 ICE、DTLS、编解码和远控逻辑；跨网收发由适配器持有的实际命中 socket 完成。libnice 的公开 API 提供获取现有 socket 和添加远端候选的方法。[libnice NiceAgent API](https://libnice.freedesktop.org/libnice/NiceAgent.html) · [ICE 标准 RFC 8445](https://www.rfc-editor.org/rfc/rfc8445.html)

Windows 随包的 libnice 0.1.24 增加了一处重新提名补丁。原生发布者处于 controlling 角色、当前选中 TURN、本机登记的更高优先级直连已完成认证检查时，libnice 对该候选发起带 `USE-CANDIDATE` 的标准检查。旧链路在提名事务期间继续工作。普通远端 candidate 无权登记本机端口。Windows 包包含对应上游源码、补丁、许可证和重建脚本。[补丁](../apps/native-capture/gstreamer/libnice-0.1.24-punch.patch) · [DLL 重建与 ABI 核验说明](../apps/native-capture/gstreamer/libnice-build.md)

## 查看连接记录

打开会议设置中的 WebRTC 统计，再展开 **P2P 连接记录**。每条记录包含时间、对端身份、会话 ID 和 ICE 代次。面板在本次会议中保存最近 256 条；展开 JSON 可选择并复制。

| 记录 | 现场判读 |
| --- | --- |
| 采集 NAT 映射、开始探测 | 对照策略名、轮次和地址族，判断是否从线性预测升级到了碰撞探测 |
| 探测命中 | 地址是胜出 socket 实际收到认证探测的外网对端 |
| 媒体数据报预检通过 | 胜出 socket 已双向通过加密媒体数据报检查，此后才向媒体 ICE 栈提供候选 |
| ICE 选中打洞候选对 | 地址是媒体 ICE 栈选中的本机适配入口；用会话 ID 与上一行关联 |
| 打洞线路承载视频 | 选中入口后原生流量和视频计数都增长。接收侧的 `video-decoded` 证明有新画面 |
| 远控通道就绪 | 同会话远控 DataChannel 已打开。用户授权状态仍在原远控界面显示 |
| 探测或线路结束 | 原因包括 `no-verified-public-address`、`no-common-address-family`、`network-unreachable`、`media-preflight-timeout`、`candidate-not-selected` 及会话停止原因 |

记录中的真实对端地址与 ICE 统计的本机入口地址用途不同。只看到“探测命中”，仍不能判定屏幕或远控已切换。会话密钥、回执票据、SDP 密码和远控消息内容均不写入此记录。

## 复现构建与受控验证

在仓库根目录使用 PowerShell 7、Node 24、pnpm 10.34.5 和 Go 1.23 或更新版本。Windows 构建另需 Git、x64 VS C++ 工具链、.NET Framework 编译器、64 位 Python 3.12 与 GStreamer 1.28.9 MSVC x64 开发 SDK。Android 使用 Gradle 8.13、Android SDK 36 和 NDK r28c。Go 可以在 PATH 中，或由 `BABAGAN_GO` 指向其绝对路径。

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm test
./scripts/prepare-gstreamer-runtime.ps1 -Destination output/gstreamer-portable
./scripts/build-desktop-client.ps1 -Destination output/birthday-windows -Sequence 52 -GStreamerRuntime output/gstreamer-portable
./scripts/setup-android-dev.ps1
./scripts/build-android-client.ps1 -Configuration Debug
```

准备 GStreamer 的命令接受新的输出目录；已有同版本便携 runtime 时直接传给构建脚本。正式 Android 签名参数见 [Android 构建说明](../apps/android/README.md)。Go 的本地网络测试标签只用于以下受控验证，两个安装包都使用生产构建。

```powershell
$goTool = if ($env:BABAGAN_GO) { $env:BABAGAN_GO } else { (Get-Command go.exe).Source }
$fixtureDir = Join-Path $PWD 'output/p2p-transport'
New-Item -ItemType Directory -Force $fixtureDir | Out-Null
Push-Location apps/p2p-transport
try {
  & $goTool test -count=1 ./...
  & $goTool vet ./...
  & $goTool build -tags babagan_loopback_fixture -o (Join-Path $fixtureDir 'punch-fixture.exe') .
  & $goTool build -tags babagan_loopback_fixture -o (Join-Path $fixtureDir 'turn-fixture.exe') ./testfixture/turn
} finally { Pop-Location }
$adapter = Join-Path $fixtureDir 'punch-fixture.exe'
$turn = Join-Path $fixtureDir 'turn-fixture.exe'
foreach ($scenario in 'direct','upgrade','fallback','ice-timeout','media-blackhole') {
  node apps/web/e2e/p2p-punch-media.mjs $adapter $scenario $turn
}
```

浏览器实测使用本机私有 IPv4 网卡、临时 STUN/TURN 服务和两个真实 Chromium 实例上下文。测试隔离普通 host 候选，运行生产共享、观看和 WebSocket 客户端控制器。测试中的控制消息是可比较的回环数据。现有远控回归另外验证授权与输入释放，没有向用户桌面注入测试输入。

## 开发验证记录

Web、API、共享契约及原生采集服务构建通过。工作区 Vitest 通过 1,879 项，跳过 31 项；Go worker 通过 17 项测试及 `go vet`。Chrome 正常会议页面的 4 个端到端用例通过，覆盖主持人授权、点击共享、真实 SDP/ICE、观看、停止，以及参会 cookie、Origin 和共享者权限。部署检查覆盖 Compose 默认及双栈配置的解析、部署脚本和防火墙清单；本机没有 Docker 引擎，未启动生产容器。

当前产品源码的 ESLint 检查通过。仓库根目录直接运行 `pnpm lint` 会同时遍历既有工作树和归档目录，报告 192 项错误。复核当前产品源码可运行 `pnpm exec eslint . --ignore-pattern '**/.worktrees/**' --ignore-pattern '**/var/**'`。

下列帧数来自本机合成视频。每次 TURN 用例先读取接收端真实已解码帧，再启动升级或注入故障，结束时核对同一个 PeerConnection 仍保持连接。

| Chromium 会议控制器用例 | 实际观测 |
| --- | --- |
| 只允许适配器候选 | 解码 20 帧，收到 66 个音频包，双向通道可用，接收端确认控制文本 |
| 已有 TURN 画面，允许升级 | TURN 先解码 6 帧，随后选中增强直连并继续到 35 帧，收到 111 个音频包，控制文本送达 |
| 探测包可达，丢弃 SRTP 预检 | 记录探测命中及预检超时。原 TURN 从 6 帧增至 59 帧，未记录媒体切换 |
| 预检成功，破坏标准 ICE 的认证密码 | 记录命中、预检通过和候选未选中；原 TURN 从 5 帧增至 244 帧 |
| 地址验证失败 | 原 TURN 从 5 帧增至 17 帧 |

原生传输另有真实 UDP 的可控分支用例：让线性预测使用的基础 socket 始终无法握手，5 秒后进入生日阶段，只放行新的本地源端口，再断言被接管的 socket 正是获准的临时 socket。Go 测试也覆盖已绑定网卡的 IPv6 host、同族配对、STUN 事务、认证、预算、并发隔离、超时与资源释放。Windows 与 Android 的实网 NAT 组合及现场画质仍待验收。

GStreamer 用例使用随包 Python 和生产 `sender.py`，输入合成 H.264 和 Opus，另一端运行真实 Chromium。复现方式如下，最后一个参数可以选择 `direct`、`upgrade`、`fallback` 或 `blackhole`。

最终 Windows 包内的生产 worker、GStreamer 和修补后的 DLL 已在同机全球单播 IPv6 网卡上完成以下实测。IPv4 TURN 与 IPv6 直连的候选对由两端实际读取。

| 用例 | 结果 |
| --- | --- |
| IPv6 直接建连 | 解码 13 帧、收到 15 个音频包，远控 DataChannel 双向文本送达 |
| IPv4 TURN 切到 IPv6 | TURN 已解码 6 帧，双方选中各自的适配器候选，继续解码到 41 帧、收到 41 个音频包，远控通道双向可用 |
| IPv6 路径只丢 SRTP | 外部故障模拟端丢弃 42 个预检包，双方都记录探测命中，未向媒体 ICE 提供候选。原 IPv4 TURN 从 7 帧解码到 102 帧 |
| 主动取消探测 | 原 IPv4 TURN 从 5 帧继续解码到 24 帧 |

```powershell
$release = Get-Content -Raw output/birthday-windows/release.json | ConvertFrom-Json
$gstPython = Join-Path $release.payload 'runtime/gstreamer/python.exe'
node apps/native-capture/diagnostics/punch-gstreamer-media.mjs $gstPython (Get-Command ffmpeg.exe).Source $adapter $turn upgrade
```

本机拥有可用全球单播 IPv6 时，可使用同轮测试的包内生产程序。生产 worker 路径取自上例 `release.json` 的 `payload` 目录，文件为 `Babagan.P2pTransport.exe`。该用例使用已授权的本机地址，公网路由和运营商过滤策略需现场检验。

Windows 0.1.52 安装器共 127,791,104 字节，SHA-256 为 `3d6c85d5388c0d70934302a5088b5b764a260dc02e351c5231c3c55b78760f12`。已在隔离目录完成安装器解包和客户端启动检查。包内 webrtcbin 实际加载了修补后的 libnice 0.1.24，其 176 个导出符号及序号、12 个运行库依赖均已与原版对照。

本次 Windows 安装器未做 Authenticode 签名。安装器构建包含 50 项更新检查、85 项远控检查、21 项显示选择器检查和 12 次 helper 退出竞态检查。GStreamer Python 回归运行 87 项，通过 85 项、跳过 2 项。实测时可选插件扫描器和 `gstges.dll` 曾报加载警告，实际使用的 webrtcbin、libnice、音视频 RTP 和 DataChannel 均通过收发检查。自动审批阻止了递归清理旧安装器暂存目录，因此构建目录中保留了先前的展开副本；现场安装请使用上面核验过的 EXE。

Android APK 的 SHA-256 为 `84edf9f4202ac6edfada372f8d57bc714179a2595e52ad9d8c884a6023e17f63`。签名验证和四种 ABI 的 ELF 检查通过，79 个 JVM 测试通过，Android lint 为 0 个错误、8 个警告。未在 Android 真机上运行此 APK。

## 现场验收项目

- 分别测试四种平台收发组合。Windows 共享端各跑原生整屏和网页采集／编码，Android 共享端测试系统投屏同意、声音授权、转屏和停止共享。
- 在可取得的锥形、线性对称、随机对称、双随机、IPv6 优先及 IPv4-only 网络上记录建连耗时、实际模式、成功率、画质、音画同步和远控延迟。现场收益以接收端持续解码、同代已选候选与控制消息的实际结果为准。
- 准备至少两名观看者。一人切换网络或退出时，核对另一人的画面、会话 ID 和授权；再试停止共享、撤销、再次共享及 ICE 重启，确认旧代记录不会驱动新会话。
- 在已有 TURN 画面时尝试升级并记录前后画面。屏蔽探测 UDP 或使地址验证失败时，核对 TURN 解码帧持续增长。显式 TURN、纯网页或旧客户端、SFU、MoQ 及会议麦克风分别复测。
- 对 Windows 原生整屏发起远程协助，分别验证本机同意、拒绝、主动停止、撤销和断连后重新请求。复核每个阶段的会话 ID 与实际显示的画面。
