# Agent C：验证档位与检查策略

> 在新的 Codex 对话中执行本文件。不要依赖生成本文件的旧对话。
> 本文件是实施任务包，不是新的执行权威源。
> 并行角色：C，可与 A、B、D 同时执行。
> 预算：T2，最多 2 小时。
> 基线：协调者提供的统一 `$integrationBase`。

## 1. 目标

实现一个纯验证决策模块，根据任务档位、风险信号、修改类型和执行阶段，返回风险匹配的检查 profile、升级原因和不可降级原因。模块只做决策，不执行检查、不读取 Git、不缓存结果。

## 2. 允许写入的独占文件

```text
40-脚本/lib/alpha-lite-check-policy.mjs
60-测试/alpha-lite-check-policy.test.mjs
70-文档/20-流程/23-Alpha-Lite验证档位与检查策略.md
```

禁止修改：

```text
.ai/checks.json
40-脚本/run-checks.mjs
40-脚本/lib/check-plan.mjs
40-脚本/lib/check-executor.mjs
40-脚本/lib/task-run.mjs
60-测试/check-plan.test.mjs
60-测试/check-executor.test.mjs
```

## 3. 必须复用的现有事实

- `.ai/checks.json` 已支持 profile、required、impacts 和 `impactAware`。
- `check-plan.mjs` 已能让 standard 按影响文件选择定向检查，并对未知/共享文件回退 full。
- `finish` 已把内部检查与 gate、Git 工作树和验证快照绑定。
- 当前不建设跨 TaskRun 缓存或通用依赖图。
- 代码冻结前可以运行定向迭代检查；权威最终 profile 只运行一次。

## 4. 决策规则

### 4.1 默认档位

| 任务 | 默认 profile |
| --- | --- |
| T0/T0R | `null` |
| T1 纯文档、静态元数据 | `fast` |
| T1 局部运行时代码 | `standard` |
| T2 普通功能或一般 Bug | `standard` |
| T3 高风险 | `full` |
| 明确发布/部署 | `release` |

### 4.2 永不自动降级

以下任一信号要求至少 `full`，不得根据 diff 小、历史通过或用户催促降级：

- authentication、authorization、permission、security；
- secret、privacy、sensitive-data；
- database/data migration、destructive operation；
- public API、compatibility、shared infrastructure；
- dependency、build configuration、CI 基础设施；
- cross-repository contract；
- production/external side effect；
- authority baseline 或自动执行规则；
- 未匹配的共享文件、未知影响或 required 检查缺失。

`release` 只在用户明确发布或部署时使用，不能仅因 T3 自动升级为 release。

### 4.3 阶段规则

- `iteration`：只返回受影响的定向检查建议，不宣称最终通过。
- `final`：代码冻结后返回一个权威 profile。
- 同一 TaskRun、同一 snapshot、同一 plan 已有 actual 内部最终检查时，返回 `duplicateFinal: true`；调用方应停止重复执行。
- 外部、人工或其他 TaskRun 的检查结果不能作为 `duplicateFinal` 依据。
- 失败后代码未变化时，可以建议只重跑失败项；代码、检查计划或共享前置变化时必须重新规划。

本模块只输出决策，不实现检查结果复用。集成 Agent 不得把 `duplicateFinal` 扩展为跨 TaskRun 缓存。

## 5. 模块接口

至少导出：

```js
selectAlphaLiteCheckPolicy(input)
assertAlphaLiteCheckPolicy(decision)
```

稳定返回结构：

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

输入至少能够表达：tier、changeKinds、riskSignals、unknownImpacts、sharedFiles、releaseRequested、phase、snapshotHash、planHash 和已有内部最终检查摘要。

## 6. 必测场景

1. T1 文档任务为 fast。
2. T1 运行时代码和 T2 为 standard。
3. T3 为 full，明确发布才为 release。
4. 一行权限修改仍为 full。
5. 未知文件和共享基础设施回退 full。
6. required 检查不能被档位过滤掉。
7. 相同 TaskRun/snapshot/plan 的内部 final 标记重复。
8. 外部 checks、不同 TaskRun 或不同 snapshot 不可复用。
9. 无代码变化的单项失败可以建议只重跑失败项。
10. 代码或计划变化后 `rerunFailedOnly` 为 false。
11. reasonCodes 稳定排序和去重。
12. 模块无命令执行、文件写入和 Git 调用。

## 7. 验证

```powershell
node --test 60-测试/alpha-lite-check-policy.test.mjs
```

代码冻结后执行一次 `standard`。新测试未映射导致回退时，只记录，不修改共享检查配置。

## 8. 验收与提交

- 所有高风险信号均可复现地失败关闭。
- 不把测试数量少或运行快等同于验证充分。
- 不实现跨 TaskRun 缓存。
- 建议提交信息：

  ```text
  feat(alpha-lite): add risk-based check policy
  ```

- 不推送、不合并，按 00 号文档交接。

## 9. 停止条件

如果需要修改检查清单、runner、TaskRun 或现有 plan 才能完成，停止并提交接口需求，由集成 Agent处理。
