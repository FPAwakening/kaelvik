# 0008 Linux 用网络命名空间与 Landlock 约束命令

状态：已接受　日期：2026-12-01

## 背景

Linux 目前只有路径检查和代理环境变量：一个忽略 `HTTP(S)_PROXY` 的程序可以直接出网，`network.state` 只能报告 `advisory`。架构文档早期写过 “bubblewrap + landlock + seccomp”，但没有确定 loopback、代理桥接、进程生命周期和失败语义。

Windows（ADR 0007）与 macOS 的形状是：网络策略受限时，命令只能访问宿主机 loopback；本地白名单代理监听在 loopback 上，命令经它访问被允许的外部地址。Linux 的网络命名空间能结构性关闭直接出口，但它的 loopback 是私有 loopback，不等于宿主机 loopback。用户已明确选择“开发便利优先”：命令内启动的开发服务必须尽量仍能按终端输出里的 `127.0.0.1:<port>` 从宿主机打开。

## 调研与对抗复核结论

1. **Landlock 适合约束写文件，不适合承担网络出口判定。** Landlock 的文件系统控制在 Linux 5.13 后出现，读写权限本来就是分开的访问位：只 handle `AccessFs::from_write()` 时，读与执行不受 Landlock 影响。`TRUNCATE` 在 ABI v3（约 Linux 6.2）才出现；`O_RDONLY|O_TRUNC` 这类截断语义说明旧 ABI 无法完整表达写约束。网络规则是按端口 TCP bind/connect，不能按目标 IP、域名或“只到本机代理”表达，不能替代网络命名空间。
2. **网络命名空间是免 root 关闭直接出口的结构性机制。** 新网络命名空间里只有 loopback，没有宿主机或外部网络路由；TCP、UDP、raw socket 都不能绕过。它需要用户命名空间提供命名空间内的 `CAP_SYS_ADMIN`/`CAP_NET_ADMIN`。
3. **跨模型复核关于 `setns` 权限的判断需要按内核当前实现再修正。** `security/commoncap.c` 确有 owner-euid 规则：目标用户命名空间是当前用户命名空间的直接后代，且当前进程 euid 等于该后代命名空间 owner 时，当前进程被视作在后代命名空间内拥有能力。但 `net/core/net_namespace.c` 的 `netns_install` 还要求调用者在**自己当前用户命名空间**里也有 `CAP_SYS_ADMIN`；只靠 owner-euid 直接 `setns` 网络命名空间会失败。真实 Linux probe 已证实这一点。
4. **runner 只能短暂进入 holder 的用户命名空间，不能把命令留在那里。** 正确顺序是：runner 先 `setns` 进入 holder 的用户命名空间（owner-euid 规则允许同一真实用户这样做），再 `setns` 进入共享网络命名空间，随后立刻创建每条命令自己的用户、PID、mount 命名空间。用户命名空间先单独 `unshare`，再 `unshare(CLONE_NEWPID|CLONE_NEWNS)`，保证后两个命名空间由命令自己的用户命名空间拥有。进入 holder 用户命名空间时还没有执行任何命令内容；untrusted shell 只在 runner 自己的子用户命名空间里启动。这样网络命名空间仍由 holder 的用户命名空间拥有；可信 runner 在 exec 前短暂拥有自己用户命名空间能力，但 exec 后的 shell 有效 capabilities 为零；即便存在异常残留，它们也属于子用户命名空间，对共享网络命名空间没有 `CAP_NET_ADMIN`，不能改路由或接口。
5. **不要把命令映射成 uid 0。** holder 可以用常见的 `0 <host-uid> 1`，因为它需要配置 `lo`。命令自己的用户命名空间则写单行 `<host-uid> <host-uid> 1`、`<host-gid> <host-gid> 1`，使 `id -u`、文件归属和工具行为尽量接近宿主机。非零 uid 加上 `no_new_privs` 后，exec shell 时不会自动保有完整能力；再设置并锁定 `SECBIT_NOROOT`/`SECBIT_NOROOT_LOCKED` 作为 defense in depth。不能把 SECBIT 当成唯一能力边界。
6. **bubblewrap 不是当前最小正确依赖。** 它的强项是挂载命名空间；当前基线不隐藏可读文件，只需要限制写。更重要的是它不能加入既有网络命名空间，而共享网络命名空间是跨命令开发服务的关键。bubblewrap 还是 LGPL 系统组件；不引入。
7. **pathname Unix socket 是网络命名空间外的旁路。** abstract Unix socket 随网络命名空间隔离；pathname Unix socket 走文件系统名字，不受网络命名空间隔离。`docker/podman`、ssh/gpg agent、dbus 等本机 socket 可能间接提供出网或命令执行能力，所以受限命令不能把宿主机 Unix socket 当作普通文件继续可达。
8. **`socketpair(AF_UNIX)` 不能无条件放行。** stream/seqpacket socketpair 创建后处于 connected 状态，Linux 不允许再连接到别的地址；但 datagram Unix socket 可以按 Linux 语义先 `connect(AF_UNSPEC)` 断开再连接新地址。如果允许 datagram socketpair，它可能绕过“禁止创建 Unix socket”的意图。因此 seccomp 只允许 `SOCK_STREAM`/`SOCK_SEQPACKET` socketpair，拒绝 `SOCK_DGRAM` socketpair。
9. **io_uring 必须整体关掉。** `io_uring_setup` 是入口，但如果继承到既有 ring，`io_uring_enter/register` 仍能操作。runner 不继承多余 fd，同时拒绝 `io_uring_setup`、`io_uring_enter`、`io_uring_register`。
10. **自动发布 listener 不能用核心直接读 holder 的 `/proc/<pid>/net` 作为唯一机制。** `/proc` 访问受 hidepid、ptrace、LSM 和容器环境影响。holder 自己就在该网络命名空间里，应该由 holder 读 `/proc/self/net/tcp{,6}` 并经控制 UDS 回答核心，减少权限假设。

## 决定

### 目标形态

1. **文件写约束用 Landlock。** 每条 Linux 命令在执行前应用 Landlock：只 handle 写类权限，读与执行不受 Landlock 影响。写类集合按当前 crate 支持的最新 ABI 请求，实际由内核 ABI 交集执行；最低接受 ABI v3，因为 v1/v2 不能完整表达 truncate。可写位置是 workspace、每核心私有 scratch 临时目录、`/dev/null`、命令私有 `/dev/shm` tmpfs 和一组明确列出的工具链缓存目录；runner 把 `TMPDIR` 与 `XDG_RUNTIME_DIR` 都指到这个 0700 scratch。缓存与 scratch 目录在启动命令前由可信 runner 创建。`/dev/null` 只授予文件写/truncate 所需位；目录类位置授予目录下完整写类集合。不授权整个 `/tmp`：最小环境下 runtime 目录可能位于 `/tmp` 之下，授权父目录会让命令干扰控制 socket。
2. **Landlock 的最低完整写语义是 ABI v3。** ABI v1/v2 无法控制所有 truncate 形态，不声称完整写约束。虽然网络命名空间本身不依赖 Landlock，但本设计的命令沙箱基线是写约束与网络约束同时成立；因此 Landlock 不可用或有效 ABI 低于 v3 时，confined runner probe 判平台不支持，受限网络命令保持 advisory，而不是只保留网络一半边界。若 probe 证明 ABI v3 可用而运行期应用失败，该命令不运行。ABI v5 的 `IOCTL_DEV`、ABI v9 的 pathname-Unix resolve 位会随 write 集合在可用内核上生效；ABI v6 的 signal/abstract-Unix scope 首版不启用，因为开放网络命令仍被设计为可以使用本机 Unix 服务，而 signal 隔离大部分已由私有 PID namespace 提供。
3. **网络限制用每核心一个持久网络命名空间。** 网络策略受限时，安全核心惰性创建一个 holder。holder 是同一个 `kaelvik-core` 二进制的隐藏模式，顺序是 `unshare(CLONE_NEWUSER|CLONE_NEWNET)`、写 `deny` setgroups、写 holder 自己的 uid/gid map、在新 netns 内创建 datagram socket 并用 `SIOCSIFFLAGS` 把 `lo` 拉起。初始化结果必须经明确 readiness 通道回报；core 不得只凭进程存在就读 `/proc/<pid>/ns/net`。
4. **runner 短暂经 holder 用户命名空间进入网络命名空间。** 每条命令由隐藏 runner 启动。runner 先打开 `/proc/<holder-pid>/ns/user` 并 `setns(CLONE_NEWUSER)`，再打开 `/proc/<holder-pid>/ns/net` 并 `setns(CLONE_NEWNET)`；随后先 `unshare(CLONE_NEWUSER)` 并写 identity map，再 `unshare(CLONE_NEWPID|CLONE_NEWNS)`。第一段只运行可信 runner 代码，不执行命令内容；第二步后命令在自己的用户命名空间里，对共享 netns 没有管理权限。probe 必须真实验证这个顺序；失败则平台不支持 enforced。
5. **PID/mount 命名空间有真正的 init，且 `/proc` 必须是私有的。** runner unshare PID+mount namespace 后 fork 出 pid-1 init。init 先把复制来的挂载传播改为 private，再在 `/proc` 上挂载当前 PID namespace 自己的 procfs；否则继承的宿主机 `/proc` 会暴露宿主机进程及其 `/proc/<pid>/fd` 入口，削弱 PID namespace 边界。init 再把 `/dev/shm` 换成私有 tmpfs，使命令能使用共享内存 API 而不进入宿主机共享内存命名空间。完成这些可信挂载后、fork shell 前，init 必须显式清空 effective/permitted/inheritable capabilities；不能只依赖 exec 的 capability 语义，否则 pid-1 会一直持有用户命名空间的全量能力。随后应用 Landlock/seccomp 并 fork shell；若先应用 Landlock，内核会把替换 `/proc`/`/dev/shm` 也当作越界写拒绝。init 循环 wait/reap；shell 结束后 init 退出，内核清掉该 PID namespace 的剩余后代。runner 留在父 PID namespace 等待 init 并传递退出状态。shell 不是 pid-1，避免依赖 shell 的 reaping 行为。
6. **命令 uid/gid 尽量保持原样。** runner 在自己的用户命名空间中写单行 identity map：`<host-uid> <host-uid> 1`、`<host-gid> <host-gid> 1`。首版不能映射 supplementary groups；依赖补充组才能读写的文件在受限命令里可能不可用。这是 user namespace 免 root 隔离的已知代价，写入限制文档。
7. **代理由 TCP→UDS 桥接进入命名空间。** 核心现有 HTTP 白名单代理除 TCP loopback 外，同时监听一个 pathname UDS。holder 在命名空间内 loopback 监听 TCP；每个入站连接由 holder 转发到宿主机代理 UDS。命令拿到的 `HTTP(S)_PROXY` 指向 holder 的命名空间内端口。代理仍在宿主机侧按域名、端口与规则判定，审计路径不变。
8. **控制平面是一个保护起来、且在命令命名空间内被遮罩的 pathname UDS。** proxy/control socket 放在 core 创建的 0700 目录。实现使用 `$XDG_RUNTIME_DIR`、`$HOME` 或 `/tmp` 下的 `.kaelvik-linux-<core-pid>-<random>`，优先选择不位于 workspace 内的候选基目录，并检查 socket 路径长度；没有可用基目录时 probe 判不支持。不能只依赖“目录不在 workspace 下”：用户完全可能把 home、`/tmp` 甚至更大的目录作为项目打开，递归 workspace 规则会连带授权 runtime 目录。可信 init 因此把 runtime 目录绑定遮罩成同名 `.mask` 兄弟目录的私有视图，再在遮罩后的视图中重建 scratch；控制/proxy socket 在命令里根本不可见，scratch 仍跨同核心命令持久存在。所有要写白名单的目录（workspace、scratch、工具链缓存）都不是按字符串路径交给 Landlock：可信 init 用 `openat(O_PATH|O_NOFOLLOW)` 逐段打开并用固定下来的目录 fd 建规则，防止已获 workspace 写权的命令在下一条命令初始化时通过符号链接替换扩大授权。命令可读宿主路径但不能创建 Unix socket，也没有遮罩后 runtime 父目录的额外写权限。宿主同用户进程理论上可访问控制 socket；宿主进程不在命令沙箱威胁边界内。
9. **命名空间内开发服务自动发布回宿主机 loopback。** holder 定期回答核心它从 `/proc/self/net/tcp{,6}` 看到的 listener 集合。core 在宿主机 `127.0.0.1` 或 `::1` 的同端口监听。接受宿主连接后，core 用 `SCM_RIGHTS` 把已接受的 TCP fd 传给 holder；holder 连接命名空间内原 listener 并双向复制。listener 消失后宿主机监听关闭。
10. **发布规则必须保守。** holder 的代理端口不发布；控制 UDS 不是 TCP 不发布。只发布空闲同端口；宿主端口冲突时跳过并记录诊断，不随机改端口。首版上限 64 个 listener，超额跳过并记录一次。只转发 TCP，不转发 UDP。IPv6 wildcard/dual-stack listener 同时尝试 v4/v6 两个宿主 loopback；`::1` 只发 v6，IPv4 只发 v4。发布会让宿主机其它本机进程也能访问这些服务，这是开发便利取舍。
11. **seccomp 是 Unix socket、嵌套命名空间与 io_uring 边界，不承担 TCP/UDP 判定。** 可信 init 在 fork shell 前安装 BPF：检查 arch，x86_64/aarch64 以外不支持；所有命令都拒绝 `unshare`、`setns`、传统与现代 mount API（`mount`、`umount2`、`pivot_root`、`open_tree`、`move_mount`、`fsopen`、`fsconfig`、`fsmount`、`fspick`、`mount_setattr`）、带任何 namespace flag（含 time namespace）的 `clone` 以及 `io_uring_setup`、`io_uring_enter`、`io_uring_register`。`clone3` 的 flags 位于指针后面，classic BPF 无法检查，因此返回 `ENOSYS` 让 libc 回退到可检查的 `clone`。x86_64 的 x32 ABI 与原生 ABI 共用 audit arch 但在 syscall number 上带 bit 30，也必须显式拒绝，否则所有按 nr 比较的规则都会被绕过。受限网络命令的 `socket` 只允许 `AF_INET`/`AF_INET6`/`AF_NETLINK`：网络命名空间不治理 vsock、packet、bluetooth、TIPC/RDS 等所有 Linux 地址族，不能把它们留成未评审旁路；pathname/abstract Unix socket 也因此整体关闭。`socketpair(AF_UNIX, ...)` 只允许基础类型为 `SOCK_STREAM`/`SOCK_SEQPACKET`，拒绝 `SOCK_DGRAM`。runner 在 exec 前关闭除 stdin/stdout/stderr 和协议所需 fd 外的继承 fd。安装失败则命令不运行。
12. **命令输出不经过控制协议转发。** runner/init/shell 直接继承 stdout/stderr 管道。runner 等待 pid-1 init 并传递退出状态，保留现有超时、截断、后台输出和进程组 kill 结构；当 runner/init 被杀时 PID namespace 的 init 死亡会由内核清理剩余后代。
13. **失败关闭只在平台探测成功后适用。** probe 在首次需要受限网络命令时惰性执行，真实创建 holder+runner 形状并验证：`unshare` user/net/pid/mount、经 holder 用户命名空间 `setns` netns、uid/gid map、`lo` up、loopback TCP、私有 procfs/shm、Landlock ABI、seccomp 安装、UDS/SCM_RIGHTS。任一项失败则该平台报告 `advisory` 且之后不再重复昂贵 probe。probe 成功后，holder、runner、`setns` 或 seccomp 应用失败则命令不运行，不静默降级。
14. **开放网络策略不制造断网命名空间。** 网络开放时命令留在宿主网络命名空间，不注入代理；runner 仍应用 Landlock 写边界，并额外启用 PID/user/mount namespace、私有 `/proc` 和私有 `/dev/shm` 作为纵深防御。因为此时没有网络出口需要保护，不安装 Unix-socket seccomp 边界，避免无谓破坏本机开发工具；但嵌套 namespace/mount/io_uring 的基础 seccomp 仍安装，否则命令能重新获得一组用户命名空间能力，无谓扩大对 Landlock 与内核的攻击面。这不影响 `network.state=open`。
15. **不引入 bubblewrap、slirp、iptables、nono 或 MXC Linux 后端。** Linux 代码只依赖 `landlock` crate 与 `libc` exact versions；unsafe 限制在独立 `linux` 模块中，仿照 `mxc` 模块显式 opt in。seccomp BPF 直接用 syscall/prctl 安装，不链接 LGPL libseccomp。

### loopback 语义

- 同一安全核心启动的命令共享同一个网络命名空间 loopback：后台命令启动的开发服务可以被同一核心后续 shell 命令访问。
- 命名空间内新启动的 TCP 开发服务自动发布到宿主机 loopback 同端口；UDP 与端口冲突场景首版不保证。
- 宿主机既有 loopback 服务默认仍不可达。这不是疏漏，而是安全取舍：自动连通这个方向会把宿主机上常见本机代理暴露给命令，直接破坏出口控制。确有需要时，后续必须由用户或策略显式授权单个端口。

### 不做的事

- 不用 Landlock 的按端口网络规则冒充目标白名单。
- 不为了兼容宿主机 loopback 而保留宿主网络命名空间；那会让直接绕过代理不可防。
- 不在首版隐藏 home 或做完整文件系统虚拟化。当前跨平台基线仍是“普通文件读不受沙箱限制、写受限”；mount namespace 只用于替换会破坏进程/IPC 边界的 `/proc` 与 `/dev/shm`。如果以后把“受保护路径不可见”提升为命令沙箱基线，再单独评估更完整的挂载命名空间或 bubblewrap。
- 不把 `.git` 整目录只读。Agent 需要正常提交；提交审核路径已经由核心使用 hardened git 单独保护。
- 不允许 datagram Unix socketpair 作为兼容捷径；它不是安全例外。

## 实施步骤

1. 增加 Linux-only `landlock` 与 `libc` exact dependencies；新增 `crates/core/src/linux.rs`，包含 probe、namespace/map/lo/seccomp、hidden holder/runner/init、UDS/SCM_RIGHTS、listener 解析与转发。
2. `netproxy` 在 Unix 上同时监听 pathname UDS；把连接处理泛化到 TCP/UDS 两类 stream。core 另起 publisher：经 holder 控制 UDS 轮询 listener 表、管理宿主机 loopback listener、用 `SCM_RIGHTS` 移交已接受连接。
3. `shell` 的 Linux 分支改为经 hidden runner 启动。网络受限时先确保 probe/holder 成功；代理环境指向 holder 的命名空间内端口。网络开放时不创建 holder。
4. `network_enforced()` 在 Linux 上报告真实 probe 结果；probe 成功后的运行期失败返回错误。`network.state` 不支持时仍显示 `advisory`，不把文件系统边界的可用性混同成网络状态。
5. Linux-only 测试覆盖：外部直连失败、经代理允许地址成功/拒绝地址失败且审计、同核心跨命令 loopback 可达、命名空间内 listener 能经宿主机 loopback 同端口访问、宿主机既有 loopback 服务不可达、pathname Unix socket 不能新建/连接、stream socketpair 可用、datagram socketpair 被拒、嵌套 `unshare`/mount 失败、workspace 可写/home 不可写、scratch 可写而 `/tmp` 其他位置不可写、`/dev/null` 可用、后台命令停止后其子孙进程不从宿主 `/proc` 残留。`/proc/1` 是 runner init 而不是宿主机 init，exec 后的 shell `CapEff` 为零，私有 `/dev/shm` 可写。环境不支持时测试明确 skip，不假装通过。
6. CI Ubuntu 运行 Rust 测试；本地 Windows 只做 `cargo clippy --target x86_64-unknown-linux-gnu --all-targets -- -D warnings`。把人工验证矩阵补进 `docs/04-pending-verification.md`。

## 实施校准

实现后的真实 Linux 验证（WSL2 内核 6.18、非 root 用户）确认：holder/runner probe 可得到 `network.state=enforced`；宿主 loopback 在命名空间内不可达；命名空间内开发服务可被后续命令访问并发布到宿主 loopback；代理允许地址可用、未列名地址被拒并审计；pathname Unix socket 创建失败、stream socketpair 可用、datagram socketpair 被拒；workspace 与 scratch 可写、`/tmp` 其他位置和 home 不可写；`/proc/1` 已是 runner init，shell 的有效 capabilities 为零，私有 `/dev/shm` 可写。Docker 默认 seccomp 配置会拒绝 unprivileged `unshare`，因此容器内只有显式放开 seccomp 时才是 enforced；这属于平台不支持时的 advisory 路径，不绕过失败关闭语义。

实现还发现三个初稿没有覆盖的事实，已按上文章节修正：容器内 core 本身可能已经是 pid 1，holder watchdog 不能把 `getppid()==1` 无条件当作孤儿信号；`netns_install` 的双向 capability 要求使 runner 必须短暂进入 holder 用户命名空间；只 unshare PID namespace 不会隔离已挂载的宿主机 `/proc`，而替换 `/proc` 必须发生在应用 Landlock 之前、由可信 init 完成。最终加固还确认：runtime 目录不能仅靠选址避开 workspace，必须在命令 mount namespace 中遮罩；seccomp 的参数布局依赖 little-endian，因此 big-endian Linux 明确判不支持而不是错误解释 syscall 参数；holder/runner 不能按 `current_exe` 的路径重新执行，因为该路径可能位于 workspace 并被命令替换，必须经 `/proc/self/exe` 执行已经验证过的同一 inode；init 在挂载完成后必须显式清空 capabilities，不能只依赖 shell exec；符号链接/替换竞态必须用 no-follow pinned fd 关闭。

## 验证与回退

成功标准：在支持 unprivileged user namespace 与 Landlock ABI v3+ 的 Ubuntu 上，核心测试不需要 root，且受限网络命令显示 `network.state=enforced`；不支持的主机保持现有行为并显示 `advisory`。

若真实 Linux 验证显示 runner 不能按设计经 holder 用户命名空间 `setns` 进入共享网络命名空间，或发行版/容器 LSM 使该形状不可用，首版不得改成“每条命令一个命名空间”冒充同一设计——那会破坏跨命令开发服务，违背开发便利优先的约束。此时保持 advisory 并记录平台限制；只有用户或组织明确选择牺牲跨命令 loopback 时，才可以增加单独的 per-command strict 模式。任何情况下不得退回宿主网络命名空间冒充 enforced。

## 代价与限制

- 依赖 unprivileged user namespaces；被企业镜像、容器运行时、AppArmor/SELinux/seccomp 或 sysctl 禁用时只能 advisory。probe 必须真实验证，不用内核版本猜测。
- 首版不能映射 supplementary groups；依赖补充组权限的开发目录在受限命令里可能不可写甚至不可读。
- 每个会话核心需要一个 holder 进程、一个代理 UDS、一个控制 UDS，以及 publisher 轮询/监听线程。holder 崩溃会中断代理与端口发布，但不会打开直接出口；core 应检测并报告，重建是否允许由实现时按失败关闭原则决定。
- 命令在同一网络命名空间内可以看到并干扰彼此的 loopback 服务；这与宿主机 loopback 共享语义类似，但范围缩小到同一安全核心。
- 命令自己的用户命名空间仍扩大内核攻击面；这是免 root PID/进程隔离的必要代价。与初稿相比，命令不再与 holder 共享用户命名空间，也没有共享 netns 的管理能力。
- pathname Unix socket 旁路由 seccomp 关闭。ssh-agent、libsecret/dbus、本机 Docker/Podman API 等依赖宿主机 Unix socket 的工作流在受限网络命令里不可用。这是有意的防绕过边界，不能把 agent socket 默然转发进去。首版只支持 x86_64/aarch64；`socketcall` 的 32 位架构 probe 判不支持。
- 自动发布 listener 会让宿主机其它本机进程也能访问这些服务。端口冲突时命令里看到的端口在宿主机上不可用，必须把冲突状态写入日志/诊断，不能静默。
- 命令不能创建嵌套 namespace、mount/umount 或使用 clone3/io_uring。绝大多数构建与开发服务器不受影响，但容器运行时、嵌套 sandbox、io_uring 数据库/运行时测试在受限命令里不可用；这是缩小内核攻击面的有意取舍。
- Landlock 当前不控制 chmod/chown/setxattr/utime 这类元数据修改。命令仍能修改它按 DAC 拥有的、位于 workspace 外的文件元数据；这不暴露额外文件内容（读本来就不受首版限制），但可能影响权限位和时间戳。内核 metadata access rights 尚未成为可用基线，不能把 Linux 写边界描述为包含元数据。
- 首版没有 CPU、内存、pid 数或磁盘用量限制；命令沙箱保护网络出口和文件写位置，不是资源配额系统。
- supplementary group、UDP 服务、宿主机到命令方向之外的精细 loopback 授权都不是首版能力。
