# Babagan 发布与排障交接

## 接手基线

2026-12-29 03:47 更新 Web、Windows 和 Android，API 保持原版本。以下时间均为香港时间。先核对运行环境，再决定从哪个提交继续工作。部分正式发布来自本机已提交的构建，可能领先于远端 `main`。

| 运行项 | 已核验版本或入口 | 构建提交 |
| --- | --- | --- |
| Web | `/assets/index-DZjn2ga8.js` | `760abced0be4d0079807ee1720e4f5cb9117da48` |
| API | 共享者离会后重新授权与旧通知处理 | `efa101f810150f65d0e5c625d0e9acc7c226df47` |
| Windows 稳定渠道 | [0.1.106](https://meet.babagan.cloud/downloads/clients/windows/0.1.106/BabaganClientSetup-0.1.106.exe)，发布序号 107 | `760abced0be4d0079807ee1720e4f5cb9117da48` |
| Android 稳定渠道 | [0.1.29](https://meet.babagan.cloud/downloads/clients/android/0.1.29/Babagan.apk)，版本码和发布序号均为 30 | `760abced0be4d0079807ee1720e4f5cb9117da48` |

杭州 Web 发布记录为 `/opt/babagan-web-meeting/var/releases/update-20261228T194618Z-987569/release.json`，同目录已核对 `rollback.sh`。公网静态文件、稳定渠道签名和三个完整下载均已核验，五项服务健康。Android 的 Cloudflare 原生播放器增加补包等待，Windows 采集组件保留已协商的关键帧反馈。真机 1080p60 和音画同步待复测。[Cloudflare SFU 补包与发布验收](../acceptance/cloudflare-delivery-2026-12-29.md)

### 此前版本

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
