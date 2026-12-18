# 0107. 统一离线队列、密封密钥耐久与文件写锁

## 状态

已接受。

## 背景

四条架构弱点同批关闭：

- 审计上传（`audit-upload.ts`）与会话回放上传（`replay-upload.ts`）各自实现了一遍"原子进度文件、接受后才推进度、批量发送、`Refused` 跳过"。两份拷贝的边界 bug 会造成"审计到了、回放缺"这类对不上账的故障。
- DLP 出站打码的内部域名池取 `policy.network.allow`，但管理端在 `open`（不限制）模式下把 `allow` 直接丢弃且没有地方可填——开放网络的组织没有任何途径声明内部域名，打码静默失效，界面上一个字都没提。
- 首次启动几秒内强杀会留下打不开的密封文件：Chromium 的包裹密钥写在 `Local State` 的 `os_crypt`，首次密封后异步刷盘，窗口内的 `conversations.key`、设置、账号密封件全部作废。
- 两个会话的核心进程同时改同一文件没有任何协调：`file_write`/`file_edit` 的版本号校验能挡住"读过旧版"的盲写，但校验和落盘之间的窗口里第二个写照样胜出——乐观校验缺了互斥这半环。

## 决定

### `Outbox`：一套恢复语义，两条队列共用

`packages/agent-runtime/src/outbox.ts` 抽象基类，统一：原子写进度文件、`flush()` 合并并发触发、按批发送、`OutboxRefused` 表示"服务器拒绝整批"时跳过且不记进度（下次重启原样重发）、接受后才推进度。两个 uploader 各自只保留"取数与确认"部分。AGENTS.md 已记下"新队列必须继承而非拷贝"。

### DLP：`open` 模式不再丢 `allow`

核心与 `parseNetwork` 本来就接受 `open` + `allow`（`Rules::permits` 在 `open` 下提前放行，`allow` 只喂打码池）——丢的是管理端序列化。现在 `published()`/`editable()`/`projectJson()`/`networkProblem()` 在 `open` 下保留 `allow`，textarea 两种模式都显示，`open` 下的说明文字明确写："列表不参与连接控制，只作打码池；留空 = 组织没声明内部域名，打码罩不住"。

### `sealDurable`：密封件只在包裹密钥落盘后存在

`apps/desktop/src/main/sealing.ts`：轮询 `Local State` 里 `os_crypt` 的出现（上限 20 秒），三个密封点——会话密钥（`conversationKey`）、设置保存、账号保存——写文件前都 `await sealDurable()`。此后强杀的语义收敛为"丢还没写的"，不再有"写了却永远打不开"。已写进 AGENTS.md 的退出约定与 `04-pending-verification` 的风险条目。

### 文件写锁：把乐观校验补成互斥

`filelock.rs` 加 `Lock::for_file_in(path, dir)`：Unix 在 `<审计目录>/filelocks/<路径指纹>.lock` 建 flock 锁文件（不污染工作区目录和 git status），Windows 沿用按路径命名的会话级 mutex。锁覆盖整段"读-校验-写"：

- `Call::execute` 对 `Write`/`Edit`/`Delete` 统一先拿锁——新建文件的竞态也因此收敛：后到者在锁里看见文件已存在，无 tag 即拒，不再静默覆盖。
- `apply_lsp_edit`（多文件改名）按路径排序拿全部锁，两个核心不会互等。
- `review.rollback` 在 tag 校验与写回之间同样持锁。

拿不到锁（目录不可建、平台不支持）降级为不加锁继续——协作锁本来就是尽力而为，文档里写明不得因此拒写。

## 结果

- 恢复语义单点维护：审计与回放不再可能"一边到了一边缺"。
- `open` 网络的组织可以声明内部域名，DLP 打码真正生效，管理端有明文说明。
- 首启窗口内强杀不再产生永久打不开的密封文件。
- 并行会话写同一文件：后到写被拒于版本号过期，而不是静默覆盖；撤销仍按各自快照进行。
- `filelock` 新增持锁串行化的线程级测试；核心 253 项全绿。
