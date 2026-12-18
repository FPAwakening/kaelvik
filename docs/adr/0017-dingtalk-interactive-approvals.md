# ADR 0017: 钉钉交互式审批与消息触发任务

## 状态

已接受（2026-12）

## 背景

ADR 0014/0015/0016 分别在飞书和企业微信落地了 IM 内审批与消息触发无人值守任务。钉钉是国内组织的另一大 IM 平台，但它不是企微的同构拷贝：报文不加密封装，回调验签是 HMAC-SHA256；互动卡片有独立的模板、投放和回调体系；机器人消息回调又是另一套签名公式。

## 调研核实的关键事实

- 互动卡片回调有 HTTP 与 Stream 两种模式。HTTP 需要公网回调地址；Stream 由 SDK 建立 WebSocket 长连接，不需要公网入口，但引入连接生命周期、重连、SDK 依赖和部署形态问题。
- HTTP 卡片回调先调用 `POST /v1.0/card/instances/createAndDeliver` 前注册好的 `callbackRouteKey` 寻址；注册接口是 `POST /v1.0/card/callbacks/register`。
- 卡片回调头是 `x-ddpaas-signature-timestamp` 与 `x-ddpaas-signature`；签名为 `Base64(HmacSHA256(key=apiSecret, data=timestamp))`。
- 机器人消息回调头是 `timestamp` 与 `sign`；签名为 `Base64(HmacSHA256(key=appSecret, data=timestamp + "\n" + appSecret))`，且 timestamp 与当前时间相差一小时以上必须拒绝。**这与卡片回调不是同一个签名方案。**
- 卡片回调体含 `outTrackId`、`userId` 和 JSON 字符串 `content`；`content.cardPrivateData` 里有按钮 `actionIds` 与模板配置的 `params`。卡片回调没有平台提供的唯一事件 id。
- 机器人文本消息含 `msgId`、`senderStaffId`、`sessionWebhook`；`msgId` 可做幂等键，`sessionWebhook` 可用于会话回执。未发布机器人或测试群可能不返回 `senderStaffId`。
- 互动卡片是模板驱动的，不能像飞书/企微那样在代码里直接拼完整卡片。创建并投放使用 `POST /v1.0/card/instances/createAndDeliver`；点击后可在回调响应里同步返回 `cardData` / `userPrivateData` 更新卡片。

## 决定

1. **首切片选择 HTTP 模式，不做 Stream。**控制面本来就必须提供飞书/企微公网回调端点，HTTP 模式保持在同一个 Fastify、安全测试和部署形态内。需要“零公网入口”的组织是另一类部署问题，若出现真实需求再单独立 ADR 做 Stream 客户端生命周期。
2. **配置**：`KAELVIK_DINGTALK_CLIENT_ID`、`KAELVIK_DINGTALK_CLIENT_SECRET`、`KAELVIK_DINGTALK_CARD_TEMPLATE_ID`、`KAELVIK_DINGTALK_CARD_CALLBACK_URL`、`KAELVIK_DINGTALK_CARD_SECRET` 五项齐备才启用。`KAELVIK_DINGTALK_CARD_ROUTE_KEY` 可选（默认按 callback URL 哈希派生，开发/生产自然不会互相覆盖），`KAELVIK_DINGTALK_ROBOT_CODE` 可选。多环境共用一个钉钉应用且显式配置 route key 时必须使用不同值；服务用 `forceUpdate: true` 让同一 route key 指向配置的确定地址。
3. **端点一对，分开验签**：`POST /v1/im/dingtalk/card-callback` 只按卡片 apiSecret 验签；`POST /v1/im/dingtalk/robot-callback` 只按机器人/appSecret 公式验签。签名或一小时时间窗不符返回 400，报文不进入业务分发。
4. **身份映射**：`users.dingtalk_user_id` 列（org 内唯一索引）登记钉钉 staff userId，控制台成员页维护。卡片点击必须是启用中的管理员；消息命令只要求是启用中的成员。审批仍走 `ApprovalsService.decide`，runner 仍走 `RunnerService.create`，IM 通道不增加任何权限。
5. **卡片模板契约**：组织在钉钉卡片平台自建模板，使用变量 `kind`、`requester`、`summary`、`target`、`state`、`result`；批准按钮 action id 为 `approve`（也识别 `approved`/`accept`），驳回按钮 action id 为 `reject`（也识别 `denied`/`deny`）。若要在点击失败时只对点击者显示原因，`state`、`result` 需在卡片平台开启私有变量。
6. **卡片投放**：审批创建时投放到所有登记了钉钉 userId 的启用管理员的机器人单聊，`outTrackId` 为 `kaelvik-approval-<approval id>`，`userIdType=1`。首次投放前服务懒注册 callback route；发卡失败不阻塞审批本身。
7. **卡片决策**：点击后同步返回卡片更新。成功时公共 `state` 变为已批准/已驳回并写入决策人；未登记、非管理员、已决或自己的申请只返回私有反馈，不改公共卡片。由于卡片回调没有唯一事件 id，审批服务的状态更新必须是条件更新（本 ADR 同时修正），并发/重放点击只能成交一次。
8. **消息命令**：`run owner/repo <任务>` 创建无人值守任务，语义与 ADR 0015 相同。`msgId` 加 `dingtalk:` 前缀写入 `im_events` 幂等；非命令消息静默。回执只发往回调自带且 hostname 精确为 `oapi.dingtalk.com` 的 https `sessionWebhook`，防止把回调字段当通用 SSRF 出口。
9. **审计**：拒绝和成功都进审计链；detail 只含平台 userId、任务 id、审批目标等标识，不含提示词或审批内容。

## 与飞书/企微的差异

|          | 飞书                      | 企业微信                    | 钉钉                                      |
| -------- | ------------------------- | --------------------------- | ----------------------------------------- |
| 回调形态 | 明文 + verification token | AES-256-CBC + SHA1 签名 XML | 明文 JSON + HMAC-SHA256 header            |
| 卡片定义 | 代码内交互卡片 JSON       | 代码内 template_card JSON   | 卡片平台模板 + 变量                       |
| 卡片反馈 | 回调响应替换卡片          | ResponseCode 调更新接口     | 回调响应直接返回 cardData/userPrivateData |
| 消息身份 | open_id                   | UserID                      | senderStaffId                             |
| 消息幂等 | message_id                | MsgId                       | msgId                                     |
| 回执     | reply API                 | message/send API            | sessionWebhook                            |

## 部署前提

- 钉钉企业内部应用具备互动卡片实例写权限；机器人能力开启并发布。
- 卡片模板按上面的契约创建并发布。
- `KAELVIK_DINGTALK_CARD_CALLBACK_URL` 是公网可访问的 `https://<控制面>/v1/im/dingtalk/card-callback`。
- 机器人消息接收地址配置为 `https://<控制面>/v1/im/dingtalk/robot-callback`。
- 管理员的钉钉 staff userId 已在控制台成员页登记。

## 验证

- 验签单测固定两套 HMAC 官方向量、错误签名拒绝和一小时时间窗。
- 端到端测试覆盖：懒注册卡片路由；审批创建后向登记管理员投放模板卡片；未登记点击不能决策；登记管理员点击后审批通过且回调响应携带卡片更新；重放不能再次决策；伪造签名拒绝。
- 消息命令覆盖：未登记 senderStaffId 收到登记指引；登记成员命令转发到 runner（无 code host 时以“创建失败”回执证明已进入原路径）；同 `msgId` 重试不重复回执；闲聊静默；伪造签名与过期 timestamp 拒绝。
- 飞书、企微和主服务回归测试保持通过。
