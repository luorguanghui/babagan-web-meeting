# 历史设计、实施计划与接力记录

本目录的日期化计划和规格保留当时的约束、示例与结果。今天的部署、回滚、客户端更新和验收使用各自的现行手册。旧任务里的主机、网络、开关、测试命令和预期输出只适用于原提交与原环境。

## 现行入口

- [产品需求](../01-product-requirements.md)、[技术架构](../02-technical-architecture.md)和[实现规格](../03-implementation-specification.md)
- [P2P 与屏幕传输](../07-p2p-screen-share-design.md)、[测试与验收](../05-test-and-acceptance.md)和[安全与隐私](../06-security-and-privacy.md)
- [部署与运维](../04-deployment-and-operations.md)、[跨主机迁移](../runbooks/server-migration.md)、[发布记录](../runbooks/deployment-record.md)和[回滚记录](../runbooks/rollback-record.md)
- [现场交接与独立版本](../runbooks/babagan-handoff.md)、[客户端签名发布](../runbooks/client-releases.md)和[Windows 原生 RTP](../runbooks/gstreamer-native-rtp.md)

## 历史入口

[实施计划目录](plans/)与[设计规格目录](specs/)按日期保存。下面列出容易被当作现行操作的历史阶段及对应入口。

| 历史阶段 | 当时范围 | 现行参考 |
| --- | --- | --- |
| [首版 Web](plans/2026-08-07-web-meeting-implementation.md)与[主机准备提案](plans/2026-08-08-reusable-server-bootstrap.md) | 单房、早期网络约束和未交付的引导脚本 | [部署与运维](../04-deployment-and-operations.md)、[三房验收](../runbooks/three-concurrent-meetings.md) |
| [早期 P2P 混合](plans/2026-08-11-p2p-hybrid-implementation.md)、[生产加固](plans/2026-08-11-p2p-production-hardening.md)和[同机 TURN](plans/2026-08-11-p2p-transport-visibility-and-turn.md) | 当时的 LiveKit 发布顺序、直连限制、coturn 初次上线 | [现行 P2P 设计](../07-p2p-screen-share-design.md)、[测试与验收](../05-test-and-acceptance.md) |
| [2026-08-14 部署记录](../deploy-2026-08-14-p2p-quality-fixes.md)与[事务部署设计](specs/2026-08-17-deployment-documentation-design.md) | 当时的目标构建、部署与回滚记录 | [部署与运维](../04-deployment-and-operations.md)、[回滚记录](../runbooks/rollback-record.md) |
| [双 TURN 与切站](plans/2026-09-01-share-turn-provider-and-deployment.md)、[回环探测](plans/2026-09-03-cloudflare-turn-path-probe.md)和[共享锁恢复](plans/2026-09-05-p2p-turn-recovery-and-share-state.md) | 旧 Cloudflare TURN、旧 DNS 代理策略、当时的 LiveKit 轨道和共享锁关系 | [跨主机迁移](../runbooks/server-migration.md)、[现行 P2P 设计](../07-p2p-screen-share-design.md) |
| [Cloudflare SFU 首版](specs/2026-10-10-cloudflare-sfu-detail60-design.md)与[恢复设计](plans/2026-10-25-cloudflare-recovery.md) | 直连/网关设计演进、首次屏幕发布与恢复试验 | [当前网关与冒烟配置](../04-deployment-and-operations.md#32-生产环境和秘密)、[真实会议验收](../05-test-and-acceptance.md) |
| [旧 WASM](specs/2026-10-10-wasm-screen-share-design.md)、[早期 1080p60 修复](plans/2026-11-07-screen-1080p60-repair.md)、[原生共享演进](specs/2026-11-30-native-sharing-p2p-next-design.md) | 各阶段的实验路径、目标和测量 | [Windows 原生 RTP](../runbooks/gstreamer-native-rtp.md)、[Android 真机验收](../runbooks/android-client-testing.md) |

[8 月实现报告](../../.superpowers/sdd/2026-08-07-web-meeting-implementation/task-10-report.md)和[9 月 TURN 同步报告](../../.superpowers/sdd/2026-09-01-share-turn-provider-and-deployment/task-4-report.md)由 Git 跟踪，其余 SDD 接力和补丁可能只存在于原工作目录。接力账的测试计数与部署自报按原提交和记录范围引用。补丁、计划签出及目标机运行证据分别留存。
