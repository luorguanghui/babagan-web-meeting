# 迁移 Babagan 到新主机

适用于保留生产域名、账号、设备和客户端更新渠道的跨主机迁移。全新站点从[首次部署](../04-deployment-and-operations.md#3-从零部署-debian-12--debian-13)开始。只更新同一主机上的应用时使用[增量更新](../04-deployment-and-operations.md#4-已有服务器一键更新)。

## 迁移前盘点与演练

| 内容 | 源站取材与目标站处理 |
| --- | --- |
| 源码与运行基线 | 记录 `current-update.json` 中分别运行的 Web 和 API 提交、实际容器镜像、Compose 文件顺序。只有完整部署记录时读取 `current-release.env`。选择已审查、包含源站当前 Web 与 API 提交的 Git 版本，在目标站建立自己的发布记录。 |
| SQLite | 从 `babagan-meeting_api-data` 取 `meetings.sqlite` 的一致备份与 `.sha256`。账号、邀请、设备注册和会议记录随数据库迁移。已开始的会议与远控会话须结束后重建。 |
| 生产配置 | 通过受限渠道传递 `infra/.env.production`、实际 Compose override、防火墙与 DNS 记录。保留需要延续的凭据，替换新主机的 LiveKit 公网 IP、TURN 公网及中继地址。确认 Cloudflare SFU/MoQ 网关或 API 权限、STUN 列表和 UDP 地址见证配置。 |
| IPv6 地址见证 | `punch-witness-v6.json` 与 SQLite 分开保管。受限传输到目标 API 数据目录，保持 API 用户可读、权限 0600，核对独立见证的密钥配对与时钟。迁移杭州时另核对双栈见证域名的 A，保留仍指向 Polo 的 AAAA。详见[见证手册](punch-witness-ipv6.md) |
| 香港 STUN | 保留原高级 IPv6 节点时复测 UDP 3478。换机时核对新前缀、系统启动器、标签、防火墙以及普通和增强两份字面地址。[节点分工](stun-routing.md) |
| 独立 STUN VPS | 保留节点时继续使用原 STUN 名称和地址。节点也换机时，先用新公网 IPv4／IPv6 地址验证 UDP Binding，再按[独立 STUN VPS 迁移手册](standalone-stun-vps.md#5-迁移独立-stun-vps)切换 DNS 和复验。 |
| 客户端下载 | 备份实际挂载到 `/srv/downloads` 的整个目录，包含 `clients/`、`runtime/` 和原生共享组件。保留稳定渠道、旧客户端仍使用的渠道及各自引用的制品。现行发布状态有 pending 时先恢复事务。 |
| 证书与定时任务 | 记录实际 Caddy 证书签发方式、coturn 读取权限及 TURN 续期同步任务。目标主机重新签发证书，或通过受限备份流程迁移 ACME 状态。重新核对 Docker 内部网桥到 7880/TCP 的防火墙规则。 |
| 客户端签名 | Windows 更新签名私钥、Android 更新签名私钥和 APK 安装签名密钥保存在发布机。迁移源站只需原签名制品和公钥。若同时更换发布机，从受限备份恢复原签名身份，并先离线验签。 |

在源站以只读方式找到实际下载来源与 Compose 文件链，只记录路径，不导出容器环境变量。

~~~bash
web_id=$(sudo docker ps -q --filter label=com.docker.compose.project=babagan-meeting \
  --filter label=com.docker.compose.service=web)
test -n "$web_id"
sudo docker inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$web_id"
sudo docker inspect -f '{{range .Mounts}}{{if eq .Destination "/srv/downloads"}}{{.Source}} -> {{.Destination}} (rw={{.RW}}){{end}}{{end}}' "$web_id"
~~~

外置下载目录缺失的旧站点，先按[下载目录种子步骤](client-releases.md#首次启用持久下载目录)从运行中的容器导出整棵目录。使用双方受保护的传输路径，给归档计算 SHA-256，在目标站核对后解包。保留源站原始备份、下载和回滚记录。下载目录跨机复制应安排在没有客户端发布事务的窗口。

正式切换前，在目标主机受保护目录通过 `scripts/restore.sh` 恢复一次预演备份，核对数据完整性和目标版本 SQL 迁移。预演库使用独立目录。检查 Compose 的 `172.30.0.0/16`、`172.31.0.0/16` 网段是否与现有网络冲突。按[共同准备](../04-deployment-and-operations.md#2-共同准备)准备证据、固定镜像、DNS 和端口。如果外部网络暂时无法访问 GitHub，预先准备经校验的源码归档。

## 切换与恢复

1. 选择停机窗口，提前记录三条业务 DNS 的原 A、AAAA、代理状态和 TTL。等待会议、分享和远控结束。源站通过实际 Compose 文件链停止 API，防止旧 DNS 缓存继续写入旧库。从停写开始到最终数据库恢复和站外验收结束，两站都维持维护状态，避免用户写入。提前确认访问控制允许 ACME 与获准的部署冒烟，冒烟仅使用可清理的临时会议。
2. 在源站以实际 Docker 卷路径备份最终数据库。备份后的 SQLite 文件及其同名 `.sha256` 一起传输，并在源站另存。保留源站完整状态供回退。

~~~bash
APP_DIR=/opt/babagan-web-meeting
volume=$(sudo docker volume inspect -f '{{.Mountpoint}}' babagan-meeting_api-data)
sudo bash "$APP_DIR/scripts/backup.sh" "$volume/meetings.sqlite" "$APP_DIR/var/migration-backups" 7
~~~

3. 在新站按[证书准备](../04-deployment-and-operations.md#34-caddy-证书和-coturn-权限)预启动 Caddy。将 `meet`、`rtc`、`turn` 的 A 记录切到目标 IPv4，保持 DNS only。确认源站 API 已停写，目标站对用户仍处于维护状态。待三条记录解析到目标、Caddy 取得证书并完成 TURN 证书权限设置后，在维护状态执行[空库首次发布](../04-deployment-and-operations.md#35-证据token-和首次发布)，取得目标站的有效发布记录。若目标没有 IPv6，移除指向旧机的相关 AAAA；有 IPv6 时同步检查 AAAA、新主机路由、防火墙和证书端点。Cloudflare Worker 域名、SFU/MoQ 及独立 STUN 如不随主机迁移则继续使用原配置。
4. 使用以下命令在新站离线恢复。先用 `restore.sh` 生成校验后的独立文件，再从目标站的**空库基线**恢复。示例使用默认部署路径及首次部署生成的 `OVERRIDE_FILE`。如已附加其他覆盖项，应以实际运行的完整 Compose 文件链操作。参数路径来自该目标主机刚生成的文件，不把旧站的发布记录用于目标站。

~~~bash
set -euo pipefail
APP_DIR=/opt/babagan-web-meeting
BACKUP_DB='<在新站收到的 meetings-UTC.sqlite 完整路径>'
RESTORE_DIR="$APP_DIR/var/restore-migration"
sudo bash "$APP_DIR/scripts/restore.sh" "$BACKUP_DB" "$RESTORE_DIR"
RESTORED_DB='<上一步 Verified restore created 打印的完整路径>'
test "$(sudo sqlite3 -readonly "$RESTORED_DB" 'PRAGMA integrity_check;')" = ok

record="$APP_DIR/var/releases/current-release.env"
override=$(sudo sed -n 's/^OVERRIDE_FILE=//p' "$record")
sudo test -f "$override"
compose=(sudo docker compose --env-file "$APP_DIR/infra/.env.production"
  -f "$APP_DIR/infra/docker-compose.yml" -f "$override")
volume=$(sudo docker volume inspect -f '{{.Mountpoint}}' babagan-meeting_api-data)
db="$volume/meetings.sqlite"
sudo test -f "$db"

"${compose[@]}" stop api
test -z "$( "${compose[@]}" ps -q --status running api )"
test -z "$(sudo docker ps -q --filter volume=babagan-meeting_api-data)"
sudo bash "$APP_DIR/scripts/backup.sh" "$db" "$APP_DIR/var/pre-migration-backups" 7
case "$RESTORED_DB" in *"'"*) echo "Unsupported restore path" >&2; exit 1;; esac
sudo sqlite3 "$db" ".restore '$RESTORED_DB'"
test "$(sudo sqlite3 -readonly "$db" 'PRAGMA integrity_check;')" = ok
"${compose[@]}" up -d --no-deps --no-build api
~~~

恢复后等待 API 健康。启动时会运行目标版本的 SQL 迁移。失败时保持维护状态，保留最终源站备份、目标空库备份和日志。数据库文件的读写权限应与新站 API 容器的用户一致，默认 `10001:10001`。

5. 在新站恢复整棵下载目录，再按照[只读挂载流程](client-releases.md#首次启用持久下载目录)附加 `client-downloads.override.yml`。目标路径应使用有权限的真实目录，保留目标已存在的有效文件。检查 `/srv/downloads` 为只读，独立 Windows、Android 及旧稳定清单验签通过，主页目录及各清单引用的下载可取得。签名制品跨主机迁移时按原字节复制，无需生成新版本或序号。
6. 从迁移备份启动的新站应成为唯一接收用户写入的站点。完成以下站外验收后再开放业务，并记录首次开放写入的 UTC 时间。启用 TURN TLS 时核对证书续期同步任务，只有目标站通过验收后才安排退役源站。

## 验收与失败回退

- `/health/live`、`/health/ready` 返回 200，五个服务均健康。使用目标站的发布记录核对实际 Web/API 提交和镜像。
- 从站外测试登录、账号与已登记设备、创建及加入会议、LiveKit 语音、屏幕共享与电脑声音。检查一次直连和一次 TURN 中继，启用 IPv6、UDP 地址见证、SFU 或 MoQ 时分别验证实际选路。仅做 HTTPS 健康检查不足以验收 UDP 媒体。
- Windows、Android 各跑一次检查更新，下载清单与原签名渠道一致，检查 `/.well-known/assetlinks.json` 与 APK 签名证书匹配。用已授权设备验证个人远控、键盘、剪贴板、文件落盘与停止远控。
- 目标尚未接收用户写入时，可停止目标 API、恢复源站 API 并回退三条 DNS 的原记录。目标已接收写入时，先停止两端写入并分别做校验备份，决定权威数据库及复原步骤再切回。DNS 请求仍可能在 TTL 内抵达两端，避免让两套数据库并行对外写入。单站镜像回滚和数据库恢复的细节见[回滚与恢复](../04-deployment-and-operations.md#6-回滚备份与恢复)。
