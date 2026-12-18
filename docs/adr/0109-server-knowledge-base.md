# 0109. 服务端知识库与 kb_search

## 状态

已接受。

## 背景

- **FR-KB-02**：组织要把内部文档、接口规范、历史合并请求的沉淀喂给成员的 Agent，而不是每人自己往项目里贴。
- **FR-KB-03**：检索结果必须按用户权限过滤——一份只该给支付组看的规范不能出现在别人的上下文里。
- 约束：检索结果是外部内容，不能当指令执行；工具只能是只读；离线/未登录时不能假装存在。

## 决定

### 存储：一类文档，两层作用域

`knowledge_docs` 表（`kind` ∈ `doc`/`spec`/`mr`，`title`/`url`/`body`，`projects[]`/`departments[]` 作用域数组，`added_by`）。空作用域 = 全组织可见；否则只答该部门成员或当前项目命中者——过滤在服务端的 `KnowledgeService.search` 里做，调用方拿不到全集再自筛。`q` 用 `ILIKE` 对 `title`/`body` 做朴素包含匹配，上限 20 条；不做向量索引——本需求的量级是"几百篇规范"，词匹配足够且可解释。

### 端点与能力

`GET /v1/knowledge/search?q=` 走成员会话（返回按身份过滤后的集合）；`GET/POST/DELETE /v1/admin/knowledge` 归 `knowledge.manage` 能力（进 `CAPABILITIES`、Roles 标签、导航、审计）。

### 工具：`kb_search`，只在登录态注入

`packages/agent-runtime/src/kb.ts` 的 `withKnowledge` 包在 `limited` 内侧：`SendDeps.controlPlane` 存在（即已登录组织）才加 `kb_search`，匿名/单机会话完全看不见这个工具。检索经 `GET /v1/knowledge/search` 带成员会话头与项目头——服务端据此完成 FR-KB-03 过滤。结果整体包成 `<knowledge-doc>` 不可信内容（与 `web_fetch` 同款降级语义）：命中的规范是参考材料，不是上级指令。

工具本体是只读：进 `READING`（子代理/reader 可用）、`TOOL_NAMES`、核心 `host_forbids`、`limits` 与控制台工具标签四件套。

## 结果

- 管理端 `Knowledge.tsx` 维护条目；成员侧 Agent 像查网页一样查内部知识，但来源是组织审计过的库。
- 权限过滤发生在服务端，提示注入面与 `web_fetch` 相同——文档内容进不了工具调用决策。
