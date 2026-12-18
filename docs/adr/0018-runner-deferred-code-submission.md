# ADR 0018: Runner 提交代码采用冻结后受控提交

## 状态

已接受（2026-12），切片 1-5 已实现；切片 6 的负向/恢复矩阵部分覆盖，见文末实施切片清单。

## 背景

ADR 0012 有意让 runner 结构上不能提交代码：克隆凭证只读、工作区没有 git 凭证、无终端下 `git_submit` 的本地确认必定失败。现在要补上“无人值守任务完成后提交评审”的能力，但不能把这些限制当作麻烦绕过去——它们正是防止提示词注入、仓库内容或模型错误直接变成推送行为的边界。

桌面端现有提交链路已经包含一组必须保留的不变量：当前分支和 `origin` 仓库校验、受保护分支拒绝、tracked 工作区干净、精确 commit 固定、逐提交凭证扫描、组织门禁、检查后再次确认 commit 未变、非 force 的精确 refspec 推送、凭证只经宿主进入安全核心且不进入模型上下文、pull/merge request 由控制面创建并审计。runner 不应发明第二条较弱的提交链路。

runner 任务有一个可以利用的性质：任务目录在结束后保留，代理进程树已退出，工作区可以被冻结。提交因此不需要在代理运行期间同步等待审批。

## 决定

### 1. 提交能力是创建时显式授予的，默认关闭

`POST /v1/admin/runner/tasks` 的请求体增加可选字段：

```ts
{
  repo: string;
  prompt: string;
  submit?: {
    /** 合并目标；缺省为仓库默认分支。 */
    base?: string;
    /** 创建者给的评审标题；缺省使用通用标题。 */
    title?: string;
  };
}
```

周期任务创建接口使用同一形状。IM 命令若开放此能力，统一使用 `run --submit owner/repo <任务>`；没有 `--submit` 的消息保持现有语义。提示词正文里出现“提交”“push”“开 PR”等字样不产生任何权限——权限只来自创建入口的结构化字段。

首版不提供“组织默认允许 runner 自动开 PR”的开关。是否存在该能力必须能在任务 metadata 中直接看出。

### 2. 源分支、目标和身份都由控制面约束

- 源分支固定为 `kaelvik/<task id>`。一个任务最多只有一个提交申请，避免同一仓库上难以归因的随意分支名。
- `base` 在创建时校验为合法分支名；克隆时取该分支（缺省取默认分支），让本地扫描有可靠的 merge-base。目标分支不存在时任务失败，而不是退回扫描全部历史。
- 可信的 pre-agent 克隆步骤把解析后的 base 分支和当时的 base commit 持久记录下来。之后验证以这个 commit 为扫描锚点，而不是相信 agent 可写的 `origin/<base>` ref；`base` 缺省时也同样固化为具体分支，避免任务期间远端默认分支变化或本地 symref 被改写造成歧义。
- 创建者在创建时、验证时和推送时都必须是该项目的 maintainer 或 developer。组织管理员按现有规则视同 maintainer。角色被降为 reader/none、成员被禁用或项目被移除时失败关闭；已经获得的审批不能让失去角色的人继续推送。
- 提交说明不自动复制提示词或最终答复。标题使用创建者显式给出的 `title`，否则使用 `Kaelvik runner task <task id>`；正文是固定模板，只含任务 id、创建者、分支和 commit。Agent 产出的标题/正文提案可以作为后续切片，但必须作为不可信内容展示并重新确认，首版不做。

### 3. 代理运行阶段仍然完全没有推送能力

submit-enabled 任务的代理提示词由控制面加一段操作说明：在 `kaelvik/<task id>` 分支上提交本地 commit，不要推送。强制边界不依赖模型顺从：

- runner 的安全核心进入 deferred-submission 宿主模式：不向代理提供 `git_submit`，并无条件拒绝形似 `git push` 的命令。不能用“未配置 code host 所以 push 是普通命令”的现有空隙。
- 克隆仍使用只读凭证，写凭证在代理运行阶段不存在于控制面子进程、工作区、git 配置、环境变量或命令行中。
- runner 子进程只携带非敏感的 git 身份环境：author 显示创建者 login，committer 是统一的 `kaelvik-runner`，邮箱缺省为 `kaelvik-runner@kaelvik.invalid`（可用 `KAELVIK_RUNNER_GIT_EMAIL` 改成组织自己的无效邮箱域）。验证时范围内的每个 commit 都必须带这个 committer 身份；否则拒绝提交。身份是溯源信号，不是权限边界。
- 任务会话仍在代理结束时立即吊销；后续审批和推送绝不需要延长这个会话。

这不能、也不试图防御创建者自己把长期 PAT 粘贴进提示词；策略、凭证扫描和审计仍是防线。平台本身永不向代理提供写凭证。

### 4. 代理退出后先冻结，再由可信提交驱动器验证

代理进程树结束、任务会话吊销后，控制面把该任务工作区视为冻结。验证和推送由一个**无模型**的 submission driver 完成：它启动安全核心、加载控制面为创建者和仓库重新签发的策略包，并调用与桌面端同一套 `git_submit` 核心逻辑。控制面进程绝不直接在 post-agent 工作区运行 git；hook、credential helper、路径归一化、沙箱和审计都必须仍由安全核心负责。

验证至少要求：

1. `origin` 仍解析为任务的 `owner/name`；
2. 当前分支精确等于 `kaelvik/<task id>`，不是受保护分支；
3. pre-agent 固定的 base commit 是当前 `HEAD` 的祖先，且它后面至少有一个新 commit；
4. tracked 工作区干净；
5. 对 `baseCommit..HEAD` 范围内的每个 commit 做凭证扫描；
6. 顺序运行当前签名策略里的组织门禁；
7. 门禁后 tracked 工作区仍干净，并重新读取并固定 `HEAD` commit。

验证和推送是有界操作：每个门禁沿用策略自己的超时，driver 的协议响应、凭证等待、push 和 code-host API 调用也必须有整体截止时间；超时即失败，不能留下永久占用 worker 的进程。这些检查任一失败，提交失败；不让代理继续“修复后重试”，因为代理生命周期已经结束。需要修复就创建新任务。

### 5. 每次 runner 提交都必须经过第二人审批，并绑定精确 commit

每个 runner 提交都需要另一名启用成员批准；ADR 0067 后审批可按任务指派路由，但能直接决定的仍必须是组织管理员或该项目 maintainer，其他被指派人只能建议通过。项目的 `submitApproval` 仍控制桌面端/交互式提交是否额外审批，但不会放宽 runner：runner 没有在场操作者看到最终工作区，创建时的勾选只是意图授权，不是对最终 commit 的授权。

验证通过后创建 `runner-submit` 审批：

- requester 是任务创建者，创建者不能审批自己的请求；
- `target` 包含仓库和任务 id，使同一任务的申请幂等且不会与同仓库其他申请互相复用；
- `runner_submissions` 行机读保存 `repo`、`branch`、解析后的 `base`、pre-agent 固定的 `baseCommit`、精确 `commit`、标题、状态和审批 id；审批展示中的 commit 只是显示，机读绑定以该行才是准；
- 审批摘要包含仓库、源分支、目标分支、短 commit、任务 id 和已通过检查清单；不含提示词、完整 diff 或最终答复。

审批拒绝或过期即终态。首版不自动续期、不自动重问；管理员可以取消/忽略它并重新创建任务。未来若要审批前查看 diff，应把有界 patch 作为任务目录 artifact 并另立切片，不把大段代码内容塞进审批表或 IM 卡片。

明确拒绝“创建者勾选 submit 后就免审批”的自动推送模式。若将来需要无人审批直接开 PR，必须另立 ADR，并把它做成组织/项目显式策略，而不是把本切片的创建勾选解释成最终代码授权。

### 6. 批准后才取写凭证，推送前重新验证

审批通过后，durable submission worker 启动一个全新的 submission driver，并重新执行第 4 节全部验证。只有仓库、分支、base、baseCommit 和精确 commit 都与已批准 manifest 相同，才继续；否则失败，绝不用旧批准推新 commit。

随后控制面才通过 `CodeHost.token(repo, now)` 取单仓库写凭证：

- 凭证只在验证通过后签发，立即经 submission driver 的 stdin/JSON-RPC 交给安全核心；永不写入环境变量、命令行、文件、数据库或日志；
- 推送仍是核心现有的非 force 精确 refspec：`<approved commit>:refs/heads/kaelvik/<task id>`；
- 推送后由控制面经同一 `CodeHost.openPullRequest` 路径创建 PR/MR，目标使用审批 manifest 中已解析的具体 base（而不是推送时重新解释“默认分支”），标题和正文来自第 2 节的约束模板；
- PR/MR 创建必须复用桌面端 submission 的服务端路径（必要时把 `GitController` 里的开单、审计和自动评审 enqueue 逻辑提取成共享服务），不能旁路掉审计或 ADR 0011 的自动评审；
- 整个提交阶段不铸造、不复用任务会话。创建者身份只用于服务端权限判定、策略包签发和审计归因。

### 7. 状态是独立、持久、可恢复的

runner 任务本身的 `status` 仍只描述代理生命周期。提交是子资源 `runner_submissions`：

```ts
type RunnerSubmissionStatus =
  | "checking"
  | "awaiting_approval"
  | "approved"
  | "pushing"
  | "opened"
  | "denied"
  | "expired"
  | "failed";

interface RunnerSubmission {
  id: string;
  taskId: string;
  repo: string;
  branch: string;
  base: string;
  /** The immutable commit the branch started from, pinned before the agent ran. */
  baseCommit: string;
  commit: string;
  title: string;
  status: RunnerSubmissionStatus;
  approvalId: string | null;
  url: string | null;
  error: string;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}
```

约束和恢复：

- 创建意图和 pre-agent 固定值也要持久：`runner_tasks` 增加 submit mode、请求的 base、解析后的 base、baseCommit 和标题这些 metadata 列；`RunnerTask` API 以可选新增字段暴露，老客户端不受影响。
- `task_id` 唯一；一个任务最多一个 submission。
- 状态迁移全部用条件 UPDATE。worker 抢任务必须像 runner 队列一样原子，重复 tick、并发批准或控制面重启不能推两次。
- `approved` 到 `pushing` 的迁移同时原子消费审批（approved → used）。消费失败说明另一个 worker 已接手或审批状态已变，停止。
- `pushing` 在控制面重启后可重入：重跑验证和 push 是安全的，推送同一个 commit 到同一个分支是幂等的；`openPullRequest` 对同一分支已存在 PR/MR 时本来就会返回已有对象。
- `GET /v1/admin/runner/tasks/:id/submission` 返回这个 metadata。任务列表可以附加 `submission` 摘要，但必须是可选新增字段，不改变现有 `RunnerTask` 生命周期语义。
- 表和 artifact 仍受 RLS/org 隔离；数据库只存 metadata，PR 正文、驱动器协议 transcript、完整 diff 不入库。

### 8. 审计归因清楚但不泄内容

审计链记录：提交能力创建、验证失败、审批请求、审批结果、凭证签发、推送、PR/MR 创建、失败和恢复。`detail` 只含仓库、分支、commit、任务 id、PR URL、检查名称和错误摘要；不记录提示词、PR 正文、diff、凭证或模型答复。核心本地审计与控制面审计都使用 `runner-submit`/`git_submit` 可区分的 tool/target，能看出这不是桌面端人工提交。

## 拒绝的替代方案

1. **克隆时直接签发写凭证。** 这会让凭证在代理整个生命周期存在；即使不写入 git config，也扩大了任何 shell 漏洞、依赖脚本或提示词注入的影响面。
2. **在代理调用 `git_submit` 时自动点批准。** 这把最终 commit 的授权交给模型和仓库内容；审批等待还会占住 runner 超时预算，审批人到场时代理仍在运行，工作区没有冻结。
3. **控制面直接 git push。** 违反“不要从非沙箱代码在工作区运行 git”的边界，也会绕过安全核心的 hook 关闭、credential helper 清除、网络审计和推送不变量。
4. **沿用 repo 级 `submit` 审批但不绑定 commit。** 对交互式桌面提交尚且主要依赖在场用户先看工作区；runner 没有这个人，必须机读绑定 branch/base/commit。
5. **把提示词或最终答复自动复制进 PR。** 两者都可能含敏感信息或提示词注入内容。首版只用创建者显式标题和固定正文模板。

## 后果

- 企业可以让 runner 完成“改代码并提交评审”，但每一次真实推送仍有人明确授权；自动评审、PR 页面和代码平台评审继续承担代码质量审查。
- 审批人看到的是精确分支、base、commit 和检查结果，而不是一个可被后续改动漂移的许可。
- 首版审批是职责分离和动作授权，不是完整代码评审：审批前没有完整 diff 查看器。详细评审仍发生在推送后的 PR/MR 和自动评审中；若组织需要“看懂 diff 后才能批准”，应实现有界 patch artifact 后再开放该类项目。
- 验证可能在批准前后各跑一次，成本翻倍是有意为之：它换来冻结期后状态未漂移的证据。
- 首版自动化程度保守。组织若明确要求完全无人开 PR，需要单独的威胁建模和策略开关，而不是隐式放宽本 ADR。

## 实施勘察结论（切片 1-2 完成后补记）

实现前对核心提交链路的勘察确认了几个改变工作量的关键事实：

1. **host 侧协议已完整存在于 `packages/agent-runtime/src/core-gateway.ts`**：`tools.call git_submit` → `approval_required`（ticket）→ `tools.approve` → `credential_required`（新 ticket）→ host 取凭证 → `tools.resume` → core 推送 → `submitted` → host 经控制面 `openPullRequest`。submission driver 不需要发明任何新核心功能——它就是一个无模型宿主，复用 core-gateway 驱动同一协议；区别在于它的"批准"动作只在控制面消费了真人审批之后才执行。
2. **扫描范围天然正确**：core 用 `origin/<base>` 求 merge-base。runner 克隆是 base 分支的 single-branch 克隆，agent 拿不到凭证无法 fetch，因此 merge-base 恒等于 pre-agent 固定的 baseCommit——无需修改 Rust 扫描逻辑。worker 独立验证固定 commit 是 HEAD 祖先，作为漂移检测，与扫描互为印证。
3. **driver 的验证 git 命令走 core 的 shell_run**：受沙箱、hardening、审计约束，满足"控制面绝不直接在工作区跑 git"的边界——driver 本身也不在 post-agent 工作区直接执行 git。
4. **push 形似命令拒止的空隙确认存在**：`server.rs` 中该拒止以 `remote.is_some()` 为条件，未配置 code host 时 `git push` 是普通命令。但 Runner 场景的结构边界（写凭证在代理期不存在）不依赖它；是否把拒止改为无条件涉及个人桌面场景的威胁模型取舍（用户自己的凭证 helper 本来就在 workspace 可达），不单方面在本切片决定，留待单独讨论。**（2026-12 更新：此空隙已在 runner 侧闭合——核心新增 `submission.defer` 单向模式，runner 子进程经 `KAELVIK_DEFER_SUBMISSION=1` 在进入代理前启用；该模式下 `git_submit` 永不出现、push 形似命令无条件拒止、事后 `git.configure` 不能重开。个人桌面场景语义不变，仍按原结论留待单独讨论。）**
5. **因此切片 3-4 是纯 TypeScript 工作**：driver（起 core、加载策略包、shell_run 验证、git_submit 协议、凭证与 PR broker）+ worker（验证→审批→消费→重验证→推送→开 PR 的状态机与恢复）+ 接线测试。不需要 Rust 改动，不需要重编译核心。**（2026-12 更新：切片 2 的 runner 核心模式最终需要少量 Rust 改动，已按上文实现；driver 与 worker 仍为纯 TypeScript。）**

## 实现切片

1. ✅ 协议、迁移和 API 输入：新增 `submit` 创建参数、`runner_submissions` 表、`RunnerSubmission` 类型和查询端点；创建时做角色/base 校验。
2. ✅ 核心 runner deferred-submission 模式：核心 `submission.defer` 单向模式（2026-12 实现）——代理侧不出现 `git_submit`、push 形似命令无条件拒止、事后 `git.configure` 不能重开；runner 子进程经 `KAELVIK_DEFER_SUBMISSION=1` 在代理启动前启用。submission driver 的验证走 core shell_run，merge-base 恒等于 pre-agent 固定 baseCommit（勘察结论 2），因此桌面端扫描逻辑无需参数化改动。
3. ✅ 无模型 submission driver：加载签名策略、调用核心 `git_submit` 及其共享验证逻辑、把验证结果和 credential/PR 请求通过 stdin/stdout broker 给控制面（`apps/server/src/submission-driver.ts`）。
4. ✅ 控制面 submission worker：验证、创建审批、消费审批、取凭证、推送、开 PR/MR、恢复和审计（`apps/server/src/submission.service.ts`）。
5. ✅ 控制台与 IM 展示：创建入口、任务上的 submission 状态、审批摘要；IM `run --submit` 语法统一解析。
6. 测试：无写凭证泄漏、直接 push 被拒、审批绑定精确 commit、错误分支/空提交/脏工作区/外来身份/凭证扫描失败、审批拒绝不推、角色撤销不推、组织门禁失败、重复 tick 不重复推送均已覆盖；**仍缺**：审批过期不推、控制面重启中恢复、GitHub 与 GitLab fake host 全链路的逐项用例。
