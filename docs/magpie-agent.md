# 在 Magpie 中管理 Kaelvik 桌面端

1. 在 Kaelvik 的扩展中心安装并启用 Magpie 集成，打开「配置」。若已连接整个资源库，先断开。
2. 勾选「由 Magpie 管理 Kaelvik」，核对本机网关端口。面板显示安装 Agent 插件的命令，其中的文件来自 Kaelvik 安装目录。源码运行时文件在 `apps/desktop/magpie/kaelvik.agent.js`。如需让 Magpie 识别新安装，先点一次「授权并同步」创建受管目录。
3. 在本机终端运行面板中的命令。在 Magpie 的 Agents 中为 Kaelvik 选模型，在 Library 中指定要分给 Kaelvik 的技能、指令和 MCP 服务。使用 MCP 时打开 Magpie 的 MCP Router。
4. 回到 Kaelvik，分别勾选允许使用的资源，点「授权并同步」。新会话和下一次发送会读取分配结果。本模式不会导入整个资源库，也不会向个人备用模型转发失败的请求。不同分配不能让一条在途请求改用新模型。
5. 「断开」恢复个人模型。手动停用受管集成也会断开；不会删除 Magpie 写入的文件。如需撤回这些文件中的分配，到 Magpie 的 Agents 和 Library 操作。

带凭据的配置仅由主进程从 `~/.kaelvik/magpie-agent/credentials/` 读取。网关必须使用经确认端口的 `127.0.0.1`。只接受分配给 Kaelvik 的 `/mcp/magpie/hub/kaelvik`；不启动 MCP 配置中指定的程序，也不连接自定义服务器。专属路由不可用时，不会退回全库路由。组织签名策略生效时不使用此个人受管配置。

每个技能只加载 `SKILL.md`；支持独立副本或直接指向 Magpie 标准技能库的文件夹链接。技能内的脚本、资源包、Hooks 和子代理不会自动导入。集成不执行 Agent 插件文件：它由 Magpie 安装和加载。
