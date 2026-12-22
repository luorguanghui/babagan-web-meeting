# Windows / Android 客户端与主页主题验收

> 这是 2026-11-07 的 0.1.1/序号 2 首发记录。Android 30fps 和暂无共享系统声音、Windows 的 FFmpeg 裸帧路径都属于这次发布。后来版本见[客户端发布](../runbooks/client-releases.md)和 [Windows 原生 RTP](../runbooks/gstreamer-native-rtp.md)。

前一阶段原生共享修复通过 PR #24 合并至 main，合并提交 641ae7c。客户端、更新器与同人主题在独立分支开发。

## 界面与功能

- 新主页保留网页、Windows 浏览器共享组件、Windows完整客户端、Android客户端四个清晰入口。会议信息架构、网格与响应式布局保留，只换品牌/少量皮肤。
- 用户明确以橙色为主，并拒绝深棕/暗色首页。最终营销页固定明亮白与鲜橙，原创新Q版西格莉卡角色作主页视觉；会议只用小头像。320/390/1440宽度、中英文与系统深色模式检查无横向溢出，Lighthouse无障碍/最佳实践均100。
- Windows独立WinForms/WebView2窗口，保留已验收的Node/FFmpeg DXGI→认证HTTP→独立帧线程。最低WebView2版本156；缺失或不兼容才下载固定Microsoft签名运行时，现有Node/FFmpeg直接复用。
- Android使用MediaProjection前台服务和本机WebRTC桥接返回网页MediaStream，沿用原会议授权与P2P/TURN/Cloudflare/LiveKit传输。首版最高实际30fps，暂无系统声音，会议麦克风由独立前台服务维持。
- 更新清单与发布清单均使用固定RSA-3072公钥、SHA-256验证；APK另验包名、版本和同一签名者。已加入会议/采集中推迟大包下载与版本切换；进入会议取消下载，空闲重试。Windows保留旧版本，启动健康失败回滚；Android遵循系统安装确认。启动/回前台/周期检查，网页界面在重新加载时更新，不会会中强制刷新。
- Windows安装器未取得受信任代码签名证书，首次SmartScreen提示仍可能出现；没有更改系统保护或导入自签根证书。AndroidAPK使用既有稳定证书签名，更新清单签名与OS发布者签名是不同机制。

## 大范围移动测试

只生成测试内容，没有采集私人桌面或启动游戏。4096×2304细字/图表/网格画布以120Hz裁出1920×1080视口，再用生产帧选择器取实际60Hz样本。横移1200px/s、斜移1680/960px/s、滚动2160px/s，每15秒硬切/翻转，包含遮挡、最小化与恢复。

源生成独立基线210.24fps，60个完整帧哈希均不同，排除生成器限速和重复帧。实际WebView2 156.0.4314.58、AV1、配置码率上限10Mbps：

- 90秒无截图对照：输入59.989、编码59.977、解码60.119fps；实际平均8.088Mbps。全程1920×1080，记录中无 RTP 丢包、页面或观察器错误。逐秒最低编码约57.94、解码约52.93；切换时接收存在短暂波动，不能宣称任意场景逐秒恒定60fps。
- 300 秒持续对照共 300 个采样窗，按 elapsed≥5 s 取 296 个稳态窗。平均编码 59.986 fps、解码 59.959 fps；实际发送平均 8.023 Mbps，编码器目标平均 6.169 Mbps，可用估值 10 Mbps。同类横移四轮的实际码率8.697→8.167→8.349→8.343Mbps，目标6.526→6.364→6.296→6.419Mbps，没有持续下滑，首轮后横移均值 QP 稳定。稳态解码 P05 为 52.922 fps，最低 41.035 fps，有 31/296 个窗口低于 55 fps。全原始有效窗口最低 15.009 fps。RTP 丢包增量为零，本机帧调度累计丢弃 98 帧。这里的解码速率未测实际呈现。原始数据见 [300 秒采样](assets/client-large-motion-300s-2026-11-07.json)与[汇总](assets/client-large-motion-300s-2026-11-07.summary.json)。
- 实际接收PNG的细字、边缘和网格仍可辨，未见大面积色块。PNG导出会短暂阻塞渲染，性能结论取无截图运行，视觉证据取同源另一次运行。配置值不会因观看者网络良好而自动抬高；300秒测试的逐采样实际发送峰值为10.401Mbps，编码器配置上限并非逐秒严格流量整形，也不等于固定线速。真实网络和硬件仍需各自验收。

## 检查与复查

根目录106个文件/1253项测试通过，类型检查通过，修改源码lint通过。Web桥接完整回归837项；Android21项JVM测试、Debug/Release lint及v2/v3签名检查通过；Windows新增至33项更新/回滚/版本一致性检查，并用12个真实子进程回归退出与迟到stdout活动竞争；发布器19项真实RSA/OpenSSL测试通过。

独立复查已修复：Android多个Activity争抢服务、后台麦克风、会中下载；Windowshelper退出后的忙碌锁存、并发bootstrap旧状态回滚、过旧WebView2复用、ZIP与实际可执行版本不一致；发布器空旧目录恢复和源/状态目录重叠。

## Android设备验收边界

宿主未开启CPU虚拟化。Emulator37.2.13及官方35.6.11在持有进程等待/软件模式与TCG opt-in下均于Android启动前以0xC0000005退出。用户决定由其进行真机测试；没有宣称MediaProjection、跨端视频或后台麦克风设备实测已通过。

按用户要求，SDK管理器已卸载模拟器、API35镜像、专用AVD。独立旧版、归档和日志在永久删除被自动审批拒绝后改为移入回收站；保留构建SDK、Gradle和ADB。未改BIOS、系统功能或安全设置。手机测试步骤见 docs/runbooks/android-client-testing.md。

## 发布与实际更新

已于2026-11-07发布至 https://meet.babagan.cloud/ 。网页发布提交49eaef017a5476de81f86b1d9d89855f24e8c3e1，静态产物来自91f5a36，两者前端构建输入一致；清洁提交d2ec257构建的Windows/Android0.1.1以签名序号2发布，浏览器共享组件为0.2.2。所有签名私钥始终保留在本地外部目录，不进入Git、APK/EXE或服务器。

首次预检发现既有Compose测试仍要求SFU网关地址为空，与现有生产样例不符；修正为样例中原有地址后，Debian真实Docker Compose回归通过。发布事务只替换web，逐服务配置与容器身份校验确认API、LiveKit、coturn及外层Caddy未变化。旧下载资源完整迁入 `/opt/babagan-web-meeting/var/downloads`，web只读挂载；Node、FFmpeg和微软签名WebView2运行时均固定大小与SHA-256。发布记录和回滚脚本位于 `/opt/babagan-web-meeting/var/releases/update-20261107T095521Z-native-clients-prebuilt/`。

服务器与外网分别校验安装文件、APK、更新签名、静态资源及运行时镜像；外网14项检查通过，稳定清单/catalog禁缓存，缺失下载返回404，COOP/COEP保持。公网证据见 `assets/client-public-release-2026-11-07.json`。

实际使用生产更新器和公网签名清单，从隔离的0.1.0/序号1安装升级至0.1.1/序号2：忙碌阶段下载文件数为0、当前版本不变；空闲阶段下载825906字节ZIP，RSA、SHA-256、回执及真实可执行版本检查通过，helper实际启动/停止通过，激活新版本指针且保留旧版本。未采集桌面，未修改默认用户安装。此阶段原始证据见 `assets/client-windows-update-2026-11-07.json`；其 `fullUiHealthPending` 表示该阶段尚未执行后续GUI启动验收。

后续从隔离安装根启动实际bootstrap，窗口正常加载线上新首页，显示“已是最新版本 v0.1.1”，`current.pendingHealth=false`，旧版目录保留。WebView2使用独立验收profile，默认用户安装元数据及原profile目录未变。GUI证据见 `assets/client-windows-gui-2026-11-07.json`。关闭时自动化检测到用户输入，停止继续关闭并保留测试窗口/helper；未加入测试会议或发起桌面采集，未绕过安全提示。
