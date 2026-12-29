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
- 一次性日志、抓图、诊断数据及构建暂存放进忽略的 `output/<任务名>/`。只将需要长期复核且已脱敏的结论和证据加入 `docs/acceptance/`。发布密钥和正式归档保存在仓库之外。
- 退役旧模块时先核对生产入口、动态导入、Worker、原生打包脚本和诊断夹具。旧版客户端仍会使用部分接收协议。数据库迁移、授权撤销、升级和回滚测试继续保留。

## 历史资料

2026 年 8 月至 11 月的实施计划、设计截图、旧软件视频编码基准和一次性迁移工具保存在清理前的 Git 历史中。可从 [旧版设计索引](https://github.com/luorguanghui/babagan-web-meeting/blob/ef998fedfb238ec0a8b4a29a9a27d1d138c9754b/docs/superpowers/README.md) 和 [WASM 原型基准](https://github.com/luorguanghui/babagan-web-meeting/tree/ef998fedfb238ec0a8b4a29a9a27d1d138c9754b/docs/benchmarks) 追溯早期决定。离线查看具体文件可用 `git show ef998fe:docs/superpowers/README.md`。

当前共享使用 WebRTC 或 MoQ。已退役的 OpenH264 和 libvpx 软件视频发送实验不再参与构建。仍在使用的 libav Opus、原生 HEVC 数据通道、旧版接收兼容和浏览器 VP8 协商均保留。
