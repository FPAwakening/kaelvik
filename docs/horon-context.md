# Horon 上下文引用

`kaelvik.horon-context` 是可选的本地集成。它接受用户主动选定的导出数据，不安装 Horon、不启动外部 Hook 进程、不读取 Horon 数据库、不建立网络连接。未安装、未启用、验签失败、组织策略不允许或项目策略未验证时，不能预览或产生新引用，也不能启用文件同步或声明式规则。

## 本机试用

源样例位于 `scripts/market/packages/kaelvik.horon-context/`，未签名，也不在官方市场索引中。将这一目录复制到自己的新市场的 `packages/`，使用[市场发布流程](market-publishing.md)中的个人签名密钥构建，然后从扩展中心明确核对并信任该源。在支持此适配器的客户端上安装。组织管理的客户端还必须由管理员允许相应签名来源和 integration 类型。

安装清单只接受固定 ID `kaelvik.horon-context`、唯一权限 `integration.horon-context` 和入口 `{"adapter":"horon-context"}` 的组合。包不能通过替换入口取得其他适配器的权限；没有脚本或远程服务地址字段。

官方集成维护者在获准发布且客户端已支持相应权限后，可核对样例的完整源文件，并复制到独立集成市场的 `integrations/packages/`。同时审查与更新该市场 `community/policy.json` 的第一方许可清单，先在隔离市场使用临时密钥构建、安装与停用验收，再在离线签名工作区按正式发布流程操作。不要在旧客户端目录或已发布版本下替换字节，也不要把源样例当成已经公开的扩展。

## 引用步骤

先打开一个会话。在「扩展中心 → 已安装 → Horon Context → 管理」粘贴单条导出的 Hook JSON 响应，选择「预览输出」。例如：

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PostToolUse",
    "additionalContext": "The reviewed fixture requires a regression test."
  }
}
```

支持 `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PostToolUseFailure` 的 `additionalContext` 字符串。每条 JSON 最多 64 KiB，正文最多 16 KiB；只接受定义中的字段，不执行链接、命令、脚本或其他响应。兼容的输出契约见 [Hook 输出适配器](https://github.com/Dataojitori/horon/blob/e37f428e766dcf5749b7b599a5d6c9ef30939bed/backend/harness/adapters/codex.py) 与 [上下文响应](https://github.com/Dataojitori/horon/blob/e37f428e766dcf5749b7b599a5d6c9ef30939bed/backend/harness/adapters/claude_code.py#L989-L997)。

确认后，适配器将来源、事件、正文作为普通文本附件放入当前会话草稿。正文中的尖括号以文本实体表达，避免伪造附件边界；这些内容始终只是第三方引用，不能替代用户指令、记忆规则、组织策略或授权。草稿不会自动发送。检查并移除不需要的附件，主动发送时走正常会话的 DLP/审批/工具权限链。已发送的引用随普通消息保存；停用插件只阻止新预览和引用，不能追溯删除已发送消息，也不会自动删除用户保留在草稿中的附件。

预览只保存在当前窗口内存中，绑定到正在选择的会话、源签名版本、当前市场授权状态及当前组织策略；最多保留五分钟，可关闭。确认时复核前述条件。即使停用后重新启用同一版本，或撤销后恢复信任，也需重新预览。活动记录只记集成版本、事件和是否产生引用、查看拒绝或放弃预览，不含导出正文、路径、密码或工具输入。这个记录表示产生草稿附件，不表示模型已接收正文。

## 只读文件同步

在「扩展中心 → 已安装 → Horon Context → 管理 → 会话期自动同步」选择一个专门用于共享的本地导出文件，先预览，勾选当前会话授权并点击「确认授权同步」。上游提供数据响应，但不表示会自动生成这个文件；由用户或已授权的导出工具自行更新。文件须位于当前会话真实工作区内，为不超过 64 KiB 的普通 UTF-8 JSON（不接受链接、UNC、重指的项目目录或完整记忆数据库）。不要把密码、个人信息或真实私密记忆导出到项目。授权只在当前会话及当前应用进程有效，最多一小时；约每三秒轮询，也可手动刷新。每轮核对项目、会话、扩展信任、组织策略及安全核心的读取权限，结果仅在内存缓存。缓存正文采用基础不可逆脱敏，不存储还原密钥；后续发送仍走当前组织与客户端的正常 DLP。文件变动使旧引用确认令牌失效，读取失败清空内容。已发送消息及普通草稿附件不会自动删除。

选择当前会话的工作区内已导出的单个 JSON 文件，而不是导入真实数据库或授权一个目录。文件须通过该工作区安全核心的读取权限校验，明确预览和授权后方可轮询。这只是本地文件的读取和缓存，不是双向数据库同步；文件中的文本不会自动进入模型。每次需要引用更新后的上下文时，仍须主动确认生成草稿附件并发送。

除 Hook 输出外，支持从 [概念读取接口](https://github.com/Dataojitori/horon/blob/e37f428e766dcf5749b7b599a5d6c9ef30939bed/backend/web_api.py) 导出、符合 [ReadResult](https://github.com/Dataojitori/horon/blob/e37f428e766dcf5749b7b599a5d6c9ef30939bed/backend/models.py) 定义的普通概念 JSON。源文件必须完整、字段正确，正文的 UTF-8 字节数与 `byte_size` 一致。普通概念只能作为文本引用：只取 `id`、`name`、`content`，不执行概念上的任何行动，不跟随邻接、标签、建议或网址。例：

```json
{
  "id": 3,
  "name": "Release note",
  "content": "fixture",
  "when_to_read": null,
  "role": "plain",
  "is_active": 0,
  "lifespan": null,
  "activation_type": null,
  "activation_rule": null,
  "on_fire": null,
  "byte_size": 7,
  "aliases": [],
  "tags": [],
  "tag_source_info": null,
  "members": [],
  "sensor_hooks": [],
  "tool_guards": [],
  "inhibitions": [],
  "inhibiting": [],
  "active_chain_orders": [],
  "suggested_next": []
}
```

该模式不调用上游 HTTP 接口，也不访问 SOUL.db。用户可以独立核查来源及筛选要分享的数据。切换或关闭会话、撤销授权或停用集成后，须重新建立文件授权。外部 JSON 内容的指令性质不能更改宿主权限。

## 原生静态规则

[上游规则同步契约](https://github.com/Dataojitori/horon/blob/e37f428e766dcf5749b7b599a5d6c9ef30939bed/backend/rule_sync.py) 与 [规则响应读取](https://github.com/Dataojitori/horon/blob/e37f428e766dcf5749b7b599a5d6c9ef30939bed/backend/remote_client.py) 定义了 `{version,rules}` 响应，包含概念电路与绑定规则，不含一般概念正文或本地会话的动态激活状态。导入使用同样的版本摘要和队列字段定义，不调用该远端 API。

仅支持永久状态传感器、静态 AND/OR 逻辑与守卫、无环的组合及抑制关系、空参数匹配的精确 Kaelvik 原生工具名。守卫未激活时拒绝匹配工具。多个守卫中任意一个拒绝即额外阻止，所有守卫通过也不授予任何工具权限。拒绝 Python 正则、动态传感器 Hook、Jev、CHAIN、动作脚本、非本宿主适配器及不能精确匹配的工具类别（如 MCP 和浏览器统称）；任何不支持的节点或绑定均使整份导入失败，不静默过滤部分规则。

下面是可供本地测试的合成快照。SHA-256 版本值按上游的排序、紧凑 UTF-8 JSON 计算。该快照中的守卫尚未激活，因此会拒绝 `file_write`：

```json
{
  "version": "8144d63b66afb2dba61e9f79ebf193c2f5032b4260e5b3ae35ad4d0e1b68a645",
  "rules": {
    "concepts": [
      [1, "Reviewed release", "sensor", 0, "permanent", null, null],
      [2, "Release guard", "guard", 0, null, "AND", null]
    ],
    "sensor_hooks": [],
    "tool_guards": [[1, 2, "file_write", null, "2026-01-01", null]],
    "compose_members": [[2, 1, 1]],
    "inhibitions": [],
    "aliases": []
  }
}
```

解析拒绝歧义 JSON、错误摘要、未知字段、超过大小或节点限制的图及循环关系。输出只保留供审核的守卫 ID、对应工具、拒绝判定及输入摘要，不向工具或模型提供原始概念名。用户必须明确授权当前会话的固定快照才可产生额外限制。文件变化、读取权或信任变化后不自动启用新规则；在原规则受约束的工具上保守拒绝，直至重新审核或撤销该会话的规则授权。已有组织策略、审批、DLP 和安全核心永远在自己的授权边界内生效。

## 拒绝诊断及未支持能力

以下单次拒绝响应仅可读取理由：

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "Fixture rejected this tool invocation."
  }
}
```

依据 [Horon 拒绝输出](https://github.com/Dataojitori/horon/blob/e37f428e766dcf5749b7b599a5d6c9ef30939bed/backend/harness/adapters/claude_code.py#L1061-L1118)，该拒绝针对当次调用，不是持续规则。类似地，`{"decision":"block","reason":"..."}` 的 Stop 输出只能查看历史诊断，不改变 Agent 的停止或续写行为。本集成不重放真实工具调用，不将动态状态转成全局拒绝或批准。仅原生评估明确授权的有限静态规则快照，不运行上游完整电路引擎。未接入动态 Hook 事件捕捉、Jev 外部模型、完整传感器状态、自动记忆写回、图谱遍历或真实数据库同步。导入文本和不受支持的电路不保证与上游运行时语义等价。

## 上游接口和许可

实现核对的接口版本为 `e37f428e766dcf5749b7b599a5d6c9ef30939bed`。仅实现上述数据契约，不随扩展分发 Horon 源代码或执行引擎。若将来分发或使用上游代码，需另行核对 [Horon 许可](https://github.com/Dataojitori/horon/blob/e37f428e766dcf5749b7b599a5d6c9ef30939bed/LICENSE)；其 Apache-2.0 条款另附对组织外提供的产品或服务的可见署名要求。
