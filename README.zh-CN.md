# Kaelvik

<p align="center"><img src="assets/brand/logo-horizontal.svg" alt="Kaelvik" width="400"></p>

<p align="center">
  <a href="https://github.com/FPAwakening/kaelvik/actions/workflows/ci.yml"><img src="https://github.com/FPAwakening/kaelvik/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg" alt="License: AGPL-3.0"></a>
</p>

> 面向企业内网的 AI Agent 桌面工作台

Kaelvik 是一个私有化部署的 Agent 桌面平台：开发者在桌面端用 Agent 完成编码与日常工作，企业通过内网控制面统一管理身份、权限、规范、SOP、模型出口与审计。

[English](README.md)

![Kaelvik 执行命令前先向你确认](assets/screenshots/poster-zh.svg)

## 文档

| 文档                                        | 内容                                                                   |
| ------------------------------------------- | ---------------------------------------------------------------------- |
| [需求设计](docs/01-requirements.md)         | 定位、角色、场景、功能与非功能需求、版本范围、验收标准                 |
| [架构设计](docs/02-architecture.md)         | 总体架构、技术选型、客户端与控制面、权限与安全、数据模型、部署、里程碑 |
| [开发执行方案](docs/03-development-plan.md) | 工程规范、环境、技术验证、工作包与任务、测试与发布、完成标准           |
| [决策记录](docs/adr/)                       | 已采纳的架构决定（Git 平台、沙箱、Runner、回放等）                     |
| [发布就绪清单](docs/release-readiness.md)   | 对外发布前仍需关闭的事项                                               |

需求、架构和开发方案最初是 2026-11 的设计草案，其中一部分已经实现，一部分已经改了方案。以本文、`AGENTS.md` 和各 ADR 为准；三份草案里与实现不一致的地方，以实现为准。

## 许可证

AGPL-3.0，见 [LICENSE](LICENSE)。

## 当前可以运行的部分

![会话完成与改动面板](assets/screenshots/features-zh.svg)

- 自研 Agent 引擎（`packages/engine`）：对话循环、模型客户端与工具协议。
- 安全核心（`crates/core`）：工作区路径限制、加密会话存储、审计日志、提交前凭证扫描；macOS、Windows、Linux 都有命令隔离，能力按平台不同，由 `network.state` 和确认卡片如实报告，见下方「命令沙箱」。
- 桌面端（`apps/desktop`）：多项目工作台、会话与独立工作区、权限确认、命令面板、[扩展中心与 Magpie 接入](docs/market-publishing.md#扩展中心与-magpie)、离线更新。
- 命令行 Agent（`apps/cli`）：与桌面端共用引擎、工具和安全核心，可登录控制面。
- 控制面（`apps/server`）与管理后台：GitHub / 通用 OIDC 登录、设备登记与绑定、签名策略包、项目角色、提交审批、模型网关、哈希链审计、控制面 Runner、飞书 / 企业微信 / 钉钉交互式审批。
- Git 集成：GitHub App、GitLab 项目令牌、Gitea 短时任务令牌三条提交审核路径（Gitea 见 [ADR 0020](docs/adr/0020-gitea-code-host.md)）。可选的 PR/MR 自动审查见 [ADR 0011](docs/adr/0011-automatic-pull-request-review.md)。

文档中的性能与容量数字仍是待校准的设计目标，不是实测结果。

## 子 Agent

子 Agent 分两种：只读调查用的 `explore` 始终可用；桌面端还有可写子 Agent（`delegate`），每个在自己的 git worktree 里改文件、跑命令，权限、审批、沙箱与当前会话一致，审计里标明是哪个子 Agent，完成后返回改动摘要，由主 Agent 或你选择合并（冲突时只报告、不覆盖）或丢弃。可同时运行多个，上限在设置页配置（默认 3，最多 8）。每个子 Agent 做完会在自己的 worktree 里按同样的设置自动验证，失败先交回它自己修，验证结论随报告交给主 Agent 并显示在子 Agent 面板上。CLI 和无人值守任务也能用（`--subagents N`、`KAELVIK_RUNNER_SUBAGENTS`），具名专家在 front matter 里写 `writable: true` 就以同样方式可写。设计说明见 [ADR 0028](docs/adr/0028-writable-subagents.md) 和 [ADR 0065](docs/adr/0065-subagent-depth.md)。

## 命令沙箱

命令默认需要你确认。安全核心会报告这台机器实际达到的约束：`network.state` 为 `enforced`（命令没有其它出网路径）、`advisory`（只设置了代理环境变量，不遵守的程序拦不住）或 `open`（策略不限制网络）。确认卡片会同时写明写入范围和联网情况。下面按平台如实说明，没有「已经完全隔离」这回事。

| 平台    | 已经限制的                                                                                                                                                                                                          | 没有限制的，或只在特定条件下成立的                                                                                                                                                                                                                                                                                          |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux   | 探测通过时，命令进入独立的用户 / 网络命名空间，出网只能走本机白名单代理；Landlock 只允许写入项目目录、临时目录和包缓存；seccomp 封掉用路径型 Unix socket 绕过策略的途径。                                           | 探测失败时（例如发行版禁止非特权 user namespace）网络可能只是 advisory。Landlock 不限制 chmod / chown 等元数据，也不限制读取项目外的普通文件（家目录下的凭证路径另外拒绝写入）。实现见 [ADR 0008](docs/adr/0008-linux-network-namespace-landlock.md)。                                                                      |
| macOS   | 通过 `sandbox-exec`（seatbelt）：只能写入项目目录、临时目录和常见包缓存；家目录下的凭证路径禁止读取。网络策略受限且探测通过时，出网只能走本机（代理所在的 localhost）。                                             | 没有 `sandbox-exec`，或探测失败时，对应的写入或网络约束不会生效，命令以当前用户权限运行；此时 `network.state` 和确认卡片会反映为未强制。                                                                                                                                                                                    |
| Windows | 主机支持 MXC ProcessContainer 时：出网只能走本机白名单代理（放行 `127.0.0.0/8`）；工作区可写，固定盘其它位置只读。探测失败时回退到低完整性令牌等原有写入约束，网络为 advisory。文件编辑由受信任的核心在沙箱外执行。 | 不支持 ProcessContainer 的主机上，忽略代理设置的程序可以出网。可移动盘、映射盘、UNC 不会被标成整盘只读。Git for Windows 自带的 `sh.exe` 无法在沙箱内启动（本地路径 remote、hooks 会失败；HTTPS remote 不受影响）。IPv6 的 `::1` 不能按当前规则放行。实现见 [ADR 0007](docs/adr/0007-windows-process-container-network.md)。 |

MCP stdio 服务由安全核心启动并持有，和命令一样受工作区、进程树、生命周期与网络代理约束（ADR 0048）；远程 HTTP MCP 没有本地进程。无论哪种，每次调用都会询问，确认卡片会写明这一点。

语言服务（LSP，用于跳转定义、查找引用、类型信息、工作区符号和诊断）也是程序：它们和命令在同一个沙箱里运行，每种语言在一个会话里第一次启动时请你确认，启动命令只能在本机设置里改，项目文件不能指定。需要自己安装并放进 PATH，例如 `npm i -g typescript-language-server typescript pyright`、`rustup component add rust-analyzer`、`go install golang.org/x/tools/gopls@latest`。见 [ADR 0031](docs/adr/0031-language-servers.md)。

## 运行

需要 Node.js 22.19+、pnpm、Rust 稳定版。把 `.env.example` 复制为 `.env` 并填入模型接口，然后：

```bash
pnpm install
pnpm dev
```

构建、测试和架构红线见 [AGENTS.md](AGENTS.md)。控制面与 Git 平台的环境变量说明在 `.env.example`。

## 社区

[LINUX DO](https://linux.do/)
