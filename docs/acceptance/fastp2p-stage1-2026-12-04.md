# Babagan × fastp2p 第一阶段实测

2026 年 12 月 4 日（香港时间），用同一台 Windows 电脑和 Android 手机对照 fastp2p 2.0.164 与标准 WebRTC 的 IPv4 直连。Windows 使用 WLAN，Android 使用蜂窝网络。USB 用于测试信令和日志采集，数据传输走各自的实际网络。

**Windows 切换到代理模式后，40 秒窗口内 fastp2p 的 IPv4 直连为 3/4，WebRTC 为 0/4。** 三次成功均确认公网 IPv4 QUIC 路径并收到 UDP 回显。第四次在 Android 心跳中断期间失败，仍计入分母。恢复 Android 客户端后重新连通。样本证明 fastp2p 能打通这组 WebRTC 未直连的网络，尚不足以估计普遍提升幅度。

## IPv4 直连和建连耗时

| Windows 模式 | fastp2p IPv4 直连 | WebRTC IPv4 直连 |
| --- | --- | --- |
| TUN | 0/2，40 秒窗口 | 0/8，10 秒窗口 |
| 代理 | 3/4，40 秒窗口 | 0/4，40 秒窗口 |

- 成功轮次从 Windows 探针启动到首个回显为 **24.24–26.48 秒**，包含网关鉴权和此前的 IPv6 尝试。仅计最后成功的 IPv4 请求，到转发就绪为 **1.07–1.51 秒**。
- TUN 下 Windows 日志出现假 IP，网关 UDP 映射发现超时。测试配置换用数值 IPv4 STUN 后，网关映射仍超时。切换到代理模式后，映射探测恢复。
- WebRTC 对照是强制 IPv4 的独立 DataChannel 探测，无 TURN 媒体中继。两端在代理模式四轮中均发出 ICE 检查，成功回包为零。Babagan 在本机对 Chrome 和 Edge 另跑了 8 项端到端测试，全部通过。
- Windows 原测试节点被删除后已重新登记。新身份再次打通 IPv4，并完成了受控丢包实验。

## 受控丢包下的回显延迟

使用签名校验通过的 WinDivert 2.2.2，仅匹配已建立的 Windows → Android IPv4 QUIC 流。丢包窗口每 25 个匹配的出站 UDP 包丢弃一个。RTT 按发出探测的时刻归入窗口，每个边界剔除 0.5 秒。

| 窗口 | 丢弃 UDP 包 | 探测回显 / 发出 | RTT p50 | RTT p95 | 最长 RTT |
| --- | --- | --- | --- | --- | --- |
| 基线 | 0/212 | 93/93 | 92.4 ms | 113.4 ms | 118.9 ms |
| 注入丢包 | 16/415（3.9%） | 181/181 | 90.9 ms | 115.9 ms | 181.5 ms |
| 恢复 | 0/193 | 85/85 | 93.5 ms | 110.1 ms | 117.9 ms |

本轮测量的是小包回显 RTT。真实屏幕端到端延迟、媒体负载下的排队和吞吐量，以及 WebRTC 直连在相同丢包下的表现仍待验证。测试结束后确认 WinDivert 服务项已移除，会议服务就绪检查正常。实验借用 fastp2p 官方网关，生产服务器未部署测试网关。

## 上游实现的可核对范围

检查的上游提交为 a51f81b83e016b57ea84c99853d64ffcf1b6c464。公开客户端实现了 NAT 探测、双端打洞的发包策略、胜出 UDP socket 的选择和 QUIC 启动。公开仓库提供测试协调器，并引用了生产网关的单独构建。本次核对未找到生产网关的公开源码或发行包，其调度细节和自建兼容性仍需验证。 [打洞实现](https://github.com/windows0041/fastp2p/blob/a51f81b83e016b57ea84c99853d64ffcf1b6c464/src/client.c#L12200-L12228) · [测试协调器](https://github.com/windows0041/fastp2p/blob/a51f81b83e016b57ea84c99853d64ffcf1b6c464/tests/gateway_fixture.py#L1-L7) · [官方发行](https://github.com/windows0041/fastp2p/releases)

## 归档

[脱敏测量包](assets/fastp2p-stage1-2026-12-04.zip)包含逐轮测量、改用固定占位符的打洞日志、受控丢包计数、依赖 SHA-256 和独立测量脚本。公开 ZIP 的 SHA-256 为 **a475499c270babad91240945f99268317a25199c1df047cb25cee7fbc0d30e8e**。原始日志、测试工具包和上游源码快照已封存在本机。
