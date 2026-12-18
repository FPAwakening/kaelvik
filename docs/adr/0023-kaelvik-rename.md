# ADR 0023：统一更名为 Kaelvik 与迁移兼容

## 状态

已接受（2026-12-03）

## 背景

产品早期同时使用中文名"方圆"和英文名"Cirqua"。随着扩展市场、CLI 和控制面逐渐成形，双名称让包名、环境变量、数据目录、文档和对外沟通持续分裂。产品统一命名为 **Kaelvik**；中文语境也直接使用 Kaelvik，不再把"方圆"作为产品名。

## 决定

### 1. 新标识面统一使用 `kaelvik`

- npm 包：`@kaelvik/*`；CLI 命令与安全核心：`kaelvik` / `kaelvik-core`。
- 环境变量统一使用 `KAELVIK_*`。
- 用户目录：`~/.kaelvik`；项目扩展与记忆：`.kaelvik/`；控制面数据：`.kaelvik-server/`。
- HTTP 迁移头使用 `x-kaelvik-*`；浏览器会话 cookie 为 `kaelvik_session`。
- 品牌标识采用"边界 + 核心"的企业级 AI 方向，见 ADR 0003 与 `assets/brand/`。

### 2. 迁移期保留旧部署可读性

更名不是立即切断现有安装。新旧名称同时出现时新名称优先；旧名称只作为迁移别名：

- `CIRQUA_*` 环境变量映射到对应的 `KAELVIK_*`；CLI 同时保留 `cirqua` 命令别名。
- `~/.cirqua` 首次迁移为 `~/.kaelvik`；无法迁移时仍可读。
- 项目继续读取 `.cirqua/skills|commands|agents` 与 `.cirqua/AGENTS.md`；新写入进入 `.kaelvik/`。
- 存在 `.cirqua-server/` 的控制面继续使用该目录，避免嵌入式数据、更新包和签名键丢失。
- 控制面同时接受 `x-cirqua-project`、`x-cirqua-request` 与 `cirqua_session`，客户端在迁移期同时发送新旧项目头。
- 扩展 manifest 接受 `engines.cirqua` 并规范化成 `engines.kaelvik`。
- 开发 checkout 找不到 `kaelvik-core` 时回退到旧的 `cirqua-core` 构建产物。
- Electron 的 `appId` 是操作系统安装/升级身份而不是品牌文案，继续固定为 `dev.cirqua.desktop`；否则 Windows/macOS 会把升级当成另一个应用并行安装。

这些兼容层是迁移桥，不是长期双品牌：新文档、新配置和新部署只写 Kaelvik。

## 后果

- 包名、二进制名和数据目录变化会影响打包、更新源、脚本、市场扩展和文档，必须在同一次更名提交中完成并整体验证。
- GitHub 仓库名属于外部迁移步骤；代码不依赖仓库名本身，但克隆地址、文档链接和发布流程需要随平台改名后更新。
- 旧 cookie/header/env 兼容只保证迁移期可用，不承诺永久保留；未来主版本可以按新的 ADR 移除。
