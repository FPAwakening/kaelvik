# CI 说明（GitHub Actions）

workflow 文件：`.github/workflows/ci.yml`。

## 1. 现在 CI 为什么 1–2 秒就失败

最近十几次 main 推送，Actions 里几乎所有任务都带着这条原文：

> The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings

意思是任务根本没启动：账号最近付款失败，或者消费上限需要调高。这不是代码问题，改代码解决不了。

FPAwakening 是个人账号（User，不是组织），账单在 **https://github.com/settings/billing** 处理。要用 **FPAwakening 账号登录**才能看到它的账单。

需要做的：

1. 打开 https://github.com/settings/billing ，看 **Payment information**：付款方式是否失效、有没有欠款。
2. 看 **Budgets and alerts**（以前叫 Spending limits）：私有仓库的 Actions 分钟数超出免费额度后，如果预算是 0 美元，就会停掉。把预算调高，或者确认已付清欠款。
3. 私有仓库用量：https://github.com/settings/billing/usage 可以看到 Actions 用了多少分钟。

另外，macOS 任务有时还有一条：

> The job was not acquired by Runner of type hosted even after multiple attempts

这是 GitHub 的 macOS arm64 机器排队排不上，和账单无关。把打包任务改成只在打 tag 时跑，能减少碰到这种情况的次数。

## 2. 这次为省分钟数做的调整

| 调整                                                            | 作用                                                                              |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `concurrency`：同一个 PR 有新推送时取消旧的运行                 | 旧运行的结果已经没用了，不再白白消耗分钟数。main 的推送不取消，每次推送都留下结果 |
| `paths-ignore`：只改 `**/*.md`、`docs/**`、`design/**` 时不触发 | 纯文档改动不跑 CI                                                                 |
| `package`（三平台安装包）只在 `v*` tag 或手动勾选时跑           | 打包最耗时，macOS 按 10 倍计费                                                    |
| `Swatinem/rust-cache` 缓存 cargo registry 和编译产物            | 缩短 Rust 编译时间                                                                |
| `setup-node` 的 `cache: pnpm`（原来就有）                       | 缩短依赖安装时间                                                                  |
| 每个任务加 `timeout-minutes`                                    | 卡住或排队的任务不会一直占着分钟数（默认上限 6 小时）                             |

手动构建安装包：仓库 **Actions** 页 → 左侧 **ci** → **Run workflow** → 勾选「同时构建三平台安装包」。

## 3. 签名密钥与发布门的加固

- 签名密钥（`CSC_LINK`/`CSC_KEY_PASSWORD`/`APPLE_*`）从 job 级环境收窄到 package 任务的签名步骤单独注入——其余步骤（含第三方 action）的环境里没有私钥。
- `release` 任务从只依赖 `package` 改为依赖全部测试任务（typescript / rust / desktop-e2e / supply-chain / secret-scan）加 `package`：任何一道测试红了，tag 不会产出 Release。
- package 任务新增成品冒烟：Windows/macOS 打出安装包后直接用 `KAELVIK_E2E_APP` 对未签名成品跑 `stalled` 端到端用例——打包回归在 CI 里发生，不靠手工。

## 4. 用自托管 runner（可选）

账单恢复之前，或者想省托管分钟数，可以把 CI 放到自己的机器上跑。自托管 runner 不消耗 GitHub 的 Actions 分钟数。

默认仍然用 GitHub 托管的 runner。只有设置了下面的仓库变量，才会切换：

| 仓库变量            | 作用                                                                                     | 示例值（JSON）              |
| ------------------- | ---------------------------------------------------------------------------------------- | --------------------------- |
| `CI_RUNNER_LINUX`   | Linux 任务（typescript、supply-chain、secret-scan、desktop-e2e、rust/package 的 ubuntu） | `["self-hosted","linux"]`   |
| `CI_RUNNER_WINDOWS` | rust/package 的 windows                                                                  | `["self-hosted","windows"]` |
| `CI_RUNNER_MACOS`   | rust/package 的 macos                                                                    | `["self-hosted","macos"]`   |

设置位置：仓库 **Settings → Secrets and variables → Actions → Variables → New repository variable**。
值必须是合法 JSON：单个标签要带引号，写成 `"self-hosted"`；多个标签写成数组。某个平台没设变量，就继续用托管 runner。
要恢复托管，删掉变量即可。

### 注册 Linux 自托管 runner

1. 仓库 **Settings → Actions → Runners → New self-hosted runner**，选 Linux x64。页面会给出带一次性 token 的命令，照着执行：

   ```bash
   mkdir actions-runner && cd actions-runner
   curl -o actions-runner-linux-x64.tar.gz -L https://github.com/actions/runner/releases/download/vX.Y.Z/actions-runner-linux-x64-VERSION.tar.gz
   tar xzf ./actions-runner-linux-x64.tar.gz
   ./config.sh --url https://github.com/FPAwakening/kaelvik --token <页面给出的 token> --labels self-hosted,linux
   sudo ./svc.sh install && sudo ./svc.sh start   # 装成系统服务，开机自启
   ```
2. 机器上要装好：git、curl、Node 22、pnpm 12（`corepack enable`）、Rust stable（含 rustfmt、clippy），以及 desktop-e2e 需要的 Electron 依赖库和 `xvfb`。
3. typescript 和 desktop-e2e 里有 `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`。runner 用户需要免密 sudo，否则这一步会失败。只在一次性的机器上这样做。

### 注册 Windows 自托管 runner

1. 同样在 **Settings → Actions → Runners → New self-hosted runner** 选 Windows x64，在 PowerShell 里按页面命令执行：

   ```powershell
   mkdir actions-runner; cd actions-runner
   Invoke-WebRequest -Uri https://github.com/actions/runner/releases/download/vX.Y.Z/actions-runner-win-x64-VERSION.zip -OutFile actions-runner-win-x64.zip
   Add-Type -AssemblyName System.IO.Compression.FileSystem
   [System.IO.Compression.ZipFile]::ExtractToDirectory("$PWD/actions-runner-win-x64.zip", "$PWD")
   ./config.cmd --url https://github.com/FPAwakening/kaelvik --token <页面给出的 token> --labels self-hosted,windows
   ./svc.cmd install; ./svc.cmd start
   ```
2. 装好 Git for Windows、Node 22、pnpm、Rust（MSVC 工具链 + Visual Studio Build Tools）。
3. 只做 Windows 的 rust 任务时，设 `CI_RUNNER_WINDOWS` 为 `["self-hosted","windows"]`。

### 安全提示

- 自托管 runner 会执行仓库里的 workflow 代码。私有仓库也只给可信的人写权限，不要把 runner 装在存有重要数据的机器上。
- 建议用专门的机器或虚拟机，最好每个任务结束后自动还原（临时 runner：`config.sh --ephemeral`）。

## 5. 本地检查 workflow 和 CI 步骤

```bash
# 语法检查（https://github.com/rhysd/actionlint）
actionlint .github/workflows/ci.yml

# CI 各步骤对应的本地命令
pnpm install --frozen-lockfile
pnpm check          # biome + build + typecheck
pnpm test           # vitest
pnpm build
cargo fmt --all -- --check
cargo clippy --all-targets -- -D warnings
cargo test
xvfb-run -a pnpm e2e
```
