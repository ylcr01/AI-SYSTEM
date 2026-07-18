# Alpha-Lite 最小数据与样本口径

状态：Agent B 独立模块已实现；共享入口接线由集成任务负责

## 1. 目的与边界

Alpha-Lite 样本是 Request、RootTask 和 TaskRun 权威当前视图的可删除、可重建投影。它只用于早期真实任务的描述性观察，不是新的状态机、权威账本或正式指标报告。

投影模块只接收调用方已经读取并验证的对象，不访问 `80-运行状态`，不读取 legacy Outcome，不调用 Git，也不写回任何输入。状态遍历、持久化、CLI 和生命周期接线不属于本模块。

当前宿主请求总体没有可验证的完整捕获，因此摘要的总体范围固定为 `observed-alpha-cohort`，`hostPopulationCoverage` 固定为 unavailable。本文不定义也不输出正式总体承接率、北极星通过率或防作弊通过结论。

## 2. 样本单位与类别

样本单位是 RootTask。一个 RootTask 的全部 TaskRun 聚合为一个 observation，不能按 TaskRun 数量扩充样本。同一 RootTask 同时出现 baseline 和 candidate，或在摘要输入中重复出现时，整组从统计中失败关闭，并保留 `duplicate-root-task` 和可选的 `mixed-root-variants` 原因。

`sampleClass` 只允许：

| 类别 | 含义 | 是否可成为正式 Alpha 样本 |
| --- | --- | --- |
| `formal-v1` | RootTask 明确绑定 V1.0 指标契约和统计口径 | 满足全部资格条件时可以 |
| `legacy` | legacy 契约或 legacy TaskRun | 否，独立描述 |
| `mechanical-test` | fixture、机械测试或 compatibility reason 为 `test` | 否，独立描述 |
| `unavailable` | 无法证明属于以上类别 | 否 |

view-only TaskRun 使用 `view-only-task-run` 原因排除。legacy、机械测试和正式 V1 的覆盖率、档位分布和分位数分别计算，不混合成一个结果。

## 3. 接口

`40-脚本/lib/alpha-lite-observation.mjs` 导出：

```js
buildAlphaLiteObservation({ request, rootTask, taskRuns })
validateAlphaLiteObservation(observation)
summarizeObservedAlphaCohort(observations)
```

- `buildAlphaLiteObservation` 返回一个 RootTask observation，不修改输入。`rootTask` 必须存在；Request 缺失或绑定异常会形成排除原因，而不是伪造数据。
- `validateAlphaLiteObservation` 返回 `{ location, message }[]`；空数组表示结构有效。
- `summarizeObservedAlphaCohort` 先验证所有 observation，再按 RootTask 去重并输出描述性摘要。

当前独立模块接受显式档位字段 `rootTask.tier`、`rootTask.alphaLite.tier`、`taskRun.tier`、`taskRun.alphaLite.tier` 或 `taskRun.classification.tier.value`。多个非空档位不一致时使用 `tier-mismatch` 失败关闭。验收标准来源从显式 `acceptanceCriteriaSource` 读取，只允许 `user_defined`、`ai_extracted`、`human_confirmed`；不根据自由文本或证据引用猜测。

## 4. 最小 observation

```js
{
  schemaVersion: 1,
  cohortId: 'alpha-lite-v1',
  sampleClass: 'formal-v1' | 'legacy' | 'mechanical-test' | 'unavailable',
  eligible: boolean,
  exclusionReasons: string[],
  requestId: string | null,
  rootTaskId: string,
  taskRunIds: string[],
  goalReference: string | null,
  variant: 'baseline' | 'candidate' | null,
  tier: 'T1' | 'T2' | 'T3' | null,
  acceptanceCriteriaSource: 'user_defined' | 'ai_extracted' | 'human_confirmed' | null,
  receivedAt: measurement,
  executableBaselineAt: measurement,
  firstDeliveryAt: measurement,
  acceptedAt: measurement,
  budgetMs: measurement,
  budgetSource: measurement,
  durationMs: measurement,
  executionDurationMs: measurement,
  firstPass: measurement,
  reworkCount: measurement,
  humanInterventionCount: measurement,
  providerTokens: measurement,
  failureReason: measurement,
  checkSummary: measurement,
  deliveryEvidence: measurement,
  acceptanceEvidence: measurement
}
```

所有 `measurement` 统一为：

```js
{ value: unknown, confidence: 'actual' | 'derived' | 'reported' | 'unavailable' }
```

缺失值严格使用 `{ value: null, confidence: 'unavailable' }`。只有显式记录的零值或 `false` 才能保留为零或 `false`；缺失 Token、人工介入、检查、阶段时间、交付或验收不能默认成零、成功或失败。

## 5. 正式资格与失败关闭

`formal-v1` observation 只有在没有排除原因时才 `eligible: true`。资格检查包括：

1. Request 为 unique、accepted、in-scope，并与 RootTask 双向绑定。
2. RootTask 明确绑定 V1.0 constitution、metric contract 和 statistical definition。
3. 可执行基线包含有效源事件、验收标准哈希、活动范围、正数首次冻结预算和合法预算来源。
4. 至少一个正式 schema 6 TaskRun；输入 TaskRun 与 RootTask 关联集合一致，契约绑定一致。
5. 已终态 TaskRun 必须在 RootTask 中有状态一致、`sourceConfidence: actual` 且带 `taskFinishedEventHash` 的结果；尚未终态的 TaskRun 可以留在 observed cohort，不伪造终态。
6. 如已交付，最新交付必须是带完整 commit、tree 和内部验证快照哈希的 Git artifact，且与对应 TaskRun 内部验证快照一致。
7. 如已有验收，必须来自用户，并绑定最新交付；旧交付的验收不能代表最新交付。
8. 外部检查或来源不明的验证快照不作为正式证据。

没有验收不会排除任务：`acceptedAt`、`firstPass` 和 `acceptanceEvidence` 保持 unavailable。失败、超时、阻塞、取消和未完成任务同样保留在正式 observed 描述中；其失败原因只能来自显式记录或当前状态的可复现派生。

常见失败关闭原因包括：

```text
duplicate-request
request-not-unique
request-not-accepted
request-not-in-scope
request-root-task-mismatch
executable-baseline-invalid
formal-task-run-missing
task-run-terminal-source-mismatch
latest-delivery-verification-mismatch
acceptance-latest-delivery-mismatch
external-checks-not-authoritative
mixed-task-run-variants
```

## 6. 时间、首次通过与聚合

- `durationMs`：仅在有一致且通过的用户验收时，由 `acceptedAt - receivedAt` 派生。
- `executionDurationMs`：仅在有一致且通过的用户验收时，由 `acceptedAt - executableBaselineAt` 派生。
- `firstPass`：只根据首次正式交付对应的首个用户验收事件派生；没有该事件时 unavailable。
- `reworkCount`：优先使用 RootTask 的显式 `substantiveReworkCount`，缺失时才聚合 TaskRun measurement。
- `humanInterventionCount`：聚合 TaskRun 的显式 human intervention 或 user correction measurement；任一 TaskRun 缺失则整体 unavailable。
- `providerTokens`：所有 TaskRun 都有有效 measurement 时求和，否则 unavailable。
- `checkSummary`：所有 TaskRun 的检查计数都可用时求和，否则 unavailable。

任务输入、TaskRun 关联、结果事件和摘要 observation 的顺序不会改变输出。

## 7. observed cohort 摘要

摘要顶层只报告：输入 observation 数、唯一 RootTask 数、实际纳入的唯一 RootTask 数、eligible formal RootTask 数、类别计数、排除项和限制。每个 `sampleClass` 有独立的：

- `sampleCount`；
- `eligibleCount`；
- `statisticsSampleCount`；
- T1/T2/T3/unavailable 档位分布；
- 每个 measurement 的 available、missing、actual、derived、reported 和 coverage；
- 仅用于描述的数值分位数。

正式类别的字段覆盖率和分位数只使用 `eligible` observation；其他类别各自在自己的隔离分区中描述。任一分区少于 5 个样本时完全不计算分位数。达到 5 个样本后，单个字段仍须至少 5 个可用数值，才按 nearest-rank 计算 P50、P90、P95；否则该字段保持 unavailable。

这些分位数不带正式指标语义，不得转换为宿主总体结论。

## 8. 集成约束

集成 Agent 可以在共享入口中读取并验证 Request、RootTask、TaskRun 后调用本模块，但不得让本模块扫描状态目录或写投影文件。若需要持久化，持久化层必须保持可删除重建，并继续以现有权威事件为唯一来源。

不得用 legacy、fixture、view-only、人工拼接的检查结果或重复 RootTask 补足 5 个真实 Alpha 样本。Alpha 阶段只收集 cohort，不自动 promotion，也不改变 V1.0 正式指标在宿主总体捕获缺失时为 unavailable 的结论。
