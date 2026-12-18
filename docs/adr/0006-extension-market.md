# 0006 扩展市场：英雄卡拆为扩展，主题、Skill、MCP、SOP 共用一套声明式扩展机制

状态：已采纳　日期：2026-11-30

## 背景

首页的英雄卡（立绘、配色、文案、指针视差）原本内置在桌面端：七张立绘约 600 KB 直接打进渲染进程，所有人都得带着它，组织也没法统一关掉或换掉。后续还想让大家自选主题风格，并分发 Skill、MCP 工具、SOP 流程模板。这些需求有共同点：内容由第三方（官方、组织、个人）提供，需要能浏览、安装、停用、更新、卸载，组织要能管住，并且留痕可审计。

## 决定

1. **扩展是数据，不是代码。** 每种扩展对应桌面端里的一个“扩展点”（`packages/extensions/src/points.ts`）。扩展包只提供声明式内容（JSON、图片、Markdown），由桌面端自己的代码渲染或使用。市场里的东西不会在窗口或主进程里执行。
   - `hero-card`：标题、说明、默认立绘和颜色、立绘图片。渲染代码仍在桌面端（`renderer/src/HeroCard.tsx`，样式在 `styles.css`）；没装时首页显示简洁的欢迎区（`.intro`），装上后与拆分前完全一致。
   - `theme`：只能给已有的设计 token（`THEME_TOKENS`，例如 `--bg`、`--surface`、`--radius-m`、`--font`）和主题色赋值。值逐个校验：只允许颜色、长度、字体名，以及 `var()`、`color-mix()`、`calc()`、`rgb()`、`hsl()`；`url()`、`image()`、`@import`、分号、花括号一律拒绝。
   - `skill`、`mcp`、`sop`：已定义清单字段、权限、入口格式和类型（`SkillContribution`、`McpContribution`、`SopContribution`），市场可以列出、可以安装，但状态显示“即将支持”，暂不启用。启用时要沿用现有规则：MCP 每次调用仍需确认，并在组织策略生效时被替换；SOP 走 `parseProcedures` 的同一套校验。
2. **清单与 JSON Schema。** 每个版本一个 `manifest.json`，结构由 `MANIFEST_SCHEMA`（draft 2020-12）定义，并随市场发布到 `schemas/extension-manifest.v1.json`。主要字段：`id`（`publisher.name`）、`name`、`version`（semver）、`type`、`description`、`author`、`engines.kaelvik`（兼容版本范围）、`permissions`（每种类型只能申请自己的那一项）、`entry`、`files`（每个文件的路径、SHA-256、大小）、`signature`。路径只允许包内的相对路径，不能有 `..`、绝对路径或反斜杠；单个文件不超过 12 MB，整包不超过 48 MB。`name` 与 `description`（以及英雄卡入口里的文案字段）可以是纯字符串，也可以是按语言的映射（键形如 `zh-CN`、`en`），桌面端按界面语言解析显示，纯字符串写法不受影响。skill 的正文则按毗邻文件约定承载多语言：入口 `SKILL.md` 旁的 `SKILL.<语言>.md`（如 `SKILL.en.md`）是该语言的正文，桌面端按界面语言取精确匹配、再取语言前缀匹配，都没有就用入口本身——发布者的原文，不猜用户还可能读哪种语言。
3. **签名与哈希。** `signature` 是 Ed25519 签名，签的是去掉 `signature` 后清单的规范化 JSON（键排序、无多余空白）。`files` 里有每个文件的哈希，所以一个签名就覆盖了整个包。安装时依次检查：市场索引里清单的哈希、清单 schema、签名（密钥必须在该市场源的受信任列表里）、兼容版本、组织策略、每个文件的大小和哈希、入口内容的类型校验；全部通过后才从临时目录原子地移入 `<userData>/extensions/packages/<id>/<version>/`。每次加载时再验一遍签名和所有文件的哈希，安装后在磁盘上被改过的扩展会显示为“校验失败”，不再生效。
4. **市场源可配置，支持多个。** 市场就是一个 `index.json` 加若干扩展包目录，可以放在任何静态文件服务、内网共享（`file://`）或 Git 分支上。来源的优先级：
   - 组织的签名策略里写了 `extensions.sources`：只用这些源，个人的列表不生效（内网镜像就是这么接入的）；
   - 否则先用内置市场，或部署时用环境变量 `KAELVIK_MARKET_SOURCES`（JSON 列表）替换掉内置市场，再加上个人在市场页面里添加的源。
     每个源可以带自己信任的公钥（`keys`，按密钥 id），内置的官方公钥 `kaelvik-official-2026` 对所有源都有效。默认源是独立公开仓库 `kaelvik-market` 的 raw 地址：`https://raw.githubusercontent.com/FPAwakening/kaelvik-market/main/index.json`（实施时主仓尚未开源，raw 文件在私有仓库下不可匿名拉取，市场因此独立成仓；改动只涉及 `OFFICIAL_SOURCE` 一处，验证了设计预期的可挪性）。
5. **组织策略。** 策略增加 `extensions` 字段：`disabled`（关闭市场，已安装的扩展一并停用）、`sources`（替换市场源）、`types`（只允许哪些类型）。控制面用 `parseExtensionPolicy` 校验后发布，签进策略包；安全核心（`crates/core/src/bundle.rs`）验签时再按自己的规则检查一遍，只把认识的字段放进策略摘要；桌面端照摘要执行，并把最近一次验证过的规则存在 `<userData>/extensions/policy.json`，没打开项目时也照样生效。管理后台的“流程”页新增“扩展市场”一节。
6. **审计。** 安装、更新、启用、停用、卸载和被拒绝的安装，都通过安全核心新增的 `extension.record` 写进同一条审计链（工具名 `extension`，目标 `id@version`，决定为 `installed`/`updated`/`enabled`/`disabled`/`uninstalled`/`rejected`），随审计日志一起上报控制面。没有打开项目、核心没在运行时，记录先存在 `<userData>/extensions/audit-pending.jsonl`，下一个核心启动时补交。核心只接受这六种决定，其它一律拒收。
7. **分支与发布。** 功能代码在 `main`（经 `feature/extension-market` 合入）；市场内容放在无共同历史的孤儿分支 `marketplace`：`packages/` 是扩展源文件，`extensions/` 是签好名的发布产物，另有 `index.json`、`schemas/`、`keys/`（只有公钥）。发布用 `scripts/market/publish.mjs`，私钥通过 `KAELVIK_MARKET_KEY` 或 `KAELVIK_MARKET_KEY_FILE` 传入，任何仓库里都不放私钥。`marketplace` 分支的 `.gitattributes` 是 `* -text`，避免换行转换改变文件哈希。

## 理由

- 把执行权留在桌面端，扩展只是数据，安全边界不变：不需要沙箱化第三方脚本，也不会给提示注入或供应链攻击开新口子。
- 签名加逐文件哈希，镜像和传输通道（包括 http 的内网镜像）不必可信，只要密钥可信。
- 市场就是静态文件，组织可以用任何文件服务器做内网镜像，不需要新服务。
- 与现有的策略包、审计链共用通道，管理员不需要学新东西。

## 代价与限制

- 扩展点之外的界面不能扩展；一种新的扩展形态需要桌面端先发版加一个扩展点。
- 默认源指向私有仓库的 raw 地址时，桌面端没有凭据，读不到。要么把 `marketplace` 内容放到公开仓库（如 `kaelvik-marketplace`），要么用组织镜像或 `KAELVIK_MARKET_SOURCES`。
- 没有吊销机制：已安装的扩展在密钥泄露后仍会通过校验，需要换密钥并发版。

## 后续路线

1. 启用 `skill` 扩展点：安装后作为个人 skill 出现在 `limited` 包裹的 skill 工具里，来源标记为“扩展市场”。
2. 启用 `mcp` 扩展点：安装即登记为一个已停用的个人 MCP 服务，由本人在设置页确认启动命令后启用；组织策略生效时照旧被替换。
3. 启用 `sop` 扩展点：作为个人流程模板，或由管理员一键导入组织策略。
4. 吊销列表（`revoked` 写进索引并签名）和密钥轮换；市场索引本身也加签名。
5. 控制面托管市场镜像与审批流（管理员审核后才出现在组织市场里）。
6. 更多主题字段（字号、密度），以及按扩展统计安装量的后台视图。
