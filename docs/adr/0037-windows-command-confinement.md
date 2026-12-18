# ADR 0037：Windows 命令优先进入 ProcessContainer，低完整性标记只做一次

日期：2026-12-05
状态：接受

## 背景

设计评审 3.3 指出 Windows 命令隔离有两个相互关联的问题：

1. MXC ProcessContainer 只在网络受白名单限制时使用（ADR 0007）。网络开放时命令退回“低完整性令牌 + Job Object”路径，于是同一台支持 ProcessContainer 的机器上，文件系统和进程隔离强度会随网络策略变化。
2. 低完整性回退路径为了让命令能写 workspace，会执行递归的 `icacls <workspace> /setintegritylevel (OI)(CI)L /T`。它只在当前核心进程内缓存，下一个核心进程会对同一个 workspace 再跑一遍；大仓库中这是重复且昂贵的启动成本。

递归降低整个 workspace 的完整性级别本身也是回退路径的固有代价：低完整性进程要修改已有文件，系统对象必须允许它写入。这个代价不能靠缓存完全消除，只能尽量用 ProcessContainer 避开，并在必须回退时避免重复执行。

## 决策

1. **Windows 上只要 MXC probe 成功，命令就进入 ProcessContainer，不再以是否存在网络代理为条件。** 网络受限时继续使用 ADR 0007 的 `default deny + loopback allow` 形状；网络开放时显式使用 ingress/egress 默认允许，保持“开放网络就是开放网络”的语义，同时仍获得 ProcessContainer 的文件系统、UI 和进程树隔离。
2. **平台 probe 失败时仍回退到低完整性 Job Object 路径。** 这和 ADR 0007 一致：probe 决定平台能力，单个容器创建失败仍失败关闭，不静默降级。
3. **低完整性 workspace 标记增加机器级、每 workspace 的完成记录。** 记录保存在用户本地缓存目录（优先 `%LOCALAPPDATA%\kaelvik\low-integrity-workspaces\`，没有该变量时用进程临时目录下的同类目录），文件名是 canonical workspace 路径的稳定散列和长度。只有递归 `icacls` 成功后才创建记录；记录存在时跳过重复标记。
4. **保留进程内缓存作为快速路径。** 机器级记录解决跨核心进程重复，进程内缓存避免每次命令都触碰文件系统。
5. **shell 解释器选择不在本 ADR 改变。** `cmd /D /C`、Git Bash/pwsh 支持和模型提示词属于另一批协议/配置工作。

## 安全理由

- ProcessContainer 的约束在进程创建前由系统安全环境执行，且不依赖先修改 workspace ACL/完整性级别；能用时应优先于低完整性回退。
- 网络开放不等于文件系统也应开放。把容器用于开放网络命令提高隔离，不改变网络语义。
- 标记缓存只能让核心跳过“降低权限”的操作。缓存被伪造或碰撞时最坏结果是命令仍写不进未降低完整性的 workspace，即失败关闭；它不能提升命令权限。
- 记录文件只表示“该 canonical workspace 已经成功降低完整性”，不携带凭证、命令、策略或审计内容。

## 没有做的

- 不声称低完整性回退是强隔离。它仍是平台不支持 ProcessContainer 时的兼容路径，`network.state` 也继续如实报告 `advisory`。
- 不持久记录“曾经用 ProcessContainer”或改变网络状态报告；容器能力每次由 probe 决定。
- 不试图撤销已经降低完整性的 workspace。这个操作无法可靠区分核心以前降低的和用户有意降低的对象，且撤销可能破坏正在运行的安装。
- 不改变 macOS/Linux 沙箱。

## 影响

- 支持 MXC 的 Windows 主机上，开放网络命令也不再触发递归 `icacls`，因此大多数 workspace 不会被降低完整性。
- 不支持 MXC 的主机上，同一用户的多个核心进程共享低完整性标记记录；只有首个核心会支付递归 `icacls` 成本。
- workspace 被删除后在同一路径重建时，记录仍可能存在。若新目录没有继承低完整性，命令写入会失败，而不是静默获得更高权限；用户可删除缓存记录让核心重新标记。这个失败关闭的代价被接受，因为自动重新递归标记会让缓存失去意义。
- ProcessContainer 不承诺完整的无约束网络兼容性；例如 ICMP/`ping` 这类 raw-socket 工具在容器内不可用。TCP/UDP 开发工具和 shell 命令仍是支持对象，raw socket 兼容性不作为开放网络语义的一部分。
