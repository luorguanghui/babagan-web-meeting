# 发布后清理本机工作区

每次更新完成并通过相应验收后，在本机做一次清理。正式发布先记录平台、渠道、版本、发布序号和源码提交，再核对留存清单。失败、待恢复或仍在复测的发布先保留相关工作树、产物和日志，待问题关闭后再清理。[项目 README](../../README.md) · [客户端发布说明](client-releases.md)

本手册适用于本机工作区和本次发布的本机暂存目录。生产服务器的下载目录、运行时、镜像、数据卷、备份、日志和发布记录按生产运维流程管理。 [部署与运维](../04-deployment-and-operations.md)

## 留存最近两次成功发布

- 按平台和渠道分别保留当前成功发布和紧邻的上一份成功发布。Windows 稳定版与 Android 稳定版分别计数。某渠道只有一份成功发布时保留该份。
- 每版保留当时的完整签名归档。Windows 保留安装器和更新 ZIP，Android 保留 APK。签名更新清单、发布清单、发布证明、下载目录索引及已有校验记录与软件包一起保存。核对归档内的版本、序号和提交，确认两份都可离线验签后，再清理更早的本机副本和重复暂存件。 [签名材料与本地留存](babagan-handoff.md#签名材料与本地留存)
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
