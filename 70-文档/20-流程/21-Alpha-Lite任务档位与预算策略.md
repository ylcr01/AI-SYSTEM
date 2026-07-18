# Alpha-Lite 任务档位与预算策略

状态：Alpha 试运行；纯策略已实现，尚未接入共享生命周期入口

## 1. 目标与边界

Alpha-Lite 策略把调用方已经确认的任务事实转换为档位、试运行预算、默认检查 profile 和确认信号。它不创建 Request、RootTask 或 TaskRun，不读取 Git，不执行检查，也不写入任何运行状态。

正式 V1 写任务仍使用现有 Request、RootTask、TaskRun、gate、finish、deliver、risk 和 accept 流程。T0、T0R 只影响调用方是否解析仓库上下文，不建立写 TaskRun。共享入口接线、持久化和兼容迁移由后续集成任务负责。

## 2. 配置

配置文件为 `10-注册表/alpha-lite-policy.json`。当前 Alpha 试运行预算为：

| 档位 | 预算 | 来源 |
| --- | ---: | --- |
| T1 | 20 分钟 | `user-agreed` |
| T2 | 2 小时 | `user-agreed` |
| T3 | 8 小时 | `user-agreed` |

统一证据引用是 `user:alpha-lite-plan-approved-2026-07-19`。这些值是试运行上限，不是 historical baseline，也不是已验证 KPI。

加载配置时失败关闭：`schemaVersion` 只能是 `1`，`policyId` 只能是 `alpha-lite-v1`，`mode` 只能是 `alpha`；预算只能包含 T1、T2、T3，且每项必须为正整数；预算来源与证据引用必须匹配当前用户预授权。

## 3. 分类输入

`classifyAlphaLiteTask(input, policy)` 接收以下任务事实：

```js
{
  writeTask: boolean,
  repositoryFactsRequired?: boolean,
  changeKind?: 'documentation' | 'localized-maintenance' | 'bug-fix'
    | 'feature' | 'infrastructure',
  scopeClear?: boolean,
  riskKnown?: boolean,
  lowRisk?: boolean,
  reversible?: boolean,
  externalSideEffects?: boolean,
  checksCanCover?: boolean,
  estimatedFiles?: number,
  estimatedDiffLines?: number,
  highRiskSignals?: string[]
}
```

只读任务由 `repositoryFactsRequired` 区分 T0 和 T0R。写任务必须提供足以判断作用域、风险、可逆性、外部副作用和检查覆盖度的事实。用于判断 T1 的文档或局部维护任务还必须提供低风险结论、预计文件数和有效 diff 行数。

## 4. 档位规则

| 档位 | 判定 | 默认检查 | 预算 |
| --- | --- | --- | ---: |
| T0 | 不依赖仓库事实的一般问答 | 无 | 无 |
| T0R | 依赖仓库事实的只读诊断、审计或解释 | 无写检查 | 无 |
| T1 | 明确、低风险、可逆、无外部副作用、检查可覆盖，且不超过 5 个文件和 150 行的文档或局部维护 | `fast` | 20 分钟 |
| T2 | 普通功能、一般 Bug，或超过 T1 软上限但没有 T3 信号 | `standard` | 2 小时 |
| T3 | 高风险、共享基础设施、跨仓、生产、不可逆，或事实不足不能可靠分类 | `full`；发布为 `release` | 8 小时 |

以下 `highRiskSignals` 直接进入 T3，文件少或 diff 小不能降级：

- `auth-or-authorization`、`security-policy`；
- `sensitive-data`、`privacy`；
- `data-migration`、`destructive-git`、`irreversible-action`；
- `public-api`、`compatibility`、`dependency-change`、`build-infrastructure`；
- `cross-repository`、`production-environment`、`external-system-write`；
- `concurrent-write-unisolated`、`major-risk-uncovered`；
- `full-verification-requested`、`release-requested`。

此外，`reversible: false`、`externalSideEffects: true` 和 `checksCanCover: false` 会分别规范化为对应 T3 信号。高风险结果要求确认；事实缺失、作用域不清或风险未知也返回 T3、`requiresConfirmation: true` 和 `confidence: unavailable`，不得猜测较低档位。

## 5. 稳定输出

分类输出固定为：

```js
{
  schemaVersion: 1,
  tier: 'T0' | 'T0R' | 'T1' | 'T2' | 'T3',
  writeTask: boolean,
  checkProfile: null | 'fast' | 'standard' | 'full' | 'release',
  budgetMs: number | null,
  budgetSource: null | 'user-agreed',
  budgetEvidenceReference: string | null,
  requiresConfirmation: boolean,
  reasonCodes: string[],
  confidence: 'actual' | 'derived' | 'unavailable'
}
```

`reasonCodes` 总是去重并按字典序排列，相同输入和配置重复执行会得到相同结果。策略不读取系统时间、不使用随机数，不产生隐藏副作用。

## 6. 接口

- `loadAlphaLitePolicy(filePath)`：读取调用方明确指定的 JSON 文件，校验并返回规范化策略；损坏或未知配置抛错。
- `classifyAlphaLiteTask(input, policy)`：根据任务事实返回稳定分类，不创建生命周期对象。
- `alphaLiteBudgetForTier(tier, policy)`：T0、T0R 返回 `null`，T1、T2、T3 返回已校验预算；未知档位抛错。

## 7. 集成约束

集成入口应先收集可审计的任务事实，再调用本策略。T1、T2、T3 仍按正式 V1 流程创建记录；配置中的预算来源在 RootTask 冻结时映射为 `user-agreed` 并保留证据引用。`requiresConfirmation` 只能转成现有 gate 信号，不得增加 Alpha 专用状态机。

本模块不负责运行检查。profile 到实际检查的失败关闭选择、最终验证快照、提交树绑定和交付记录仍由现有生命周期及后续集成模块负责。

## 8. 验证

定向测试：

```powershell
node --test 60-测试/alpha-lite-policy.test.mjs
```

代码冻结后由正式 TaskRun 执行一次 `standard` 最终 profile。新增文件在接入 `.ai/checks.json` 前可能只命中现有静态检查；Agent A 不修改共享检查清单。
