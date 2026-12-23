# 个人设备远控发布验收

2026-12-23，Windows 0.1.99（发布序号 100）、Android 0.1.24（版本码及发布序号 25）和 Web 均由干净检出 `93127192a57cf47bfc5c006b6cbe5b9f189da5dd` 构建。手机端重开页面可加载新手势，Windows 被控端升级后，个人设备连接改用托盘状态和本机停止入口。会议远程协助保留逐次授权。

## 线上校验

| 文件 | 字节数 | SHA-256 |
| --- | ---: | --- |
| [Windows 安装器](https://meet.babagan.cloud/downloads/clients/windows/0.1.99/BabaganClientSetup-0.1.99.exe) | 132360704 | `1bba85bf3744e6840adeb2fd651678a008e4bcbe31cb2d85ad65326fcb66318a` |
| [Windows 更新包](https://meet.babagan.cloud/downloads/clients/windows/0.1.99/client.zip) | 131981463 | `17188368dda691f6399460c1fb99eec9717e4f821b3083b2871568a286a2d6a7` |
| [Android APK](https://meet.babagan.cloud/downloads/clients/android/0.1.24/Babagan.apk) | 30224786 | `e8fa67a061a19fcc28688ca3baf3192817e7f1d51f83eb07343ba572c16470b6` |

服务器上的三个文件与本地摘要一致。公网下载均返回 HTTP 200 且长度匹配。官网两个下载按钮已指向新版本，两个稳定渠道的更新清单与发布清单均通过固定公钥验证，发布证明和下载索引匹配。APK 的 v2、v3 签名和网站应用关联均已核对。

公网入口 `/assets/index-YsNUF389.js` 与样式文件 `/assets/index-BzV8ct3a.css` 的摘要分别为 `c5e8a20d3e12ca02f494e16e92986c294ab08bea2aab0a2751a1cf21a67a6ad8`、`f7b13e573cd9161749e7c42ad621037c466a5edeca76f813740af82feef83ffb`，均与本地构建一致。杭州主机在无开放会议时仅切换 Web，API 保持 `9a91b63e14cd8cfe169a9ddf0b241ec2c72e260b`。发布记录状态为 `deployed-and-verified`，五项服务健康，公网就绪检查通过。

## 回归与恢复

- Web 1,666 项测试和 Android 137 项单元测试通过。Windows 托盘、远控、设备授权和更新器测试通过。解压更新包后，沿用现有安装的运行依赖执行启动自检，返回 ready，未开始采集。高权限服务修订值未变。
- Chrome 和 Edge 手机模拟验证中键开关、平移与双指右键。Chrome 桌面验证远控全屏隐藏按钮且 Esc 仅退出本地全屏。端到端测试采用本地 P2P 和模拟宿主，未在实体手机或用户电脑上执行实际升级验收。
- Web 发布目录为 `/opt/babagan-web-meeting/var/releases/update-20261223T101512Z-3100580`。保留其中的 `release.json`、`rollback.sh` 和对应备份。网页上一版为 `f9c9a66`。客户端若需恢复旧行为，应基于上一版源码递增版本号和发布序号后重新签名，参见[签名与升级](../runbooks/client-releases.md)。
