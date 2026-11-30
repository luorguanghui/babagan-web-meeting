# Babagan Windows 远控接手与验收记录

2026-12-01（香港时间）。调研基线为 Windows 0.1.23。现场验收需要被控 Windows、已获准的主控设备及对应账号。本文所列本机对照使用合成画面或测试替身。

## 提交与运行版本

| 对象 | 核对结果 |
| --- | --- |
| 本地 `main`、`origin/main` 和远端 `refs/heads/main` | `867941a33217372bb4abc7479dc2d1844b1df521`。相对发布提交的 Git 差异只有文档。参考库与 `win-capture/` 是接手时已有的未跟踪资料。 |
| 本机安装的 Windows 客户端 | 安装指针为 `0.1.23`、序号 `24`，可执行文件 `ProductVersion` 为 `0.1.23`，与已验签归档中的同名二进制逐字节相同。已运行安装目录中的 `Babagan.Client.exe --smoke-test`，退出码 0，报告 `ready=true`、`captureStarted=false`、`version=0.1.23`。 |
| 在线 Windows 渠道与会议网页 | 健康端点均为 HTTP 200。在线稳定清单和发布证明与本地归档逐字节相同。仓库发布器的离线验签校验了两份产物，序号 `24`，发布提交 `40de64285c3c4a9765f897f2ed5ad0b4380129e6`。在线 `/client` 返回 200，引用 `index-hKipYo4t.js` 和 `index-D9bQa3Vq.css`。 |
| 主控端 | 本机 Edge 可执行文件版本 `158.0.4370.45`，WebView2 运行时为同一版本。Android 在线稳定渠道为 `0.1.6`、序号 `7`。现场主控手机或独立网络的第二台电脑未接入，实际运行版本待从该设备的工作台或浏览器读取。 |

[Windows 线上稳定清单](https://meet.babagan.cloud/downloads/clients/windows-current/stable.json) · [发布证明](https://meet.babagan.cloud/downloads/clients/windows-current/release-proof.json) · [Android 线上稳定清单](https://meet.babagan.cloud/downloads/clients/android/stable.json) · [本仓库交接](../runbooks/babagan-handoff.md)

已读参考库 01、02、06、09。01 用于检查 D3D11 采集与光标呈现，02 用于对照绝对输入、相对输入和防双光标，06 用于识别系统服务和交互桌面的权限边界，09 的 VPN 候选代价只用于路径排序。现有原生 WLAN 绑定对照见 [原生共享设计第 128 行](../superpowers/specs/2026-11-30-native-sharing-p2p-next-design.md#对照-09-中的-ice-迁移和接口选择)。

## UAC 安全桌面

本机为 Windows 11 专业版 `10.0.26300`，交互会话 1、未提升的进程。读到的策略值为 `EnableLUA=1`、`PromptOnSecureDesktop=1`、`ConsentPromptBehaviorAdmin=5`、`ConsentPromptBehaviorUser=3`、`EnableUIADesktopToggle=0`。CredUI 的 `EnableSecureCredentialPrompting` 没有显式设置。使用同一未提升进程请求 `DESKTOP_READOBJECTS` 时，`Default` 可打开，`Winlogon` 返回 Win32 错误 5。这里验证了桌面对象权限，现场 UAC 同意和凭据流程仍需实测。

- **画面**。DXGI 安全桌面复制要求 `LOCAL_SYSTEM`。切换桌面时 DXGI 帧复制可返回 `DXGI_ERROR_ACCESS_LOST`，普通桌面恢复后可以重新建立采集。0.1.23 的 FFmpeg/I420 路径有桌面暂停与恢复逻辑。D3D11/GStreamer 路径在进入该逻辑之前就完成配置，真实 UAC 后的 D3D11 视频恢复仍需实测。`Winlogon` 桌面还承载登录和安全注意序列，桌面名本身无法确认画面是否属于本轮 UAC。 [DXGI DuplicateOutput](https://learn.microsoft.com/en-us/windows/win32/api/dxgi1_2/nf-dxgi1_2-idxgioutput1-duplicateoutput) · [DXGI AcquireNextFrame](https://learn.microsoft.com/en-us/windows/win32/api/dxgi1_2/nf-dxgi1_2-idxgioutputduplication-acquirenextframe) · [Windows 桌面对象](https://learn.microsoft.com/en-us/windows/win32/winstation/desktops) · [Babagan 采集选择](../../apps/native-capture/src/server.ts)
- **输入**。`RemoteControl` 要求未提升的交互进程、活动共享、单屏和 `Default` 桌面。离开 `Default` 会终止远控授权，暂时无法发出的按键及按钮释放会在普通桌面可用后重试。普通桌面上的管理员窗口还有独立的 UIPI 边界。同一 `Default` 桌面上，用自有隐藏窗口实测私有 `WM_APP` 消息，中完整性→中完整性送达 1 条，低完整性→中完整性返回错误 5、送达 0 条。此对照只测了消息投递。`SendInput` 的官方限制同样只允许向相同或更低完整性级别投递，返回值无法单独诊断 UIPI。 [Windows PostMessageW](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-postmessagew) · [Windows SendInput](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput)

以 `40de642` 源码编译的 C# 测试通过 33 条断言，覆盖本地同意、会话绑定、超时撤销、离开普通桌面时终止及返回后重新授权、延迟释放。FFmpeg/I420 采集恢复测试通过 19 个用例，覆盖模拟桌面不可用、暂停和恢复。两组测试分别替换了 `SendInput` 和桌面可用性。

后续提供的参考 10 补充了桌面切换会使复制器失效、采集线程桌面归属和恢复时重建的关系。用户确认，被控者接受远控请求时完成一次会话授权，授权应允许获准主控处理策略允许的 UAC。授权可随时撤销。Windows 安全桌面的系统权限仍由操作系统决定，UIAccess 未覆盖系统完整性级别。当前候选实现普通桌面恢复，安全桌面能力需要受支持的集成。凭据由 Windows 的可信界面处理。 [Windows UIAccess 安全模型](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-securityoverview) · [Windows 交互式服务](https://learn.microsoft.com/en-us/windows/win32/services/interactive-services)

候选在 D3D11 采集输出处增加了普通桌面检查。Windows 拒绝访问桌面、读不到名称或桌面不是 `Default` 时丢弃采集帧。GStreamer 1.28.9 本身处理 DXGI 复制失效并重试，回到 `Default` 即重新转发其正常帧。新增两项测试覆盖名称与权限边界，以及模拟切换期间的丢帧和同管线恢复。只读探针在真实普通桌面成功执行 1,000 次，平均约 8.37 µs。真实 UAC 后的 D3D11 出画恢复和断线键鼠释放留待现场。 [GStreamer DXGI 释放与重试](https://github.com/GStreamer/gstreamer/blob/1.28.9/subprojects/gst-plugins-bad/sys/d3d11/gstd3d11dxgicapture.cpp#L1826-L1841) · [采集源处理](https://github.com/GStreamer/gstreamer/blob/1.28.9/subprojects/gst-plugins-bad/sys/d3d11/gstd3d11screencapturesrc.cpp#L1325-L1345)

| 交付方式 | 范围与前置条件 | 当前状态 |
| --- | --- | --- |
| Microsoft Intune Remote Help 独立窗口 | 已部署原生 Remote Help、组织 Entra 账号和许可、帮助者获授 Elevation 权限、被控端接纳本次协助。微软文档支持在远程提升流程中处理 Windows 凭据。配置了 `EnableSecureCredentialPrompting` 的设备需按微软限制验收。 | 本机未发现安装或运行中的 Remote Help。待有租户、许可和第二端时验证管理员同意、取消、凭据提交和撤销。 |
| RustDesk 已安装模式独立窗口 | 使用安装服务、明确的交互式接受和本次会话权限。待验证真实安全桌面及普通桌面恢复。凭据由被控端在 Windows 提示中输入，RustDesk 的发送管理员凭据选项不纳入此交付。 | 本机未发现安装或运行中的 RustDesk。待在测试机验收已安装模式。 |
| Babagan 内嵌 | 需要能处理安全桌面的受支持集成、仅绑定本次被控端同意与指定主控的隔离视频输入、明确的撤销及释放行为、返回普通桌面后的采集恢复。凭据继续由 Windows 授权界面处理，Babagan 只传最少会话状态。 | 现有普通桌面路径维持原权限。当前未找到可直接内嵌且满足上述边界的产品接口。 |

独立窗口是已调研的备选交付方式。当前内嵌 Babagan 的 `remoteControl.stopped` 只表示授权结束，无法判断 UAC 已同意还是取消。现场将管理员同意式和标准用户凭据式分开，在每种受支持组合中验证同意、取消、撤销、断线释放、普通画面恢复及获准主控之外的另一名观察者无法取得 UAC 画面。凭据组使用测试账号并从报告、录制和日志中排除凭据。 [Microsoft Remote Help 会话](https://learn.microsoft.com/en-us/intune/remote-help/start-session) · [Remote Help 权限](https://learn.microsoft.com/en-us/intune/remote-help/plan) · [RustDesk Windows 安装](https://rustdesk.com/docs/en/client/windows/) · [RustDesk 交互批准](https://rustdesk.com/docs/en/self-host/client-configuration/advanced-settings/#approve-mode) · [RustDesk 提升与凭据处理](https://rustdesk.com/docs/en/client/windows/windows-portable-elevation/)

复核了直接使用 Babagan 虚拟鼠标点击真实提示的接口。Babagan 的会话授权用于确认输入来源，Windows 独立校验安全桌面与完整性级别。微软公开文档未提供接收现有 Babagan 授权、向安全桌面传入虚拟鼠标点击的接口。Intune 的 Graph 协助请求只返回 HTTP 204，提升依赖 Remote Help 自己的会话。旧版 Remote Assistance 的相关 UIAccess 策略会把提示移到普通桌面，与保留安全桌面的要求冲突。 [Windows UAC 安全桌面](https://learn.microsoft.com/en-us/windows/security/application-security/application-control/user-account-control/how-it-works#securing-the-elevation-prompt) · [Graph 远程协助](https://learn.microsoft.com/en-us/graph/api/intune-devices-manageddevice-requestremoteassistance?view=graph-rest-1.0) · [Windows UAC 策略](https://learn.microsoft.com/en-us/windows/security/application-security/application-control/user-account-control/settings-and-configuration)

## 游戏内鼠标移动

0.1.23 的手机触控板在网页侧累计并限制绝对归一化坐标，WebRTC DataChannel 传递绝对移动，Windows 输入桥再把它转换为 `SendInput` 的绝对主显示器坐标。按钮和滚轮同样附带绝对坐标，宿主先移动再投递。这条路径可以移动 Windows 系统指针，但仅凭游戏画面中的自绘光标无法判定游戏读取的是 Raw Input、锁定后相对位移，也无法断定它是否接受注入的事件。D3D11 来源当前启用 `show-cursor=true`，游戏自绘指针已随场景纹理进入视频。 [D3D11 采集](../../apps/native-capture/gstreamer/gpu_video.py) · [Windows 输入](../../apps/desktop/windows/RemoteInput.cs)

候选在当前 Windows 原生会话获得批准后协商相对输入能力。点 **游戏鼠标**，再点共享画面锁定鼠标，网页发送有界的 `dx/dy`，Windows 使用不带绝对标志的 `MOUSEEVENTF_MOVE`。左右键可同时按住，点击及滚轮使用当前宿主位置。按 Esc 释放按键及按钮并恢复普通绝对控制。支持该能力的主控以视频中的宿主光标为准，手机触控板发相对量，普通桌面全屏直触仍按绝对位置。旧客户端按现有绝对协议工作。 [网页输入](../../apps/web/src/components/remote-control.tsx) · [协议](../../apps/web/src/meeting/remote-control-protocol.ts)

Edge `158.0.4370.45` 双实例后台对照运行了实际网页输入、P2P host 候选对、DataChannel 和宿主网页转发。用只消费相对移动的游戏替身，旧链路传归一化绝对坐标，替身位移为 `(0,0)`。候选传 `(65,23)`、`(35,0)`，累计 `(100,23)`。右键按住期间左键按下并抬起均到达，滚轮事件不含 `x/y`，Esc 发出 `release`，之后普通点击恢复绝对坐标。模拟手机触控板滑动经相同链路传 `(28,14)`，随后两个按钮事件均无绝对坐标。候选无叠加箭头。

把浏览器实际事件回放给基线与候选 C# 输入桥。用记录型替身接收 `SendInput` 参数，看到游戏位移标志从 `0x8001` 改为 `0x0001`，滚轮及按钮事件前没有绝对移动调用，Esc 后右键释放且远控无待释放输入。原始对照见 `output/game-input/browser-comparison.json`、`baseline-native-comparison.json` 和 `candidate-native-comparison.json`。既有整房间 Playwright 用例在基线和候选都因为本地 LiveKit 端点不可用而未进入授权环节。 [Windows MOUSEINPUT](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-mouseinput) · [Windows RAWMOUSE](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-rawmouse)

现场保持目标游戏前台，观察视频里的游戏自绘光标实际移动、按住右键瞄准时按左键、滚轮及切回普通桌面。普通桌面经过输入框时应在视频里看到宿主工字光标，继续检查本地鼠标移动、手机触控板、全屏直触。若目标仍无响应，记录前台状态、锁定和重置行为，并区分 Raw Input 消费和应用对合成事件的处理。

### 自动切换的普通桌面对照

普通桌面只读探针成功取得 `GetCursorInfo` 和 `GetClipCursor`。系统光标标志为 `1`（可见），约束矩形等于整个虚拟桌面。探针没有移动真实光标。纯状态测试另以触摸抑制、可见光标、隐藏且受约束的光标以及隐藏全屏窗口中的回中现象作为输入。 [Windows CURSORINFO](https://learn.microsoft.com/en-us/windows/win32/api/winuser/ns-winuser-cursorinfo) · [Windows 光标约束](https://learn.microsoft.com/en-us/windows/win32/menurc/about-cursors#cursor-confinement)

在已授权的普通桌面上，Windows 端沿用 250 ms 看门狗采样。系统鼠标持续隐藏且光标被约束，或隐藏的全屏前台窗口对不同的绝对移动反复把光标拉回同一点时，建议该会话改用相对输入。同一窗口解除约束且无回中证据、恢复可见系统光标或回到普通前台窗口时恢复绝对输入。窗口、光标坐标和操作证据保留在 Windows 宿主侧，通过既有心跳向获准的主控只传鼠标格式。对始终让 Windows 光标正常跟随、却在应用内部忽略绝对输入的游戏，继续提供手动游戏模式。

主控默认选择自动模式。自动切入后，鼠标在共享画面内直接发送相对位移，按钮和滚轮沿用宿主当前位置。手动游戏模式可通过点击画面进入浏览器鼠标锁定，以支持持续转向。切换输入格式时清掉未发送的位置，释放当前按住的键鼠。

Edge `158.0.4370.45` 使用同一次授权、同一条直连 DataChannel 完成绝对→相对→绝对切换。相对阶段收到 `(30,10)`、`(30,15)` 及右键按下、抬起，鼠标锁定请求数为零。Windows 状态和输入接收器使用测试替身。原始记录见 `output/remote-control-auto-2026-12-01/browser-comparison.json`，目标游戏仍需实机验收。

## VPN 和虚拟网卡

本机读取到 Mihomo（`Meta Tunnel`，Windows `ifIndex=20`）、物理 WLAN（`17`）和物理以太网（`13`）均为 Up。测试进程查询 `pktmon status` 返回错误 5。现场需由有抓包权限的操作员在获准测试环境记录组件级五元组。`ifIndex` 与 Pktmon 组件 ID 属于不同命名空间，按组件名和接口描述单独映射。 [Pktmon](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/pktmon)

### GStreamer ICE 生命周期对照

从已验签 0.1.23 归档解出 GStreamer 1.28.9，在隔离进程读取原生 ICE 对象。基线 `gstwebrtc.dll`（SHA-256 `0be7b4242082f68558c6bac9f09c94e3d1a1ee3c05f376982b0b65cd0e9c55a0`）返回 floating 对象，默认收集对照正常关闭 6 次。通过 PyGObject 调用 `add-local-ip-address` 的显式绑定在首次关闭时发生 `0xC0000005`。同版 Windows x64 源码应用 `fbd5edb` 后重编译，隔离构建的 `gstwebrtc.dll`（SHA-256 `26ff8583b50432179821ab2a33b78ca7148c27fbf85e70f066c8cb0da44a6981`）返回 non-floating 对象，显式绑定后连续关闭 10 次。版本字符串在两组都是 1.28.9。 [上游引用计数修复](https://github.com/GStreamer/gstreamer/commit/fbd5edbd6d63f4a3069d7f232214554c5493d0b4)

补丁构建使用官方 1.28.9 `gst-plugins-bad` 源码（SHA-256 `4a4e0b7bf84f868378c48f143a7ac3a98923b488a5b74f1a35ba46bc3c43f6b1`）、官方 Windows MSVC x64 1.28.9 SDK（SHA-256 `ce4008705e8c6fe92803535b82fb3d6551e183f438e6ef26682ac4d0aca61076`）、MSVC `19.43.34809.0`、链接器 `14.43.34809.0` 和 Windows SDK `10.0.22621.0`。上游补丁文件 SHA-256 为 `4b59287763b5e5c31515088b38af6e8ad188a5eecacb7b647cd27ed3878e31e1`。 [官方源码归档](https://gstreamer.freedesktop.org/src/gst-plugins-bad/gst-plugins-bad-1.28.9.tar.xz)

候选从 Windows 启动环境读取可选的 `BABAGAN_GSTREAMER_ICE_LOCAL_IPV4`。发送器为每条新建原生共享连接先校验实际加载的 WebRTC 插件摘要，再以 Windows IP Helper 核对该本地 IPv4 是否属于启用的物理网卡，最后在候选收集前调用 `add-local-ip-address`。未设置变量时使用默认 ICE 收集。只选 TURN 的连接保留原观看策略和键鼠限制。物理接口或地址变化后，检查新地址是否获准，更新启动环境、重启候选客户端并发起新会话。该变量控制原生共享，不改变 WebView2 的 HTTPS/WSS。 [发送器](../../apps/native-capture/gstreamer/sender.py)

保持本机 Mihomo 在线，原版运行时默认收集了 8 个不同 host 地址，视频呈现 109 帧，收到 191 个音频 RTP 包，SCTP 完成回显后正常退出。补丁构建、实际发送器与隔离 Edge 连续新建并关闭 3 轮 WLAN 绑定会话。三轮分别呈现 108、110、112 个 H.264 视频帧回调，各收到 191 个音频 RTP 包，双向 SCTP 消息到达，视频 RTP 和 DataChannel 共用 DTLS。选中 UDP 候选为 `host/prflx`，只收集指定 WLAN 的 1 个 host 地址。以生产原版 DLL 请求绑定，或给补丁构建指定 Mihomo 地址，两项均受控报错并以代码 1 退出。原始记录见 `output/gstreamer-ice-fix-lab/` 下的 `stable-default-edge-summary.json`、`acceptance-summary.json`、`production-gate-reject-old.log` 和 `production-gate-reject-tunnel.log`。本机候选与套接字证据覆盖了源地址选择，物理接口实际出包及公网 NAT 仍按以下流程验收。

### 双设备验收记录口径

1. 在 Windows 保持目标 VPN 在线，让主控设备从独立网络接入。在默认和指定物理接口模式分别开启一轮新共享，记录两端实际客户端和网页版本、会话 ID、`viewerLinkKey`、ICE 代次及地址族。在每轮用同一组移动、点击、按键作为可观察输入，并记持续呈现的帧数和输入在被控端的效果。
2. 两端以实际承载 RTP 和 SCTP 的 `transport.selectedCandidatePairId` 或原生选中对核对候选类型、协议及地址端口。两端候选都应为 `host`、`srflx` 或 `prflx`。Windows 用实际 ICE socket 的进程、地址和端口匹配物理接口。`srflx` 时同记基础地址端口和公网映射，抓包按 Windows 侧可观察的本地五元组匹配。候选列表与选中路径分别记录。
3. 在获准的独立抓包轮次中用 `pktmon list --json` 识别物理和 TUN 组件。用 `pktmon filter add <名称> -t UDP -i <本地基础IP> <对端地址> -p <本地端口> <对端端口>` 过滤实际 UDP 会话，按实际协议调整。对已确认的 VPN 网关另单设过滤条件。用 `pktmon start --capture --comp <物理组件ID> <TUN组件ID> --pkt-size 128 --file-name <测试.etl>` 捕捉两组件，结束后转成保留组件信息的 ETL 文本，或为每一组件分别执行 `pktmon etl2pcap <测试.etl> --component-id <ID> --out <组件.pcapng>`。确认受控输入生效且视频持续时，会话五元组的双向包只出现在物理网卡。网关地址匹配的 VPN 隧道外层包单独计数。避免使用已有共享抓包配置。 [过滤参数](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/pktmon-filter-add) · [抓包参数](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/pktmon-start) · [组件导出](https://learn.microsoft.com/fil-ph/windows-server/administration/windows-commands/pktmon-etl2pcap?source=recommendations)
4. 复测物理网卡切换、VPN 重连、策略禁止直出。按新 ICE 代次核对出口和画面恢复。直连不再成立时，同轮远控应结束并释放输入。仅在现有策略允许时通过 TURN 保留观看。WebView2 的会议 HTTPS/WSS 由 VPN 管理策略独立决定。

## 候选产物与构建验证

- Windows 本地候选安装器和 `client.zip` 位于 `output/remote-control-handoff-2026-12-01/windows-candidate-final/`。保留 0.1.23 调研版本和序号。候选使用本机已有的 Node/FFmpeg 运行依赖描述通过 `--smoke-test`。从 ZIP 回读确认其中两份 GStreamer 源码与工作树相同，补丁 DLL 摘要与上文相同。候选仅作本地验证，生产发布应走现有签名与版本流程。
- 网页构建位于 `apps/web/dist/`。游戏鼠标需要配套候选网页和 Windows 被控端，使用现有受信任源部署流程后再联测。线上仍提供本次接手时核对的版本。
- Windows 构建及 38 条 C# 远控断言、39 项 Web 远控测试、14 项 GStreamer Python 测试通过。基本诊断覆盖本机原生桥和合成画面，目标游戏、真实 UAC 流程及跨网 Pktmon 由用户现场执行。
- 含鼠标自动切换的 Windows 候选包位于 `output/remote-control-auto-2026-12-01/windows-candidate-final/`，经 52 条 C# 远控断言与本机 `--smoke-test` 验证。本轮网页构建及 45 项远控测试通过，现场须联用该网页构建与 Windows 候选包。Windows UAC 安全桌面仍由操作系统处理。
