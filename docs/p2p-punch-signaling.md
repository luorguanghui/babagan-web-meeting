# P2P 增强协商与 UDP 地址验证

普通 ICE、增强探测与地址见证分属不同阶段。先看[实际节点与配置切换](runbooks/stun-routing.md)，再按本文核对协议。[客户端与服务端契约](../packages/contracts/src/p2p.ts)是消息字段的共同来源。

## VPN 以及网卡变化

Windows 客户端在可用时选择物理接口，匹配当前拨号连接及地址的 PPPoE 也可使用。原生 ICE 和增强 UDP 分别绑定实际许可的地址。Windows 宿主还为第一方 LiveKit 会议提供按会议授权的本地 TURN/TCP 入口，经物理 IPv4 转发到 RTC 主机的 UDP 媒体端口。它和屏幕的公网 coturn 是两条独立路径。普通浏览器、浏览器编码回退和外部发布仍需检查系统路由。[Windows 网络实现说明](../apps/desktop/windows/README.md)

网卡变化通知也可能来自虚拟网卡。在画面和实际收包持续时保留现有会话，媒体真正失效时再按 ICE 与播放证据恢复。

Web 和 API 配套支持信令重连期间继续播放已验证的媒体路径。会议各端都支持时，意外断线可在 8 秒内用同一参与者授权和同一页的标识重连。短暂离线期间暂停输入，回到会议后由共享者重新确认。退出、撤销和会议结束立即清理。个人设备重连沿用账户与设备校验，并优先在仍可播放的连接上获取新的远控授权。

Windows 采样先给每个地址族的不同网卡各留一次机会，再补充同一网卡的其他地址，每族最多三个。双方只有 IPv4 通过验证时直接探测 IPv4。以下描述仓库当前实现。旧的 Windows 或 Android 原生程序可以配合网页定时，但需要更新原生程序才能使用新的套接字探测策略和原生定时器。

## DCUtR 同步启动

会议和个人设备远控采用 [libp2p DCUtR 的半往返时间同步方式](https://github.com/libp2p/specs/blob/master/relay/DCUtR.md)。本项目用已鉴权的 WebSocket 转发三个控制帧，地址交换沿用见证服务和 `punch-peer`。这套信令只供本项目的两端使用，不提供 libp2p 线协议互通。无需新增服务器端口，也不用先建立 TURN 媒体连接。

1. 共享端在增强 offer 中声明会话级 `a=x-babagan-punch-sync:1`。观看端支持且收到该声明时在 answer 中回应。API 核验双方采样，只有两端均声明能力且有共同 IPv4 组时才随 `punch-peer` 下发 `sync: 1`。纯 IPv6 比较、旧 API 和任何一端未声明能力时，都延续原来的直接启动方式。
2. 双方保留采样套接字。共享端发出 `connect` 并开始单调计时，观看端收到后立即回复 `accept`。API 按角色和次序核对房间或设备会话、代次及探测 ID，每一步只转发一次。帧内不带候选地址、票据或对端指定的延迟。
3. 共享端收到 `accept` 后发出 `sync`，等待所测信令 RTT 的一半。观看端收到 `sync` 立即启动。单次补偿最多 400 毫秒，且不超过本次 1200 毫秒同步窗口的剩余时间。新版 Go 进程在 `samples` 中声明 `probeDelay: 1`，共享端用原来的 `peer` 命令附带本地计算的 `delayMs`，等待期间可准备收包。旧进程由网页延迟发出该命令，后台页面定时精度可能较低。
4. 同步超时后仍用当前已核验的候选启动一次常规探测。取消、退出、换代、信令断开时清理未启动的同步任务。同步不增加 UDP 目标、发包额度、套接字或轮次。已有 TURN 继续播放，仍以媒体预检、ICE 提名和实际解码决定是否切换。

同步点位于每个新探测会话的起点。原生程序在此基础上计算 IPv6 先行时间、IPv4 原端口互探、预测阶段和生日打洞阶段，使一端的新映射与另一端的探测尽量重叠。使用新代次的第 2、3 轮重试会分别重新测时。同一原生会话内部的后续轮次沿用原有计时和冷却。信令往返路径不对称、主线程阻塞和系统调度都会产生残余偏差。

按[本地媒体验证](#本地媒体验证)构建测试专用程序。`p2p-punch-media.mjs` 的 `upgrade` 场景将观看端地址下发推迟 120 毫秒，三次信令转发各延迟 150 毫秒。在同一进程中记录两个原生程序首个 `probe-start` 或 `probe-hit` 事件到达时间，检查偏差和媒体接管。`personal-punch-media.mjs` 的 `third-round` 场景核对新代次同步及控制输入。事件偏差包含进程通信耗时，公网成功率需要独立统计。

### 多出口和同步日志

两端同时在会话级 SDP 声明 `a=x-babagan-punch-paths:1` 后，API 可在原见证参数内下发 `ipv4Url`，并在需要同步时请求 `syncReport`。首次使用各自的物理 UDP 套接字向杭州和 Polo 请求回执。同一源地址出现多个公网 IPv4 时，每组分别提交回执、见证端口和同地址的 STUN 观测。API 核验后只交付获准分组，见证端口与 STUN 一致时可用于判定单样本的稳定性。若只收到部分见证回复，且仍有未证明的 IPv4 组，非等步长出口可换一个套接字重测一次。两台见证实际观察到同一公网地址时只保留一组。

会议日志 `screen_punch_sync` 和个人设备日志 `personal_punch_sync` 按 `punchId` 关联。查看 `ready` 的两端出口数与 IPv4 组合数，核对 `connect`、`accept`、`sync` 转发及双方的 `started`。发起端报告 `rttMs` 和 `delayMs`，两端分别报告从收到对端地址到首个原生探测事件的 `startMs`、轮次和可用冷却值。各端计时起点可能不同。超时可查看 `expired` 的 `awaiting`、客户端 `timeout` 以及取消与转发失败事件。最终结果仍按实际播放线路统计。

## 首轮探测和双端端口受限网络

- 采样使用实际 UDP 套接字，先发见证请求，再按配置顺序向同族 STUN 端点发包。多个端点共用 250 毫秒和 500 毫秒两次等待，第二次只补发缺失的请求。按来源端点和事务 ID 核对回复，按发送顺序判断端口变化。DNS 解析、信令和媒体预检另计。超过 16 组时优先保留有回执的组，并为两族各留位置。
- 双栈首轮先用 1.5 秒轮询不同的 IPv6 套接字和已验证对端，之后给 IPv4 独立计算探测阶段的时间，仍间隔复查 IPv6。IPv6 只尝试交付的端点。IPv4 以稳定组合为主，也穿插检查其他获准组合的原始映射。每轮总长仍为 20 秒。
- 两端映射都稳定时，首秒反复用原套接字互发。只有同一反射器 IP 上的多个端口提供稳定证据时，会延长观察并尝试少量新源端口。两端都呈等步长变化时，先从下一步开始预测。映射不规则的一端遇到稳定端时，1 秒后开始分批建立映射，在对端第 3 秒开始生日探测前尽量备齐；同一批源端口轮询已验证的多个稳定出口。至少四个不同端口都落在同一 1024 端口段时，约四分之一的随机名额用于该段，其余继续分散抽样。
- 共享端收到本会话的认证请求后立即向实际来源回探。共享端收到请求或观看端收到匹配本代随机数的响应后，若尚未进入确认阶段，预留约 120 和 360 毫秒后的两个常规探测时隙复查同一路径。相同的一组复查不会因重复包无限延期。确认期间保留原套接字。命中后仍须完成双向认证、媒体预检、ICE 和解码。
- 对于出现过跳号的端口序列，若最近四个样本同向小幅变化，且最后两步相同，优先尝试最多三个推测值。三步中仅有一步为其他两步的两倍时，也会保留这组推测。它们占用已有生日探测名额，映射分类仍为不规则。单个 STUN 主机的两个端口同时超时不足以提前判定断网。
- 双端支持新代次的第 2、3 轮 IPv4 重试时，若本端仅有一组带回执的 IPv4 映射且没有固定步长，尝试额外绑定一个套接字。新套接字必须拿到单独回执，与至少一个不同 IP 的 STUN 主机观察到相同公网地址及端口，且与原组不同。只提交给 API 验证，只有获准的组可以参与探测。两端各有两组时可交叉检查四种组合。备用端口只用于连接建立，同 IP 换端口不算质量比较中的新线路。

### 如何读懂连续三轮的记录

每一行 `STUN local 5/5, peer 3/3` 只描述当前组合。本机的 5 次有效采样出现了 5 个不同公网端口，对端的 3 次有效采样出现了 3 个不同公网端口。数量相同的两组样本也可能有不同步长。新一轮会用新采样选择策略，同一轮也可能分阶段。收到本机 IPv6 回执后，还要有双方都获准的 IPv6 地址才会互探。

| 模式 | 选择条件与行为 |
| --- | --- |
| `both-linear` | 双方等步长。前 5 秒各自使用 12 个预测名额。先按对端的步长尝试第 1、2、3 步，之后观看端继续第 4、5、6 步，分享端尝试第 5、7、9 步等。这样采样后被其他流量占掉少量端口时，两条序列仍有相交机会。 |
| `mixed-birthday` | 一端等步长而另一端不规则，或双方等步长但前 5 秒没有命中。加入随机探测。 |
| `both-random-birthday` | 当前两组样本均未呈现固定步长。若近期样本有小范围跳号，保留少量局部预测。 |

在后两种模式及 `cone-birthday-send` 下，同一套接字可以使用多个已验证的对端 IPv4 出口时，端口变化的不同出口共用一份猜测额度。每个地址用自己的端口样本，轮流发送。仍保留实测端点互探、每轮 20 秒及原有速率限制。

`round-finished` 表示本轮结束后保留中继。`probe-timeout` 表示窗口结束仍未完成握手，`probe-packet-budget-exhausted` 表示结束时仍达到累计发包上限。旧版 `probe-budget-or-timeout` 无法区分这两项。命中后若媒体预检超时，本机保留 `media-preflight-timeout`，个人设备上报的原因是 `preflight-timeout`。

### 双 NAT3 的判断与验证

各类测速工具的标号可能不同。先核对跨不同反射器 IP 的映射是否一致。即使端口稳定，设备也可能只接收来自刚发过包的对端端口。反过来，如果双方对每个目的地随机分配新端口且严格过滤来源，向某个目的地观察到的映射通常无法直接复用。[RFC 4787 对映射和过滤的定义](https://www.rfc-editor.org/rfc/rfc4787.html)及 [Ford 等人的 UDP 穿透研究](https://www.usenix.org/legacy/events/usenix05/tech/general/full_papers/ford/ford_html/)解释了这两种情况的差异。

生日碰撞在一端映射稳定时更有用，无法保证双端随机映射直连。保留可用 IPv6 和 TURN。可对照 [Tailscale 的生日碰撞分析](https://tailscale.com/blog/how-nat-traversal-works)。本项目在增强握手阶段借鉴了 [RFC 8445 的触发检查](https://www.rfc-editor.org/rfc/rfc8445.html#section-6.1.4.1)，实际 ICE 候选对仍由各端 WebRTC 选中。开源实现可参见 [Pion ICE 的候选检查和提名](https://github.com/pion/ice/blob/master/selection.go)。

在 `apps/p2p-transport` 运行 `go test -count=5 -run 'TestRestrictedPeers|TestUnadvertisedPort|TestFreshIPv4|TestRetryMapping|TestRecentStride' .`，可复测错峰 150 毫秒、首次反向检查丢失、只有双端备用映射可通、回执和端口跳号。端口受限测试在本地模拟稳定映射和双端严格过滤，未覆盖运营商的随机分配策略。

若网络允许应用申请端口映射，可以评估 [PCP MAP](https://www.rfc-editor.org/rfc/rfc6887.html#section-11) 的短期租约。只映射家用路由器不能保证外层运营商 NAT 放行。当前程序没有启用 PCP，也不会自动更改网关配置。

现场对照时，在同一网络、设备、方向和媒体配置下交替运行旧版与新版，区分首次连接和人为重试。以一次观看请求为分母，分别统计首轮直连解码率、所有自动轮次结束前的直连解码率、TURN 保底播放率、无画面比例和首帧等待时间。一次观看内的多轮 `hit` 只能算一次，缺少 `selected` 和媒体进展的命中不能算成功。换路另记前后相同时间窗口的丢包、帧率和缓冲等待。只保留匿名关联标识和必要的数值。

## Windows 接收对端 ICE 检查

如果对端向本机发送检查时使用了与 STUN 观察不同的出口，ICE 可在收到认证检查后动态识别该地址。Windows 防火墙可能在 WebView2 收到检查前拦截首次 UDP 入站，尤其是出站连接用的是另一个对端地址。

Windows 0.1.71 完整安装器提供「允许 Babagan 的 WebRTC UDP 直连」。管理员确认后，服务只为机器级、经签名校验的 Microsoft WebView2 程序放行 UDP `42000–42255`。Babagan 将自己的 WebRTC UDP 套接字限制在这个范围，ICE 仍负责验证发起方和选路。服务随 WebView2 更新维护自己的规则，取消该选项后重新安装服务或卸载服务都会撤销规则。企业防火墙策略和网络条件仍决定直连是否可用，TURN 继续承担回退。


## 个人设备远控

从 Windows 0.1.53 和 Android 0.1.10 起，客户端支持在「我的设备」中使用同一个生日打洞引擎。两端照常登录并绑定设备，控制发起端可以是 Windows 或 Android，受控设备继续要求 Windows、相同账号、已完成本机授权。会话仍由独立的 `/api/v1/personal/signal` 管理。

当前已登录设备通过原有账号 Cookie 和设备密钥获得申请资格。远控双方均支持增强传输，并在当前 ICE 代次声明能力后，服务端为每端发放验证其公网地址的 UDP 回执票据，并签发会话共享探测密钥和两张分别绑定设备角色的原生启动票据。UDP 映射从该代实际使用的 socket 测得，不能用登录时的网络信息代替。原生启动票据一次有效，客户端壳向 `/api/v1/personal/verify-transport` 核对有效会话、角色和打洞 ID，受控端同时检查现有本机采集授权。纯网页和旧客户端仍可按原协议观看或发起远控。

同一个 PeerConnection 承载屏幕和远控。已经播放的 TURN 保持到直接候选完成媒体预检和 ICE 检查。显式选择「强制中继」时仍由 TURN 承载。撤销设备、退出、换网、停止受控或更换连接均按原有生命周期处理，替换 PeerConnection 时回收旧控制授权。控制端可在「WebRTC 统计 → P2P 连接记录」查看同一探测 ID 下的命中、媒体预检、已选候选、解码和远控通道就绪。

会议共享、会议远控和个人设备远控共用自动换路。支持质量比较且画面仍可播放时，走下节的直连比较。旧版 IPv6 高丢包恢复流程先在后台尝试 IPv4，命中后留出媒体预检、ICE 提名和解码时间。若首轮失败，先让 TURN 解码出画面，再接管播放。开场约五秒仍无画面时也会先请求 TURN 起播，初始直连尝试仍可在其首轮窗口内成功接管。

TURN 播放期间仍会自动尝试第 2、3 轮。每轮使用新的 ICE 代次和 NAT 映射，旧画面一直保留到候选连接解码出视频。两轮都失败后保留 TURN 并结束本次后台尝试。新版引擎对线性或不规则映射采用首轮结束后 8 秒、第二轮结束后 15 秒的冷却，其他映射使用 5 秒。旧引擎仍可报告 120 秒。当前播放连接在等待期间断开时，优先恢复当前播放。

整个过程每位观看者最多保留两条媒体连接。播放连接切换后，远控按新会话重新取得授权。握手时支持尝试标识的两端，在 `route-handover` 的 `prepare` 和对应的替代 offer 中携带同一标识，服务端和观看端据此拒绝延迟到达的旧尝试。播放区提示会在后台尝试结束时消失。未协商并行换路的客户端沿用原接续方式。

## 多条直连的质量比较

启用自动选路并协商质量比较能力的会话，仅在当前直连持续丢包、卡顿或延迟升高且冷却结束后评估备用线路。优先检查另一地址族。当前为 IPv6，IPv4 没有胜出且劣化持续时，若本代 SDP、增量 ICE 或已验证的原生 IPv6 主机组提供不同地址，再比较一条 IPv6 路径。候选只排除一侧旧地址，优先变更远端，其次本端。浏览器实际选路仍以 ICE 统计为准。支持原生轮次时，后续还可按网卡与 NAT 观察轮换 IPv4，保留原冷却时间，开始前复查近期劣化证据。

旧线路继续播放，最多同时保留一个候选。同一观看者的两条媒体连接在重叠时间共享该观看者的码率额度。两条线路按同一种观看或远控模式调节播放缓冲，各自保留修复记录。后台连接不接管远控授权。比较使用实际屏幕媒体的 RTP 丢包、帧率、卡顿、抖动以及可用的 RTT。媒体走 DataChannel 时比较真实接收和解码、渲染计数。连续至少三个采样窗口获得明确改善才按质量切换。地址族和可核对的网卡、对端地址用于辨别线路，仅端口变化不会触发此类切换。候选质量不够、样本不足或比较超时，在原直连可用时继续使用它。

### 会议观看和远控的取舍

以当前播放连接的远控授权状态判断模式。进入或退出实际控制后重新累计比较窗口，等待授权时按观看处理。以下为当前代码的初始参数，可用实际丢包和画面时延复核。

| 条件 | 会议观看 `meeting` | 已授权远控 `control` |
| --- | --- | --- |
| 仅因 RTT 劣化触发比较 | 超过 180 毫秒 | 超过 100 毫秒 |
| 丢包改善但时延上升 | RTT 与接收缓冲等待各自在 180 毫秒以内时允许比较。超出预算的指标不可进一步上升 | 取 ICE 与 RTCP 中较大的 RTT 增量，加上缓冲等待增量。只计正增量，合计最多 10 毫秒。缺少可比 RTT 就保留原路 |
| 仅因延迟改善胜出 | 原 RTT 已超出预算，且有新测量值，至少降低 20 毫秒和 20% | 需要新测量值，至少降低 20 毫秒和 20%，丢包率和丢帧率均不可增加 |

RTT 是网络往返时延。上述增量用于筛选线路，实际操作到画面呈现的延迟还取决于采集、编码、解码和显示。原路断开或停止解码时，仍走故障恢复流程。

「P2P 连接记录」显示模式、质量判断和可用的丢包及 RTT 对照。`worse` 会附带首先未通过的指标，如 `buffer` 表示缓冲等待、`delay` 表示合计增量超出远控预算、`fps` 表示帧率下降。用回环测试适配器运行 `personal-punch-media.mjs` 的 `quality-upgrade`、`quality-keep` 和 `quality-delay`，分别验证改善时切换、候选丢包更高时保留，以及丢包从 10% 降至 5% 但 RTT 从 50 增至 85 毫秒时保留。

版本和配置以[发布交接](runbooks/babagan-handoff.md#接手基线)与当前部署清单为准。回归场景见[本地媒体验证](#本地媒体验证)。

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
| 两端是否完成同步 | 查看 P2P 连接记录中的 `probing`。共享端有 `DCUtR RTT` 和补偿毫秒数，观看端有 `DCUtR sync`，`DCUtR timeout` 表示已回到原探测流程。这里的 RTT 不能当作直连媒体延迟 |
| 当前 UDP 出口不能验证 | `no-verified-public-address`，排查 DNS、两端实际源地址、UDP 端口及回执 |
| 缺少同族可达地址 | `no-common-address-family` |
| 30 秒未收齐双方采样 | `samples-timeout` |
| 原会话停止 | `generation-changed`、`peer-left`、`peer-cancelled`、`share-ended` 等 |

本配置用于交付及现场诊断。公网映射行为、运营商设备限流、IPv6 可达性和直连收益由现场设备验证。

## 本地媒体验证

在仓库根目录使用 PowerShell 7、项目指定的 Node 和 pnpm、Go 1.23 或更新版本。先安装锁定依赖，确认本机有可用的私有 IPv4 接口和测试用 Chromium。普通回归先运行以下两条命令。

```powershell
pnpm --filter @meeting/contracts build
pnpm exec vitest run apps/api/test/personal-devices.test.ts apps/web/src/meeting/p2p-viewer-controller.test.tsx
```

需要验证真实浏览器媒体时再构建本地测试程序。带 `babagan_loopback_fixture` 标签的二进制仅供测试，正式客户端使用各平台打包脚本。

```powershell
$goTool = if ($env:BABAGAN_GO) { $env:BABAGAN_GO } else { (Get-Command go.exe).Source }
$fixtureDir = Join-Path $PWD 'output/p2p-transport'
New-Item -ItemType Directory -Force -Path $fixtureDir | Out-Null
$adapter = Join-Path $fixtureDir 'punch-fixture.exe'
$turn = Join-Path $fixtureDir 'turn-fixture.exe'
Push-Location apps/p2p-transport
try {
  & $goTool test -count=1 ./...
  if ($LASTEXITCODE) { throw 'Go tests failed' }
  & $goTool vet ./...
  if ($LASTEXITCODE) { throw 'Go vet failed' }
  & $goTool build -tags babagan_loopback_fixture -o $adapter .
  if ($LASTEXITCODE) { throw 'Adapter build failed' }
  & $goTool build -tags babagan_loopback_fixture -o $turn ./testfixture/turn
  if ($LASTEXITCODE) { throw 'TURN fixture build failed' }
} finally { Pop-Location }

node apps/web/e2e/p2p-punch-media.mjs $adapter upgrade $turn
node apps/web/e2e/personal-punch-media.mjs $adapter $turn third-round
```

[会内共享](../apps/web/e2e/p2p-punch-media.mjs)把场景名放在两个程序路径之间，还可选 `direct`、`fallback`、`ice-timeout` 和 `media-blackhole`。[个人设备](../apps/web/e2e/personal-punch-media.mjs)把场景名放在最后，覆盖起播、恢复及质量切换。逐项核对退出码。合成媒体和输入接收器只验证本地链路，公网可达性、实际键鼠与 Android 表现另做实机验收。
