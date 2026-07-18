# Agent B：最小数据与 Alpha 样本投影

> 在新的 Codex 对话中执行本文件。不要依赖生成本文件的旧对话。
> 本文件是实施任务包，不是新的执行权威源。
> 并行角色：B，可与 A、C、D 同时执行。
> 预算：T2，最多 2 小时。
> 基线：协调者提供的统一 `$integrationBase`。

## 1. 目标

实现一个纯投影模块，从已经读取并验证的 Request、RootTask 和 TaskRun 当前视图生成最小 Alpha 样本。模块不扫描状态目录、不读取 legacy Outcome、不写回源对象，也不计算正式总体北极星结论。

## 2. 允许写入的独占文件

```text
40-脚本/lib/alpha-lite-observation.mjs
60-测试/alpha-lite-observation.test.mjs
70-文档/20-流程/22-Alpha-Lite最小数据与样本口径.md
```

禁止修改所有现有生命周期和指标文件，尤其是：

```text
40-脚本/lib/request-intake.mjs
40-脚本/lib/root-task.mjs
40-脚本/lib/task-run.mjs
40-脚本/lib/metric-report.mjs
40-脚本/lib/outcome.mjs
40-脚本/task-lifecycle.mjs
```

## 3. 数据原则

1. 正式样本单位是 RootTask，不按 TaskRun 数量刷样本。
2. TaskRun 必须聚合回 RootTask；同一 RootTask 不能同时出现在 baseline 和 candidate。
3. legacy、view-only、机械测试和正式 V1 样本必须显式区分。
4. 缺失值使用 `{ value: null, confidence: 'unavailable' }`，不能写成 0、false 或成功。
5. 用户验收只能来自明确验收事件，不用 commit、测试通过或 AI 自评代替。
6. 当前宿主总体请求捕获不可验证；只输出 `observed-alpha-cohort`，不能输出正式总体承接率。
7. 投影可删除重建，不成为新的权威账本。

## 4. 最小样本结构

至少输出：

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

`measurement` 统一为：

```js
{ value: unknown, confidence: 'actual' | 'derived' | 'reported' | 'unavailable' }
```

## 5. 模块接口

至少导出：

```js
buildAlphaLiteObservation({ request, rootTask, taskRuns })
validateAlphaLiteObservation(observation)
summarizeObservedAlphaCohort(observations)
```

`summarizeObservedAlphaCohort` 只能提供描述性事实：样本数量、档位分布、可用字段覆盖率、实际/缺失计数。样本少于 5 时不计算分位数；任何情况下都不得把 observed cohort 称为宿主总体。

## 6. 资格判断

正式 Alpha 样本至少要求：

- Request 唯一、accepted、in-scope；
- RootTask 明确绑定 V1.0 契约；
- 冻结有效基线和预算；
- 至少一个正式 TaskRun；
- TaskRun 终态与 RootTask 精确源事件绑定；
- 最新交付绑定验证快照一致的 commit；
- 用户验收如缺失则 `acceptedAt` 和 `firstPass` 保持 unavailable，不能排除任务。

以下对象必须排除出正式 Alpha 分析并保留原因：legacy、机械 fixture、重复 RootTask、缺失源事件绑定、伪造外部检查、验收与最新交付不一致。

## 7. 必测场景

1. 完整正式 RootTask 生成 eligible 样本。
2. 一个 RootTask 多个 TaskRun 仍只生成一个样本。
3. legacy 与 mechanical 明确分类且不进入正式 cohort。
4. 没有验收时保持 unavailable，不伪造失败或成功。
5. 失败、超时、未完成任务仍留在 observed 分母描述中。
6. 缺少 Token、人工介入或阶段时间时覆盖率下降，不写 0。
7. latest delivery 与 acceptance 不一致时失败关闭。
8. 4 个样本不计算 P50/P90/P95；达到门槛后才允许计算已定义字段的分位数。
9. 输入顺序变化不改变投影和摘要。
10. 模块不访问状态目录、不写文件、不调用 Git。

## 8. 验证

```powershell
node --test 60-测试/alpha-lite-observation.test.mjs
```

代码冻结后按当前生命周期执行一次 `standard`。如果检查映射尚未包含新测试，记录回退，不修改 `.ai/checks.json`。

## 9. 验收与提交

- 投影只依赖显式传入的权威对象。
- legacy、机械测试、正式样本在类型和统计上完全隔离。
- 缺失数据不被默认值掩盖。
- 不输出正式总体承接率或北极星通过率。
- 建议提交信息：

  ```text
  feat(alpha-lite): add minimal observation projection
  ```

- 不推送、不合并，按 00 号文档交接。

## 10. 停止条件

如果必须修改 RootTask/TaskRun schema、状态目录或指标报告才能完成，停止并将所需接线写入 handoff，交给集成 Agent。
