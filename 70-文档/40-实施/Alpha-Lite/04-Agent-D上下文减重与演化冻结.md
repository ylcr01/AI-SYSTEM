# Agent D：上下文减重与演化冻结策略

> 在新的 Codex 对话中执行本文件。不要依赖生成本文件的旧对话。
> 本文件是实施任务包，不是新的执行权威源。
> 并行角色：D，可与 A、B、C 同时执行。
> 预算：T2，最多 2 小时。
> 基线：协调者提供的统一 `$integrationBase`。

## 1. 目标

实现一个纯治理策略模块，回答两件事：本次任务最少应该加载哪些上下文；Alpha 模式下演化动作是 collect、evaluate、promote、reject 还是 rollback。模块不直接读取所有文档、不修改 AGENTS、不执行 Git，也不写演化状态。

## 2. 允许写入的独占文件

```text
40-脚本/lib/alpha-lite-governance.mjs
60-测试/alpha-lite-governance.test.mjs
70-文档/20-流程/24-Alpha-Lite上下文减重与演化冻结.md
```

禁止修改：

```text
AGENTS.md
40-脚本/build-context.mjs
40-脚本/lib/context-builder.mjs
40-脚本/lib/routing.mjs
40-脚本/lib/evolution.mjs
40-脚本/manage-evolution.mjs
20-能力模块/**
30-知识库/**
```

## 3. 上下文策略

策略必须遵守：

1. 同一规则只加载一次，最近且更具体的项目事实优先。
2. 普通任务只加载根 AGENTS、目标仓库局部规则、直接代码/配置/测试和命中的 Skill。
3. 不扫描所有注册项目、模板、Skill、知识和治理文档。
4. 无明确 Skill 命中时允许零 Skill。
5. 讨论、解释和审计知识治理不加载知识治理 Skill；只有实际沉淀、晋升、归档、去重和索引维护才加载。
6. 项目事实高于模板；模板绑定不允许覆盖项目代码和测试事实。
7. 长对话中已验证且未变化的上下文不重复解析；目标、cwd、Git HEAD、范围或规则身份变化时重新解析。
8. 热路径只保留权限、事实优先级、任务分档、gate、验证和交付边界；在线文档、知识晋升细节和历史说明属于冷路径。

输出应包含 `include`、`exclude` 和原因，而不是直接读取文件。

## 4. Alpha 演化策略

Alpha 模式的正式效果演化采用：

| 动作 | 是否允许 | 说明 |
| --- | --- | --- |
| 生成验证记录 | 允许 | 绑定当前 TaskRun/RootTask 事实 |
| 生成 candidate | 允许 | 只收集，不进入热路径 |
| 描述性 evaluate | 允许 | 明确 observed cohort 和不足 |
| formal promote | 禁止 | 缺少真实 baseline/candidate 和宿主分母 |
| universal promoted | 禁止 | 现有跨模板强证据规则仍失败关闭 |
| reject | 允许 | 保留拒绝证据 |
| rollback | 允许 | 只回滚已经真实晋升的对象 |
| mechanical-test promotion | 仅测试 fixture | 不得计入正式效果证据 |

策略不得删除既有 promotion、reject、rollback 机制；只在 `mode: alpha` 时阻止新的正式自动晋升。未来解除 collect-only 必须由独立任务、真实 cohort 和用户确认完成。

## 5. 模块接口

至少导出：

```js
selectAlphaLiteContext(input)
decideAlphaLiteEvolutionAction(input)
```

上下文返回：

```js
{
  schemaVersion: 1,
  include: [{ kind, reference, reasonCode }],
  exclude: [{ kind, reference, reasonCode }],
  selectedSkills: string[],
  requiresRefresh: boolean,
  confidence: 'actual' | 'derived' | 'unavailable'
}
```

演化返回：

```js
{
  schemaVersion: 1,
  mode: 'alpha' | 'normal',
  action: 'collect' | 'evaluate' | 'promote' | 'reject' | 'rollback',
  allowed: boolean,
  reasonCodes: string[],
  evidenceClass: 'formal-effect' | 'mechanical-test' | 'unavailable',
  requiresUserConfirmation: boolean
}
```

## 6. 必测场景

1. 普通 Web Bug 只选择 Web Skill 和项目事实。
2. 治理审计不加载知识治理 Skill。
3. 明确经验沉淀才加载知识治理。
4. 重复中央/项目/模板规则只保留最高优先级事实并解释排除原因。
5. Git HEAD 或目标范围变化要求刷新。
6. Alpha formal promote 一律拒绝。
7. candidate 收集和描述性 evaluate 允许。
8. mechanical fixture 明确隔离。
9. reject/rollback 不被误禁用。
10. normal 模式不由本模块自行扩大 promotion 权限。
11. 结果稳定、去重、无文件系统扫描和 Git 副作用。

## 7. 验证

```powershell
node --test 60-测试/alpha-lite-governance.test.mjs
```

代码冻结后执行一次 `standard`；不修改共享检查配置。

## 8. 验收与提交

- 热路径选择结果最小且理由可解释。
- Alpha collect-only 与机械测试隔离可复现。
- V1.0 权威基线没有变化。
- 建议提交信息：

  ```text
  feat(alpha-lite): add context and evolution policy
  ```

- 不推送、不合并，按 00 号文档交接。

## 9. 停止条件

如果需要直接压缩 AGENTS、修改 Skill、改变 promotion 代码或删除历史文档，停止并提交具体接线建议，由集成 Agent统一完成。
