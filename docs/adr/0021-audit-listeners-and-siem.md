# ADR 0021：审计监听器契约与 SIEM 转发

## 状态

已接受（2026-12-03）

## 背景

合规部门几乎必问两个问题："审计记录能不能进我们的 SIEM？"和"你们支不支持 Splunk/ELK/奇安信？"。审计链（`AuditService`，哈希链、可验真）是写入和查询的基础设施，但没有任何**外发**机制。

设计约束来自服务端插件的总体架构（见 `apps/server/src/plugins.ts` 与 AGENTS.md）：插件通过 `KAELVIK_SERVER_PLUGINS` 在启动时挂载，注入 `PLUGIN_TOKENS` 命名的服务。SIEM 转发需要的是"每条审计记录落库后立刻得到一份"——一个必须存在、但此前不存在的契约。

## 决定

### 1. 同步监听器契约

`AuditService` 增加 `addListener((org, record) => ...)`，返回注销函数。`append`（设备上传）与 `record`（管理动作）两条写入路径都在**提交之后**调用监听器。契约要点：

- **监听器是同步调用**：实现必须是内存级的轻操作（入队即返回）。任何 I/O 失败绝不能反过来影响审计写入本身——审计链的可靠性优先于转发。
- **在提交后调用**：监听器收到的记录已经是链上既成事实，携带最终哈希。
- 对插件暴露的契约中该方法声明为可选（`addListener?`）：插件在旧版控制面上用 `typeof` 探测并干净降级，版本错配不崩溃。

### 2. SIEM 转发服务

`SiemService`（`apps/server/src/siem.service.ts`）在控制面启动时挂上审计监听器，两条目标通道可同时启用：

- **Webhook**：`KAELVIK_SIEM_WEBHOOK`（+ 可选 `KAELVIK_SIEM_WEBHOOK_TOKEN` bearer），批量 POST JSON `{org, records}`。失败批次按退避重试重新入队——SIEM 临时故障不丢记录。
- **Syslog**：`KAELVIK_SIEM_SYSLOG=udp://host:514` 或 `tcp://…`，逐条发 RFC 5424 格式行——这是 SIEM 生态的实际标准输入格式（Splunk/ArcSight/QRadar 都吃）。

内存队列上限 10 000 条：溢出丢弃最旧并记日志——宁可丢转发也不许拖垮控制面内存。

## 验证强度

- `audit-query.test.ts` 监听器测试 4/4——record 与 append 双路径触发、注销后不再触发。
- `siem.test.ts` 8/8——webhook 批量/重试重排队、bearer 头、syslog 转义、队列上限。
- **端到端**：真实控制面 + 本地 webhook 接收端，经 `AuditService.record` 写入真实记录，断言批次到达、org/record 内容一致、bearer 头正确、链上哈希随行。
- 过程中的教训：第一轮端到端失败根因是 `dist` 未重编译（vitest 跑源码所以单测全绿，dist 是旧件）——**凡端到端验证引用 dist，必先重建**。

## 结果

- 审计监听器是对插件开放的第二个正式契约（第一个是 `PLUGIN_TOKENS` 注入面）。新增监听器不改变任何现有行为。
- 离线/内网适配：syslog 是内网 SIEM 的最低公分母，webhook 覆盖云时代的新栈；两者都不需要控制面出公网。
