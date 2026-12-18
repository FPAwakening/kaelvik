# 0104. /metrics 回退约束、测试钩子超时与会话导出审计

## 状态

已接受。

## 背景

三个独立的半小时级小修同批落地：

- ADR 0101 把 `/metrics` 声明为"内网约定，公网部署由反代限制"——代码里没有任何兜底，忘了配反代规则的部署会把组织用量和成员状态直接暴露。
- `pnpm test` 全量跑时服务端测试偶发启动超时（`04-pending-verification` 已知项）：41 个 `beforeAll` 里做 `createApp`，大多没有显式超时，落回 vitest hookTimeout 默认 10s；多测试文件并发时 PGlite 冷初始化竞争 CPU，偶发超限。
- `sessions:export` 把整段会话写出工作区却不留任何记录——内容离开加密存储这个动作本身是审计该知道的。

## 决定

### `/metrics`：token 优先，loopback 兜底

新增 `KAELVIK_METRICS_TOKEN` → `Config.metricsToken`。`GET /metrics` 的判定：

- **token 已配置** → 必须 `Authorization: Bearer` 且 timing-safe 相等，否则 401。配置后本机也要带 token——"配了却忘了带"比"本机免密"更少惊喜。
- **token 未配置** → 只应答 loopback（`127.0.0.1` / `::1` / `::ffff:127.0.0.1`），其余 403，错误消息直接写明怎么开外部抓取。

这是 ADR 0101 "要收紧可以再挂 token" 的落地 + 默认姿态收紧：忘记配置时暴露面从"全开放"变"仅本机"。

### 钩子超时：包级 hookTimeout，不动 41 个钩子

`apps/server` 的测试脚本加 `--hookTimeout 60000`。选择包级而非逐文件改：41 处 `beforeAll` 各自显式传参的维护成本会一直存在（新测试文件还会忘），一次全局兜底更省事。少数显式传 30s 的钩子保持原值——它们已高于原默认，语义没坏。

### 会话导出审计：`session.record` 专用通道

新协议方法 `session.record { target, decision: "exported", detail }`，与 `extension.record`/`subagent.record`/`verify.record` 同构：动作发生在 host（用户选路径、写文件），核心只负责落审计。`sessions:export` 写完文件后向项目 gateway 上报，target = 会话编号、detail = 目标路径（截 400 字符）。失败不阻塞导出——上报走 `.catch`，导出动作不因审计通道挂掉而失败。

为什么不为"水印"一起做（FR-DS-06）：水印要动导出内容本身（每页/每段加身份标记），是独立的设计决定；先把不留记录这个盲区关掉。

## 结果

- 公网误暴露 `/metrics` 的默认风险关闭；内网 Prometheus 本机抓取零配置继续工作。
- 服务端测试并发冷启动的偶发假失败消除（60s hook 预算对 PGlite 是量级冗余）。
- 会话离开存储边界在审计里可见：tool=`session`、decision=`exported`、detail=落盘路径。
