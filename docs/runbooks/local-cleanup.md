# 发布后清理本机工作区

每次更新完成并通过相应验收后，在本机做一次清理。正式发布先记录平台、渠道、版本、发布序号和源码提交，再核对留存清单。失败、待恢复或仍在复测的发布先保留相关工作树、产物和日志，待问题关闭后再清理。[项目 README](../../README.md) · [客户端发布说明](client-releases.md)

本手册适用于本机工作区和本次发布的本机暂存目录。生产服务器的下载目录、运行时、镜像、数据卷、备份、日志和发布记录按生产运维流程管理。 [部署与运维](../04-deployment-and-operations.md)

## 本机文件与构建缓存

先看目录用途，再决定是否清理。不要对整个 `%LOCALAPPDATA%\Babagan` 或 `BabaganDevelopment` 递归删除。Windows 桌面安装器与原生共享安装器都不会创建开发工具链、发布归档和签名密钥。

| 位置 | 来源及处理 |
| --- | --- |
| `%LOCALAPPDATA%\Babagan\DesktopClient` | 当前用户的桌面程序、更新指针、WebView2 资料和设备授权。正常安装和自动升级后，通过“已安装的应用”卸载。新版本启动健康后才会清理可识别的旧版。 |
| 同级的 `NativeShare` | 独立的“Babagan 高质量共享”。桌面客户端可复用其 Node.js 或 FFmpeg。先查看两边的 `versions/*/runtime.json` 和开始菜单快捷方式。0.2.10 起，新版共享安装器通过启动测试并写入两个快捷方式后，仅回收回执匹配、文件已知、没有运行依赖的旧程序目录。 |
| 同级的 `MeetingEdge` | 独立共享组件或 `launch-meeting-edge.cmd` 用的 Edge 浏览器配置，可能含登录状态。 |
| 同级的 `signing` | 发布机保存的签名材料。不要移动到仓库、构建输出或用户安装包。 |
| 同级的 `release-archives` 和 `workspace-archives` | 历史发布包和工作区备份。保留原有恢复路径，先核对来源和唯一副本。新建的发布暂存文件放在 `output/client-releases`，长期留存件放到受保护的归档位置，与用户安装目录分开。 |
| 项目内的 `output/development` | 默认开发目录，包含构建中间文件和新配置的项目工具。保留仍在使用的 SDK、Gradle 和 Rust 工具。包含中文的路径通过临时目录联接兼容只识别英文路径的构建工具，退出后清除联接。 |
| `%LOCALAPPDATA%\BabaganDevelopment` | 旧开发环境。脚本会查找已安装的 Go、Android SDK、Gradle 和 Rust，避免重复下载。可用 `BABAGAN_DEVELOPMENT_ROOT` 显式选择共享开发目录，Android 的 `-DevelopmentRoot` 仍然有效。 |

检查 `scripts/development-paths.ps1` 的输出可确认当前工具来源。构建包按 `scripts/windows-payload.mjs` 的清单检查。升级 Python 或 GStreamer 时先比较新增和移除的文件，确认运行依赖、原生插件和许可证完整，再更新文件清单校验值并运行完整构建测试。

## 留存最近两次成功发布

- 按平台和渠道分别保留当前成功发布和紧邻的上一份成功发布。Windows 稳定版与 Android 稳定版分别计数。某渠道只有一份成功发布时保留该份。
- 每版保留当时的完整签名归档。Windows 保留安装器、更新 ZIP 和对应版本的第三方源码包（0.1.108 起），Android 保留 APK。签名更新清单、发布清单、发布证明、下载目录索引及已有校验记录与软件包一起保存。核对归档内的版本、序号和提交，确认两份都可离线验签后，再清理更早的本机副本和重复暂存件。 [签名材料与本地留存](babagan-handoff.md#签名材料与本地留存)
- 保留签名密钥、受保护的配置和必要的恢复证据。网页和 API 的预构建包按已验证的部署记录核对，当前及上一次成功部署所需的本机归档先行留存。
- 发布后的公开核验获取小型签名 JSON，ZIP 和 EXE 使用 HTTP HEAD 核对状态和 `Content-Length`。需要校验完整文件时使用本机保存的归档及发布清单中的 SHA-256。 [发布后验收](client-releases.md#服务器验证与发布)

## 核对工作树和用户文件

从主工作树列出所有 Git 工作树。对准备清理的每个目录，分别查看分支、已暂存和未暂存的修改、未跟踪文件与被忽略的文件。

```powershell
git worktree list --porcelain
$tree = '<待检查的工作树绝对路径>'
git -C $tree status --short --branch --untracked-files=all
git -C $tree status --short --ignored
git -C $tree log -5 --oneline
```

把该工作树的 HEAD 与已核实的发布或合并提交比较。保留活动任务、未合并的提交、用户修改、未跟踪资料和仍需使用的测试结果。主工作树中的 `docs/参考/`、`win-capture/` 等未跟踪目录也要单独核对来源。Git 忽略规则只控制跟踪状态，缓存与用户资料可能在同一个忽略目录中。

确认构建工作树已经用完、必要材料已另存且没有待保留内容后，在 Windows 中把该检出目录移入回收站。原路径消失后，先预览 Git 将清理哪些登记。

```powershell
git worktree prune --dry-run --verbose --expire=now
```

预览应全部对应本次已经移走的检出。需要从回收站完整恢复时，核对主仓库对应的旧登记目录及其中的 `gitdir`，再把这些登记也移入回收站。恢复时把检出和对应登记放回原路径。常规 Git 登记维护可在核对预览后使用 `git worktree prune --verbose --expire=now`。工作树中的修改和未跟踪资料在移除前单独核对。

## 清理生成文件

优先清理已结束任务的重复打包目录、签名暂存副本、过期测试输出及可重建的 `dist`、`coverage`、`*.tsbuildinfo`、`__pycache__`。逐个核对 `output/` 和测试产物目录。停用的工作树可清理其生成的依赖和项目缓存，活跃工作树继续保留正在使用的 `node_modules` 和构建缓存。需要重建 JavaScript 依赖时使用锁文件和 `pnpm install --frozen-lockfile`。共享的 pnpm、Gradle 和系统缓存应先核对其他项目的使用情况。

已安装客户端的活动版本、回滚版本和实际引用的运行时目录单独核对，尤其注意 `runtime.json` 中的依赖路径。 [原生共享指南](native-capture-user-guide.md#文件位置与更新)

在 Windows 上逐个选择已确认的绝对目标，检查它位于本次清理范围内，并核对目标及父级路径没有指向其他位置的符号链接或目录联接。下例从仓库根目录运行，检查 `output/` 的一个生成子目录。

```powershell
$repo = (Resolve-Path -LiteralPath '.').Path
$output = (Resolve-Path -LiteralPath '.\output').Path
$target = (Resolve-Path -LiteralPath (Join-Path $output '<已确认的生成子目录名>')).Path
if ((Split-Path -Parent $output) -ne $repo -or (Split-Path -Parent $target) -ne $output) {
  throw 'Target must be an explicitly selected child of output'
}
$items = Get-Item -LiteralPath $repo, $output, $target
if ($items | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }) {
  throw 'Review links and junctions before recursive cleanup'
}
$items | Select-Object FullName, Attributes
```

检查目标下的文件和链接后，在资源管理器选择核对过的生成文件或目录，用普通的 Delete 将它移入回收站。出现永久删除提示时取消。保留回收站中的本次清理内容，供需要时恢复。移入回收站会减少工作区占用，可用磁盘空间在回收站清空后才会增加。复查两版签名归档、`git status --short --branch` 和 `git worktree list`。
