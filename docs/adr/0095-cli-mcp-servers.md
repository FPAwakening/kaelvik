# 0095. CLI 的 MCP 外部工具服务器

## 状态

已接受。补齐 CLI 与桌面的能力差距。

## 背景

桌面端早已支持 MCP 外部工具服务器（设置页配置、每次调用都问人、本地进程由核心沙箱托管，见 ADR 0082/0090）。CLI 完全没有任何 MCP 入口——同一套 `withMcp` 包装已经存在于 `agent-runtime`，差的只是"服务器清单从哪来"和"问人走哪条路"。

## 决定

1. **配置来源是 `<home>/mcp.json`**，形状与 `hooks.json` 一致：`{ "servers": [{ "name", "command", "args"?, "env"?, "enabled"?, "scope"? }] }`。`command` 可以是一整行（`npx -y @modelcontextprotocol/server-filesystem /tmp`），也可以把 `args` 单列；`scope` 与桌面同义（ADR 0090）。坏条目按位置点名忽略，不阻塞其余。
2. **签署策略下行为与桌面一致**：`policy.mcpServers` 替换个人清单；`identity: "user"` 的远程 connector 通过 `POST /v1/connectors/tokens` 惰性取凭证（`connectorHeaders` 上移到 `agent-runtime` 两端共用）。纯环境变量签发（无登录凭证）时没有 mint，connector 拿不带凭证的会话。
3. **审批复用 CLI 的键盘/RPC 通道**，请求以 `forced: true` 进入——同步修复了 `/auto` 对 `forced` 请求仍会短路自动放行的洞（`rpcApprove` 与终端审批两处）。MCP 调用在任何模式下都必须问人。
4. **审计走核心的 `mcp.record`**，与桌面同一记录面。
5. 服务器在后台启动，失败的只点名不阻塞；`clients()` 每轮返回当前清单，`withMcp` 自己只列 `running` 的。

## 没有做的

- CLI 没有编辑 `mcp.json` 的内置命令——手工编辑文件，与 `hooks.json` 一致。
- 个人服务器没有 `identity: "user"` 概念（那是组织 connector 的机制）。
- 远程服务器不走沙箱（它没有进程可关），桌面同样如此。

## 验证

- `loadMcpServers`/`orgMcpServers` 有单测（解析、禁用、坏条目、scope、connector headers、缺 mint 降级）。
- `connectorHeaders` 的原桌面测试原样迁入 `agent-runtime`。
- 类型检查全绿；真实 MCP 服务器的端到端行为以首个配置者为准。

## 影响

- `apps/desktop/src/main/connector-tokens.ts` 删除，`connectorHeaders`/`ConnectorTokenMint` 现在由 `@kaelvik/agent-runtime` 导出。
- `apps/cli` 新增 `src/mcp.ts`；`index.ts` 的工具链在 `withSubagent` 内层插入 `withMcp`，退出时停止全部客户端。
- `/auto` 与 RPC 模式的 `confined` 短路现在检查 `forced`——任何强制审批的请求不再被自动放行。
