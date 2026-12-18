# 0016. 企业微信交互式审批与消息触发任务

## 状态

已接受（2026-05）

## 背景

ADR 0014/0015 在飞书上落地了 IM 内审批和消息触发无人值守任务。企业微信（WeCom）是国内组织的另一大 IM 平台，其回调体系与飞书不同：不依赖卡片回调服务，而是所有事件（消息、模板卡片按钮）都 POST 到组织在管理后台配置的一个回调 URL，且**报文全程加密**——这是本 ADR 的核心约束。

## 调研核实的关键事实

- 回调加解密完全自包含，无需官方 SDK：AES-256-CBC，密钥为 `Base64_Decode(EncodingAESKey + "=")`（43 字符的 key 补一个等号解出 32 字节），IV 取密钥前 16 字节，PKCS#7 按 32 字节块补齐；签名为 SHA1(sort(token, timestamp, nonce, encrypt))。报文是 XML。
- URL 注册握手：企业微信先 GET 回调地址，带加密的 `echostr`，服务端必须解出明文原样返回，且要求 1 秒内响应——所以握手是同步解密，没有任何网络往返。
- 模板卡片（template_card）按钮点击产生 `template_card_event` 事件 XML，字段含 `EventKey`（按钮 key）、`TaskId`、`ResponseCode`（72 小时有效、一次性，用于更新卡片）、`FromUserName`（成员 UserID，即企业微信帐号，一个组织内唯一）。
- 主动发消息走 `cgi-bin/message/send`，access_token 用 corpid+corpsecret 换，缓存复用。

## 决定

1. **加解密不引依赖**：`apps/server/src/wecom-crypto.ts` 用 node:crypto 手写实现，XML 解析用纯字符串操作（不用正则——多层转义是不可维护的灾难，这是实现中实测得到的教训）。加密往返、篡改拒绝、错误接收方拒绝都有单测。
2. **端点一对**：`GET/POST /v1/im/wecom/callback`，公网可达、无会话。GET 只做握手；POST 验签名→解密→分发。签名不符 400，报文一个字都不读。
3. **身份映射**：`users.wecom_user_id` 列（org 内唯一索引），控制台成员页登记，与飞书 open_id 同构。回调里只采信 UserID、事件键、ResponseCode；审批目标一律以数据库为准。
4. **审批卡片**：审批创建时给登记了 UserID 的启用中管理员发模板卡片，`EventKey` 为 `approved:<id>`/`denied:<id>`，TaskId 为审批 id。点击走 `ApprovalsService.decide` 原路径——必须是启用中的管理员、自己的申请照样拒、过期照样拒，与控制台语义完全一致。IM 通道不增加任何权限。
5. **幂等**：`ResponseCode` 一次性——按钮事件用它做幂等键（`im_events` 表，与飞书共用）；消息用 `MsgId`。`on conflict do nothing`（ADR 0015 的 PG 事务陷阱教训）。
6. **消息触发任务**：`run owner/repo <任务>` 文本消息创建无人值守任务，以发送者名义（须为登记过的启用成员，不要求管理员——理由同 ADR 0015）。非命令消息静默。回复走主动发消息 API。
7. **配置**：五项齐备才启用：`KAELVIK_WECOM_CORP_ID/SECRET/TOKEN/AES_KEY/AGENT_ID`。

## 与飞书实现的差异

|          | 飞书                      | 企业微信                              |
| -------- | ------------------------- | ------------------------------------- |
| 身份字段 | open_id（应用维度）       | UserID（企业维度）                    |
| 回调加密 | 明文 + verification token | AES 加密 + SHA1 签名                  |
| 握手     | challenge 一次性          | 每次 GET 都要解 echostr               |
| 按钮反馈 | 回调响应直接替换卡片      | ResponseCode 换卡片更新（本切片未做） |
| 幂等键   | message_id                | ResponseCode / MsgId                  |

## 验证

- 加解密往返、错误密钥/篡改/错误接收方拒绝：4/4
- 端到端 4/4：握手只认真签名；审批发卡带正确按钮；未登记 UserID/伪造签名/重放 ResponseCode 全部拒绝、管理员点击正常决策；未登记发件人收到登记指引、命令转发到 runner（无 git host 环境下以"创建失败"回执证明已转发）、同 MsgId 重试不产生第二个任务、闲聊静默
- 实现中抓到一个真 bug：XML 解析器的 fastify 注册锚点误落进 setInterval 回调体内（从未执行，415），以探针测试定位并移到 `init()` 之前

## 后续

- 决策后用 ResponseCode 更新卡片（72 小时内有效，需要及时消费，本切片未做——点击后卡片仍显示按钮是其已知外观缺陷，但重复点击无害：已决审批拒绝）
- 钉钉同构适配；加密回调之上再加 IP 白名单的部署文档
