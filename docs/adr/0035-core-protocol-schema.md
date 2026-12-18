# ADR 0035：核心 JSON-RPC 协议由一份 schema 生成两侧类型

日期：2026-12-05
状态：接受

## 背景

设计评审 3.5 指出，核心和宿主之间的协议一边是 Rust 手工 `serde_json::Value`，一边是 TypeScript 手写类型，没有共同来源。方法名、审批结果的分支、`sessions.*` 的页形状、策略摘要都可能悄悄漂移；3.5a 新增的 `error.data.coreError` 更是一个已经承诺稳定、但 TypeScript 侧还没有类型和机器码处理能力的接口。

评审建议从一份 JSON Schema 生成 Rust 和 TypeScript 类型。通用的 JSON Schema 转 Rust 工具要么把不小的代码生成依赖带进受信任核心的构建，要么对复杂 schema 生成难以预测的 Rust 类型；这个项目刻意保持核心依赖很少。核心协议实际只需要一个很小、可以明确列出的 schema 子集：对象、数组、基础类型、字符串枚举、可辨识联合和任意 JSON 值。

## 决策

1. **`packages/protocol/schema/core-protocol.v1.json` 是核心 JSON-RPC 协议的唯一来源**。它使用 JSON Schema draft 2020-12；首批固化跨领域、现在已经稳定的协议部分：请求/响应信封、方法目录、协议错误和 `coreError` 机器码、工具调用的 `completed` / `approval_required` / `credential_required` 三种结果，以及这些结果里出现的审批、权限规则、网络、文件变更、审查和提交形状。
2. **`scripts/generate-core-protocol.mjs` 是唯一的类型生成器**。它只接受第 1 条列出的 schema 子集；遇到不认识的构造直接失败，而不是猜。生成物提交进仓库：TypeScript 在 `packages/protocol/src/core.generated.ts`，Rust 在 `crates/core/src/protocol.rs`。生成物可读、可审查，核心的正常构建不依赖 Node。
3. **生成物和 schema 必须同步**。`node scripts/generate-core-protocol.mjs --check` 不修改文件、只比较重新生成结果，并进 `pnpm check`；改 schema 的人必须运行同一脚本更新两侧生成物。这样可以发现只改一侧、漏生成或手改生成物。
4. **先接线稳定的横切接口，不一次性重写 server.rs**。Rust 的 `CoreError::code()` 改用 schema 生成的机器码枚举，TypeScript 的 `CoreGateway` 改用生成的方法名和工具结果类型，并在拒绝错误时保留 `coreError` 供宿主分类。`server.rs` 仍用 `Value` 手工解析各方法参数；每个领域 handler 在 3.5c 拆出去时，再把自己的请求/结果 schema 补精确并改用生成的 Rust 类型。
5. **schema 是兼容契约，不是收紧输入的借口**。协议中的 `id`、工具参数、审查细节等本来就是任意 JSON 的位置仍明确标成任意 JSON；对象未知字段仍按现状忽略。此步不改变线上消息、审批语义或错误 message。

## 没有做的

- 不一次性为 30 多个方法的每个 params/result 都写精确 schema。先把协议骨架和已经承诺稳定的横切类型固化；领域 payload 在 3.5c 按 `tools`、`sessions`、`policy`、`jobs`、`submit`、`network` 分批补精确。若在拆分前一次性写完，只会马上随着拆分重排。
- 不在核心或宿主运行时对每一条消息跑完整 JSON Schema 校验。核心和桌面同版本发布，schema 首先解决类型漂移；运行时校验仍放在真正不可信的外部边界。
- 不引入 `typify`、`schemafy`、`json-schema-to-typescript` 或其他通用代码生成依赖。生成器只服务这里明确支持的协议子集。
- 不把 `packages/protocol` 里控制平面 REST 类型全部搬进这份 schema；本 ADR 管的是桌面宿主和 Rust 安全核心之间的 JSON-RPC。

## 影响

- 方法名、`coreError` 机器码和工具结果三分支在 Rust 与 TypeScript 之间有了单一来源；新增或改名协议方法必须改 schema，并会同时反映到两侧类型。
- 宿主不再把核心错误只剩一条英文 message：可以继续显示 message，同时用结构化 `coreError` 做分类、重试或本地化。
- Rust 核心新增直接的 `serde` 依赖用于生成类型的序列化/反序列化；它不增加运行时攻击面以外的服务或进程，生成代码仍是普通数据类型。
- 3.5c 拆分 `server.rs` 时可以直接扩展现有 schema 和生成器，而不必再先解决“两侧类型从哪里来”的问题。
