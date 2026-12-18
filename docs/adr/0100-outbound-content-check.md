# 0100. 出站内容检查（FR-SE-02）

## 状态

已接受。

## 背景

FR-SE-02（P1）要求：发往模型的内容先做密钥、个人信息、内部域名检查。此前唯一的相关实现是 `redactSecrets`（protocol 包），且只用在会话交接文件的导出路径——模型请求链路上没有任何检查。本地模型直连、组织网关转发、嵌入模型的代码向量化、自动评审的整份 diff，都可能把 `sk-…` 密钥、身份证/手机号/邮箱、私网地址、内部主机名直接带出边界。"数据不出域"的卖点在出站一侧是空白的。

## 决定

采用**脱敏而非拦截**：可疑片段就地替换为占位符（`[已隐去：疑似密钥]` / `[已隐去：个人信息]` / `[已隐去：内部地址]`），请求照常发出。拦截会把"可能泄密"变成"一定不可用"，误报成本高；脱敏让请求仍然可答，敏感片段从未离境。

1. **`redactOutbound`（protocol 包）**是唯一的判定实现，四层叠加：凭据形状（复用 `redactSecrets`）、个人信息（18 位身份证、大陆手机号、邮箱）、私网地址（10/8、172.16/12、192.168/16）、组织内部域名。域名来源是策略的网络 allowlist——`hostOf` 解析 `*.` 与 `:port` 后缀，通配项覆盖自身及其子域，标签边界保证 `evilcorp.internal` 不误伤。

2. **`guardModel`/`guardEmbedder`（agent-runtime）**是包装器而非检查点列表：`scrubRequest` 遍历 `ModelRequest` 的全部文本面——system、user/tool 消息 content、assistant 的 text 与 tool_call 的 `arguments`（递归 JSON 值）、`invalidArguments`，以及消息携带的 `verification`（校验命令输出，递归 JSON 值）——结构不变、输入不可变对象不被触碰。reasoning part 是模型自己的话且 wire 不透明，不动；图片无法扫描，原样通过并在 ADR 记为已知限制。`internalDomains` 每次请求现取，策略变更即刻生效；`onRedaction` 每次请求回调一次带计数。

3. **三个出口都接线**：桌面 `send.ts` 内一处 `guarded` 工厂包住 `client`/`chosen`/路由 `classify`/subagent 探索模型/`summaryModel`/`fallbackModels`/`embedder`，`session:compact` 的全量会话摘要同样包；CLI 的 `localClient`、网关 client、`codeEmbedder` 同样包；嵌入端点（代码搜索的文本向量化）经 `guardEmbedder` 脱敏。

4. **服务端是第二道**：`outbound.ts` 的 `scrubChatBody`/`scrubEmbeddingInput` 在 OpenAI wire 格式上工作（消息 content 字符串与分段数组、`tool_calls[].function.arguments`、顶层 `system`），`llm.controller` 的 chat 与 embeddings 两个端点在转发前调用，`review.service` 的整份 diff 同样先过。内部域名取自 `PolicyService.networkNames(org)`（最新策略的组织 allowlist + 全部项目覆盖）。

5. **可感知、可审计**：桌面每次请求有脱敏就在会话里发 `notice`（四语言文案）；CLI 打 `cli.dlp.redacted`；服务端每次脱敏写审计 `tool: "llm", decision: "redacted"`，detail 只记掩去的数量，不记内容本身。

## 语义变化

- 发往模型的所有文本面经过掩码；请求体结构、tools 列表、图片载体不变。
- `PolicyService` 新增 `networkNames(org)`；`ReviewService` 构造函数多一个 `PolicyService` 参数（app.ts 顺序相应调整）。
- 审计 `decision` 词汇表新增 `"redacted"`。

## 没有做的 / 已知限制

- **不拦截**：脱敏后请求照常发出。要"发现即阻断"的模式是另一个开关，没做——误报阻断会打断正常工作流。
- **图片不检查**：内容里的图片原样发给模型；扫描件/截图里的密钥无法检出，只能靠视觉模型那一侧的组织策略。
- 手机号/身份证/邮箱是窄白名单形状，不声称覆盖所有 PII；`key=value` 赋值型密文沿用 `redactSecrets` 的 12 字符下限与占位词表，弱口令短值仍会漏过。
- 宿主侧嵌入文本经 `guardEmbedder`，但 `web_fetch`/浏览器拿到的外部内容只在进入消息时被掩——与消息面同一条路径。
- Runner 任务的出站面与 CLI 同一份实现（runner 以 CLI 子进程运行）。
