# Android 0.1.15 共享与重传验收

Android 版本码 16。升级需要配套网页和同证书 APK。旧 APK 继续用原有 WebView 发送。会议、信令、权限确认和本机预览仍复用现有代码。

## 正式发布与验证

2026-12-20 已发布[配套网页](https://meet.babagan.cloud/#downloads)及[安卓正式签名包](https://meet.babagan.cloud/downloads/clients/android/0.1.15/Babagan.apk)，[发布序号 16](https://meet.babagan.cloud/downloads/clients/android-current/release-proof.json)。本地分支 `codex/android-native-015` 的构建提交为 `513fb7cf78115b0c6022b903c0ab1c2b0c3ab497`，基于前一版生产网页 `1affc24`。通过增量 Git bundle 交付服务器。API 和 Windows 客户端保持原版本。

- 97 项安卓 JVM 测试和 1,592 项 Web 测试通过。Android Lint 为 0 错误、8 警告，Web TypeScript 构建与相关 ESLint 检查通过。
- 新旧 APK 证书相同。官网完整下载 30,196,114 字节，与本地签名包逐字节一致。APK v2/v3、稳定渠道清单、发布清单和站点证书关联均已核验。APK SHA-256 为 `1cc6ab745afc7901a0f610138d4476cc38b43989187abd8f0a289cd6eb6434cb`。
- 服务器 45 个网页文件与发布清单一致。入口 `/assets/index-B9lSl_5N.js` 在本地、线上容器和公网站点的 SHA-256 均为 `4206db4780a965023c65a2ddb97d4d6fb02ef8c8c0ed278bc6506cea8f1dd16a`。五个会议容器健康，公网就绪检查返回 ready。
- 服务器网页发布记录位于 `/opt/babagan-web-meeting/var/releases/update-20261220T044320Z-1834050/release.json`，同目录留有 `rollback.sh`。若设备不兼容，可先在共享设置选“浏览器编码”。APK 修正发布应使用同一签名和更高版本码及序号。

## 媒体路径

- 新版选择 P2P、自动或 H.264 时，安卓采屏服务对每个观看者建立独立的只发连接。WebView 只转发这些连接的信令和筛选过的统计。画面取自同一条 MediaProjection 视频轨，设备音频取自同一条排除了本应用的播放捕获轨。原生端不会重新打开麦克风。Android 14 单应用共享以系统回调给出的内容尺寸为准。
- 自动模式按 SDK 实际可发送能力优先 H.265，再试 H.264。手选 H.264 时只试 H.264。每个观看者的原生连接以分配码率设置一次启动提示，人数变化时仅更新上限。保留拥塞控制及静止画面节流。每路核对实际 SDP 的 NACK 与 RTX 负载映射。既有网页回退适用于不支持的设备、协商失败、VP8、单路上传和超出四路原生连接的观看者。需要用诊断中的编码器实现核实硬件加速。
- 每位观看者按实际重传字节占比连续两次越限才让出码率，预留上限 25%。预留达到 20% 时限制到最高 30 fps，连续四个低压力样本后逐步恢复。只用作预览时，本机桥接视频请求 15 fps、宽高减半，浏览器或 SFU 用到它时恢复。原生服务仍需完成本机预览协商。
- Android 接收端在重传压力下为往返时间和抖动留出播放时间，观看时请求上限 220 ms，分轨远控修复时上限 100 ms。实际缓冲取决于 WebView。诊断中的 NACK 是请求次数，重传数据是字节数，二者都不表示最终丢帧数。
- 当前网页的通话麦克风保留 WebRTC 降噪和回声消除。安卓路由、录音轨或前后台状态变化后，只有平台明确报告关闭才重新应用约束。持续关闭会提示使用耳机。通知可请求静音，状态跟随实际通话麦克风，不能从通知开启录音。

## 复测

1. 在调试版中用 `adb shell am start -n cloud.babagan.meeting/.MainActivity --ez bridge-test true --ez sender-test true` 跑合成画面。核对 `adb logcat -d -s BabaganTest:I` 中的 native.framesSent、native.framesDecoded 和 ended。调试源不进入正式版。实机投屏另按 [手机验收](../runbooks/android-client-testing.md) 执行。
2. 同一会议中先加入 Windows 和 Android 观看者，再从手机共享。分别测整屏、单应用、横竖屏、静止桌面、播放声音、拒绝设备录音、系统停止和再次授权。确认原生发送时显示 Android WebRTC 和实际协商的 H.265 或 H.264，切换为兼容发送或 SFU 时恢复用户选择的画质。
3. 持续丢包、移动网络切换、多人加入时记录 NACK、重传字节、RTT、码率上限、解码与显示帧。停止丢包后检查码率和播放延迟恢复。插拔耳机、切换蓝牙、后台通知静音、回前台再开麦，单独检查是否削音、静音、回声。
4. 本机 Windows 下用合成画面测试桌面 WebRTC 回环，受控丢弃 1,503 个候选视频包中的 75 个。发送端 NACK 计数增加 75，重传 75 包共 81,597 字节。解码计数由 16 增至 243，恢复后增至 343。安卓协商检查代码接受该次双向 SDP。测试未覆盖安卓运行时。
5. 本机未接入 Android 真机。API 37 模拟器缺少虚拟化加速，软件模式未能启动到可用状态。安卓实际编码能力、后台续传、设备声音及降噪听感尚未实测。

[Android 投影生命周期](https://developer.android.com/media/grow/media-projection) · [WebRTC 统计字段](https://www.w3.org/TR/webrtc-stats/)
