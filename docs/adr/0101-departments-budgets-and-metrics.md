# 0101. 部门层：规范三层合成、预算下发、最小观测

## 状态

已接受。

## 背景

三块收尾需求共用一个此前不存在的实体——**部门**：

- FR-CS-01（P1）要求编码规范分三层：公司 / 部门 / 项目。此前 `standards` 是策略里单一文本字段，项目层靠 `projects[key].standards` 整体覆盖，没有部门层。
- FR-MG-05（P1）要求按人 / 项目 / 部门下发配额。此前只有 `model.dailyTokens`（服务端按人天）和每个模型的 `dailyTokens`；ADR 0096 明说了"组织级预算下发"是留待设计的尾巴。
- 观测性最小集（NFR）：控制面只有 `/healthz`，运维对用量与成本是盲的。

## 决定

### 部门是一列，不是一套表

`users.department` 是一个普通文本列（成员名单页直接改），`model_usage.department` 在记账时快照——成员换部门后，旧用量仍留在旧部门的池子里，语义诚实：池子算的是"记在该部门名下的花费"。部门名单不建表：它是策略内容的一部分（`PolicyContent.departments`），随策略版本化、入审计，而不是又一张需要同步语义的目录表。

### 规范三层合成：追加而非覆盖（FR-CS-01）

`PolicyService.current` 签发 bundle 时按 scope 里的 `department` 取 `departments[name].standards`，与组织级 `standards`、项目级 `projects[repo].standards` 依序 `org → dept → project` 拼接。语义是**下层只能加规则**：现有 `projects` 覆盖语义里 `standards` 原来是整字段替换，现在改成追加——项目层再也不能删掉组织级规范（这正是"只能收紧"的含义；原来整替换时项目可以写空串把组织规范清掉）。`departments` 和 `department` 本身不进 bundle：bundle 携带的是成员自己那一层的合成结果，看不到别的部门的规则。tag 里带上部门名，换部门即换签发。

### 配额是四层取最小（FR-MG-05）

`LlmService.remaining` 从"两层"扩成"四层"，每层给出 `limit - used`，取最小的那个并报告是哪一层耗尽：

1. **按人**：`model.dailyTokens`，沿用；
2. **按人×模型**：`target.dailyTokens`，沿用；
3. **按项目**：`projects.daily_tokens`（新列，0/null 不限），按 `model_usage.project` 全员汇总；
4. **按部门**：`departments[name].dailyTokens`（策略内容），按 `model_usage.department` 全员汇总。

耗尽报错点出是哪一层（"本项目今天的模型额度已用完"/"本部门…"），成员知道去找谁。`record()` 在调用方没有带 `department` 时（评审机器人构造的 SessionUser）回查 `users` 表补上快照。

### 最小观测：`/metrics` 裸端点

`MetricsService.report()` 按组织聚合 `model_usage`（请求数按 `model×status`，token 按 `model×input|output|cached`）与 `users`（成员按状态），输出 Prometheus 0.0.4 文本。挂在 `HealthController` 的 `GET /metrics`，与 `/healthz` 同级不带鉴权——Prometheus 抓取的通行约定，部署在内网；内容只有计数，没有任何会话或 diff 内容。要收紧可以再挂管理端 token，但当前最小集先解决"完全看不见"。

## 语义变化

- `users.department`、`model_usage.department`、`projects.daily_tokens` 三个新列（一次迁移，纯 `alter table`，两种驱动都兼容）。
- `SessionUser.department`、`Member.department`、`Project.dailyTokens`、`PolicyVersion.departments` 进入协议；签发时 `current()` 的 scope 多一个 `department`，tag 变长一段。
- 项目级 `standards` 语义从"替换"变"追加"：已发布的旧策略不受影响（内容不变），但此后组织层规范在每个项目都始终在场。
- `remaining()` 返回 `{ left, scope }`；`record()` 写 `department` 列。
- `POST /v1/admin/members/:id` 接受 `department`；`PUT /v1/admin/projects/:id` 接受 `dailyTokens`；`POST /v1/admin/policy` 接受 `departments`。
- 新增无鉴权 `GET /metrics`。

## 没有做的 / 已知限制

- **部门不设权限判定**：部门只影响规范层与配额池，不进入角色/能力判定——它是个标签不是授权维度。
- **部门用量按快照归属**：成员换部门后，当天早些时候在旧部门名下记的账不迁移。
- **`/metrics` 无鉴权**：内网抓取约定；暴露在公网部署时应由反向代理限制。
- 组织级"总预算"（整个 org 一天多少）仍没有——那要决定超限语义是全局熔断还是排队，留待下一个迭代。
- 成员名单页改部门是自由文本输入；打错名字的效果是"该成员没有部门层"，不会报错——与"无此部门"同义，安全方向是收紧而非放开。
