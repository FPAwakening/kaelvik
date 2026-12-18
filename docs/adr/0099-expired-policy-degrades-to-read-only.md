# 0099. 策略过期降级为只读

## 状态

已接受。

## 背景

FR-AC-13 要求：控制面不可达时客户端在策略缓存有效期内继续工作，**过期后降级为只读**。原实现相反：缓存 bundle 过期后核心拒绝加载，宿主删掉缓存，策略回退到 `Bundle::built_in()`——一个未签名、不限制任何工具的策略。也就是说过了签发有效期，客户端不是"只能看"，而是"什么都不管"。

更糟的是时序竞态：每个会话核心启动时也对缓存 `loadPolicy`，过期会直接抛错——若会话先于 `syncPolicy` 建起来，新会话整个建不起来。所以"过期"实际上是从"全放开"到"起不来"之间竞出来的。

## 决定

1. **过期是派生状态，不是锁存的标志。** `Bundle` 新增 `expires_at`；`Bundle::verify` 返回 `Verified::Current | Verified::Expired`——签名和全部结构校验照常过，唯独按钟点分档。`role_forbids` 在判定里实时查 `policy_expired()`（`signed && expires_at <= now`）：生效中的 bundle 到期那一刻起即只读，不依赖任何重载；新 bundle 一到，过期判定自然消失，无需"解除降级"的动作。

2. **过期的有效签名 bundle 仍然加载**，仓库绑定和版本单调性照常检查；加载即降级，审计记 `decision: "degraded"` 而非 `rejected`。缓存因此保留（不是垃圾），重启后照旧降级而不是放开。

3. **只读的边界与 `reader` 角色完全同构**：`role_forbids(false)` 一处拦住 file_edit/file_write/git_submit（approvals 路径）、shell_*（`commands_forbidden`）、宿主写类工具（`host_forbids`）；`offered()` 顺势只给模型留 `READING` 工具。拒绝理由说明原因与解除方式。role `none` 仍然什么都不许——过期不放宽权限，只收紧到读。

4. **界面看得见**：`policy.get` 与 `policy.load` 返回的摘要在过期时带 `degraded: true`（惯例：可选字段缺省即无）；策略徽标显示"已过期，降级为只读"（四语言）；CLI 载入降级 bundle 时打印说明。

## 语义变化

- `policy.load` 对"签名有效但过期"的 bundle 从 `PolicyRejected` 变为接受（返回 `degraded: true`）。其他拒绝原因（签名不符、仓库不符、版本回退、无策略密钥）不变。
- 本地规则（project/user 层）在降级期间照常叠加，但 `role_forbids` 先于规则判定——本地 allow 不能解除降级。

## 没有做的 / 已知限制

- 已经在跑的命令在过期那一刻不掐断；降级约束的是新的调用。
- `expires_at` 由系统时钟判定——时钟被人为回拨则降级晚到；时钟前拨则提前降级（安全方向）。
- 过期期间 `standards`/`procedures`/`gates` 等组织下发内容仍随 bundle 生效，只是可执行面缩到读。
