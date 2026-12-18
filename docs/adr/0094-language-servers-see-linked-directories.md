# 0094. 语言服务器看见链接目录

## 状态

已接受。补齐 ADR 0091/0092 之后链接目录的最后一块读取面。

## 背景

0091 让文件工具到达链接目录，0092 让命令能写它们并把改动报出来；语言服务器仍只以主根为 `rootUri`/`workspaceFolders`，`go_to_definition`、`hover`、`rename_symbol` 对链接目录里的文件要么答不出、要么在别的项目上下文里硬答。链接目录本就是"另一个项目"（前端仓、共享契约仓），模型跨项目引用时需要 LSP 正常工作。

## 决定

1. **一个服务器进程，多个 workspace folder**。`Client::start` 时 `workspaceFolders` 列出主根 + 全部链接根；`rootUri`/`rootPath` 仍是主根。支持多 folder 的服务器（rust-analyzer、typescript-language-server、gopls、pyright）能原生回答链接目录里的文件，甚至跨根跳转。
2. **Manager 持有根清单**。`Manager::set_roots` 在 `Server::new` 用 `workspace.roots()` 注入；`ensure` 在没有注入时退回 `[root]`，测试与独立 worktree 的核心行为不变。槽位仍按语言键控，不因为多根多开进程。
3. **`workspace/workspaceFolders` 请求如实回答**——不再硬编码单个 "workspace" 项。
4. 不支持多 folder 的服务器对链接目录的 URI 可能仍答不出——优雅降级为服务器自身报错，不假装支持。

## 没有做的

- **git_submit 到达链接目录**：不做。提交的对象是项目的仓库；链接目录是它自己的仓库，由它自己的会话去提交。
- 命令在链接目录的改动**可追踪但仍不可撤销**（0092 已写明）。
- 为每个根各起一个服务器进程：没有需要；将来如确有冲突再按 `(language, root)` 分槽。

## 验证

- `folder_list` 的 URI/name 结构有单测；Rust 全量、clippy 跨三平台干净。
- e2e 无真实语言服务器可用，跨根回答的行为以首个真实宿主为准。

## 影响

- `Client` 多存一份 `roots`；`wire::folder_list` 是唯一的组装点。
- 提示词改口：语言服务器把链接目录当额外 workspace folder。
