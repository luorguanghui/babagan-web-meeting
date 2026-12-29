# Windows / Android 客户端发布

会议网页和原生软件包有各自的发布流程。用户从 [Babagan 主页](https://meet.babagan.cloud/#downloads) 下载对应的安装包，客户端从本站的签名清单检查后续更新。发布机保管私钥，服务器使用仓库内已固定的公钥验签。

## 当前版本与安装

[稳定版号、发布序号与构建提交](babagan-handoff.md#接手基线)统一在交接页维护。安装使用[官网当前版本](https://meet.babagan.cloud/#downloads)。准备新版本前重新核对目标渠道的公网签名清单，不能仅从源码版本或下方历史序号递推。

| 变更 | 如何生效 | 如何验证 |
| --- | --- | --- |
| Web 界面、播放策略与音频工作线程 | Windows 和 Android 客户端在页面空闲时自动加载新版网页 | 对照首页入口哈希和实际加载的静态资源 |
| Windows GStreamer、UDP 引擎、宿主桥接 | 下载并应用签名更新，在空闲状态重启 | 核对实际运行的客户端版本、收发器及媒体路径 |
| Windows 高权限服务、Agent、安全桌面采集 | 已安装服务按组件修订值判断升级，需用户确认 UAC。首次启用可使用客户端入口或完整安装器 | 检查服务状态、安装回执、用户拒绝后的普通桌面操作及停止授权 |
| Android 原生采集、系统权限、画中画 | 安装同签名的 APK，按系统提示确认 | 核对版本码、投屏授权、音频路由和画中画 |

Windows 的 `serviceRevision` 标识服务组件。已安装服务的修订值与随包值不同且版本更旧时，当前客户端在普通桌面、健康检查完成且空闲后可以请求升级。同一修订值会记录自动尝试，取消后可使用客户端中的“更新 UAC/管理员远控服务”再次操作。安装损坏或需更改 WebRTC UDP 防火墙选项时使用完整安装器。只更新播放器时，服务版本号可以保持原值。实现见 [Client.cs](../../apps/desktop/windows/Client.cs)、[PrivilegedProtocol.cs](../../apps/desktop/windows/PrivilegedProtocol.cs)。

### 仅发布网页

客户端首次加载含自动更新功能的网页后，前台空闲页面每分钟检查一次 `/index.html`，切回前台或网络恢复时也会检查。入口脚本或样式文件名变化后，页面先确认新资源可用，再保留当前路径和原有参数，带上 `webVersion` 重新加载。会议、远控、设备授权和未完成的表单会推迟刷新。普通浏览器页面继续由用户自行刷新。

首次发布此功能时，已经打开的旧页面需要重新加载一次。若本次发布同时启用共享者发起的直连探测，还需发布支持 `direct-probe` 的 API。

### 近期发布索引

| 版本 | 主要改动 |
| --- | --- |
| Windows 0.1.105、Android 0.1.28 和配套 Web/API | 改善双端端口预测和多出口打洞。修复个人远控因启动超时误换编码的问题。[发布与验收](../acceptance/p2p-codec-2026-12-28.md) |
| Android 0.1.27 | 退至后台时持久化 WebView 登录与退出状态。[构建、发布与升级验收](../acceptance/android-login-2026-12-28.md) |
| Windows 0.1.104 | 安全桌面帧直接读入 GStreamer 缓冲区，修复 NVENC 卡顿。隔离 Rust 工具链缓存。[构建和升级验收](../acceptance/windows-secure-capture-2026-12-28.md) |
| Windows 0.1.101 和配套 Web/API | 普通 ICE 并行采样 IPv4 和 IPv6，优化 IPv4 打洞重试，记录 IPv6 采样状态和普通直连的地址族。[发布与验证](../acceptance/windows-dual-stack-2026-12-25.md) |
| Windows 0.1.100 | 修复物理网卡只有局域网 IPv6 地址时的直连问题，支持通过见证服务验证 NAT66 映射端口。[发布与验证](../acceptance/windows-ipv6-2026-12-25.md) |
| Windows 0.1.99、Android 0.1.24 和配套 Web | 手机支持双指缩放、画面平移和中键滚动开关。电脑远控全屏隐藏控件，个人设备的本机停止入口移至托盘。[验收与回滚](../acceptance/remote-controls-2026-12-23.md) |
| Windows 0.1.98 和配套 Web | 会议远控优先显示最新画面，独立调度共享音频。Android WebView 在支持分轨的远控中保留音频缓冲。[复测与发布记录](../acceptance/meeting-control-audio-2026-12-22.md) |
| Windows 0.1.97 | 缓解视频修复和音频包集中到达时的共享声音截断，增加原生播放统计。[复测与发布记录](../acceptance/meeting-audio-2026-12-22.md) |
| Windows 0.1.93 | 校准共享 Opus 采集时间，限制单轨异常校时。[复现与验证](../acceptance/meeting-audio-2026-12-16.md) |
| Windows 0.1.91–0.1.92 及配套 Web | 麦克风增强、共享音画播放保护、会议远控拖动延迟 |
| Windows 0.1.89–0.1.90、Android 0.1.14 | 客户端导航和浮层、Android 画中画、Windows 物理接口选择 |
| Windows 0.1.85–0.1.88 | 已装服务的协同升级、GPU 安全桌面采集、输入调度和丢包恢复 |
| Windows 0.1.75–0.1.83 | 原生视频 RS-FEC 与 RTX、丢包反馈、播放队列和权限切换；中间版本含回退，以现行实现为准 |

以下早期记录用于追溯，旧版下载可能已按保留策略下线。恢复旧行为仍要用新版本号和更高序号重新发布。

### Windows 0.1.74 和 0.1.73 发布记录

Windows 0.1.74（序号 75）构建于 `3844037b4f762998222ec31f00f9396ec8e9950c`。Windows 原生 RTP 接收端每 150 ms 汇总 TWCC 反馈，减少画面快速变化时乱序包导致的误降码率。适用场景包括会议屏幕共享和个人远控，传输覆盖 P2P 直连与 TURN 中继。观看端更新后重启客户端并重新连接。 [媒体链路与复测结果](gstreamer-native-rtp.md#windows-0174-的历史拥塞反馈)

Windows 0.1.73（序号 74）构建于 `8b1feaa92a1ba1b004e8c554953f64b01961575a`，恢复原生画面的独立远控光标与接收统计，并依据完整交付窗口帮助 NVENC 从短暂拥塞中恢复。 [Windows 0.1.73 安装包](https://meet.babagan.cloud/downloads/clients/windows/0.1.73/BabaganClientSetup-0.1.73.exe)

### Windows 0.1.33 发布记录

2026-12-02 发布 Windows 0.1.33（序号 34），构建提交为 `5d4a58a91cd62cc3a69ca4ee2e2057c4e4293116`。该版将 Windows 远控输入移出 WebView2 界面线程，高权限 Agent 在独立线程执行输入。

### Windows 0.1.32 发布记录

Windows 0.1.32（发布序号 33）的构建提交为 `f4505c4b0d98da77d6b17345f51c59edcee9bc03`，涉及原生 AV1 码率恢复和诊断。当时的签名发布材料与 0.1.33 一并归档。 [签名材料留存](babagan-handoff.md#签名材料与本地留存)

### 较早的发布记录

2026-12-01 发布了 **Windows 0.1.23（发布序号 24）**、网页和日志 API，构建提交均为 `40de64285c3c4a9765f897f2ed5ad0b4380129e6`，基于 D3D11 候选 `e93c8c2`。原生整屏共享在显存内完成采集、缩放、转色和 NVENC 输入，GStreamer 负责 WebRTC RTP。日志 API 接收实际编码器、编码格式和媒体协议字段。 [Windows 0.1.23 安装包](https://meet.babagan.cloud/downloads/clients/windows/0.1.23/BabaganClientSetup-0.1.23.exe) · [生产发布记录](gstreamer-native-rtp.md#生产发布)

同日清理了 20 个已退出下载清单的历史 Windows 客户端版本。服务器保留 0.1.23、回滚所需的 0.1.22 和旧签名渠道仍引用的 0.1.6。

2026-12-01 发布了 **Windows 0.1.22（发布序号 23）**和配套网页，两者的构建提交均为 `64188c329c509ae1355fb6d5a8212050c5dcbd16`。Windows 原生屏幕共享保留 NVENC 编码，由 GStreamer 发送 WebRTC RTP。 [Windows 0.1.22 安装包](https://meet.babagan.cloud/downloads/clients/windows/0.1.22/BabaganClientSetup-0.1.22.exe) · [生产发布记录](gstreamer-native-rtp.md#生产发布)

2026-11-30 发布了 **Windows 0.1.21（发布序号 22）**、对应网页和信令 API，同一构建提交为 `8704ddce812b41cdb9184b19cca1a5b36b87fcf5`。纯 NVENC 时减少共享端本地预览的裸帧传输。有 RTP 或 SFU 观看时恢复完整供帧。自动模式下健康的 TURN 连接可原地发起一次直接路径重探。 [Windows 0.1.21 安装包](https://meet.babagan.cloud/downloads/clients/windows/0.1.21/BabaganClientSetup-0.1.21.exe) · [实测及生产发布记录](https://github.com/luorguanghui/babagan-web-meeting/blob/ef998fedfb238ec0a8b4a29a9a27d1d138c9754b/docs/superpowers/specs/2026-11-30-native-sharing-p2p-next-design.md#生产发布)

同日生产网页更新至 `90fa23d68717243c8b1650f6b434c345cec769c4`，修复 NVENC 码控反馈和解码器重建，并减小 H.265 在 TURN 上使用的 SCTP 分片。Windows 0.1.21 用户可重开客户端加载新版网页。 [实测及生产发布记录](../acceptance/nvenc-0.1.21-turn-startup.md#生产发布)

同日生产网页更新至 `5acd9e36f25aa9da40e27acec1106abdee17dc0e`，修复 Windows 小窗、P2P 协商与静止画面误重连、远控输入积压。Windows 0.1.21 客户端重开即可加载新版。 [实测及生产发布记录](../acceptance/screen-share-interaction-recovery-2026-11-30.md#生产发布)

### Windows 0.1.20 发布记录

2026-11-30 发布了 **Windows 0.1.20（发布序号 21）**、对应网页和日志 API，构建提交为 `68f65918ee6d83c28b805853756dd628a053b15a`。本版修复原生 NVENC 的分片入队和编码器交接，H.265 VBV 设为 90 ms。 [Windows 0.1.20 安装包](https://meet.babagan.cloud/downloads/clients/windows/0.1.20/BabaganClientSetup-0.1.20.exe) · [验收记录](../acceptance/nvenc-keyframe-repair.md)

同日网页单独更新至 `fa4c7de53a5adb8ba23a281a135106f506fe19fe`，修复原生共享声音在视频分片之间的发送调度和音视频播放时钟。使用 Windows 0.1.20 或 Android 客户端时，重开客户端即可加载新版网页。 [生产发布记录](../acceptance/nvenc-keyframe-repair.md#共享声音修复的生产发布)

同日网页更新至 `ecf0aa788bdb7aa57b95f01dc5e84017934180b1`，修复 ICE 候选处理顺序、原生视频通道积压、共享声音播放间断和远控触控板切换跳点。客户端重开即可加载新版。 [生产发布记录](../acceptance/reference-library-review-2026-11-30.md#生产发布)

### Windows 0.1.19 发布记录

2026-11-30 发布了 **Windows 0.1.19（发布序号 20）**、对应网页及日志 API，构建提交为 `134adfa0865ed5476166f7999b70fcd65affe6f9`。原生 NVENC 新增 200 ms 关键帧时限、按链路压力补发缺片和分阶段卡顿记录。 [Windows 0.1.19 安装包](https://meet.babagan.cloud/downloads/clients/windows/0.1.19/BabaganClientSetup-0.1.19.exe) · [验收记录](../acceptance/nvenc-keyframe-repair.md)

### Windows 0.1.18 发布记录

2026-11-30 发布了 **Windows 0.1.18（发布序号 19）**，构建提交为 `a1c34284a3ca17ef765275e33464bb94bf84fbdf`，AV1 NVENC 的 VBV 恢复为 100 ms。对应网页使用构建 `63ecc72`。 [Windows 0.1.18 安装包](https://meet.babagan.cloud/downloads/clients/windows/0.1.18/BabaganClientSetup-0.1.18.exe)

### Windows 0.1.17 发布记录

2026-11-30 发布了 **Windows 0.1.17（发布序号 18）** 和对应网页，构建提交为 `63ecc7213883edfed2633aa2b3c9b28679b92881`。本次发布基于 `597e231`，将 AV1 NVENC VBV 调到 200 ms，每名观看者起播上限为 8 Mbps。 [Windows 0.1.17 安装包](https://meet.babagan.cloud/downloads/clients/windows/0.1.17/BabaganClientSetup-0.1.17.exe)

### Windows 0.1.16 发布记录

2026-11-30 发布了 **Windows 0.1.16（发布序号 17）** 和对应网页，构建提交为 `6190d997deac0daebba400cea2b6a48a8eb8cf9a`。网页和原生采集助手恢复到 `5add902`，发布包使用新的版本号以便 0.1.15 客户端升级。日志 API 构建为 `ed06959`，Android 稳定版为 0.1.6。 [Windows 0.1.16 安装包](https://meet.babagan.cloud/downloads/clients/windows/0.1.16/BabaganClientSetup-0.1.16.exe)

此前发布的 Windows 0.1.15（序号 16）使用 Phase 1 补丁和构建提交 `8f3373b`，随后由恢复版接替。

### Windows 0.1.14 发布记录

2026-11-30 发布了 **Windows 0.1.14（发布序号 15）**、对应网页和支持新日志字段的 API，构建提交为 `ed06959d4a1981ee921817de08e2d91578a610a3`。Android 当前版本为 0.1.6（发布序号 7）。

| Windows 0.1.14 文件 | SHA-256 |
| --- | --- |
| `BabaganClientSetup-0.1.14.exe` | `0134e9d6f171936824027f131f22fb0a4bdb4c739c49cbd71198a06b0e87842a` |
| `client.zip` | `82488995ce7b0553d90e11c66a64d1c88b70d31ad355984d771fb2ae968cb183` |

官网 Windows 0.1.7 至 0.1.13 从 `windows-current/stable.json` 检查更新，空闲时准备更新，下次启动生效。Windows 0.1.6 及更早版本，以及带原公钥的 0.1.7 试用包，可通过安装器迁移到当前签名渠道。 [官网 Windows 0.1.14 安装包](https://meet.babagan.cloud/downloads/clients/windows/0.1.14/BabaganClientSetup-0.1.14.exe)

Windows 安装器自带采集助手，按需复用或下载 Node.js、FFmpeg 和 WebView2。在支持原生采集的单显示器上用 P2P 共享整屏，共享编码选“自动”，默认依次尝试 AV1、H.265 和 H.264 NVENC。需要优先使用 H.265 时，在高级设置的“屏幕编码方式”选择“H.265 → H.264 → AV1”。每名观看者独立协商，可在连接信息中查看实际使用的 `av1_nvenc`、`hevc_nvenc` 或 `h264_nvenc`。原生硬件候选均无法使用时，该连接尝试浏览器编码。Cloudflare SFU 使用浏览器编码。

0.1.14 针对多名观看者同时开始接收 NVENC 的情况，先探测可交付速率，再按每人上限调整码率。升码率时可在新关键帧就绪后交接。网页与 API 同步增加逐观看者反馈和回退日志字段。[双观看者复现记录](../acceptance/nvenc-cold-start-0.1.14.md) · [日志字段](../04-deployment-and-operations.md#屏幕共享掉帧日志) · [发布故障与处理](../acceptance/nvenc-cold-start-0.1.14.md#发布中遇到的问题与处理)

Android 0.1.6 用户可退出会议并重新打开客户端，载入支持 NVENC 接收反馈和日志上传的新版网页。 [手机验收步骤](android-client-testing.md)

## 文件和信任边界

当前版与最近回滚版的本地签名归档、离线验签命令和生产构建记录集中在交接页。 [当前发布交接](babagan-handoff.md#签名材料与本地留存)

以 `/downloads/clients/` 为公共根目录。Windows 和 Android 均从 0.1.7 起使用各自的 `windows-current/stable.json` 和 `android-current/stable.json`。旧版分别读取 `windows/stable.json` 和 `android/stable.json`。主页优先使用两个独立渠道下的 `catalog.json`，各平台尚无独立下载索引时回退到根目录的历史索引。

`node scripts/prepare-client-release.mjs --windows-only` 生成以下目录。每次上传完整目录。

```text
<Windows 暂存目录>/
  windows/<版本>/client.zip
  windows/<版本>/BabaganClientSetup-<版本>.exe
  windows-current/stable.json
  windows-current/release-manifest.json
  windows-current/release-proof.json
  windows-current/catalog.json
```

| 文件 | 用途 |
| --- | --- |
| `BabaganClientSetup-<版本>.exe` | 首次安装和跨签名公钥迁移，由用户从主页运行。 |
| `client.zip` | 已安装 Windows 客户端自动下载的更新载荷，内含客户端与采集助手。 |
| `third-party-sources.zip` | 0.1.108 起与安装器同目录提供的修改版媒体库源码、补丁和重建说明。客户端不自动下载。 |
| `stable.json` | 客户端校验的签名清单，记录版本、序号、更新 ZIP 地址、大小和 SHA-256。 |
| `release-manifest.json` | 发布器验签的清单，记录构建提交和各发布文件的精确路径、大小与 SHA-256。 |
| `release-proof.json` | 记录提交、序号、公钥身份和签名清单的摘要，用于核对发布材料。 |
| `catalog.json` | 主页下载索引，发布器会从签名发布清单推导并核对其内容。 |

`stable.json` 和 `release-manifest.json` 使用 RSA-3072 / SHA-256。发布器对 `payloadBase64` 解码后的原始字节验签。文件变更会产生新哈希和新签名，现有签名只能用于它认证的清单。

Windows 发布器和安装器使用可信检出中的 `scripts/windows-update-public-key.json`。对应私钥在发布机的受限目录使用和备份。默认文件为 `%LOCALAPPDATA%/Babagan/signing/windows-update-private.pem`，也可用 `BABAGAN_WINDOWS_UPDATE_KEY` 指定已有文件。`node scripts/client-release-tools.mjs --init-key --windows-only` 用于首次建立签名身份。已有公钥时，发布机沿用与其配对的原私钥，初始化工具会拒绝替换身份。

历史联合发布材料使用 `scripts/client-update-public-key.json`，其 Windows、Android 稳定清单和 APK 保留在原地址。Android APK 的安装签名证书和 Android 更新清单使用不同的签名身份。继续发布历史渠道需要与其中各已安装客户端匹配的密钥和构建产物。

`node scripts/prepare-client-release.mjs --android-only` 将 APK 放在 `android/<版本>/Babagan.apk`，将四份元数据放在 `android-current/`。当前渠道使用 `scripts/android-update-public-key.json` 验签，默认私钥为 `%LOCALAPPDATA%/Babagan/signing/android-update-private.pem`，也可用 `BABAGAN_ANDROID_UPDATE_KEY` 指定已有私钥。首次建立签名身份时运行 `node scripts/client-release-tools.mjs --init-key --android-only`。后续版本沿用与已固定公钥配对的私钥和 0.1.7 的 APK 签名证书。

## 首次启用持久下载目录

首次装好应用或换机时先核对完整下载种子，迁移现站时按[跨主机迁移](server-migration.md)备份整个下载根目录。此步骤只需在引入下载卷时执行一次。默认宿主目录是 `/opt/babagan-web-meeting/var/downloads`；`infra/client-downloads.override.yml` 只向 `web` 容器添加 `/srv/downloads:ro` 挂载。此挂载会遮盖镜像内同一路径，所以先复制**当前运行容器中的完整下载目录**，包括原生分享组件、旧安装器以及 `runtime/`，再启用挂载。不要用空目录直接覆盖。

下面以 Debian 服务器的既有项目为例。保持实际运行的 Compose 文件链和生产 env 文件；不得用基础 compose 文件覆盖现有部署覆盖项。命令中的 `docker cp` 从运行中的只读下载目录取种子，`cp -a -n` 保留宿主目录已有文件，不删除或覆盖它们。

```bash
set -euo pipefail
cd /opt/babagan-web-meeting
web_id="$(sudo docker ps --filter label=com.docker.compose.project=babagan-meeting \
  --filter label=com.docker.compose.service=web --format '{{.ID}}')"
test -n "$web_id"
test "$(printf '%s\n' "$web_id" | wc -l)" -eq 1
active_files="$(sudo docker inspect -f '{{ index .Config.Labels "com.docker.compose.project.config_files" }}' "$web_id")"
test -n "$active_files"
IFS=',' read -r -a file_list <<< "$active_files"
compose_files=()
for file in "${file_list[@]}"; do
  test -f "$file"
  compose_files+=(-f "$file")
done

sudo install -d -m 0755 /opt/babagan-web-meeting/var
seed="$(sudo mktemp -d /opt/babagan-web-meeting/var/download-seed.XXXXXX)"
sudo docker cp "$web_id:/srv/downloads/." "$seed/"
sudo install -d -m 0755 /opt/babagan-web-meeting/var/downloads
sudo cp -a -n "$seed/." /opt/babagan-web-meeting/var/downloads/

sudo docker compose --env-file infra/.env.production "${compose_files[@]}" \
  -f /opt/babagan-web-meeting/infra/client-downloads.override.yml config --quiet
sudo docker compose --env-file infra/.env.production "${compose_files[@]}" \
  -f /opt/babagan-web-meeting/infra/client-downloads.override.yml \
  up -d --no-deps --no-build web
```

保留这份种子备份，记录时间、原容器 ID、实际 Compose 文件链及下载目录大小。若环境使用其他 env 路径或 `CLIENT_DOWNLOADS_ROOT`，以上命令和发布命令需使用同一配置。下载目录及其父目录只能由受信任的部署账户写入；Web 容器只读挂载。发布器拒绝路径上的符号链接、Windows junction / reparse point，但不能防止拥有相同宿主目录写权限的管理员同时修改目录。

重建后检查容器的 `/srv/downloads` 挂载为只读，分别请求一个旧安装器和一个运行时文件并比对原 SHA-256。`scripts/update.sh` 会沿用运行容器的 Compose 链；后续手动部署也必须包含此 override。覆盖文件设置 `create_host_path: false`，路径缺失时应报错，不能悄悄创建空下载目录。

运行时文件继续存放于宿主 `downloads/runtime/`。Windows WebView2 的固定版本、文件名、大小和 SHA-256 以 `apps/desktop/windows/runtime-artifacts.json` 为准；Node / FFmpeg 沿用现有固定镜像和来源记录。客户端发布器只处理 `downloads/clients/`，不会替换或清理运行时文件。

## 构建和签名 Windows 下一版本

1. 更新 `apps/desktop/windows/Package.cs` 的 `Version`，同步 `AssemblyInfo.cs` 的三个程序集版本字段。
2. 提交源码并在干净检出中构建。用可信公钥验证 `windows-current/stable.json`。选择高于该渠道当前值的新版本号和发布序号 `sequence`，并用同一序号构建和签名。
3. 在配置了现有 Windows 签名私钥的发布机运行。构建和签名使用同一个序号。0.1.108 起，Windows 完整构建同时生成安装器、自动更新包与第三方源码包。

```powershell
$releaseSequence = [int](Read-Host '输入已核对的 Windows 发行序号')
./scripts/prepare-gstreamer-runtime.ps1
./scripts/build-desktop-client.ps1 -Sequence $releaseSequence -GStreamerRuntime output/gstreamer-portable
node scripts/prepare-client-release.mjs --windows-only --sequence $releaseSequence `
  --destination "output/client-releases/windows-$releaseSequence"
```

`output/client-releases/windows-<序号>` 是上传目录。`release.json` 记录 Windows 构建使用的公钥身份，签名工具核对该身份和各文件哈希。已发布的版本文件保持不可变，有内容变更时发布更高版本和序号。涉及宿主桥接、权限或原生行为的变更使用新的客户端版本，网页改动沿用网页发布流程。

**第一次发布 0.1.108 或后续版本时，使用含此次变更的 `scripts/publish-client-release.py`**。旧发布器只接受两项，新发布器同时兼容早期两项清单和新版三项清单。预演应报告 3 个文件。确认版本目录包含 `third-party-sources.zip`，其哈希与安装包内 `THIRD-PARTY-NOTICES.txt` 一致。下载页仍指向 EXE，客户端仍通过同一签名渠道只下载 `client.zip`。归档三项，发布验收时检查三个下载地址。变更构建或发布脚本后运行 `node --test scripts/windows-payload.test.mjs scripts/client-release-tools.test.mjs` 和 `python -B scripts/publish-client-release.test.py`。

## 构建和签名 Android 下一版本

在 `apps/android/app/build.gradle` 增加 `versionName` 和 `versionCode`，提交后从干净检出构建。用 Android 可信公钥验证 `android-current/stable.json`，确认新 APK 的 `versionCode` 高于旧安装，并为签名清单选择高于该渠道当前值的发布序号。在 Android 签名机运行以下命令。

```powershell
$releaseSequence = [int](Read-Host '输入已核对的 Android 发行序号')
$signingRoot = Join-Path $env:LOCALAPPDATA 'Babagan/signing'
./scripts/build-android-client.ps1 -Configuration Release `
  -SigningStore (Join-Path $signingRoot 'babagan-release.p12') `
  -SigningPasswordFile (Join-Path $signingRoot 'store-password.txt')
node scripts/prepare-client-release.mjs --android-only --sequence $releaseSequence `
  --destination "output/client-releases/android-$releaseSequence"
```

上传完整暂存目录。使用同一可信版本的服务器发布器，指定 `--android-only` 和 `scripts/android-update-public-key.json`。先执行 `--dry-run`，再正式发布。发布器通过 `.downloads-android-client-publisher/` 保存事务，恢复时使用 `--recover-only --android-only`。发布后验签 `android-current/stable.json` 和 `release-manifest.json`，核对 APK 的 HTTP 长度，并检查主页下载和 `.well-known/assetlinks.json` 中的证书。0.1.6 或更早版本用户需一次性卸载重装，卸载会清除应用本地数据。

## 服务器验证与发布

将完整目录上传到公开下载目录之外的暂存区，选择本次发布对应的绝对暂存目录。服务器需要 Python 3.10+ 和 `openssl`。上传使用归档时，先与本地 SHA-256 比对，再解包到暂存区。

首次部署后若只有 `current-release.env`，使用该记录确认的本机检出及其配套公钥，直到首次增量更新写入 `current-update.json`。已有增量发布且状态为 `deployed-and-verified` 时按下面的命令定位可信源码。

若状态为 `application-rolled-back`，先按 `serviceCommits.web` 和恢复后的 Web 镜像 ID 核对历史 `update-*/release.json`，使用相符记录目录下的 `source`。恢复至首次完整部署时核对 `current-release.env` 和对应检出。跳过下面从 `rollbackScript` 取路径的赋值，避免误用已回退的候选源码。

生产主检出不一定等于当前网页发布版本。使用部署记录指向的受信任源码目录中的公钥。杭州 Web 仍为 `f4782d5` 时，使用随 Windows 0.1.108 验证过的三文件发布器并比对其摘要。后续 Web 部署包含 `11b96a0` 后可直接使用配套发布器。不要从待发布包中选择发布器或公钥。首次下载卷迁移已经完成，后续客户端发布无需重启网页容器。

```bash
python3 --version
openssl version
read -r -p '本次 Windows 发布暂存目录的绝对路径: ' client_staging
test -d "$client_staging"
release_source="$(sudo python3 -c 'import json,pathlib; r=json.load(open("/opt/babagan-web-meeting/var/releases/current-update.json")); print(pathlib.Path(r["rollbackScript"]).parent / "source")')"
publisher="$release_source/scripts/publish-client-release.py"
if [ "$(sudo git -C "$release_source" rev-parse HEAD)" = f4782d549ee78a5dc203beb7f5e24086fcedf40c ]; then
  publisher=/opt/babagan-web-meeting/var/releases/windows-0.1.108-11b96a0/scripts/publish-client-release.py
  echo "deb86fd3ab0ead8429f8e74b25676602758e5cb3979c236c2fdd7998dede3157  $publisher" | sudo sha256sum -c - || exit 1
fi
sudo python3 "$publisher" "$client_staging" \
  --windows-only --public-key "$release_source/scripts/windows-update-public-key.json" \
  --downloads-root /opt/babagan-web-meeting/var/downloads --dry-run || exit 1

sudo python3 "$publisher" "$client_staging" \
  --windows-only --public-key "$release_source/scripts/windows-update-public-key.json" \
  --downloads-root /opt/babagan-web-meeting/var/downloads
```

`--dry-run` 验证全部签名、严格 schema、公钥身份、平台和同域固定路径、大小/哈希、目录边界、既有版本不可变性及发布序号；不创建下载目录、锁或状态文件。它是某一时刻的预检，正式发布会加排他锁并重新检查目标。可通过 `--public-key` 指定**可信部署来源**的公钥文件，通过 `--openssl` 指定 OpenSSL 可执行文件。

正式发布按以下顺序进行：

1. 验证签名更新清单和发布清单，核对该版本的全部文件、发布证明及主页下载索引。
2. 获取宿主排他锁，恢复任何上次未完成的事务，再检查当前版本/序号。
3. 先复制不可变版本文件，在复制过程中再次检查 SHA-256 / 大小，完成 `fsync` 后以不覆盖目标的原子链接发布。相同路径相同内容可重复执行；相同路径不同内容直接失败。
4. 在下载目录外保存元数据备份和事务日志，再逐文件原子替换 `windows-current` 下的发布清单、证明和更新清单，最后替换 `catalog.json`。
5. 写入提交状态并归档日志，返回发布序号和 Windows 版本。

每个 HTTP 清单文件单独原子替换。即使请求在切换期间读到不同批次的索引和更新清单，各自引用的软件包也已经落盘。发布目录应使用支持硬链接和原子替换的文件系统，例如 Debian 本机文件系统。

发布后通过官网取回 `windows-current/stable.json` 和 `release-manifest.json` 验签，核对版本与发布序号。对 ZIP 和 EXE 发出 HTTP HEAD 请求，检查下载地址返回成功且 `Content-Length` 与签名发布清单一致。打开主页确认 Windows 按钮指向新安装器。HTTP HEAD 证明路径可获取及长度一致。上传制品的哈希和签名由发布器核对，客户端实际更新时按签名清单验证内容。需要单独证明公开下载字节时，从官网完整下载对应制品并核对 SHA-256。用实际客户端在空闲时验证下载、安装和重启后的版本。持久下载卷支持软件包发布后直接对外提供，主页代码变更按网页部署流程另行上线。

每次更新验收通过后清理本机暂存与生成文件。按平台和渠道保留当前及上一份已验签的发布归档。[本机清理步骤](local-cleanup.md)

## 中断恢复及错误版本处理

Windows 发布状态保存在 `/opt/babagan-web-meeting/var/.downloads-windows-client-publisher/`。历史联合发布仍使用 `.downloads-client-publisher/`。`pending.json` 包含元数据备份，`history/` 保留提交与回滚记录。进程捕获错误时恢复原元数据，下次正式发布也会先恢复被中断的事务。单独恢复 Windows 发布时运行以下命令。

```bash
sudo python3 "$publisher" \
  --windows-only --public-key "$release_source/scripts/windows-update-public-key.json" \
  --downloads-root /opt/babagan-web-meeting/var/downloads --recover-only
```

有 pending 事务时，dry-run 会明确拒绝，不会偷偷修复。恢复失败时保留日志，先处理磁盘/权限故障，再重试。锁是操作系统锁，进程退出会释放；不要通过删除 `publish.lock` 绕过正在运行的发布器。备份和未被引用的新版本文件均保留，脚本从不递归删除下载目录。

服务器拒绝降低序号或版本号；已发出的序号不能用于不同内容。已经成功发布但有业务缺陷的客户端，应修复后发布**更高版本、更高序号**。不能把旧 feed 复制回来作为常规回滚，因为客户端会记住已接受序号。Windows 本地新版本启动健康检查失败时可恢复前一个本地版本，同时保留序号防重放；这与服务器事务回滚是两个机制。

## 用户体验与验收边界

- Windows 客户端会检查签名清单并安排更新，会议或共享期间暂停大文件下载和版本切换，空闲后应用。首次安装和本次公钥迁移由用户运行官网安装器完成。
- Android 会自动发现、验证和下载兼容更新，并在空闲且前台时提交安装。Android 的“允许此来源安装应用”和系统安装确认仍可能需要用户操作，不能宣称无人值守静默升级。
- 更新清单的 RSA 签名证明更新来源和内容完整性，**不等于 Windows Authenticode 代码签名或受信任 CA 证书**。当前未解决的 Windows SmartScreen / 未知发布者提示不能标为已解决。
- 构建通过、验签通过和服务器发布通过，不等于真实设备的端到端升级验收。Android 真机/可用模拟器实际安装、Windows 旧版升级、会议期间延迟和恢复都需分别留下测试证据。

本地发布器回归测试（新建隔离测试密钥，不访问正式私钥）：

```powershell
python scripts/publish-client-release.test.py
```

Windows 测试会自动尝试 PATH 上的 OpenSSL 或 Git for Windows 自带的 `C:/Program Files/Git/usr/bin/openssl.exe`；也可设置 `OPENSSL`。覆盖签名与安装文件篡改、路径越界/junction、不可变版本冲突、序号回退、并发锁、dry-run、复制期间内容变化、写入失败回滚以及真实子进程突然退出后的恢复。
