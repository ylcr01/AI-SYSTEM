# Outcome 投影与演化样本完整性

更新日期：2026-07-17

> 本文是当前实现说明和运维边界，不是新的执行权威源。正式入口、授权、门禁和交付规则仍以仓库根 `AGENTS.md` 为准；目标与指标口径仍以 V1.0 权威基线为准。

## 1. 五类事实必须分开

| 类型 | 当前事实 |
| --- | --- |
| 已提交 Git 基线 | `ee6af0fb6452cdf67f3d3dab99c466d4372c8a1e` 仍使用旧 Outcome/演化链；它不包含本文描述的候选实现。 |
| 当前未提交工作树候选 | 候选增加 TaskRun 权威 Outcome 投影、TaskRun→RootTask 对账、RootTask 级演化样本、不可变 Git artifact、freshness 门禁和机械演练隔离。最终身份以本地提交为准。 |
| 文档宣称 | 本文说明候选协议及边界，不能替代代码、事件链、最终检查或运行状态。 |
| 可复现运行结果 | `outcome-projection.test.mjs` 15/15、`evolution-authority.test.mjs` 2/2；均为临时目录或临时 Git 仓库的机械/故障注入证据。 |
| 长期目标 | 在完整宿主总体、事前 cohort assignment、真实 baseline/candidate 和晋升后反馈下证明净收益。当前没有这类证据。 |

机制存在不等于效果得到证明。旧 Outcome、view-only TaskRun、机械夹具和真实 V1 RootTask cohort 必须分开展示。

## 2. 权威源和派生物

```text
TaskRun 不可变事件链
  └─ 唯一 schema 2 task.finished
       ↓ 精确 eventHash
RootTask task-run.finished 绑定
       ↓ 确定性重建
outcomes.jsonl（schema 3 TaskRun 投影）
  + outcomes.projection.json（manifest）
       ↓ RootTask 级重新校验
Evolution Experiment
```

- TaskRun 事件和 RootTask 事件是业务权威源。
- `outcomes.jsonl` 是可删除重建的 TaskRun 兼容投影，不是正式 RootTask 北极星、承接率或用户验收事实。
- `outcomes.projection.json` 保存投影哈希、源覆盖、异常、归档引用和生成信息；投影文件没有匹配 manifest 时不能自动被信任。
- Proposal 和 Experiment 是持久演化决策证据，不是可随意删除的报告缓存。
- `90-报告/evolution` 是可重建说明，不是决策权威。

`record-outcome.mjs` 只允许以 `historical-import` 或 `test` 兼容理由写入显式 legacy 文件，默认目标为 `legacy-outcomes.jsonl`；低层库也拒绝向正式 `outcomes.jsonl` 追加手工记录。

## 3. 投影纳入、排除和覆盖

一个 TaskRun 只有同时满足以下条件才产生 schema 3 投影记录：

1. 权威事件目录可读，事件 ID 唯一且哈希链有效；
2. 恰好存在一个 schema 2 `task.finished`；
3. RootTask 当前链包含同一 `taskId`，并精确绑定该 `task.finished.eventHash`；
4. TaskRun、RootTask 和终态字段在当前协议下相互一致。

投影冻结 finish 时的终态事实；终态后的观测关联可刷新观测字段和当前事件链头，但不能改写任务终态。TaskRun 自称 V1 不足以成为正式样本：只有 schema 6、无 legacy compatibility、正式工作树租约和匹配 V1 RootTask 契约同时成立时，投影才标为 `v1-contract-bound`。这个标签仍不表示 RootTask 已满足演化样本或正式指标要求。

候选保守处理异常：

- 只有旧 view、没有事件目录：保留为 `legacy-view-only` 覆盖事实，不生成样本；
- 旧或歧义 `task.finished`：排除并记录 anomaly；
- TaskRun→RootTask 缺失、冲突或 ABA：排除，不能按相同业务字段猜测绑定；
- 单个不可读或语义无效对象：进入重建异常/隔离记录，不把其他有效对象一起抹掉；
- 任何 fatal anomaly：`integrityComplete=false`；任意非致命 anomaly 也会使 `complete=false`。

`complete` 表示本次扫描没有任何异常；`integrityComplete` 只表示没有致命完整性异常。后者为 true 不等于历史覆盖完整，更不等于系统有效。

投影同时报告 `sourceCount`、权威事件源、view-only、纳入/排除数、终态数、Root 绑定数、异常数、样本分类、覆盖率和置信度。没有分母或绑定时保留不可用，不用零冒充成功。

## 4. 并发、锁顺序和恢复

正式 finish 的发布顺序是：

```text
TaskRun mutation lock
  → 发布 task.finished
  → RootTask mutation lock
  → 发布精确 task-run.finished 绑定
  → Outcome projection global lock
  → 对账并确定性重建投影和 manifest
```

持有 RootTask 锁时不反向取得 TaskRun 锁。Outcome 使用每个 `stateRoot` 一把本机全局代际锁，多个重建者只能串行发布同一确定性结果。终态重试会先核验既有 Task 终态，再修复缺失的 Root 绑定和派生投影；旧 `legacy-unavailable` Root 绑定不会被静默采纳，必须另立 `state-repair`。

这是单机恢复和对账协议，不是跨 TaskRun、RootTask、Outcome、Git、Proposal 和外部副作用的原子事务。当前没有后台协调器、多机 fencing、网络文件系统协议或断电 `fsync` 证明。

## 5. 旧文件的受控迁移

首次权威对账不会直接丢弃既有字节：

- 旧格式文件按内容哈希不可覆盖归档到 `outcome-legacy-snapshots/<sha256>.jsonl`；
- 看似 schema 3、但没有可信 manifest 的 crash-window 文件归档到 `outcome-untrusted-projection-snapshots/<sha256>.jsonl`，不会伪称 legacy；
- 随后发布新的确定性 `outcomes.jsonl` 和 manifest；
- 相同权威快照重复重建必须字节一致。

归档只是历史审计证据，不能被回填为正式 TaskRun 或 RootTask。迁移失败时保留旧字节和错误证据，不手工覆盖投影文件。当前还没有独立的迁移 dry-run/doctor CLI；只读库快照用于本轮审计，正式写入由生命周期对账触发。

## 6. 演化样本完整性

演化评测不直接信任 Outcome 行，而是重新验证 Request→RootTask→TaskRun→交付→风险→当前用户验收：

- 一个 RootTask 只计一个样本；同一 RootTask 不能同时进入 baseline 和 candidate，多 TaskRun 不能凑样本；
- 实验 RootTask 下的全部 TaskRun 都必须绑定同一 Proposal、variant、role 和 artifact；
- Proposal schema 2 冻结 repository identity、baseline/candidate commit、tree、目标 blob、diff、fingerprint 和 artifact hash；candidate 必须是 baseline 的直接子提交，且只修改声明目标；
- 正式 TaskRun 必须从对应 artifact 的干净工作树启动，保存完整正式租约历史，检查、交付 tree、残留风险和当前用户验收均有效；
- candidate 激活当前只能证明目标内容进入本次 instruction/context 路由，记为 `instruction-routed`。检查器、运行时或模板消费的 typed execution provenance 尚未实现，不能泛化为“候选一定影响了模型或运行结果”；
- Experiment 保存不可变 hash、选中 RootTask、样本 fingerprint 和 artifact hash；晋升前和 Git 变更后都重新检查 freshness，漂移时失败关闭并回退。

正式评测每个 variant 至少需要 5 个 RootTask，所有命中 cohort 都必须完整。即使样本显示改善，当前因事前 cohort assignment 和宿主完整分母尚未实现，正式自动晋升仍返回 `insufficient_evidence`。明确 candidate 失败、质量失败或充分样本退化可以形成拒绝；当前本机没有真实拒绝证据。

## 7. 机械演练的硬隔离

`--compatibility-reason test` 不能把正式 Proposal 事后改标。机械演练必须从 `propose` 开始冻结 `evidencePolicy=mechanical-test`，并在 `propose`、`evaluate`、`promote`、`rollback` 各步重复满足：

- `stateRoot` 与 Git repository 都在系统临时目录；
- 两者位于同一个以 `ai-rd-evolution-` 开头的 disposable fixture 根下；
- repository 的实际 `git-dir` 和 `git-common-dir` 也都位于该 fixture；指回外部源仓库的 linked worktree 或 separate git dir 被拒绝；
- 当前路径与提案冻结路径一致；
- 每次调用都显式声明 `--compatibility-reason test`。

因此机械演练不能对中央仓库、模板仓库或业务仓库执行 Git 晋升。它只能证明状态机、artifact、freshness、失败关闭和临时 Git 变更分支可运行，不能进入正式效果 cohort。

## 8. 2026-07-17 迁移前真实状态

在已提交基线 `ee6af0f` 加当前未提交候选上做只读扫描：

| 观察 | 数值 |
| --- | ---: |
| TaskRun view | 97 |
| 权威事件目录 | 26 |
| view-only | 71 |
| terminal authority | 25 |
| 精确 Root-bound terminal | 0 |
| 候选投影 records | 0 |
| 非致命 anomalies | 96 |
| 旧 `outcomes.jsonl` | 96 条：schema 1 为 5，schema 2 为 91 |
| projection manifest | 不存在 |

异常分布为：22 个旧/歧义 finish、3 个缺失或冲突 Root 绑定、71 个 view-only。`integrityComplete=true` 只说明没有 fatal anomaly；`complete=false` 说明覆盖并不完整。

当前只有一个 schema 1 draft Proposal，没有 candidate artifact、Experiment 或 decision。真实 formal baseline/candidate cohort、真实 promotion、rejection、rollback 和净收益证据均为 0。当前 RootTask 还包含较早的 `legacy-unavailable` TaskRun 结果，因此本批完成后也不能把它当作完整正式效果样本；需要从新建 Request/RootTask 开始积累第一批可信 cohort。

## 9. 谁自动做、谁触发、谁负责

| 动作 | 当前行为 |
| --- | --- |
| Task/Root 精确绑定和 Outcome 对账 | AI 显式调用 `finish` 或演化评测后，脚本内部自动执行 |
| 终态后的观测投影刷新 | AI/Hook 先触发观测关联，脚本随后自动尝试一次对账；失败会返回而不伪造成功 |
| Proposal、evaluate、promote、reject、rollback | 必须由 AI 或用户显式调用；没有后台自动演化 |
| 真实业务价值、风险接受和用户验收 | 用户决定，系统不能用工程指标代替 |
| legacy 修复、坏对象恢复、归档删除 | 需要独立 `state-repair` 或治理任务；当前不自动猜测 |
| 定时扫描、备份、doctor、多机恢复、晋升后生产监控 | 当前没有后台实现 |

## 10. 仍需继续关闭的 P0

1. `metrics-report` 的最新 delivery/acceptance 精确绑定、坏对象隔离和一致高水位；Outcome 投影不替代正式指标修复。
2. Proposal 写入与 Git promote/reject/rollback 的代际锁、事务日志和可恢复状态；检查副作用及漂移回退状态仍需硬化。
3. 宿主目标全集、目标边界、事前 cohort assignment、首次完成声明和外部副作用总账。
4. 状态备份、doctor、隔离区、真实恢复演练和 legacy `state-repair` 工具。
5. typed activation provenance，以及真实 V1 baseline/candidate、拒绝、晋升、回滚和晋升后反馈。

在这些缺口和真实证据补齐前，只能表述为“候选机制有机械证据”，不能表述为“闭环稳定生产运行”或“自我升级已经有效”。
