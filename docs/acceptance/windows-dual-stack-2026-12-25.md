# Windows 0.1.101 双栈直连发布

2026-12-25（香港时间）发布 Windows 稳定版 0.1.101，序号 102。Windows、Web 和 API 使用提交 `0427498bb536a1c52c367dc9217dff6b8f1c6058`。Android 使用现有稳定版。

| 公网文件 | 字节数 | SHA-256 |
| --- | ---: | --- |
| [安装器](https://meet.babagan.cloud/downloads/clients/windows/0.1.101/BabaganClientSetup-0.1.101.exe) | 132363264 | `014b664560c37c2833478b27bb85f6e50c4e874cbfa637278a7bd3406567d8c7` |
| [自动更新包](https://meet.babagan.cloud/downloads/clients/windows/0.1.101/client.zip) | 131983737 | `2abef1f5b443dcbd873caa712043222346a216ec9ee0308a0072423c1ae829b3` |

完整回读两个公网文件，摘要与签名发布清单一致。稳定清单通过固定公钥和 0.1.100 内置验签逻辑校验，官网索引指向 0.1.101。正式更新包解压后通过启动自检、双栈采集测试和本机 IPv4、IPv6 直连测试，每个地址族解码 90 帧。302 项相关 Web/API 测试及 Go 传输层回归测试通过。到 `ca18dc` 的实际远控路径仍待实机验证。

配套部署在无开放会议时激活。五项生产服务健康，公网就绪检查通过，首页 JavaScript 与本地制品一致。服务器记录位于 `/opt/babagan-web-meeting/var/releases/update-20261224T203950Z-3652509/`，其中含 `release.json` 和 `rollback.sh`。Windows 0.1.100 原始签名制品保留在发布归档中。
