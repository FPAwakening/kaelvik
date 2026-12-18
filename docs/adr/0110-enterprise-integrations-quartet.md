# 0110. 外部系统集成：SIEM 外发、网关故障切换与限流、KMS 信封

## 状态

已接受。

## 背景

三条同性质的需求同批落地——全是"控制面与组织既有系统对接"：

- **FR-AU-05**：审计要进组织的 SIEM（Syslog/集中告警），不能只躺在库表里。
- **FR-MG-07**：模型网关单上游不可用时全公司 Agent 停摆；同时要能按人限流。
- **FR-DS-03**：回放数据密钥要能由企业 KMS 包裹，且支持远程吊销。

## 决定

### SIEM：`AuditService` 监听器扇出，绝不阻塞审计路径

`SiemService` 挂在 `audit.addListener`（审计记录提交后触发）：每个 sink（`KAELVIK_SIEM_UDP` RFC 5424 / `KAELVIK_SIEM_WEBHOOK` JSON POST）一条独立有界队列串行发送，失败重试留在队列内，队列满丢旧条——SIEM 死了只能丢外发副本，本地审计一行不能缺。

### 网关：`available` 全候选顺推 + 令牌桶

`llm.controller` 把 `choose`（选一个）换成 `available`（按序全拿）：网络错误、429、5xx 顺推下一个上游；其余 4xx 视为确定性失败立即返回。`KAELVIK_LLM_RATE_RPM` 为每成员滑动窗口限流，在任何上游调用前判 429——超限请求不消耗上游额度。

### KMS：信封加密，盘上只留 wrapped blob

`KAELVIK_KMS_URL`/`_TOKEN`/`_KEY` 启用后，`ReplayKek.open` 走 `kms.ts`：新装向 KMS `wrap` 取数据密钥、盘写 `{v,wrapped}`；旧裸密钥文件自动迁移重写；`unwrap` 被拒即 fail-closed 退出——KMS 侧吊销 = 全部回放密封件永久不可解，这就是远程吊销语义。未配置时零行为变化。

## 结果

- 三个接口都是"配置即开、不配即无"，不配置时没有任何行为变化。
- 全部走真实外设的联调已记入 `04-pending-verification` E5。
