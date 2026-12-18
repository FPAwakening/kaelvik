# 0118. 组织网关的 Messages 协议透传

## 状态

已接受。

## 背景

组织网关（`apps/server/src/llm.controller.ts`）原来只有一条路由：`POST /v1/llm/chat/completions`，按 OpenAI chat completions 协议转发。上游模型在管理台登记时也只登记地址、模型名、密钥变量，**没有协议一说**——所有上游都被当作 chat completions 端点。

代价是实的：组织选用的上游若是 Messages 协议的原生端点，登录组织后的桌面和 CLI 只能用 chat completions 的形状去问。有的上游根本就不提供 chat completions 兼容面，请求直接失败；提供兼容面的，原生提示词缓存断点、签名思维链这些只有本协议才有的能力全部拿不到——缓存拿不到意味着成本显著更高，思维链不返回意味着后续轮次的质量下降。

## 决定

1. **模型登记携带协议**。`OrgModel` 增加 `protocol`（`"openai"` 默认，可填 `"anthropic"`），管理台模型表单有对应选项；`llm/info` 的每个网关模型把它带给桌面，桌面与 CLI 据此选择客户端协议。数据库加 `org_models.protocol` 列（迁移 append-only，默认 `openai`，存量行为不变）。
2. **新增 `POST /v1/llm/messages` 透传路由**。与 chat 路由同一条流水线：登录与能力检查、频率限制、每日配额、出站脱敏、多上游故障转移、流式回传、按用量记账。两处协议相关的差异：
   - 出站脱敏按 Messages 协议的形状走（`scrubMessagesBody`）：`system` 可以是字符串或文本块数组；`tool_use` 块的 `input` 是对象而不是序列化字符串，递归掩盖其中的字符串；**签名的思维块一字不动**——改动会让上游拒绝它，况且其中的内容本是模型自己生成的；
   - 计量按 Messages 协议的流走（`AnthropicUsageScanner`）：输入与缓存 token 在 `message_start` 的 usage 里，输出总量随每个 `message_delta` 累积，取最后一个。
3. **故障转移只在同协议的模型之间进行**。chat 路由的候选集排除 Messages 协议模型，messages 路由的候选集只含 Messages 协议模型——两种协议的请求体不可互换，跨协议"转移"必然失败还可能把对话泄露给组织没打算用的端点。首选模型协议不匹配时跳过它，落到同协议的下一个。
4. **客户端按模型选协议**。桌面 `org-gateway.ts` 与 CLI 在组织网关模型声明为 Messages 协议时用 Messages 客户端指向 `/v1/llm/messages`（客户端 URL 拼接约定天然吻合：`baseUrl` + `/messages`）。组织网关之外（自己的模型配置）的协议选择逻辑不变。

## 没有做的

- OpenAI Responses 协议的透传：网关暂不支持，需要时照本 ADR 的样子加第三条路由。
- 协议自动探测：协议由管理员在登记时声明，不做请求时嗅探——嗅探意味着拿真实对话去试端点。
- 脱敏不覆盖思维块是有意的取舍：其中的敏感内容只能来自模型对已被脱敏输入的推理，残余风险接受；redacted 思维块本就不透明，无内容可掩盖。
