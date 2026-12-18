# ADR 0029：改完自动验证、失败交回修复

日期：2026-12-04
状态：接受

## 背景

Agent 改完代码就宣布"做完了"，有没有跑测试全看模型自觉。"改完 → 跑测试 → 失败再修"应当是默认闭环。Kaelvik 之前只有 `stop` 钩子：能跑命令，但结果只进审计，不回到模型，也不在沙箱里跑。

## 决策

### 闭环放在 engine，执行放在 host

- `packages/engine` 的 `runAgent` 多一个可选的 `verify: Verifier`。模型一轮回复里**没有工具调用**（它认为做完了）时，engine 调 `verifier.check({ round, results, signal })`，`results` 是上次检查以来的工具结果。engine 自己不跑任何东西，仍然只经 `ModelClient` 和 `ToolGateway` 触达外部。
- 检查结果：`skipped`（没改文件、没开、没有可用命令）→ 照常结束；`passed` → 结束，报告挂在最后一条回复上；`failed` 且没到上限 → 把精简后的失败输出作为一条 `continuation` 用户消息交回模型，运行继续；到上限、命令被拒/没能执行、只有超时 → 停下，`run_end.verification` 带最终报告。
- 交回模型的消息带 `verification`（本轮报告），最后一条回复也带 `verification`；重开会话能复原每一轮。两者都不会发给模型（客户端只映射 content）。

### 命令从哪来

优先级：个人设置里的命令 → 项目 `.kaelvik/verify.json` 的 `commands` → 自动探测：

| 生态         | 受影响范围（默认 `affected`）                                                                                                                              | 整套（`all`）            |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| package.json | 改动所在包的 `typecheck`/`lint` 脚本；`test` 用 vitest 时 `vitest related --run <文件>`，jest 时 `--findRelatedTests`；改了 package.json/tsconfig 则整包跑 | 包的 `test` 脚本         |
| Cargo        | `cargo test -p <改动所在 crate>`                                                                                                                           | `cargo test`             |
| pytest       | 改动的 `test_*.py`，或能对上的 `tests/test_<模块>.py`；对不上就整套                                                                                        | `python -m pytest -q -x` |
| Go           | `go test ./<改动的包>`                                                                                                                                     | `go test ./...`          |
| Makefile     | 以上都没有时 `make test` / `make check`                                                                                                                    | 同左                     |

`{files}` 占位符会替换成改动文件。检查看的是**本次运行改过的所有文件**，不只是最后一次修复改的那个。

### 安全边界

- 验证命令是普通的 `shell_run`，经 `tools.invoke` 走核心：同样的策略判定、沙箱、网络代理、审计记录；另外每条检查的结果用 `verify.record` 记一条 `tool=verify` 的审计（只有命令、结果、轮次、耗时）。
- **预授权**（默认开，可关）只在核心说该命令 _confined_（不能写出工作区）且没有"每次询问"规则时生效——和"本会话内允许"同一门槛。拒绝规则照样拒绝，计划模式、流程步骤不允许命令时照样被拒（报告为"没能执行"，不交给模型修）。
- 项目文件 `.kaelvik/verify.json` 在仓库里，Agent 能改，所以：它指定的命令**从不预授权**，每次照常询问；它只能关掉验证、调低轮数、改超时/范围，不能放宽个人设置。
- 输出只在本机显示和交给模型；无人值守任务写进 PR 描述的只有结论、命令和耗时，不含输出（可能引用代码）。
- 模型收到的提示明确要求修代码而不是删/跳过/放宽测试。

### 配置入口

- 桌面端：设置 → 工具 → 自动验证（开关、最多修复轮数 0–10、单条超时、范围、预授权、自定义命令），存在数据目录 `verify.json`；会话输入框旁「自动验证：开/关」一键切换，下一轮生效。
- CLI：`--no-verify`、`--verify-rounds N`，`~/.kaelvik/verify.json`，环境变量 `KAELVIK_VERIFY=0`、`KAELVIK_VERIFY_COMMANDS`、`KAELVIK_VERIFY_ROUNDS`、`KAELVIK_VERIFY_TIMEOUT`、`KAELVIK_VERIFY_SCOPE`；会话内 `/verify on|off`；`--output json` 的结果带 `verification`。
- 无人值守任务（ADR 0012/0018）：CLI 默认开启验证，结果进 `result.json`，控制面提交 PR 时把结论写进 PR 描述。

## 边界与后续

- 不做后台 watcher，不在每次编辑后跑，只在模型宣布完成时跑（成本可控）。
- 受影响测试的映射是启发式的；映射不到时退回整包/整套。
- 组织策略暂不能单独下发"验证命令白名单"，靠现有命令规则约束；需要时在策略包里加字段。
