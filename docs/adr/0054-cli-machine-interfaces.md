# ADR 0054：命令行的机器接口（`--json` 与 `--rpc`）

日期：2026-12-05

## 状态

已接受

## 背景

CLI 目前只有两种交互形状：人看的流式文本/ stderr 进度，以及 `-p` 配合 `--output json` 在结束后输出一个摘要对象。后者适合最简单的 CI，但 Runner、IDE 或其他宿主需要在运行过程中知道工具调用、进度、取消状态和审批请求，也需要在一个长生命周期会话里连续提交任务。评审 A8 因此要求补齐类似 pi printJSON / RPC SDK 的机器接口。

机器接口一旦有人使用， stdout 中每一行都会成为事实合约。因此不能把给人看的进度文本和机器事件混在一个流里，也不能让审批继续偷用 stdin 上的人类问答通道。

## 决策

1. 保留既有 `--output json`：一次性任务结束后 stdout 恰好一个摘要 JSON 对象，字段和退出行为不变。
2. 新增 `--json`，只与 `-p/--prompt` 的一次性任务一起使用。stdout 全部是换行分隔的 JSON 对象（NDJSON）：先是 `start`，随后是筛选后的 `turn_start`、`text_delta`、`thinking_delta`、`tool_start`、`tool_end`、`retry`、`compaction`、`verify` 事件，最后一个对象是 `type: "result"` 的最终摘要。 stderr 仍可写人看的诊断； stdout 不写非 JSON 行。
3. 机器事件是公开合约而不是内部 transcript 转储：不带完整 `messages`、checkpoint、模型协议 opaque wire 或图片 base64。`tool_end` 带工具文本结果、结构化 details 和 `imageCount`。最终摘要沿用 `--output json` 的字段并增加 `type: "result"`；以后新增字段必须是可选追加。
4. 新增 `--rpc`：stdin/stdout 运行换行分隔 JSON-RPC 2.0，stdout 只写协议消息。客户端请求必须带 `id`；不支持 batch。初始方法：
   - `initialize` → 协议版本、workspace、model、mode；
   - `prompt` `{ text }` → 立即返回 `{ runId }`，运行事件用 `agent/event` notification 异步发出；同一时间只有一个 run，忙碌时返回 `data.code: "busy"`；
   - `cancel` `{ runId? }` → 取消当前 run；
   - `approve` `{ id, approved, scope?, reason?, command? }` → 回答审批；`scope` 为 `"once"` 或 `"session"`；
   - `mode.set` `{ mode: "plan" | "agent" }`；
   - `shutdown` → 正常结束进程。
5. RPC 中需要人决定的审批不再是 stdin 文本问答：宿主收到 `approval/request` notification，并用 `approve` 回答。默认自动批准受限命令的规则不变；取消 run 会让未回答的审批按拒绝结束。
6. JSON-RPC 错误使用标准 `-32700/-32600/-32601/-32602`；应用错误使用 `-32000` 起步并在 `data.code` 给稳定机器码。错误 message 面向人，不作为程序判断依据。
7. `--rpc` 不与 `-p`、`--output` 或 `--json` 同用；`--json` 也不与 `--output` 同用。交互式人用人机界面仍走原 stdin 行输入，不受本批影响。

## 理由

- `--output json` 已经是脚本在用的兼容接口；把它改成流式事件会破坏现有调用者，因此新增 `--json` 而不是改变旧语义。
- NDJSON 与 JSON-RPC 都不需要额外 framing 或依赖，Runner/IDE 可以用任何语言按行实现。
- RPC 异步返回 `runId` 并单独发事件，避免长任务占用请求/响应配对，也为取消和审批留出同一连接上的通道。
- 事件只暴露宿主需要且值得承诺稳定的内容，避免把模型协议内部状态或整条 transcript 变成不可维护的公共 API。

## 影响

- `--json` 的 stdout 不再适合直接拼成人看的回答；需要人看文本时不要使用它。
- RPC 客户端必须处理乱序于响应到达的 notification，尤其 `prompt` 响应之前可能已经有一个早到的事件；事件里的 `runId` 是关联依据。
- CLI 一次只承载一个 agent run。需要并行项目/任务时，宿主启动多个 CLI 进程；这也保持每个进程的安全核心、审批和会话边界简单清楚。
