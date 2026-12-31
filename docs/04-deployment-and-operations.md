# 部署与运维

| 场景 | 操作入口 |
| --- | --- |
| 全新的 Debian 12 / 13 主机 | [从零部署](#3-从零部署-debian-12--debian-13)，使用 `deploy.sh --bootstrap-empty` |
| 保留账号、设备和下载渠道换主机 | [跨主机迁移](runbooks/server-migration.md)，源站停写后建立目标发布基线，恢复权威数据库及签名下载目录，再验收并开放写入 |
| 同一生产站更新 Web 或 API | [增量更新](#4-已有服务器一键更新)，只改 Web 时使用 `--web-only` |
| 发布 Windows／Android 原生包 | [客户端签名发布](runbooks/client-releases.md)，使用已挂载的持久下载目录 |
| 调整 STUN 顺序或排查 IPv6 见证 | [生产节点与验收](runbooks/stun-routing.md) · [独立 IPv6 见证](runbooks/punch-witness-ipv6.md) |
| 从零安装或迁移独立 IPv6／双栈 STUN | [独立 STUN VPS 手册](runbooks/standalone-stun-vps.md) |

默认域名是 meet.babagan.cloud、rtc.babagan.cloud、turn.babagan.cloud。命令中的 APP_DIR、TARGET_IP、TURN_RELAY_IP 和仓库地址必须替换成目标环境值。真实密码、Token、API secret 和公网 IP 只放在服务器受保护文件中，不进入 Git、命令历史或本文档。

现网 Web、API 和双端安装包可以来自不同提交。运维前分别检查 `var/releases/current-update.json` 的 `serviceCommits` 与公网签名发布清单。最近一次核验的版本见[当前发布与排障交接](runbooks/babagan-handoff.md#接手基线)。

## 1. 拓扑和固定约束

| 项目 | 当前约定 |
|---|---|
| 系统 | Debian 12 或 Debian 13，推荐 2 核、2 GiB、40 GiB |
| 网页/API | https://meet.babagan.cloud，DNS only，直连 Caddy |
| LiveKit 信令 | wss://rtc.babagan.cloud，DNS only |
| TURN | turn.babagan.cloud，DNS only |
| 应用目录示例 | /opt/babagan-web-meeting |
| 已有安装更新 | scripts/update.sh（独立候选、沿用现有配置） |
| 首次／完整部署 | scripts/deploy.sh（受保护 release 事务） |
| 数据 | Docker volume babagan-meeting_api-data 中的 SQLite |

Compose 服务包括 Caddy（80/443、ACME、反代）、API（内部 3000、可选 UDP 地址见证）、LiveKit（7880、7881、UDP 443、50000–60000）、coturn（3478、5349、49160–49200）及 Web（内部 8080）。每个实例最多开放三间会议，每室最多五人。三房并行的容量、独立共享和中继需按同一部署实测。 [三房验收](runbooks/three-concurrent-meetings.md)

基础公网入站为 TCP 80、443、3478、5349、7881，以及 UDP 443、3478、49160–49200、50000–60000。TCP 22 按管理来源限制。启用项目 UDP 地址见证时，还需放行证据中列明的见证 UDP 端口，默认示例为 3479。LiveKit 7880 只允许 Docker bridge 内部 API/Caddy 访问，不加入公网安全组。禁止公开 API 3000、SQLite、7880、Docker 管理端口和监控端口。

上述端口表描述主站。附加 STUN 采样、香港独立 STUN 和 Polo IPv6 见证分属不同节点。按[节点分工](runbooks/stun-routing.md#节点分工)逐机核对，不要把主站中继端口复制到独立 STUN 机器。

## 2. 共同准备

~~~bash
export APP_DIR=/opt/babagan-web-meeting
export PUBLIC_HOST=meet.babagan.cloud
export RTC_HOST=rtc.babagan.cloud
export TURN_HOST=turn.babagan.cloud
export TARGET_IP='<服务器公网 IPv4>'
export TURN_RELAY_IP='<服务器私网 IPv4>'
export REPO_URL='<Git 仓库 URL>'
export RELEASE_SHA='<本次 40 位小写 Git SHA>'
~~~

检查主机和 DNS：

~~~bash
cat /etc/os-release
getent ahostsv4 "$PUBLIC_HOST" "$RTC_HOST" "$TURN_HOST"
df -h "$APP_DIR"
awk '/MemAvailable:/ {print $2 " KiB available"}' /proc/meminfo
~~~

deploy.sh 要求 Debian 12 或 Debian 13、至少约 1.1 GiB 可用内存和至少 10 GiB 可用磁盘。2 GiB 主机在构建时内存紧张时，可在停机窗口停止 Compose 并释放缓存：

~~~bash
sudo docker compose --env-file "$APP_DIR/infra/.env.production" -f "$APP_DIR/infra/docker-compose.yml" stop
sync
echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null
awk '/MemAvailable:/ {print $2 " KiB available"}' /proc/meminfo
~~~

预检实际要求 `MemAvailable >= 1153434 KiB`。先确认没有需要保留的运行中会议，再停止服务或释放缓存；不要修改脚本门槛来跳过资源检查。

### 2.1 DNS、Cloudflare、安全组和 UFW

阿里云安全组和 UFW 必须同步开放应用端口；SSH 推荐只允许固定管理 IP：

~~~bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow from '<固定管理公网 IP>' to any port 22 proto tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 3478/tcp
sudo ufw allow 5349/tcp
sudo ufw allow 7881/tcp
sudo ufw allow 443/udp
sudo ufw allow 3478/udp
sudo ufw allow 49160:49200/udp
sudo ufw allow 50000:60000/udp
sudo ufw --force enable
sudo ufw status verbose
~~~

Cloudflare DNS 必须是：meet、rtc、turn 均为 DNS only，三者解析到目标源站，浏览器经 Caddy 的有效证书直连 HTTPS/WSS。部署脚本根据云防火墙和主机防火墙的匹配证据记录 SSH 策略；公开 SSH 时使用对应的 public SSH 证据字符串。

### 2.2 仓库同步（完整部署）

远端可达时：

~~~bash
sudo mkdir -p "$(dirname "$APP_DIR")"
sudo git clone --branch '<发布分支>' "$REPO_URL" "$APP_DIR"
sudo chown -R "$USER":"$USER" "$APP_DIR"
cd "$APP_DIR"
git status --short
git rev-parse HEAD
~~~

远端不可达时，在本地从**包含完整目标提交和历史**的仓库生成经校验的 Git bundle。新服务器没有基线时，使用完整 bundle，并在空目录验证它没有缺失的 prerequisite；增量 bundle 只适用于目标机器已有完整且可信的基线提交。

~~~bash
git bundle create "babagan-release.bundle" '<发布分支>'
sha256sum "babagan-release.bundle"
mkdir -p /tmp/babagan-bundle-verify && git -C /tmp/babagan-bundle-verify init
git -C /tmp/babagan-bundle-verify bundle verify "$(pwd)/babagan-release.bundle"
~~~

将 bundle 传到目标服务器后，对照本地 SHA-256 核验，再从 bundle 克隆到空目录，检查目标提交和工作树。上传途径例如阿里云 Workbench 文件管理；如果浏览器扩展提示缺少文件 URL 权限，需要在扩展设置中启用后重试。不要上传生产 env 或秘密。

~~~bash
sha256sum /受保护上传目录/babagan-release.bundle
git clone /受保护上传目录/babagan-release.bundle "$APP_DIR"
git -C "$APP_DIR" checkout --detach "$RELEASE_SHA"
git -C "$APP_DIR" remote set-url origin "$REPO_URL"
test "$(git -C "$APP_DIR" rev-parse HEAD)" = "$RELEASE_SHA"
git -C "$APP_DIR" status --short
~~~

目标服务器已经具有可信基线时，也可生成增量 bundle：

~~~bash
# OLD_SHA 是服务器当前已验证的基线 SHA
git bundle create "babagan-deploy-$RELEASE_SHA.bundle" '<发布分支>' "^$OLD_SHA"
git bundle verify "babagan-deploy-$RELEASE_SHA.bundle"
sha256sum "babagan-deploy-$RELEASE_SHA.bundle"
~~~

上传后在服务器校验、fetch 和 checkout：

~~~bash
cd "$APP_DIR"
sha256sum /受保护上传目录/babagan-deploy-<短 SHA>.bundle
sudo git fetch /受保护上传目录/babagan-deploy-<短 SHA>.bundle '<发布分支>'
sudo git checkout --detach '<完整新 SHA>'
test "$(git rev-parse HEAD)" = '<完整新 SHA>'
git status --short
~~~

工作树不得有未解释的源码修改；受保护运行时文件应由 .gitignore 忽略。

本次迁移中 GitHub 的 Git 克隆超时，但固定提交的 GitHub codeload 压缩包可访问。实际操作以本地可信仓库的 Git tree 哈希核对解压内容，并恢复相同提交对象后导入含修复的增量 bundle；仅下载源码压缩包不会自动保留提交历史或版本来源，不能把它当作已验证的 Git checkout。无法核对 tree、提交对象与 bundle prerequisite 时，使用完整 bundle。

## 3. 从零部署 Debian 12 / Debian 13

本节适用于没有当前发布记录、没有 `babagan-meeting_api-data` 数据卷、没有运行中 Babagan 栈的新主机。已有栈走第 4 节，迁移旧数据走[跨主机迁移](runbooks/server-migration.md)。

执行顺序为安装依赖、检出已审查提交、填生产配置及密钥、设置 DNS 与防火墙、准备 Caddy/TURN 证书、运行 `deploy.sh --bootstrap-empty`、再接入持久下载目录并验收。恢复数据时，先完成目标站空库发布，之后在维护窗口恢复 SQLite。

仓库中的完整部署脚本、Caddy 路由、下载清单和已发行客户端绑定 `babagan.cloud` 上的域名。保留这些域名的换机可复用现有签名包。部署自己的其他域名时，需要一起复核服务端域名检查、Caddy 与 LiveKit/TURN 地址、客户端的可信源及下载验签 URL、Android 应用链接配置，并重新构建对应客户端。修改 `.env.production` 中的 URL 只覆盖部分设置。

### 3.1 安装依赖

Docker Engine 建议按 [Docker 官方 Debian 安装说明](https://docs.docker.com/engine/install/debian/)安装：

~~~bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git python3 sqlite3 iproute2 ufw openssl util-linux
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo systemctl enable --now docker
sudo docker version
sudo docker compose version
~~~

本次 Debian 12 服务器访问 Docker 官方下载站时连接被重置，使用了阿里云 Docker CE 镜像。若需使用镜像，先从可信渠道独立核对下载的 Docker 签名密钥指纹，再将 apt 源指向 `https://mirrors.aliyun.com/docker-ce/linux/debian`，保留 `signed-by` 签名校验；不要因网络问题关闭 TLS 或包签名校验。Debian 默认源中的 `docker.io` 不一定提供所需的 Compose v2 插件，安装完成后以 `docker compose version` 验证。

容器镜像无法从 Docker Hub 拉取时，可在生产 env 的 `NODE_IMAGE`、`CADDY_IMAGE`、`LIVEKIT_IMAGE`、`COTURN_IMAGE` 中使用可用的镜像代理地址，但必须保留示例中各镜像原有的完整 digest。本次使用了 `m.daocloud.io/docker.io/` 前缀。阿里云主机还可将 `ALPINE_MIRROR` 设为 `http://mirrors.cloud.aliyuncs.com/alpine`，使用内网源下载 Alpine 软件包；软件包签名校验仍应保持启用。`NPM_REGISTRY` 保持可信、可用的注册表。

先检查旧 standalone coturn 服务是否存在；只有确认其与本项目容器服务冲突时才停用：

~~~bash
systemctl is-active babagan-coturn.service || true
systemctl is-enabled babagan-coturn.service || true
# 确认存在且可停用后：sudo systemctl disable --now babagan-coturn.service
~~~

### 3.2 生产环境和秘密

~~~bash
sudo install -d -m 700 /root/babagan-secrets /root/babagan-protected
cd "$APP_DIR"
sudo cp infra/.env.production.example infra/.env.production
sudo chmod 600 infra/.env.production
sudoedit infra/.env.production
~~~

至少替换：PUBLIC_BASE_URL、LIVEKIT_URL、LIVEKIT_INTERNAL_URL、LIVEKIT_NODE_IP、LIVEKIT_API_KEY、LIVEKIT_API_SECRET、ADMIN_PASSWORD_HASH、COOKIE_SECRET、P2P_STUN_URLS、P2P_TURN_URLS、P2P_TURN_SECRET、P2P_TURN_TTL_SECONDS=600、P2P_TURN_PROVIDER=coturn、TURN_SHARED_SECRET、TURN_EXTERNAL_IP、TURN_RELAY_IP。P2P TURN 只使用服务器 coturn；项目已移除 Cloudflare TURN 凭据生成、选项和探测功能。

`LIVEKIT_URL` 是浏览器客户端使用的 WSS 基地址，例如 `wss://meet.babagan.cloud` 或 `wss://rtc.babagan.cloud`。客户端会自行追加 `/rtc`，不要将同源基地址填成 `wss://meet.babagan.cloud/rtc`，否则真实入会会请求重复路径。部署冒烟使用的直接 WebSocket 探测地址 `wss://meet.babagan.cloud/rtc` 与这个客户端基地址用途不同。上线后还要在真实浏览器静音入会，确认列表至少包含本地参会者、麦克风按钮可用；单次 WebSocket 握手不能证明完整入会正常。

如需 Cloudflare SFU，可在受保护的生产 env 中成对配置 `CLOUDFLARE_SFU_APP_ID` 与 `CLOUDFLARE_SFU_APP_SECRET`，或按下文配置已有 Worker 网关。这里的秘密是 SFU 应用 App Secret，不是旧 Cloudflare TURN Key token，也不是 Cloudflare 用户 API token。直连时 App Secret 由 API 后端读取，网关模式的应用凭据保存在 Worker。凭据不发送到浏览器、Git 或日志。直连凭据和 Worker 网关均未配置时，Cloudflare SFU 入口显示未配置。

共享者选择 Cloudflare SFU 时，健康路径上传一份屏幕视频及可选电脑声音，各观看者订阅同一发布，麦克风继续使用 LiveKit。故障恢复期间可临时使用服务器 coturn 补位，SFU 恢复并呈现首帧后停止临时中继。P2P/服务器 TURN 与显式 LiveKit SFU 保留，Cloudflare TURN 不再可选。旧 `babagan.screen-turn-provider=cloudflare` 缓存会回退自动/coturn；升级时从当前 env 移除所有 `CLOUDFLARE_TURN_*`，设置 `P2P_TURN_PROVIDER=coturn`，先保留 mode-600 的 env 备份。不要删除 Cloudflare 账户中现有 TURN 应用。

Windows 0.1.111 起，Cloudflare SFU 的原生 GPU H.265/H.264 发送端在配套 RTP 插件支持 `sfu-pacing` 时，按标称两秒规划关键帧，使用 240 ms 视频预算的 VBV。接近下一次刷新且预算变化达到 20% 时才重设缓冲。保留 PLI、FIR 和低帧率时的定时刷新。发送器将大帧分批发出，网络拥塞时仍由 GCC 调整可用码率。旧插件、普通 P2P 和临时 TURN 沿用各自的原有策略。

复测短暂变糊时，先确认 `transport=cloudflare-sfu` 和实际编码器。用 1080p60 合成滚动文字对齐关键帧与逐帧解码结果，先按 2.5 Mbps 链路启动，再升到所选码率。对照两端同一共享的 `encoderTargetMbps`、`encoderOutputMbps`、`availableOutgoingMbps`、丢包和播放帧率。用随包的 Python 运行 `-I -B apps/native-capture/gstreamer/test_rtp_pacing.py`，检查正常大帧及帧发送途中降速时的 5 ms 最大发送量、完整帧等待和后续排队。另测低带宽下的入会首帧、系统音频及订阅恢复。

直连模式由 API 服务器向 Cloudflare 发起控制请求，浏览器媒体直连 SFU。保留 TLS 验证。部署冒烟用当前选定的直连或网关路径验证会话分配和已认证的项目 SFU 可用状态。失败时，首次或完整部署保留 pending 和诊断信息，增量更新按其受保护流程核验应用镜像回退。真实发布、订阅和恢复需另做会议验收。 [发布失败与回滚](runbooks/rollback-record.md)

若直连控制 API 不稳定，可复用现有 `babagan-p2p` Worker 的 `/api/sfu/` 路由：生产环境设置 `CLOUDFLARE_SFU_GATEWAY_URL=https://p2p.babagan.cloud/api/sfu`，并在受保护 env 中配置与 Worker `SFU_GATEWAY_TOKEN` 一致的 `CLOUDFLARE_SFU_GATEWAY_TOKEN`，移除服务器的 SFU App ID/Secret 配置。应用凭证继续由现有 Worker 配置管理，项目不会读取、替换或向 Worker 发送服务器密钥；服务器只转发已授权会议的 SDP 和会话操作。允许的入口只有该自定义域和 `https://babagan-p2p.1312479965.workers.dev/api/sfu`，不接受任意目标。浏览器媒体仍直连 SFU。控制请求不会在两种路径间自动重试，部署冒烟必须验证当前选中的入口成功。

服务器 coturn 是唯一 TURN 提供方，界面不再显示提供方选择框；观看者仍可选择 TURN 接收路径。停止共享后，客户端等待上一次媒体发布和采集资源收尾再允许下一次捕获，期间显示“正在停止共享”。已有主持人授权可继续用于该参与者下一次共享。SFU 上游操作按成员串行，不同观看者可并发协商；失效发布立即撤出发现目录，失败的轨道关闭仍保留后台清理。客户端会话请求最多等待 45 秒，以覆盖两次各 10 秒的上游调用及失败清理，不能把超时自动当成未分配成功并盲重试。

清理已拥有的 SFU 会话时，明确的 HTTP `410` 且 `errorCode=session_error` 表示旧会话已关闭或过期，应退役本地清理记录以允许再次共享；不能因此重试旧会话。其他响应、未确认结果和网络失败继续保留清理状态，不把权限或鉴权错误当作关闭成功。

本次修复后，已进入 `closing` 的旧会话不再占用五个活动会话名额，后台仍会重试关闭；单个会议待清理会话达到 20 个时，新分配会返回清理进行中的 503，以限制上游资源堆积。同一成员同一角色的旧会话若尚未清理完成，替换连接仍需等待。`Cloudflare SFU: Meeting is full` 在此路径上由项目服务器的活动会话计数触发，不能仅凭提示认定是 Cloudflare 临时凭证过期时间造成。

LIVEKIT_NODE_IP/TURN_EXTERNAL_IP 必须等于 TARGET_IP；P2P_TURN_SECRET/TURN_SHARED_SECRET 必须相同且至少32字符；镜像保持示例中的批准 digest。Compose 的 edge 网段为 `172.30.0.0/16`、backend 网段为 `172.31.0.0/16`，现有内部服务和防火墙边界保持原配置。
服务器生成随机值，不要把结果贴到聊天或 Git：

~~~bash
sudo bash -c 'umask 077; openssl rand -hex 32 > /root/babagan-secrets/cookie-secret; openssl rand -hex 32 > /root/babagan-secrets/turn-secret'
sudo chmod 600 /root/babagan-secrets/cookie-secret /root/babagan-secrets/turn-secret
sudo stat -c '%a %n' infra/.env.production
~~~

#### 登录账号与兼容管理入口

[生产启动代码](../apps/api/src/server.ts)会初始化账号服务。管理员账号初始名为 `yzt`，优先读取 `ACCOUNT_ADMIN_PASSWORD_HASH`，未指定时沿用 `ADMIN_PASSWORD_HASH`。前者用于账号登录，后者仍用于管理结束接口等。首次部署后先登录并创建一次性邀请，成员注册成功后再测试创建会议。邀请有效期为 24 小时。

如需分离两种管理凭据，分别生成哈希，按已有 Compose 引号规则保存。启动时若管理员账号的哈希与配置不同，会同步数据库并撤销该管理员已有的账号会话。迁移时同时核对两项配置、账号表和 Cookie 签名密钥，避免无意触发批量重新登录。

### 3.3 Argon2id 管理员哈希

先构建仅用于准备运行时的 API 镜像，不启动服务：

~~~bash
cd "$APP_DIR"
NODE_IMAGE=$(sudo sed -n 's/^NODE_IMAGE=//p' infra/.env.production)
ALPINE_MIRROR=$(sudo sed -n 's/^ALPINE_MIRROR=//p' infra/.env.production)
NPM_REGISTRY=$(sudo sed -n 's/^NPM_REGISTRY=//p' infra/.env.production)
test -n "$NODE_IMAGE" && test -n "$ALPINE_MIRROR" && test -n "$NPM_REGISTRY"
sudo docker build --pull --build-arg "NODE_IMAGE=$NODE_IMAGE" \
  --build-arg "ALPINE_MIRROR=$ALPINE_MIRROR" --build-arg "NPM_REGISTRY=$NPM_REGISTRY" \
  -f apps/api/Dockerfile -t babagan-meeting-api:bootstrap .
sudo install -m 600 /dev/null /root/babagan-secrets/admin-password
sudoedit /root/babagan-secrets/admin-password
~~~

用项目相同参数生成哈希，管道末端不向终端输出：

~~~bash
set -o pipefail
sudo docker run --rm --network none \
  -v /root/babagan-secrets/admin-password:/run/secrets/admin-password:ro \
  --entrypoint node babagan-meeting-api:bootstrap --input-type=module \
  -e 'import {readFileSync} from "node:fs"; import argon2 from "argon2"; const p=readFileSync("/run/secrets/admin-password","utf8").trimEnd(); process.stdout.write(await argon2.hash(p,{type:argon2.argon2id,memoryCost:65536,timeCost:3,parallelism:1}));' \
  | sudo tee /root/babagan-secrets/admin-password-hash >/dev/null
sudo chmod 600 /root/babagan-secrets/admin-password-hash
sudoedit infra/.env.production
sudo rm -f /root/babagan-secrets/admin-password
~~~

将哈希填入 `ADMIN_PASSWORD_HASH`，在 Compose env 文件中用单引号包住完整 Argon2id 哈希，避免其中的 `$` 被插值；明文密码不得进入 env、shell 历史或文档。API Dockerfile 使用固定 Node 镜像内的 `/usr/local` 头文件编译原生模块，避免 `node-gyp` 在访问 Node 头文件下载站超时时失败。更换 Node 镜像时应先确认对应头文件与运行时版本匹配。

本次服务器还验证了另一种准备哈希的方法：安装 Debian 的 `python3-argon2`，由管理员在终端隐藏输入密码，使用 Argon2id、`memory_cost=65536`、`time_cost=3`、`parallelism=1` 生成并验证哈希，再写入 mode-600 生产 env，并移除临时明文文件。无论采用哪种方法，都不要把密码放进命令行参数、日志或聊天记录。

### 3.4 Caddy 证书和 coturn 权限

coturn 从 Caddy 数据卷读取 `turn.babagan.cloud` 证书。首次部署先只启动 Caddy；从旧服务器迁移时，须在约定的停机窗口把三条 DNS-only 记录切到新服务器，让 ACME 验证到达新 Caddy。确认解析后等待签发，再启动完整栈。原站可能在 DNS 缓存过期前继续收到请求；新站在完整栈启动前也可能返回 502。

~~~bash
cd "$APP_DIR"
sudo docker compose --env-file infra/.env.production -f infra/docker-compose.yml up -d --no-deps caddy
# 此时完成 DNS 切换，并分别确认三个名称已解析到 TARGET_IP。
for host in "$PUBLIC_HOST" "$RTC_HOST" "$TURN_HOST"; do
  getent ahostsv4 "$host" | awk '{print $1}' | sort -u
done
CADDY_DATA=$(sudo docker volume inspect --format '{{.Mountpoint}}' babagan-meeting_caddy-data)
TURN_CERT_DIR="$CADDY_DATA/caddy/certificates/acme-v02.api.letsencrypt.org-directory/turn.babagan.cloud"
for attempt in $(seq 1 90); do
  if sudo test -s "$TURN_CERT_DIR/turn.babagan.cloud.crt" && sudo test -s "$TURN_CERT_DIR/turn.babagan.cloud.key"; then break; fi
  sleep 2
done
sudo test -s "$TURN_CERT_DIR/turn.babagan.cloud.crt"
sudo test -s "$TURN_CERT_DIR/turn.babagan.cloud.key"
~~~

对以非 root 用户运行的 coturn，按容器实际组 ID 限制证书权限。以下命令只给该组遍历所需目录和读取 TURN 证书的权限；其他站点私钥不应改为所有用户可读。`COTURN_IMAGE` 必须取自已核验的生产配置。

~~~bash
(
set -eu
COTURN_IMAGE=$(sudo sed -n 's/^COTURN_IMAGE=//p' infra/.env.production)
test -n "$COTURN_IMAGE"
COTURN_GROUP=$(sudo docker run --rm --network none --entrypoint id "$COTURN_IMAGE" -g)
for dir in "$CADDY_DATA" "$CADDY_DATA/caddy" "$CADDY_DATA/caddy/certificates" \
  "$CADDY_DATA/caddy/certificates/acme-v02.api.letsencrypt.org-directory" "$TURN_CERT_DIR"; do
  sudo chgrp "$COTURN_GROUP" "$dir"
  sudo chmod g+x "$dir"
done
sudo chgrp "$COTURN_GROUP" "$TURN_CERT_DIR/turn.babagan.cloud.crt" "$TURN_CERT_DIR/turn.babagan.cloud.key"
sudo chmod 640 "$TURN_CERT_DIR/turn.babagan.cloud.crt" "$TURN_CERT_DIR/turn.babagan.cloud.key"
sudo docker run --rm --network none -v babagan-meeting_caddy-data:/caddy-data:ro \
  --entrypoint sh "$COTURN_IMAGE" -c \
  'test -r /caddy-data/caddy/certificates/acme-v02.api.letsencrypt.org-directory/turn.babagan.cloud/turn.babagan.cloud.crt && test -r /caddy-data/caddy/certificates/acme-v02.api.letsencrypt.org-directory/turn.babagan.cloud/turn.babagan.cloud.key && echo TURN_CERT_READABLE'
sudo docker compose --env-file infra/.env.production -f infra/docker-compose.yml stop caddy
sudo docker compose --env-file infra/.env.production -f infra/docker-compose.yml rm -f caddy
)
~~~

预启动 Caddy 会创建 Compose network；某些 Compose 版本也会提前创建空的 `babagan-meeting_api-data` 卷，即使没有启动 API。`deploy.sh --bootstrap-empty` 要求此卷不存在。先确认没有其他部署、更新或进程操作该卷；只有在确认这是本次预启动创建、没有 release/pending 记录、卷归属项目、没有容器引用且目录完全为空时，才能移除这个空卷；任何条件不满足都应停止检查，不能删除已有数据库或 Caddy 证书卷。

~~~bash
sudo docker info >/dev/null || { echo 'Docker 不可用；停止并检查。' >&2; exit 1; }
if sudo docker volume inspect babagan-meeting_api-data >/dev/null 2>&1; then
  if (
    set -u
    test ! -e "$APP_DIR/var/releases/current-release.env" || exit 1
    test ! -L "$APP_DIR/var/releases/current-release.env" || exit 1
    test ! -e "$APP_DIR/var/releases/current-update.json" || exit 1
    test ! -L "$APP_DIR/var/releases/current-update.json" || exit 1
    test ! -e "$APP_DIR/var/releases/pending-release.env" || exit 1
    test ! -L "$APP_DIR/var/releases/pending-release.env" || exit 1
    test ! -e "$APP_DIR/var/releases/update-pending.json" || exit 1
    test ! -L "$APP_DIR/var/releases/update-pending.json" || exit 1
    API_DATA=$(sudo docker volume inspect --format '{{.Mountpoint}}' babagan-meeting_api-data) || exit 1
    API_PROJECT=$(sudo docker volume inspect --format '{{index .Labels "com.docker.compose.project"}}' babagan-meeting_api-data) || exit 1
    DOCKER_ROOT=$(sudo docker info --format '{{.DockerRootDir}}') || exit 1
    test "$API_PROJECT" = babagan-meeting || exit 1
    test ! -L "$API_DATA" || exit 1
    API_RESOLVED=$(sudo realpath -e "$API_DATA") || exit 1
    EXPECTED_DATA=$(sudo realpath -e "$DOCKER_ROOT/volumes/babagan-meeting_api-data/_data") || exit 1
    test "$API_RESOLVED" = "$EXPECTED_DATA" || exit 1
    API_ENTRY=$(sudo find "$API_DATA" -mindepth 1 -maxdepth 1 -print -quit) || exit 1
    API_USERS=$(sudo docker ps -aq --filter volume=babagan-meeting_api-data) || exit 1
    test -z "$API_ENTRY" && test -z "$API_USERS" || exit 1
  ); then
    sudo docker volume rm babagan-meeting_api-data
  else
    echo '空卷条件不成立；停止并检查，不能删除该卷。' >&2
    exit 1
  fi
fi
~~~

edge 网段固定为 `172.30.0.0/16`，`host.docker.internal` 使用 edge 网关 `172.30.0.1`；只允许 edge bridge 访问宿主机 7880。Docker 未显式设置 bridge 名称时，Linux 接口名通常是网络 ID 前 12 位加 `br-`，应实际核对：

~~~bash
EDGE_BRIDGE=$(sudo docker network inspect --format '{{index .Options "com.docker.network.bridge.name"}}' babagan-meeting_edge)
EDGE_SUBNET=$(sudo docker network inspect --format '{{(index .IPAM.Config 0).Subnet}}' babagan-meeting_edge)
if [ -z "$EDGE_BRIDGE" ]; then
  EDGE_ID=$(sudo docker network inspect --format '{{.Id}}' babagan-meeting_edge)
  EDGE_BRIDGE="br-${EDGE_ID:0:12}"
fi
test "$EDGE_SUBNET" = 172.30.0.0/16
ip link show "$EDGE_BRIDGE"
sudo ufw allow in on "$EDGE_BRIDGE" from "$EDGE_SUBNET" to any port 7880 proto tcp comment 'babagan-livekit-internal'
~~~

网络被重建时重新核对接口名和 UFW 规则。证书续期后需重新设置 coturn 读取权限并重启 coturn，验证 5349/TCP；重启可能短暂影响正在使用 TURN 的连接。本次新服务器已安装 `/usr/local/sbin/babagan-coturn-tls.py` 和 `babagan-coturn-tls.timer`，每小时检查证书变化、修正组权限并在证书改变时重启 coturn。该维护脚本目前是服务器上的运维文件，不属于仓库中的通用安装器；在其他新服务器上不要假定定时器已经存在，需自行部署并验证等效机制。

~~~bash
sudo systemctl is-enabled babagan-coturn-tls.timer
sudo systemctl is-active babagan-coturn-tls.timer
sudo systemctl show babagan-coturn-tls.service -p Result --value
(set -o pipefail; echo | openssl s_client -connect turn.babagan.cloud:5349 \
  -servername turn.babagan.cloud -verify_hostname turn.babagan.cloud \
  -verify_return_error -CApath /etc/ssl/certs 2>/dev/null | openssl x509 -noout -subject -dates)
~~~

### 3.5 证据、Token 和首次发布

创建 deploy.sh 接受的 mode-600 证据文件（推荐限制 SSH）：

~~~bash
sudo tee /root/babagan-protected/network.txt >/dev/null <<'EOF'
Alibaba inbound: TCP 80,443,3478,5349,7881; UDP 443,3478,49160-49200,50000-60000; SSH restricted
Host firewall: TCP 80,443,3478,5349,7881; UDP 443,3478,49160-49200,50000-60000; SSH restricted; default deny inbound
EOF
sudo tee /root/babagan-protected/cloudflare.txt >/dev/null <<'EOF'
Cloudflare: meet DNS-only; rtc DNS-only; turn DNS-only
EOF
sudo chmod 600 /root/babagan-protected/network.txt /root/babagan-protected/cloudflare.txt
~~~

如果实际策略是公网 SSH，将 `network.txt` 的两行分别改为：

~~~text
Alibaba inbound: TCP 80,443,3478,5349,7881; UDP 443,3478,49160-49200,50000-60000; SSH public by operator decision
Host firewall: TCP 80,443,3478,5349,7881; UDP 443,3478,49160-49200,50000-60000; SSH public by operator decision; default deny inbound
~~~

证据应对应实际规则，两行的 SSH 策略必须一致。

#### 可选 UDP 地址见证（P2P）

若要复用客户端增强直连路径，在生产 env 按实际 DNS-only 主机名配置如下示例。基础 ICE 和 coturn 的 3478 端口按原配置保留。

~~~dotenv
P2P_PUNCH_WITNESS_URL=stun:turn.babagan.cloud:3479
P2P_PUNCH_WITNESS_PUBLISH=3479:3479
~~~

在云安全组及主机防火墙放行目标地址族上的 3479/UDP，并核对 Docker 的实际端口映射。将两个 IPv4 证据行的 UDP 列表改为 `443,3478,3479,49160-49200,50000-60000`；若也经 IPv6 对外启用，则把 IPv6 证据行的 UDP 列表写为 `3478,3479,49160-49200`。仅在与实际规则一致时记录。需要保留多 STUN 采样环境时另外迁移 `P2P_PUNCH_STUN_URLS`；该列表启用时必须有地址验证来源。由 API 容器直接承接 IPv6 见证时才需要对应容器的双栈转发。独立见证方案另核对 AAAA、独立主机路由、服务与 API 配置文件。

部署后用已登录客户端验证实际直连/中继，并核对 P2P 连接记录里的探测和 ICE 选路事件。见证服务使用经鉴权的探测凭据，普通 STUN 探针或 HTTP 健康页面无法验证这条链路。

#### coturn 双栈

服务器已有公网 IPv6 时，可为 `turn.babagan.cloud` 增加 DNS-only AAAA 记录。将公网地址填入 `TURN_EXTERNAL_IPV6`，宿主机用于中继的地址填入 `TURN_RELAY_IPV6`，两项都使用不带方括号或接口后缀的 IPv6 地址。公网地址直接配置在宿主机时，两项使用同一地址。有独立地址映射时，IPv6 端口必须逐一对应。保留现有 IPv4 配置。

在云安全组和宿主机防火墙开放 IPv6 TCP 80、443、3478、5349 和 IPv6 UDP 3478、49160–49200。TCP 80、443 供 Caddy 验证和续期 TURN 域名证书。核实实际规则后，在 `network.txt` 追加以下两行。

~~~text
Alibaba TURN IPv6 inbound: TCP 80,443,3478,5349; UDP 3478,49160-49200
Host TURN IPv6 firewall: TCP 80,443,3478,5349; UDP 3478,49160-49200; default deny inbound
~~~

完整部署会核对宿主机中继地址、AAAA 和防火墙证据，并启动新的 coturn 容器。常规 `update.sh` 保留正在运行的 coturn，变更监听或中继地址需要安排完整基础设施部署。启用后通过独立的 IPv6 网络验证 TURN 域名的 TLS 证书，并在两端的 WebRTC 统计中检查选中的候选地址族。部署冒烟确认已认证的 ICE 接口同时发放 IPv6 STUN 和 UDP TURN 地址。

#### 独立双栈 STUN 节点

生产环境在杭州保留 coturn 和 IPv4 地址见证，在 Polo 运行独立 IPv6 见证。香港高级 IPv6 只提供 STUN Binding。普通 STUN 查询、鉴权见证及 TURN 中继分别测试。见[STUN 路由和切换](runbooks/stun-routing.md)与[全新独立节点安装](runbooks/standalone-stun-vps.md)。

`deploy.sh` 要求非空的 mode-600 smoke token 文件，完整回滚用该文件进行 core-only RTC 检查。正常部署冒烟会创建临时会议并签发新 token，验证已认证的 coturn ICE。启用 Cloudflare SFU 时，同一冒烟还核对当前直连或 Worker 网关及已认证的 SFU 能力接口。以下命令在服务器受保护目录准备有效期 24 小时的回滚 token。

~~~bash
sudo bash -c 'umask 077; docker run --rm --network none --env-file /opt/babagan-web-meeting/infra/.env.production --entrypoint node babagan-meeting-api:bootstrap --input-type=module -e '\''import {AccessToken} from "livekit-server-sdk"; const t=new AccessToken(process.env.LIVEKIT_API_KEY,process.env.LIVEKIT_API_SECRET,{identity:"deployment-rollback",ttl:86400}); t.addGrant({room:"deployment-smoke",roomJoin:true}); process.stdout.write(await t.toJwt());'\'' > /root/babagan-secrets/smoke-token; chmod 600 /root/babagan-secrets/smoke-token'
~~~

确认空白条件：

~~~bash
cd "$APP_DIR"
sudo test ! -e var/releases/current-release.env
sudo test ! -e var/releases/pending-release.env
sudo test -z "$(sudo docker volume inspect --format '{{.Mountpoint}}' babagan-meeting_api-data 2>/dev/null || true)"
~~~

首次发布使用完整 SHA 和 --bootstrap-empty：

~~~bash
cd "$APP_DIR"
RELEASE_SHA=$(git rev-parse HEAD)
sudo bash scripts/deploy.sh \
  --confirm-deploy "$RELEASE_SHA" \
  --target-ip '<服务器公网 IPv4>' \
  --smoke-token-file /root/babagan-secrets/smoke-token \
  --network-evidence /root/babagan-protected/network.txt \
  --cloudflare-evidence /root/babagan-protected/cloudflare.txt \
  --bootstrap-empty
~~~

首次部署成功后核对五服务、`/health/live`、`/health/ready`、公网网页和 RTC/TURN。接着按[持久下载目录和客户端发布手册](runbooks/client-releases.md#首次启用持久下载目录)恢复运行时镜像资源和签名渠道，确认主页与原生客户端下载。容器健康仅覆盖服务启动，语音、共享、TURN 及已授权远控还需从站外验收。

首次失败时使用[受保护的首次部署恢复流程](runbooks/rollback-record.md)，依据 pending 里的候选 SHA 执行 `--recover-pending-deploy`。成功恢复后处于未发布状态。

## 4. 已有服务器一键更新

先核对[交接基线](runbooks/babagan-handoff.md)，包括未结束的配置发布任务、API 与 Web 的实际运行提交和客户端独立签名渠道。已有部署的 Web 容器标签保存有效 Compose 文件链。单独更新过 API 或 Web 后，两者标签可能不同。历史覆盖层仍可能参与端口映射、镜像和 STUN 列表渲染，不按文件日期决定删除。仅核对主 Compose 文件不足以判定现网参数。

已有安装采用 `scripts/update.sh`。它从安装检出的 Git `origin` 获取独立候选源码，默认分支为 `main`，同时沿用运行中 Web 容器标记的 Compose 文件链。首次安装需要 `deploy.sh`。基础设施变更需另外安排完整部署窗口，并按该脚本核验当前镜像和受保护基线。现网有增量热修时，旧 `current-release.env` 可能无法作为完整部署的基线。

### 4.1 旧服务器首次获取更新器

旧安装还没有脚本时，先下载一个 Git 快照到独立目录。下列命令不会覆盖原安装源码：

~~~bash
sudo bash -c '
set -Eeuo pipefail
install -d -m 700 /opt/babagan-web-meeting/var/updater
candidate=$(mktemp -d /opt/babagan-web-meeting/var/updater/main-XXXXXX)
ref=main # 如需未合并版本，显式替换为已审查的发布分支
git clone --depth 1 --branch "$ref" https://github.com/luorguanghui/babagan-web-meeting.git "$candidate/source"
printf "Updater source: %s\n" "$candidate/source"
bash "$candidate/source/scripts/update.sh" --app-dir /opt/babagan-web-meeting --ref "$ref" --commit "$(git -C "$candidate/source" rev-parse HEAD)"
'
~~~

此快照的更新器可再次调用。记下终端打印的 `Updater source` 目录或用 `find var/updater -name update.sh` 定位。更新器不会覆盖原安装源码，因此应用更新成功不代表根目录的旧更新器也已升级；需要更新器新功能时重新获取已审查快照。未合并的功能分支必须显式选择，默认不会自动切换到它。

### 4.2 常规更新和选项

~~~bash
sudo bash scripts/update.sh --app-dir /opt/babagan-web-meeting
# 只更新静态网页，不重启 API 或媒体服务：
sudo bash scripts/update.sh --app-dir /opt/babagan-web-meeting --web-only
# 固定一个完整、已审查的 Git 提交：
sudo bash scripts/update.sh --app-dir /opt/babagan-web-meeting --commit '<40 位小写 SHA>'
# 显式选择未合并的已审查分支（默认仍是 main）：
sudo bash scripts/update.sh --app-dir /opt/babagan-web-meeting --ref '<发布分支>' --commit '<40 位小写 SHA>'
~~~

以 sudo 运行；需要 Python 3、Git、可用的 Docker daemon / Compose、SQLite、curl 和基础 Linux 工具，以及 mode-600 的 `infra/.env.production`、mode-700 的 `var/releases`。构建前要求至少 10 GiB 可用磁盘和 1100 MiB 可用内存；不自动安装依赖、清理旧镜像或删除备份。两种部署入口共享 `/run/lock/babagan-meeting-update.lock` 非阻塞事务锁，避免候选构建期间并发迁移或替换容器。更新前结束处于 created/active/grace 的会议。默认更新 API 和 web；Caddy、LiveKit、coturn 保留当前容器和配置。候选源码从 `origin` 获取，主工作树、生产 env 与历史发布均保留。构建、迁移和激活前会复核生产 env 的内容/权限、活动 Compose 链每个文件的内容及当前容器身份/健康。发生变化时停止并保留证据，不带着变化后的配置继续部署。锁由内核在进程退出时释放，残留的锁文件不表示仍在运行，不要删除锁文件绕过互斥。

更新过程：检查依赖/资源和现有配置 → 按实际运行镜像核对来源 → 获取完整 Git 历史并核对候选版本 → 固定版本 Dockerfile 构建 → 再检查会议/配置/容器并做 SQLite 在线备份 → API 更新时执行迁移 → 激活前再次核对 → 仅替换目标应用容器 → 等待五服务健康 → 公网 JavaScript 与容器文件 SHA-256 比对 → 新签发 Token 的鉴权 ICE/RTC 冒烟 → 最后复核配置与容器 → 原子写入发布记录。

版本检查按 API / web 分别进行，`--web-only` 不会把 API 冒认为网页的新版本。选中服务都已运行目标提交时打印 `ALREADY CURRENT`，不备份、不构建、不迁移、不重启。仍需读取运行状态及远端源码；这不是离线检查。其他更新要求目标为每个选中服务当前提交的 Git 后代，`--commit` 也不能绕过降级保护。已部署功能分支而 `main` 尚未包含它时，默认更新会拒绝，需显式选择包含现有版本的分支/提交；不要重置服务器工作树或强行回到旧 main。

本地构建后可使用 `--commit <完整 SHA> --prebuilt-dir <已验收的产物目录>`。目录含 `web/` 静态文件、`api/` 编译输出及原始 SQL 迁移、`contracts/` 编译输出，以及记录完整提交和各文件 SHA-256 的 `manifest.json`。仅更新网页时目录只需要 `web/` 和清单。上传后应先比对归档的 SHA-256。更新器核对清单、迁移和运行镜像的依赖输入，以现有镜像离线封装候选版本，继续执行备份、发布和验收。预构建模式要求 512 MiB 可用内存。运行依赖或镜像配置变更时，使用完整镜像构建。


#### Web 预构建与离线源码

下列 Bash 命令在已安装仓库工具链的发布机上从干净检出构建静态文件；`manifest.json` 收录 `web/` 下所有文件，包括 `.well-known`。

~~~bash
set -euo pipefail
test -z "$(git status --porcelain)"
release_sha=$(git rev-parse HEAD)
pnpm install --frozen-lockfile
pnpm --filter @meeting/contracts build
pnpm --filter @meeting/web build
stage=$(mktemp -d)
mkdir "$stage/web"
cp -a apps/web/dist/. "$stage/web/"
python3 - "$stage" "$release_sha" <<'PY'
from hashlib import sha256
from pathlib import Path
import json
import sys

root = Path(sys.argv[1])
files = {}
for path in sorted((root / "web").rglob("*")):
    if path.is_symlink():
        raise SystemExit(f"Unexpected symlink: {path}")
    if path.is_file():
        files[path.relative_to(root).as_posix()] = sha256(path.read_bytes()).hexdigest()
(root / "manifest.json").write_text(
    json.dumps({"commit": sys.argv[2], "files": files}, sort_keys=True) + "\n",
    encoding="utf-8",
)
PY
archive="$PWD/output/web-$release_sha.tar"
mkdir -p "$PWD/output"
tar -C "$stage" -cf "$archive" manifest.json web
(cd "$PWD/output" && sha256sum "$(basename "$archive")" > "$(basename "$archive").sha256")
~~~

传输归档和 sidecar，核对独立记录的 SHA-256，并在服务器非公开暂存目录解包。用可信更新器执行 `--web-only --commit "$RELEASE_SHA" --prebuilt-dir "$SERVER_PREBUILT_DIR"`。如果服务器无法访问 GitHub，发布机另生成增量 Git bundle。以下例子假定目标已进入 `main`，且现网记录里的 Web 提交在目标历史中。

~~~bash
test "$(git rev-parse refs/heads/main)" = "$RELEASE_SHA"
git merge-base --is-ancestor "$CURRENT_WEB_SHA" "$RELEASE_SHA"
git bundle create output/reviewed-source.bundle refs/heads/main "^$CURRENT_WEB_SHA"
(cd output && sha256sum reviewed-source.bundle > reviewed-source.bundle.sha256)
~~~

上传并校验 bundle 后，从上一份受信任的发布源码创建临时裸仓库。若此次选中 API，也应确认临时仓库拥有 API 当前提交及其历史。命令只为本次更新改写 Git 的读取来源，全局 Git 配置及生产仓库的 `origin` 保持原状。

~~~bash
set -euo pipefail
# 在生产主机设置这四个变量，使用绝对路径并核对发布记录。
: "${APP_DIR:?}" "${RELEASE_SHA:?}" "${SERVER_STAGE:?}" "${SERVER_PREBUILT_DIR:?}"
trusted_source=$(sudo python3 - "$APP_DIR" <<'PY'
import json
import sys
from pathlib import Path

app = Path(sys.argv[1])
record = json.loads((app / "var/releases/current-update.json").read_text())
assert record["status"] == "deployed-and-verified"
print(Path(record["rollbackScript"]).parent / "source")
PY
)
(cd "$SERVER_STAGE" && sha256sum -c reviewed-source.bundle.sha256)
sudo git clone --bare --local "$trusted_source" "$SERVER_STAGE/source.git"
sudo git --git-dir "$SERVER_STAGE/source.git" bundle verify "$SERVER_STAGE/reviewed-source.bundle"
sudo git --git-dir "$SERVER_STAGE/source.git" fetch "$SERVER_STAGE/reviewed-source.bundle" \
  refs/heads/main:refs/heads/main
test "$(sudo git --git-dir "$SERVER_STAGE/source.git" rev-parse refs/heads/main)" = "$RELEASE_SHA"
origin=$(git -C "$APP_DIR" remote get-url origin)
sudo env GIT_CONFIG_COUNT=1 "GIT_CONFIG_KEY_0=url.file://$SERVER_STAGE/source.git.insteadOf" \
  "GIT_CONFIG_VALUE_0=$origin" bash "$trusted_source/scripts/update.sh" \
  --app-dir "$APP_DIR" --commit "$RELEASE_SHA" --web-only --prebuilt-dir "$SERVER_PREBUILT_DIR"
~~~

验收 `UPDATE SUCCEEDED`、目标发布记录、五容器健康及公网与容器 JS 哈希后，再清理本次传输归档和暂存目录。受保护发布源码、数据库备份和回滚脚本按回滚周期保留。若 updater 共用对象目录，确认当前发布检出无指向暂存目录的 Git alternates 后再清理。


#### 预构建 API 包中的 SQL 迁移

服务器核对的是目标提交中 SQL 文件的精确字节。Windows 检出可能受 `core.autocrlf` 等设置影响，把工作树的 LF 转成 CRLF。即使压缩包和清单的哈希彼此匹配，服务器也会因迁移与目标提交不同而拒绝部署。制作 API 预构建包时，从发布提交的 Git 对象提取 `apps/api/src/db/migrations/*.sql`，以二进制方式写入预构建目录。完成提取后再计算 `manifest.json` 并压缩。

在仓库根目录执行。两个变量使用本次部署固定的完整提交 SHA 和已准备好的预构建目录。

~~~powershell
$releaseCommit = '<本次发布的完整 Git SHA>'
$prebuiltDir = (Resolve-Path '<本次发布的预构建目录>').Path
@'
import subprocess
import sys
from pathlib import Path, PurePosixPath

commit, stage = sys.argv[1:]
source = 'apps/api/src/db/migrations'
paths = subprocess.check_output([
    'git', 'ls-tree', '-r', '--name-only', commit, '--', source
], text=True).splitlines()
sql = [path for path in paths if path.endswith('.sql')]
if not sql:
    raise SystemExit('No SQL migrations in the release commit')
destination = Path(stage) / 'api/db/migrations'
destination.mkdir(parents=True, exist_ok=True)
for path in sql:
    original = subprocess.check_output(['git', 'show', f'{commit}:{path}'])
    (destination / PurePosixPath(path).name).write_bytes(original)
'@ | python - $releaseCommit $prebuiltDir
if ($LASTEXITCODE -ne 0) { throw '提取 Git 原始 SQL 迁移失败' }
~~~

上传前直接打开最终 ZIP 校验。以下检查核对迁移文件清单、目标 Git 字节以及 `manifest.json` 中的 SHA-256。

~~~powershell
$prebuiltZip = (Resolve-Path '<最终预构建 ZIP>').Path
@'
import hashlib
import json
import subprocess
import sys
from pathlib import PurePosixPath
from zipfile import ZipFile

commit, archive = sys.argv[1:]
source = 'apps/api/src/db/migrations'
paths = subprocess.check_output([
    'git', 'ls-tree', '-r', '--name-only', commit, '--', source
], text=True).splitlines()
expected = {f'api/db/migrations/{PurePosixPath(path).name}': path
            for path in paths if path.endswith('.sql')}
with ZipFile(archive) as package:
    manifest = json.loads(package.read('manifest.json'))
    packed = {path for path in package.namelist()
              if path.startswith('api/db/migrations/') and path.endswith('.sql')}
    if not expected or packed != expected.keys() or manifest['commit'] != commit:
        raise SystemExit('Prebuilt migration list or release commit mismatch')
    for path, git_path in expected.items():
        data = package.read(path)
        original = subprocess.check_output(['git', 'show', f'{commit}:{git_path}'])
        if data != original or manifest['files'].get(path) != hashlib.sha256(data).hexdigest():
            raise SystemExit(f'Prebuilt migration fails Git byte verification: {path}')
    print(f'Verified {len(expected)} SQL migrations against {commit}')
'@ | python - $releaseCommit $prebuiltZip
if ($LASTEXITCODE -ne 0) { throw '最终归档的 SQL 迁移校验失败' }
~~~

若服务器报 `Prebuilt SQL migrations do not match the reviewed source`，用同一个发布 SHA 重新提取迁移、生成清单和归档，验证最终 ZIP 后再上传。仅网页发布不包含 API 迁移。

Windows 客户端的安装器与更新 ZIP 通过持久下载卷发布。自 0.1.7 起，Windows 发布使用 `publish-client-release.py --windows-only` 和独立的 `windows-current` 签名清单及主页下载索引。签名材料生成于发布机，服务器从可信源码获取 `scripts/windows-update-public-key.json` 做预检和正式发布。页面代码变更走上述网页更新流程。 [客户端发布步骤](runbooks/client-releases.md)

默认检测已配置的Cloudflare SFU并要求鉴权检查通过。旧Cloudflare TURN的`--skip-cloudflare-smoke`参数已移除，不适用于SFU。API更新override向当前Compose链注入服务端SFU密钥引用并取消旧TURN配置，web-only不重配API。配置Cloudflare SFU或移除旧TURN时必须更新API和web。

### 4.3 发布记录与失败恢复

更新记录位于 `var/releases/update-<UTC>-<PID>/release.json`，最新记录为 `var/releases/current-update.json`。用 `serviceCommits` 分别核对运行中的 Web 和 API，按记录核对运行镜像 ID、公开与容器资源校验值、认证 coturn 冒烟及已配置 SFU 的 `cloudflareSfuApiVerified=true`。部署前的实际镜像 ID、完整 Compose 配置链、备份及 SHA-256、构建／迁移／激活／回滚／smoke 日志和 `rollback.sh` 均保存在该发布目录，权限为 600/700。没有成功日志时不能把候选镜像当作已验收。

激活或验证失败时，仅在配置仍与更新前一致的情况下尝试恢复之前的应用镜像；等待健康检查并核对旧镜像 ID、非目标容器未被替换，全部通过才记录 `applicationImagesRestored=true`。它只证明应用镜像和容器健康已恢复，不表示数据库已回到备份时刻；不自动替换数据库、不删除镜像和备份。配置变化时不使用变化后的 Compose 盲目回退。`var/releases/update-pending.json` 保留本次候选与备份位置，阻止再次更新。终端会提示失败阶段和证据目录，`failure.json` 同时保留初始错误与回退错误；记录写入失败也不会覆盖原始错误。迁移失败或激活前检测到变更时同样保留 pending，停止/中断后不能盲目重跑。先核对当前容器实际状态、`failure.json`、迁移日志及备份校验值，再依据该记录决定恢复数据库或向前修复；确认恢复完成后把 pending 归档到原发布目录。不要直接删除 pending 以绕过恢复。

来源校验优先使用受保护的 `current-update.json` / 历史 `update-*/release.json`，兼容完整部署生成的 `current-release.env`；只有其中记录的不可变镜像 ID 与实际运行一致时才认可提交。旧安装若缺少来源记录或有未记录热修复，会在构建和迁移前停止。先从原始部署备份恢复真实记录，并核对 API/web 镜像 ID 与记录的完整 SHA；无法取得可信来源时需人工查明该版本的构建/发布证据。不要用安装目录的 `git HEAD`、镜像 tag、手工编造记录或 `--commit` 绕过核验。

失败排查可先运行只读命令（发布目录使用失败输出的真实路径）：

~~~bash
sudo docker inspect --format '{{.Name}} {{.Image}} {{json .State.Health}}' babagan-meeting-api-1 babagan-meeting-web-1
sudo cat '/opt/babagan-web-meeting/var/releases/update-<UTC>-<PID>/failure.json'
~~~

日志和记录留在服务器受保护目录，不要把生产 env、Token 或原始日志上传到公开位置。

一键更新的手动回退使用本次发布目录里的 `rollback.sh`。新版入口调用同目录的 `rollback-helper.py`，与部署和更新共用宿主锁。它会核对本次发布记录、运行容器、环境文件、Compose 配置和旧镜像清单。回退 API 前还会检查数据库卷和未结束的会议。仅更新 Web 时只回退 Web。恢复后核对健康、镜像 ID 和未替换的服务，成功后写入 `manual-rollback.json` 和 `current-update.json`，状态为 `application-rolled-back`。数据库和待处理记录原样保留，按上文核验后再归档。历史发布目录中未生成辅助程序的旧脚本没有这些保护。

完整部署使用仓库中的 `scripts/rollback.sh` 和 `current-release.env` 或 `pending-release.env`，会涉及数据库恢复。

## 4A. 已有服务器完整部署流程

### 4.1 本地测试和 SHA

~~~bash
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
bash scripts/http-headers.test.sh
bash scripts/deployment-smoke.test.sh
bash scripts/deployment-scripts.test.sh
git diff --check
git status --short
git rev-parse HEAD
~~~

任何测试或构建失败都不要上传。发布 SHA 必须是干净工作树的完整 40 位小写值。

### 4.2 同步、预检和 pending

服务器远端可达时：

~~~bash
cd "$APP_DIR"
git fetch --prune origin '<发布分支>'
git checkout --detach '<完整新 SHA>'
test "$(git rev-parse HEAD)" = '<完整新 SHA>'
git status --short
~~~

使用 bundle 时，按 2.2 节生成并校验后在服务器执行：

~~~bash
cd "$APP_DIR"
sha256sum /受保护上传目录/babagan-deploy-<短 SHA>.bundle
sudo git fetch /受保护上传目录/babagan-deploy-<短 SHA>.bundle '<发布分支>'
sudo git checkout --detach '<完整新 SHA>'
~~~

发布前检查：

~~~bash
cd "$APP_DIR"
sudo sed -n '1,24p' var/releases/current-release.env
sudo test ! -e var/releases/pending-release.env
sudo docker compose --env-file infra/.env.production -f infra/docker-compose.yml ps
awk '/MemAvailable:/ {print $2 " KiB available"}' /proc/meminfo
df -Pk "$APP_DIR"
~~~

若 pending-release.env 或 update-pending.json 存在，停止并诊断，不重复运行 deploy.sh。完整部署还要求实际运行镜像与受保护基线记录一致；旧记录与热修复现状不一致时使用 §4 的增量更新入口。保留 pending、容器日志、当前服务状态和备份，再决定归档后向前修复还是 guarded rollback。

完整部署前安排维护窗口，暂停新建会议并结束所有处于 `created`、`active`、`grace` 的会议。脚本在备份前、构建后迁移前、切换容器前三次只读核对数据库。宿主锁仅协调发布操作，不能阻止用户新建会议。同一 SHA 已在运行且基线核验通过时，脚本直接返回，保留原镜像和前序记录。需要重新构建时使用新的提交。

### 4.3 执行更新

~~~bash
cd "$APP_DIR"
RELEASE_SHA=$(git rev-parse HEAD)
sudo bash scripts/deploy.sh \
  --confirm-deploy "$RELEASE_SHA" \
  --target-ip '<服务器公网 IPv4>' \
  --smoke-token-file /root/babagan-secrets/smoke-token \
  --network-evidence /root/babagan-protected/network.txt \
  --cloudflare-evidence /root/babagan-protected/cloudflare.txt
~~~

非默认 env 文件追加 --env-file /受保护路径/infra.env.production。旧的 --allow-public-ssh 参数仍可接受，但不再需要。

完整部署先预检，再备份 SQLite 并记录校验值，接着写入受保护的 pending。随后准备固定镜像、执行迁移、写入版本化镜像标签并等五项服务健康。部署冒烟使用临时会议和新 LiveKit token，检查健康端点、已认证的 coturn ICE 与 `Cache-Control: no-store`、P2P 同源限制、RTC WebSocket 及受限公网端口。配置 Cloudflare SFU 时，用当前直连或网关路径执行控制 API 和已认证能力检查。全部通过才写发布记录并归档 pending。保留脱敏诊断结果。

### 4.4 完整部署后验收

~~~bash
cd "$APP_DIR"
sudo docker compose --env-file infra/.env.production -f infra/docker-compose.yml ps
curl --fail --silent --show-error https://meet.babagan.cloud/health/live
curl --fail --silent --show-error https://meet.babagan.cloud/health/ready
curl --silent --output /dev/null --write-out '%{http_code}\n' https://meet.babagan.cloud/
sudo sed -n '1,32p' var/releases/current-release.env
sudo test ! -e var/releases/pending-release.env
~~~

应看到五项服务健康、两个健康端点返回对应状态、首页 HTTP 200、完整发布记录中的本次 SHA，以及 pending 已归档。若配置 SFU，冒烟应有 `CLOUDFLARE_SFU_API_OK`。这项检查覆盖控制 API 和能力响应。媒体发布、订阅和恢复需真实会议验证。将发布、健康和冒烟输出保存在受保护记录中。增量更新的验收使用[各服务发布记录](#43-发布记录与失败恢复)。

## 5. 失败处理：先诊断，不自动回滚

部署可能在更新 `current-release.env` 之后、归档之前中断。此时以 `pending-release.env` 为恢复依据，核对实际运行镜像和数据库。恢复成功后脚本先将当前记录指向前序版本，再归档待处理记录。首次空环境恢复成功时会归档候选的当前记录，恢复到无已发布版本的状态。

~~~bash
cd "$APP_DIR"
sudo sed -n '1,40p' var/releases/pending-release.env
sudo docker compose --env-file infra/.env.production -f infra/docker-compose.yml ps
sudo docker compose --env-file infra/.env.production -f infra/docker-compose.yml logs --tail=200 api caddy livekit coturn web
~~~

规则：

- pending 存在时不再次调用 deploy.sh。
- 不因 smoke 失败盲目 rollback；先区分应用、证书、端口、内存、DNS、Token 和迁移问题。
- 候选健康且只需代码修复时，保留原 pending、失败原因和备份 checksum，归档后用新 SHA 前进部署。
- 需要恢复数据和 predecessor 镜像时，只执行下一节和 rollback runbook 的 guarded rollback。
- 任何恢复都保留失败数据库的额外备份，不删除镜像和历史备份。

## 6. 回滚、备份与恢复

已提交版本回滚的目标必须是 current release 记录中的直接 predecessor，两个 SHA 参数必须相同，且不要在活动会议中执行：

~~~bash
cd "$APP_DIR"
TARGET_SHA='<current-release.env 中的 PREVIOUS_RELEASE_SHA>'
sudo bash scripts/rollback.sh \
  --target-release-sha "$TARGET_SHA" \
  --confirm-rollback "$TARGET_SHA" \
  --smoke-token-file /root/babagan-secrets/smoke-token
~~~

在维护窗口确认无用户写入，并重新生成或验证 mode-600 的回滚 token。脚本先校验事务备份与前任镜像 ID，再备份当前数据库、生成校验后的待恢复库。随后停止 API、换置 SQLite、启动记录的前任镜像并验证健康和 core-only 冒烟。完整回滚的冒烟覆盖网页、健康和已认证 RTC WebSocket，恢复后的 coturn 与选配 SFU 另行验证。

健康检查或 core-only 冒烟失败时，脚本在出错阶段退出。旧镜像可能已启动、数据库可能已经换置，发布记录仍停留在回滚前状态。保持维护访问控制并保全原事务备份、额外备份、原数据库文件及回滚日志。核对正在运行的镜像和数据库，先决定权威数据版本，再在停 API 的窗口依照受保护记录完成数据库和镜像恢复。恢复验证通过后才重新开放业务。 [完整回滚记录](runbooks/rollback-record.md)

普通完整部署的 pending 恢复，从 `pending-release.env` 取 `PREVIOUS_RELEASE_SHA`，复用上方命令并加 `--recover-pending-deploy`。

首次候选失败且为 bootstrap-pending 时：

~~~bash
cd "$APP_DIR"
FAILED_SHA='<pending-release.env 中的 CANDIDATE_SHA>'
sudo bash scripts/rollback.sh \
  --recover-pending-deploy \
  --target-release-sha "$FAILED_SHA" \
  --confirm-rollback "$FAILED_SHA" \
  --smoke-token-file /root/babagan-secrets/smoke-token
~~~

volume、marker 或 Compose ownership 不匹配时脚本会拒绝删除并保留 volume；成功结果是 no release remains。

在线 SQLite 备份：

~~~bash
sudo bash scripts/backup.sh \
  /var/lib/docker/volumes/babagan-meeting_api-data/_data/meetings.sqlite \
  "$APP_DIR/var/backups" 7
~~~

恢复脚本只创建新文件，不直接替换线上数据库：

~~~bash
sudo bash scripts/restore.sh "$APP_DIR/var/backups/meetings-<UTC>.sqlite" "$APP_DIR/var/restore"
~~~

先校验 sidecar checksum 和 PRAGMA integrity_check，再在停 API 的受控窗口由管理员执行文件替换；每月至少做一次空目录恢复演练。

## 7. 日常运维和安全

- 检查 3.4 节的 TURN 证书续期同步任务；若当前服务器没有自动任务，续期后需按该节人工检查权限、重启 coturn 并验证 5349/TCP。
- `P2P_TURN_SECRET` 与 `TURN_SHARED_SECRET` 必须一致且至少 32 字节。完整部署预检要求 TTL 为 600 秒。P2P TURN 使用服务器 coturn。Cloudflare SFU 的应用密钥和网关令牌留在受保护配置中。
- 共享者在开始前选择传输。观看者可在当前产品允许的 P2P 会话中调整接收偏好。健康 Cloudflare SFU 使用单路发布，恢复期间可按需建立临时 coturn 媒体通道。验收分别记录用户选择、实际路径和恢复阶段。
- Cache-Control: no-store 是认证 ICE 响应的验收条件。
- 7880 不对公网开放；7881/TCP、UDP 443、50000–60000 由安全组和 UFW 同步允许。
- 旧 standalone babagan-coturn.service 不应与 Compose coturn 并存；确认使用容器版后执行 sudo systemctl disable --now babagan-coturn.service。
- 每周检查五服务健康、CPU/内存/磁盘/OOM、证书、TURN allocation、备份和 P2P 直连/中继/SFU 回退标签。
- 2 GiB 主机必须保留 1.1 GiB MemAvailable 门槛；日志不得记录 Token、密码、SDP 敏感标识或媒体内容，备份和发布记录不得放进 Web 目录。

### 屏幕共享掉帧日志

共享期间，发送端和观看端约每秒采样，积累 8 条样本后上传。停止共享或离开时会尝试上传尚未发送的样本，房间会话失效后停止接收。API 写入 `screen_share_quality` 结构化日志，随 API 容器日志按大小轮转（每文件 10 MiB，最多 3 个文件）。修改日志契约时同时更新网页和 API。

```bash
sudo docker logs --since 30m babagan-meeting-api-1 2>&1 | grep -F '"event":"screen_share_quality"'
```

API 同时记录已转发的会议信令 `screen_share_sdp`。按 `meetingKey` 和 `viewerLinkKey` 对齐质量采样，再按 `generation` 配对 `description` 为 `offer` 和 `answer` 的记录。检查 `sdp` 中的 `m=video`、方向、RTP 编码和 FMTP 参数。H.265 应答的 `level-id` 或 `max-recv-level-id` 可与发送提议的级别比较。`m=video 0` 或 `a=inactive` 可定位被拒的视频应答。SDP 字段仅保留视频协商所需的字段。

```bash
sudo docker logs --since 30m babagan-meeting-api-1 2>&1 | grep -F '"event":"screen_share_sdp"'
```

用 `meetingKey` 和 `sourceKey` 找到同一房间的同一个共享者，再按样本 `at`（Unix 毫秒）对齐发送端和观看端。`traceId` 标识某一端的一次采集，`sequence` 是该端的批次序号，`link` 区分连接。浏览器缺失的指标或重建连接后的首个差分样本会省略。

- 从 0.1.14 开始，`viewerLinkKey` 将同一观看者两端的样本关联起来。它在一次共享内跨重协商保留，观看者离开或共享结束后重新生成。先按它区分两台手机，再按 `at` 对齐。缺少新字段的旧客户端仍按原方式记录。
- 在 `links[].project` 中查看实际 `implementation`。对连续样本取差值，可比较编码输出 `encodedFrames/encodedBytes` 与应用的通道提交 `channelFrames/channelBytes`。`viewerReceivedBps/viewerDecodedFps` 来自该观看端最近的有效反馈。采集和编码正常、通道提交充足但实收偏低时，继续对照 `mediaBufferedBytes`、累计 `keyframeRequests` 和 `links[].ice`。`userCapBps` 是用户设置上限，`wireBudgetBps` 是当前通道预算，`videoTargetBps` 是请求的编码目标，`effectiveVideoBps` 是已经生效的编码目标。反馈缺失或过期的指标省略。
- 通道提交先下降、已提交字节大多送达时，查看发送方的 `droppedFrames`、缓冲、关键帧请求和当前预算。预算与生效编码目标可以独立变化。回退前帧率高但画面发糊时，可检查 1080p 下的 `effectiveVideoBps` 和 `viewerReceivedBps`。 [当前原生码率诊断](runbooks/gstreamer-native-rtp.md#码率恢复与诊断)
- 观看端记录 `receivedBytes`、`decodedFrames`、`renderedFrames` 和从接收数据通道到首帧解码的 `firstDecodeAfterChannelMs`。画面最终呈现仍以 `playback.renderedFps` 为准。改走 RTP 时核对 `nativeFallback`、`previousNativeCodec` 和 `rejectedNativeCodecs`，分别区分发送端提交不足、观看端呈现不足和原生编码候选耗尽。`rateRecoveryRemainingMs` 表示已触发的码率修正尚有多长观察期。
- NVENC 的 `links[].project.nativeCadence` 记录过去 2 秒内各阶段已经结束的帧间隔。`capture` 是 Windows 助手采集到 I420 的间隔，`encoded` 是浏览器从本机助手读到 NVENC 帧的间隔，`submitted` 是整帧提交到数据通道的间隔。观看端按 `receiveStart`（首片到达）、`received`（整帧收齐）、`decoded`（解码输出）、`drawn`（Canvas 绘制并请求输出）检查。`playback.cadence` 由视频元素在原生画面上的呈现回调测得，跳过可能漏记回调的区间。各阶段提供 `maxGapMs` 和 `gapsOver50Ms`。用 `viewerLinkKey` 连接两端，结合画面是否在动、持续低帧率和隐藏状态判断间隔是否为卡顿。
- 支持原生关键帧补包的两端记录 `keyframeRepair`。`pressure` 和 `correlation` 是接收端根据最近突发组计算的链路类别和皮尔逊系数。`requested` 计补包请求，`resentFragments` 计实际额外提交的分片，`completedAfterRequest` 计请求后完整收齐的关键帧，`suppressed` 计发送端未能完成的补包请求。SCTP 自己也会重传，因此请求后收齐只能说明这帧恢复，补包效果还需和 `resentFragments` 对齐。
- `nativeCadence.dispatched` 记录发送端实际提交视频分片的间隔。若 `submitted` 的整帧间隔升高、分片仍持续提交，查看当时的访问单元大小。若两个间隔一起拉长，再对照编码输出、队列拒绝和关键帧请求。
- 发送端的 `nativeEncoderReconnects` 统计同一连接内重开 NVENC 本机流的次数。发生原生编码排除后，`nativeFailure` 记录该观看者最近一次的错误类别，例如 `loopback-interrupted`、`decoder-no-output` 或 `channel-closed`。用 `viewerLinkKey` 联查编码变化和上一轮的阶段间隔。
- 查协商时，从 `links[].ice` 比较 `requestedPolicy`、`appliedPolicy`、`policyReason` 和两端选中的候选类型。`evidence.selectedAddressFamily` 只记录实际选中候选对的 IPv4/IPv6 标签。用 `attemptReason`、`lastRetryReason` 和候选检查计数核对连接何时重建、程序当时检测到了什么。浏览器缺失的协商统计会省略。
- 查 NVENC RTP 低码率时，对照发送端 `rtc.availableOutgoingMbps`、`rtc.encoderTargetMbps` 和接收端 `rtc.bitrateMbps`。原生发送端的 `rtc.rtpPacketization.mtuBytes` 记录当前 RTP 包长上限。IPv6 UDP 直连时也记录当前候选对最近一个完成窗口的大小包发送、丢失计数，以及采样时的 `windowMtuBytes`。调整包长后继续采样，新窗口完成前保留触发调整的旧窗口。
- `rtc.encoderOutputMbps` 由编码字节增量计算。用它和目标码率、接收码率区分编码输出偏低与发出后的损失。`rtc.rtpRateRecovery` 记录恢复阶段、等待原因、反馈窗口的发送与确认量、最近一次探测结论、已验证的码率下限和 VBV 重设次数。`lastTrial.requests` 记录该次探测发出的重传请求，`lastTrial.rtxPackets` 是探测期间 GStreamer 实际发出的 RTX 包数，其中可能包含观看端正常请求的重传。队列时延记录相对变化。
- 先比较 `requestedFps`、`configuredFps` 和实测 `sourceFps`。静止画面可能自然降帧。Windows 原生采集还提供浏览器收到、提交、保活帧率和队列丢帧。
- Windows 采集组件 0.2.5 增加 `capture.native.pipeline`。按 `dxgiFps`（进入 FFmpeg 滤镜链）、`filteredFps`（筛帧后）、`helperFps`（组件从 FFmpeg 读取）、`loopbackSentFps`（本机写出完成）的顺序比较各段。用 `contentChangedFps` 看筛帧后实际变化的画面数，用 `loopbackDroppedFrames` 查本机传输丢帧。帧率和丢帧量对应 `intervalMs` 所示的采样时长。
- 使用按需预览的 Windows 助手时，原生共享者的本地链路可降至约 15 fps。对照采集的 helperFps、编码输出与观看端 playback.renderedFps 判断观看帧率。本机采集统计的 throttledFrames 计主动合并的预览帧，loopbackDroppedFrames 仍计传输丢帧。浏览器 RTP 或 SFU 需要原始帧时请求恢复完整供帧。
- 再比较编码、发送、接收、解码和播放帧率。发送端的播放帧率来自本地预览。编码下降时可对照实际发送参数、目标码率、量化参数和单帧编码耗时。
- 发送正常时对照接收丢包、抖动、冻结时长及播放丢帧，并检查当时是否处于后台或线路恢复中。网络字段在浏览器提供对应计数时才出现。

接收端 WebRTC 面板的「实际接收视频码率」对应观看者的 `rtc.bitrateMbps`。ICE `availableOutgoingBitrate` 估计当前端朝对端的发送方向，接收端面板已隐藏该值。平均抖动缓冲时长按已出缓冲的视频帧计算，从该帧首包进入缓冲区到完整帧离开缓冲区。[WebRTC 统计定义](https://www.w3.org/TR/webrtc-stats/)

### 共享声音排障

共享视频的收包、解码与呈现统计不覆盖电脑声音的整个播放链。先按[声音检查清单](runbooks/native-capture-user-guide.md#有画面但没有共享声音)区分采集、静音、接收和播放。Windows 面板的 `nativeAudioVideoOffsetMs` 是原生输出端的局部采样值，当前服务端质量日志不能还原完整的 PCM 播放时间线。[受控故障对照](acceptance/meeting-audio-2026-12-16.md)

### 我的设备远控排障

主控端在「画质与连接」展开「远控日志」。被控端在「我的设备」的会话区域展开日志。会话结束后，两端都可以在设备列表复制本机最近一次结束的会话日志。按 `sessionId` 对齐两端，按 ICE 代次 `generation` 区分同一远控中的不同连接。

- `native-encoder-error`、`native-encoder-retry` 和 `browser-encoder-fallback` 分别记录原生发送故障、重试和浏览器编码接管。原生助手报告的错误归纳为管线错误、本机连接断开、助手退出和其他发送错误。
- `media-route` 记录观看端实际确认的直连或 TURN 和编码器。`handover-select` 记录线路选择信令，`playback-confirmed` 记录画面呈现。
- `control-state` 记录输入授权阶段。若媒体仍在解码而新授权恢复超时，`view-only` 会标出保留画面的状态。查看 `session-ending` 的本端触发点和最终 `session-ended` 的结束原因。

日志由用户复制，保存在当前浏览器或客户端的账户上下文。每份最多保留最近 128 条状态事件。

### Windows 高权限远控排障

先确认被控端的客户端版本、服务回执、随包组件修订值和连接状态。已安装服务需要升级时，当前客户端在健康、空闲且位于普通桌面后请求 UAC 确认；用户可从状态栏重试。客户端和服务版本号可以不同。复测点击中断时同时检查本机撤销后旧输入被丢弃、已按下的键鼠得到释放。

受控回归覆盖需要窗口继续处理消息才能完成输入的情形。用直连会话复测时，授权后分别点击会议页空白处和普通内容，再检查本机停止和远控按键释放。原报告设备还没有完成这组实测。 [Windows 客户端与安装模式](../apps/desktop/windows/README.md) · [当前安装器和发布记录](runbooks/client-releases.md#当前版本与安装)

### Cloudflare MoQ 屏幕共享

Cloudflare MoQ 使用 HTTPS、WebTransport 和 MoQT draft-18。Windows 0.1.109 起使用本机物理网卡传输组件。手机及普通浏览器使用各自的 WebTransport。两端独立连接 Cloudflare，同一 Wi-Fi 也要分别完成握手。会议服务器处理 MoQ 授权、发布心跳及回收，旧的同源 WebSocket 转接入口已移除。麦克风仍经 LiveKit。

1. 在 Cloudflare 创建仅作用于该账户、具有 `Account > MoQ > Edit` 权限的 API Token。在生产环境受保护文件配置 `CLOUDFLARE_MOQ_ACCOUNT_ID` 和 `CLOUDFLARE_MOQ_API_TOKEN`。管理凭据只供 API 容器使用。
2. 联合发布 API、契约与网页。使用干净检出构建，API 清单中不应含 `moq-transport`、`LICENSE-MoqTransport.txt` 或旧的 `services/moq-transport.js`。Linux 诊断命令 `node scripts/build-moq-transport.mjs` 的输出留在本机 `output/moq-transport/`。Windows 安装包继续包含 `Babagan.MoqTransport.exe`。
3. 共享端选择「Cloudflare MoQ」和 1080p60，使用有持续运动的整屏内容。Windows 默认优先 NVENC H.264。确认「更多 → MoQ 数据」显示实际编码器、目标帧率、实测编码帧率和连接路径。手机同时看接收和播放帧率。窗口共享、显式选择 VP8 或原生编码不支持时可使用浏览器编码。
4. 验证连接失败后能切换到 Cloudflare SFU，已授权的观看者可临时使用 coturn。TURN 按观看者消耗杭州带宽。让 MoQ 重试时只返回一个关键帧或一小段画面，确认正在播放的 TURN 不中断。MoQ 恢复后应先在前台连续三个一秒窗口各呈现至少四帧，再切换到播放区，确认播放后才释放 TURN。首次订阅或没有可用 TURN 画面时无需等待这个检查。多人会议中单个观看端卡住时检查其他人的画面，确认没有重置正常的发布。停止后检查会议共享锁和 `screen_moq_relays` 回收。

API 在发布前准备五分钟有效的发布授权和最多四个独立只读授权。发布必须收到名称确认，观看者再按名称请求目录。匿名诊断 `samples[].moq` 中的 `physical` 表示 Windows 物理网卡直连，`direct` 表示浏览器直连，旧版的 `bridge` 表示会议服务器转接。检查 `transport`、`setup`、`encoder`、`announce`、`catalog`、`frame`、`ready` 分辨失败位置。可选的 `encoder` 和 `encodedFrames` 描述实际发布端的编码路径和累计输出，采集配置值与本地预览帧率要分开解读。

排查播放连贯但周期性变糊时，先固定输入帧率，逐帧对齐关键帧和解码画质。Windows 0.1.110 的 MoQ 显式请求 H.264，助手按所选帧率每 30 或 60 帧开始一个新组，VBV 为 360 ms 的目标码量，最多 400 万比特。较大关键帧可能增加瞬时流量，低帧率时组间隔也会延长。RTP 和未指定编码的旧 HTTP 请求保留单独的低延迟配置。

复测可用 `apps/native-capture/diagnostics/make-pan-source.py` 生成合成图。固定 1080p60、10 Mbps，用 FFmpeg 的 `crop=1920:1080:x=10*n:y=500` 连续取 180 帧并转为 BT.709 限幅 I420。构建 `@meeting/native-capture` 后，用 `buildNvencArguments` 分别传入 `moq: false` 和 `moq: true` 编码同一输入。逐帧解码，对照原始亮度平面的 PSNR、关键帧前后变化、帧数和平均码率，再用低带宽链路复测首帧和积压。设置 `BABAGAN_NVENC_TEST_FFMPEG` 为支持 NVENC 的 FFmpeg 路径后，运行 `pnpm exec vitest run --maxWorkers=2 apps/native-capture/src/nvenc.test.ts apps/native-capture/src/http.test.ts` 核验关键帧起播和授权回收。

发布心跳每约 8 秒提供累计编码帧数。观看端只在前台、同一发布且计数可比较时判断卡顿。持续输出却几乎没有画面时重新订阅。共享端沿用采集，观看端持续请求恢复且无正常画面时可切换到 SFU。已出过画面时，此切换要求两套名单均确认仅该观看者在线。遇到拒绝授权须检查参会会话与共享授权，不要在日志中复制完整地址或令牌。

Windows 原生 SFU 继续通过 libnice 绑定物理网卡。浏览器收发可用独立的本机 TURN/TCP，物理网卡发往本次实测的 `141.101.90.0:1473/udp`。若提供方更换候选地址，复查发布和订阅的 SDP，同时核对 `cloudflare-sfu.ts` 和 `meeting_windows.go` 的限制。其他地址使用常规 ICE。

观看者主动离开会议或被移除时，API 会回收旧中继以撤回该观看者的访问。连接会短暂中断，发送端会尝试用原采集内容重新发布，其余成员会自动重新订阅。若未配置备用 SFU 且共享启动失败，可手动选择 P2P 再发起。[Cloudflare MoQ 文档](https://developers.cloudflare.com/moq/)

## 8. DNS 切换与恢复

按[跨主机迁移操作手册](runbooks/server-migration.md)执行。该流程覆盖源站停写、SQLite 备份与恢复、下载目录与签名渠道、DNS 切换、站外验收及失败回退。历史记录如下。

### 8.1 2026-11-01 新服务器迁移记录

本次在 Debian 12、2 vCPU、2 GiB、40 GiB 的新服务器上采用空数据库首次部署；旧服务器会议数据和管理员密码没有迁移。生产目录为 `/opt/babagan-web-meeting`，发布提交为 `26ad7620f48bfa96dacf981f502bd5e73aed144f`。三个业务域名均保持 DNS only，`p2p` Worker 未迁移或修改；Cloudflare SFU 控制请求使用已有 Worker 网关。按用户要求保留原有公网 SSH 策略。

部署过程使用阿里云 Docker CE 和 Alpine 内网镜像、固定 digest 的容器镜像代理，以及 GitHub codeload 加经校验的增量 bundle。Caddy 预启动产生的 API 卷经确认为空且没有引用后移除；TURN 证书使用 coturn 容器组读取权限，并部署了本机证书同步定时器。

首次发布记录显示五服务健康、HTTPS 和 RTC WebSocket 冒烟通过，Cloudflare SFU 鉴权和已认证能力检查通过；这不等于已完成真实多人音视频或反复进出验收。管理员密码由用户在服务器终端隐藏输入、生成并验证 Argon2id 哈希，临时明文文件已移除。

当时发布的提交 `26ad762` 后续已合入 GitHub `main`。`scripts/update.sh` 仍会检查目标版本是否包含服务器当前运行的发布提交。

## 9. 屏幕共享编码与 Opus 资源

支持原生共享的 Windows 客户端可优先使用 NVENC 硬件编码，通过 WebRTC RTP 发送视频。浏览器编码和 SFU 继续使用 WebRTC 媒体轨，通话麦克风走 LiveKit。旧版项目软件编码的观看端继续通过浏览器 VideoDecoder 接收，以兼容尚未升级的共享端。

Windows 原生共享的 Opus 编码资源位于 `apps/web/public/screen-codecs/libav-6.10.9`。同源 Worker 根据 `manifest.json` 验证模块的 SHA-256，目录下的 `sources` 提供对应源码。发布工具 `node scripts/publish-screen-codecs.mjs` 只发布该包。

正常构建直接复用仓库中已核验的资源。仅在重建相同版本时，先运行 `node scripts/prepare-libav-codecs.mjs`，再用 `python scripts/vendor-codec-sources.py --archive <匹配的上游发行压缩包>` 校验并加入对应源码。发布到网页资源目录后运行 `node --test scripts/test-project-opus.mjs scripts/test-codec-artifacts.mjs`，核对清单、模块和源码。

网页容器的 `infra/web/Caddyfile` 为页面和同源 Worker/WASM 提供 COOP `same-origin`、COEP `require-corp`。一键更新器核对公开资源与当前容器的清单，以及模块和源码的 HTTP 状态、大小和 SHA-256，并检查 WASM MIME 为 `application/wasm`。验证失败会沿用原有的不可变镜像回滚流程。

发布前验证真实 P2P 和 TURN、共享声音同步及长时间运行。音频测试见[维护入口](maintenance.md)，已退役的软件视频发送实验见[历史资料](maintenance.md#历史资料)。
