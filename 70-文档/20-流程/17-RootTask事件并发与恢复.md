# RootTask 事件并发与恢复

更新日期：2026-07-17

## 1. 文档定位

本文是 RootTask 本机事件存储的实现与运维说明，不是新的执行权威源。默认入口、授权、正式 V1 生命周期和事实优先级仍以仓库根 `AGENTS.md` 为准；架构目标和指标口径仍以权威基线为准。

本文必须按以下五类事实阅读：

| 类型 | 本轮事实 |
| --- | --- |
| 已提交 Git 基线 | `ee6af0fb6452cdf67f3d3dab99c466d4372c8a1e` 已包含 RootTask 代际锁和 Request→RootTask 创建恢复；它尚未包含 Outcome 权威投影。 |
| 当前工作树候选 | 候选为 `task-run.finished` 增加精确 `taskFinishedEventHash`，在 TaskRun 终态后主动 reconciliation RootTask，再重建 Outcome 投影。最终身份以 Git 历史为准。 |
| 文档宣称 | 本文描述已提交 RootTask 协议及未提交 Outcome 扩展的适用边界和恢复要求；不能替代代码、事件文件或可复现运行结果。 |
| 可复现运行结果 | 临时状态目录中的机械并发与故障注入测试通过；当前本机 15 个既有 RootTask 在候选代码下均可读取。两者分别是机械测试和状态快照。 |
| 长期目标 | 形成可恢复的 Request、RootTask、TaskRun、Outcome、交付和外部副作用闭环，并以真实 V1 cohort 证明净收益。当前尚未达到。 |

## 2. 已提交 RootTask 协议关闭的历史问题

本轮收敛起点中，RootTask 公开变更会先读当前事件链，再直接以 `wx` 写下一序号文件，但没有同一 RootTask 的跨进程串行化。两个写入者可以同时从同一链头构造不同事件：一个写入成功，另一个通常因路径已存在失败；更严重的是，陈旧快照构造的事件可能具有合法序号和哈希，却违反预算、范围、排除、交付或验收状态机，使整个 RootTask 后续无法读取。

`ee6af0f` 已提交实现关闭以下局部问题：

- 同一 `stateRoot/rootTaskId` 的公开 RootTask 变更在本机串行化；
- 每次变更都在锁内重新读取完整事件链，不沿用锁外业务快照；
- 新事件发布前先用完整候选链执行状态机校验，非法事件不会成为权威最终文件；
- 完整内容先写唯一 pending 文件，再以不可覆盖方式发布到最终序号路径；
- 最终路径已存在时失败，不覆盖竞争者或已有证据；
- 读取 TaskRun 的 RootTask 操作固定使用 `TaskRun mutation → RootTask mutation` 锁顺序；
- 首次基线冻结在任何 TaskRun 关联前完成，避免为判断终态反向取得 TaskRun 锁；
- 新建 RootTask 的失败回滚必须匹配本次 `root.created.eventHash`，不能删除另一个创建代际；
- 正式交付先记录 RootTask 事件，释放 RootTask 锁后再释放工作树租约；租约释放失败会显式报错，交付事件可通过同证据重试收敛。

这些机制不证明模型表现、真实任务一次通过率或长期净收益已经改善。

## 3. 文件布局与权威状态

```text
<stateRoot>/
  root-tasks/<rootTaskId>/000001.json ...   # RootTask 权威追加事件
  root-task-event-pending/<rootTaskId>/...  # 非权威完整 pending 文件
  root-task-locks/<rootTaskId>.lock/
    owner.json                              # 当前 active owner
  root-task-locks/.records/<rootTaskId>/
    pending/<token>/owner.json              # 未发布 owner
    history/<generationHash>/owner.json     # 已归档且不可复用的 owner 代际
```

`root-tasks` 下连续的事件文件才是 RootTask 权威事实。pending、锁和派生视图都是运行协调材料，不能被当作业务成功、验收或指标证据。

每个 RootTask 事件仍包含序号、上一个事件哈希、系统生成时间和本事件哈希。它可以发现普通覆盖或损坏，但不是外部签名、WORM 存储或针对本机高权限主体的防篡改证明。

## 4. 单对象变更协议

纯 RootTask 变更执行以下协议：

1. 取得与 `stateRoot/rootTaskId` 绑定的完整代际 owner；
2. 在锁内重新读取并校验连续事件链；
3. 根据当前状态计算新事件，绑定预期链头；
4. 使用“现有事件 + 新事件”重建 RootTask，提前拒绝非法状态转换；
5. 以 `wx` 写入唯一 pending 文件；
6. 在同一文件系统中用硬链接把完整 inode 发布到最终序号路径；
7. 最终路径存在时失败且不覆盖；发布成功后尽力删除 pending；
8. 释放 owner，把旧代际原子归档到永久非空 history；Windows 瞬时 `EPERM` 只在 active 仍精确匹配同一 token/record hash 时有界重试。

当前支持边界是本机、同一 `stateRoot`、支持所用目录原子重命名和同卷硬链接语义的文件系统。硬链接不受支持、active owner 损坏、owner 路径绑定错误或无法安全判断远端主机 owner 时均失败关闭。当前没有 `fsync` 级断电持久性证明。

## 5. 跨对象锁顺序

需要读取 TaskRun 事实的操作统一使用：

```text
TaskRun mutation lock
  → RootTask mutation lock
    → RootTask event publication
      → Outcome projection global lock
```

适用操作包括 TaskRun 关联、TaskRun 终态投影和正式交付。禁止在持有 RootTask 锁时首次取得 TaskRun 锁。候选在 Task/Root 锁都释放后才取得 Outcome 全局锁，并从权威事件重读；不在 Outcome 锁内反向取得对象写锁。可执行基线一旦发现任何已关联 TaskRun 就拒绝冻结，以消除旧实现为检查 TaskRun 终态而形成的反向取锁路径。

该顺序只防止这两个对象之间的进程内/本机锁环，不提供跨对象原子事务：

- `start` 仍是先写 TaskRun、再关联 RootTask；
- `finish` 仍是先写 TaskRun 终态、再投影 RootTask；候选用精确 finish event hash 检测 ABA，并在重试时主动补齐 Root 绑定和 Outcome 投影；
- `deliver` 的 RootTask 事件和工作树租约释放仍是两个持久步骤；
- Request→RootTask 已有局部主动事务恢复日志；候选的 TaskRun→RootTask→Outcome 有精确绑定和 reconciliation。二者仍非原子事务，也没有覆盖 Git、Proposal、检查副作用或外部系统的统一提交日志。

因此进程在步骤之间崩溃时，重试可以处理已实现的幂等路径，但当前没有后台协调器自动发现和修复所有半完成跨对象操作。

## 6. 锁代际、失败与恢复

| 观察状态 | 当前行为 | 操作要求 |
| --- | --- | --- |
| 同机 owner 进程仍存活 | 等待至超时 | 不删除 active；确认真实 owner 是否仍在工作。 |
| 同机 owner PID 已死亡且 owner 完整 | 归档旧代际后自动重试取得 | history 必须保留，迟到 release 只能命中旧代际。 |
| active→history 在 Windows 瞬时返回 `EPERM` | 精确 owner 未变化时短暂有界重试 | owner 改变、内容损坏或超时后立即失败，不得用重试误退役新代际。 |
| owner 来自另一 hostname | 视为仍存活并失败关闭 | 当前没有多机 fencing；需独立 `state-repair` 核验，不能猜测回收。 |
| active/owner 内容损坏或路径身份不匹配 | 失败关闭并保留证据 | 先备份状态、核验事件链和进程，再执行受控修复。 |
| pending 残留、最终事件已存在且完整 | pending 不是权威状态 | 核验无 active writer 和最终事件后，可在独立修复任务中清理。 |
| pending 残留、最终事件不存在 | 不自动发布 | 不得凭 pending 猜测业务意图；根据上层操作证据决定重试或归档。 |
| 最终序号文件已存在但无效 | RootTask 读取失败 | 当前无自动修复；保全文件并从可信备份、上一个链头和调用证据恢复。 |
| 交付已记录、租约释放失败 | 明确报错 | 使用相同 taskId 和 evidence 重试交付；不得换证据重写。 |

`removeNewRootTask` 仍是受限回滚工具，不是通用事件删除接口。它只接受本次创建事件哈希，并只允许删除单独的创建事件，或创建事件加同一 TaskRun 的关联事件。删除过程尚无独立事务日志，崩溃恢复仍是缺口。

## 7. 当前证据及其置信边界

2026-07-17 在工作树候选上得到以下结果：

| 证据 | 结果 | 能证明 | 不能证明 |
| --- | --- | --- | --- |
| `node --test 60-测试/root-task.test.mjs` | 14/14 通过 | 临时目录中预算并发、冲突排除、最终路径不覆盖、首事件发布失败重试、代际重放、错误绑定、回滚哈希和既有 RootTask 行为 | 真实 V1 cohort、长时间运行、多机或断电恢复 |
| `node --test 60-测试/task-run-store.test.mjs` | 15/15 通过 | 通用代际锁抽取未破坏 TaskRun 事件链机械行为 | RootTask 与所有外部对象的事务一致性 |
| `node --test 60-测试/request-intake.test.mjs` | 后续候选 21/21 通过；与 RootTask、TaskRun、worktree lease 联合回归 59/59 | Request 并发、迁移、不可覆盖发布、同步失败回滚、canonical Root 代际锁定和进程崩溃恢复的机械行为 | 宿主总体、多机/断电或真实任务效果 |
| 逐个运行 `root-show` | 当前 15/15 可读取 | 此刻本机既有 RootTask 链可由候选代码解析 | 过去没有丢事件、未来不会损坏或业务结果正确 |

上述测试是机械和故障注入证据；15 个对象是可变运行状态快照。二者都不是“真实 V1 已经稳定”的证据。真实效果仍需以有效 Request→RootTask→TaskRun→交付→风险→用户验收 cohort 观察，且宿主总体捕获缺失时正式总体指标继续为 `unavailable`。

## 8. 本轮明确未关闭的 P0

- Request 已有本机全局锁、不可变事件和 Request→RootTask 主动恢复日志，但没有后台、多机、断电持久性或跨全部生命周期对象的原子事务；
- Request 的损坏、未知或绑定冲突 active 会使全局 recover-all 失败关闭并阻断该 `stateRoot` 的全部 Request 变更，doctor/quarantine 尚未实现；
- Outcome 权威投影和 RootTask 级演化已有未提交候选与机械测试，但迁移前 25 个 terminal authority 中 0 个有精确 Root 绑定，旧状态不能自动回填为正式样本；
- 候选投影仍没有跨对象一致高水位或后台协调器，正式演化也因 cohort assignment 和宿主分母缺失而禁止自动晋升；
- metrics 扫描尚需对单个坏 RootTask 做隔离和高水位快照，避免一个坏对象阻断全部报告；
- 没有经过演练的状态备份、恢复、doctor 和跨对象 reconciliation；
- 没有完整宿主目标 envelope、目标边界映射、首次完成声明和外部副作用总账；
- 没有多机 fencing、共享存储一致性协议或断电持久性证明。

在这些缺口关闭并形成真实 cohort 前，不得把本轮提交描述为“完整闭环已经稳定运行”或“自我升级已经有效”。

Outcome 的投影、归档、覆盖和演化样本协议见 [19-Outcome投影与演化样本完整性.md](19-Outcome投影与演化样本完整性.md)。
