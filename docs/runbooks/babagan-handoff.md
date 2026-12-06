# Babagan 发布与排障交接

## 接手基线

2026-12-06（香港时间）复核的生产版本如下。后续以服务器发布记录和公网签名清单为准。接手源码先更新 `origin/main` 并确认本机的工作树和未提交改动。

| 运行项 | 版本／序号 | 构建提交 |
| --- | --- | --- |
| Web | 仅 Web 更新 | `303dc8576f567109b0bfccb115b33baf12f0b1e4` |
| API | 沿用现有运行镜像 | `46ad0832a1d3d36a1fd9bdb50c9057cb9407823b` |
| Windows 稳定渠道 | 0.1.62／63 | `94eafe57f52aca0b4e5b3a11071a391467373f2a` |
| Android 稳定渠道 | 0.1.13／14 | `7a67fc75fc7533ba18433f3cd4209f0711adc8eb` |

生产目录示例为 `/opt/babagan-web-meeting`。本次 Web 提交的发布证据在 `var/releases/update-20261205T201003Z-426768/release.json`，公网入口为 `/assets/index-h8D7_Qod.js`。当次部署验证了 Web 文件哈希及五服务健康，API、Caddy、LiveKit 和 coturn 保留原容器。查阅[生产健康检查](https://meet.babagan.cloud/health/ready)、[Windows 发布证明](https://meet.babagan.cloud/downloads/clients/windows-current/release-proof.json)、[Android 发布证明](https://meet.babagan.cloud/downloads/clients/android-current/release-proof.json)。

## 签名材料与本地留存

- 将 Windows、Android 稳定渠道的签名元数据与其引用的原始制品一起归档，记录版本、发布序号、公钥 ID 和哈希；位置以发布机的实际受限备份为准。生产下载挂载目录另含旧渠道、原生分享组件和运行时镜像资源，迁移时完整保存。
- Windows 更新公钥 ID 为 `babagan-ef6f227fa1e57bfc`，Android 更新公钥 ID 为 `babagan-a487661ba62b6601`。对应私钥与 Android 安装签名密钥保留在发布机和受限备份。分发站使用固定公钥校验原有签名。 [发布流程和签名材料](client-releases.md#文件和信任边界)
- 在独立暂存目录使用发布器的 `--dry-run` 校验传输归档。已安装客户端保存发布序号，高序号回退版本需从恢复后的源码构建并用同一身份签名。Web/API 回滚使用本次安装的受保护发布记录。 [预检和发布](client-releases.md#服务器验证与发布) · [服务器迁移](server-migration.md)

## 历史排障记录

2026-12-02 的 Windows 0.1.33（序号 34）、Web `5d4a58a` 与 API `f4505c4` 属于历史基线。以下实测说明按实际硬件和测试版本解读。

### 实测与定位

- Windows 0.1.33 的本地回归覆盖远控输入排队、停止与失效路径。生产已核对签名清单及发布证明，并通过 HTTP HEAD 核对安装器与更新 ZIP 的响应和长度。完整产物的 SHA-256 在发布前核对。
- 已安装高权限远控服务的受控 Windows 端需运行 0.1.33 完整安装器，保留高权限远控服务选项并确认 UAC。安装器完成后启动客户端，重新进入会议并授权远控。仍需在真实设备上复测普通会议内容或空白区域的点击，确认连续点击后授权保持，并检查本地停止仍可撤销。 [Windows 0.1.33 安装包](https://meet.babagan.cloud/downloads/clients/windows/0.1.33/BabaganClientSetup-0.1.33.exe)

- 本次收到的 IPv6 P2P 接收截图显示 1080p60、8.9 Mbps、丢包和卡顿读数为零。这是单次观测。历史 Windows 0.1.23 的 D3D11 本机实测覆盖单观看者 AV1 1080p60 直连和可控限速。端到端画质与设备兼容性按各轮测试的版本、硬件和路径分别记录。[历史实测证据](../acceptance/windows-d3d11-native-rtp-2026-12-01.md) · [媒体链路和复现方法](gstreamer-native-rtp.md)
- 现场出现卡顿时先按 `viewerLinkKey` 对齐共享者与观看者，记录 `actualVideo`、ICE 路径和 `nativeFallback`。沿采集、编码、提交、实收、解码和呈现判断最早失速的阶段。优先查对应会话日志，无法定位时再向用户询问时间和设备。继续使用本机合成窗口复现，生产现场验收由用户执行。 [日志字段和查询](../04-deployment-and-operations.md#屏幕共享掉帧日志)
- 下一次上线须有用户的上线指令。网页和日志契约更新依赖各自服务的构建，新的原生助手功能还需要配套的签名 Windows 包。运行已复核提交的更新器，并保留最近回滚材料和旧签名渠道仍引用的版本。 [发布方法](../04-deployment-and-operations.md#4-已有服务器一键更新)
