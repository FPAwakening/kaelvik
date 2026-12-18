# ADR 0084：结构化提问——`ask_question`

日期：2026-12-07
状态：接受

## 背景

agent 想问人一件事只能结束回合输出文字——人再回一句话、agent 再跑一轮，一次简单确认就是一整个往返；无人值守任务（runner）遇到二选一则只能猜或停。设计评审把它列为 P1-②。

## 决策

1. **提问复用审批管线，不新增等待机制**。`ask_question` 调用解析为 `Call::Ask` → `Action::Ask`，内置策略固定返回 `Decision::Ask`（无论审批模式如何都问人）。core 的 `approval_required` 回复新增可选字段 `options`，主机审批卡据此渲染选项按钮与自由输入框。
2. **答案随 `tools.approve` 回传**。批准参数新增 `answer`（原文或所选项）。答案回退链：人给的 `answer` → 工具的 `default` → `options` 第一项 → `"approved"`。审计记录问题与答案原文。
3. **目标即问题**。`Call::Ask::target()` 返回问题文本——审批卡、审计、权限规则显示的都是问题本身。主体只有 `Subject::Tool`：问题是自由文本，不做命令匹配。
4. **CLI 与无人值守**。终端模式下问题与选项编号打到 stderr，人输入选项编号或任意文本；输入结束（无终端、runner）时视为空答案批准——由核心回退到 `default`，问题无 default 时回退第一项或 `"approved"`。机器协议 `approve` 方法新增 `answer` 参数，options 随 `approval/request` 通知里的 request 一并下发。
5. **不做站立审批**。`session`/`always` 对提问无意义（问题各不相同），桌面渲染层对 `ask_question` 只给选项、输入与拒绝。

## 没有做的

- 多题表单（一次问一组）：v1 一题一卡，模型可连续调用。
- 把 `default` 下发到审批请求：回退发生在核心侧，主机只传人的答案。
- runner 显式声明"用 default 回答"的渠道：无终端即批准走回退，已覆盖。

## 影响

- 协议 schema `CoreToolApprovalRequired` 增加可选 `options`（生成 `protocol.rs` 与 `core.generated.ts`），向后兼容——旧主机忽略该字段，按普通批准卡显示，批准后走 default 回退。
- 无人值守语义由核心的回退链保证：无 `default` 的问题在无终端处得到 `"approved"` 而非挂起。
