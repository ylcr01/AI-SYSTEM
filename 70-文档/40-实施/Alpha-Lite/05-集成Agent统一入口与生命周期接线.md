# 集成 Agent：统一入口与生命周期接线

> 在新的 Codex 对话中执行本文件。不要依赖生成本文件的旧对话。
> 本文件是实施任务包，不是新的执行权威源。
> 串行角色：Integration。A～D 未全部完成和合入前不得启动。
> 预算：T3，最多 8 小时。
> 本任务修改共享核心文件，必须使用独立集成 worktree 和 `full` 最终验证。

## 1. 前置条件

协调者必须先完成：

1. 从统一 `$integrationBase` 创建 `codex/alpha-lite-integration` worktree。
2. 按 A、B、C、D 顺序 cherry-pick 四个完整提交。
3. 确认没有冲突、工作树干净、四个独立测试均通过。
4. 提供四个 commit SHA 和导出接口 handoff。

缺少任一提交、模块文件被手工复制或 HEAD 含未知提交时停止。

## 2. 目标

把四个纯策略模块接入现有 V1 生命周期，降低用户交互和不必要流程，但不建立第二套生命周期、不修改 V1.0 权威基线、不伪造正式指标。

目标热路径：

```text
T0   → 直接回答
T0R  → build-context → 定向读取 → 回答
T1-3 → 后台自动执行现有 request/decide/baseline/start
      → gate
      → 实施与定向检查
      → finish 执行一次最终 profile
      → commit → deliver → risk → 用户 accept
```

用户默认只在业务歧义、权限扩大、不可逆/外部副作用、范围变化和风险接受时被询问。预算、ID 和普通内部检查不再作为用户仪式。

## 3. 允许写入的独占文件

集成 Agent 是以下共享文件的唯一写入者：

```text
AGENTS.md
.ai/checks.json
40-脚本/task-lifecycle.mjs
40-脚本/build-context.mjs
40-脚本/run-checks.mjs
40-脚本/manage-evolution.mjs
40-脚本/lib/context-builder.mjs
40-脚本/lib/routing.mjs
40-脚本/lib/request-intake.mjs
40-脚本/lib/root-task.mjs
40-脚本/lib/task-run.mjs
40-脚本/lib/check-plan.mjs
40-脚本/lib/metric-report.mjs
40-脚本/lib/evolution.mjs
60-测试/cli.test.mjs
60-测试/context-builder.test.mjs
60-测试/routing.test.mjs
60-测试/request-intake.test.mjs
60-测试/root-task.test.mjs
60-测试/check-plan.test.mjs
60-测试/metric-report.test.mjs
60-测试/evolution-authority.test.mjs
70-文档/10-架构/41-AI软件工程操作系统V1.0实现对齐矩阵.md
70-文档/20-流程/15-AI研发操作系统用户架构与维护手册.md
```

只有确有必要的文件才修改，不要求触碰清单全部文件。禁止修改：

```text
70-文档/10-架构/40-AI软件工程操作系统V1.0权威基线.md
40-脚本/lib/authority-baseline.mjs
Agent A～D 的模块、独立测试和 21～24 号文档
任何外部项目或模板仓库
```

若 A～D 模块存在缺陷，不直接编辑其文件；把问题退回原 Agent。只允许在共享文件中做最小适配，且不得掩盖模块错误。

## 4. 实施工作包

### 4.1 后台任务分档

- `build-context` 在不扩大读取范围的前提下调用 A 模块，返回 Alpha-Lite 建议：tier、预算、检查 profile、确认要求和 reasonCodes。
- T0/T0R 不创建正式写 TaskRun。
- T1/T2/T3 继续使用现有正式 V1 对象，不增加 AlphaRootTask 或 LiteTask。
- gate 发现新风险后必须重新分类；只能升级或保持，不得无证据降级。

### 4.2 预算去仪式化

- 读取 `10-注册表/alpha-lite-policy.json`。
- T1/T2/T3 使用用户已预授权的预算策略，写入现有 `user-agreed` 来源，并保存策略 ID 和证据引用。
- 不再逐任务向用户询问预算，除非：策略缺失、预算需调整、范围实质变化或预计超限。
- 不把试运行策略标为 cohort-baseline、historical 或 calibrated。

### 4.3 保留现有命令，不新建第二套状态机

- 默认继续使用现有 `request-receive`、`request-decide`、`baseline-freeze`、`start`、`gate`、`finish`、`deliver`、`risk-record` 和 `accept`。
- 通过根规则让 AI 在后台连续调用可确定步骤，用户无需逐条触发。
- 第一轮不实现新的事务型 `alpha-start`/`alpha-finish` 聚合命令；只有真实观测证明命令往返仍是主要瓶颈时再独立评估。
- `legacy-start` 继续禁止普通任务使用。

### 4.4 最小字段接线

在保持兼容读取的前提下，为新任务保存：

- `workflowTier: T1|T2|T3`；
- `policyId: alpha-lite-v1`；
- `acceptanceCriteriaSource: user_defined|ai_extracted|human_confirmed`；
- 任务首次分类和后续升级事件；
- 用户真实人工介入计数；无法可靠获取时 unavailable；
- 简短失败原因；不提前强制 Failure Taxonomy。

旧 schema 不回填。新字段进入事件并由当前视图投影，不能只写可覆盖 JSON。

### 4.5 验证接线

- 使用 C 模块决定建议 profile，再交给现有 `check-plan` 做实际影响分析。
- required、未知文件和高风险信号始终可以升级 full。
- 迭代阶段不运行 final full；代码冻结后只由 `finish --execute-checks` 执行一次最终 profile。
- 本轮不实现跨 TaskRun 缓存。
- 如果已经存在同一 TaskRun、同 snapshot、同 plan 的 actual 内部最终检查，禁止再执行第二次；外部 checks 不可复用。

### 4.6 上下文和根规则减重

- 使用 D 模块的策略约束 `build-context` 返回值；不递归加载全部文档、Skill、模板和项目。
- 压缩 `AGENTS.md`，只保留不能由代码推导且普通任务必须知道的入口、权限、事实优先级、分档、gate、验证和交付规则。
- 详细预算、字段、演化和维护说明只链接到 21～24 号冷路径文档。
- 不删除历史文档；发现冲突时标记历史或修正引用，不在本任务做大规模归档。

### 4.7 Alpha collect-only

- `mode: alpha` 时，正式 candidate 可以生成，描述性 evaluate 可以执行，但 formal promote 失败关闭。
- mechanical fixture 继续用于测试，但输出必须显式标记，不能进入正式 cohort。
- reject 和 rollback 保持可用。
- 不改变 normal 模式既有权限；解除 Alpha collect-only 必须另立任务。

### 4.8 Alpha 投影与指标

- `metric-report` 可以并列输出 B 模块生成的 `observedAlphaLite` 描述性摘要。
- 正式 V1 总体北极星和承接率在宿主总体分母缺失时仍为 `unavailable`。
- 不把 5 个选定样本当作所有用户请求的覆盖率。
- 少于 5 个 eligible 样本不计算分位数或成功率结论。

## 5. 必须保持不变

- V1.0 权威基线及其保护锚点。
- Request 去重、服务范围绑定和接受/拒绝事件。
- RootTask 为指标主体，TaskRun 只做执行单元。
- gate 的 proceed/confirm/blocked 语义。
- 正式 completed 必须由生命周期内部执行检查。
- commit tree 必须与验证快照一致。
- 交付、风险、验收的顺序和用户验收边界。
- 一个工作树一个写入者，默认不推送。

## 6. 验收场景

至少新增集成测试证明：

1. T0/T0R 不创建写生命周期对象。
2. T1/T2/T3 使用预授权预算，无需逐次用户预算确认。
3. 预算策略缺失或损坏时失败关闭。
4. 低风险文档任务进入 T1/fast。
5. 普通代码任务进入 T2/standard。
6. 权限、安全、迁移、跨仓和共享基础设施进入 T3/full。
7. gate 新信号使任务升级并使旧确认失效。
8. acceptanceCriteriaSource 和首次 tier 事件不可覆盖。
9. 同一 snapshot 不重复最终 full。
10. 外部或伪造 checks 不被复用。
11. Alpha formal promote 被拒绝，candidate/reject/rollback 可用。
12. mechanical 与正式样本隔离。
13. observedAlphaLite 缺失字段保持 unavailable。
14. 正式总体指标仍不会从 observed cohort 推导。
15. 旧 schema、旧 CLI 和已有测试兼容。

## 7. 验证顺序

1. 先运行 A～D 独立测试。
2. 运行受影响的现有定向测试。
3. 完成一次独立代码审查，先汇总问题，只处理一个批次。
4. 代码冻结。
5. 通过正式生命周期运行一次 `full`；不得先直接 full 再由 finish 重跑。
6. 暂存内容仅限 gate `targetFiles`，核对 staged tree 等于验证快照后提交。

## 8. 提交与交付

建议提交信息：

```text
feat(alpha-lite): reduce lifecycle ceremony
```

不推送。完成后返回：四个来源提交、集成提交、最终测试数量、验证快照哈希、未解决风险和完整 changed files。

## 9. 停止条件

- 需要修改权威基线。
- 需要新增第二套生命周期或大规模迁移旧状态。
- 需要开放自动 promotion。
- 需要修改外部模板或项目。
- 需要绕过现有 gate、内部检查或 commit tree 绑定。
- A～D 模块契约冲突且无法通过共享适配解决。
