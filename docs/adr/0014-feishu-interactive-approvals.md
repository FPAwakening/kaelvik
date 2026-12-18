# ADR 0014: 飞书交互式审批卡片

## 背景

ADR 0010 的 webhook 通知是单向的。真正的 IM 内审批需要：应用身份发送卡片（webhook 自定义机器人发的卡片不支持回调，飞书官方文档明确）、公网回调端点、点击者 IM 身份到组织成员的可信映射。本切片以飞书为第一个平台落地完整链路。

## 决定

配置 `KAELVIK_FEISHU_APP_ID` / `KAELVIK_FEISHU_APP_SECRET` / `KAELVIK_FEISHU_VERIFICATION_TOKEN` / `KAELVIK_FEISHU_CHAT_ID` 四项齐备才启用。

- 审批请求创建时，除了 webhook 文本通知外，控制面用应用身份向配置的群发送交互卡片，含「批准」「驳回」两个回调按钮，回调值只带审批 id 与决定，不含任何内容。
- 回调端点 `POST /v1/im/feishu/callback` 公开但验明正身：body 里的 verification token 与配置不符直接丢弃（常数时间比较）。配置 `KAELVIK_FEISHU_ENCRYPT_KEY` 后按平台加密策略验收：先以 `X-Lark-Request-Timestamp`/`X-Lark-Request-Nonce` + encrypt key + 原始 body 的 SHA-256 验签（常数时间，签名时间戳超一小时视为重放拒绝），再解密 AES-256-CBC 的事件体；明文回调在配置加密策略后一律不收。未配置 encrypt key 时保留 token 校验作为兜底，但应配置加密策略。
- 点击者的 `open_id` 必须已在成员记录 `feishu_open_id` 字段登记，且该成员是**启用中的管理员**——与控制台 `AdminGuard` 语义一致。未登记的 open_id 点击会被审计（含该 open_id，供管理员抄录到成员记录完成登记），决策不执行。
- 决策走 `ApprovalsService.decide` 原路径：不能批自己的、过期/已决的拒绝，全部服务端校验，IM 通道不增加任何权限。
- 决策结果以回调 toast 即时反馈；卡片本身的更新（14 天有效期内）为后续项。
- 失败的 token 获取、卡片发送都是 best effort，绝不阻塞审批链路本身。

## 状态更新（2026-12）

加密回调已实现：`feishu-signing.ts`（验签、时效、解密），服务端按路由捕获原始 body。强烈建议所有部署配置 encrypt key——verification token 出现在每一帧明文事件里，本身不是签名机制。

## 安全边界

- verification token 是共享密钥，验证回调来源；它不进数据库、不出现在任何响应里。
- 回调体除了 open_id、审批 id、决定之外一律不采信；摘要、目标等以数据库记录为准。
- 审批内容（摘要、目标）会出现在 IM 群卡片里——与 webhook 通知同级，不含 diff、文件内容、凭证。组织应按此选择接收群。
