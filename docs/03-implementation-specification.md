# 实现规格

## 1. 仓库结构

```text
apps/
  web/                  # React + TypeScript
  api/                  # Fastify + SQLite + LiveKit Server SDK
  desktop/windows/      # WebView2 宿主、更新、远控服务和安全桌面
  android/              # WebView、系统投屏、设备音频、画中画与更新
  native-capture/       # TypeScript 助手、GStreamer 发送与接收、GPU 桥接
  p2p-transport/        # Go UDP 传输进程和独立 IPv6 见证命令
media/                  # 共享编解码配置和资源
packages/
  contracts/            # API schema、错误码和共享类型
infra/
  caddy/Caddyfile        # 边缘反代（meet/rtc/turn）
  livekit/livekit.yaml   # LiveKit 配置
  coturn/turnserver.conf # coturn（P2P TURN 中继）
  web/Caddyfile          # web 静态产物服务（:8080）
  docker-compose.yml
scripts/
  update.sh             # 现有安装的增量更新入口
  deploy.sh             # 首次部署及完整部署
  build-desktop-client.ps1
  build-android-client.ps1
  prepare-client-release.mjs
  publish-client-release.py
  backup.sh
  smoke-test.sh
docs/
```

Web、API 和原生采集助手共同使用[共享契约](../packages/contracts/src)。改动消息时核对运行期校验、TypeScript 类型和原生端兼容。依赖版本以工作区清单和锁文件为准。

## 2. 配置项

| 环境变量 | 作用 | 安全要求 |
|---|---|---|
| `NODE_ENV` | `production`/`test`/`development` | 生产固定为 `production` |
| `PUBLIC_BASE_URL` | `https://meet.babagan.cloud` | 生产必须为 `https:`，作为固定允许来源 |
| `LIVEKIT_URL` | `wss://rtc.babagan.cloud` | 返回给客户端 |
| `LIVEKIT_INTERNAL_URL` | Docker 内部地址（如 `ws://host.docker.internal:7880`） | 不暴露客户端 |
| `LIVEKIT_API_KEY` | LiveKit Server API Key | Docker secret 或权限 600 文件 |
| `LIVEKIT_API_SECRET` | LiveKit Server API Secret | Docker secret 或权限 600 文件 |
| `ADMIN_PASSWORD_HASH` | 主持人管理密码的 Argon2id 哈希 | 不保存明文 |
| `ACCOUNT_ADMIN_PASSWORD_HASH` | 管理员账号的 Argon2id 哈希，未提供时取 `ADMIN_PASSWORD_HASH` | 被更新的管理员哈希会使其旧账号会话失效 |
| `COOKIE_SECRET` | Cookie 签名密钥 | 至少 32 个随机字节 |
| `DATABASE_PATH` | SQLite 文件路径 | 持久卷、仅 API 可写 |
| `P2P_STUN_URLS` | 逗号分隔的 `stun:`/`stuns:` URL | 启动时严格校验协议 |
| `P2P_TURN_URLS` | 逗号分隔的 `turn:`/`turns:` URL（3478/udp、3478/tcp、5349/tls） | 启动时严格校验协议；指向自托管 coturn |
| `P2P_TURN_SECRET` | 与 coturn `TURN_SHARED_SECRET` 完全相同的 TURN REST 密钥 | 至少 32 字节、权限 600 |
| `P2P_TURN_TTL_SECONDS` | TURN 凭据有效期 | 必填，API 接受 60–3600 秒，完整部署门禁要求 600 秒 |
| `P2P_TURN_PROVIDER` | 唯一支持的 P2P TURN 提供方 `coturn` | 省略时默认 `coturn` |
| `P2P_PUNCH_WITNESS_URL`、`P2P_PUNCH_STUN_URLS` | 可选的 P2P UDP 地址见证与增强 STUN 采样配置 | 按[增强协商配置](p2p-punch-signaling.md#生产配置)启用验证来源 |
| `P2P_PUNCH_WITNESS_PUBLISH`、`P2P_PUNCH_IPV6` | Compose 的 UDP 端口映射和 edge 网桥 IPv6 开关 | 独立 IPv6 见证另读取 API 数据目录的 `punch-witness-v6.json`，见[部署说明](runbooks/punch-witness-ipv6.md) |
| `CLOUDFLARE_SFU_APP_ID`、`CLOUDFLARE_SFU_APP_SECRET` | Cloudflare SFU 直连 | 成对配置，凭证限服务端 |
| `CLOUDFLARE_SFU_GATEWAY_URL`、`CLOUDFLARE_SFU_GATEWAY_TOKEN` | Cloudflare SFU Worker 网关 | 成对配置，使用受支持的地址和与 Worker 匹配的强令牌 |
| `CLOUDFLARE_MOQ_ACCOUNT_ID`、`CLOUDFLARE_MOQ_API_TOKEN` | Cloudflare MoQ 账户与中继管理凭证 | 成对配置，使用相应作用域的服务端凭证 |

部署 Cloudflare SFU 时按[部署与运维](04-deployment-and-operations.md#32-生产环境和秘密)选定直连或网关。Cloudflare TURN 已从 ICE、设置和冒烟检查中移除。

以下生命周期/容量参数不是环境变量，而是 `AppConfig` 中的版本化常量：会议 24 小时到期（`meetingTtlMs = 86_400_000`）、空房保留 10 分钟（`emptyGraceMs = 600_000`）、断线保留 30 秒（`reconnectGraceMs = 30_000`）、加入预留 60 秒（`reservationTtlMs = 60_000`）、上限 5 人（`maxParticipants = 5`）。

启动时校验必需配置、密钥长度和 URL 协议，部署检查另外核对受保护文件权限。P2P 的协商、ICE、媒体停流和重试时限由当前路径和会话状态决定。25 秒客户端心跳间隔、120 秒服务端失联时限与 120 条/60 秒的限流属于协议默认值，活动远控另有短失联检测。普通 P2P 或 TURN 失败时按已选的观看偏好恢复，LiveKit 屏幕仅在显式请求时发布。

## 3. 数据模型

### 3.1 `meetings`

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT PK | 服务端 UUIDv4 |
| `slug` | TEXT UNIQUE | 至少 128 位随机熵的 URL 标识 |
| `name` | TEXT | 1–80 字符 |
| `password_hash` | TEXT NULL | Argon2id；未设置则为空 |
| `status` | TEXT | `created/active/grace/ended/expired` |
| `share_identity` | TEXT NULL | 当前共享者身份 |
| `share_grant_generation` | INTEGER | 共享身份变化由触发器递增，用于区分不同授权 |
| `media_closed_at` | INTEGER NULL | 终态房间的媒体清理标记 |
| `created_at` | INTEGER | UTC Unix 毫秒 |
| `expires_at` | INTEGER | 创建时间 + 24 小时 |
| `empty_since` | INTEGER NULL | 空房起始时间 |
| `ended_at` | INTEGER NULL | 终止时间 |
| `version` | INTEGER | 乐观并发控制 |

迁移003在保留已有记录的前提下移除旧单会议唯一索引，以INSERT与状态UPDATE触发器保证同一时间最多3个非终态会议。创建服务在IMMEDIATE事务内检查同一上限，密码哈希等异步操作留在事务外；数据库仍能拒绝绕过服务的第四个并发写入。共享者更新仍按会议比较 `version`，防止同一房间并发授权两人。

### 3.2 `host_sessions`

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT PK | 随机会话 ID |
| `meeting_id` | TEXT FK | 所属会议 |
| `participant_identity` | TEXT NULL | 当前主持人的参会身份，创建者尚未入会时为空 |
| `token_hash` | TEXT | 256 位随机 Token 的 SHA-256 哈希 |
| `created_at` | INTEGER | 创建时间 |
| `expires_at` | INTEGER | 不晚于会议到期时间 |
| `revoked_at` | INTEGER NULL | 转交或结束会议时撤销 |

迁移 `006_single_meeting_host.sql` 通过唯一索引限制每个会议最多一条未撤销的主持人会话。建会时签发的主持人凭据在入会时关联参会身份。转交与移人、共享授权、撤销和结束会议按房间串行执行，等待中的请求取得锁后再次校验权限。转交前核对双方的参会会话与 LiveKit 在线名单，再在同一事务内撤销旧会话、建立新会话并记录 `host_transferred`。失败回滚时不广播变更。

浏览器只持有原始随机Token的签名安全Cookie，数据库只保存哈希。新Cookie名是`__Host-wm_host_<slug的SHA256前32位>`及对应`__Host-wm_participant_<hash>`，保留`Secure; HttpOnly; SameSite=Strict; Path=/`且不设置Domain，过期时间与会议TTL一致。仅在该房新Cookie缺失时读取旧全局`wm_host`/`wm_participant`，随后仍验证数据库会话的meetingId；无效新Cookie不能退回旧凭据。结束会议只清该房Cookie；离会仅撤销服务端会话，保留有限期Cookie用于最终匿名统计，并防止迟到leave响应删除新rejoin凭据。

### 3.3 `audit_events`

仅保存创建、结束、授权共享、撤销共享、移除成员、重复密码失败和系统错误等事件。字段为事件类型、会议 ID、匿名主体 ID、UTC 时间和不含敏感信息的 JSON 元数据。

### 3.4 `join_reservations`

| 字段 | 类型 | 说明 |
|---|---|---|
| `identity` | TEXT PK | 将写入 LiveKit Token 的唯一身份 |
| `meeting_id` | TEXT FK | 所属会议 |
| `nickname` | TEXT | 已校验的显示昵称 |
| `issued_at` | INTEGER | Token 签发时间 |
| `expires_at` | INTEGER | 60 秒连接预留到期时间 |

加入接口在单进程的会议级互斥锁中，计算 LiveKit 当前身份与未过期预留身份的并集。少于 5 人时才插入预留并签发 Token。LiveKit 的参与者加入 Webhook 删除对应预留，未连接的预留在 60 秒后不再计入容量。

### 3.5 `participant_sessions`

| 字段 | 类型 | 说明 |
|---|---|---|
| `identity` | TEXT PK | LiveKit 唯一身份 |
| `meeting_id` | TEXT FK | 所属会议 |
| `nickname` | TEXT | 显示昵称 |
| `token_hash` | TEXT | 参与者会话随机 Token 的 SHA-256 哈希 |
| `expires_at` | INTEGER | 不晚于会议到期时间 |
| `revoked_at` | INTEGER NULL | 被移除或会议结束时撤销 |

加入成功时设置参与者安全 Cookie，LiveKit JWT 有效期为 5 分钟。SDK 正常保持的连接不受 JWT 到期影响；发生需要完整重连的情况时，客户端使用参与者 Cookie 请求新 JWT。主持人移除成员时先撤销参与者会话，再从 LiveKit 移除；Webhook 发现已撤销身份重新连接时立即移除。

### 3.6 持久化边界

[迁移脚本](../apps/api/src/db/migrations)按编号执行。`processed_webhooks` 用于事件去重。004 增加共享授权代次和 `screen_moq_relays` 清理记录。005 增加 `accounts`、`account_sessions`、`account_invitations` 和 `personal_devices`。账号会话有效期 14 天，一次性邀请有效期 24 小时。邀请码、设备密钥和会话令牌在相应表中存哈希。会议结束不会注销账号或删除设备。

## 4. HTTP API

业务接口以 `/api/v1` 为前缀，健康检查和内部 Webhook 使用本节列出的完整路径。浏览器写请求校验来源。主持人、参与者和账号分别使用自己的会话。

### 4.1 主持人和会议

| 方法 | 路径 | 权限 | 作用 |
|---|---|---|---|
| POST | `/meetings` | 有效账号会话或兼容部署的管理密码 | 原子创建会议并建立会议主持人会话 |
| GET | `/meetings/current` | 公开 | 兼容旧客户端，返回最早创建的非终态会议摘要（无则 `meeting: null`），保持原响应结构 |
| GET | `/meetings/open` | 公开 | 返回`meetings`列表与`maxOpenMeetings:3`；单房查询失败保留`unavailable:true`并继续占名额，不阻断其他房间 |
| GET | `/meetings/:slug` | 公开 | 返回名称、状态、是否需要密码和是否满员 |
| GET | `/meetings/:slug/host-session` | 主持人 | 校验主持人会话是否有效（204） |
| POST | `/meetings/:slug/host-state` | 本场有效参会者 | 返回请求者的 `participantIdentity` 和本场 `hostIdentity`，必要时向接任者本人签发重入会的主持人 Cookie |
| POST | `/meetings/:slug/transfer-host` | 已入会的当前主持人 | 请求体为目标 `participantIdentity`，成功返回 204 并向本场广播 `host-changed` |
| POST | `/meetings/:slug/end` | 主持人 | 结束会议并移除所有成员 |
| POST | `/meetings/:slug/admin-end` | 管理密码 | 用管理密码结束会议（无需主持人会话） |
| POST | `/meetings/:slug/kick` | 主持人 | 按身份移除成员 |
| PUT | `/meetings/:slug/share-grant` | 主持人 | 原子授予唯一共享权限 |
| DELETE | `/meetings/:slug/share-grant` | 主持人 | 撤销或释放共享权限 |

### 4.2 参会

| 方法 | 路径 | 权限 | 作用 |
|---|---|---|---|
| POST | `/meetings/:slug/join` | 会议密码 | 校验容量并签发 LiveKit Token |
| POST | `/meetings/:slug/token` | 参与者会话 | 为完整重连签发新的 5 分钟 Token |
| POST | `/meetings/:slug/leave` | 参与者会话 | 提前释放参与状态 |
| DELETE | `/meetings/:slug/share` | 参与者会话 | 共享者主动释放自己的共享权限 |
| GET | `/meetings/:slug/participants` | 房间成员 | 返回最小化成员和共享状态 |
| GET | `/meetings/:slug/ice-servers` | 参与者会话 | 返回 P2P STUN/TURN 列表、`availableTurnProviders`、实际 `turnProvider` 与短期凭据到期时间 |
| POST | `/meetings/:slug/p2p-stats` | 参与者会话（离会容忍） | 记录匿名 P2P 质量统计（无媒体/SDP/IP/身份） |
| POST | `/meetings/:slug/screen-share-quality` | 有效参与者会话 | 校验并记录按共享者和观看链路关联的屏幕质量样本 |
| WS | `/meetings/:slug/p2p` | 参与者会话 Cookie + 可信 `Origin` | P2P 信令：房间在线名单、SDP/ICE/`media-ready`/`retry` 转发（协议见 `07` 设计 §4） |

加入响应包含 `participantIdentity`、`participantName`、`livekitUrl`、5 分钟 `token`、`meetingExpiresAt` 和权限摘要，并设置参与者安全 Cookie。会议密码不得出现在响应中。`ice-servers` 响应为 `{ iceServers, availableTurnProviders, turnProvider, turnCredentialsExpiresAt }`，响应设置 `Cache-Control: no-store`。查询可省略或指定 `auto`、`coturn`，两者的凭据提供方均为 coturn。实际媒体是否经过中继由已选 ICE 候选对判断。

### 4.3 P2P 信令端点行为

- 握手必须携带有效参与者安全 Cookie，且 `Origin` 必须与 `PUBLIC_BASE_URL` 完全一致；缺失、无效或跨站来源均拒绝升级。
- 客户端发送 `hello`，服务端核对 Cookie 身份。正常加入和离开使用 `peer-joined`、`peer-left`。满足恢复条件的意外断线可暂时保留 8 秒，期间通过 `peer-network` 通知，恢复后核对 `welcome.peerResumed`。
- 服务端检查当前共享者、同房成员和消息方向。只有共享者可发 `offer`，观看者回送 `answer`、`media-ready` 或 `retry`，双方交换 `ice`。`media-ready` 表示观看者媒体就绪，实际直连或中继以选中候选对为准。
- `offer`/`answer`/`ice`/`media-ready` 携带可选 `generation` 字段，用于区分同一次会话的重协商，避免陈旧候选污染重试。
- `offer` 可带 `turnProvider: coturn`，省略时仍按 coturn 兼容处理。观看者检查当前 ICE 配置是否可用且未临期，必要时刷新再协商。
- 共享锁释放（撤销/结束/共享者离开/被移除）时服务端广播 `share-gone`，客户端据此关闭全部 P2P 连接。
- 消息上限 64 KiB，单连接限速 120 条/60 秒。日志只保留允许的视频协商字段，排除完整 SDP、ICE 候选和凭据。
- 心跳：客户端每 25 秒发送 `ping`，服务端以 `pong` 应答；服务端 120 秒未收到任何帧判定失联并关闭（后台标签页计时器节流下仍足够宽松）。
- 服务重启时在线表清空，客户端重连后以 `welcome` 全量恢复；LiveKit 参与者仍在时不影响其语音。

### 4.4 LiveKit Webhook

`POST /internal/livekit/webhook` 只接收 LiveKit 使用 Server API Secret 签名的事件，并可限制为 Docker 内部来源。它处理参与者加入/离开、轨道发布/取消和房间结束事件，用于清理加入预留、释放共享锁和维护空房时间。签名无效或重复事件不得改变状态；处理逻辑按事件 ID 幂等。

### 4.5 健康检查

- `GET /health/live`：进程存活，不访问外部依赖。
- `GET /health/ready` 检查 SQLite 读写和 LiveKit API。STUN URL 格式在启动时校验，公网 Binding、TURN 分配和鉴权见证分别验证。

### 4.6 账号和个人设备

| 方法 | 路径（相对 `/api/v1`） | 用途 |
| --- | --- | --- |
| GET | `/account/session` | 查询当前账号会话 |
| POST | `/account/login`、`/account/register`、`/account/logout` | 登录、邀请码注册、注销 |
| POST | `/account/invitations` | 账号管理员创建邀请 |
| GET / PUT / DELETE | `/personal/devices`、`/personal/devices/current`、`/personal/devices/:deviceId` | 依次为列出设备、登记本机、撤销设备并断开连接 |
| POST | `/personal/verify-host`、`/personal/renew-host`、`/personal/verify-transport` | 主机授权校验、续期、传输校验 |
| WS | `/personal/signal` | 账号与设备信令，独立于会议房间 |

[账号路由](../apps/api/src/http/routes/accounts.ts)和[设备路由](../apps/api/src/http/routes/personal-devices.ts)定义具体鉴权、限制与请求体。

### 4.7 可选屏幕发布

以 `/api/v1/meetings/:slug` 为前缀。两条路径均有 GET 状态、POST `/publish` 和 POST `/subscribe`。发布与订阅分别校验当前共享权限和参会身份。

- [Cloudflare SFU](../apps/api/src/http/routes/screen-sfu.ts) 使用 `/screen-sfu`，另有 POST `/publish/ready`、PUT `/sessions/:sessionId/answer` 和 DELETE `/sessions/:sessionId`。
- [Cloudflare MoQ](../apps/api/src/http/routes/screen-moq.ts) 使用 `/screen-moq`，通过 PUT 或 DELETE `/publications/:shareId` 管理发布。媒体连接建立前先准备发布令牌和最多四张独立的只读令牌，按参会者会话分配。只有在收到当前发布名称的 `REQUEST_OK` 之后才发送首次 PUT。名称被拒绝或确认超时会撤回旧中继，最多换一个新中继重试启动。
- 已移除 `GET /screen-moq/publications/:shareId/transport` 升级入口。发布方在现有 PUT 心跳中可用 `X-Babagan-MoQ-Frames` 携带非负累计编码帧数。已认证成员在状态 GET 中发送 `X-Babagan-MoQ-Progress: 1` 才会收到可选的 `videoFrames`，旧客户端的响应结构不变。帧数只与当前发布共存。

## 5. LiveKit 权限

普通成员 Token：

- 允许加入指定房间和订阅。
- 允许发布 `microphone`。
- 禁止 `camera`、数据轨道和屏幕来源。
- 禁止创建其他房间或执行管理 API。
- JWT 有效期固定为 5 分钟；完整重连通过未撤销的参与者安全会话刷新。

共享者通过 LiveKit Server API 的参与者权限更新获得 `screen_share` 和 `screen_share_audio` 发布来源。**屏幕共享先启动 P2P/TURN；LiveKit 屏幕轨道只在观看者明确选择 SFU 时按需发布**。确认 P2P 首帧已经渲染的现代观看者仅在本客户端取消订阅 LiveKit 屏幕；旧客户端继续通过 LiveKit 观看。撤销时先更新服务端权限，再要求客户端停止 LiveKit 轨道与全部 P2P 连接。后端状态和 LiveKit 状态不一致时，以更严格的权限为准并记录审计事件。

## 6. 前端状态与页面

### 6.1 创建页

字段为会议名称和可选会议密码，旧管理密码创建模式另提示管理密码。启用账号服务时后端要求有效账号会话。成功后显示普通参会链接、复制按钮和进入主持人会议室按钮。管理密码不进入浏览器持久存储。

### 6.2 入会准备页

- 检查 Windows、Chrome/Edge、HTTPS、WebRTC、麦克风接口。
- 获取设备列表前由用户主动点击“检查设备”。
- 提供麦克风电平条和扬声器测试音。
- 显示昵称、会议密码、静音加入状态和明确的权限说明。

### 6.3 会议室

- 主区域使用 `object-fit: contain` 展示共享屏幕，不裁剪文字内容。
- 观看者显示普通 P2P/coturn、显式 LiveKit 或共享者选用的 Cloudflare SFU/MoQ。并行换路以可用旧画面和新路径首帧证据协调交接。中断时长按[验收计划](05-test-and-acceptance.md)实测。
- 成员列表显示昵称、麦克风状态、共享者和连接质量。
- 会议操作包括麦克风、设备、接收音量、屏幕共享（含码率档位选择与在线观看人数联动建议）、离开/结束和连接状态；接收音量分为共享音频和聚合通话音频两路。
- 共享端在发起前选择 P2P 或可用的 Cloudflare SFU/MoQ，选择项在发起、停止或共享中受状态保护。普通远端共享的观看端独立选择自动、强制中继或 LiveKit。观看偏好及手选码率上限可存入浏览器存储，发起传输和质量从页面默认状态初始化。
- 主持人操作通过成员菜单提供，不占用普通成员界面。
- 转交须二次确认。收到 `host-changed` 通知、信令重连或页面恢复可见时，重新查询本场主持人。通知不携带凭据，客户端只接受与本地参会身份相符的最新响应。信令不可用时每 20 秒补查一次。
- 无共享时显示会议名称和等待状态。

## 7. 媒体实现

### 7.1 音频

麦克风请求 `echoCancellation: true`、`noiseSuppression: true`、`autoGainControl: false`、单声道和 48 kHz。LiveKit 发送请求 32 kbps 上限、高优先级、RED 和 DTX。实际采集与编码以运行时为准。[房间控制器](../apps/web/src/meeting/room-controller.ts)

开麦成功后异步加载 [RNNoise 处理器](../apps/web/src/meeting/voice-processor.ts)。要求可用的 AudioWorklet、WebAssembly 和运行中的 48 kHz 上下文；加载失败时保留常规麦克风。支持播放提示的远端语音接收器以 40 ms 或原有更高目标为起点，目标已达到 140 ms 时不接管。按轨观察丢包和丢包补偿样本，撤轨时恢复原设置。[语音播放策略](../apps/web/src/meeting/voice-playout.ts)

共享音频与通话音频各有 0–100% 接收音量。浏览器使用媒体元素，原生 Windows 接收器使用独立的 GStreamer 音量组件。播放被浏览器阻止时提供用户手势恢复。晚到音轨、选中状态、静音和换路必须分别测试。[屏幕音画同步](07-p2p-screen-share-design.md#8-音画同步)

### 7.2 屏幕

**传输模式**

- 普通 P2P 对每名观看者独立协商连接，经直连或 coturn 承载。获取到的屏幕音频与视频共用该观看者的媒体会话。Windows 可经原生采集、NVENC 和 GStreamer RTP 发送或接收，浏览器/WebView 和旧编码兼容分支按能力及协商结果选择。
- LiveKit 屏幕在至少一名观看者明确选择 SFU 时建立，最后一名退出该模式后撤轨。普通 P2P 故障按原偏好恢复。新路径具备画面证据后才完成受支持的并行交接。
- 已配置的 Cloudflare SFU/MoQ 是共享端发布选项。Cloudflare SFU 正常时单份上行，短期恢复可为受影响的观看者提供 coturn 中继，待恢复源重新呈现后释放。
- Windows 整屏 MoQ 优先使用已授权的 I420 采集和 `/nvenc/:statsId` 的 H.264 码流。验证 SPS、PPS 和首个 IDR 后发布实际尺寸与编码级别。订阅时从新关键帧开始，最后一名观看者退订时释放编码器。原生编码不可用、窗口共享、显式 VP8 或手选浏览器时可用 WebCodecs。浏览器兼容轨按需限制在 720p，沿用所选帧率。系统声音先准备 Opus 描述。SFU 及临时 TURN 的原生媒体会话优先使用本地 Opus 能力，缺少支持时保留已验证的 libav。
- 观看端比较发布心跳的编码帧增量与前台呈现帧增量。发送端持续输出、接收基本停顿时重新订阅，并申请临时 TURN。正常使用 TURN 的观看者不会因重复请求触发整场重建。已出过画面时，仅在 LiveKit 和信令两套名单都确认是唯一观看者时允许其持续失败触发全局恢复。质量采样的 `moq` 字段包含路径、阶段及可选的编码器类别和累计帧数。

**码率**：

- P2P 档位 5 / 8 / 10 / 15 / 20 Mbps 表示每观看者上限，默认加载已存值或 10 Mbps，活动路径共享 40 Mbps 上行额度。实际输出还受采集内容、网络和发送器约束。
- 界面建议与实选分开。30 fps 档在 1–3 位观看者时建议 8 Mbps，4 位起建议 5 Mbps。60 fps 档在 1–2 位时建议 20 Mbps，3 位起建议 10 Mbps。提示不覆盖手动值。
- 按需 LiveKit 屏幕的发布上限取请求值和 10 Mbps 的较低值。Cloudflare 单份发布使用其路径上的实际参数。

**编码与自适应**：

- 四档质量预设均以 1920×1080 为横屏捕获边界，竖屏旋转边界并保留宽高比。`flow`、`standard` 请求 30 fps，`motion`、`detail60` 请求 60 fps。细节档使用 `detail`，标准及动态档使用 `motion` 内容提示。
- `standard` 预设声明保帧率，`flow`、`motion`、`detail60` 声明保分辨率。浏览器 P2P 和 Cloudflare SFU 的共用编码设置会请求保分辨率，原生与 LiveKit 另走各自发送器。验收以实际路径和生效参数判断，不以设置文案断言实时输出。
- P2P 的拥塞估计和编码压力按观看者跟踪。不同观看者仍会共享上行预算和部分源资源。记录编码目标与实际发送、接收、解码和呈现的差分，区分静态供帧、编码负载、丢包和缓冲。
- 屏幕捕获请求音频，但实际是否返回音频轨道由浏览器和所选来源决定；P2P 模式下缺失音频轨道时 UI 提示重新选择（与现状一致）。
- 对文字类内容关闭不必要的平滑缩放；接收端保持原始宽高比。
- 页面不可见时降低非关键渲染负载。

**共享端流程**为授权、采集、按用户选择的路径发布。普通 P2P 先取得有效 ICE 配置，然后对观看者逐一协商。`media-ready` 通知媒体路径已出画，直连或中继还需检查选中候选。共享停止或撤销时关闭会话并按生命周期释放权限。

## 8. 定时任务与恢复

API 每 30 秒执行一次轻量清理：

1. 将过期会议置为 `expired`，关闭 LiveKit 房间，并通知后关闭对应 P2P 信令房间的全部连接。
2. 查询活动房间人数，维护 `active/grace` 状态。
3. 清理超过 10 分钟的空房。
4. 撤销终态会议的主持人会话和共享锁。

终态时撤销访问并清理媒体资源。数据库记录与诊断的实际保留见[安全与隐私设计](06-security-and-privacy.md#6-数据最小化与保留)。

使用数据库锁或单进程互斥防止任务重入。进程启动后立即执行一次恢复清理。

## 9. 错误契约

| 错误码 | HTTP | 用户提示 |
|---|---:|---|
| `MEETING_NOT_FOUND` | 404 | 会议不存在或链接无效 |
| `MEETING_EXPIRED` | 410 | 会议已经结束 |
| `MEETING_LIMIT_REACHED` | 409 | 已有 3 场开放会议 |
| `ACCOUNT_AUTH_FAILED` | 401 | 账号认证失败 |
| `INVALID_INVITE_CODE` | 400 | 邀请码无效、已使用或过期 |
| `ACCOUNT_USERNAME_TAKEN` | 409 | 用户名已占用 |
| `PERSONAL_DEVICE_NOT_FOUND` | 404 | 设备不存在 |
| `PERSONAL_DEVICE_REVOKED` | 410 | 设备已被移除，需要重新登记 |
| `PERSONAL_HOST_TICKET_INVALID` | 403 | 被控端授权无效或已过期 |
| `MEETING_FULL` | 409 | 会议人数已满 |
| `INVALID_MEETING_PASSWORD` | 401 | 会议密码错误 |
| `ADMIN_AUTH_FAILED` | 401 | 管理密码错误 |
| `SHARE_ALREADY_ACTIVE` | 409 | 已有人正在共享屏幕 |
| `SHARE_NOT_AUTHORIZED` | 403 | 主持人尚未授权共享 |
| `HOST_TRANSFER_UNAVAILABLE` | 409 | 目标为本人、不是本场的有效成员，或任一方已不在线 |
| `UNSUPPORTED_CLIENT` | 400 | 请求不符合当前契约，检查参数和客户端版本 |
| `RATE_LIMITED` | 429 | 尝试过于频繁，请稍后再试 |
| `MEDIA_SERVICE_UNAVAILABLE` | 503 | 媒体服务暂时不可用，请重试 |
| `P2P_FORBIDDEN` | 403 | 当前成员无权发起或应答 P2P 协商（信令层，仅日志，不直接展示） |
| `P2P_PEER_NOT_FOUND` | 404 | P2P 消息目标不在线或不在本会议（信令层，仅日志） |

内部错误返回关联 ID，不返回堆栈、SQL、密钥或内部地址。P2P 信令错误在客户端表现为静默回退或状态提示，不打断会议流程。

## 10. 完成定义

实现只有在以下条件全部满足时才算完成：功能需求（FR-001 至 FR-019）逐项通过、API 契约（含 P2P 信令与 ICE 凭据）有自动化测试、两种浏览器完成 E2E、P2P 直连与回退在真实公网 NAT 场景验证通过、5 人 1080p60 负载达标、两小时稳定性通过、部署和回滚在目标服务器演练成功、安全检查没有高危问题。

### 高动态共享的验证口径

分别记录实际采集、编码、发送、完整帧接收、解码与可取得的呈现指标。缺少浏览器字段或差分基线时省略该值。按[码率与质量策略](07-p2p-screen-share-design.md#7-码率与质量策略)选择档位，用同一时间窗的双端实测判断是否达标。
