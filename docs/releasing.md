# 发布流程

版本号 = 发布的唯一事实来源（`apps/desktop/package.json`，electron-builder 用它给安装包和 `latest.yml` 命名，`app.getVersion()` 运行时同值）。工作区各包同号，由脚本一次改齐。

## 步骤

1. `node scripts/bump-version.mjs <semver>` —— 全部 package.json 的版本同步修改。
2. `pnpm check`、`cargo test`、`pnpm e2e` —— 全绿再继续。
3. 在 `docs/adr/` 或提交信息里写清本次发布的用户可见变化（仓库没有单独 CHANGELOG，ADR 即记录）。
4. `pnpm package` —— 产物在 `apps/desktop/release/`：
   - Windows：`Kaelvik-Setup-<version>.exe` + `latest.yml`（未签名）。
   - 有签名证书时先设 `CSC_LINK`（.pfx 路径或 base64）和 `CSC_KEY_PASSWORD`。
5. 内网离线更新：`node scripts/stage-update.mjs` 把 `latest*.yml`、安装包、`.blockmap` 复制进控制面 `<dataDir>/updates/`；`node scripts/verify-update-feed.mjs` 可在真控制面上验证 feed。已登录的桌面端启动时和每天两次查询、后台下载、退出时安装（`updates.ts`）。更新器只向前走——回滚 = 用更高版本号重发旧 tag，绝不重放旧文件。
6. `git tag v<version>` 标记发布点。

## 规则

- 版本在发布时才升；工作树上的代码不预填下一个版本。
- 跑 `pnpm e2e` 打包后验证安装包本身：`KAELVIK_E2E_APP=<exe> node --test --test-concurrency=1 "apps/desktop/e2e/*.test.mjs"`。
