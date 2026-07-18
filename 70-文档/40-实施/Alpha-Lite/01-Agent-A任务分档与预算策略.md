# Agent A：任务分档与预算策略

> 在新的 Codex 对话中执行本文件。不要依赖生成本文件的旧对话。
> 本文件是实施任务包，不是新的执行权威源。
> 并行角色：A，可与 B、C、D 同时执行。
> 预算：T2，最多 2 小时。
> 基线：协调者提供的统一 `$integrationBase`。

## 1. 目标

实现一个纯策略模块，把任务事实转换为 T0、T0R、T1、T2、T3 档位、试运行预算、默认检查 profile 和需要人工确认的原因。模块不得创建 Request、RootTask 或 TaskRun，也不得读写 Git。

## 2. 允许写入的独占文件

```text
10-注册表/alpha-lite-policy.json
40-脚本/lib/alpha-lite-policy.mjs
60-测试/alpha-lite-policy.test.mjs
70-文档/20-流程/21-Alpha-Lite任务档位与预算策略.md
```

除以上四个文件外全部只读。尤其禁止修改：

```text
AGENTS.md
.ai/checks.json
40-脚本/task-lifecycle.mjs
40-脚本/lib/root-task.mjs
40-脚本/lib/task-run.mjs
40-脚本/lib/decision-gate.mjs
```

## 3. 必须复用的现有事实

- 只读问答和评估当前直接使用 `build-context`，不进入写生命周期。
- 正式 V1 写任务仍使用 Request、RootTask 和 TaskRun，不创建 Alpha 专用替代对象。
- RootTask 当前预算来源只接受 `user-agreed` 和 `cohort-baseline`。Alpha 配置属于用户预授权策略，集成时映射为 `user-agreed`，证据引用为 `user:alpha-lite-plan-approved-2026-07-19`。
- 文件数量和 diff 行数只是软信号；鉴权、安全、权限和迁移即使只有一行也必须是 T3。

## 4. 配置文件要求

`alpha-lite-policy.json` 至少包含：

```json
{
  "schemaVersion": 1,
  "policyId": "alpha-lite-v1",
  "mode": "alpha",
  "budgetsMs": {
    "T1": 1200000,
    "T2": 7200000,
    "T3": 28800000
  },
  "budgetAuthority": {
    "source": "user-agreed",
    "evidenceReference": "user:alpha-lite-plan-approved-2026-07-19"
  }
}
```

不得把这些值称为 historical baseline。配置必须失败关闭：未知 schema、未知档位、非正整数预算或未知模式均拒绝加载。

## 5. 分档规则

| 档位 | 任务 | 生命周期 | 默认验证 |
| --- | --- | --- | --- |
| T0 | 不依赖仓库事实的一般问答 | 无 | 无 |
| T0R | 依赖仓库事实的只读诊断、审计、解释 | 只解析上下文 | 无写检查 |
| T1 | 边界明确、可逆、低风险的局部修改 | 正式最小记录 | fast 或受影响定向检查 |
| T2 | 普通功能、一般 Bug、多文件但边界明确 | 正式标准记录 | standard |
| T3 | 高风险、跨仓、共享基础设施或不可逆操作 | 正式完整记录 | full；发布才 release |

以下任一信号必须直接升级到 T3，不能被文件少、diff 小或用户催促降级：

- 鉴权、授权、权限或安全策略；
- 密钥、敏感数据、隐私；
- 数据迁移、破坏性 Git、不可逆动作；
- 公共 API、兼容性、依赖或构建基础设施；
- 跨仓契约、生产环境或外部系统写入；
- 当前工作树存在并发写入且没有隔离；
- 自动检查不能覆盖已识别的重大风险；
- 用户明确要求完整验证或发布。

T1 只能在同时满足以下条件时成立：目标明确、低风险、可逆、无外部副作用、客观检查可覆盖、预计不超过 5 个文件和 150 行有效 diff。文件或行数越界时至少升级 T2，但不能据此自动判定 T3。

## 6. 模块接口

至少导出：

```js
loadAlphaLitePolicy(filePath)
classifyAlphaLiteTask(input, policy)
alphaLiteBudgetForTier(tier, policy)
```

`classifyAlphaLiteTask` 返回稳定结构：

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

输入不足以区分 T1/T2/T3 时不得猜低档，应返回 `requiresConfirmation: true`，并以 `unavailable` 表示不能可靠判断的值。

## 7. 必测场景

1. 一般知识问答为 T0。
2. 仓库状态审计为 T0R。
3. 单个普通 Markdown 修正为 T1/fast。
4. 局部业务 Bug 为 T2/standard。
5. 一行权限修改仍为 T3/full。
6. 数据迁移、跨仓、生产写入均为 T3。
7. 未知风险不会降级为 T1。
8. 预算准确读取，损坏配置失败关闭。
9. reasonCodes 排序稳定、去重，重复执行结果一致。
10. 模块不访问文件系统以外的目标仓库、不创建运行状态、不调用 Git。

## 8. 验证

迭代阶段只运行：

```powershell
node --test 60-测试/alpha-lite-policy.test.mjs
```

代码冻结后按当前正式生命周期执行一次 `standard`。如果因为新增文件尚未进入 `.ai/checks.json` 而回退 full，准确记录，禁止由本 Agent 修改检查清单。

## 9. 验收与提交

- 所有四个文件均在允许写集内。
- 纯策略输出无系统时间、随机数和隐藏副作用。
- 高风险信号全部失败关闭。
- 测试通过，工作树除本任务文件外干净。
- 建议提交信息：

  ```text
  feat(alpha-lite): add task tier and budget policy
  ```

- 不推送，不合并。按 00 号文档返回完整 handoff。

## 10. 停止条件

如果实现需要修改生命周期、gate、RootTask schema 或 AGENTS，停止并把所需接口写入 handoff，由集成 Agent处理。
