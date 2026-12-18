# ADR 0038：Windows shell 由命令显式选择，默认仍是 cmd

日期：2026-12-05
状态：接受

## 背景

评审 3.3 指出 Windows 命令固定按 `cmd /D /C` 解释。模型生成的 POSIX shell 片段（重定向、环境变量、引号、`&&` 之外的管道用法）和 PowerShell 片段经常因此失败；模型只能靠试错判断当前解释器。与此同时，Git for Windows 自带的 `sh.exe` 在 ProcessContainer 中不能可靠启动，不能把“支持 bash”等同于改成 Git Bash。

## 决策

1. `shell_run` 增加可选 `shell` 字段：`cmd`（默认）、`pwsh`、`sh`。省略时保持 `cmd`，已有命令、审批文本和脚本不变。
2. 三个解释器都只是同一受批准命令的不同解析器，不形成新的权限边界：命令仍按同一条 `shell_run` 审批、规则裁决、审计、超时、取消和沙箱路径执行。
3. Windows 上 `cmd` 继续用 `cmd.exe /D /C`；`pwsh` 用 `pwsh.exe -NoProfile -NonInteractive -Command`；`sh` 用 PATH 中的 `sh.exe -c`。`pwsh`/`sh` 不存在时命令失败关闭并说明解释器不可用。Unix 不接受该字段，避免制造跨平台语义差异。
4. 系统提示词明确告诉模型 Windows 默认是 `cmd`，以及什么时候显式选择 `pwsh` 或 `sh`；模型不再需要猜。
5. 本轮不做组织级或用户级默认 shell。默认解释器改变会破坏既有命令和审批习惯；先让调用方显式选择。若之后证明需要，再把默认值作为人的设置而不是项目配置（项目可被 agent 写）。

## 安全理由

- shell 不扩大能力：无论哪种解释器，命令都进入同一个 ProcessContainer/低完整性 Job/Unix sandbox，写边界、网络边界和进程树清理由同一启动路径负责。
- 审批对象仍是完整命令文本；选择解释器不会隐藏命令，也不绕过 command prefix 规则。
- `pwsh` 禁用 profile，避免用户 profile 中的脚本在 agent 命令里隐式执行。
- 项目不能选择 shell；否则 agent 可通过写项目文件改变后续命令解释方式。

## 影响

- 模型可以在一个命令里直接使用 PowerShell 或 POSIX 语法，但必须明确命名解释器。
- `sh` 在 Windows ProcessContainer 中受平台/Git for Windows 限制，可能不可用；这不是审批拒绝，核心会如实返回启动失败。
