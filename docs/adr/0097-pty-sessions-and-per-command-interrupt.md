# 0097. 伪终端会话与单条命令中断

## 状态

已接受。

## 背景

ADR 0083 起会话就跑在管道上：哨兵协议对管道友好，但取消一条长命令只能杀整个解释器，会话随之结束——ADR 0083 列为"没有做的"之一。要单杀前台命令需要真终端的 Ctrl+C 语义，或对解释器的子进程树定点清除。

## 决定

1. **会话优先开真终端**。Windows 用 ConPTY（`CreatePseudoConsole` + `PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE`，spawn 时 `STARTF_USESTDHANDLES` 置空句柄以防继承父控制台），macOS 用 `openpty` + `pre_exec` setsid/TIOCSCTTY。开不起来或探针不应答仍回退管道会话，再退普通受限 spawn——三级尝试在 `Session::open`。

2. **中断走降级链，会话尽量活**。等待放弃（取消或超时）时：
   - 有终端先写 ETX：unix 行规程变前台进程组的 SIGINT，ConPTY 下视终端模式而定；
   - 无效则定点杀解释器的子孙（Windows 进程树枚举；unix 终端为前台进程组），哨兵行已在 stdin 队列里，解释器活下来继续执行它；
   - 仍无哨兵才杀整个会话，维持旧语义。
     前两档成功即 `ExecEnd::Interrupted`：输出里带上原因与退出码，`CommandEnd::Ran` 加 `interrupted` 字段，审计记 "interrupted"。

3. **mxc 容器后端优先于终端**。在 ProcessContainer 可用的 Windows 宿主上会话仍是管道——凭据与网络封闭比可中断性重要；管道会话同样吃子孙清除这一档，也能单杀前台命令。ConPTY 路径有绕过 mxc 检查的直测验证机制本身。

4. **Linux 维持管道**。其封闭走 holder/runner 命名空间协议，没有终端通道；给 runner 协议加终端是单独的活，不在本轮。

5. **终端输出过 `strip_terminal`**：ConPTY 的 VT 序列（`?9001h`、光标移动、OSC）在进 tail 前剥掉，哨兵与输出照常解析。

## 没有做的 / 已知限制

- cmd 的 `echo` 不重置 `%errorlevel%`：被杀命令的码会残留到下一条不置 errorlevel 的命令——cmd 语义如此，管道会话同样，不修。
- ConPTY 下 ETX 经 win32-input-mode 可能不触发 Ctrl+C 事件，降级链正是为此设计。
- Linux 无单命令中断；macOS 的 openpty 路径只经交叉编译验证，行为验证留待实机。

## 验证

- `a_conpty_session_interrupts_its_foreground_command`：绕过 mxc 直开 ConPTY，中断 `Start-Sleep 30` 后 `Interrupted` 且会话存活继续执行命令。
- `a_cancelled_session_command_is_interrupted_where_a_terminal_allows`：管道会话按平台断言 Interrupted 或 Ended。
- core 239/239、三平台 clippy 净、`pnpm check` 与 e2e 绿。

## 影响

- 新文件 `shell/pty.rs`；`spawn.rs` 加 `child_command`/`kill_descendants`；`job.rs` 加 handle/pid 级封闭接口。
- `Session` 加 `terminal`（unix 加 `foreground`），`exec` 行尾按终端与否选 `\r`/`\n`。
- `CommandEnd::Ran` 加 `interrupted`，协议 `shell_run` 结果照常回传，无 schema 变化。
