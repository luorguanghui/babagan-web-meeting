# 独立 IPv6 VPS 的 STUN 部署与迁移

适用于 Debian 12／13 上具有公网 IPv6 的独立 VPS。以下示例用 `stun-vps.example.com` 和 UDP 3478。有公网 IPv4 时同一主机名可同时提供 IPv4 和 IPv6。VPS 提供标准 STUN Binding，Babagan 主机的 coturn 继续提供 TURN 中继，项目的鉴权 UDP 地址见证仍由已配置的 API 端点提供。

以下示例针对新建独立主机。维护现有节点先看[生产分工](stun-routing.md)。香港使用专用 `babagan-stun6.service`，Polo 使用 `babagan-stun.service` 和 `babagan-witness.service`，不能套用下文默认 `coturn.service` 的停启命令。更换配置中的 IPv6 字面地址还需更新 API 列表，仅改 DNS 不会替换字面地址。

## 1. 从零安装 coturn

先在云安全组保留管理来源的 SSH，暂缓开放 STUN 入站，待配置生效后再放行。在目标机确认绑定地址与网卡的实际配置。示例里的地址均需替换。

~~~bash
ip -br -4 addr show scope global
ip -br -6 addr show scope global
ip -6 route show default
sudo ss -H -lunp 'sport = :3478'

sudo apt-get update
sudo apt-get install -y coturn iproute2 dnsutils
sudo systemctl stop coturn.service
sudo systemctl cat coturn.service
sudo cp -a /etc/turnserver.conf "/etc/turnserver.conf.before-stun.$(date -u +%Y%m%dT%H%M%SZ)"
sudoedit /etc/turnserver.conf
~~~

用下面内容完整替换 `/etc/turnserver.conf`。若公网 IPv4 由供应商一对一 NAT 映射，配置中的 IPv4 写 VPS 网卡上的私网地址，DNS 的 A 记录写公网 IPv4。若 VPS 只有 IPv6，删除 IPv4 的 `listening-ip` 行。IPv6 写网卡已分配、可路由的全局地址，使用裸地址，省略方括号和 `/64` 等前缀长度。 [coturn 配置参考](https://manpages.debian.org/bookworm/coturn/turnserver.1.en.html)

~~~ini
listening-port=3478
listening-ip=192.0.2.40
listening-ip=2001:db8:1234::40

stun-only
no-tcp
no-tls
no-dtls
no-cli
no-rfc5780
no-software-attribute
log-file=stdout
~~~

普通 Binding 默认允许匿名查询。此配置关闭 TURN 分配、TCP/TLS/DTLS 监听、管理 CLI 及 RFC 5780 扩展。在 `stun-only` 模式下无需配置 TURN 账号、证书、中继地址或中继端口范围。保持服务账户能够读取配置文件。 [coturn 官方配置示例](https://github.com/coturn/coturn/blob/4.6.1/examples/etc/turnserver.conf)

~~~bash
# 刚停止过服务，enable --now 会加载已保存的新配置。
sudo systemctl enable --now coturn.service
systemctl is-enabled coturn.service
systemctl is-active coturn.service
sudo journalctl -u coturn.service -n 60 --no-pager
sudo ss -H -lunp 'sport = :3478'
sudo ss -H -ltnp 'sport = :3478'
~~~

正常结果为 `enabled`、`active`，UDP 3478 显示预期的地址，TCP 3478 没有 coturn 监听。后续修改 `turnserver.conf` 后执行 `sudo systemctl restart coturn.service`。若开机日志显示绑定地址尚未到位，检查实际网络服务是否等待公网地址配置完成，再给 `coturn.service` 添加 `After=network-online.target` 和 `Wants=network-online.target` 的 systemd drop-in。 [Debian coturn 文件清单](https://packages.debian.org/trixie/amd64/coturn/filelist)

## 2. 防火墙和 DNS

| 入口 | 规则 |
| --- | --- |
| VPS 公网 IPv6 | 云安全组与主机防火墙允许 UDP 3478，供公网用户使用时来源为 `::/0` |
| VPS 公网 IPv4 | 有公网 IPv4 时允许 UDP 3478，供公网用户使用时来源为 `0.0.0.0/0` |
| SSH | 按运维使用的 IPv4／IPv6 来源限制 TCP 22 |

VPS 的云安全组和主机规则都要生效。保留系统正常的 IPv6 邻居发现与 ICMPv6。以下是独立新 VPS 的 UFW 示例。未安装时先执行 `sudo apt-get install -y ufw`。启用前为每个实际使用的管理来源放行 SSH，并确认供应商控制台可用。

~~~bash
# 确认 /etc/default/ufw 含 IPV6=yes。
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow from '<管理 IP 或 CIDR>' to any port 22 proto tcp
sudo ufw allow proto udp from ::/0 to any port 3478
# 同时提供公网 IPv4 时启用下行：
# sudo ufw allow proto udp from 0.0.0.0/0 to any port 3478
sudo ufw enable
sudo ufw status verbose
~~~

本 VPS 仅为 STUN 对外开放 UDP 3478，现有 HTTPS、TURN TLS、UDP 见证和中继端口的设置留在对应主机。

在 DNS 新增 `stun-vps.example.com` 的 AAAA 指向 VPS 公网 IPv6。有可用公网 IPv4 时同时添加 A 记录。Cloudflare 上同名的 A 和 AAAA 都设为 **DNS only（灰云）**。上线前核对两条记录分别解析到实际可达的公网地址。 [Cloudflare 代理限制](https://developers.cloudflare.com/dns/proxy-status/limitations/)

~~~bash
STUN_HOST=stun-vps.example.com
dig +short A "$STUN_HOST"
dig +short AAAA "$STUN_HOST"
~~~

## 3. 从站外验证 IPv4 和 IPv6

用 VPS 之外的测试机，或分别使用有 IPv4 和 IPv6 出口的两个网络。将下列 IP 换成 DNS 验证得到的**公网**地址。对每个发布的地址分别测试，使用裸 IP 强制命中对应地址族。在尚无探测工具的 Debian 测试机上，`sudo apt-get install -y coturn` 可提供 `turnutils_stunclient`。测试机无需对公网开放 coturn 端口。IPv6-only VPS 只需执行 IPv6 一项。

~~~bash
set -euo pipefail
STUN_IPV4=192.0.2.40
STUN_IPV6=2001:db8:1234::40

timeout 8s turnutils_stunclient -p 3478 "$STUN_IPV4" 2>&1 | grep -F 'UDP reflexive addr'
timeout 8s turnutils_stunclient -p 3478 "$STUN_IPV6" 2>&1 | grep -F 'UDP reflexive addr'
~~~

验收以两条命令实际收到 Binding 响应为准，匹配行应显示测试端被观察到的 UDP 地址及端口。超时先检查测试网络是否有相应地址族的出站连接，再检查云防火墙、VPS 的 UFW 和 `ss` 监听。对 IPv6 可检查测试机的 `ip -6 route get "$STUN_IPV6"`。DNS、Ping 和 TCP 端口检查只能各自说明解析、ICMP 或 TCP 可达性。 [Debian STUN 探测工具说明](https://manpages.debian.org/bookworm/coturn/turnutils_stunclient.1.en.html)

## 4. 接入 Babagan

在**会议服务器**的 `infra/.env.production` 中找到唯一的 `P2P_STUN_URLS=` 行，把新地址追加到原值，保留会继续使用的原地址。IPv6-only 的 VPS 也建议用带 AAAA 的主机名。必须用 IPv6 字面量时，ICE URL 写作 `stun:[2001:db8:1234::40]:3478`。以下两项是不同用途的列表。

| 环境变量 | 用途 |
| --- | --- |
| `P2P_STUN_URLS` | 标准 ICE 的 STUN 列表。逗号分隔，追加 `stun:stun-vps.example.com:3478`。同样用于个人设备远控协商。 |
| `P2P_PUNCH_STUN_URLS` | 可选的增强直连采样覆盖列表。已有显式配置时，按需要把新节点加入原列表，使用 1–8 个各不相同、带端口的 `stun:` UDP 地址。保持现有地址验证来源。未设置覆盖列表时，当前 API 以 `P2P_STUN_URLS` 作为增强直连的采样来源。 |

保留 `P2P_TURN_URLS` 里的真实 TURN 服务，以及现有的 `P2P_PUNCH_WITNESS_URL` 和端口映射。这台 VPS 的普通 STUN 回应不携带 Babagan 的地址见证凭据。Windows 原生 GStreamer 路径只选一个普通 STUN 服务，选择依赖本地网卡、出站地址族和 DNS 结果。配置下发与某条实际媒体路径是否选中该节点，需要分别验证。

首次部署时在启动 API 前填好这些变量。**已运行站点**上，沿用同一个 STUN 域名且仅替换 DNS 地址时，无须重建 API。若更换域名或修改列表，应安排维护窗口，结束会议与个人远控，并在不改变运行镜像的前提下用实际 Compose 文件链重建 API。单纯执行 `restart` 不会读取新的容器环境，`--web-only` 也不处理该变更。通用增量更新器会检查运行环境是否漂移，变更后的环境需要先按实际 Compose 处理。

下面演示仅修改 `P2P_STUN_URLS` 的配置变更。使用默认部署目录，以服务器管理员在 Bash 中执行。当前 Web 容器记录的文件链是生产更新器采用的文件链。编辑前命令会保存受保护的 env 备份，并确认 Compose 解析出的 API 镜像就是当前运行镜像。

~~~bash
sudo bash -s <<'BASH'
set -euo pipefail
umask 077
app=/opt/babagan-web-meeting
api=babagan-meeting-api-1
env_file="$app/infra/.env.production"

exec 9<>/run/lock/babagan-meeting-update.lock
flock -n 9
test ! -e "$app/var/releases/update-pending.json"
test ! -e "$app/var/releases/pending-release.env"
test "$(stat -c %a "$env_file")" = 600
test ! -L "$env_file"
volume=$(docker volume inspect -f '{{.Mountpoint}}' babagan-meeting_api-data)
test "$(sqlite3 -readonly "$volume/meetings.sqlite" "SELECT count(*) FROM meetings WHERE status IN ('created','active','grace');")" = 0

active=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' babagan-meeting-web-1)
test -n "$active"
IFS=, read -r -a files <<< "$active"
compose=(docker compose --env-file "$env_file")
for file in "${files[@]}"; do
  case "$file" in "$app"/*) test -f "$file";; *) exit 1;; esac
  compose+=(-f "$file")
done

running_image=$(docker inspect -f '{{.Image}}' "$api")
check_image() {
  local image_ref
  image_ref=$("${compose[@]}" config --format json | python3 -c 'import json,sys; print(json.load(sys.stdin)["services"]["api"]["image"])')
  test "$(docker image inspect -f '{{.Id}}' "$image_ref")" = "$running_image"
}
check_image
backup=$(mktemp -d "$app/var/stun-env.XXXXXXXX")
install -m 600 "$env_file" "$backup/.env.production"
printf 'Environment backup: %s/.env.production\n' "$backup"
editor "$env_file" </dev/tty >/dev/tty
"${compose[@]}" config -q
check_image
"${compose[@]}" up -d --no-deps --no-build --pull never --force-recreate api
test "$(docker inspect -f '{{.Image}}' "$api")" = "$running_image"
BASH
~~~

若预检发现当前镜像与 Compose 目标镜像不一致，先处理镜像来源再继续。若增强直连的覆盖列表被生产 Compose override 固定为旧值，检查实际渲染结果，按[现有服务器更新流程](../04-deployment-and-operations.md#4-已有服务器一键更新)受控生成包含新配置的候选层。不要手工重写历史发布记录。配置应用失败时，用以上备份恢复 env，再用同一套 Compose 文件和原镜像重建 API。

API 健康后用新的已登录会议会话检查 `GET /api/v1/meetings/<slug>/ice-servers` 的 `iceServers[].urls`。只记录期望的新 STUN 地址是否出现，避免分享响应中的临时 TURN 凭据。用个人设备远控再建一次新会话，并查看实际 ICE 候选对。若启用了增强直连，查看该会话的探测记录。确认某个地址出现在下发列表，只能说明 API 应用了配置。

## 5. 迁移独立 STUN VPS

1. 记录旧机公开的 A、AAAA、TTL、监听地址、云防火墙、主机规则与 coturn 配置。逐条确认旧节点实际提供的地址族。需要缩短 DNS 缓存时，先降低 TTL 并至少等待上一 TTL 窗口。
2. 按第 1–3 节搭好新机，把监听 IP 换成新机的地址。先从站外直接探测新机的 IPv4／IPv6 UDP 3478，确认成功后再改公网 DNS。
3. 优先保留 STUN 域名，把 A 和 AAAA 切向已通过验证的地址，保持 DNS only。新机只有 IPv6 时更新 AAAA 并撤掉旧 A，同时确认会议服务器为 IPv4 客户端保留其他 IPv4 STUN 服务。若改用新域名，按第 4 节调整 Babagan 配置并验证实际下发。
4. 保留旧 VPS 在线至少一个切换前 TTL 窗口。待旧缓存消退后，用新开的会议、共享和远控分别核验。检查旧客户端也能继续获得 TURN 兜底，再退役旧节点。纯 STUN Binding 节点没有需要跨机转移的 TURN 用户库、证书或分配状态。
5. 切换失败时，恢复旧 A、AAAA 和原代理状态，保留仍可达的旧 VPS。若同时修改过 Babagan 的 STUN 列表，按第 4 节恢复配置并重建 API，随后在新会话复验。
