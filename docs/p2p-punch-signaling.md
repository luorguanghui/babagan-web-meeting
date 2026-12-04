# P2P 增强协商与 UDP 地址验证

服务器与新客户端应同时更新。使用现有会议 WebSocket、参会 cookie、Origin 检查和共享者锁。API 默认关闭增强协商。旧版客户端和普通浏览器可以继续在同一房间使用标准 ICE。

## 生产配置

在 `infra/.env.production` 中填写本部署的实际地址。下例采用独立的 UDP 3479 端口，验证服务运行在 API 进程内。保留项目已有的 `P2P_TURN_*` 和 `TURN_EXTERNAL_IP` 配置。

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

使用本仓库 Compose 直接部署时，清空验证服务 URL、独立采样 STUN 列表和直连监听选项并重启 API 后，下一次 WebSocket 欢迎消息会恢复原有协商。清空 Compose 中的发布端口选项可一并撤销该固定公网 UDP 端口的映射。

### 已有服务器的受保护更新

使用 `scripts/update-release.py` 更新旧版 Compose 部署时，在原受保护的 `.env.production` 设置上面的 `P2P_PUNCH_WITNESS_URL`、`P2P_PUNCH_WITNESS_PUBLISH` 和可选的 `P2P_PUNCH_STUN_URLS`，保留原 `P2P_STUN_URLS`。该更新方式将 API 的 IPv4 发布固定为 `0.0.0.0:3479:3479/udp`，支持已有生产主机的 IPv4 网络。它沿用当前容器的 Compose 文件链，只在同时更新 API 且明确启用时生成此覆盖。全新的 Compose 双栈部署可按上节设置网络。

更新器先核对既有运行环境，再检验候选 Compose 中的两个增强参数和唯一的 IPv4 UDP 端口映射。启动后核验 API 容器的有效环境、Docker 绑定与容器内实际 UDP 监听。`pending.json` 和 `release.json` 的 `apiUdpWitness.previous`、`apiUdpWitness.candidate` 分别保留变更前后的值和端口绑定。自动回滚沿用原先的 Compose 文件链、不可变镜像和标准回滚约束，并核对恢复后的增强参数与端口绑定。要撤回这次旧部署迁移，使用发布记录中的原链回滚入口。

## 会话归属和地址证明

共享者对每名观看者发送携带 `generation` 的 offer。双方均声明 `punch:true` 后，服务端签发随机 `sessionId` 与本代共享密钥，并为两端分别签发一次采样用的 UDP 票据。`punch-start` 在 answer 之后送达。角色、房间、源身份均取自授权连接。逐观看者的会话记录在 API 进程的当前房间 registry 中，适用现有单实例信令部署。

原生端使用采样 socket 向独立 UDP 验证服务发 STUN Binding Request，在 USERNAME 中携带票据。验证服务向实际来源返回 XOR-MAPPED-ADDRESS 和绑定该票据与源 IP 的随机回执（属性 `0xc061`）。每张票最多产生 32 个回复，30 秒后失效。其余不具备票据的探测请求不产生回复。STUN 报文中的地址编码和事务匹配遵循标准格式。[RFC 8489](https://www.rfc-editor.org/rfc/rfc8489.html)

两端各提交一次采样，服务端验证公网单播 IP、同族样本、反射端点编号、端口及当前参与者状态。原生端可以用公网 IPv6 的实际绑定端口提交 `host:true` 组（`server:-1`），适用于没有独立 srflx 候选的 IPv6 网络。此类组只允许一个端点，用 UDP 回执核验时还须匹配观察到的公网端口。双方都提交后，将同族组和获准的本端组 ID 分别送达对端，以便多网卡设备选中同一组。回执和对方的 UDP 验证票据不会转发。双方没有可验证的同族组或采样超时，服务端发出带会话标识的停止事件。已建立的普通 ICE 链路可继续工作。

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
