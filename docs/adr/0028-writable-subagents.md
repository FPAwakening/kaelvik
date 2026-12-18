# ADR 0028：可写子 agent

## 状态

已实现（2026-12-04）——桌面端。CLI、Runner、各自验证和可写具名专家见 ADR 0065。

## 背景

子 agent 原来只能读（`explore`，以及只读为默认的具名 specialist）。大任务常常需要拆成互不相关的几块并行改；但本产品的卖点是企业策略、审批与审计，可写子 agent 不能成为绕过它们的后门，也不能让几个 agent 同时写同一个工作目录互相踩踏。

## 决定

### 1. 每个子 agent 一个独立 git worktree

`delegate` 工具先给工作区拍一个快照：用临时 index（`GIT_INDEX_FILE`）把工作区现状（含未提交改动与未跟踪文件，遵守 .gitignore）写成一个提交，**不碰用户自己的 index**，再在应用数据目录下用 `git worktree add` 检出到分支 `kaelvik/sub-<id>`。worktree 目录名与项目目录同名，所以核心审计里的 `project` 字段仍是项目名。被忽略的文件（如 `node_modules`）不在副本里。

宿主自己跑的 git 一律带核心同款加固（`core.hooksPath` 指向空、关 fsmonitor、清空 credential helper、禁 ssh、禁传输协议），并把仓库配置里出现的每个 filter driver 的 clean/smudge/process 置空——仓库配置是 agent 可写的，不能借 hook 或 filter 在沙箱外执行程序。

### 2. 权限继承且不超过父会话

- 子 agent 的工具调用走**它自己的安全核心**，工作区是它的 worktree。宿主按父会话的方式配置这个核心：审批方式（`mode.ask_writes`）、个人和项目规则与保护路径、组织签名策略、计划模式或 SOP 步骤、登录身份；网络白名单与沙箱随核心本身一致。规则变化和登录变化也会同步给运行中的子核心。
- 子 agent 能用的工具 = 子核心提供的 ∩ 父会话当前可用的，再去掉 `explore`、`subagent`、`delegate`、`subagent_merge`、`subagent_discard`、`git_submit`、`remember`：不能再派生、不能自己合并、不能提交审核、不能写项目记忆。
- 核心把 `delegate`、`subagent_merge` 当作编辑（`file_edit`）判定：计划模式、不含编辑的 SOP 步骤、reader 角色、或任何一层禁止 `file_edit`/`delegate` 的规则都会让它们不可用。`subagent_discard` 只丢弃从未进入工作区的改动，视为无害。
- 子 agent 的确认卡片照常弹给用户，卡片标明「来自子 agent sa-xxxx（任务名）」；“自动执行”模式下与主 agent 一样只自动放行受限（confined）的操作。

### 3. 审计

- 子核心设置 `agent.set`，之后它写的每条审计记录多一个 `agent` 字段（主 agent 的记录不变）。该字段与 `actor` 分开保存，切换登录不会把它清掉。
- 宿主把子 agent 生命周期写进父核心的审计：`subagent.record`，tool 为 `subagent`，target 为 id，decision 只能是 `started`/`finished`/`merged`/`conflict`/`refused`/`partial`/`discarded`。
- 合并时的每个文件写入都以父核心的普通 `file_write`/`file_delete` 记录。

### 4. 合并或丢弃

- 子 agent 结束后返回报告 + 改动摘要（每个文件的增删行），**改动不会自动进入工作区**。主 agent 调 `subagent_merge` 或 `subagent_discard`，用户也可以在会话顶部的子 agent 面板里查看 diff、合并、丢弃。
- 合并先在内存里算好全部结果：工作区自快照后没动过的文件直接取子 agent 版本；两边都改了的用 `git merge-file` 三方合并；重叠修改、一边删一边改、两边新建同名不同内容、二进制文件都算冲突。**只要有冲突就一个文件都不写**，报告冲突文件并保留 worktree。
- 没有冲突时：agent 发起的合并先按审批方式确认一次（卡片里是完整 diff），用户在面板里点“合并”本身就是确认；然后逐个文件通过父核心的 `file_write`/`file_delete` 写入，所以路径规则、保护路径照常生效，每次写入都有快照，可以在「改动」里逐个撤销。合并期间只对这批路径的父核心确认自动放行，有 ask 规则的仍然逐个询问。合并完成后删除 worktree 和分支。
- 同时工作的可写子 agent 有上限（默认 3，设置页可改 1–8，环境变量 `KAELVIK_SUBAGENTS_MAX` 可覆盖），超过时 `delegate` 直接返回错误。设置页可以关掉可写子 agent，只读的 `explore` 始终保留。

## 后果

- 子 agent 的沙箱、网络、规则与父会话等价，但边界更窄：写入范围只在它的 worktree。
- 二进制文件、文件权限位不会被合并（报告为需要手动处理）。
- 副本里没有被忽略的依赖目录，子 agent 需要构建或测试时要自己安装，或者把这类任务留给主 agent。
- worktree 列表保存在 `<userData>/worktrees/subagents/subagents.json`，重启后仍可在面板里合并或丢弃上次留下的子 agent。
