# ADR 0065：子 agent 纵深——各自验证、CLI 与 Runner、可写具名专家

## 状态

已实现（2026-12-05）。在 ADR 0028（可写子 agent）和 ADR 0029（自动验证闭环）之上。

> 编号说明：本分支原按 0049 起草；合入时 runner-submit 已有 ADR 0049—0064，因此顺延为 0065。

## 背景

ADR 0028 让 `delegate` 在独立 worktree 里改代码，ADR 0029 让主 agent 改完自动跑检查、失败交回修复。但两者没有接上：子 agent 改完不验证，父 agent 只能拿到一份"我改好了"的报告；CLI 和无人值守 Runner 根本没有 `delegate`；具名专家（`<dir>/agents/<name>.md`）只能只读，或者在 `tools` 里写上写工具后直接写主工作区，没有隔离。

## 决定

### 1. 子 agent 在自己的 worktree 里各自验证

- 宿主在 `fork()` 返回的 `WritableFork` 上附一个 `verify`（`createSubagentVerifier`）。子 agent 的 `runAgent` 带上它，引擎原有的验证闭环原样生效：子 agent 说做完时跑检查，失败把精简后的输出作为 continuation 交回**子 agent 自己**修，到轮数上限停下。主 agent 的上下文里不出现这些往返。
- 设置与主会话相同（个人设置 → 项目 `.kaelvik/verify.json` 只能收窄 → 自动探测），根目录是子 agent 的 worktree，命令通过**子 agent 自己的核心**以普通 `shell_run` 运行：受沙箱限制，按同样的规则判定，审计记录带 `agent` 字段，`verify.record` 也记在子核心上。预批准规则不变：只有核心判定受限且没有 ask 规则时才免确认，项目文件里的命令永远要确认。
- worktree 里没有被忽略的文件。JavaScript 项目没有 `node_modules` 时检查根本跑不起来，所以第一次真正要检查之前，如果工作区有 `node_modules` 而 worktree 没有、且锁文件就在子 agent 的根目录，先跑一次离线安装：`pnpm install --frozen-lockfile --offline --ignore-scripts`（npm、yarn 同理）。离线、不跑安装脚本，只从本机包缓存取包；它和检查命令走同一条路径（同样的确认、沙箱、审计）。安装失败时这一轮记为"未能执行"（blocked），**不当作子 agent 的代码错误交回去修**。
- 结果汇总给父 agent：`delegate` 的返回里多一段验证结论——通过（第几次检查、修了几轮）、未通过（失败命令和精简输出，并明确说"不要当作已完成直接合并"）、未能执行或没有运行。详细报告放在 `details.subagent.verification`，界面子 agent 面板显示"验证通过/未通过/未执行"标签，审计里 `finished` 记录带上验证结论。
- 合并后的文件计入父会话本次运行的改动（`changedFiles` 认 `subagent_merge` 的 `reviews`），所以父会话结束时的验证会把合并后的整体再查一遍。

### 2. CLI 和 Runner 启用 `delegate`

- CLI 按桌面端的方式构造宿主：worktree 放在 `KAELVIK_HOME/worktrees/subagents`，每个子 agent 一个新核心，配置与主核心相同——同一个审计日志、同样的签名策略包、模式（`/plan` 切换会同步给运行中的子核心）、无人值守任务的延迟提交（`KAELVIK_DEFER_SUBMISSION` 时子核心也调用 `submission.defer`，子 agent 同样不能推送）、语言服务设置、网络白名单。确认走同一个询问函数，提示里标明是哪个子 agent；主会话和子 agent 的确认排队逐个问，不会在终端里交错。合并确认在 `--ask` 下逐个询问，默认模式下与其他受限操作一样自动放行（合并本身仍逐文件经过父核心）。
- 默认开启，最多同时 3 个；`--subagents N`（0 关闭，最多 8）或 `KAELVIK_SUBAGENTS_MAX`。`--output json` 的结果多一个 `subagents` 数组：每个子 agent 的 id、标题、最终状态、改动文件和验证结论。
- Runner 新增 `KAELVIK_RUNNER_SUBAGENTS`（默认 3，0 关闭，最多 8），以 `KAELVIK_SUBAGENTS_MAX` 传给 CLI 子进程。提交 PR 时描述里多一节"子 agent"：每个的状态、文件数和验证结论；标题是 agent 写的，压平成一行、去掉 Markdown 和尖括号；不带任何命令输出。
- 并行：`runsApart(call, agents)` 判断哪些调用各自在独立 worktree 里工作（`delegate`、可写专家的 `subagent`），宿主允许它们在同一轮并发执行。

### 3. 具名专家可以配置为可写

- front matter 写 `writable: true` 的专家，经 `subagent` 调用时由 `withDelegate` 接管：和 `delegate` 一样新建 worktree 和子核心、各自验证、改动只能经 `subagent_merge` 进入工作区。角色说明是专家正文加上可写子 agent 的通用约束；`tools` 列表进一步收窄可用工具，不写或写 `*` 就是 `delegate` 能拿到的全部。
- 核心把 `subagent` 当作 `explore`（读）判定，所以可写专家在宿主侧**再按 `delegate`（编辑）判定一次**（`DelegateHost.allows`，走核心 `tools.host` 并审计拒绝），而且父会话必须能写（有 `file_write`）。计划模式、reader 角色、禁止 `delegate`/`file_edit` 的规则都会拒绝它。
- 可写子 agent 被关掉时（设置页、`--subagents 0`），可写专家直接报错，**不会**退回到在主工作区里直接写。
- 工具描述里给可写专家加上标注，模型知道它的改动需要合并。

### 4. 并发上限

上限范围保持 1–8（`SUBAGENT_MAX`），默认仍是 3。理由：每个子 agent 是一段独立的模型对话、一个核心进程和一个 worktree，现在还要跑项目检查（可能包括编译和整套测试）。5–8 个同时跑会把模型网关的速率限制、CPU 和磁盘同时打满；Runner 上还要乘以 Runner 自身的并发数（默认 2）。需要时由人在设置页、`--subagents` 或 `KAELVIK_RUNNER_SUBAGENTS` 调高。

## 不变的部分

隔离（每个子 agent 一个 worktree、宿主侧 git 加固）、冲突时什么都不写并保留 worktree、权限是父会话的交集、子 agent 拿不到 `delegate`/merge/`git_submit`/`remember`、确认卡片和审计格式，都与 ADR 0028 相同。

## 后果

- 父 agent 拿到的是"改了什么 + 自己验证过没有"，可以据此决定合并、丢弃或接手修。
- 子 agent 的验证消耗它自己的轮数（`MAX_TURNS` 40）和时间；Runner 的任务总超时不变，大任务拆分后整体时间可能变长。
- 离线安装依赖本机包缓存里有对应版本；缓存不全时子 agent 的验证显示"未执行"，合并后由父会话的验证兜底。锁文件不在子 agent 根目录（工作区是仓库子目录）时不安装。
- CLI 的子 agent 会话按进程区分：`--resume` 接上的对话不能再合并上一次进程留下的子 agent，它们的 worktree 留在 `KAELVIK_HOME` 下，需要时手动清理。
