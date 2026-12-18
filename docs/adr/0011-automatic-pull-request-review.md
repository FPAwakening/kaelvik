# 0011 PR/MR 自动审查先做窄边界机器人

状态：已接受　日期：2026-12-02

## 背景

路线图需要“PR 自动审查机器人”和更通用的控制面 Agent Runner。Runner 需要服务端工作区隔离、凭证下发、调度、日志与取证体系，风险接近再造一个桌面端安全核心。相比之下，提交评审链路已经知道仓库、分支、固定提交、提交人和刚打开的 PR/MR，能先交付一个边界很窄的自动审查能力。

## 决定

1. **只审查 Kaelvik 提交评审流程打开或确认的 PR/MR。** 不接入任意 webhook，不扫描存量评审。打开评审时服务端记录它的平台内 target、源/目标分支、head commit 和 base commit；后续不再按分支重新猜测评审对象。若返回的是别人预先打开的 PR/MR，则提交仍可使用它，但不自动审查。
2. **审查输入按提交固定。** GitHub 使用 pinned `baseCommit...commit` compare diff；GitLab 使用 pinned `from=baseCommit&to=commit` compare diff。读取前后都重查目标评审，head/base 或分支变化即失败；发布评论前再次重查，GitHub 评论还带 `commit_id`。这消除了按分支读取“当前 diff”造成的主要错审窗口，但代码托管平台不提供跨读取与发布的分布式事务，最后仍存在极小的理论竞态；评论正文始终标明被审 commit。
3. **一次作业只有一次模型请求和一条普通总结评论。** 不做 inline 评论、不运行工具、不克隆仓库、不执行代码。它不是通用 Runner。diff 统一包在不可信输入标记内，PR 元数据也按不可信数据处理；模型输出必须包含固定三段结构，否则失败而不发布。
4. **diff 和审查正文不进入控制面。** 数据库只保存作业生命周期、仓库/分支/commit/target、请求人、模型名、token 数和错误摘要。审计同样不记录 diff 或生成的审查文本。模型错误响应正文不保存，避免上游错误回显 prompt 时把 diff 带入库。
5. **涉密项目失败关闭。** 自动审查复用 `LlmService.choose(org, role, model, repo)`；涉密项目只能选择内部模型，没有内部模型时作业失败，绝不回落到外部模型。token 用量记在触发提交的人与项目名下。
6. **凭证按用途最小化。** GitHub 桌面端推送令牌只有 `contents:write`；服务端打开/读取/评论另行铸造 `contents:read + pull_requests:write` 的安装令牌，不下发给桌面。GitLab 桌面端仍是单项目 `write_repository` 令牌，评论只使用服务端服务账号。
7. **外部副作用按至少一次设计并尽量幂等。** 评论中带隐藏 job marker；发布前先查是否已有同一 marker，崩溃或 retry 通常不会重复评论。无法控制面事务与代码托管平台评论组成 exactly-once，因此残余重复风险在运维上接受；重复不会泄露额外数据。
8. **失败不拖垮提交。** PR/MR 打开成功后，评审作业持久化入队；模型、代码托管平台或评审失败只影响作业状态。管理后台可查看元数据并手动 retry，retry 会入审计链。控制面启动时和每分钟恢复 pending/卡死 running 作业。

## 配置

```dotenv
KAELVIK_REVIEW_BOT=1
# 可选：指定控制台配置的模型 key；缺省用提交人可用的默认模型
KAELVIK_REVIEW_MODEL=internal-review
# 可选：发送给模型的 diff 字符上限，10000..200000，缺省 80000
KAELVIK_REVIEW_MAX_DIFF_CHARS=80000
```

## 后果

- 企业能先得到“每个 Kaelvik 提交都有一道自动风险审查”的价值，而不必等待完整 Runner。
- 自动评论不能替代人工评审；第一阶段不保证行级定位，也不阻止合并。
- 未来做 webhook/存量 PR、inline comment 或自动修复时，必须另行设计身份、幂等和凭证边界，不能把这个服务直接扩成通用 Runner。
