# ADR 0020：Gitea 代码托管接入

## 状态

已接受（2026-12-03）

## 背景

ADR 0009 在接入 GitLab 时明确**拒绝**了 Gitea，理由是社区版 token 只能按 API 范围授权、不能限制到单个仓库，且无内建短期过期；并给出解封条件：实现控制面代推送 broker，或确认目标实例具备"可编程签发、可撤销、仓库级"三种令牌能力后单独做 ADR。

内网私有化部署中 Gitea 的出现频率不低于 GitLab，客户场景倒逼重新评估。本轮对真实 Gitea 实例（1.22.6）做了完整探测，结论与当初假设有一处关键不同。

## 探测发现（真实实例实测）

1. **可编程签发成立**：`POST /users/{login}/tokens` 接受 basic 认证，而 Gitea 允许用既有 token 充当 basic 认证的密码——控制面只持有服务账号 token 就能铸造子 token，不需要额外保管密码。
2. **可撤销成立**：`DELETE /users/{login}/tokens/{id}` 实测返回 204，控制面计时器撤销在真实实例上验证通过。
3. **仓库级不成立**：社区版 token 始终是用户级的，scope 只能限到 API 类别（`write:repository` 等），无法限到单个仓库。这一条与 ADR 0009 时的判断一致，Gitea Enterprise 才有仓库级令牌。
4. **API 形状是 GitHub 系而非 GitLab 系**：pull requests、reviews、`.diff` 补丁下载齐全；"Gitea 兼容 GitLab API 通常可用"的流传说法不成立——合并请求、notes、项目路径编码等 GitLab v4 端点在 Gitea 上不存在。
5. `compare` 端点不接受裸 SHA（`BaseNotExist`），`pulls/{n}/files` 不返回 patch 文本；唯一可靠的 diff 来源是 `pulls/{n}.diff` 全文下载。

## 决策

实现 `GiteaHost`（`apps/server/src/gitea-app.ts`），配置 `KAELVIK_GITEA_URL` + `KAELVIK_GITEA_TOKEN`（可选 `KAELVIK_GITEA_API_URL`），接入顺序在 GitHub App、GitLab 之后。

**凭证边界的诚实账本**（对照 ADR 0009 的三条解封条件）：

| 条件       | 状态      | 机制                                  |
| ---------- | --------- | ------------------------------------- |
| 可编程签发 | ✅ 满足   | token 作 basic 密码铸造子 token       |
| 可撤销     | ✅ 满足   | 控制面 55 分钟计时器 DELETE，实测验证 |
| 仓库级约束 | ❌ 不满足 | 社区版能力之外                        |

第三条不满足意味着：下发到沙箱/桌面的 token 在存活期内能访问**服务账号的所有仓库**，而非仅目标仓库。接受此差距的理由：

1. **时间维度完全闭合**：token 存活 ≤55 分钟且主动撤销，与 GitLab 一致；泄漏窗口从"永久"降到"一次提交任务的生命周期"。
2. **API 维度部分闭合**：克隆凭证只带 `read:repository`，推送凭证只带 `write:repository`，无法操作用户设置、无法铸造新 token。
3. **空间维度用部署惯例补偿**：Gitea 服务账号本就应专用、只授予目标组织涉及的仓库——这是内网部署的标准实践，文档必须写明；需要更强隔离的组织可以为不同仓库群分设多个服务账号和多个控制面实例。
4. 残留风险（控制面在撤销前死亡导致 token 永久有效）用运维手段兜底：文档建议定期清理 `kaelvik-*` 前缀的孤儿 token。

这与 ADR 0009 的精神一致——当初拒绝的核心是"无约束的长期 token 下发到桌面"，该形态在本设计中不存在。

## 实现要点

- **token/cloneCredential**：铸造作用域受限的短命子 token，计时器撤销；`expiresAt` 报撤销时刻（Gitea 无服务端过期，撤销是唯一界限）。
- **openPullRequest**：POST `pulls`，409/400/422 时列出 open PR 按 head/base 分支匹配去重，服务账号自己的优先并标 `ours`。
- **pullRequestSnapshot**：`pulls/{n}.diff` 全文下载（2MB 封顶），前后两读 PR 验证 head/base SHA 未动，与 GitHub/GitLab 的钉住语义一致。
- **评审评论**：reviews 端点 `event: "COMMENT"`，与 GitHub 路径同形；`hasPullRequestComment` 在 reviews 中查标记去重。

## 验证

- 真实实例端到端 12/12 通过：铸造→撤销全链（含计时器真实触发、0 残留）、PR 去重、钉住 diff、评论往返、head 移动拒绝。
- 单元测试 7/7：请求形状、basic 铸造认证、409 去重、双读验证、COMMENT 事件、标记去重。

## 后果

- 内网客户可在 GitHub/GitLab 之外选 Gitea 作评审提交目标。
- 运维文档须包含：服务账号专用化、按仓库群分割、孤儿 `kaelvik-*` token 清理。
- 若 Gitea 社区版未来支持仓库级细粒度令牌，本适配器可直接收紧 `#minted` 的 scope 参数，无需架构变更。
