# ADR 0088：用量预算闸门（会话+每日上限）

日期：2026-12-08
状态：接受

## 背景

ADR 0071 落了用量账本与洞察页，但明确把"上限与熔断"留后：agent 一轮可以烧掉任意多的 token，失控循环只在 `stalled` 或轮数上限才停。设计评审列为 P2-⑥。

## 决策

1. **闸门在引擎层**：`RunOptions.budget?: (used: Usage) => Promise<string | undefined>`，每轮模型请求之前询问一次；返回字符串即结束（新 `RunEndReason` `"budget"`，字符串作为 error）。引擎不懂上限是什么——放行、提问、记住豁免都在回调里，这是宿主的事。
2. **两级上限，单位是输入+输出 token**（不是钱——钱依赖单价而单价常常没填）：`settings.budgets = { sessionTokens?, dailyTokens? }`，0 或缺省=不限制。会话上限对一个会话的累计花费（`Conversation.spend`，run_end 时累计）；每日上限对账本 `totals("today")` 加本次运行已花。
3. **超限即问，不是硬熔断**：闸门回调复用 `ask_question` 的审批卡（`tool: "ask_question"` + `options`），给出命中的是哪条上限和已用/上限数字，选项：
   - "本次运行不再提醒"→ 该 run 剩余部分全部放行（`liftRun` 闭包变量）；
   - "本会话不再限制"→ `c.sessionLifted`（仅当会话上限被命中时出现）；
   - "今天不再限制"→ `c.dayLifted = 当天日期`，自然跨日失效（仅当每日上限被命中时出现）；
   - 拒绝 → `run_end` `"budget"`，渲染层 `run.end.budget` 提示。
     豁免按会话记：在哪个会话回答的，就只放开哪个会话。
4. **CLI 无询问**：`KAELVIK_BUDGET_TOKENS` 环境变量给单次运行一个硬上限，到达即 `"budget"` 结束——无人值守任务本就需要不可绕过的墙。CLI 无账本，故无每日上限。

## 没有做的

- 费用上限：token 可跨模型比较，钱依赖各模型单价；账本已记 cost，以后可加 `{sessionCost, dailyCost}`。
- 每组织/每项目的上限：政策 bundle 暂不含预算字段；管理端要的话走 policy 下发。
- "降速继续"（超限降级到便宜模型）：回退链（ADR 0085）管可用性不管预算，两个概念不混。
- 在途并发运行的每日合计精度：账本在 run_end 才落行，两个同时跑的会话各自只看到自己已花——属于可接受的近似，文档即本 ADR。

## 影响

- `run.end.budget` 新 i18n 键（四语言）；设置页"模型"组新增两个数字输入。
- 闸门询问本身不计费；被问时运行挂起等答复（同工具审批）。
- runner/无人值守路径不经桌面闸门——`KAELVIK_BUDGET_TOKENS` 是那边的唯一刹车。
