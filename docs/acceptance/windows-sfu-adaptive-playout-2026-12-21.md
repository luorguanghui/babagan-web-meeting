# Windows 0.1.95 的 Cloudflare SFU 自适应接收

2026-12-21（香港时间）。本次更新替代[同日早期版本](windows-cloudflare-nvenc-2026-12-21.md)的 20 Mbps 默认值和固定接收缓冲策略。

## 使用

观看端需要更新到 Windows 0.1.95 并重新进入会议。共享设置中的传输入口统一显示“Cloudflare SFU”，实际编码引擎独立展示。共享最高码率默认 10 Mbps，可选 5、8、10、15、20 Mbps。此前手动保存的选择继续生效。Windows 原生接收时，统计面板增加“SFU 视频缓冲目标”和“重传往返时间”。目标是为乱序与补包预留的时间，不能直接当作端到端延迟。

## 工作机制

- Windows 宿主声明支持自适应接收，只有 Cloudflare SFU 创建的原生订阅传入专用标记。普通 P2P、P2P 的 TURN 中继及个人远控继续使用原策略。新 Web 保留对旧客户端的协商路径。
- 每 250 毫秒读取接收缓冲区的累计包计数，计算丢失、迟到、重传请求和成功修复增量，结合抖动和有效重传往返时间调整目标。字段见 [GStreamer rtpjitterbuffer 统计](https://gstreamer.freedesktop.org/documentation/rtpmanager/rtpjitterbuffer.html#rtpjitterbuffer:stats)。
- 初始 100 毫秒，范围 70–1000 毫秒。发生丢失或迟到时增加等待，近期真实丢包或成功补包后最多保留 25 秒的单次修复机会。没有新重传时旧测量会失效。清晰稳定的链路每半秒最多缩短 20 毫秒。切换流或计数重置会重新采样。
- 首帧之前和临时中继期间也采样。解码后队列与视频时钟随目标调整，限制过时帧积压。音频乱序等待上限保持 80 毫秒，音视频仍按共享时钟呈现。
- 测试中两次手工信令交接耗时过长，订阅在 ICE 阶段失败。新版对原生 Cloudflare 订阅在服务器确认应答后才交付远端 ICE 候选，保留原媒体索引。最终测试使用这段正式代码。

## 验证

| 验证项目 | 结果 |
| --- | --- |
| Web | 110 个测试文件，1,621 项通过，生产构建及改动文件 ESLint 检查通过 |
| 共享契约 | 54 项通过 |
| 原生播放器 | 31 项通过，使用解压后的签名包内运行时再次通过 |
| 安装与更新 | 最终完整构建通过，含 89 项升级回滚检查、P2P 传输、远控、选屏与启动检查。发布器 25 项测试通过 |
| 无 SFU 标记的原生回环 | 缓冲保持 100 毫秒，11.11 秒内平均呈现 59.94 fps，未出现 SFU 专用统计 |
| 低延迟自适应回环 | 目标 80 毫秒，11.11 秒内平均呈现 60.06 fps |
| 最终签名包实际 Cloudflare 转发 | 39.22 秒内解码 2,292 帧、呈现 2,275 帧，平均解码 58.44 fps，平均呈现 58.01 fps。含起播，末段 31.15 秒平均呈现 59.26 fps |

真实转发由同一台 RTX 4070 Ti 电脑收发，使用 D3D11 合成测试图、NVENC H.265、Opus 测试音轨、真实 Cloudflare SFU 和解压后的原生接收组件。测试替换了桌面输入、选屏宿主、信令中转和音频输出，使用隐藏测试窗口的 GStreamer 视频输出计数。未录制私人桌面或麦克风。该结果不能代表两台实体电脑的显示器呈现、音画同步或所有网络条件。

最终一轮缓冲在平稳期降至 80 毫秒，出现丢包后增至 270–330 毫秒，末次测得重传往返约 212 毫秒。起播后有一秒约 47 帧，随后恢复至约 60 帧。仍可能在突然丢包或关键帧损坏时短暂卡顿。对照试验的网络条件随时间变化，不宜将不同场次的差异全部归因于单个参数。

## 生产版本

- Windows 稳定版 0.1.95，序号 96，源码提交 `b0d5e27937aff804b29f1c99c336d0e59e2b9c4d`。高权限服务修订值与 0.1.94 相同。未关闭用户运行中的客户端。通过解压后的程序执行启动自检，返回 ready 且没有启动采集。
- [安装器](https://meet.babagan.cloud/downloads/clients/windows/0.1.95/BabaganClientSetup-0.1.95.exe)的 SHA-256 为 `16e9ffbe343a0656dc75522601817ac225a0afb21b625333ac9b58ee3fc7d0b3`。更新 ZIP 为 `00fa2f297c46af6ab43f0a4527f38a3dd99653dafc199fc983d886f80090ceff`。服务端逐字节核对了两份制品。公网下载长度、[更新清单](https://meet.babagan.cloud/downloads/clients/windows-current/stable.json)和[发布清单](https://meet.babagan.cloud/downloads/clients/windows-current/release-manifest.json)均已核对，签名使用固定公钥验证通过。
- Web 提交 `029f76cb054dd6e7c603d7307b9010dd06d190db`，入口 `/assets/index-etjKUE-T.js`，SHA-256 为 `3f9131217e67c988c55f02c86f7ba9f49642c34bbc26873e2a11fa6e72b61005`。本机构建、容器和公网 HTTPS 返回一致。公网复核首次下载超时，使用站点域名和该生产服务器的 IPv4 地址重新校验成功。五项服务健康，Cloudflare 鉴权和 API 检查通过。
- 服务器 Web 发布凭据为 `/opt/babagan-web-meeting/var/releases/update-20261221T061554Z-2258211/release.json`。同目录的 `rollback.sh` 可回退 Web 至 `f4230e9`。客户端回退需要更高版本和序号重新签名。分支 `codex/cloudflare-nvenc` 以已核验的 Git bundle 和预构建包发布，未向远端仓库推送。
