# 会议 STUN、地址见证与中继排查

**生产配置已于 2026-12-17 00:00:34（香港时间）生效并通过验收。** 普通 ICE 与增强打洞列表均为 IPv4 优先杭州、IPv6 先香港后 Polo。排障时分别核对客户端收到的列表、通过验证的地址和选中的媒体路径。[上线凭据](babagan-handoff.md#stun-配置切换)

## 节点分工

| 节点 | 地址族与端口 | 用途 |
| --- | --- | --- |
| 杭州会议主机 | IPv4 UDP 3478，另有 3480、3481 | 3478 为普通 STUN 首选及 coturn 入口，后两个端口供增强打洞采样 |
| 香港 Google Cloud | 高级 IPv6 UDP 3478 | IPv6 首选，仅提供 STUN Binding。原有标准 IPv4 业务不变 |
| Polo VPS | IPv6 与 IPv4 UDP 3478，IPv4 UDP 3479 | 双栈反射端点。自 2026-12-27 起还提供第二个独立 IPv4 地址见证，配套 Windows 0.1.103、Android 0.1.26 和新版 Web/API |
| 杭州 API 和 Polo | `stun-dual.babagan.cloud` UDP 3479 | A 指向杭州，AAAA 指向 Polo。分地址族验证带短期票据的地址证明 |
| 杭州 coturn / LiveKit | 独立的 TURN 监听和中继范围 | coturn 提供屏幕 P2P 中继。LiveKit 提供语音与显式订阅的屏幕路径，见[端口表](../02-technical-architecture.md#3-网络与-dns) |

香港没有运行 3479 见证。不要把 `stun-dual` 的 AAAA 改成香港地址来调整普通 STUN 优先级。否则使用旧双栈域名的 IPv6 验证会被发到未部署见证的节点。

## 从配置到媒体

1. **普通 ICE**。Compose 在 `P2P_STUN_URLS` 前加入杭州公网 IPv4 的数字端点。[configuredStunUrls](../../apps/api/src/services/turn-credentials.ts) 再从 UDP TURN 派生 STUN 并按首次出现去重。会议通过 `GET /api/v1/meetings/:slug/ice-servers` 领取。个人设备也使用此配置来源。
2. **增强采样**。`P2P_PUNCH_STUN_URLS` 显式设置时独立生效，支持 1 至 8 个不同的 UDP 端点，必须同时有可用验证来源。未配置时回用普通列表。当前源码的 [Go 进程](../../apps/p2p-transport/gather.go)按网卡并行，在每个本地地址上先发送见证请求，再依次发送同族 STUN 请求。普通反射器按实际地址和端口去重。未答复的节点共用重试窗口，乱序应答按发送顺序还原。一个节点成功后仍可能继续采样，备用服务器看到流量属于预期。
3. **验证**。`punch-start` 给双方的票据不同。API 只交付双方均获准的地址族。公网 IPv6 主机组还需核实实际绑定端口。见[独立 IPv6 见证](punch-witness-ipv6.md)和[信令协议](../p2p-punch-signaling.md#会话归属和地址证明)。
4. **选路**。Windows 0.1.100 的原生 GStreamer 每个连接配置一个主 STUN URI，优先匹配可用出口和本地地址族。覆盖相同时通常选 IPv4。如果物理网卡有 IPv6 网关，且可用 IPv6 地址全是 ULA（`fc00::/7`），则优先选 IPv6 STUN。增强协商独立采样。最终路径以实际选中的媒体候选对为准。

### Windows 0.1.101 双栈采集与个人远控诊断

双栈出口的主 STUN URI 只覆盖一个地址族时，Windows 收发端从已下发的 STUN 列表中为另一地址族选择一个可用端点，在同一个 ICE 会话的实际媒体套接字上并行采集。双栈域名已覆盖两族时不重复添加。强制中继不会启用额外采集。此功能需要配套的 `sender.py` 和 `nice-10.dll`。

Web 和 API 协商 `ipv6-status=1` 后，可对照 `personal_remote_diagnostics` 中两端的 `punch[].ipv6Status` 与 `personal_punch_samples`。状态只记录采样阶段，不含 IP、端口和回执内容。旧版、仅 IPv4 重试以及普通 ICE 在采样前直连时可能没有此字段。

| 采样状态 | 下一步 |
| --- | --- |
| `no-source` / `bind-failed` | 核对该设备上实际可选的 IPv6 源地址和网卡绑定 |
| `no-server` / `no-sample` | 分别核对 IPv6 节点解析和 UDP 采样响应 |
| `no-witness` / `no-receipt` | 核对见证 AAAA、UDP 3479 和映射端口 |
| `receipt` | 继续核对 API 验证结果和双方共同地址族。收到回执不代表媒体已经直连 |

普通直连事件 `direct` 在能确认远端地址时记录 `family`。增强探测的 `round` 只说明尝试过该族，需再看选中和收发证据。

## 配置变更

规划新列表时，建议在前几项放入两个由己方维护、位于不同公网 IPv4 的可用反射器。保留同一 IP 不同端口有助于观察端口相关性，但这几项不能替代不同 IP 的观测。线性步长至少需三次有效采样。个人设备远控的普通 ICE 重试在发现多个额外公网出口时优先轮换不同出口对应的已配置 STUN，再试同出口其他端点。未经验证的公网地址不会作为增强探测目标。

当前普通 ICE 按顺序返回杭州域名、杭州 IPv4 数字地址、香港 IPv6 和 Polo IPv6。增强采样前 3 项为杭州 IPv4 的 UDP 3478、3480 和 3481，第 4、5 项分别为香港和 Polo 的 IPv6，其后保留 Google、Cloudflare 和 Polo IPv4。普通列表已将两条 IPv6 地址分开列出，原双栈域名继续用于 3479 见证。以下使用文档示例地址，**不可直接部署**。替换为已验证的端点，保留既有 TURN 与见证凭据。

~~~dotenv
P2P_STUN_URLS=stun:turn.example.com:3478,stun:[2001:db8:1::1]:3478,stun:[2001:db8:2::1]:3478
P2P_PUNCH_STUN_URLS=stun:192.0.2.1:3478,stun:192.0.2.1:3480,stun:192.0.2.1:3481,stun:[2001:db8:1::1]:3478,stun:[2001:db8:2::1]:3478,stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478,stun:192.0.2.2:3478
~~~

示例中 `192.0.2.1` 代表杭州，`2001:db8:1::1` 代表香港，其余示例地址对应 Polo。发布时先核对两份列表在当前 Compose 链中的最后赋值。历史 override 可能固定增强列表。仅修改 env 再重启容器不会更新已创建的环境。使用新覆盖层时保留旧层，保证下次更新器能从 Web 容器的 `com.docker.compose.project.config_files` 找到完整链。重建 API 会断开信令，先确认无开放、活动或保留中的会议，并核对个人远控。按[配置迁移手册](standalone-stun-vps.md#4-接入-babagan)备份并检查回退条件。

## 香港节点

- 主机的原网卡保留标准 IPv4，香港子网增加高级外部 IPv6。该次网络转换已经完成。自动模式 VPC 转自定义后不能转回，其他区域既有子网保留。不要重复执行转换步骤。详见 [Google Cloud 子网配置](https://docs.cloud.google.com/vpc/docs/create-modify-vpc-networks)。
- Debian 官方 coturn 由专用 `babagan-stun6.service` 启动，默认 `coturn.service` 停用。启动器 `/usr/local/libexec/babagan-stun6` 从 `ens4` 选择预期前缀下可用的公网 IPv6，服务只绑定该地址的 UDP 3478。专用运行目录放置临时数据库。未提供 TURN、TCP、TLS 或管理入口。
- 专用实例标签 `babagan-hk-stun6-only` 对应的 `babagan-hk-stun6-only-binding` 规则只允许公网 IPv6 UDP 3478；`babagan-hk-stun6-only-egress` 阻止该机主动发起新的 IPv6 连接，已允许请求的响应由[有状态防火墙](https://docs.cloud.google.com/firewall/docs/firewalls)放行。外网 Ping 测试规则已删除，不能用 Ping 超时判定服务离线。该限制也适用于其他应用的主动 IPv6 联网。IPv4 业务保持原配置。
- 重建网卡、地址变化或迁移后，复核前缀、启动器、套接字及两份列表中的 IPv6 字面地址。公网 IPv6 地址和网络流量分开计费，查询响应仍计出站流量。监测请求量和[实际账单](https://cloud.google.com/vpc/network-pricing)，不要假定有长期免费额度。

在香港主机上可用下列只读命令核查服务。

~~~bash
ip -6 -o addr show dev ens4 scope global
ip -6 route show default
systemctl show babagan-stun6 -p ActiveState -p SubState -p UnitFileState -p NRestarts
sudo ss -H -lunp 'sport = :3478'
sudo journalctl -u babagan-stun6 --since '1 hour ago' -p warning --no-pager
~~~

## 发布验收与排障

| 现象 | 下一项核验 |
| --- | --- |
| API 启动出现 `punch_witness_partial_bind` | 查看 `local.ipv4`、`local.ipv6` 和 `remoteIpv6Configured`，核查实际使用的地址族是否绑定成功。外置 IPv6 见证时另验远端，单栈部署只需检查所需一族。绑定成功仍需站外验证端口映射与回包 |
| 两端都有采样，偶尔要重试 | 分别核对同一代次的 `round`、`hit`、`qualified`、`selected`、`media`。端口数为 1 只说明观察值相同。若只收到同一主机多个端口的回复，复查其他 IP 的反射器。若已命中但未通过预检，检查 1200 字节双向传输 |
| TURN 回退偶发分配失败 | 核对 [coturn 配置](../../infra/coturn/turnserver.conf)的 UDP 49160–49200 共 41 个端口与并发分配数。每个中继 IP 的可用端口和用户额度都可能先于总配额耗尽。扩容时同步调整安全组和主机防火墙，并验证 UDP、TCP、TLS 入口 |
| `/health/ready` 成功，仍无法直连 | 从站外按地址族发 [STUN Binding](standalone-stun-vps.md#3-从站外验证-ipv4-和-ipv6)，检查事务和映射地址。再确认是否实际收到 TURN 候选 |
| 香港服务正常，客户端仍未看到 | 检查当前 Compose 末层、API 生效环境、已认证的 ICE 响应及新会话的 `punch-start`。旧连接不会因列表变化自动迁移 |
| 收到香港和 Polo 的 3478 响应，但没有增强 IPv6 组 | 核对两端 `screen_punch_samples` 的 `submitted` 和 `verified`、3479 的 AAAA、票据时钟与密钥配对。任一端没有获准的 IPv6 组就不能通过增强协商交付该族 |
| VPS 本机正常，外网时好时坏 | 从第二个网络复测。仅对本次测试事务比对请求、服务端回包与客户端实收，不采集其他用户流量。逐段定位，不能直接等同为视频 RTP 丢包 |
| 已有直连但仍有卡顿 | 关联 `viewerLinkKey`，查看选中候选、RTP 丢包与修复、解码和呈现。更换 STUN 不会把现有直连媒体改经该服务器转发 |

在杭州主机核对普通列表和增强列表时只读取以下字段。不要复制整个容器环境、完整 ICE 响应或会话票据。

~~~bash
docker exec babagan-meeting-api-1 printenv P2P_STUN_URLS P2P_PUNCH_STUN_URLS P2P_PUNCH_WITNESS_URL
docker inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' babagan-meeting-web-1
~~~

[本轮测量及验证边界](../acceptance/stun-routing-2026-12-16.md) · [当前部署记录](babagan-handoff.md#stun-配置切换)
