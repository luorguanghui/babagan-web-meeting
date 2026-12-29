# Babagan 轻量会议系统

自托管会议应用，最多同时开放 3 个独立会议，每房最多 5 人，同一房间同时只能有一名屏幕共享者。支持实时语音、屏幕与电脑声音共享。原生客户端支持经授权的会议远程协助和个人设备远控，部分受支持的远控会话可使用剪贴板和文件传输。

普通网页默认使用浏览器编码，默认请求 H.264。共享者也可选择 Cloudflare SFU，只上行一份屏幕视频和电脑声音，所有观看者从 SFU 订阅。选定 60 fps 档位后，网页向已授权的采集源请求该帧率，实际帧率以统计为准。

Windows 客户端可用 DXGI 原生整屏采集。有兼容 NVIDIA GPU 时，原生自动模式通过 NVENC 和 GStreamer WebRTC RTP 依次尝试 AV1、H.265 和 H.264，具体取决于发送端硬件和接收端的协商结果。共享期间可在 WebRTC 统计中查看实际编码和传输路径。[Windows 原生共享说明](docs/runbooks/native-capture-user-guide.md)

## 使用与排障

**转交主持人**　主持人在参会者侧栏展开「会议管理」，在另一名在线成员名下点「转交主持人」，核对昵称后点「确认转交」。原主持人继续留在会中，立即失去管理权限。全体成员可在参会者列表查看新的主持人标记。每个会议同时只有一名主持人，接任者可以再次转交。转交不改变当前屏幕共享授权，也不授予远程控制权。

入会后点顶部「聊天」即可向全体成员发送文字、链接和图片。可选图、粘贴或拖入图片，点击缩略图查看大图。按 Enter 发送，Shift + Enter 换行。手机点「关闭聊天」可返回共享画面。后加入的成员也能看到本场会议仍在保留期内的消息。

每场会议最多暂存 100 条消息和 6 MiB 图片。单条最多保留 30 分钟，会议结束、API 重启或超出容量时会提前清除。聊天内容仅保存在单个 API 进程内存中，部署时请一并更新 Web、API 和共享契约。

| 目标 | 入口 |
| --- | --- |
| 查看正在运行的版本、已生效的网络配置和最近的修复 | [发布与运维交接](docs/runbooks/babagan-handoff.md) |
| 开会或使用自己的设备 | 登录后创建会议，访客可凭链接、昵称和所需会议密码加入。个人设备远控使用账号绑定与设备授权，详见[产品流程](docs/01-product-requirements.md) |
| 画面正常但听不到共享声音 | 确认选源包含声音、调节共享音量，核对接收端版本和原生播放详情。[排查步骤](docs/runbooks/native-capture-user-guide.md#有画面但没有共享声音) |
| 排查直连、网络变化和开会时的高延迟 | [STUN 节点与见证](docs/runbooks/stun-routing.md) · [增强协商](docs/p2p-punch-signaling.md) · [远控延迟](docs/p2p-interactive-latency.md) |
| 验证 Windows、Android 或网页更新 | [签名与升级](docs/runbooks/client-releases.md) · [Android 实机检查](docs/runbooks/android-client-testing.md) · [验收计划](docs/05-test-and-acceptance.md) |

## 部署与迁移

参考环境为 Debian 12／13、Docker Engine 与 `docker compose` 插件。生产使用 `meet.babagan.cloud`（Web/API）、`rtc.babagan.cloud`（LiveKit）和 `turn.babagan.cloud`（coturn），均为 DNS only。

- [空白主机首次部署](docs/04-deployment-and-operations.md#3-从零部署-debian-12--debian-13)
- [保留数据库和签名下载的跨主机迁移](docs/runbooks/server-migration.md)
- [独立 IPv6／双栈 VPS 的 STUN 部署与迁移](docs/runbooks/standalone-stun-vps.md)
- [客户端签名发布](docs/runbooks/client-releases.md)
- [当前生产版本与交接](docs/runbooks/babagan-handoff.md#接手基线)

## 已有服务器一键更新

更新前先比对[实际运行提交](docs/runbooks/babagan-handoff.md#接手基线)。默认从配置的远端 `main` 取源码。远端可能落后于当前生产版本，确认目标包含运行基线后再执行。

~~~bash
sudo bash scripts/update.sh --app-dir /opt/babagan-web-meeting
~~~

只更新网页可追加 `--web-only`；固定已审查的版本可追加 `--commit <完整 SHA>`。旧服务器还没有此脚本时，先按 [部署指南 §4](docs/04-deployment-and-operations.md#4-已有服务器一键更新) 的首次安装命令获取更新器。脚本按运行镜像核验各服务版本，同版本跳过部署，拒绝降级或无法证明来源的更新；构建前检查环境，激活前复核配置并在线备份数据库，失败回退后检查旧镜像和健康状态。主工作树、生产配置、数据库和现有媒体服务保持受保护。默认目标仍是 `main`；未合并的功能分支必须显式指定 `--ref <发布分支>`，详见部署指南。

[高动态共享修复与上线记录](docs/acceptance/motion-content-hint-investigation-2026-10-09.md)：标准／动态模式在发布前使用 `motion` 内容提示，分辨率优先模式保留 `detail`；新增实际采集、编码、发送和接收统计。真实设备是否稳定达到 60 fps 仍需实际会话验收。

## 文档索引

1. [产品需求规格](docs/01-product-requirements.md)
2. [技术架构](docs/02-technical-architecture.md)
3. [实现规格](docs/03-implementation-specification.md)
4. [部署与运维](docs/04-deployment-and-operations.md)
5. [测试与验收](docs/05-test-and-acceptance.md)及[验收报告模板](docs/templates/acceptance-report.md)
6. [安全与隐私](docs/06-security-and-privacy.md)
7. [P2P 屏幕共享混合模式设计](docs/07-p2p-screen-share-design.md)
8. [当前发布与排障交接](docs/runbooks/babagan-handoff.md)
9. [发布后本机清理](docs/runbooks/local-cleanup.md)
10. [维护入口与历史资料](docs/maintenance.md)

[部署与运维](docs/04-deployment-and-operations.md) 汇总各场景的操作入口。[部署证据模板](docs/runbooks/deployment-record.md) 与 [回滚记录模板](docs/runbooks/rollback-record.md) 用于填写目标服务器证据，实际记录保留在服务器受保护目录中。

### 查阅范围

- 维护现行功能时，从上面的七份主文档、[运行版本](docs/runbooks/babagan-handoff.md)和各模块说明开始。开发入口见 [Windows](apps/desktop/windows/README.md)、[Android](apps/android/README.md)、[原生采集](apps/native-capture/README.md)及[快速回归](docs/05-test-and-acceptance.md#24-当前路径快速回归)。
- [验收记录](docs/acceptance/)按测试日期和条件解读。[早期计划](docs/maintenance.md#历史资料)及带日期的交付说明保留当时的实现背景。评估新方案时先核对现行代码，避免把参考材料中的能力视为已交付功能。

## 本地开发与验证

在仓库根目录使用 Node.js 24 和 [package.json](package.json) 指定的 pnpm 10.34.5。先编译共享契约，再运行工作区检查。

~~~bash
pnpm install --frozen-lockfile
pnpm --filter @meeting/contracts build
pnpm typecheck
pnpm test
~~~

`pnpm --filter @meeting/web dev` 启动 Vite，`pnpm --filter @meeting/api dev` 启动 API 开发进程。联调前按 [.env.example](.env.example) 和[配置项](docs/03-implementation-specification.md#2-配置项)准备独立测试环境，向 API 进程传入变量。入会和实际通话还依赖可达的 LiveKit、匹配的来源地址及浏览器允许的安全上下文。原生包有独立的构建和验收步骤。

## 核心技术决策

- React + TypeScript 构建网页界面。
- Node.js + Fastify 提供会议、权限、Token API 与 P2P 信令（WebSocket）。
- SQLite 保存会议元数据、账号、邀请和设备注册记录。会议过期会撤销访问，数据库记录可能继续保留。服务不录制会议媒体。
- 麦克风语音经 LiveKit 单节点 SFU 转发。屏幕共享默认尝试 P2P 直连，双栈增强协商优先尝试双方均已验证的公网 IPv6，实际路径由连接和媒体质量决定。无法直连时可经服务器 coturn 中继。观看者可显式选择 LiveKit SFU。
- Cloudflare SFU由共享者在共享前选择，最多四名观看者订阅同一份视频与电脑声音。正常时只发送一份媒体；持续断联后自动重连，并按观看者需求临时使用服务器 coturn 中转，待 Cloudflare 新画面显示后释放中转，不修改观看者保存的传输偏好。
- Cloudflare MoQ 是可选的屏幕共享传输，一次上传供会议成员订阅。需要支持 draft‑18 的浏览器和服务器端 Cloudflare 凭据。详见[部署与运维](docs/04-deployment-and-operations.md#cloudflare-moq-屏幕共享)。
- TURN 中继固定使用服务器 coturn，无需选择提供方。停止共享期间显示“正在停止共享”，旧发布和共享权限释放完成后才能再次开始；不同观看者的 SFU 协商独立进行。
- 项目移除Cloudflare TURN凭据生成、选择器与探测控制。API保留coturn（3478/UDP+TCP、5349/TLS、49160–49200/UDP中继端口池）；旧Cloudflare TURN偏好回退自动/coturn。
- Cloudflare SFU 直连需成对配置 `CLOUDFLARE_SFU_APP_ID` 和 `CLOUDFLARE_SFU_APP_SECRET`。使用现有 Worker 时需成对配置 `CLOUDFLARE_SFU_GATEWAY_URL` 和与 Worker 一致的 `CLOUDFLARE_SFU_GATEWAY_TOKEN`，SFU 应用凭证保留在 Worker。两种方式的长期凭证均只在服务端使用。未配置时入口说明不可用，配置与验收见[部署与运维](docs/04-deployment-and-operations.md#32-生产环境和秘密)。
- P2P `offer` 可携带 `turnProvider=coturn`。缺少该字段的旧 `offer` 按 coturn 兼容处理。该字段指 ICE 凭据提供方，实际传输路径以选定的候选对为准。
- LiveKit 内置 TURN/UDP 443 与 RTC/TCP 7881 用于语音及明确选择 LiveKit 的屏幕路径。
- Caddy 负责 HTTPS、证书续期和反向代理。
- Docker Compose 统一部署和管理进程。

## 项目边界

Windows 10/11 的 Chrome 和 Edge 可作为网页收发端，也可以使用原生共享组件或独立 Windows 客户端。Android 客户端支持整屏共享和签名更新。手机浏览器可加入会议、通话和观看共享。Android 整屏共享使用客户端，帧率和声音支持以设备与应用设置为准。macOS、Firefox、Safari 暂无完整平台验收。

## P2P 远程协助

1. 被控电脑使用官网当前版 Windows 客户端加入会议。在 P2P 模式下点 **共享屏幕**，选择一块未旋转的整屏，可同时勾选电脑声音。需要控制管理员窗口或安全桌面时，在被控电脑上启用对应服务并确认 Windows UAC。[官网下载 Windows 客户端](https://meet.babagan.cloud/#downloads)
2. 主控从电脑或手机加入同一会议，等共享画面建立 P2P 直连，再点画面下方的 **请求远控**。被控电脑屏幕中央会显示确认框，每次连接需要本人点击 **允许远程控制**。
3. 电脑主控可在画面上移动鼠标、点击、拖拽、滚动和使用键盘。电脑远控全屏时隐藏工具栏和退出按钮，按 `Esc` 退出全屏。窗口模式下可按 `Shift+Esc` 退出画面的键盘焦点。手机主控可按下方的手势说明操作。
4. 双方都能停止远控。被控电脑可以使用屏幕顶部的 **停止远程控制**，或在提示显示快捷键时按 `Ctrl+Alt+F11`。停共享、离开会议、屏幕连接切换或失去连接后，再次远控需要重新同意。远控过程中，仍能解码的画面卡顿或丢包会保留当前直连。

### 手机远控手势

- 手机从 **我的设备** 开始远控时，画面默认使用 **触控板**。单指滑动移动光标，轻点在光标处单击，双指轻点在光标处右击。在工具菜单中关闭 **触控板** 可改为触屏操作。同一次授权内，切换全屏会保留你的选择。
- 会议远程协助默认使用触屏。触屏下轻点画面在落指处单击，双指轻点在第一根手指落下的位置右击。两种模式都可在原始比例下长按再滑动，拖拽远端对象。
- 双指张开放大画面，最高 6 倍。放大后，单指滑动默认平移本地画面。双指捏合或在工具菜单选择 **还原画面** 可回到原始比例。
- 轻点鼠标图标开启 **中键滚动**，图标高亮后，在画面或触控板上上下移动虚拟鼠标即可滚动页面。松手后仍可继续滚动，再点一次图标关闭。关闭后，放大状态下的单指滑动恢复平移。
- 非全屏时还可用画面下方或侧面的独立触控板。全屏时可在未放大的画面上通过工具菜单切换 **触控板**。
- 手机端在工具菜单点 **停止远控** 后还需确认。个人设备连接时，Windows 被控端在系统托盘显示连接状态。右键单击 Babagan 托盘图标，选择 **停止个人设备远控** 即可断开，也可使用菜单中显示的快捷键。

屏幕、窗口和电脑声音都从 **共享屏幕** 进入同一个选源窗口。WebView2 的共享提示条和 **停止共享** 按钮仍可使用，提示条不会单独占用 Windows 任务栏入口。

每次只授予一位参会者控制权。普通远控适用于已登录的 Windows 普通桌面。安装高权限远控服务并获本机授权后，也可操作管理员窗口和当前 Windows 会话的 UAC 安全桌面。远控要求 WebRTC 直连。网络只支持 TURN 或 SFU 时仍可观看共享。

交互参考了网易 UU 远程的跨设备协助流程和 RustDesk 的逐次确认。传输沿用项目现有的 WebRTC 连接，输入使用专用 DataChannel。 [网易 UU 远程](https://adl.netease.com/d/g/uuremote/c/brand_broadcast1) · [RustDesk](https://github.com/rustdesk/rustdesk) · [Neko WebRTC 文档](https://github.com/m1k1o/neko/blob/master/webpage/docs/configuration/webrtc.md)

## 客户端与主页

主页提供 Web 入口、Windows 和 Android 客户端，以及 Windows 原生共享组件。现行版本由两个签名渠道提供。Web 页面调整可独立部署，涉及原生采集、签名更新或高权限服务时需要发布对应客户端包。 [客户端下载](https://meet.babagan.cloud/#downloads) · [当前发布与验收记录](docs/runbooks/babagan-handoff.md)

稳定客户端通过各自的签名清单检查更新。Windows 客户端在可安全切换时自动安装已下载的更新并重启。已安装的高权限远控服务按组件修订值独立检查升级，需在本机确认 UAC。Android 客户端重新打开后加载最新网页。 [发布与软件包说明](docs/runbooks/client-releases.md) · [手机验收步骤](docs/runbooks/android-client-testing.md)

### 管理 Windows 客户端

从 Windows 0.1.108 起，可在 **设置 → 应用 → 已安装的应用**（Windows 10 为“应用和功能”）中搜索 **Babagan 客户端**，也可以从开始菜单的 Babagan 文件夹或托盘右键菜单卸载。旧版通过自动更新首次成功启动后会补登记。尚未升级时，可直接打开新版安装器，选择 **卸载客户端**。旧版需先从托盘退出。

卸载默认保留本机登录状态、个人设备授权和缓存，可勾选清除。移除高权限远控服务和对应防火墙规则需要管理员确认，会影响这台电脑的其他 Windows 用户。独立安装的高质量共享组件和接收的文件会保留。各目录用途见[本机文件与构建缓存](docs/runbooks/local-cleanup.md#本机文件与构建缓存)。
