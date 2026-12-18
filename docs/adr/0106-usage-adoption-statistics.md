# 0106. 用量页的拦截与采纳统计（FR-AD-04）

## 状态

已接受。

## 背景

FR-AD-04 要求管理端能看到"拦了多少高危操作"和"采纳率"。动手前控制台上只有 token 用量（`admin/usage`），数据源却都在：

- `audit_events` 记下了每次授权判定的 decision（`allowed`/`asked`/`denied`/`refused`/`blocked`/`violation` 等）和工具名；
- `runner_submissions` 有完整状态流（`checking → awaiting_approval → approved → pushing → opened|failed|denied|expired`）；
- `approvals` 记下了每次询问的通过/拒绝。

所以这是一次聚合查询 + 展示，不需要新的事件通道。

## 决定

`AdoptionStats`（protocol）：`byDecision`、`blockedByTool`、`blockedByDay` 来自 `audit_events`；`submissions` 按状态分组；`approval` 记问询的通过数/拒绝数。`LlmService.adoption(org, days, now)` 与 `usage` 同构：三个独立聚合查询在 `within` 里跑，"天"按服务端本地零点切桶与现有用量页一致。

"采纳率"的口径：runner 提交里走到 `opened` 的占所有走到终态（`opened|failed|denied|expired`）的比例——即"被采纳的提交 / 定了局的提交"，挂在审批里的不算分母。这个口径写进了端点注释：改语义要先改这里而不是前端。

`GET admin/usage/adoption?days=`，沿用 `console.read` 能力，与 `admin/usage` 并排。管理端 Usage 页在 token 用量下加一个区块：拦截总数（按天趋势 + 按工具排行）、问询通过率、提交采纳率，沿用 `Card`+`Statistic`+迷你表（Overview 的样式），缺数据显示 `—` 而不是隐藏——管理员要能看到"拦截为 0"这个事实本身。

## 结果

- 拦截与采纳两条线都落在一屏上，与审计页的事件级明细互补：Usage 看趋势，Audit 看条目。
- 没有新增写入路径：`audit_events`/`runner_submissions`/`approvals` 都是既有记录，统计是纯查询。
- `llm.test.ts` 新增一项：种三条 audit、两种提交状态、一通过一拒绝的审批，断言三个聚合口径各自正确。
