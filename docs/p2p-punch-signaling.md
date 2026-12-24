# P2P 增强协商与 UDP 地址验证

普通 ICE、增强探测与地址见证分属不同阶段。先看[实际节点与配置切换](runbooks/stun-routing.md)，再按本文核对协议。[客户端与服务端契约](../packages/contracts/src/p2p.ts)是消息字段的共同来源。

## VPN 以及网卡变化

Windows 客户端在可用时选择物理接口，匹配当前拨号连接及地址的 PPPoE 也可使用。原生 ICE 和增强 UDP 分别绑定实际许可的地址。Windows 宿主还为第一方 LiveKit 会议提供按会议授权的本地 TURN/TCP 入口，经物理 IPv4 转发到 RTC 主机的 UDP 媒体端口。它和屏幕的公网 coturn 是两条独立路径。普通浏览器、浏览器编码回退和外部发布仍需检查系统路由。[Windows 网络实现说明](../apps/desktop/windows/README.md)

网卡变化通知也可能来自虚拟网卡。在画面和实际收包持续时保留现有会话，媒体真正失效时再按 ICE 与播放证据恢复。

Web 和 API 配套支持信令重连期间继续播放已验证的媒体路径。会议各端都支持时，意外断线可在 8 秒内用同一参与者授权和同一页的标识重连。短暂离线期间暂停输入，回到会议后由共享者重新确认。退出、撤销和会议结束立即清理。个人设备重连沿用账户与设备校验，并优先在仍可播放的连接上获取新的远控授权。

Windows 0.1.101 采样会先给每个地址族的不同网卡各留一次机会，再补充同一网卡的其他地址，每族最多三个。双方只有 IPv4 通过验证时直接探测 IPv4。多出口优先尝试两端映射都稳定的组合。如果一端端口变化无固定步长，另一端端口稳定，首秒双方用原套接字尝试已观察到的端口。随后仅端口变化的一端尝试少量新源端口。三秒后仍未命中才进入现有扩展探测，沿用原有包速率、轮次、冷却和认证限制。

## Windows 接收对端 ICE 检查

如果对端向本机发送检查时使用了与 STUN 观察不同的出口，ICE 可在收到认证检查后动态识别该地址。Windows 防火墙可能在 WebView2 收到检查前拦截首次 UDP 入站，尤其是出站连接用的是另一个对端地址。

Windows 0.1.71 完整安装器提供「允许 Babagan 的 WebRTC UDP 直连」。管理员确认后，服务只为机器级、经签名校验的 Microsoft WebView2 程序放行 UDP `42000–42255`。Babagan 将自己的 WebRTC UDP 套接字限制在这个范围，ICE 仍负责验证发起方和选路。服务随 WebView2 更新维护自己的规则，取消该选项后重新安装服务或卸载服务都会撤销规则。企业防火墙策略和网络条件仍决定直连是否可用，TURN 继续承担回退。


## 个人设备远控

从 Windows 0.1.53 和 Android 0.1.10 起，客户端支持在「我的设备」中使用同一个生日打洞引擎。两端照常登录并绑定设备，控制发起端可以是 Windows 或 Android，受控设备继续要求 Windows、相同账号、已完成本机授权。会话仍由独立的 `/api/v1/personal/signal` 管理。

当前已登录设备通过原有账号 Cookie 和设备密钥获得申请资格。远控双方均支持增强传输，并在当前 ICE 代次声明能力后，服务端为每端发放验证其公网地址的 UDP 回执票据，并签发会话共享探测密钥和两张分别绑定设备角色的原生启动票据。UDP 映射从该代实际使用的 socket 测得，不能用登录时的网络信息代替。原生启动票据一次有效，客户端壳向 `/api/v1/personal/verify-transport` 核对有效会话、角色和打洞 ID，受控端同时检查现有本机采集授权。纯网页和旧客户端仍可按原协议观看或发起远控。

同一个 PeerConnection 承载屏幕和远控。已经播放的 TURN 保持到直接候选完成媒体预检和 ICE 检查。显式选择「强制中继」时仍由 TURN 承载。撤销设备、退出、换网、停止受控或更换连接均按原有生命周期处理，替换 PeerConnection 时回收旧控制授权。控制端可在「WebRTC 统计 → P2P 连接记录」查看同一探测 ID 下的命中、媒体预检、已选候选、解码和远控通道就绪。

会议共享、会议远控和个人设备远控共用自动换路。IPv6 持续丢包时，原画面继续播放，后台跑完首轮 IPv4 探测。命中后留出媒体预检、ICE 提名和解码时间。若首轮失败，先让 TURN 解码出画面，再接管播放。开场约五秒仍无画面时也会先请求 TURN 起播，初始直连尝试仍可在其首轮窗口内成功接管。

TURN 播放期间仍会自动尝试第 2、3 轮。每轮使用新的 ICE 代次和 NAT 映射，旧画面一直保留到候选连接解码出视频。两轮都失败后保留 TURN 并结束本次后台尝试。双方使用支持 `p2pProbeRound` 的原生引擎时，后两轮沿用各自的探测角色和网卡候选轮换，按 NAT 分类使用 5 秒或 120 秒的冷却。当前播放连接在等待期间断开时，优先恢复当前播放。

整个过程每位观看者最多保留两条媒体连接。播放连接切换后，远控按新会话重新取得授权。握手时支持尝试标识的两端，在 `route-handover` 的 `prepare` 和对应的替代 offer 中携带同一标识，服务端和观看端据此拒绝延迟到达的旧尝试。播放区提示会在后台尝试结束时消失。未协商并行换路的客户端沿用原接续方式。

## 多条直连的质量比较

启用自动选路并协商质量比较能力的会话，仅在当前直连持续丢包、卡顿或延迟升高且冷却结束后评估备用线路。优先检查另一地址族。有新版原生引擎时，IPv4 候选还可以按网卡与 NAT 观察轮换，使用真实被 ICE 选中的跨网路径。IPv6 需要可通过 ICE 交换的公网字面地址。

旧线路继续播放，最多同时保留一个候选。同一观看者的两条媒体连接在重叠时间共享该观看者的码率额度。候选承载相同的实际屏幕媒体，在可比的采样窗口内观察 RTP 丢包、帧率、卡顿、抖动以及可用的 RTT。媒体走 DataChannel 时比较真实接收和解码、渲染计数。连续三个采样窗口获得明确改善才自动切换。地址族和可核对的网卡、对端地址用于辨别线路，仅端口变化不会触发此类切换。候选质量不够、样本不足或比较超时，在原直连可用时继续使用它。

「P2P 连接记录」显示开始比较、保留当前线路或切到更优直连，以及可用的丢包和 RTT 对照。现有生产端口与采样服务适用于这些请求。使用回环测试适配器运行 `personal-punch-media.mjs` 的 `quality-upgrade` 与 `quality-keep` 场景可分别验证改善时切换和候选更差时继续播放。

本地验证可运行 `pnpm exec vitest run apps/api/test/personal-devices.test.ts apps/web/src/meeting/p2p-viewer-controller.test.tsx`。要复现真实 Chromium 视频与远控通道，先按交付说明构建测试专用 UDP 和 TURN 程序，再运行 `node apps/web/e2e/personal-punch-media.mjs <适配器> <TURN> <opening-turn|ipv6-recovery|third-round>`。受控测试使用合成画面和输入接收器，实际键鼠与 Android 设备留给现场验证。[交付说明](2026-12-04-p2p-client-delivery.md)

以下是早期验证用的本地候选，需配套当时的 Web 和 API。现行客户端和线上各服务基线见[发布交接](runbooks/babagan-handoff.md)。已有增强协商部署应核对当前 UDP 地址见证与独立 STUN 配置。

| 候选包 | 安装文件 SHA-256 |
| --- | --- |
| Windows x64 0.1.53，构建序号 54 | `f6491ad8baab645cad7927b5644d4a50312169d43c3f01fcafe89ae7f4f8b5dd` |
| Android 0.1.10，版本码 11，使用现有正式 APK 证书 | `d38fabfc52d89ec37f50f97ce68f69abc4b00fbe030e60c24491d74afb6b83ae` |

启用增强协商须核对 API、Web 与两端宿主均支持对应协议。会议信令沿用参会 Cookie、Origin 检查和共享者锁。API 未配置验证来源时关闭增强协商，旧客户端和普通浏览器可以继续使用标准 ICE。

### 如何判断候选确实更好

[质量比较代码](../apps/web/src/meeting/p2p-direct-quality.ts)按同一接收计数器的增量计算。每秒至少 5 个 NACK、NACK 与实收包之比至少 3%，且有效区间收到至少 20 个包时可形成修复压力证据。FEC 或 RTX 可能掩盖原始丢失。NACK 是反馈消息数，不可直接当作丢包数。连续可比较的窗口、候选独立性和播放进度共同决定是否交接。[双栈换路条件](runbooks/punch-witness-ipv6.md#验证和诊断)

## 生产配置

下例是 API 容器直接承接双栈见证的部署示例。现网使用[独立 IPv6 见证](runbooks/punch-witness-ipv6.md)，杭州只映射 IPv4 UDP 3479。调整 STUN 列表时不要直接覆盖下方所有值，保留实际 TURN 及见证地址。

```dotenv
P2P_PUNCH_WITNESS_URL=stun:turn.babagan.cloud:3479
P2P_PUNCH_WITNESS_PUBLISH=3479:3479
P2P_PUNCH_IPV6=true
P2P_PUNCH_STUN_URLS=stun:turn.babagan.cloud:3478,stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478
```

- `P2P_PUNCH_STUN_URLS` 仅用于增强采样。按顺序填写最多 8 个可用的独立 UDP `stun:host:port` 端点。留空时，采样使用已有的 `P2P_STUN_URLS`。线性步长判定需要至少 3 次独立观察。相同 IP 和端口的多个 DNS 别名只算一个反射端点。会议常规 ICE 始终使用原有 ICE 服务器配置。
- 地址验证服务的域名使用 DNS-only 解析，指向运行 API 的主机。云安全组、主机防火墙、Docker 转发及上游 NAT 均须允许这个 UDP 端口进入。IPv6 使用可达的 AAAA 地址和保留远端源 IPv6 的 UDP 转发。若容器收到代理自身的源地址，该组将无法验证。API 的 HTTP 端口继续只在内部网络监听。
- `P2P_PUNCH_IPV6=true` 在 Linux Docker 的 `edge` bridge 上给 API 分配 IPv6，供原生 IPv6 UDP 转发使用。从 IPv4-only 的既有网络切换时应在维护窗口更新 Compose 网络，确保 Docker 的 IPv6 地址池和包转发可用。单栈 IPv4 部署可省略此项。[Docker IPv6 网络配置](https://docs.docker.com/engine/daemon/ipv6/)
- 如果使用仓库的 `scripts/deploy.sh`，在已有 `network.txt` 中按实际开放的地址族更新云安全组和主机防火墙的两条记录。例如，将 IPv4 两行的 UDP 清单改为 `443,3478,3479,49160-49200,50000-60000`，启用双栈时将 IPv6 两行改为 `3478,3479,49160-49200`。部署脚本从验证服务 URL 读取可选端口。
- 使用现有的发布流程更新 api 和 web。配置检查可以执行 `docker compose --env-file infra/.env.production -f infra/docker-compose.yml config --quiet`。本仓库默认无 Docker 探活会向该端口发送匿名包，因为服务只应答持有有效会话票据的客户端。
- 若 HTTPS/WS 经过 Caddy、负载均衡器或 CDN，使用上述 UDP 回执即可。`X-Forwarded-For`、`CF-Connecting-IP` 和转发链上的地址都不会用作探测目标凭证。没有额外的报头清洗配置。
- 仅当 API 直接接受客户端 TCP 连接时，独立部署可以显式设置 `P2P_PUNCH_DIRECT_SOCKET=true`。此时 STUN 返回的公网地址也可以通过与原始 WebSocket 对端地址精确匹配获得许可。每个 WS 只能证明一个地址；验证另一地址族或不同的 UDP 出口仍需 UDP 回执。标准 Compose 的反向代理部署只启用 UDP 回执。

使用本仓库 Compose 直接部署时，清空验证服务 URL、独立采样 STUN 列表和直连监听选项，按实际 Compose 文件链应用配置并重新创建 API。下一次 WebSocket 欢迎消息会恢复标准协商。清空显式公网端口选项后，默认 Compose 可保留仅 loopback 的临时端口映射，应用后应核对实际监听和 Docker 绑定。

### 已有服务器的受保护更新

使用[现有服务器增量更新入口](04-deployment-and-operations.md#4-已有服务器一键更新)迁移旧 Compose 链时，保留受保护的 `.env.production` 和原 `P2P_STUN_URLS`。该特定迁移路径仅在包含 API 且显式配置见证时生成 IPv4 覆盖，发布端口固定为 IPv4 UDP 3479。全新双栈部署按上节核对 Compose 网络与实际 IPv6 转发。

更新器先核对既有运行环境，再检验候选 Compose 中的两个增强参数和唯一的 IPv4 UDP 端口映射。启动后核验 API 容器的有效环境、Docker 绑定与容器内实际 UDP 监听。`update-pending.json` 和 `release.json` 的 `apiUdpWitness.previous`、`apiUdpWitness.candidate` 分别保留变更前后的值和端口绑定。自动回滚沿用原先的 Compose 文件链、不可变镜像和标准回滚约束，并核对恢复后的增强参数与端口绑定。要撤回这次旧部署迁移，使用发布记录中的原链回滚入口。

## 会话归属和地址证明

共享者对每名观看者发送携带 `generation` 的 offer。双方均声明 `punch:true` 后，服务端签发随机 `sessionId` 与本代共享密钥，并为两端分别签发一次采样用的 UDP 票据。`punch-start` 在 answer 之后送达。角色、房间、源身份均取自授权连接。逐观看者的会话记录在 API 进程的当前房间 registry 中，适用现有单实例信令部署。

原生端从采样套接字发出带 USERNAME 票据的 STUN Binding 请求。见证返回 XOR-MAPPED-ADDRESS 和属性 `0xc061`。杭州 API 在内存中保存按票据和来源端点生成的随机证明。独立 IPv6 见证使用 HMAC，回执绑定票据、实际源 IPv6 和端口。票据约 30 秒有效，每张最多回复 32 次；无有效票据的普通 Binding 不得用于验收 3479。见 [API 验证](../apps/api/src/p2p/punch-witness.ts)、[IPv6 服务](../apps/p2p-transport/cmd/ipv6-witness/main.go)和 [RFC 8489](https://www.rfc-editor.org/rfc/rfc8489.html)。

两端各提交一次采样，服务端验证公网单播 IP、同族样本、反射端点编号、端口及当前参与者状态。原生端可以用公网 IPv6 的实际绑定端口提交 `host:true` 组（`server:-1`），适用于没有独立 srflx 候选的 IPv6 网络。此类组只允许一个端点，用 UDP 回执核验时还须匹配观察到的公网端口。双方都提交后，将同族组和获准的本端组 ID 分别送达对端，以便多网卡设备选中同一组。回执和对方的 UDP 验证票据不会转发。双方没有可验证的同族组或采样超时，服务端发出带会话标识的停止事件。已建立的普通 ICE 链路可继续工作。

若套接字绑定的是 IPv6 ULA（`fc00::/7`），原生端也可用见证服务在该套接字上观察到的公网 IPv6 和端口组成单端点组（`host:true`）。必须携带对应回执，不能用本地 ULA、本地端口或普通 STUN 返回的其他端口替代。探测继续使用原套接字。

UDP 回执只证明该端可在指定公网 IP 收到回复。后续必须完成本代双方认证的探测、原 socket 上的 ICE 完整性检查、候选对选中和实际媒体收发。UDP 回执、新会话密钥与远控授权相互独立。

| 交付检查点 | 对应消息或原因 |
| --- | --- |
| 两端是否协商成功 | 欢迎消息 `punch:true`；offer 与 answer 均声明能力；两端得到相同 `sessionId` |
| 采样保留了哪些组 | `punch-peer` 提供对端同族组以及本端获准组 ID |
| 当前 UDP 出口不能验证 | `no-verified-public-address`，排查 DNS、两端实际源地址、UDP 端口及回执 |
| 缺少同族可达地址 | `no-common-address-family` |
| 30 秒未收齐双方采样 | `samples-timeout` |
| 原会话停止 | `generation-changed`、`peer-left`、`peer-cancelled`、`share-ended` 等 |

本配置用于交付及现场诊断。公网映射行为、运营商设备限流、IPv6 可达性和直连收益由现场设备验证。
