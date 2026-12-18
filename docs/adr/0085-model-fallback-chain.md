# ADR 0085：模型回退链——主模型持续失败时切换备用

日期：2026-12-08
状态：接受

## 背景

模型调用只有单次请求内的重试（指数退避，尊重 `retry-after`）。主模型持续不可用（配额耗尽、服务商故障、凭据过期）时，整轮以 `error` 结束——人只能去设置页手动换模型再重发。设计评审列为 P1-③。

## 决策

1. **存储支持有序回退链，界面先暴露一个备用位**。`Settings.backups` 是 `Partial<Record<ModelRole, string[]>>`，按序保存每个角色的备用 profile id；设置页在主角色下提供一个"备用模型"选择（v1 单选，存储层已是有序列表）。
2. **切换发生在引擎内部，不新增外层机制**。`RunOptions.fallbacks: ModelClient[]`：某个模型的重试预算耗尽且错误可重试时，切换到链中下一个模型、重置尝试计数与上下文溢出标记，产生 `model_fallback` 事件后继续——而不是结束 run。新模型获得完整重试预算。
3. **组织网关不触发回退**。已登录控制平面（或受限项目）时 `fallbacks` 为空：用哪个模型、它的可用性由组织决定，静默落到个人模型会绕过组织的模型治理。
4. **`ModelClient.name`**：回退事件与审计只说模型的人读名，不说 endpoint 或 key。
5. **范围**：只对主对话模型生效；quick/embedding 等角色角色自己的 `backups` 存储层已支持，host 接线留作后续；summary 压缩模型不回退（其失败走既有的 `fallback` 压缩降级）。

## 没有做的

- 每个角色多个备用（存储已支持有序列表，UI 单选）。
- CLI 的回退：`CIRQUA_MODEL_*` 是单一环境模型，无 profile 概念。
- 跨 profile 的 context window 差异处理：切到小窗口模型后首次请求可能再遇 `contextLength`，走既有压缩路径。

## 影响

- `model_fallback` 事件渲染为一条 quiet notice（"模型持续失败，已切换到 X"），失败回合已流出的文本作废——与 retry 同语义。
- 备用模型与主模型协议可不同（如 anthropic ↔ openai）：host 为每个 profile 各自建 client。
