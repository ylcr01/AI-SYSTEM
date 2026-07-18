# Alpha-Lite 验证档位与检查策略

状态：Alpha 纯决策模块已实现，尚未接入共享生命周期入口

## 1. 目标与边界

`40-脚本/lib/alpha-lite-check-policy.mjs` 只根据任务档位、修改类型、风险信号、执行阶段和已有内部检查摘要生成验证决策。它不执行检查、不读取 Git、不写文件、不缓存结果，也不修改 `check-plan.mjs` 或 `check-executor.mjs` 的既有职责。

现有事实继续有效：

- `.ai/checks.json` 定义 profile、required、impacts 和 `impactAware`；
- `check-plan.mjs` 在 `standard` 下选择 required 与受影响检查，未知影响回退 `full`；
- `finish` 负责将最终内部检查绑定到 gate、Git 工作树和验证快照；
- Alpha 阶段不建设跨 TaskRun 缓存、通用依赖图或后台检查调度器。

## 2. 接口

模块导出：

```js
selectAlphaLiteCheckPolicy(input)
assertAlphaLiteCheckPolicy(decision)
```

`input` 结构：

```js
{
  tier: 'T0' | 'T0R' | 'T1' | 'T2' | 'T3',
  changeKinds: Array<'documentation' | 'static-metadata' | 'runtime-code' | string>,
  riskSignals: Array<string | { code: string }>,
  unknownImpacts: boolean,
  sharedFiles: boolean | string[],
  requiredChecksMissing: boolean,
  releaseRequested: boolean,
  phase: 'iteration' | 'final',
  taskId: string,
  snapshotHash: string,
  planHash: string,
  sharedPrerequisitesChanged: boolean,
  previousCheck: {
    taskId: string,
    phase: 'iteration' | 'final',
    provenance: 'internal' | 'external' | 'manual',
    confidence: 'actual' | 'derived' | 'unavailable',
    snapshotHash: string,
    planHash: string,
    status: 'passed' | 'failed',
    failedCheckNames: string[]
  }
}
```

除 `tier` 和 `phase` 外，字段均可省略。T1 只有在 `changeKinds` 非空且全部为 `documentation` 或 `static-metadata` 时才使用 `fast`；空或未知修改类型按运行时不确定性使用 `standard`。

返回结构固定为：

```js
{
  schemaVersion: 1,
  phase: 'iteration' | 'final',
  requestedProfile: null | 'fast' | 'standard' | 'full' | 'release',
  effectiveProfile: null | 'fast' | 'standard' | 'full' | 'release',
  duplicateFinal: boolean,
  rerunFailedOnly: boolean,
  escalationReasonCodes: string[],
  nonDowngradableReasonCodes: string[],
  confidence: 'actual' | 'derived' | 'unavailable'
}
```

reason code 始终按字典序排序并去重。`assertAlphaLiteCheckPolicy` 验证结构与上述稳定性，并返回原对象；无效决策会抛错。

## 3. 默认 profile

| 条件 | `requestedProfile` |
| --- | --- |
| T0 / T0R | `null` |
| T1 纯文档、静态元数据 | `fast` |
| T1 局部运行时代码或修改类型不明 | `standard` |
| T2 普通功能或一般 Bug | `standard` |
| T3 高风险 | `full` |
| 用户明确发布或部署 | `release` |

T3 只要求 `full`。只有 `releaseRequested: true` 才选择 `release`，不能把高风险本身解释为发布授权。

## 4. 失败关闭与不可降级

下列 `riskSignals` 至少要求 `full`：

- `authentication`、`authorization`、`permission`、`security`；
- `secret`、`privacy`、`sensitive-data`；
- `database-migration`、`data-migration`、`destructive-operation`；
- `public-api`、`compatibility`、`shared-infrastructure`；
- `dependency`、`build-configuration`、`ci-infrastructure`；
- `cross-repository-contract`；
- `production-side-effect`、`external-side-effect`；
- `authority-baseline`、`automatic-execution-rule`。

`unknownImpacts: true`、非空 `sharedFiles`、`requiredChecksMissing: true` 也至少要求 `full`。未识别的风险信号不会被忽略，而是归一为 `unrecognized-risk-signal` 并回退 `full`。diff 行数、历史通过或用户催促都不是降级输入。

`escalationReasonCodes` 只记录使 `effectiveProfile` 高于默认请求档位的原因；`nonDowngradableReasonCodes` 还会记录默认已是高档位的 `tier-t3` 和 `release-requested`。

## 5. 阶段与结果复用边界

- `iteration` 给出代码冻结前的定向检查档位建议，不声明最终通过。
- `final` 给出代码冻结后的唯一权威 profile。
- 只有 `previousCheck` 同时满足同一 TaskRun、同一 snapshot、同一 plan、`provenance: 'internal'`、`confidence: 'actual'` 且自身阶段为 `final`，才返回 `duplicateFinal: true`。
- 外部、人工、其他 TaskRun 或不同 snapshot/plan 的结果不能标记重复。
- 同一实际内部检查失败、snapshot 和 plan 未变化、共享前置未变化且存在失败项时，返回 `rerunFailedOnly: true`。
- snapshot、plan 或共享前置任一变化，`rerunFailedOnly` 都为 `false`，调用方必须重新规划。

`duplicateFinal` 和 `rerunFailedOnly` 只是决策信号。调用方负责停止重复执行或安全重跑失败项；本模块不保存、执行或复用检查结果，更不能扩展为跨 TaskRun 缓存。

## 6. 集成要求

1. 集成 Agent 在共享入口把运行时事实转换为本接口，不修改本模块的纯决策边界。
2. `iteration` 只运行受影响的定向检查；代码冻结后通过 `finish --execute-checks --check-profile <profile>` 运行一次最终 profile。
3. required 检查如果无法纳入请求档位，必须传入 `requiredChecksMissing: true`，失败关闭到 `full`。
4. 检查清单映射缺失由既有 plan 回退 `full`；不得为了避免回退而在本任务修改共享清单。
5. `release` 仍要求用户对具体发布或部署动作明确授权，本策略结果不产生外部写入权限。

## 7. 验证

独立测试：

```powershell
node --test 60-测试/alpha-lite-check-policy.test.mjs
```

测试覆盖默认档位、全部已知高风险信号、未知影响、共享文件、required 检查缺失、重复 final、失败项重跑、reason code 稳定性和模块无执行/文件写入/Git 调用。
