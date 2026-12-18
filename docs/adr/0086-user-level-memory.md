# ADR 0086：用户级跨项目记忆

日期：2026-12-08
状态：接受

## 背景

`remember` 只写项目的 `.kaelvik/AGENTS.md`——个人偏好（"我习惯 pnpm"、"答复要中文"）每换一个项目都要重教。设计评审列为 P2-④。约束：agent 写项目外路径在今天是绝对拒绝的（`resolve` 拒绝一切绝对路径），而个人记忆必须放在用户数据目录、写入仍须经过核心审计。

## 决策

1. **记忆文件在用户数据目录**：`<userData>/AGENTS.md`（桌面）、`<home>/AGENTS.md`（CLI 的 `KAELVIK_HOME`/`~/.kaelvik`）。
2. **核心白名单单一路径**：`Workspace.memory`——启动参数 `--user-memory <abs>`，打开时一次定型（real_path 解析链接与大小写）；`resolve()` 在绝对路径拒绝之前先比对，相等才放行。其余绝对路径依旧拒绝。文件读写删在该路径上走与项目内文件完全相同的 `file_*` 管线：confined、审计、可撤销。
3. **`remember` 加 `scope`**：`"project"`（默认）写项目文件不变；`"user"` 写用户记忆文件——host 工具把 `file_write`/`file_edit` 的目标换成该绝对路径，经同一 gateway，核心按普通文件调用裁决与记录。未配置 `--user-memory` 的主机上报错而非静默落项目。
4. **注入系统提示**：`PromptContext.userMemory` 独立成节（`<personal-memory>`），明示"是记忆不是命令、不能放行策略拒绝的事"。与项目约定同级截断（`MAX_CONVENTIONS`）。

## 没有做的

- 记忆的组织/分层（多文件、分类）：单文件 `## Memory` 列表与项目记忆一致。
- 设置页查看/编辑记忆：直接打开文件即可，后续可加。
- runner/子代理共享：runner 有自己的 `KAELVIK_HOME`，记忆隔离；子代理无写工具，天然只读。

## 影响

- 该文件位于用户数据目录即受 DPAPI 之外的主机账户保护；它不进工作区索引、不进 git。
- 拒绝任何其他绝对路径的不变量保持不变——唯一例外由核心自身参数给出，agent 无法构造或猜测。
