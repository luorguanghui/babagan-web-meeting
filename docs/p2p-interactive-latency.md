# P2P 远控发送和输入延迟

本次以参考 13 的发送节奏和视频缓冲，以及参考 16 的手机输入、视口和控制链路为依据。沿用当前协议中的账号、设备和逐次远控授权。

| 层次 | 在 Babagan 中的接入 |
| --- | --- |
| 采集和输入聚合 | 绝对坐标只保留最新的一份，输入结束时用原有可靠通道补齐最后的落点。键鼠按下、释放和文本继续按可靠顺序提交。 |
| 控制传输 | 现有 WebRTC SCTP 连接把高频移动与可靠输入分开。新端在同一次授权内可启用输入确认，主机成功提交实际键、点击或文本后才回确认。 |
| 注入与恢复 | Windows 输入工作队列与心跳分开。授权结束时清理已按下的键鼠。重连和锁屏期间停用旧输入授权。 |
| 采集和编码 | 原有 DXGI、D3D11、硬编码和队列控制继续负责采集编码。Windows 原生 GStreamer GCC 负责 RTP 发包，0.1.57 用高精度定时器等待既有发送时刻，并沿用 GCC 的队列和发送额度。 |
| 媒体传输 | 打洞的双向媒体预检一通过即确认，并交给标准 ICE。在窗口内继续重发认证回执。选路仍以实际解码和有效候选为依据。 |
| 接收和显示 | 遥控活动中，健康直连的 RTP 视频可以请求更小的缓冲。音频缓冲由浏览器处理，有丢包、冻结、换路或停止控制时恢复接收器原有设置。已有本地光标及视频边界机制继续用于低延迟显示。 |

「画质与连接」里的输入确认往返时间从观看端发出可靠输入算至被控端提交后收到确认。统计为当前授权的最近采样，按样本量显示 P90 与 P99。这个数字不含远程应用重绘、截图、编码和播放时间。 [WebRTC 数据通道](https://www.rfc-editor.org/rfc/rfc8831.html)

接收器的低延迟请求按浏览器支持能力启用。实际缓冲仍受浏览器可用范围约束，可在「画质与连接」查看近期抖动缓冲时长。当屏幕声音和视频仍需同步时，接收器沿用浏览器的同步缓冲策略。 [WebRTC 接收器缓冲规范](https://w3c.github.io/webrtc-pc/#dom-rtcrtpreceiver-jitterbuffertarget)

手机点按后，Windows 只对普通桌面上确认获得焦点的标准非密码编辑控件发送软键盘提示。手机根据视口变化调整画面位置，并在键盘收起时复原。自绘控件、浏览器页面内的输入框和不支持自动唤起的 WebView 使用手动键盘入口。锁屏和游戏锁鼠时停用自动提示。

剪贴板仍由操作者发起读取或发送。Windows 短时被其他进程占用时可以有限重试，每次重试和取得访问权后都复核当前授权。剪贴板保持原有纯文本范围。

定制 Mix-KCP/RS-FEC 要求双方替换 DataChannel 传输实现。浏览器、Android WebView 和现有原生发送器目前共用标准加密 WebRTC 传输。内核注入驱动、锁屏自动登录、系统级 GPU 实时优先级及文件或图片剪贴板属于独立工程范围。 [Windows 输入完整性限制](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput)

## 接入入口与构建

会议内远程协助和「我的设备」个人设备远控共用输入确认、Windows 焦点识别、接收器低缓冲和剪贴板逻辑。Android 作为控制端使用软键盘避让。Windows 原生采集使用随包分发的 RTP 发送器，浏览器和 Android 发布入口由各自的 WebRTC 运行时负责发包。输入确认由双方在已授权的 DataChannel 上协商，功能无需新增服务配置。

Windows 0.1.57（更新序号 58）接入高精度 RTP 发包定时器。Android 继续使用 0.1.12（版本代码 13）。从本次源码根目录运行以下构建命令。

```powershell
pnpm build
pwsh -File ./scripts/build-desktop-client.ps1 -Destination output/l58 -Sequence 58 -GStreamerRuntime output/gstreamer-portable
pwsh -File ./scripts/build-android-client.ps1 -Configuration Release
```

Windows 构建的运行时参数指向项目已有的原版 GStreamer 1.28.9 便携包，构建脚本会编译并装入 libnice 和 Windows 定时器补丁版 RTP 插件。构建校验原版插件的 SHA-256，并用完整帧发包测试检查延迟。Android 如需签名，可向同一脚本传入已有应用签名的 `-SigningStore`、`-SigningAlias` 和 `-SigningPasswordFile`。完整体验依赖配套的 Web 构建。

## 开发验证

0.1.55 的定时发包器压低了突发峰值，也把普通视频帧的包分散到更长的时间内。用两版签名包中的同一 RTP 插件入口测量 60 fps、3.62 Mbps GCC 估值及混合音频，当前帧从首包到末包的中位耗时从 0.13 ms 增至 11.99 ms。0.1.56 恢复原版 RTP 插件，新增整帧组装延迟回归用例，测量首包、末包和完整帧。0.1.57 恢复高精度等待。Windows 无法继续使用高精度定时器时，由原 GStreamer 时钟接手。发送端组装数据和接收端的抖动缓冲应分别核对。

本机 Edge 通过了 Windows 原生 H.264、Opus、TWCC 和控制通道的直连及 TURN 转直连测试。个人设备浏览器端到端用例也验证了实际解码、当前授权和输入确认。实机验收应包含首次连接、切换 VPN、锁屏后恢复、Android 软键盘和自动更新后的重启。Windows 安全桌面的输入行为遵循现有系统权限，Android 由系统管理安装确认。
