# 0007 Windows 用 ProcessContainer 强制命令网络策略

状态：已采纳　日期：2026-12-01

## 背景

原先 Windows 命令只有低完整性令牌、ACL 和 Job Object：写权限和进程清理由系统托底，但网络只是通过 `HTTP(S)_PROXY` Advisory 地指给本地白名单代理；一个忽略代理设置的程序可以直接出网。macOS 用 seatbelt 关闭其它出路，Windows 没有等价物，因此 `network.state` 只能诚实地报 `advisory`。

微软 MXC SDK 1.1.0（MIT）在支持的 Windows 11 主机上提供 ProcessContainer/PSEC：进程创建前挂上安全环境，由系统执行文件、网络和 UI 约束，并用 kill-on-close Job 管理进程树。该方案不需要管理员安装服务，也不需要直接操作 WFP 或 AppContainer 细节。

## 评审与实测约束

实现前做了跨模型对抗复核，并用独立原型在本机逐项实测。两个结论改变了初稿：

1. **不能使用 MXC 的 runtime proxy 模式。** 它只允许连接代理所在 loopback 端口；宿主机上其它本地端口会被拒绝。这样 `npm run dev`、测试服务、本地数据库客户端等常见开发流程会坏，且比 macOS 现有约束更严格。
2. **方向性 egress 规则能得到和 macOS 相同的形状。** 实测 `default deny + allow 127.0.0.0/8` 下：
   - 连接 `127.0.0.1` 和其它 `127/8` 地址成功；
   - 连接外部 TCP 地址被系统拒绝（10013）；
   - `default deny` 且不给 loopback 规则时本地端口也被拒绝。
3. `ui.disable=true` 会禁止 win32k，Node 以 `0xC0000142` 无法启动。不能把控制台工具需要的 win32k 整体禁掉；但剪贴板和输入注入仍保持拒绝，ProcessContainer 自身的桌面/句柄隔离也仍然启用。
4. Windows 会把容器内 `%TEMP%` 重定向到该沙箱包私有的 `AC\Temp`。这比 Kaelvik 自建的共享 scratch 更隔离；scratch 仍作为读写路径保留，并用于显式缓存位置。
5. `::1` 不能通过当前 CIDR 规则放行；IPv4 loopback 可用，`localhost` 在普通双栈/IPv4 服务下可连接。这是已知的平台规则限制。
6. 长输入下评审网关多次超时，最终跨模型复核以同一 CLI 的可用模型完成。复核指出的运行时降级、代理缺失、环境冲突、路径形式、后台生命周期、驱动器覆盖和依赖义务都已逐项处理或记录。

## 决定

1. **Windows 的强制网络只在使用白名单代理的命令上启用。** 网络策略开放时命令本来就不需要代理，不套默认断网容器；网络策略受限时代理存在，`shell` 的启动路径改用 MXC ProcessContainer。平台 probe 不支持时保持旧低完整性路径，并继续报告 `advisory`。
2. **网络形状：** egress 默认拒绝，唯一放行 `127.0.0.0/8`；ingress 默认拒绝，`host_loopback` 放行。代理由 Kaelvik 自己写入环境，不使用 MXC runtime proxy。这样命令必须经本地白名单代理访问外部网络，同时本地开发服务仍可使用。与 macOS 一样，loopback 上已有的其它服务是可到达的；这是有意的兼容语义，不声称能防止命令滥用宿主机上另一个本机代理。
3. **失败关闭。** probe 只决定平台能力；一旦 probe 成功，单条命令创建容器失败就直接报错，不回落到 advisory 路径。网络受限而白名单代理本身无法启动时，命令也不运行。
4. **文件形状：** 每个固定盘根只读；workspace 与其 scratch 可写。workspace 的 canonical verbatim 路径（`\\?\...`）先转回普通路径，再同时用于 cwd 和策略。可移动盘、映射盘、UNC share 不枚举为整盘只读；workspace 自身无论位于哪里都可写。
5. **进程树与后台命令：** 每条命令一个容器。前台命令仍由 Kaelvik 自己计算超时并 kill；MXC 请求使用无限超时。后台命令不被 MXC 限时，容器/job 的 drop 与 close 会清理整棵树，所有权仍属于启动它的会话核心。
6. **环境：** 从 Windows 用户 profile 的干净默认环境开始，而不是继承 kaelvik-core 进程环境，避免宿主进程里的模型 key 泄露给命令。只额外转发非秘密的工具链定位变量（PATH、工具链 home、虚拟环境等），再叠加代理、TEMP/缓存和调用方显式环境。代理变量只写大写形式，避免 Windows 大小写不敏感环境里的重复键覆盖顺序问题。
7. **UI：** 不禁 win32k（否则 Node 不能启动）；剪贴板读写与输入注入拒绝，ProcessContainer 默认桌面资源隔离保留。

## 依赖与分发

- 新增 Windows-only target dependency：`mxc-sdk = "=1.1.0"`。macOS/Linux 的 clippy target 已验证不编译该依赖。
- `mxc-sdk` 本身是 MIT。当前 Windows 依赖树许可证均为 permissive 系：MIT/Apache/BSD 为主；ICU 数据为 Unicode-3.0，根证书数据为 CDLA-Permissive-2.0，`encoding` 既有传递依赖含 CC0。没有发现 copyleft 义务。此前担心的 `r-efi` 不在当前实际依赖树中。
- MXC 默认不向外部路由遥测：发布 crate 只有在构建时显式提供内部 telemetry group 才会路由，我们没有提供；本地 ETW 事件不包含命令行内容。

## 验证

`crates/core/src/shell.rs` 新增 Windows-only 行为测试，在本机支持主机上实际创建容器验证：

- 外部直连失败；`127/8` loopback 成功；
- 代理、`NO_PROXY`、`NODE_USE_ENV_PROXY`、显式环境和隔离 TEMP 出现；
- canonical workspace 内可写，用户 profile 不可写；
- 后台命令可流式读输出并可停止；
- 既有 127 条核心测试全部通过，包括通过 server RPC 驱动的代理网络测试；
- Windows、Linux、macOS 三个 target 的 clippy 均通过。

## 代价与限制

- 只在支持 PSEC 的 Windows 主机上是 `enforced`；其它 Windows 主机仍是 `advisory`，由 `network.state` 如实展示。
- loopback 全端口可用意味着宿主机上另一个本地代理可能成为旁路；这与 macOS 现有语义一致。若要更强保证，需要牺牲本地开发服务或引入按端口/身份的更细模型。
- IPv6 loopback `::1` 目前不可用；显式使用 `::1` 的工具有兼容性风险。
- 可移动盘、映射盘、UNC share 上的非 workspace 文件可能不可读；workspace 本身仍可写。
- 每个命令创建容器有额外启动成本，但实测四条行为测试合计约一秒量级，当前可接受。
