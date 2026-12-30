# 技术架构

## 1. 架构概览

```mermaid
flowchart LR
    U[浏览器、Windows WebView2、Android WebView] -->|HTTPS/WSS| CF[DNS only\nmeet.babagan.cloud]
    CF -->|HTTPS/WSS| C[Caddy]
    C --> W[React 静态站点]
    C --> A[Fastify API]
    A --> D[(SQLite)]
    U -.->|"UDP 3478 地址映射"| ST[STUN 节点]
    U -.->|"IPv4 UDP 3479"| A
    U -.->|"IPv6 UDP 3479"| P[Polo 地址见证]
    U -->|"账号和设备信令 WSS"| C
    A -->|Server API / JWT| L[LiveKit SFU]
    S[共享者] <-->|"P2P 直连 屏幕视频+音频"| V[观看者]
    S <-->|"ICE 中继"| T[coturn]
    V <-->|"ICE 中继"| T
    S -.->|"显式按需屏幕轨"| L
    S -.->|"发布时选用"| CS[Cloudflare SFU / MoQ]
    CS -.->|"订阅"| V
    S -->|WSS 信令 SDP/ICE| C
    V -->|WSS 信令 SDP/ICE| C
    U -->|WSS rtc.babagan.cloud| C
    C -->|HTTP 7880 内网| L
    U -->|SRTP / UDP 麦克风| L
    U -->|TURN/UDP 443\nturn.babagan.cloud| L
    U -.->|RTC/TCP 7881 回退| L
```

控制面和媒体面严格分离：网页、业务 API 和权限属于控制面；LiveKit 的 WebRTC 连接属于媒体面。Node.js 不转发媒体，Cloudflare 普通代理也不承载 UDP 媒体。

媒体路径见[屏幕共享设计](07-p2p-screen-share-design.md)。

- **麦克风音频**：全部经 LiveKit SFU 转发。
- **屏幕共享（视频 + 可选电脑声音）**默认使用 P2P。共享者对每名观看者建立独立会话，优先直连，也可经 coturn 中继。普通 P2P 路径保留观看者的偏好进行恢复，LiveKit 屏幕仅在观看者明确选择时按需发布。
- **替代发布路径**由共享者在发起前选择。Cloudflare SFU 或 MoQ 为观看者分发屏幕流。Windows 共享整个屏幕时，MoQ 优先发布一路原生 H.264。浏览器编码可按订阅提供 VP8 兼容画面。发布端连接失败可切换到 Cloudflare SFU，观看端恢复期间可通过 coturn 观看。会议麦克风仍由 LiveKit 承载。
- **原生客户端**复用会议网页和信令。Windows 可使用本机采集、硬件编码和 GStreamer 原生收发，按宿主能力与协商结果分流。Android 经 MediaProjection 授权采集。P2P 可按观看者使用原生 WebRTC 发送器，也支持网页编码。Cloudflare SFU 在匹配的 Android 宿主上可用原生接收器，其他场景按[Android 客户端能力](../apps/android/README.md#capture-and-privacy)选择。实际媒体路径以两端协商和统计为准。

## 2. 组件职责

### 2.1 React Web

- 主页、账号登录与邀请、会议创建和加入、会议室、个人设备和客户端更新入口。
- 浏览器与设备能力检测。
- 调用 API 获取会议状态和 LiveKit Token。
- 使用 LiveKit Web SDK 发布麦克风。普通共享可响应观看者的显式 LiveKit 屏幕请求。
- P2P 信令客户端：连接 `wss://meet.babagan.cloud/api/v1/meetings/:slug/p2p`，交换 SDP/ICE 候选。
- P2P 会话控制器：为每名观看者维护独立 `RTCPeerConnection` 会话与回退状态机（见 `07` 设计 §5）。
- 分开发起共享的传输模式和观看者接收偏好。统计面板分别显示协商与实际媒体路径，近似 RTT、目标码率与各阶段实测指标。
- 显示连接质量、共享状态、权限和可恢复错误。

Web 不包含业务密钥，不自行判断主持人权限，不把会议密码写入 URL、本地存储或日志。

### 2.2 Fastify API

- 正式服务在启动时注入账号服务，创建要求有效账号会话。主持人 Cookie 的权限限于单房。管理密码可用于管理结束入口。
- 创建和恢复主持人会话。
- 最多允许 3 个开放会议，分别执行每房 5 人和单共享者上限。
- 校验会议密码并生成不可预测的参与者身份。
- 签发最小权限 LiveKit Token。
- 更新成员共享权限、移除成员和结束会议。
- 执行过期与空房清理任务。
- **P2P 信令端点**：`/api/v1/meetings/:slug/p2p` WebSocket，校验参与者 Cookie 与同源 Origin，维护房间在线名单，转发 SDP/ICE/`media-ready` 消息，强制"仅共享者发 offer"等权限规则（见 `07` 设计 §4）。
- **ICE 配置端点** `GET /api/v1/meetings/:slug/ice-servers` 经参与者会话鉴权后返回 STUN、coturn 短期凭据、提供方和到期时间。查询只接受省略、`auto` 或 `coturn`。Cloudflare SFU 和 MoQ 使用独立的、经过房间鉴权的 API。

### 2.3 SQLite

SQLite 持久化会议、加入预留、主持人和参与者会话、审计与 Webhook 去重、MoQ 清理记录、账号、邀请和设备注册。会议在线表、协商代次及地址见证的短期状态驻留进程内。LiveKit 管理实际语音和显式屏幕订阅。详见[数据模型](03-implementation-specification.md#3-数据模型)。

### 2.4 LiveKit

- SFU 转发 Opus 麦克风音频；屏幕仅在观看者明确选择 SFU 时按需发布，最后一名 SFU 观看者离开该路径后取消屏幕发布。
- 管理房间、参与者、订阅、连接质量和重连。
- 优先使用直接 UDP；提供 TURN/UDP 443 和 RTC/TCP 7881 回退，服务自身媒体（语音与显式订阅的 LiveKit 屏幕）。
- 不启用 Egress、Ingress、录制、转码、Agent 或 SIP 服务。

### 2.5 Caddy

- 为 `meet.babagan.cloud` 和 `rtc.babagan.cloud` 终止 TLS。
- 将 `/api/*`、`/health/*` 转发至 Fastify，`/rtc*` 转发至 LiveKit 7880，其余 `meet` 请求转发至 `web` 容器（Caddy :8080 提供静态产物）。
- 将 `rtc` 的 HTTPS/WSS 请求转发至 LiveKit 7880。
- 为 `turn.babagan.cloud` 申请公众信任证书并把证书卷只读提供给 coturn。
- 自动申请和续期公众信任证书。

### 2.6 coturn 与 Cloudflare 媒体服务

- P2P 屏幕唯一支持的 TURN 提供方为自托管 coturn。它监听 3478/UDP+TCP 和 5349/TLS，中继端口池为 49160–49200/UDP。部署模板禁用 DTLS TURN 与管理 CLI，并限制可中继的对端地址范围。
- coturn 通过 TURN REST 鉴权。API 使用与 coturn 一致的服务端共享密钥，为已认证参与者签发短期凭据。完整部署门禁要求 TTL 为 600 秒。旧 `offer` 省略 `turnProvider` 时仍按 coturn 处理。
- Cloudflare SFU 是独立的屏幕发布与订阅服务。直连模式由 API 持有 App ID 和 App Secret，Worker 模式由 API 向 Worker 提交服务间鉴权，SFU 应用凭证由 Worker 持有。Cloudflare MoQ 另用独立中继和短期连接凭据。配置以[部署与运维](04-deployment-and-operations.md)为准。
- Windows 宿主通过 `meeting.moq` 启动 [MoQ 传输进程](../apps/moq-transport/main_windows.go)。WebView2 通过一次性认证的回环 WebSocket 发送 QMux 记录，进程按物理网卡解析并绑定 UDP，通过 WebTransport 与 Cloudflare 协商 `moqt-18`。普通浏览器优先使用自带的 WebTransport。
- [MoQ 编码适配](../apps/web/src/meeting/screen-moq-nvenc.ts)从已授权的本机采集助手读取 NVENC H.264，按关键帧创建 MoQ 视频组，和系统音频共用时间基准。Windows 0.1.109 已提供该接口，网页使用现有的单显示器授权。通过原生 RTP 恢复到 SFU 或 TURN 时继续使用同一采集会话。
- 会议 API 签发短期授权、管理发布和回收中继。客户端与 Cloudflare 直接传输 MoQ，原 `/transport` 转接入口已移除。TURN 兜底按观看者单独转发，会消耗会议服务器带宽。
- Windows 的 `meeting.sfu` 为浏览器 WebRTC 启用独立的本机 TURN/TCP 入口，物理 UDP 出口只接受已核验的 Cloudflare SFU 地址与端口。会议语音继续使用独立的 `meeting.rtc` 路由。原生 GStreamer 收发器自行绑定物理地址。

### 2.7 地址发现和验证

普通 ICE、增强采样、地址见证和中继是四个环节。STUN 告知客户端它的 UDP 映射，增强协商用多点结果判断映射规律。API 验证两端各自的地址证明，仅下发双方都通过的地址族。协议授权的候选仍要通过实际连通和媒体检查。TURN 只在选中中继候选时传输该连接的媒体。

Windows 与 Android 宿主可以调用 [Go 传输进程](../apps/p2p-transport/gather.go)。Windows 原生收发器与网页的 ICE 配置来源相同，各自的接口绑定和候选收集方式不同。生产环境的 IPv4 STUN 优先杭州，IPv6 优先香港、备用 Polo。地址见证仍由杭州与 Polo 提供。见[STUN 路由](runbooks/stun-routing.md)。

### 2.8 账号与个人设备

账号、邀请码及设备注册落在 SQLite。在线设备和会话路由由 [PersonalSignalingRegistry](../apps/api/src/personal/signaling-registry.ts) 在内存中管理。会议端按共享锁授权；个人设备端经账号、设备与主机票据校验。两类会话复用屏幕传输和输入能力，授权不可互换。API 重建会影响在线信令，维护前同时核对会议与个人远控。

## 3. 网络与 DNS

| 名称/端口 | 协议 | 路径 | 用途 |
|---|---|---|---|
| `meet.babagan.cloud:443` | HTTPS/WSS | 客户端直连 Caddy（DNS only） | 网页、API 与 P2P 信令（`/api/*` 反代覆盖 WSS 升级） |
| `rtc.babagan.cloud:443` | HTTPS/WSS | 客户端 → Caddy → LiveKit | LiveKit 信令 |
| `turn.babagan.cloud:443` | TURN/UDP | 客户端 → LiveKit | LiveKit 内置 TURN，服务语音与显式订阅的 LiveKit 屏幕的媒体路径 |
| `turn.babagan.cloud:3478` | TURN/UDP+TCP | 客户端 → coturn | P2P 屏幕共享的 TURN 中继（relay 候选） |
| 独立 STUN 节点 `3478` | UDP | 客户端 → 香港 IPv6 或 Polo 双栈 | 普通 Binding，实际下发见[交接页](runbooks/babagan-handoff.md) |
| 杭州 `3480`、`3481` | UDP | 客户端 → 附加反射端点 | 增强打洞多点采样 |
| `stun-dual.babagan.cloud:3479` | UDP | A → 杭州 API，AAAA → Polo | 鉴权地址见证，需有效票据 |
| `turn.babagan.cloud:5349` | TURN/TLS（TCP） | 客户端 → coturn | P2P TURN 的 TLS 入口 |
| `turn.babagan.cloud:49160–49200` | TURN relay UDP | 客户端 → coturn | P2P 屏幕中继端口池 |
| 公网 IP `50000–60000` | WebRTC UDP | 客户端 → LiveKit | 直接媒体（麦克风；显式订阅的 LiveKit 屏幕） |
| 公网 IP `7881` | WebRTC TCP | 客户端 → LiveKit | UDP 不可用时回退 |
| 公网 IP `80` | HTTP | ACME/Caddy | 证书验证与 HTTPS 跳转 |

P2P 信令复用 `meet` 的 WSS 路径。ICE 使用项目配置中的 STUN 和 coturn 凭据。候选对有 relay 时经过 coturn，其他已验证的直连候选承载端间媒体。协商失败、RTP 停滞或 ICE 变化按接收偏好和当前连接状态触发恢复。观看者手选 LiveKit 后才启动按需屏幕发布。统计须区分候选对的实际路由和凭据所用的提供方。

Caddy 不启用占用 UDP 443 的 HTTP/3 监听，避免与 TURN/UDP 443 冲突。服务器内部的 API、SQLite 和 LiveKit 7880 只在 Docker 网络或回环地址开放。

## 4. 关键数据流

### 4.1 加入

1. Web 获取公开会议摘要。
2. 用户提交昵称和会议密码。
3. API 在事务/互斥区中确认会议有效且人数未满。
4. API 生成唯一参与者身份和最小权限 Token。
5. Web 使用 `wss://rtc.babagan.cloud` 连接 LiveKit。
6. LiveKit 建立 ICE/DTLS/SRTP 媒体连接（麦克风路径）。
7. Web 打开 P2P 信令 WS（`meet` 域），获得房间成员名单与进退通知，为屏幕共享 P2P 协商做准备。

### 4.2 麦克风

Token 允许所有成员发布 `microphone`，禁止 `camera` 和数据轨道。Web 首次连接不发布音频；用户点击开麦后才创建并发布麦克风轨道。

会议网页对麦克风请求单声道、48 kHz、回声消除和噪声抑制，关闭自动增益。发布后按能力加载本地 RNNoise。远端麦克风逐轨管理播放缓冲，通话总音量与共享声音分开。共享声音不经过麦克风降噪。

### 4.3 屏幕共享与恢复

1. 主持人通过 API 授权目标成员（共享锁，语义不变）。
2. API 更新 LiveKit 参与者权限，只增加 `screen_share` 和 `screen_share_audio` 来源。
3. 共享者按平台通过浏览器选源或原生宿主取得用户许可。电脑声音受来源和平台能力约束，有音频时与当前观看者的视频共用媒体会话。
4. 普通共享通过信令对观看者逐一协商。观看者以选定的候选对、接收增长和帧输出判断线路和画面。可以沿用仍有画面的连接并验证备用候选，再按实际解码或呈现证据交接。
5. 遇到故障时自动模式可重试直连或使用 coturn。显式 TURN 保持中继偏好。观看者明确改用 LiveKit 时，共享端按需建立屏幕发布，最后一个该路径的观看者离开后撤轨，其他 P2P 会话及共享授权继续有效。
6. 停共享或撤权时关闭相关连接、发布和会话状态。断线处理依会话类型和恢复窗口，过期授权按对应的生命周期清理。

## 5. 状态模型

```mermaid
stateDiagram-v2
    [*] --> Created: 主持人创建
    Created --> Active: 第一名成员加入
    Active --> Grace: 最后一名成员离开
    Grace --> Active: 10 分钟内重新加入
    Grace --> Ended: 空房满 10 分钟
    Grace --> Ended: 主持人结束
    Grace --> Expired: 创建满 24 小时
    Created --> Expired: 创建满 24 小时
    Active --> Expired: 创建满 24 小时
    Created --> Ended: 主持人结束
    Active --> Ended: 主持人结束
    Ended --> [*]
    Expired --> [*]
```

`Ended` 和 `Expired` 均为终态，不能再次签发 Token。服务重启时按数据库时间戳恢复并立即清理已经超时的状态。

## 6. 容量与资源预算

容量评估分别统计直连、中继及单份发布。

- **普通共享按观看者分配上行**。直连由共享者承担上行，中继还会占用 coturn 出口。仅在至少一名观看者明确选择 LiveKit 时发布对应屏幕轨道。按[实际并发与码率](07-p2p-screen-share-design.md#51-星型拓扑)估算带宽。
- 信令包含 SDP、ICE、增强采样和换路消息。按连接总数、消息速率及队列积压测量 API 负担。
- 按目标部署记录告警阈值，结合实际直连、中继及各类 SFU 会话分析带宽。
- P2P 每观看者的发送上限受所选档位和 40 Mbps 总预算约束。与会者数量、备用连接以及音频和协议开销会影响实际用量，短窗测得的码率与配置值应分别记录。

内存预算：LiveKit 900–1200 MiB、Node/Web 200–350 MiB、Caddy 50–100 MiB、系统及页缓存保留 400 MiB 左右。超过 1.8 GiB 或发生交换应告警。P2P 信令在线名单与转发缓冲按房间隔离；当前最多3个开放会议、每房≤5人。此预算是原部署基线，三房满员时仍需实测CPU、内存、带宽及TURN端口占用，不能由准入上限推断容量验收已通过。

## 7. 架构决策记录

| 决策 | 选择 | 原因 |
|---|---|---|
| 媒体拓扑（音频） | SFU | 麦克风订阅、重连与权限由 LiveKit 统一管理 |
| 媒体拓扑（屏幕） | P2P 直连、coturn 中继、显式按需 LiveKit 或发起时选用 Cloudflare SFU/MoQ | 直连分流云端屏幕流量。多观看者 P2P 的实际可用上行决定可行档位 |
| 媒体平台 | LiveKit | 屏幕音频、权限、重连与兼容兜底成熟；P2P STUN 独立由 API 配置 |
| 数据库 | SQLite | 单实例、低写入量，无需额外常驻服务 |
| 部署 | Docker Compose | 可重复部署、隔离和快速回滚 |
| TURN | LiveKit 自有媒体的 UDP 443 和对等媒体的独立 coturn 3478/5349 | 两套中继各自服务不同的媒体连接 |
| Cloudflare | 全部 DNS only | HTTPS/WSS 直连 Caddy，UDP 直连媒体端点 |
| 视频策略 | 无服务端转码 | 保护 2 核 CPU，使用浏览器编码和自适应发送 |
| P2P 信令 | Fastify WebSocket（`/api/*` 反代） | 信令不新增域名；参与者 Cookie + 同源 Origin 鉴权；服务器不接触媒体内容 |

## 8. 已知限制

- 极严格的企业网络可能同时阻止 UDP 443 和 TCP 7881。此类环境需要额外的 TURN/TLS 443 架构、第二公网 IP 或商业中继服务。
- Cloudflare 免费通用证书只覆盖根域名和一级子域名，本系统仅使用一级子域名。
- 系统声音捕获由 Windows 与 Chrome/Edge 决定，网页不能绕过用户授权或浏览器限制。
- P2P 直连依赖双方 NAT 可穿透：CGNAT 且无 IPv6 的观看者通常使用 TURN relay，不享受直连节省的中继带宽收益。
- 代理、VPN 和虚拟网卡可能改变 DNS 及出口。Windows 客户端在支持的原生路径上核对物理接口。仍需对照候选和媒体统计判断实际出口，详见[网卡变化](p2p-punch-signaling.md#vpn-以及网卡变化)。
- 家庭公网 IP 变化可能使已选直连候选失效。后续 ICE 协商取得新候选，恢复不依赖家庭公网 DDNS。
- P2P 直连时屏幕内容不经过云端服务器；对端之间将看到彼此直连 IP，属 WebRTC 直连固有特征。

## 9. 官方参考

- [LiveKit 自托管部署](https://docs.livekit.io/transport/self-hosting/deployment/)
- [LiveKit 屏幕与浏览器音频共享](https://docs.livekit.io/transport/media/screenshare/)
- [MDN getDisplayMedia](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia)
- [Cloudflare DNS 代理状态](https://developers.cloudflare.com/dns/proxy-status/)
- [Cloudflare 代理协议限制](https://developers.cloudflare.com/dns/proxy-status/limitations/)
- [Cloudflare Full (strict) SSL/TLS](https://developers.cloudflare.com/ssl/get-started/)
