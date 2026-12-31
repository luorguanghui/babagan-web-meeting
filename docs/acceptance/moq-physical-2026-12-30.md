# Windows 物理网卡与 Android 观看 Cloudflare MoQ

2026-12-30，北京时间。杭州 Web 与 API 已更新，Windows 稳定版已发布。Android 继续使用已签名的 0.1.29。核对当前线上版本时以[交接手册](../runbooks/babagan-handoff.md)为准。

## 现场与对照

- 04:57 Windows 0.1.108 的一次共享请求约 2.3 秒取得发布地址，约 8 秒后撤回，期间没有发布就绪请求。该机同时有物理以太网、WLAN 与 Meta 虚拟网卡。默认路由下 Chrome 和 Edge 连接 Cloudflare 时出现 QUIC 空闲超时。指定物理 WLAN 后能完成 HTTP/3 和 MoQ 握手。
- 05:04 至 05:06 的 Android 0.1.29 记录中，两个观看窗口各有 16 个无画面样本。客户端可以拿到观看地址，后续曾显示 TURN 画面。旧日志缺少完整的 MoQ 失败阶段，无法只凭这些记录确定手机的具体失败点。
- 开播和观看都要独立连接 Cloudflare，同一 Wi-Fi 也要分别通过传输握手、授权、订阅和解码。使用临时中继交替比较授权顺序。发布者接入后才签发观看授权的 3 轮测试，每轮尝试 4 次均未收到数据，多次在 SETUP 关闭。发布者接入前先签发观看授权的 3 轮都在首轮收到数据。更换广播名称后仍观察到同一差异。这些结果只描述当时的边缘和测试条件。
- 另有发布已获确认、接收端长期没有目录或首帧的情况。单独重试订阅曾持续超过 70 秒仍未出画面。补丁结合观看请求、视频输出和在线名单决定是否重建发布，保留原采集。触发限制和授权条件见[运维手册](../04-deployment-and-operations.md#cloudflare-moq-屏幕共享)。

## 上线及恢复入口

| 时间 | 变更 | 构建提交 | 杭州发布目录或渠道 |
| --- | --- | --- | --- |
| 06:38:49 | Web 和 API | `280a539d080e80f337ba8bfb275d29efb85c17c4` | `update-20261229T223730Z-1419516` |
| 06:44 | Windows 0.1.109 | 同上 | 稳定渠道，序号 110 |
| 07:15:32 | Web 订阅恢复 | `5a98107bce15a77851732ef77da517c69b9ac101` | `update-20261229T231449Z-1432710` |

两次切换前均无开放会议，未发现活动远控。两份 `release.json` 位于 `/opt/babagan-web-meeting/var/releases/` 下的对应目录。已核验两份 `rollback.sh`、数据库备份摘要和 Git 对象完整性。最近一次仅切换 Web，直接回滚该次更新会回到 `280a539` 的 Web。更早版本的 API 回退需另按[部署手册](../04-deployment-and-operations.md)处理。此次没有执行回滚演练或恢复数据库。

公网 Web 入口 `/assets/index-Gk7cAt2Z.js` 的 SHA-256 为 `1a44e260eab6ec614c429d3522ae29c9f2c8352a4e3473088f165b2fdfbdee2e`。入口页、主脚本、`screen-moq-media-DLhzPm-y.js`、CSS 和 `assetlinks.json` 与预构建清单相符。Linux 传输程序可执行，Cloudflare SFU API 检查通过。

| Windows 0.1.109 公网制品 | 字节 | SHA-256 |
| --- | ---: | --- |
| [安装器](https://meet.babagan.cloud/downloads/clients/windows/0.1.109/BabaganClientSetup-0.1.109.exe) | 130819584 | `e7375fc26f9c0ed7be2fa2476fbef7dbe2ca7e6ce977902ae8f6d76e9a6db4dd` |
| [客户端 ZIP](https://meet.babagan.cloud/downloads/clients/windows/0.1.109/client.zip) | 130428609 | `c44a6b5db5632293c296e3bda769b929455f51379d878e087c804022fe30b93d` |
| [第三方源码](https://meet.babagan.cloud/downloads/clients/windows/0.1.109/third-party-sources.zip) | 4043424 | `0345f601f9835d0f05afd1156e45e4825bc4c1159bc14b45f80fe5007840fc80` |

Windows 三个文件均完整下载并比对，稳定更新清单和发布清单均通过固定公钥验签。本机 07:02 从 0.1.108 自动更新至 0.1.109，启动健康，安装目录 680 个文件与发布 ZIP 一致。原高权限服务修订值不变。07:28 再次核对公网 Windows 和 Android 的签名、版本、目录和下载长度。保留两版 Windows 签名归档。需要回退客户端代码时，按[发布流程](../runbooks/client-releases.md)使用更高版本号和发布序号重新签名。

## 实际音视频与网卡

使用临时测试会议、正式杭州 API、真实 Cloudflare 服务以及合成画面和音轨。Windows 用隔离 WebView2 测试宿主调用项目的原生接口和网页收发逻辑，最终复测使用从已安装 0.1.109 核对过的两个传输程序。Android 为独立 Android 17 模拟器，WebView 145。分别测试了带计数器的 WebView 页面和签名 APK 内的正式入会页面。测试没有采集用户桌面或麦克风。

| 条件 | 观测结果 |
| --- | --- |
| Windows 默认路径经过虚拟网卡 | 07:24 两个 MoQ 进程的 UDP 套接字分别使用物理 WLAN 的 IPv4 和 IPv6 地址。07:25 至 07:26 两个 SFU 传输进程使用物理以太网 IPv4。未更改系统路由。 |
| 桌面浏览器两端直连受阻 | 两轮均经杭州 WSS 转接到 Cloudflare MoQ，各 9 秒分别呈现 277、276 帧，检测到音轨信号。转接会增加杭州的带宽占用。 |
| Android 测试页，720p 输入 | 四轮各 12 秒，首帧约 9 秒，分别呈现 139、198、199、186 帧，均检测到画面变化及音轨。 |
| Android 测试页，2560×1440 输入 | 两轮各 12 秒。第一轮直连和目录失败后自动更换发布，首帧约 37.1 秒。第二轮约 9.0 秒。两轮均从 H.264 切到 1280×720 VP8，分别呈现 124、114 帧，音轨有效。结束时视频积压约 2.7、3.4 秒。 |
| Android 0.1.29 正式 APK | 从正常入口静音入会。单独观看时有 20 个 MoQ 转接就绪样本。与 Windows 同时观看时有 55 个就绪样本，诊断页显示 `moqt-18`、会议服务器转接、VP8、1280×720，瞬时呈现约 14 fps，音频约 0.13 Mbps。 |
| 两个观看端，切断 Windows 接收端 | 切断前 25 秒显示 751 帧。Windows 经转接恢复后 20 秒显示 600 帧，有音频。Android 保持观看，发布者沿用原采集且没有重建。 |
| 连续切断共享端两次 | 使用正式传输程序和会议 WebSocket。两次切断物理连接后，接收端约 20.7、20.3 秒恢复到就绪。三个约 2.45 秒的观察窗口分别有 73、76、76 帧，音频有信号，原视频轨保持存活。 |
| Cloudflare SFU | Windows 单独复测 12 秒显示 361 帧，加入 Android 后另一轮 34 秒显示 973 帧，均有声音。APK 初始短暂显示重连，随后观察到帧号递增。 |

只保留媒体、移除观看端信令的对照测试中，有一次连接在首轮中断后停在订阅阶段，直至短期测试会话结束。会议内的重建依赖信令和有效共享授权。物理网卡绑定仍受真实网络、系统防火墙和 VPN 强制策略约束。没有切换用户的 VPN 开关，没有连接出现问题的原手机。模拟器帧率和延迟不能外推为真机表现。

## 回归和清理

- 使用 Node 24.15.0、pnpm 10.34.5，在干净发布检出运行 `pnpm build`、`pnpm typecheck`、`pnpm lint` 和 `pnpm test --maxWorkers=2`。常规套件 2408 项通过、31 项跳过。新增用例覆盖无画面、重复断开、双名单保护、授权拒绝、停止、恢复频率和首选线路。
- 启用本机 FFmpeg 9.0.2 和 RTX 4070 Ti 的 NVENC 测试后，两个 PowerShell 启动用例超过默认 5 秒。给测试进程设置 `BABAGAN_TEST_FFMPEG` 和 `BABAGAN_NVENC_TEST_FFMPEG`，用 `pnpm test --maxWorkers=2 --testTimeout=18000` 完整复测。154 个测试文件中 2438 项通过，仅跳过需要旧版 FFmpeg 的一项。产品超时配置未变。
- 两个 Go 传输模块均通过测试及 `go mod verify`，MoQ 模块另通过 Windows 和 Linux 的 `go vet`。MoQ 全部单测和 Windows SFU 目标限制、会议收发回环专项各重复 100 次通过。Windows 构建、媒体制品与发布工具回归通过。Node 专项 10 项，Python 发布器 27 项。
- 07:33 核对杭州开放会议、MoQ 回收表、转接进程及 Cloudflare 上的测试和会议中继均为零。07:34 清理本次服务器暂存后，五个容器健康，`/health/ready` 返回 `ready`，无待恢复事务。
- 本机 `Babagan/release-archives` 的 `web-api/280a539`、`web-api/5a98107` 和 `windows/0.1.109-seq110` 留存制品和校验记录。服务器清理后可用空间 10,392,182,784 字节，低于下次更新要求的 10 GiB。未删除旧镜像或历史备份。
