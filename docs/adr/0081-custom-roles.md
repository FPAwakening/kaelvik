# ADR 0081：自定义角色——能力模型先行，角色定义与授予

## 状态

已接受（2026-12-07）

## 背景

需求文档列了六种内置角色（开发者、项目负责人、安全合规员、平台管理员、
审计员、访客）与「自定义角色、角色派生、限时提权」
（FR-AC-06 至 FR-AC-09）。现状 `users.role` 是 `admin | member` 二元列：
`AdminGuard` 一把闸管全部管理面，`mayWatch` 和审批权限也只看这一列。

把角色扩成模型有三个纠缠的问题：能力词汇表（哪些管理面可以被拆开
授予）、授予如何存储与时限化、以及落地分几个阶段。

## 决定

### 1. 能力词汇表——按真实守卫面枚举，不按角色枚举

服务端实际存在的管理面拆成能力（capability），角色是能力包的别名：

| 能力               | 守卫面                                                                   |
| ------------------ | ------------------------------------------------------------------------ |
| `console.read`     | `admin/overview`、`admin/usage/*`、`admin/review-jobs`——管理台的地板能力 |
| `policy.manage`    | `admin/policy` 版本与发布、策略公钥                                      |
| `audit.read`       | `admin/audit/*` 事件、汇总、校验                                         |
| `replay.read`      | 查看/导出他人会话回放（读取侧由服务端插件提供）                          |
| `members.manage`   | `/v1/admin` 成员、邀请、设备、签出                                       |
| `projects.manage`  | `/v1/admin/projects` 项目登记与维护                                      |
| `approvals.decide` | `admin/approvals` 与审批服务里的管理员裁量权                             |
| `runner.manage`    | `/v1/admin/runner/tasks` 无人值守任务                                    |
| `models.manage`    | `admin/models` 模型网关配置；`admin/usage/*` 用量台账归入 `console.read` |
| `agent.use`        | `/v1/llm/*` 与 `GET /v1/policy/bundle`——"用 Agent"的能力                 |

六种内置角色是能力包：`admin` = 全部；`member` = `agent.use`。
安全合规员 = `console.read + policy.manage + audit.read`（无 `agent.use`）；
平台管理员 = `console.read + members.manage + runner.manage + models.manage`（无 `replay.read`，看不了会话内容）；审计员 =
`console.read + audit.read + replay.read`；项目负责人不需要新能力
（其权限是项目级的 `maintainer`，已有）；访客 = `agent.use`（只读
限制在策略包的工具集里落实，不在服务端角色里——`READING` 工具集
已为此存在）。

### 2. 生效能力 = 角色派生 ∪ 有效授予

`SessionUser` 带 `capabilities`。鉴权时生效能力 =
角色给的基础包 ∪ `user_grants` 表中未过期授予的并集。
**授予在每次请求时求值**——限时提权到期自然失效，不需要吊销会话。

### 3. 模型与执行一体化落地

- 能力词汇表、`CallerChecks.requireCapability`、守卫改挂能力、
  `org_roles`/`user_grants` 表（append-only 迁移）、生效能力解析。
  默认：admin 全能力、member 仅 `agent.use`，行为与二元时代逐点一致。
- 角色定义 CRUD 在 `/v1/admin/roles`（`org_roles`：名字 +
  能力集 + `based_on` 派生源——派生在定义时展开成能力列表存列，
  不做运行时继承链）；授予管理在 `/v1/admin/grants`（`user_grants`：
  `expires_at` 为空的是常态授予，设了的就是限时提权）。

### 4. 不做运行时拒绝清单

生效能力是并集不是差集：授予只能加不能减。要收窄某人，改其角色
或让授予到期——「给管理员扣掉某项能力」这个形状是权限模型的
经典事故源，不支持。

### 5. 应急令牌与按人签发的端点

应急令牌（`KAELVIK_SERVER_ADMIN_TOKEN`）在 `requireCapability` 里视为
持有全部能力——恢复场景不该被角色模型挡在门外。但能力是资格不是
身份：`policy/bundle`、`/v1/llm/*` 这类按人签发的端点依旧要求会话
里有 `user`，应急令牌拿到的仍是 401。能力检查回答「可不可以」，
成员身份回答「你是谁」，两者不互换。

### 6. Stage A 已落地的部分

能力词汇表、`SessionUser.capabilities`（鉴权时由角色派生）、
`CallerChecks.requireCapability` + `CapabilityGuard`/`@RequireCapability`、
全部管理端点换挂、`approvals`/`projects`/`replay`/`runner` 服务内的
管理员支路改为能力判定（`roleCapabilities` 派生）。`AdminGuard` 类随之删除（无人再挂）；`CallerChecks.requireAdmin`
保留：插件的既有守卫面仍按目录角色放行（目录角色只有 admin 才有
管理员语义，角色进库后插件可逐步换 `requireCapability`）。

### 7. Stage B 已落地的部分

`org_roles`/`user_grants` 迁移（角色记录名字 + 能力集 + `based_on`
溯源列；授予记 `revoked_at` 不删、应用角色只能 stamp 该列；删角色
级联收回授予——能力来源不能活过定义本身）、`RolesService`（CRUD +
授予/吊销，`basedOn` 在定义时展开，`RoleError` 带码）、`findSession`
把有效授予并入会话能力集、`PLUGIN_TOKENS.roles` 契约。Stage C 控制台：登录门槛改认
`console.read`，导航按会话能力集过滤页面，新增角色/授予管理页。

## 拒绝的替代方案

- **角色枚举扩列（role 加六个值）**：解决不了自定义角色与限时提权，
  只是把二元改成 N 元。
- **角色进策略包**：策略包是仓库×人的，角色是组织级的；混进去让
  离线签发的包承载可变的组织决定。
- **角色表不进核心 schema、由挂载侧自建**：角色与授予被鉴权全链路消费，
  放外面意味着每次请求跨边界解析，且迁移责任不清。
- **会话创建时快照能力**：提权到期要等会话过期才生效，违背"限时"
  的语义；每请求求值成本是一次已在做的人员行读取。

## 后果

- 分三阶段落地：A（本 ADR 附带）能力模型与守卫换挂；B `org_roles`/
  `user_grants` 迁移 + 解析；C 角色管理端点与控制台的能力感知
  UI——均已落地。
- `requireAdmin` 保留为"全管理能力"的兼容入口：旧模块语义不变。
- 控制台的能力感知只做显隐：无能力的页面不导航过去，对应 API 本来
  就 403；当前页不在允许集合时落到第一个可用页。
