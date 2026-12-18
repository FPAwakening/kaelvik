# 发布就绪清单

对外发布前必须逐项关闭的事项。每项标注当前状态；本文件随每次发布工程进展更新。

## 法律与品牌

- [ ] **商标正式检索**：初检（2026-12，非正式）未发现软件行业冲突；最近似候选 TALVIK（美国申请中）差异显著但共享 "-vik" 后缀。正式发布前须由商标代理人完成 USPTO/EUIPO/**CNIPA** 检索——CNIPA 风险最高，因为产品面向中文企业市场。见 ADR 0003。
- [ ] **域名**：可用性未确认（本机 DNS 环境不可靠），确认后注册主域。
- [ ] **立绘商用条款**：三张英雄卡立绘为图像模型生成，需确认所用服务条款允许商用，并人工复核不与已有角色雷同。

## 签名与分发

- [ ] **Windows 代码签名证书**：未确定。无签名时 Windows 在安装与更新时警告（`CSC_LINK`/`CSC_KEY_PASSWORD` 机制已就绪，CI package 任务已接 secrets：放进仓库 secrets 即生效）。
  - **强制项**：离线更新链路没有独立信任根——`latest*.yml` 的 sha512 与安装包走同一个通道，完整性完全系于①控制面用 https 服务，或②安装包带代码签名（electron-updater 在 Windows 会验签名发布者）。两者都不占时，能劫持到控制台流量的任何人都可以向桌面推恶意「更新」。部署时必须至少满足其一，内网 http + 未签名包的组合不得投产。
- [ ] **macOS 签名与公证**：未确定。macOS 不公证则 Gatekeeper 拦截（`APPLE_ID`/`APPLE_APP_SPECIFIC_PASSWORD`/`APPLE_TEAM_ID` secrets 已接线）。
- [x] **三平台安装包 CI**：`.github/workflows/ci.yml` 已有 ubuntu / windows / macos 的 `package` 任务，产物归档 14 天。只在 `v*` 标签或手动运行时打包，以节省托管分钟数。账号账单问题未解决前，这些任务在 GitHub 上实际仍跑不起来。
- [x] **版本号规则**：`scripts/version.mjs` 统一解析——`v*` tag > `KAELVIK_VERSION` > `git describe` 派生的 `X.Y.Z-dev.N` 预发布；`package.json` 的 `0.0.0` 不再进产物。
- [x] **更新源发布流程**：`v*` tag 触发 CI `release` 任务建 GitHub Release（全部安装包 + `latest*.yml` + blockmap + 自动生成的 notes）；内网更新源用 `node scripts/stage-update.mjs` 把产物拷进 `<dataDir>/updates/`。回滚 = 用更高版本号重打旧 tag 构建（updater 只前进），`scripts/verify-update-feed.mjs` 演练 feed。

## 供应链（CI 已覆盖的部分）

- [x] **许可证扫描**：`scripts/licenses.mjs --check`，610 个依赖全部在白名单内；WTFPL 仅存在于 electron-builder 构建工具链，已记录豁免理由。
- [x] **SBOM**：`scripts/licenses.mjs --sbom`，CycloneDX JSON，CI 归档 30 天。
- [x] **密钥扫描**：gitleaks v8.30.1 固定版本、校验和验证、全历史扫描；`.gitleaks.toml` 仅豁免扫描器自身的合成测试夹具（绑定到 `secrets.rs` 单文件）。
- [x] **依赖漏洞扫描**：`pnpm audit` 门禁 critical；cross-spawn 严重漏洞已通过 override 修复（精确版本豁免 7 天成熟期规则）。
- [ ] **剩余 high 级漏洞**：19 个，全部在 electron-builder 构建期工具链（tar ≥8 需跨大版本、minimatch），不进入运行时产物但污染构建环境供应链。关闭路径：等待 electron-builder 上游更新或评估 override tar 的兼容性（需完整打包验证）。
- [ ] **构建来源证明（provenance/SLSA）**：未做。

## CI 覆盖

- [x] TypeScript check/test/build、Rust fmt/clippy/test 三平台
- [x] **桌面 E2E**（xvfb，2026-12 加入）
- [ ] **OpenAPI/协议破坏性变更检查**：未做。
- [ ] **commit lint / 分支保护验证**：未做。
- [ ] **插件边界验证**：未验证"挂载畸形服务端插件时控制面行为正确"之外的更多失败形态（导出形状错误与签名不符已有测试）。

## 部署文档

- [x] **单机 Compose 部署包**：`deploy/team/`（Dockerfile、Compose、`init.sh`、说明），内嵌数据库加 `/data` 卷；主备形态见 `deploy/ha/`（ADR 0080）。镜像构建在 CI 之外没有例行验证。
- [ ] **离线部署手册**：控制面 + 内网更新源 + 内网市场镜像的完整演练文档。
- [x] **备份与恢复**：`deploy/backup.md`——两种数据库形态各自的备份与恢复步骤、数据目录里丢不起的文件、恢复后审计链与会话的状态。恢复演练尚未在真实部署上做过。

## 伸缩性的已知边界（多副本部署前必读）

架构文档的目标是"控制面无状态、水平扩展"。当前实现有以下单实例语义，多副本部署时行为按副本分裂，部署形态须知晓：

- **登录失败计数在进程内存**（`auth.service.ts` 的 `#failures`）：暴力破解减速按副本各自计数，N 个副本意味着攻击者每个副本都能试到上限。单副本部署（当前唯一受支持的形态）无影响；多副本前须把计数移入数据库或置于接入层限流之后。
- **配额的在途预扣在进程内存**（`llm.service.ts` 的 `#inflight`）：请求在第一次等待之前就把估算用量登记进个人、模型、项目、部门四个池，检查与登记是同一个同步块，所以单副本内并发请求不再能同时看到「未超限」；流结束、客户端断开或出错时释放，实际用量照旧在流末入账。预扣不落库：进程崩溃即清零（不会泄漏额度），多副本则各记各的——N 个副本下并发超额的上界是各副本在途量之和。每分钟频率限制的窗口（`#hits`）同理按副本计。多副本前须把预扣移入数据库或共享存储。

## 已完成但需持续关注的边界

- 设备绑定强制模式（ADR 0024）已实现：开启前管理员须确认自己的设备已验证。
- 审计保留期（ADR 0025）：开启后 verify 语义变为"现存区间一致"，控制台已如实表述。
- runner 冻结后提交（ADR 0018）：GitHub/GitLab/Gitea 适配层逐项全链路用例仍缺。
- **自托管 git host 与网络 allowlist 的联动**：签名策略的 network 节若用 allowlist 模式且未包含组织自托管的 git host（如内网 Gitea），在 Linux 强执行沙箱下 runner 推送会失败。管理员须知：git host 必须同时出现在网络允许列表中。核心现在能认出这种失败：推送期间代理拒绝过的连接会在结果里点名（「never reached the code host: the network policy refused the connection to …」），审计记为 `push blocked by the network policy`，不再提示去 rebase。「推送目标隐式放行」仍未做——那是放宽策略的决定，需要单独设计。
