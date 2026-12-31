# Babagan 开发导航

从任务对应的入口和相邻测试开始。维护约定见 `docs/maintenance.md`，架构见 `docs/02-technical-architecture.md`。涉及线上行为时先核对 `docs/runbooks/babagan-handoff.md` 中的部署版本，区分本地工作树、已发布版本和历史验收记录。

开发和修复时，先核实现有接口能否直接满足需求。历史实现只作参考。引入并行采集、额外转换或新进程前，先说明直接方案的具体限制，确认额外资源何时启用和释放。

仅在复查旧版本时按 `docs/maintenance.md` 的“历史资料”检索 Git。验收记录只描述对应版本和条件。新截图、日志和临时测量数据放到 `output/<任务名>/`，可复用的测试步骤维护在对应手册。

## 如何定位代码

- 有本地图谱时，用 `graphify def P2pViewerController` 找定义，`graphify callers createP2pShareController` 找调用方，`graphify tests P2pViewerController` 找回归用例。跨模块问题可用 `graphify query "PersonalRemoteSession"`。按任务替换符号，结合源码和测试验证推断关系。
- 图谱是工作树快照。接手跨模块改动、切换分支或怀疑图谱过期时，运行下方命令并附加 `--check`，同时查看 `git status --short`。提交号相同也可能存在未索引的改动。遇到 `INFERRED` 或 `indirect_call`，检查实际调用点，尤其要排除同名测试函数。工具或索引缺失时直接用 `rg` 搜符号、路由、消息名和启动脚本。

## Graphify 自动更新

本机主工作树的 Git 钩子在提交后异步增量解析代码，切换分支、合并、变基后也会刷新。钩子只在本地运行，不调用模型。日常不开常驻监听，不生成 HTML，`graphify-out/` 不提交。

1. AI 修改代码、依赖、配置或核心文档后，完成验证时在仓库根目录执行下方命令，即使本次没有提交。它检查工作树，按需刷新代码并列出待处理的语义文件。只读问答无需例行刷新。

   ```powershell
   & "$env:LOCALAPPDATA\Graphify\venv\Scripts\python.exe" -I scripts/graphify-sync.py
   ```

2. 开发前后检查发现 `semantic_pending` 非零时，使用 `$graphify . --update --directed --no-viz` 同步变更文档的语义关系，再运行脚本加 `--check` 核实。架构、协议或进程边界变化时，先核实发送与接收两端，同步维护相关文档和 `.graphifyignore` 的收录范围，再检查 WebView 消息、HTTP/WS、原生进程及打包关系。纯代码解析无法判断这些语义是否仍成立。
3. 并发更新时等待已有任务结束再复查。若仍有遗漏或失败，核对 `graphify hook status` 和 `~/.cache/graphify-rebuild.log`，说明未同步项，按源码继续开发。不要为更新图谱额外提交代码。

Git 钩子仅在当前克隆生效。新环境使用装有 `graphifyy` 的 Python 执行上述脚本，首次建图用 `$graphify . --directed --no-viz`。独立克隆需另行安装钩子，关联工作树用脚本自行检查。

## 按任务选入口

| 任务 | 入口与联动检查 |
| --- | --- |
| 入会、权限、主持人、聊天 | Web 页面经 `apps/web/src/api/client.ts` 访问 Fastify。进入 `apps/api/src/` 后，按 `http/routes/` → `services/` → `repositories/` 追踪。依赖在 `server.ts` 组装，路由在 `app.ts` 注册。SQLite 存持久状态，聊天和在线信令表在进程内。 |
| 语音、屏幕、重连 | 从 `apps/web/src/pages/meeting-room-page.tsx` 进入 `apps/web/src/meeting/`。麦克风看 `room-controller.ts` 和 LiveKit。屏幕分开查 `screen-share.ts`、`p2p-share-controller.ts`、`p2p-viewer-controller.ts`。信令对应 `apps/api/src/p2p/`。区分直连、coturn、按需 LiveKit 屏幕和 Cloudflare SFU/MoQ。 |
| Cloudflare 共享 | MoQ 从 `use-screen-moq.ts` 追到 `screen-moq-media.ts`、`screen-moq-nvenc.ts` 和 `screen-moq-transport.ts`，对照 API 的 `services/cloudflare-moq.ts`。Windows 硬编由 `native-capture.ts` 连接已授权的 `apps/native-capture/src/nvenc-http.ts`。直连看 `MeetingMoq.cs` 和 `apps/moq-transport/`。SFU 与 TURN 恢复查 `cloudflare-sfu.ts`、`cloudflare-turn-fallback.ts`、`MeetingRtc.cs` 和 `apps/p2p-transport/meeting_windows.go`。 |
| 远控、设备、链路切换 | 会内协助与个人设备的授权和信令独立，收发控制器共用。个人设备查 `apps/web/src/personal/personal-remote-session.ts` 和 `apps/api/src/personal/signaling-registry.ts`。改共用逻辑时，覆盖两种场景的断线恢复、停止及授权撤销。 |
| 原生采集、宿主、UDP | 从 `apps/web/src/client/host-bridge.ts` 追到 `apps/desktop/windows/Client.cs` 或 Android 的 `MainActivity.java`。Windows 助手见 `apps/native-capture/`。两端共用 `apps/p2p-transport/`，打包入口为 `scripts/build-desktop-client.ps1` 和 `apps/android/app/build.gradle`。 |
| 跨端协议、部署 | `packages/contracts/src/` 同时供 Web、API 和原生采集使用。改消息时检查旧客户端兼容和原生端对应实现。反向代理、LiveKit 与 coturn 见 `infra/docker-compose.yml` 和 `infra/caddy/Caddyfile`。 |

## 验证改动

根目录使用 Node 24 和 `package.json` 指定的 pnpm。单独运行 Vitest 前先执行 `pnpm --filter @meeting/contracts build`，再用 `pnpm exec vitest run --maxWorkers=2 <测试文件>`。按改动选择 `docs/05-test-and-acceptance.md` §2.4 的快速回归。跨服务测试在 `apps/api/test/`，浏览器场景在 `apps/web/e2e/`，原生与实机验证见 `docs/maintenance.md`。

全量检查用 `pnpm test`、`pnpm typecheck`、`pnpm lint`、`pnpm build`。说明哪些检查实际运行、哪些仍需设备或服务。入口、协议边界或测试命令变化时，同步修正这里对应的指引。

MoQ 传输组件使用 Go 1.26.1 以上版本。分别在 `apps/moq-transport` 和 `apps/p2p-transport` 执行 `go test ./...`。MoQ 媒体由客户端直连 Cloudflare，API 仅负责授权和发布状态。验收时核对 NVENC 实际输出、首帧、系统声音、SFU 与 TURN 恢复以及停止回收。详见[部署指南](docs/04-deployment-and-operations.md#cloudflare-moq-屏幕共享)。
