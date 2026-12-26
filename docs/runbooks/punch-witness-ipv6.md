# IPv6 打洞地址验证和质量换路

[当前节点与配置核验](stun-routing.md)区分 3478 地址发现和 3479 地址证明。香港只承接前者。迁移 API 数据卷时，单独保留数据库同目录下的见证配置；恢复 SQLite 文件不会恢复该配置。

## 部署

沿用现有的 IPv4 会议 API 见证端口及 STUN 列表。另用一个双栈 DNS 名，A 指向原 IPv4 见证，AAAA 指向独立 IPv6 见证。两边 UDP 端口相同，当前为 3479。UDP 3478 普通 STUN 继续独立工作。DNS 应返回真实地址，避免经过改变 UDP 源地址的转发。

1. 在 `apps/p2p-transport` 下构建 `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o babagan-witness ./cmd/ipv6-witness`。按目标主机调整架构。把可执行文件安装到 `/usr/local/bin/babagan-witness`，把 [systemd 单元](../../infra/babagan-witness.service) 安装到 `/etc/systemd/system/`。单元仅监听 UDP6，使用 systemd 凭据和动态用户，内存上限为 32 MiB。
2. 两端配置同一个独立随机 32 字节密钥，按 64 个十六进制字符编码。VPS 读取仅 root 可读的 `/etc/babagan-witness/key`。API 在生产模式下从数据库同目录读取 `punch-witness-v6.json`，容器内通常为 `/data/punch-witness-v6.json`，权限 0600，属主为 API 用户。文件包含 `host`（双栈 DNS 名）、`key`（十六进制密钥），可选 `address`（IPv6 专用比较所用的规范化公网地址，无方括号）。将密钥与普通源码、日志、发布包分开保管。迁移时单独备份此文件，数据库快照不包含它。保持两台服务器时钟同步。
3. 在 VPS 执行 `systemctl daemon-reload`、`systemctl enable --now babagan-witness`。用有效短期票据实测外网回包。无票据的普通 Binding 请求会超时。
4. 等会议和远控结束，按[现有更新流程](../04-deployment-and-operations.md)同时更新 API 和 Web。保留原 `P2P_PUNCH_WITNESS_URL` 指向 IPv4 监听端，保留其端口映射。存在 IPv6 配置文件时，API 下发双栈名称。客户端使用现有 64 字符票据和 43 字符回执格式，重新加载网页即可。取消双栈增强时移走该 JSON 文件，在空闲时重启 API，确认恢复 IPv4 见证后可停掉 VPS 验证单元。旧版 API 忽略该文件。

## 验证和诊断

Polo 的独立 IPv4 实例使用同一源码构建的 `/usr/local/bin/babagan-witness-v4` 和 [IPv4 单元](../../infra/babagan-witness-v4.service)，单独监听 IPv4 UDP 3479。杭州 API 的 `punch-witness-v6.json` 可增加 `ipv4Address` 字段，使用该实例的公网 IPv4 字面值。两族共用短期票据，回执按地址族分别签发并绑定实际公网端点。更新前核对 STUN 列表中包含该出口的普通反射服务，更新后以有效票据实测两端。撤回时移除该字段并在空闲时重载 API。

- 签发方为每端每代保留独立、可撤销、有效期 30 秒的票据。Polo 验证程序只处理通过 HMAC 校验的固定格式请求。每个实例每张票据最多回复 32 次，最多同时跟踪 4096 张，过期后清理。API 仍检查授权和会话归属。IPv4 同时支持杭州本地验证和 Polo 独立验证。
- 原生引擎优先向已验证的公网 IPv6 主机端口互探。IPv6 质量比较时同时保留普通 ICE，并把增强探测限定到双方验证通过的 IPv6 主机组。任何一端缺少适用的组，保留普通 ICE 机会。会议 API 日志事件 `screen_punch_samples` 只附带匿名观看连接标识、角色、提交及获准的各地址族组数。用 `screen_share_quality` 对齐实际选中的路径，再核对客户端的 P2P 连接记录。
- 双端协商质量比较后，稳定直连至少 12 秒且连续 3 个窗口出现劣化才发起比较。接收端每秒至少 5 条 NACK、每 100 个收到的包至少 3 条 NACK 也是劣化信号。NACK 计数不等同于丢包数。当前 IPv4 时先比较 IPv6，反向同理。保留原播放，候选需要连续 3 个可比窗口且累计至少 3 秒明显更优。NACK 单项获胜要求原线路处于高重传压力，候选的单位收包请求数至少减半且每千包减少至少 15 条。若码率、帧率、丢包、抖动、缓冲等待、丢帧或延迟明显恶化，拒绝切换。比较结束后冷却 120 秒。失联、解码停滞、手动选择与普通质量比较分别处理。
- 当前 IPv6 劣化且第一次 IPv4 比较未获胜时，如果还能从 SDP、增量 ICE 或原生见证组确认不同的公网 IPv6 地址，继续比较一条 IPv6 线路。会排除一侧的旧地址，仍以选中候选对和实际解码确认是否换路。若原路恢复，取消等待中的原生重试。IPv4 和 IPv6 专用换路分别只下发 IPv4 组和已验证的 IPv6 主机组。初始自动模式仍支持双栈。
- 受控验证可在 Go 模块执行 `go test ./...`。仓库根目录执行 `pnpm test`。浏览器多线路实测参见[会议观看和远控的取舍](../p2p-punch-signaling.md#会议观看和远控的取舍)，运行 `quality-upgrade`、`quality-keep` 和 `quality-delay`，检查可见画面、控制授权、结束记录和原生进程释放。设置 `PUNCH_TRACE=1` 可在本地测试查看每个质量窗口的丢包、缓冲和帧率等指标。测试使用真实本机媒体并注入地址族、丢包和部分 RTT 统计，不代表外网实测。
