# 0009 Git 平台适配层与 GitLab 接入

状态：已接受　日期：2026-12-02　后续：Gitea 已由 [ADR 0020](0020-gitea-code-host.md) 以控制面代签短时任务令牌的方式接入，下面第 6 条「暂不接入」已被取代；其余决定仍有效。

## 背景

提交审核链路最初只服务 GitHub：控制面用 GitHub App 私钥换取安装令牌，桌面端只拿到单仓库、约一小时有效的推送凭证，随后由控制面创建 pull request。架构文档一直要求 Git 平台经统一适配层接入；内网私有化场景中 GitLab 是首要新增平台，Gitea 也常被提到。

## 决定

1. **服务端只依赖 `CodeHost` 接口。** 接口只有两个动作：为一次提交签发仓库凭证，以及为已推送分支创建合并请求。`GitController`、审批、项目角色和审计不感知平台差异。
2. **GitHub 保持原实现。** 仍使用 GitHub App JWT、installation access token，并把令牌收窄到单仓库的 `contents:write` 与 `pull_requests:write`。
3. **GitLab 用服务端服务账号 + 项目访问令牌。** 控制面配置 `KAELVIK_GITLAB_URL` 与 `KAELVIK_GITLAB_TOKEN`；后者是服务账号 PAT，永不离开控制面。每次提交在项目内创建 project access token，范围仅为 `write_repository`、角色 Developer、过期日期按 UTC 次日设置；控制面另用定时器在常规提交寿命后撤销该 token，日期过期只是控制面崩溃后的兜底。桌面端拿到的令牌不能访问其他项目。MR 由服务端服务账号创建，正文仍记录真实提交人。
4. **GitLab 的寿命边界必须如实说明。** GitLab project access token 的过期粒度是日期而不是小时：若没有定时撤销，当天创建的令牌最长可能接近两个 UTC 日才自然过期。控制面把常态寿命压回一小时内，但控制面停止后已签发 token 可能留存到日期边界。它仍弱于 GitHub installation token，却远好于把服务账号 PAT 或用户长期 PAT 下发到桌面。文档和管理员指引不得把 GitLab 凭证称为“一小时有效”。
5. **首版只支持 `owner/name` 两段项目路径。** Kaelvik 的项目角色、策略覆盖和审计键目前都以 `owner/name` 为模型；GitLab 嵌套 group 路径（`group/subgroup/repo`）要等项目键模型整体扩展后再支持。不能把三段路径静默截断成错误项目。
6. **Gitea 暂不接入。** 社区版 Gitea 的 API token 只能按 API 范围授权，不能可靠地限制到单个仓库；细粒度仓库令牌属于 Gitea Enterprise 能力。把能访问服务账号所有仓库、又无内建短期过期的 token 下发到桌面，不符合 Kaelvik 的凭证边界。若要支持 Gitea，应先实现控制面代推送/代开 MR 的 broker，或确认目标实例具备可编程签发、可撤销、仓库级令牌的能力，再单独做 ADR。
7. **扫描规则同步扩展。** 提交前凭证扫描识别 `glpat-` 与 `gitea_pat_` 形状，避免新平台 token 被提交进仓库。

## 配置

```dotenv
KAELVIK_GITLAB_URL=https://gitlab.example.com
KAELVIK_GITLAB_TOKEN=<服务账号 personal access token，api 范围>
# 可选；默认是 <KAELVIK_GITLAB_URL>/api/v4
KAELVIK_GITLAB_API_URL=https://gitlab.example.com/api/v4
```

服务账号需要对允许提交的 GitLab 项目至少有 Maintainer 权限，否则不能创建项目访问令牌。一个组织同时配置一种代码宿主；GitHub App 配置仍优先，迁移期间不应长期同时保留两套配置。

## 后果

- GitHub、GitLab 都复用同一条“项目角色 → 可选审批 → 单仓库凭证 → 推送固定提交 → 服务端开 MR → 审计”的链路。
- 内网 GitLab 可以满足“代码不出域”；但管理员必须知道 GitLab token 的过期粒度弱于 GitHub。
- Gitea 没有被伪装成已支持；后续实现必须先解决凭证最小权限与可撤销性。
