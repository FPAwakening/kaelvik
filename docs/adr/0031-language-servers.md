# ADR 0031：语言服务（LSP）接入

日期：2026-12-04
状态：接受

## 背景

`symbol_search`/`repo_outline`（ADR 0019）用正则提取声明，能回答"大概在哪定义"，但回答不了"这个调用到底指向哪个重载""谁引用了它""这个变量是什么类型""改完以后编译器怎么看"。这些问题编辑器早已用语言服务（LSP）解决：typescript-language-server、pyright、rust-analyzer、gopls、jdtls 都是成熟、离线、确定性的。让 agent 直接用上它们，比让模型猜或反复 grep 更准、更省轮次。

## 决策

### 放在安全核心里

语言服务是**一个会执行的程序**，按项目内容运行构建脚本（rust-analyzer 跑 `cargo metadata`/build script，gopls 跑 `go list`），因此和 `shell_run` 同等对待，实现放在 Rust 核心（`crates/core/src/lsp.rs`）而不是 host：

1. **同样的沙箱**：服务进程经 `shell::Piped` 启动，走和命令完全相同的限制路径（Linux landlock + 命名空间、Windows MXC 或低完整性作业对象、macOS seatbelt），网络走同一个代理。
2. **同样的策略判定**：首次为某语言启动服务时，依次判定角色（reader 拒绝）、`Subject::Tool(工具名)` 与 `Subject::Tool("lsp")` 规则、`Subject::Command(启动命令)` 规则，未被拒绝则**像命令一样请人确认**一次（审批卡片上显示完整命令与"在沙箱里运行"）。同一会话核心内此后的调用、空闲回收后重启、崩溃后重启都不再询问。
3. **命令只来自默认值或本机设置**，项目里的任何文件都不能指定；解析出的程序若位于工作区内（agent 可能刚写进去）直接拒绝启动。
4. **结果过滤**：落在受保护路径或规则隐藏路径里的位置不显示（只报"另有 N 处不显示"），工作区外的位置（标准库、依赖）只给路径不给内容。
5. **审计**：启动、停止、崩溃、重启都以工具 `lsp` 记入审计链。

### 工具

五个只读工具，属于 `READING`（核心自实现的只看工具），plan 模式可用；但它们可能弹出启动确认，所以**不进**桌面端 `LOOKING` 并行集合，也**不给**调查子代理（子代理不能弹审批）。reader 角色因为不能运行命令，看不到它们。

| 工具                | LSP 请求                                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `go_to_definition`  | `textDocument/definition`（停在 import 时再追一次 implementation / 从 import 处再问一次） |
| `find_references`   | `textDocument/references`                                                                 |
| `hover`             | `textDocument/hover`（类型与文档）                                                        |
| `workspace_symbols` | `workspace/symbol`                                                                        |
| `diagnostics`       | `textDocument/publishDiagnostics`（单文件，或所有已打开文件）                             |

位置参数用 `path` + `line`（1 起）+ `symbol` 或 `column`（字符计，内部转 UTF-16）；只给 `symbol` 时优先取代码行而非注释行。

### 生命周期

- 每个会话核心每种语言至多一个服务进程，按需启动、复用；根据扩展名、`language` 参数、已在运行的服务、项目根标记文件（`tsconfig.json`/`pyproject.toml`/`Cargo.toml`/`go.mod`/`pom.xml` 等）判断语言。
- 空闲（默认 600 秒）由后台线程回收；崩溃后下次使用时自动重启，10 分钟内崩溃 3 次则停用，直到设置改变。
- 最多同时打开 64 个文档，超出按最久未用关闭。

### 改文件后附带新引入的诊断

`file_edit`/`file_write` 前对该文件取一次诊断基线，成功后同步给服务、等待新诊断（默认最多 4 秒；服务带 `version` 时只认新版本的结果；不带时若结果没变再多等一会儿），把**这次改动新引入的**错误和警告附在工具结果后（按严重度+消息+代码比较，与行号无关，代码挪动不算新问题），并附上其他已打开文件里新出现的错误。只对本会话已经确认启动过的语言生效，从不为此启动服务。可在设置里关闭。

### 兼容性要点（在真实服务上踩出来的）

- `initialize` 发 `processId: null`：沙箱 PID 命名空间里我们的 pid 对服务不可见，pyright 会因此退出。
- 不声明 `workspace.workspaceFolders` 能力，`experimental.serverStatusNotification` 只发给 rust-analyzer，否则 pyright 挂起。
- 先 `didOpen` 再等待就绪：tsserver 在第一次打开文件时才开始加载项目。
- typescript-language-server 关掉语法服务器（`tsserver.useSyntaxServer: "never"`），否则项目加载期间它用语法服务器回答，定义停在 import 上。

### 配置

核心 RPC：`lsp.configure`（整体替换）、`lsp.status`。桌面端设置保存在 `<userData>/language-servers.json`；命令行 Agent 读同样格式的 `~/.kaelvik/language-servers.json`（`KAELVIK_HOME` 可改位置），并用环境变量 `KAELVIK_LSP=off` 整体关闭，在核心启动时和保存时下发给所有核心；设置页"工具 → 语言服务"显示每种语言的状态（运行中/正在索引/空闲/已安装/未安装/崩溃/已停用/已关闭）、程序路径和最近错误，可整体关闭、关闭"改后诊断"、按语言改命令或停用。

```json
{
  "enabled": true,
  "diagnosticsOnEdit": true,
  "diagnosticsWaitMs": 4000,
  "idleSeconds": 600,
  "servers": [
    { "language": "python", "command": "basedpyright-langserver --stdio" },
    { "language": "java", "enabled": false },
    { "language": "cpp", "command": "clangd", "extensions": ["c", "h", "cpp"] }
  ]
}
```

默认命令（按顺序找第一个在 PATH 里的）：TypeScript/JavaScript `typescript-language-server --stdio`；Python `pyright-langserver --stdio`、`basedpyright-langserver --stdio`、`pylsp`；Rust `rust-analyzer`；Go `gopls`；Java `jdtls`。

## 边界

- 服务需要用户自己安装并放在 PATH 里；没装时工具返回安装提示并建议改用 `symbol_search`/`file_search`，不报错中断。
- jdtls 未在 CI/开发机上实测；Windows 上 MXC 容器的 stdin 管道未实测（作业对象路径与 Linux 同构）。
- 服务的 `workspace/applyEdit` 一律拒绝：改文件只能走 `file_edit`，保证审批、快照与审计。
- 语义搜索、可写子代理、自动验证闭环是独立的工作，不在本 ADR 范围。
