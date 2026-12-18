# ADR 0083：持久 shell 会话——`shell_exec` 与 `shell_type`

日期：2026-12-05
状态：接受

## 背景

`shell_run` 是"一发一收"：每条命令在全新进程里跑完即死，`cd`、环境变量、激活的虚拟环境都不跨调用保留；需要输入的命令（交互式程序、`sudo`、REPL）也无法进行。设计评审把它列为本地 agent 最大的能力缺口（P1-①）。面板终端同受此限（每行独立执行）。

## 决策

1. **一个会话，惰性创建**。每个对话核心持有一个 `shell::Session`，第一次 `shell_exec` 时建立，核心退出即死。不做命名会话、不多会话——需要不同环境时模型自己开子命令。
2. **嵌套解释器，不改沙箱后端**。会话通过现有 `shell::start(..., stdin=true)` 启动：受控后端跑 `cmd /c "cmd /Q"`（Windows）或 `sh -c "exec sh"`（Unix），内层解释器持久读取管道 stdin。进程树关系与 `shell_run` 完全相同——查杀整个树、同样的文件与网络封闭、同样的工作目录与 scratch。`Session::open` 启动后先跑一条探测哨兵，失败则回退非受控后端（MXC 宿主管线不转发 stdin 的情形）。
3. **`shell_exec`：在会话里跑一条命令，等它结束**。完成判定用唯一哨兵行：`echo __KV_{n}_%errorlevel%`（cmd）/ `echo "__KV_{n}_$?"`（sh）。命令后追加该行，输出尾部缓冲里出现 `__KV_{n}_{digits}` 即知结束并取回退出码。返回格式与 `shell_run` 一致（`exit code N` + 输出）。
4. **`shell_type`：向会话 stdin 写一段原文**，不等命令完成；写完短暂等待后回返新增的输出尾。用于回答交互式程序的提问。没有会话时调用报错，不隐式建会话。
5. **`shell_exec` 走现有命令队列**（`QueuedCommand` + `exec` 标记），与 `shell_run` 互斥串行——会话 stdin 一次只有一条命令在跑。`shell_type` 在事件循环上同步执行（一次写 + 短等待），命令运行中也能回答。
6. **取消/超时 = 杀会话树**。管道 stdin 下不存在"给运行中命令发 Ctrl-C"的可靠手段（0x03 是输入字节不是控制台事件），所以取消语义取 `shell_run` 的等价物：杀掉整个会话进程树（含运行中命令及其子进程），回复 `cancelled`；**下一次 `shell_exec` 自动开一个新会话**，结果文本注明会话已重置。这同时覆盖了"命令读 stdin 卡死"的情形。
7. **策略与审计**：`shell_exec` 与 `shell_run` 完全同权——`Action::Shell`（内置默认询问）、`Subject::Tool` + `Subject::Command`、相同的更改前后文件扫描与审计。`shell_type` 只取 `Action::Shell` + `Subject::Tool`：输入原文不是命令，不做命令匹配（可能是给程序的答案或口令），但同样入审计。两者都不进 `READING`，子代理不可用。
8. **shell 支持**：v1 仅 `cmd`（Windows）与 `sh`（Unix）。`pwsh` 的 `$LASTEXITCODE` 对 cmdlet 不置值、哨兵不可靠，请求 pwsh 会话报错并提示用 `shell_run`。命令的 `shell` 参数可选；与会话已有 shell 不一致时报错而非静默切换。

## 没有做的

- 真 PTY（conpty/unix pty）：管道 stdin 已覆盖 cd/env/交互回答的主要场景；全屏程序（vim、top）需要 PTY，列为后续。
- 命令运行中增量流式输出给模型：`shell_type` 与 `shell_exec` 的结果都取尾部快照，后台长输出仍走 `shell_run background` + `shell_output`。
- 多会话/命名会话、会话跨对话共享。

## 影响

- `Session` 的 stdout/stderr 读取线程跟随会话生命周期；tail 缓冲上限与 `shell::Tail` 一致（256KB），溢出从尾部截断。
- 取消代价被如实暴露：会话状态（cwd/env）随查杀丢失，模型从结果文本可知。
