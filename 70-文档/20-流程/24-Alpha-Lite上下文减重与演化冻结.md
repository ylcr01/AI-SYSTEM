# Alpha-Lite 上下文减重与演化冻结

状态：Alpha-Lite 独立治理策略；集成接线前不改变既有生命周期和演化实现。

## 1. 边界

`40-脚本/lib/alpha-lite-governance.mjs` 只接收调用方已经解析出的结构化候选，返回可解释的选择或决策。模块不读取文件、不调用 Git、不扫描注册表、不写 TaskRun 或演化状态，也不修改 V1.0 权威基线。共享入口、持久化和 CLI 接线由后续集成任务完成。

## 2. 最小上下文选择

调用：

```js
selectAlphaLiteContext({
  candidates,
  knowledgeOperation,
  currentFingerprint,
  previousFingerprint,
  confidence
})
```

`candidates` 是调用方已定位的候选数组。每项至少包含 `kind` 和 `reference`；重复规则用相同 `identity` 标识。项目或模板事实只有在 `relevant: true` 时进入热路径，Skill 只有在 `matched: true` 且提供 `skillId` 时进入。可用 kind：

- 热路径：`root-agents`、`project-rule`、`project-fact`、`direct-code`、`direct-config`、`direct-test`、`template-rule`、`template-fact`、`skill`。
- 冷路径：`online-document`、`knowledge`、`governance-history`、`registered-project`、`registered-template`。

相同 `identity` 只保留一项，优先级依次体现直接项目事实、项目局部事实、根规则和模板回退；同优先级取较新的 `updatedAt`。模板不能覆盖项目代码、配置或测试事实。未识别 kind 失败关闭到 `exclude`，不会触发扫描。

知识治理 Skill 必须显式标记 `skillCategory: 'knowledge-governance'`。只有 `knowledgeOperation` 为 `curate`、`promote`、`archive`、`deduplicate` 或 `index-maintenance` 时加载；`audit`、讨论和解释均不加载。没有命中 Skill 时 `selectedSkills` 为空。

刷新指纹字段为 `target`、`cwd`、`gitHead`、`scopeHash` 和 `ruleIdentityHash`。没有历史指纹或任一字段变化时 `requiresRefresh` 为 `true`；全部未变时复用已经验证的上下文。`confidence` 仅透传显式的 `actual`、`derived` 或 `unavailable`；调用方未提供时，有候选为 `derived`，无候选为 `unavailable`。

返回结构：

```js
{
  schemaVersion: 1,
  include: [{ kind, reference, reasonCode }],
  exclude: [{ kind, reference, reasonCode }],
  selectedSkills: [],
  requiresRefresh: true,
  confidence: 'derived'
}
```

## 3. 演化动作决策

调用：

```js
decideAlphaLiteEvolutionAction({
  mode,
  action,
  evidenceClass,
  mechanicalFixture,
  promotionAuthorized,
  targetWasPromoted
})
```

- `mode` 为 `alpha` 或 `normal`，默认 `alpha`。
- `action` 为 `collect`、`evaluate`、`promote`、`reject` 或 `rollback`，默认 `collect`。
- `evidenceClass` 为 `formal-effect`、`mechanical-test` 或 `unavailable`。

Alpha 模式允许 candidate 收集和描述性 evaluate；正式效果 promote 一律失败关闭，并返回 `alpha-formal-promotion-frozen` 与 `independent-unfreeze-required`。未来解除冻结必须另立任务，具备真实 baseline/candidate cohort 和宿主分母，并由用户确认，不能由本函数的单次调用放开。

机械证据只有在既有演化边界已验证隔离后才能传 `mechanicalFixture: true`；缺少该标记时 collect、evaluate、promote 和 rollback 失败关闭。明确隔离的 fixture 可以继续测试 promotion，但结果始终保持 `mechanical-test`，不得计入正式效果证据。reject 即使面对无效机械来源也允许，以便保留拒绝证据；rollback 只有 `targetWasPromoted: true` 时允许。normal 模式只有调用方已按既有机制给出 `promotionAuthorized: true` 才允许 promote，本模块不新增权限。

返回结构：

```js
{
  schemaVersion: 1,
  mode: 'alpha',
  action: 'collect',
  allowed: true,
  reasonCodes: ['candidate-collection-allowed'],
  evidenceClass: 'formal-effect',
  requiresUserConfirmation: false
}
```

正式 promote 和已允许的正式 rollback 会标记 `requiresUserConfirmation: true`；该字段不替代现有 gate、promotion 或 rollback 门禁。

## 4. 集成约束

1. 调用方负责按根 AGENTS、项目事实和路由结果构造候选；不得把本模块变成全盘扫描入口。
2. `include` 只是读取建议，不代表授权；写入仍受当前 RootTask、TaskRun 和 gate 控制。
3. `allowed` 只是治理策略结果，不执行动作，也不替代既有演化证据校验和仓库确认。
4. 正式总体指标在宿主请求分母缺失时继续为 `unavailable`；机械 fixture 不得进入正式 cohort。
5. 当前 TaskRun/RootTask 的验证记录仍按既有生命周期生成；本模块不阻止该记录，也不另建证据模型。

## 5. 验证

定向测试：

```powershell
node --test 60-测试/alpha-lite-governance.test.mjs
```

代码冻结后由正式 TaskRun 执行一次 `standard` profile。集成后还需由集成 Agent 验证共享入口接线和完整回归。
