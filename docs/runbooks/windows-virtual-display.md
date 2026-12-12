# Windows 个人设备关屏连接

本分支提供一套可选的 Babagan 用户态间接显示驱动和 Windows 客户端接入。目标是让已经登记的电脑在显示器关闭并脱离 Windows 显示拓扑后仍可从「我的设备」发起连接。第一版支持一块 1920×1080、60 Hz 的临时屏幕。电脑必须仍在运行，客户端已登录且本地允许个人设备连接。没有加入远程开机、从睡眠唤醒或锁屏自动登录。

## 触发条件

- Windows 仍有一个可用、未旋转的主屏时，沿用原有的单屏采集。只关闭背光、仍保留信号连接的显示器通常属于这一类。客户端不向显示器发送开关机指令。
- Windows 明确报告没有可用目标时，客户端只在发现 Babagan 自己的设备接口后允许请求连接。状态轮询只查询设备，不创建显示器。多屏、旋转、来源不明和查询出错不会触发插屏。已获授权的锁屏桌面若遇到查询权限不足，保留原单屏检查。
- 同账号已登记、服务端票据通过、桌面访问仍有效且无其他共享时，客户端才会请求驱动创建虚拟屏。Windows 发布的唯一主屏必须匹配驱动返回的适配器 LUID 与目标 ID，等待上限 4 秒。失败或授权撤销时关闭句柄。
- 显示准备完成后才显示停止提示并向本机助手申请采集。现有单屏验证、DXGI 采集、编码、P2P 媒体、远控授权和按键释放流程继续生效。会话结束、退出登录、加入会议或客户端退出时释放临时屏。普通桌面的输出身份改变时结束会话，避免改为共享另一块屏幕。
- 会议的共享选择器和被控端逐次确认保持原有行为。没有支持正在使用物理屏时无缝切换到虚拟屏。同一显示目标保留但显卡停止出帧的情况仍需硬件验证。

## 开发构建

在 Windows x64 上使用 PowerShell 7、Visual Studio C++ x64 工具和 Windows SDK。在仓库根目录执行以下命令。

~~~powershell
pwsh -NoProfile -File ./scripts/build-virtual-display.ps1
~~~

脚本使用固定版本、校验 SHA-256 的 Microsoft.Windows.WDK.x64，编译驱动合约及客户端生命周期测试，再构建 UMDF 2.25、IddCx 1.4 驱动。结果在 `output/virtual-display/package/` 下，包括 BabaganDisplay.dll、BabaganDisplay.inf 和 BabaganDisplay.cat。脚本运行 [Inf2Cat](https://learn.microsoft.com/en-us/windows-hardware/drivers/devtest/inf2cat) 生成目录文件。该步骤不进行签名、安装、启用或显示设置变更。客户端按原有 `scripts/build-desktop-client.ps1` 流程构建。驱动单独交付，未加入客户端静默更新，也不要求更新高权限远控服务。

## 待签名包

构建同时生成 `output/virtual-display/signing/BabaganDisplay-x64-unsigned.cab` 和同名 `.sha256`。交接时保留两者。CAB 根目录只有一个 `BabaganDisplay` 子目录，包含 x64 驱动 DLL、INF、CAT 和同次链接生成的公开 PDB。完整调试符号留在本机。普通桌面客户端安装器不进入这个 CAB。

按需运行 `pwsh -NoProfile -File ./scripts/test-virtual-display-cab.ps1`，将 CAB 解包并核对四个文件的 SHA-256。安装了 Windows Debugging Tools x64 时还会用 SymChk 检查 DLL 与 PDB 是否匹配。重新编译会更改二进制、目录及摘要，送签后应保留送签时那一份，避免与后续构建混用。

目前没有对外提交。取得签名渠道后，按[微软签名要求](https://learn.microsoft.com/en-us/windows-hardware/drivers/dashboard/code-signing-reqs)确认账号和证书，再根据[硬件中心提交流程](https://learn.microsoft.com/en-us/windows-hardware/drivers/dashboard/code-signing-attestation)为 CAB 签名并提交。送签前的哈希仅用于核对原始构建，签名后的文件应重新校验并记录哈希。安装时使用签名服务返回的完整、受信任的驱动包。请勿用本地未签名 CAT 替换签名服务返回的 CAT。

## 驱动与客户端边界

驱动通过一个项目专用设备接口和一条无输入的申请命令工作。每个成功申请持有一个文件句柄，其他句柄不能占用或释放它。驱动只公布单一模式，按 Windows 提供的渲染适配器消费 DWM 交换链。没有桌面图像导出、远程输入、文件路径或任意显示拓扑控制命令。文件清理回调负责报告屏幕离开，包括客户端异常退出。驱动层本身不验证账号，允许本机交互用户使用显示设备，远控和采集许可仍由客户端及服务端管理。

本地参考库第 04 章提供了架构思路。实现采用微软公开的 [IddCx 驱动模型](https://learn.microsoft.com/en-us/windows-hardware/drivers/display/indirect-display-driver-model-overview) 与 [显示目标标识](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/iddcx/ns-iddcx-idarg_out_monitorarrival)，未调用其他产品的私有驱动或控制命令。查询使用 [QueryDisplayConfig](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-querydisplayconfig)。

## 实机验收与回退

当前离线构建的 CAT 未签名。正式安装前需完成[驱动包签名和信任验证](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/driver-signing)。仅在有本地恢复手段的测试机上使用可信签名包，并保留 Windows 签名检查。此驱动的硬件 ID 为 `Root\BabaganDisplay`。首次安装需创建一个根枚举设备节点，驱动进入存储区本身不会创建该节点。可在专用测试机通过本地管理员批准的安装流程创建，例如微软 [DevCon Install](https://learn.microsoft.com/en-us/windows-hardware/drivers/devtest/devcon-install)。先核对是否已有该型号，更新不要重复创建节点。

| 场景 | 通过条件 |
| --- | --- |
| 已装驱动、有物理屏 | 待机与正常连接都不新增显示器。分辨率、帧率和鼠标坐标保持原样 |
| 关闭并断开最后一块屏幕 | 设备仍可被呼叫，校验票据后仅出现一个虚拟屏。验证首个可见帧、桌面刷新、拖动、点击和键盘 |
| 电脑启动时已无屏 | 在已登录的交互会话下再次验证启动、授权和首帧。分别记录 Windows 10、11 及混合显卡下的 DXGI 输出 |
| 驱动缺失、无效票据、超时或停止时驱动仍在响应 | 不进入未授权采集。迟到的句柄被释放，无残留显示器 |
| 拔插物理屏、锁屏与解锁 | 普通桌面不得自动改控其他输出。锁屏继续遵从现有桌面权限要求 |
| 正常断开、进程异常退出 | 临时显示器消失，下一次重新授权仍可用。连续重复连接检查单屏约束和回收 |
| 开启原生 AV1、H.265、H.264 | 核对硬件编码、跨适配器路径、实显帧率、光标是否重复及输入时延，确认驱动可被现有采集组件实际读取 |

回退时先结束个人设备会话，确认临时屏已释放，再由本机管理员在设备管理器中只移除 Babagan Virtual Display Adapter。保留物理显卡和其他产品的虚拟显示驱动。
