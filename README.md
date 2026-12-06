# Babagan 轻量会议系统

面向单个 4–5 人会议的自托管应用，提供实时语音、单人屏幕共享和电脑声音共享。原生客户端支持经授权的会议远程协助和个人设备远控，部分受支持的远控会话可使用剪贴板和文件传输。

普通网页默认使用浏览器编码，默认请求 H.264。共享者也可选择 Cloudflare SFU，只上行一份屏幕视频和电脑声音，所有观看者从 SFU 订阅。选定 60 fps 档位后，网页向已授权的采集源请求该帧率，实际帧率以统计为准。

Windows 客户端可用 DXGI 原生整屏采集。有兼容 NVIDIA GPU 时，原生自动模式通过 NVENC 和 GStreamer WebRTC RTP 依次尝试 AV1、H.265 和 H.264，具体取决于发送端硬件和接收端的协商结果。共享期间可在 WebRTC 统计中查看实际编码和传输路径。[Windows 原生共享说明](docs/runbooks/native-capture-user-guide.md)

## 部署与迁移

参考环境为 Debian 12／13、Docker Engine 与 Compose v2。生产使用 `meet.babagan.cloud`（Web/API）、`rtc.babagan.cloud`（LiveKit）和 `turn.babagan.cloud`（coturn），均为 DNS only。

- [空白主机首次部署](docs/04-deployment-and-operations.md#3-从零部署-debian-12--debian-13)
- [保留数据库和签名下载的跨主机迁移](docs/runbooks/server-migration.md)
- [独立 IPv6／双栈 VPS 的 STUN 部署与迁移](docs/runbooks/standalone-stun-vps.md)
- [客户端签名发布](docs/runbooks/client-releases.md)
- [当前生产版本与交接](docs/runbooks/babagan-handoff.md#接手基线)

## 已有服务器一键更新

服务器已安装应用时，使用新的增量更新入口；默认从 GitHub `main` 更新 API 和网页，沿用实际运行中的 Compose 配置：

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
5. [测试与验收](docs/05-test-and-acceptance.md)
6. [安全与隐私](docs/06-security-and-privacy.md)
7. [P2P 屏幕共享混合模式设计](docs/07-p2p-screen-share-design.md)
8. [经确认的总体设计](docs/superpowers/specs/2026-08-07-web-meeting-design.md)
9. [经确认的 P2P 混合模式设计](docs/superpowers/specs/2026-08-11-p2p-screen-share-hybrid.md)
10. [测试驱动实施计划](docs/superpowers/plans/2026-08-07-web-meeting-implementation.md)
11. [P2P 混合模式实施计划](docs/superpowers/plans/2026-08-11-p2p-hybrid-implementation.md)
12. [当前发布与排障交接](docs/runbooks/babagan-handoff.md)
13. [发布后本机清理](docs/runbooks/local-cleanup.md)

[部署与运维](docs/04-deployment-and-operations.md) 汇总各场景的操作入口。[部署证据模板](docs/runbooks/deployment-record.md) 与 [回滚记录模板](docs/runbooks/rollback-record.md) 用于填写目标服务器证据，实际记录保留在服务器受保护目录中。

## 核心技术决策

- React + TypeScript 构建网页界面。
- Node.js + Fastify 提供会议、权限、Token API 与 P2P 信令（WebSocket）。
- SQLite 保存短期会议元数据，不保存媒体。
- 麦克风语音经 LiveKit 单节点 SFU 转发。屏幕共享默认尝试 P2P 直连，双栈 ICE 优先尝试 IPv6，无法直连时经服务器 coturn 中继。观看者可显式选择 LiveKit SFU。
- Cloudflare SFU由共享者在共享前选择，最多四名观看者订阅同一份视频与电脑声音。正常时只发送一份媒体；持续断联后自动重连，并按观看者需求临时使用服务器 coturn 中转，待 Cloudflare 新画面显示后释放中转，不修改观看者保存的传输偏好。
- Cloudflare MoQ 是可选的屏幕共享传输，一次上传供会议成员订阅。需要支持 draft‑18 的浏览器和服务器端 Cloudflare 凭据。详见[部署与运维](docs/04-deployment-and-operations.md#cloudflare-moq-屏幕共享)。
- TURN 中继固定使用服务器 coturn，无需选择提供方。停止共享期间显示“正在停止共享”，旧发布和共享权限释放完成后才能再次开始；不同观看者的 SFU 协商独立进行。
- 项目移除Cloudflare TURN凭据生成、选择器与探测控制。API保留coturn（3478/UDP+TCP、5349/TLS、49160–49200/UDP中继端口池）；旧Cloudflare TURN偏好回退自动/coturn。
- Cloudflare SFU可成对配置`CLOUDFLARE_SFU_APP_ID`和`CLOUDFLARE_SFU_APP_SECRET`使用服务器直连；也可仅配置`CLOUDFLARE_SFU_GATEWAY_URL=https://p2p.babagan.cloud/api/sfu`，使用现有Worker内的应用凭证，无需服务器保存SFU密钥。两种模式均不把密钥发送给浏览器；未配置时入口说明不可用。
- 共享者发给观看者的 P2P `offer` 会携带实际 `turnProvider` metadata；观看者会据此重新拉取匹配 provider 的 ICE 配置，保证同一轮共享双方使用同一 provider。旧的无 metadata `offer` 仍按 coturn 兼容处理。
- LiveKit 内置 TURN/UDP 443 与 RTC/TCP 7881 作为语音与回退屏幕的媒体兜底。
- Caddy 负责 HTTPS、证书续期和反向代理。
- Docker Compose 统一部署和管理进程。

## 项目边界

Windows 10/11 的 Chrome 和 Edge 可作为网页收发端，也可以使用原生共享组件或独立 Windows 客户端。Android 客户端支持整屏共享和签名更新。手机浏览器可加入会议、通话和观看共享。Android 整屏共享使用客户端，帧率和声音支持以设备与应用设置为准。macOS、Firefox、Safari 暂无完整平台验收。

## P2P 远程协助

1. 被控电脑使用官网当前版 Windows 客户端加入会议。在 P2P 模式下点 **共享屏幕**，选择一块未旋转的整屏，可同时勾选电脑声音。被控电脑已装过高权限远控服务时，运行新版安装器，保留高权限服务选项并在本机确认 Windows UAC。[官网下载 Windows 客户端](https://meet.babagan.cloud/#downloads)
2. 主控从电脑或手机加入同一会议，等共享画面建立 P2P 直连，再点画面下方的 **请求远控**。被控电脑屏幕中央会显示确认框，每次连接需要本人点击 **允许远程控制**。
3. 电脑主控可在画面上移动鼠标、点击、拖拽、滚动和使用键盘。手机全屏时直接滑动画面移动鼠标，单点或双点在触点处点击，长按后滑动可拖拽。非全屏时，画面下方的 **触控板** 用于移动虚拟光标，点击和长按作用在当前光标处。可用 **右键** 或 **滚动** 切换触控模式，用 **键盘** 发送文字或常用按键。电脑按 `Shift+Esc` 可退出画面的键盘焦点。
4. 双方都能停止远控。被控电脑可以使用屏幕顶部的 **停止远程控制**，或在提示显示快捷键时按 `Ctrl+Alt+F11`。停共享、离开会议、屏幕连接切换或失去连接后，再次远控需要重新同意。远控过程中，仍能解码的画面卡顿或丢包会保留当前直连。

屏幕、窗口和电脑声音都从 **共享屏幕** 进入同一个选源窗口。WebView2 保留共享提示条和 **停止共享** 按钮，使用与 Babagan 客户端相同的 Windows 任务栏分组标识。

每次只授予一位参会者控制权。普通远控适用于已登录的 Windows 普通桌面。安装高权限远控服务并获本机授权后，也可操作管理员窗口和当前 Windows 会话的 UAC 安全桌面。远控要求 WebRTC 直连。网络只支持 TURN 或 SFU 时仍可观看共享。

交互参考了网易 UU 远程的跨设备协助流程和 RustDesk 的逐次确认。传输沿用项目现有的 WebRTC 连接，输入使用专用 DataChannel。 [网易 UU 远程](https://adl.netease.com/d/g/uuremote/c/brand_broadcast1) · [RustDesk](https://github.com/rustdesk/rustdesk) · [Neko WebRTC 文档](https://github.com/m1k1o/neko/blob/master/webpage/docs/configuration/webrtc.md)

## 客户端与主页

主页提供 Web 入口、Windows 和 Android 客户端，以及 Windows 原生共享组件。现行版本由两个签名渠道提供。Web 页面调整可独立部署，涉及原生采集、签名更新或高权限服务时需要发布对应客户端包。 [客户端下载](https://meet.babagan.cloud/#downloads) · [当前发布与验收记录](docs/runbooks/babagan-handoff.md)

稳定客户端通过各自的签名清单检查更新。Windows 客户端在可安全切换时自动安装已下载的更新并重启。系统级高权限远控服务由完整安装器经 UAC 授权升级。Android 客户端重新打开后加载最新网页。 [发布与软件包说明](docs/runbooks/client-releases.md) · [手机验收步骤](docs/runbooks/android-client-testing.md)
