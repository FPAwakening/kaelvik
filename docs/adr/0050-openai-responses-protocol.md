# ADR 0050：OpenAI Responses 协议客户端

日期：2026-04-28

## 状态

已接受

## 背景

ADR 0049 让助手回合能够携带协议私有推理状态，但现有两个客户端仍然只覆盖 Anthropic Messages 和 OpenAI Chat Completions。评审 A3 指出的另一半是 OpenAI Responses API：它不是 Chat Completions 的一个小变体，输出是由 `reasoning`、`message`、`function_call` 等 item 组成的有序数组。无状态多轮对话要求把这些输出 item 完整放回下一次 `input`，尤其是带 `encrypted_content` 的 reasoning item；只保留可见文本会丢失推理连续性和 item 元数据（例如 message 的 `phase`）。

## 决策

1. 模型设置增加 `openai-responses` 协议。桌面和 CLI 可显式选择；组织网关仍只代表 OpenAI Chat Completions，不隐式切换。
2. 新增 `createOpenAiResponsesClient`：请求 `POST {baseUrl}/responses`，`instructions` 放系统提示，输入用 Responses item 数组，自定义工具按 `{type:"function", strict:false}` 发出。
3. 客户端以无状态方式管理历史：请求固定 `store:false` 并包含 `reasoning.encrypted_content`。它不使用 `previous_response_id`、服务端 conversation 或 Responses 自己的 compaction；本地加密 transcript 仍是唯一会话状态。
4. `TextPart` 和 `ToolCallPart` 与 `ThinkingPart` 一样可携带 `source`、产生端点 `origin` 和 opaque `wire`。Responses 客户端把最终输出 item 按顺序映射到助手部分，并把原始 item 存在对应 `wire` 中；再次发给 Responses API 时只回传同一协议且同一端点的 wire。缺 wire 的旧 transcript 用兼容 item 重建，另一家协议或另一端点的 wire 永不随 exact item 发送；跨端点只剩可见文本和通用工具调用形状。
5. `function_call_output` 按 `call_id` 配对。被压缩或中断破坏的 transcript 在发送前修复：无配对的输出丢弃，缺失的输出补一条明确错误，与 Anthropic wire 修复原则一致。工具图片以 `input_image` 内容直接放在函数输出中。
6. 本批不暴露 OpenAI 内置工具（web search、computer、code interpreter 等）、后台 response、WebSocket mode 或 `previous_response_id`。Kaelvik 的工具、审批和沙箱仍全部由宿主与安全核心执行。

## 理由

- Responses API 的推理连续性依赖完整 output item，而不是依赖可见 `thinking` 文本；只在 `ThinkingPart` 上保存 reasoning 可以传加密块，但会丢掉 message/function item 的协议元数据。
- 把 wire 放在各个 assistant part 上能保持原有 transcript 顺序，也让截断时丢弃不完整工具调用的现有规则继续生效。
- `store:false` 与手动回放匹配本项目的数据边界：会话已加密保存在本地和控制面回放中，不需要再让模型服务保存一份服务端 conversation。
- 显式协议选项避免把 Responses 请求发给只知道 Chat Completions 的兼容网关。

## 影响

- 设置中保存了 `openai-responses` 的模型从下一次运行开始使用新客户端；已有 `openai` / `anthropic` 配置不变。
- Responses reasoning 的可见文本通常是 summary，不一定等同于原始 chain-of-thought；无论哪种，opaque encrypted content 只用于回传，不进入回放上传。
- Responses 输出中的非自定义工具 item 不会被宿主执行；如果未来支持 OpenAI 内置工具，必须单独经过权限和数据边界设计。
