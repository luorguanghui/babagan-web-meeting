# Babagan 发布与排障交接

## 接手基线

截至 2026-12-01（香港时间），`main` 已包含 D3D11 实现和生产发布记录，合并基线为 `417165990c69aac026667ad75a89bfd806a74781`。先获取最新 `origin/main`，用 `git status --short --branch` 和 `git worktree list` 检查本地状态。当前主仓库的参考资料与 `p2p-mode-stability` 工作树中的未提交改动属于现有本地工作。

| 用途 | Web 构建 | 日志 API 构建 | Windows | 发布序号 | Windows 构建 |
| --- | --- | --- | --- | ---: | --- |
| 生产当前 | `40de642` | `40de642` | 0.1.23 | 24 | `40de642` |
| 最近一次回滚材料 | `64188c3` | `8704ddc` | 0.1.22 | 23 | `64188c3` |

生产记录在部署根目录的 `var/releases/current-update.json`。0.1.23 的部署记录为 `var/releases/update-20261130T182002Z-2632145/release.json`。以公网健康端点和 Windows 稳定渠道核对接手时的实况。 [健康检查](https://meet.babagan.cloud/health/ready) · [签名更新清单](https://meet.babagan.cloud/downloads/clients/windows-current/stable.json) · [公开发布证明](https://meet.babagan.cloud/downloads/clients/windows-current/release-proof.json) · [发布记录](gstreamer-native-rtp.md#生产发布)

## 签名材料与本地留存

发布机的**主仓库**下有两套已验签归档。路径相对主仓库根目录，可独立于当前 Codex 工作树保留。

- `output/windows-signed-releases/0.1.23/clients/` 保存当前安装器、`client.zip` 和四份 `windows-current` 元数据。
- `output/windows-signed-releases/0.1.22/clients/` 保存上一版同样的六份材料。

这两套归档由 Git 忽略。原始签名身份为 `babagan-ef6f227fa1e57bfc`，使用仓库内固定的公钥。私钥保留在原发布机受限目录，默认位置为 `%LOCALAPPDATA%/Babagan/signing/windows-update-private.pem`。指定 `BABAGAN_WINDOWS_UPDATE_KEY` 时使用已有受保护路径。已用公钥匹配校验核对现有签名身份。发布包或交接文件只收录公钥、签名清单和产物。历史 Windows／Android 联合渠道继续使用其已有公钥。 [Windows 公钥](../../scripts/windows-update-public-key.json) · [签名与发布流程](client-releases.md#文件和信任边界)

在主仓库可用现有发布器做离线核验。下面的 `--downloads-root` 指向独立的本地预检路径。

```powershell
$check = Join-Path (Resolve-Path 'output').Path 'offline-client-release-check'
$openssl = 'C:/Program Files/Git/usr/bin/openssl.exe'
foreach ($version in '0.1.22', '0.1.23') {
  $clients = "output/windows-signed-releases/$version/clients"
  python -B scripts/publish-client-release.py $clients --windows-only --dry-run --openssl $openssl --downloads-root $check
  if ($LASTEXITCODE -ne 0) { throw "Windows release verification failed for $version" }
}
```

预检应分别返回序号 23、24，各有两个产物。它校验 RSA 签名、发布证明、目录路径以及安装包和更新包的摘要。执行新发布时从稳定清单读取当前序号，分配更高序号和新版本，沿用现有公钥身份。已升级客户端会拒绝较低序号，因此原生客户端需要回滚时，用恢复后的源码构建更高版本并重新签名。网页和 API 的回滚使用对应受保护发布记录。 [构建下一版](client-releases.md#构建和签名-windows-下一版本) · [服务器更新流程](../04-deployment-and-operations.md#4-已有服务器一键更新)

## 实测与下一步定位

- 实测从 Windows 0.1.23 发起 P2P 整屏共享，观看端刷新会议页。RTC 面板的编码器、实际编码格式和媒体协议能区分 NVENC AV1 与浏览器 AV1，两者均可能显示 WebRTC RTP。
- D3D11 本机实测覆盖单观看者 AV1 1080p60 直连和可控限速。静止后的拖窗起步已有改善。静止时重复显存帧仍消耗带宽，短时限速解除后帧率恢复快于码率。带声音的双观看端、安卓 HEVC 接收、多适配器及生产公网路径需要现场数据。保留失败轮次和 RTP 兜底后的独立统计。 [实测证据](../acceptance/windows-d3d11-native-rtp-2026-12-01.md) · [媒体链路和复现方法](gstreamer-native-rtp.md)
- 现场出现卡顿时先按 `viewerLinkKey` 对齐共享者与观看者，记录 `actualVideo`、ICE 路径和 `nativeFallback`。沿采集、编码、提交、实收、解码和呈现判断最早失速的阶段。优先查对应会话日志，无法定位时再向用户询问时间和设备。继续使用本机合成窗口复现，生产现场验收由用户执行。 [日志字段和查询](../04-deployment-and-operations.md#屏幕共享掉帧日志)
- 下一次上线须有用户的上线指令。网页和日志契约更新依赖各自服务的构建，新的原生助手功能还需要配套的签名 Windows 包。运行已复核提交的更新器，并保留最近回滚材料和旧签名渠道仍引用的版本。 [发布方法](../04-deployment-and-operations.md#4-已有服务器一键更新)
