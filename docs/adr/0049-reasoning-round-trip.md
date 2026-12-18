# ADR 0049：推理块随助手回合回传

日期：2026-04-28

## 状态

已接受

## 背景

引擎一直把 `thinking_delta` 当作纯展示事件：界面可以实时折叠显示，但不进入 transcript，也不会在下一轮请求中回传。这个简化在普通问答中通常无害，但在工具调用回路中不再是正确实现：

- Anthropic 要求带工具结果继续时，前一助手回合中的 `thinking` / `redacted_thinking` 块连同签名原样返回；丢弃后模型失去已经做过的推理。
- DeepSeek 等 OpenAI-compatible 推理模型要求请求携带 `tools` 时回传历史助手消息的 `reasoning_content`。
- OpenAI Responses 的加密 reasoning item 也证明同一原则：推理是模型输出回合的一部分，不是宿主可随意丢弃的装饰。

如果只把推理当文本拼进 transcript，会泄露给错误协议、破坏签名，或把不同供应商的私有格式伪装成通用消息。

## 决策

1. `AssistantPart` 增加 `thinking` 部分。它携带可展示的文本、产生它的协议来源，以及该协议要求原样回传的 opaque `wire` 数据。引擎和宿主不得解释 `wire`。
2. 模型客户端在 `finish` 事件中给出本助手回合按顺序排列的完整内容。Anthropic 客户端收集 thinking 文本、签名增量和 redacted block；OpenAI-compatible 客户端收集 `reasoning_content` / `reasoning`。没有该能力的旧 fake/client 仍可按原样只给文本和工具调用。
3. Anthropic wire 只回传 `source === "anthropic"` 的 thinking 块，并复制块后发送；OpenAI-compatible wire 只回传 `source === "openai-compatible"` 的字段。切换模型供应商时，推理块仍保存在本地 transcript 供界面展示，但不跨供应商发送。
4. 推理块现在属于加密本地 transcript：界面可以把历史推理折叠显示；回放上传到控制面时只保留有上限的展示文本，绝不上传签名、redacted payload 或其他 `wire` 数据。压缩上下文时推理不进入摘要正文，只用占位说明存在过。
5. OpenAI-compatible 请求只有在该请求携带工具时写入 reasoning 字段；这匹配 DeepSeek 的工具回路语义，也减少普通兼容网关的未知字段风险。Responses API 客户端不在本批范围内；其 encrypted reasoning item 可以复用同一 `thinking` 部分，后续单独实现。

## 理由

- 推理块是协议状态，不只是 UI 状态。是否正确回传会影响工具调用后的连续推理质量，并在 Anthropic 上可能造成签名校验错误。
- 用 opaque `wire` 而不是统一文本格式，避免把供应商私有加密/签名格式误当成可编辑内容。
- 把来源写入 transcript 比按当前模型猜测安全：同一对话可以切换模型，不能把一家供应商的推理或加密块泄露给另一家。
- 本地 transcript 已经加密且包含用户授权给模型的内容；保存为完成工具回路所必需的推理块与这一边界一致。组织回放不需要签名或加密推理载荷。

## 影响

- 模型请求体积会增加，尤其是使用显式 thinking 的长工具回路；压缩仍按原有上下文策略进行。
- `thinking_delta` 事件语义不变：仍是实时展示增量。区别在于完整 thinking 部分随后会进入 transcript。
- 任何直接构造或消费 `AssistantPart` 的代码都必须处理 `thinking`，不能把它误当作工具调用。
