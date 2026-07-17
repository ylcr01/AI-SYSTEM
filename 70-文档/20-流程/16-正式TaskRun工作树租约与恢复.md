# 正式 TaskRun 工作树租约与恢复

## 1. 文档身份

本文是当前实现的操作说明，不是新的执行权威源。发生冲突时，用户本次明确要求、安全与授权边界、目标仓库事实、根 `AGENTS.md` 和可复现运行结果优先。权威目标仍由 `70-文档/10-架构/40-AI软件工程操作系统V1.0权威基线.md` 定义。

本文只说明正式 V1 TaskRun 的本机工作树租约。它不证明多机协调、操作系统 ACL、编辑器写保护、legacy 兼容任务或绕过生命周期的进程已经受控。

## 2. 当前实现事实

新创建的正式 V1 TaskRun 使用 schema 6，并在 TaskRun 创建事件之前取得工作树租约。租约代际由 `taskId + rootTaskId + leaseId + ownerRecordHash + canonical stateRoot + worktree identity` 共同绑定，不以启动 CLI 的 PID 作为长期 owner。PID 和主机名不用于 TTL 抢占；只在人工确认的“启动事务孤儿”恢复中额外证明原启动进程已经退出。

租约位于实际 worktree 的 git-dir，而不是可由调用方替换的 `stateRoot`：

```text
<worktree-git-dir>/ai-rd-os/worktree-write-lease/
├── pending/
│   └── <leaseId>/owner.json
├── active/
│   └── owner.json
├── history/
│   └── <leaseId>/owner.json
└── release-records/
    └── <leaseId>.json
```

取得租约时先在唯一 `pending/<leaseId>` 写完整 owner，再把该非空目录原子移动为 `active`；并发者只能有一个移动成功。正常失败会清理本次 pending，进程在写入期间崩溃可能留下不参与准入判断的 pending 现场。

释放时先以 `wx` 写入固定且不可重写的 `release-records/<leaseId>.json`，再把整个非空 `active` 目录原子移动到固定 `history/<leaseId>`。释放者不再向 `active` 写入任何内容；永久的 release 和 history 目标使旧释放者在新 owner 已取得 `active` 后只能核对旧代际，不能移动或改写新 owner。当前没有断电 `fsync` 级事务证明，因此这里只宣称进程级原子路径与可恢复过渡，不宣称任意掉电点都已耐久提交。

工作树身份同时记录：

- `worktreeRoot`：实际 Git 工作树根；
- `gitDir`：当前 worktree 独有的 Git 管理目录，也是租约粒度；
- `gitCommonDir`：共享仓库身份，不作为写入租约粒度；
- `worktreeId`、`repositoryId` 和包含上述规范路径的 `identityHash`。

同一物理 worktree 的根目录、子目录和可解析路径别名命中同一租约。linked worktree 的 `gitDir` 不同，因此可以分别取得租约；这只证明工作树写入隔离，不证明共享 RootTask 事件和 `outcomes.jsonl` 已具备端到端并发事务。

Windows 正式启动对 worktree、git-dir、common-dir 和 `stateRoot` 通过 `.NET DriveInfo` 只接受可验证的 Removable、Fixed 或 RAM 本机卷，UNC、Network、Unknown、NoRoot 和 CD-ROM 失败关闭。非 Windows 当前只执行路径契约检查，不能据此宣称已识别所有 NFS、SMB 或其他挂载；这仍是跨平台实现缺口。

## 3. 生命周期行为

| 阶段 | schema 6 正式 TaskRun 行为 | 失败语义 |
| --- | --- | --- |
| `start` | 先取得同一 `stateRoot/taskId` 的 TaskRun 代际锁，再解析真实 worktree 身份并取得工作树租约，随后捕获干净 Git 基线并创建、关联 TaskRun；相同 taskId 的失败启动在工作树租约前停止，不产生失败方租约 | TaskRun 已存在、短锁冲突、工作树租约冲突、损坏、非本机卷或不干净起点均失败；首事件尚未写入时可归档本次工作树租约，`task.created` 一旦持久化就不做并发删除，保留租约和现场并要求 `state-repair` |
| `gate` | 写入门禁前比较当前 `taskId/rootTaskId/leaseId/ownerRecordHash/stateRoot/identityHash` | 缺失、损坏、正在释放或 owner 变化时不写门禁 |
| `confirm` | 写入确认前重新比较租约 | 同上 |
| `finish completed` | 检查前比较租约；检查和快照通过后记录终态，但继续持有租约 | 门禁、范围、检查、快照或 RootTask 终态记录失败时保留租约 |
| `finish failed/blocked/cancelled` | TaskRun 终态及 RootTask 终态记录成功后归档租约 | 释放失败会显式报错；重跑相同 `finish` 可继续完成归档 |
| `deliver` | 首次校验 owner、检查快照和 commit tree；`delivery.recorded` 成功后归档租约 | commit、tree 或事件失败时保留；事件已写但归档失败时明确报告“交付已记录”，重跑同证据可修复 |
| 重跑已有 `deliver` | 先核对不可重置的交付证据，再从固定 history/release 证据协调旧租约 | 只核对或完成旧 `leaseId` 的释放；即使已有新 owner，也不能改写或删除新租约 |

当前正在执行、创建于本机制之前的正式 schema 5 TaskRun 属于 `pre-lease grandfather`：它可以继续完成，但不会事后伪造租约，也不会升级成 schema 6。`legacy-start` 继续是指标排除的兼容入口，不属于本机制的正式 V1 硬保证，不能用于普通写任务。

## 4. 查看租约

```powershell
node ./40-脚本/task-lifecycle.mjs lease-show --cwd <目标工作树路径>
```

正常结果为：

- `available`：没有 active owner；
- `held`：存在有效 owner；
- `releasing`：释放证据已写，原生命周期命令应重试完成归档。

输出包含规范工作树身份、`taskId`、`rootTaskId`、`leaseId`、`recordHash`、取得时间和 active 目录。损坏 JSON、未知 schema、额外条目、路径或内容哈希不一致不会被显示为“可用”，而是直接失败关闭并保留现场。

## 5. 安全恢复

普通恢复命令只处理有效、身份完整且工作树干净的残留租约：

```powershell
node ./40-脚本/task-lifecycle.mjs lease-recover `
  --cwd <目标工作树路径> `
  --task-id <owner taskId> `
  --root-task-id <owner rootTaskId> `
  --expected-lease-id <leaseId> `
  --expected-record-hash <recordHash> `
  --evidence-ref <脱敏证据引用> `
  --confirm-recovery true `
  [--owner-inactive-confirmed true]
```

| owner 事实 | 普通恢复 |
| --- | --- |
| TaskRun 尚未创建，RootTask 也未关联 | 只有调用方明确确认 owner 已停止，且系统证明记录的本机启动 PID 已不存在后允许 |
| 仅有一个 `task.created`，RootTask 未关联 | 拒绝并保留租约与事件；原启动 PID 退出不能证明没有另一个 gate/finish 进程，普通恢复不得并发删除首事件，需独立 `state-repair` |
| `running` 且已关联 | 拒绝；应重跑正常 `finish --status cancelled` |
| `failed/blocked/cancelled` | 只有 RootTask 已记录相同终态后允许 |
| `completed` 未交付 | 拒绝；应重跑 `deliver` |
| `completed` 且 RootTask 已记录交付 | 允许归档残留租约 |
| TaskRun、RootTask、owner 或事件损坏/未知 | 拒绝并保留现场，另立 `state-repair` 任务 |
| 工作树脏或 Git 身份不可验证 | 拒绝，不自动 reset、stash 或删除用户文件 |

`releasing` 已经有不可变的原生命周期释放记录，不由 `lease-recover` 重新标记为人工恢复。应重试原 `finish/deliver`；如果释放目录故障已排除，下一次正式 `start` 也会先完成该旧释放再争抢新租约。

恢复采用 `taskId + rootTaskId + leaseId + owner recordHash + stateRoot + worktree identity` 比较。owner 归档到 `history/<leaseId>/owner.json`，释放原因、原生生命周期证据和恢复观察结果写入 `release-records/<leaseId>.json`；恢复不会发明与正常 `finish/deliver` 冲突的新释放原因，因此原命令仍可幂等重跑。相同人工恢复证据可重放，不同证据不能改写既有记录。

如果人工恢复与正常 `finish/deliver` 同时竞争同一原生释放记录，正常生命周期可能先提交。返回结果会显式给出 `manualEvidenceRecorded=false`、`supersededByLifecycle=true`，只能解释为“生命周期已安全完成释放”，不能宣称本次人工恢复证据已经落盘；之后也不能用该人工证据冒充可重放的恢复历史。

`--owner-inactive-confirmed` 是调用方声明，不是宿主会话证据。额外 PID 检查只证明记录的同机进程在检查时不存在；PID 复用会保守地误阻塞，不会授权释放。异机、无法查询或权限不明均失败关闭。

## 6. 能力边界与尚未关闭的 P0

本机制当前能硬性约束的是“正式 V1 生命周期准入”：同一实际 worktree 同时只能有一个正式 TaskRun owner。它不能阻止同一系统用户在编辑器、终端、其他 AI 会话或自定义脚本中直接修改文件；真正的文件系统强隔离仍需宿主沙箱、独立账户、容器或强制 worktree。

TaskRun 事件存储另有一把位于 `stateRoot/task-run-locks` 的本机代际锁。它把 `start/gate/confirm/finish/observability`、直接事件追加、首事件回滚和 current view 修复串行化，并用永久非空 history 阻止旧释放者或死亡回收者触碰新 owner。事件最终路径通过同一 `stateRoot` 文件系统的硬链接能力不可覆盖发布；文件系统不支持硬链接时失败关闭，不降级为可覆盖写入。未持锁的底层追加必须提交预期前序事件哈希，链头变化时失败关闭。新写入的 TaskRun event schema 2 还会限制各事件可修改的顶层字段并拒绝终态回退；既有 event schema 1 保持可读，但不据此把历史异常宣称为有效新行为。该 history 是协调 tombstone，当前没有可安全删除或压缩它的自动维护器；直接清空会重新打开迟到旧操作的 ABA 窗口。旧 schema 1 单文件锁不会在普通取得路径并发迁移，必须在确认静默的独立 `state-repair` 中处理。该锁与工作树租约解决的是两个不同边界，均不能证明 RootTask、请求、共享 outcome 或多机事务安全。

以下内容不由本租约证明，必须单独实现或验证：

- 同一 `rootTaskId` 跨 linked worktree 的并行 link、finish、deliver、risk 和 acceptance 事务；
- 不同 RootTask 并发写共享 `outcomes.jsonl` 的去重和追加完整性；
- request intake 的并发接收和决定；
- 多机共享、网络分区、分布式 fencing token、公平队列和自动心跳；
- `.git/ai-rd-os` 租约历史的备份、保留期限和灾难恢复；
- `stateRoot/task-run-locks/.records` 的备份、容量观测和保持 tombstone 非空的安全压缩协议；
- 基于可信宿主 session 的“同一 TaskRun 只能由一个 AI 会话执行”。
- 租约取得、释放与人工恢复不是 TaskRun/RootTask 追加事件，尚不进入 `metrics-report` 或统一事件完整性检查；
- worktree 或 git-dir 移动后的自动身份迁移，以及租约目录被同一系统用户恶意改写时的安全防护。

在这些缺口关闭前，可以宣称“单物理 worktree 的正式准入互斥”，不能宣称“系统并发已端到端安全”。

## 7. 人与 AI 的责任

AI 在正式任务内自动完成身份解析、取得、逐阶段校验、正常释放和冲突报告。系统没有后台守护进程，不会按时间、PID 消失或机器重启自动删除租约；PID 只在用户发起并确认的启动孤儿恢复中被同步检查。

用户只需在异常恢复时：

1. 确认旧执行会话确实停止；
2. 先运行 `lease-show`，复制精确 owner 和哈希；
3. 确认工作树事实和恢复证据引用；
4. 对损坏、脏树、未交付 completed 或已关联 running 状态，不手工删除 `active`，而是建立独立 `state-repair` 任务。

## 8. 验证证据解释

当前候选的 `60-测试/worktree-lease.test.mjs` 与 `60-测试/task-run-store.test.mjs` 机械覆盖包括：工作树路径和 `stateRoot` 身份、旧 owner 不自动抢占、损坏或空 active 失败关闭、worktree release/acquire 过渡、linked worktree、schema 5 兼容、启动孤儿恢复、正式 finish/deliver 时序、同 taskId 失败方在工作树租约前停止、TaskRun 旧 release/reclaimer 的确定性交错、死亡 owner、并发 gate、current view 恢复和终态回退拒绝。它们仍不是真实 V1 用户样本，也不能证明多会话、多机或长期净收益；最终数量和结果以本 TaskRun 冻结后的验证记录为准。

owner 和 release 的 SHA-256 哈希用于发现意外损坏和不一致，不是签名、MAC 或对同一系统用户的对抗性防篡改。租约文件目前也没有独立备份、签名日志或统一事件采集器。

真实效果仍需后续 cohort 记录冲突次数、误阻塞、恢复次数、恢复耗时、租约导致的额外等待和被阻止的双写缺陷。没有这些运行数据前，只能确认机制和测试成立，不能宣称模型质量或长期交付率已经提高。
