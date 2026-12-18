# 0102. 提交溯源、职责互斥、拒绝引导与后台命令改动追踪

## 状态

已接受。

## 背景

四条需求同批落地，各自独立但都动在"提交—审批—审计"这条链上：

- FR-CR-05（P1）：提交评审的 commit 要能看出由哪次会话、哪个模型生成，且带 AI 标记。此前 runner 侧靠 `kaelvik-runner` committer 身份做溯源（ADR 0018），桌面端人工会话的提交与普通人工提交不可区分。
- FR-AC-09（P1）：三员互斥——平台管理员、安全管理员、审计员三种职责不能落在同一成员身上。授予时目前没有互斥校验。
- FR-AC-11（P1）：被拒绝时要说明缺什么、找谁审批。此前 `Denied by policy` 只说规则原因，不指向审批入口。
- 安全盲区：后台命令（`shell_run` 加 `background`）改的文件不进"命令改动"清单也不写审计——AGENTS.md 原先明写"Files they change are not tracked"。

## 决定

### 提交溯源：precheck 里 amend，签名提交不打 trailer（FR-CR-05）

Host 通过新的 `submit.context` 请求告诉核心这次会话的编号与模型名（桌面在 `send.ts` 选完路由模型后下发 `c.id` + `ran.name`；CLI 在 `ask()` 每轮开头刷新，因为会话可以切换/分叉；runner 的 submission-driver 用 `taskId`）。核心在 precheck 固定 commit **之前**对 HEAD 执行 `git commit --amend --no-edit --trailer`，注入：

```
Kaelvik-Session: <会话编号>
Kaelvik-Model: <模型名>          # 为空则省略
AI-Generated: kaelvik
```

三个边界决定：

- **先改后钉**。amend 只重写提交信息，tree 不动——检查跑过的内容和推上去的内容逐字节一致；`rev-parse` 在 amend 之后读，钉住的就是盖章后的提交。
- **签名提交跳过**。`%G?` 非 `N` 时不 amend（会丢签名），审计一条 `skipped`，PR body 的溯源脚注仍在——脚注是兜底，它能穿过 amend 失败、签名提交、以及 squash 合并。
- **打过的不再打**、**失败不阻塞**。信息里已有 `Kaelvik-Session:` 就跳过；amend 失败记审计但不挡提交。

### 职责互斥：授予时校验，不约束角色定义（FR-AC-09）

`RolesService.grant` 在 `already_granted` 检查之后加一道：把成员的**全部在授 grant** 与新角色的 capability 求并集，按三个互斥职责分组——

| 职责           | capability                                                         |
| -------------- | ------------------------------------------------------------------ |
| administration | `members.manage` `projects.manage` `runner.manage` `models.manage` |
| security       | `policy.manage` `approvals.decide`                                 |
| audit          | `audit.read` `replay.read`                                         |

`console.read`/`agent.use` 不属于任何职责，永远可叠加。并集触及两组及以上 → `RoleError("duty_conflict")`，消息点名是哪两组冲突。定义层不拦：一个跨职责的角色可以存在（比如组织过渡期的"超级席位"），但永远授不出去——检查在授予点，因为职责互斥管的是"同人同时持有"，不是"角色怎么定义"。目录管理员（`role=admin`）的基线包不计入：它走的是另一条授权层，grant 对它只是冗余。

### 拒绝引导：bundle 带可审批人名单（FR-AC-11）

`PolicyService.current` 签发时查两类人：目录管理员 + 持有含 `approvals.decide` 的在授 grant 的活跃成员，排序去重取前 10 个 login 写进 bundle 的 `approvers` 字段。核心把它解析进 `Bundle` 并在 `describe()` 里固定输出；所有 `Denied by policy` 出口统一走 `denial_text()`/`denied()` 辅助方法，签名 bundle 在授时追加 `You can ask <names> to approve it.`。host 侧 `limited` 包装器通过可选的 `approvers?()` 拿同一份名单追加在拒绝尾部。

名单是签发时的快照——换人当审批人要重新签发才生效（bundle 本来就是按天签发、可缓存的东西）。`PolicySummary.approvers` 恒为数组，界面不用二次取数。

### 后台命令改动：启动快照、结束 diff（安全盲区）

`Job` 从裸 `shell::Background` 变成 `{ job, before: Snapshot, reported }`：`start_job` 时对工作区+链接目录扫一次快照；三条收尾路径各自补一次 `watch::diff`——`shell_output` 读到已结束、`shell_stop` 停止、jobs 表淘汰。diff 非空时写一条 `job N changed files: …` 审计（与前台命令的 `after_command` 同一格式），`shell_output` 的答复附带改动清单；`reported` 保证只报一次。运行中不报——扫描成本按次付，且中途文件态对模型没有参考价值。

### 管理端：projects/departments 改结构化编辑

`Procedures.tsx` 的两个 JSON 文本框换成 `ProjectDraft[]`/`DepartmentDraft[]` 驱动的小卡片：部门是 名称 + 规范 + 每日额度 三字段完全结构化；项目是 key + 会话回放三态 + 规范 + 联网名单（沿用/白名单/开放）+ 检查/外部工具/钩子三个"勾选即覆盖"列表。两个例外留 JSON——`procedures` 与 `permissions` 的项目级覆盖：它们是整棵嵌套结构，值得一个完整子编辑器而不值得三个内联字段；各自有独立校验（`parseProcedures`、对象形状），不再混在一个大 JSON 里出错难找。校验同步改为 draft 级：键格式、重名、空覆盖项、嵌套列表的空字段各自报各自的位置。

## 取舍

- trailer 用 `Kaelvik-*` 自有命名空间 + 通用 `AI-Generated` 一行，不仿 `Co-Authored-By`：后者会被 GitHub 解析成作者头像链接，指到不存在的账号。
- 可审批人只放 login 不放角色：拒绝消息给的是"找谁"，不是"他有什么权"。
- 后台命令改动只进审计和当次答复，不进"命令改动"会话列表——那个列表是给人看的滚动态，job 寿命不跟轮次对齐。
