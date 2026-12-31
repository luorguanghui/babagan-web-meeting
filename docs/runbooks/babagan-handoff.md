# Babagan 发布与排障交接

## 接手基线

2027-01-01 04:06:47 仅更新 Windows 稳定渠道，修复会议模式下共享 HDR 桌面的亮部过曝。个人远控和 UI 保持原样。本文时间均为北京时间。正式发布来自本机提交，可能领先于远端 `main`。

| 运行项 | 已核验版本或入口 | 构建提交 |
| --- | --- | --- |
| Web | `/assets/index-BZKuu5gg.js` | `b30239b8488c395037cc4536b4ef5150c09cb811` |
| API | MoQ 直连授权、发布进度和中继回收 | `61ed6fbfabc0107e117b85a09639172deb6a4f05` |
| Windows 稳定渠道 | [0.1.112](https://meet.babagan.cloud/downloads/clients/windows/0.1.112/BabaganClientSetup-0.1.112.exe)，序号 113 | `4ab5bb1a7660a479717259d3a9b8bc49290fb686` |
| Android 稳定渠道 | 0.1.29，序号和版本码均为 30 | `760abced0be4d0079807ee1720e4f5cb9117da48` |

### 2027-01-01 杭州磁盘清理和 Web 镜像重建

04:24:39 完成 Web 容器切换。应用提交和公网入口未变。切换前两次核对开放会议和 MoQ 中继，均为零。04:30 复核根分区可用空间从 8.88 GiB 增至 28.30 GiB，使用率从 77% 降至 24%。五项服务健康，只有 Web 容器发生替换。Windows 稳定渠道保留 0.1.112 和 0.1.111，Android 保留 0.1.29 和 0.1.28。旧渠道 0.1.6 及运行库仍可用。

- 以 `/opt/babagan-web-meeting/var/releases/current-update.json` 为准。当前受信任源码和回滚入口位于同一目录 `update-20261231T202404Z-2153657/` 下，分别为 `source/` 和 `rollback.sh`。该目录名采用 UTC。不要按清理前的旧镜像 ID 或旧容器 ID 执行恢复。
- Web 使用原 Caddy 基础镜像和已核验的预构建文件重新打包。现用镜像 `024fe08c4420`，直接回滚镜像 `af203cd80967`（Web 提交 `61ed6fb`），保留的上一套联合发布回退所需 Web 镜像为 `b8a1787c9f0e`（提交 `5a98107`）。三份镜像均核对过文件内容、权限、归属、镜像配置与隔离 HTTP 响应。回滚配置已校验，未实际回退线上服务。
- 维护记录、历史镜像内容与新旧 ID 对照在 `var/cleanup-records/compact-20270101/`。旧发布使用上一版 Web 镜像作为增量构建基础，历史层会累积。再次出现磁盘增长时，先核对活动镜像层数、回滚链和可复用的预构建文件。

### 2027-01-01 Windows 会议 HDR

切换时开放会议和 MoQ 中继均为零。已核对线上 7 份文件、公网签名、3 个下载地址与首页，五项服务健康。发布机上的客户端自动升级后通过启动检查，680 个文件与签名更新包一致。高权限服务修订值匹配。[会议 HDR 实测与发布记录](../acceptance/windows-hdr-2027-01-01.md)

### 2026-12-31 SFU 关键帧

16:26:53 仅更新 Windows 稳定渠道至 [0.1.111](https://meet.babagan.cloud/downloads/clients/windows/0.1.111/BabaganClientSetup-0.1.111.exe)，序号 112，提交 `a3b06f4ac0bf23b3b122d310cde112faf4f64e31`。改善 Cloudflare SFU 的原生 H.265 和 H.264 关键帧画质及发包节奏。

切换时没有开放会议或 MoQ 中继。已核对线上七个文件、公网签名和三个下载地址的长度。五项服务健康，杭州剩余约 9.4 GiB，低于 Web/API 发布预检的 10 GiB 要求。[SFU 逐帧画质与发送节奏验证](../acceptance/sfu-keyframe-2026-12-31.md)

### 2026-12-31 MoQ 关键帧

15:29 发布 Windows [0.1.110](https://meet.babagan.cloud/downloads/clients/windows/0.1.110/BabaganClientSetup-0.1.110.exe)，序号 111，提交 `52c0fd58319ef85bd6c838d022f3e45f2906706b`。切换时没有开放会议或 MoQ 中继。已核对线上七个文件、公网签名和三个下载地址的长度。五项服务健康。杭州当时剩余约 9.7 GiB。[逐帧画质对照和发布记录](../acceptance/moq-keyframe-2026-12-31.md)

### 2026-12-30 硬件编码与恢复

2026-12-30 18:58 完成 MoQ 硬件编码与恢复更新。

| 运行项 | 已核验版本或入口 | 构建提交 |
| --- | --- | --- |
| Web | `/assets/index-BZKuu5gg.js` | `b30239b8488c395037cc4536b4ef5150c09cb811` |
| API | MoQ 直连授权、发布进度和中继回收 | `61ed6fbfabc0107e117b85a09639172deb6a4f05` |
| Windows 稳定渠道 | 0.1.109，序号 110 | `280a539d080e80f337ba8bfb275d29efb85c17c4` |
| Android 稳定渠道 | 0.1.29，序号和版本码均为 30 | `760abced0be4d0079807ee1720e4f5cb9117da48` |

杭州 `/opt/babagan-web-meeting/var/releases/` 中，`update-20261230T105802Z-1622576` 为最后的网页更新，`update-20261230T103754Z-1615358` 为 Web 和 API 联合更新。两份回滚脚本与备份摘要均已核对。现在 API 包已移除 Linux MoQ 转接器。Windows 保留本地物理网卡传输程序。MoQ 失败后可经 Cloudflare SFU 或临时 coturn 观看。19:05 剩余约 9.92 GiB，低于下次发布器 10 GiB 预检要求。[本次测试、归档和恢复入口](../acceptance/moq-nvenc-2026-12-30.md)

### 当天早先版本

2026-12-30 07:15 更新 Web 的 MoQ 订阅恢复。以下时间均为香港时间。先核对运行环境，再决定从哪个提交继续工作。部分正式发布来自本机已提交的构建，可能领先于远端 `main`。

| 运行项 | 已核验版本或入口 | 构建提交 |
| --- | --- | --- |
| Web | `/assets/index-Gk7cAt2Z.js` | `5a98107bce15a77851732ef77da517c69b9ac101` |
| API | MoQ 预分配观看授权和同源 WSS 转接 | `280a539d080e80f337ba8bfb275d29efb85c17c4` |
| Windows 稳定渠道 | [0.1.109](https://meet.babagan.cloud/downloads/clients/windows/0.1.109/BabaganClientSetup-0.1.109.exe)，发布序号 110 | `280a539d080e80f337ba8bfb275d29efb85c17c4` |
| Android 稳定渠道 | [0.1.29](https://meet.babagan.cloud/downloads/clients/android/0.1.29/Babagan.apk)，版本码和发布序号均为 30 | `760abced0be4d0079807ee1720e4f5cb9117da48` |

杭州 `/opt/babagan-web-meeting/var/releases/` 下，`update-20261229T231449Z-1432710` 只更新 Web，`update-20261229T223730Z-1419516` 更新 Web 和 API。两份发布记录均通过验收，回滚脚本和数据库备份摘要已核对。07:28 从公网复核入口和两条客户端渠道。Windows 自动升级健康，Android 安装包未变。[MoQ、SFU 与移动端验收](../acceptance/moq-physical-2026-12-30.md)

当时 API 构建包含 Linux 版 `moq-transport` 和许可证，18:39 后已移除。该次发布源码包含支持 Windows 三件制品的发布器。07:15 更新后服务器剩余空间约 9.7 GiB，低于下一次发布的 10 GiB 预检要求。先按生产保留策略核查空间并预留构建余量。保留本次及上一版的镜像、源码、备份和回滚入口。

### 此前版本

2026-12-30 03:48 仅发布 Windows 0.1.108。

| 运行项 | 已核验版本或入口 | 构建提交 |
| --- | --- | --- |
| Web | `/assets/index-BkVOxmk2.js` | `f4782d549ee78a5dc203beb7f5e24086fcedf40c` |
| API | 共享者离会后重新授权与旧通知处理 | `efa101f810150f65d0e5c625d0e9acc7c226df47` |
| Windows 稳定渠道 | [0.1.108](https://meet.babagan.cloud/downloads/clients/windows/0.1.108/BabaganClientSetup-0.1.108.exe)，发布序号 109 | `11b96a04250c0495ba00af5afb6993587ba57c25` |
| Android 稳定渠道 | [0.1.29](https://meet.babagan.cloud/downloads/clients/android/0.1.29/Babagan.apk)，版本码和发布序号均为 30 | `760abced0be4d0079807ee1720e4f5cb9117da48` |

杭州 Windows 稳定渠道已发布 0.1.108，新增系统卸载登记，第三方源码单独提供。已复核公网七个文件的完整摘要、签名和首页入口。本机从 0.1.107 自动升级后启动健康，注册表和开始菜单卸载入口均已验证。[更新与安装验收](../acceptance/windows-installation-2026-12-30.md)

本次的三文件发布器保存在杭州主机 `/opt/babagan-web-meeting/var/releases/windows-0.1.108-11b96a0/scripts/publish-client-release.py`。下次 Windows 发布时若 Web 仍为 `f4782d5`，继续使用这份已核验发布器与受信任部署中的原公钥。旧 Web 版本随带的发布器只识别两个文件。线上 Web、API、Android 未变。

2026-12-29 19:10 仅更新 Web，修复 MoQ 连接失败时的共享中断。

杭州 Web 于 19:10:49 通过验收。发布记录为 `/opt/babagan-web-meeting/var/releases/update-20261229T111005Z-1235577/release.json`，同目录已核对回滚脚本与数据库备份摘要。公网客户端入口、主脚本、`screen-moq-media-C73wbwyJ.js`、CSS 和 assetlinks.json 与本地构建一致。五项服务健康，Cloudflare SFU API 检查通过。归档在本机 `Babagan/release-archives/web-api/f4782d5`。本次代码由本地提交通过增量 bundle 部署。

现场 18:08 至 18:12 的 MoQ 发布和订阅取址均返回 200。本机 Edge 和 Chrome 直连 Cloudflare 时，WebTransport 握手约 4 秒后报 `QUIC_NETWORK_IDLE_TIMEOUT`。共享端重试后可切换至 Cloudflare SFU，观看端可临时使用 coturn。已用本地 MoQ SDK 回环、模拟 SFU 信令和本地 TURN 测试验证画面与音轨。公网纯 MoQ 及原设备双端复测仍待确认。[MoQ 连接与恢复](../04-deployment-and-operations.md#cloudflare-moq-屏幕共享)

2026-12-29 17:41 更新 Web 和 Windows，API 和 Android 保持原版本。Web 入口为 `/assets/index-BP5VRsWs.js`，构建提交为 `f1763b2e7188228892b6fe2d75be68b6ca9a400b`。

杭州 Web 于 17:40:15 通过验收。发布记录为 `/opt/babagan-web-meeting/var/releases/update-20261229T093928Z-1208937/release.json`，同目录已核对 `rollback.sh` 和数据库备份摘要。切换前没有开放会议或近期活跃远控。部署期间一次公网首页请求超时，随后首页和就绪检查均返回 200。公网 JS、CSS 和 assetlinks.json 与本地构建一致，五项服务健康，Cloudflare SFU API 检查通过。

Windows 稳定渠道已核对首页入口、更新清单和发布清单签名。公网完整下载的 EXE 和 ZIP 均与本机归档一致，无待恢复的 Windows 发布事务。真实网络下的共享声音和远控表现待双端升级后复测。参见[共享声音、视频恢复与远控输入验证](../acceptance/screen-audio-control-2026-12-29.md)。

2026-12-29 03:47 更新 Web、Windows 0.1.106 和 Android 0.1.29。杭州 Web 发布记录为 `/opt/babagan-web-meeting/var/releases/update-20261228T194618Z-987569/release.json`，同目录已核对 `rollback.sh`。公网静态文件、稳定渠道签名和三个完整下载均已核验，五项服务健康。Android 的 Cloudflare 原生播放器增加补包等待，Windows 采集组件保留已协商的关键帧反馈。真机 1080p60 和音画同步待复测。[Cloudflare SFU 补包与发布验收](../acceptance/cloudflare-delivery-2026-12-29.md)

2026-12-28 16:43:21 杭州 Web 和 API 通过验收。发布记录为 `/opt/babagan-web-meeting/var/releases/update-20261228T084225Z-810551/release.json`，同目录已核对 `rollback.sh`，数据库备份摘要匹配。切换前没有开放会议或近期活跃远控。切换时短暂出现 502，随后存活、就绪和会议列表均返回 200。五个服务健康，Cloudflare SFU 检查通过，无待恢复事务。公网 JS 和 CSS 与本地构建一致，JS SHA-256 为 `d6bd40df90ae905948e4f5acdb912c67457030531c8012e1079df9037cc59601`。本机归档位于 Babagan 的 `release-archives/web-api/efa101f`。三端共享回归在本地使用模拟 LiveKit 与真实 WebRTC 验证。

2026-12-28 02:10:58 杭州 Web 和 API 上一版记录为 `/opt/babagan-web-meeting/var/releases/update-20261227T180946Z-578183/release.json`。Windows 和 Android 已发布，两端完整公网下载、签名和首页入口均已核对。参见 [P2P 和远控发布验收](../acceptance/p2p-codec-2026-12-28.md)。

2026-12-28 01:43 仅发布 Android 0.1.27，修复退到后台后因进程回收而丢失登录状态的问题。公网 APK 与签名制品逐字节一致，原版 0.1.26 已自动发现并下载更新。系统安装和重启待手机验收。[发布与验收记录](../acceptance/android-login-2026-12-28.md)

2026-12-28 01:22 仅发布 Windows 0.1.104，修复 UAC 和锁屏期间 NVENC 安全桌面管道的逐字节复制。签名更新清单、发布清单、证明及首页下载索引均与本地归档一致。0.1.103 原版更新器已从公网下载并校验 ZIP。高权限服务修订值不变。参见[构建和升级验收](../acceptance/windows-secure-capture-2026-12-28.md)。

杭州主机的安装目录为 `/opt/babagan-web-meeting`。2026-12-28 00:25 仅更新 Web，调整个人设备远控布局。发布记录位于 `var/releases/update-20261227T162418Z-547720/release.json`，状态为 `deployed-and-verified`。同目录保留 `rollback.sh`。公网 JS 的 SHA-256 为 `f4f83eed6f5a3a2cdd8076ceb09d86d41eb06397f00f5c8625aae682b91b417f`，CSS 和 JS 均与本地构建一致。五个服务健康。

2026-12-27 05:31 核验当时的 Web 和 API，发布记录位于 `var/releases/update-20261226T212958Z-246839/release.json`，状态为 `deployed-and-verified`。公网脚本 SHA-256 为 `c6d84bf914093699b7b9a1a5c2586e2e82f49fbb54fdc803733ed55ec882d571`。五个服务健康，生产冒烟与 Cloudflare SFU 检查通过。上一版 Web 和 API 为 `6709fed`，记录位于 `var/releases/update-20261226T205424Z-234226/`。Polo 的 `babagan-witness-v4.service` 独立监听 IPv4 UDP 3479。杭州生产 API 通过 6 个源端口测试，5 个取得有效回执，错端口与撤销票据均被拒绝。

两个稳定渠道的公网清单均已用固定公钥验签。Windows 安装器、更新 ZIP 和 Android APK 均返回 HTTP 200，响应长度与签名清单一致。Android 安装证书沿用 0.1.25 的签名身份。发布机在 `Babagan/release-archives/` 留存当前和上一版归档。杭州保留两套回滚入口和旧渠道 0.1.6 下载，清理记录位于本轮发布目录的 `cleanup-e897878.json`。两套 Compose 配置清理后验证通过。真实网络的双 NAT3 直连率待现场复测。

- [生产健康检查](https://meet.babagan.cloud/health/ready)覆盖数据库和 LiveKit API。媒体端口、远控和共享声音单独验收。
- [Windows 发布证明](https://meet.babagan.cloud/downloads/clients/windows-current/release-proof.json)和[Android 发布证明](https://meet.babagan.cloud/downloads/clients/android-current/release-proof.json)用于定位构建。对两个渠道分别用仓库固定的公钥验证 `stable.json` 和 `release-manifest.json`，再对比安装包摘要。更新时同步本表，其他手册引用本表。
- 接手前执行 `git status --short --branch` 和 `git log -1 --oneline`，核实各发布提交是否在目标分支历史中。保护本地未提交的工作。远端缺少线上提交时，先整理经过审查的发布来源。

## 近期改动与排查入口

| 症状或任务 | 核对方法 |
| --- | --- |
| MoQ 回退、开关 VPN 断开、手机收不到画面 | Windows 核对 0.1.109 或更新版本。打开「更多」里的「MoQ 数据」，对照物理直连或 WebTransport、实际编码器和播放帧率。切到 SFU 或 TURN 后检查「WebRTC 数据」。旧的会议服务器转接只应出现在历史记录里。[MoQ 排障与构建说明](../04-deployment-and-operations.md#cloudflare-moq-屏幕共享) |
| 手机中键滚动、缩放或全屏退出 | 在手机上轻点鼠标图标开关滚动，电脑远控全屏按 Esc 退出。[发布和验收记录](../acceptance/remote-controls-2026-12-23.md) |
| 带共享声音的会议远控拖动慢或断音 | 确认 Windows 接收端已到 0.1.98，重新加载会议页。区分输入确认时间、解码后画面等待和音频迟到。[远控复测与发布](../acceptance/meeting-control-audio-2026-12-22.md) |
| 视频丢包为零但共享声音短暂中断 | 查看接收端是否已更新至 Windows 0.1.97。记录发生前后的音频丢包、迟到、补偿时长和队列溢出增量。[共享声音连续性复测](../acceptance/meeting-audio-2026-12-22.md) |
| 先入会后开始共享，画面正常却没有电脑声音 | 两台 Windows 都核对实际运行版本，优先确认接收端已到 0.1.93。检查选源音轨、共享音量和原生输出时间戳。[声音回归记录](../acceptance/meeting-audio-2026-12-16.md) |
| 手机观看正常，授权后拖动延迟大 | 0.1.92 调整会内远控播放。记录远控状态、输入确认、实际呈现和音频修复窗口。[远控测量](../p2p-interactive-latency.md) |
| 网卡变化、丢包或有 IPv6 却没直连 | Windows 0.1.100 修复仅有 ULA 时的 IPv6 绑定、STUN 选择和公网端口验证。区分普通 ICE、双方见证通过的地址族和最终候选。[验收范围](../acceptance/windows-ipv6-2026-12-25.md) · [增强协商](../p2p-punch-signaling.md) |
| 麦克风杂音或静音恢复 | 0.1.91 对应网页引入本地 RNNoise，检查 Worklet、WASM 和原生回退。共享声音走独立路径。[音频实现](../03-implementation-specification.md#71-音频) |
| 已安装高权限服务，与客户端版本号不同 | 按服务组件修订值、安装回执和运行状态核实是否需升级。[客户端发布](client-releases.md#当前版本与安装) |

## STUN 配置切换

**已于 2026-12-17 00:00:34 通过生产验收。** 新会议获取的 STUN 列表中，IPv4 优先杭州，IPv6 优先香港、备用 Polo。香港只提供 UDP 3478 地址发现。IPv6 UDP 3479 地址见证仍由 Polo 提供，杭州继续负责 IPv4 见证和 coturn。无需更新客户端。

会后任务 `babagan-stun-hk-20261216.service` 已完成。发布器用原镜像重建 API 和 Web，并通过临时会议校验已认证的公网 `ice-servers` 响应。复查时，两个容器的镜像、Compose 末层 `stun.compose.yml`、普通 ICE 列表和增强采样列表均与发布记录一致。五项服务健康，公网 `/health/ready` 返回 `ready`。[站外复测与验收记录](../acceptance/stun-routing-2026-12-16.md#会议配置上线与复核)

### 核对会后任务

在杭州主机对照本次发布凭据与运行配置。一次性单元结束后可能不再显示，应以 `release.log` 中的 `LIVE VERIFIED`、`applied.json` 的 `verified` 状态和实际运行值为准。

~~~bash
cd /opt/babagan-web-meeting
tail -n 12 var/releases/stun-hk-20261216/release.log
cat var/releases/stun-hk-20261216/applied.json
docker exec babagan-meeting-api-1 printenv P2P_STUN_URLS P2P_PUNCH_STUN_URLS
docker inspect -f '{{.Name}} {{.Image}} {{index .Config.Labels "com.docker.compose.project.config_files"}}' babagan-meeting-api-1 babagan-meeting-web-1
~~~

后续如有新发布，以最新有效配置为准。仅当运行版本、当前覆盖层和候选配置仍匹配且无开放会议时，才能在本次发布目录中执行 `python3 -B activate.py rollback`。保留受限环境备份和数据库快照，勿将整目录复制到公开位置。详见[节点分工与验收](stun-routing.md)。

## 签名材料与本地留存

- 将 Windows、Android 稳定渠道的签名元数据与其引用的原始制品一起归档，记录版本、发布序号、公钥 ID 和哈希；位置以发布机的实际受限备份为准。生产下载挂载目录另含旧渠道、原生分享组件和运行时镜像资源，迁移时完整保存。
- Windows 更新公钥 ID 为 `babagan-ef6f227fa1e57bfc`，Android 更新公钥 ID 为 `babagan-a487661ba62b6601`。对应私钥与 Android 安装签名密钥保留在发布机和受限备份。分发站使用固定公钥校验原有签名。 [发布流程和签名材料](client-releases.md#文件和信任边界)
- 在独立暂存目录使用发布器的 `--dry-run` 校验传输归档。已安装客户端保存发布序号，高序号回退版本需从恢复后的源码构建并用同一身份签名。Web/API 回滚使用本次安装的受保护发布记录。 [预检和发布](client-releases.md#服务器验证与发布) · [服务器迁移](server-migration.md)

## 历史排障记录

2026-12-02 的 Windows 0.1.33（序号 34）、Web `5d4a58a` 与 API `f4505c4` 属于历史基线。以下实测说明按实际硬件和测试版本解读。

### 实测与定位

- Windows 0.1.33 的本地回归覆盖远控输入排队、停止与失效路径。生产已核对签名清单及发布证明，并通过 HTTP HEAD 核对安装器与更新 ZIP 的响应和长度。完整产物的 SHA-256 在发布前核对。
- 当时需要运行完整安装器更新系统服务。现行客户端会检查组件修订值，见[服务升级策略](client-releases.md#当前版本与安装)。原设备的连续点击、授权保持和本地撤销仍需实测。

- 当时的 IPv6 P2P 接收截图显示 1080p60、8.9 Mbps、丢包和卡顿读数为零。这是单次观测。历史 Windows 0.1.23 的 D3D11 本机实测覆盖单观看者 AV1 1080p60 直连和可控限速。端到端画质与设备兼容性按各轮测试的版本、硬件和路径分别记录。[历史实测证据](../acceptance/windows-d3d11-native-rtp-2026-12-01.md) · [媒体链路和复现方法](gstreamer-native-rtp.md)
- 现场出现卡顿时先按 `viewerLinkKey` 对齐共享者与观看者，记录 `actualVideo`、ICE 路径和 `nativeFallback`。沿采集、编码、提交、实收、解码和呈现判断最早失速的阶段。优先查对应会话日志，无法定位时再向用户询问时间和设备。继续使用本机合成窗口复现，生产现场验收由用户执行。 [日志字段和查询](../04-deployment-and-operations.md#屏幕共享掉帧日志)
- 后续发布按具体变更选择组件。网页和日志契约更新依赖各自服务的构建，新的原生助手功能还需要配套的签名 Windows 包。运行已复核提交的更新器，并保留最近回滚材料和旧签名渠道仍引用的版本。 [发布方法](../04-deployment-and-operations.md#4-已有服务器一键更新)
