# 项目维护入口

日常修改先查[当前运行版本](runbooks/babagan-handoff.md)和[快速回归](05-test-and-acceptance.md#24-当前路径快速回归)。已发布行为以对应版本的源码、签名清单和验收记录为准。

| 改动范围 | 运行或查阅 |
| --- | --- |
| Web、API、共享契约、采集助手 | 根目录运行 `pnpm test`、`pnpm typecheck`、`pnpm lint`、`pnpm build`。单独运行时用 `pnpm test --project web` 等，项目名见 [Vitest 配置](../vitest.config.ts) |
| 系统声与媒体资源 | `node --test scripts/test-project-opus.mjs scripts/test-codec-artifacts.mjs` 校验当前发布的 libav 文件、配套源码和实际 Opus 输出。资源更新见[部署指南](04-deployment-and-operations.md#9-屏幕共享编码与-opus-资源) |
| 原生共享与远控 | [Windows 媒体管线](runbooks/gstreamer-native-rtp.md)、[音视频回环与丢包复测](acceptance/screen-audio-control-2026-12-29.md#复测)、[远控输入与授权](p2p-interactive-latency.md)、[Android 复测](runbooks/android-client-testing.md) |
| 浏览器端到端测试 | [Playwright 配置](../apps/web/playwright.config.ts)使用本地临时库。会议远控用例不设置 `E2E_ACCOUNTS`，个人设备用例单独设置为 `1`。中继用例需要配套测试 TURN 服务。测试结束后重新执行正常构建 |
| 服务器和客户端 | [部署与回滚](04-deployment-and-operations.md)、[客户端打包与验签](runbooks/client-releases.md)、[本机清理与留存](runbooks/local-cleanup.md) |

## 文件放在哪里

- 业务回归测试与实现同目录放置。跨服务测试使用 `apps/api/test`，浏览器场景放在 `apps/web/e2e`，原生测量工具放在 `apps/native-capture/diagnostics`。
- 一次性日志、抓图、诊断数据及构建暂存放进忽略的 `output/<任务名>/`。只将需要长期复核且已脱敏的结论和证据加入 `docs/acceptance/`。按主题和日期命名，注明提交、环境、实际覆盖和未验证项。长期有效的复现步骤归入对应手册。发布密钥和正式归档保存在仓库之外。
- 退役旧模块时先核对生产入口、动态导入、Worker、原生打包脚本和诊断夹具。旧版客户端仍会使用部分接收协议。数据库迁移、授权撤销、升级和回滚测试继续保留。

## 历史资料

先从[交接基线](runbooks/babagan-handoff.md#接手基线)确定目标版本。用 `git log -- <路径>` 查看记录沿革。已退出工作树的材料按下面的固定提交查询，保留文件内容与原目录结构。

| 资料 | 历史位置 | 当前入口 |
| --- | --- | --- |
| 2026 年 8–11 月的 P2P、旧版 TURN、软件视频、NVENC、界面验收及截图 | [验收记录与原始数据](https://github.com/luorguanghui/babagan-web-meeting/tree/f733a8681b0d1868ba245b9dd5b85b8b6798f4f8/docs/acceptance) · [首版加固验证](https://github.com/luorguanghui/babagan-web-meeting/blob/f733a8681b0d1868ba245b9dd5b85b8b6798f4f8/docs/runbooks/p2p-production-hardening-verification.md) | [测试与验收](05-test-and-acceptance.md) |
| 早期 Android 验证与 12 月 4 日的候选包 | [Android 数据](https://github.com/luorguanghui/babagan-web-meeting/blob/f733a8681b0d1868ba245b9dd5b85b8b6798f4f8/apps/android/validation/2026-11-07.json) · [候选交付说明](https://github.com/luorguanghui/babagan-web-meeting/blob/f733a8681b0d1868ba245b9dd5b85b8b6798f4f8/docs/2026-12-04-p2p-client-delivery.md) | [手机验收](runbooks/android-client-testing.md) · [本地媒体验证](p2p-punch-signaling.md#本地媒体验证) |
| 旧版安装包、签名清单说明和原生接收测试数据 | [旧发布记录](https://github.com/luorguanghui/babagan-web-meeting/blob/f733a8681b0d1868ba245b9dd5b85b8b6798f4f8/docs/runbooks/client-releases.md) · [旧媒体管线实测](https://github.com/luorguanghui/babagan-web-meeting/blob/f733a8681b0d1868ba245b9dd5b85b8b6798f4f8/docs/runbooks/gstreamer-native-rtp.md) | [客户端发布](runbooks/client-releases.md) · [当前原生媒体管线](runbooks/gstreamer-native-rtp.md) |

离线检索可用 `git ls-tree -r --name-only f733a86 -- docs/acceptance`。用 `git show f733a86:docs/2026-12-04-p2p-client-delivery.md` 查看旧交付说明。查看截图可将单个文件导出至临时目录，例如 `git archive --format=zip --output=output/ui-history.zip f733a86 docs/acceptance/meeting-sunny-2026-11-08`，运行前先确认输出目录存在且文件名未被占用。

2026 年 8 月至 11 月的实施计划、设计截图、旧软件视频编码基准和一次性迁移工具保存在清理前的 Git 历史中。可从 [旧版设计索引](https://github.com/luorguanghui/babagan-web-meeting/blob/ef998fedfb238ec0a8b4a29a9a27d1d138c9754b/docs/superpowers/README.md) 和 [WASM 原型基准](https://github.com/luorguanghui/babagan-web-meeting/tree/ef998fedfb238ec0a8b4a29a9a27d1d138c9754b/docs/benchmarks) 追溯早期决定。离线查看具体文件可用 `git show ef998fe:docs/superpowers/README.md`。

当前共享使用 WebRTC 或 MoQ。已退役的 OpenH264 和 libvpx 软件视频发送实验不再参与构建。仍在使用的 libav Opus、原生 HEVC 数据通道、旧版接收兼容和浏览器 VP8 协商均保留。
