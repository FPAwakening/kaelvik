# ADR 0089：崩溃上报（默认关）

日期：2026-12-08
状态：接受

## 背景

应用崩了开发者一无所知：没有遥测、没有崩溃通道，只能等用户口述。设计评审列为 P3-⑩，硬约束是**默认关闭**——一个企业内网工具不能往任何外网端点发东西。

## 决策

1. **采集始终开、上传可关**：`crashReporter.start` 在 `settings.load()` 之后、建窗之前调用，转储写在系统的崩溃目录；`uploadToServer` 才是闸门，由 `crashReporter.setUploadToServer` 运行时切换——关的时候崩溃一样落本地，只是哪里也不去。
2. **上传需要两个条件同时成立**：`settings.crash.enabled === true` **且** `crash.url` 是合法 http(s) 地址（`settings.crashUploads`）。默认两者皆无 → 永不联网。设置页开启时 URL 为空会被拒绝（`main.set.crashUrl`），不允许"开了但没处发"的假状态。
3. **端点由人或组织给**：可以指向任何 Breakpad/Sentry 兼容收集器，包括组织自建的内网地址——这正是内网部署要的形态。端点在 `crashReporter.start` 一次定型，改动走既有 `restartNeeded` 提示（与控制面地址同机制）。
4. **CLI 不做**：Node 进程崩溃以退出码呈现，runner 任务生命周期由控制面管；没有 Electron 的 crashReporter 这层。

## 没有做的

- 控制面侧收崩溃的端点（`POST /v1/crash-reports`）：等有组织真要时再做——任何兼容收集器都能接，不绑死自家服务。
- 崩溃内容审查/脱敏：minidump 可能含内存片段；告诉用户的方式是设置页如实写明"上传到该端点"，不做自动过滤——默认关使这不是默认风险。
- 渲染进程 JS 异常上报：那是另一类（不崩溃的应用错误），需要时另立机制。

## 影响

- `Settings.crash`、`SettingsView.crash`、设置页"自动化"组新块（开关+端点输入）；`restartNeeded` 复用。
- 每次保存设置后 `applyCrashUploads` 让开关即时生效；只有端点变化要重启。
