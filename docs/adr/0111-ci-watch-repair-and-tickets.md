# 0111. CI 监视自动修复与工单集成

## 状态

已接受。

## 背景

- **FR-GIT-05**：评审提交推上去之后 CI 红了，要 Agent 自动分析失败并尝试修复，而不是管理员盯着流水线。
- **FR-GIT-06**：任务来源要能从工单系统（Jira / 禅道 / TAPD）发起，结束后状态回写。
- 约束：修复同样走 deferred→审批→推送流程（不能绕审批）；工单凭据只在服务端；修复次数要有上限，不能无限循环。

## 决定

### CI 监视：轮询 `opened` 提交，失败排修复任务

`CodeHost` 加 `ciStatus`：GitHub 用 check-runs、GitLab 用 head pipelines、Gitea 用 commit statuses，归一成 `CiVerdict{state, summary}`。`CiService.tick`（60 秒恢复间隔 + 启动即跑）选出 `opened` 且到了复查点的提交行：

- `passing`/`pending`/`unknown` 只更新 `ci_state`/`ci_detail`。
- `failing`：同一分支按行计修复预算（`KAELVIK_CI_FIX_MAX`，默认 1）；预算内建修复任务——`fix_of` 指回原提交行，任务克隆时检出评审头分支 `submit_head`（推送直接更新同一个 MR，`#existingPullRequest` 命中已有 PR URL 直接复用）；预算耗尽标 `given_up`。同分支出现更新的提交行时旧行置 `superseded`。

### 工单：`TicketSource` 三源归一

`tickets.ts` 把 Jira（JQL）、禅道（product 任务）、TAPD（stories）归一成 `Ticket{key,title,status,url,detail,assignee}`，凭据只在服务端 env（`KAELVIK_TICKETS_*`）。`TicketsService`：`GET /v1/admin/tickets` 列待办；`POST /v1/admin/tickets/run` 以调用者名义建任务——prompt 由工单标题+正文拼成，行上记 `ticket_ref`；60 秒 tick 把终态任务的结局以评论写回工单一次（`ticket_notified` 保证恰好一次）。控制台加 Tickets 页（`runner.manage` 能力），Runner 列表显示 `ticket_ref`/`fixOf` 来源与 CI 状态标签。

## 结果

- CI 修复完全复用既有审批与推送语义——人仍决定是否推，机器只准备补丁。
- 工单回路闭环：从"看到待办"到"任务结束回写"不需要人转述结果。
- 真实三类工单系统与三家 git 平台的联调记入 `04-pending-verification` E5。
