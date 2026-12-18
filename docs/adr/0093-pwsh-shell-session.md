# 0093. pwsh 持久会话

## 状态

已接受。修订 ADR 0083 第 8 条"请求 pwsh 会话报错"。

## 背景

ADR 0083 拒绝 pwsh 会话的理由是哨兵不可靠：`$LASTEXITCODE` 只对原生进程置值，cmdlet 跑完它不变，固定取它会把成功 cmdlet 的退出码报成上一条原生命令的。但 `pwsh` 本身可以当持久解释器：不带脚本参数、stdin 接管道时它逐行执行输入，直到 EOF——与 `cmd /Q` 的用法相同。

## 决定

1. **`shell_exec` 的 `shell` 接受 `pwsh`**。会话内层解释器为 `pwsh.exe -NoLogo -NoProfile -`（Windows）/ `exec pwsh -NoLogo -NoProfile -`（Unix），仍套在原有的 `kind -c` 受控包装里，封闭、查杀、探针回退与 cmd/sh 会话完全相同。
2. **pwsh 的哨兵按 `$LASTEXITCODE` 与 `$?` 合成**：
   `Write-Output "__KV_{n}_$(if($null -ne $LASTEXITCODE){$LASTEXITCODE}elseif($?){0}else{1})"`。
   原生命令跑过就报它的码；没跑过（`$LASTEXITCODE` 为 `$null`）就退到 `$?`——最后一条语句成败映射 0/1。这覆盖了 cmdlet 与表达式，正是 0083 担心的盲区。
3. **`shell` 字段仍仅限 Windows**。非 Windows 的 `shell_exec`/`shell_run` 依旧拒绝 `shell` 参数；Unix 上 pwsh 会话的路径（`exec pwsh`）已就位但暂时不可达。
4. **审计如实报解释器**。`Call::Exec` 的审批卡用 `session_label`：pwsh 会话报 pwsh，Windows 其余报 cmd、Unix 报 sh——`shell_run` 的 `label`（Unix 上一律 sh）不变，因为一次性命令在 Unix 确实总是 `sh -c`。

## 没有做的 / 已知限制

- **未在真 pwsh 宿主上端到端验证**。开发机没有 PowerShell 7；`Session::open` 的探针在 pwsh 不接受管道 stdin 时会干净报错，不会静默坏行为，但 `pwsh -` 的行执行语义（提示符回显等）以首次实机运行为准。
- 多行命令与 cmd 会话同限：一行一个输入。
- 真 PTY、单条命令中断仍是没有做的部分（见 0083）。

## 验证

- `sentinel`/`session_label` 有按平台的单测；shell 套件 26/26，全量 235/235。
- pwsh 会话本体的行为验证留待装有 pwsh 的宿主。

## 影响

- `Session::open` 不再拒绝 `ShellKind::Pwsh`；`open_in` 的内层解释器、`exec` 的哨兵均按 kind 选择。
- `approvals` 里 `Call::Exec` 改报 `session_label`；`ensure_session` 的"会话已运行其它 shell"报错同步改。
