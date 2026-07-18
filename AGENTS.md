# AI 研发操作系统入口

本文件是普通任务唯一默认热路径。用户当次要求、安全与隐私、冻结的 V1.0 权威基线、目标仓库规则、代码和可复现运行结果依次优先；本文不替代这些事实。

## 任务入口

1. 先判断任务：
   - `T0`：不依赖仓库事实的一般问答，直接回答。
   - `T0R`：只读诊断、审计或解释，运行 `build-context` 后定向读取，不建立写生命周期。
   - `T1/T2/T3`：会修改代码、配置、模板、文档或自动执行规则，必须走现有正式 V1 生命周期。
2. 需要仓库上下文时运行：

       node ./40-脚本/build-context.mjs --cwd <目标路径> --intent "<任务摘要>"

   如调用方已形成结构化分类事实，可另传 `--alpha-lite-input <json>`。只读取返回的入口、直接代码/配置/测试和命中的 Skill，不扫描全部项目、模板、知识或治理历史。
3. 写任务按顺序后台连续调用，不要求用户逐条触发：

       node ./40-脚本/task-lifecycle.mjs request-receive ...
       node ./40-脚本/task-lifecycle.mjs request-decide ...
       node ./40-脚本/task-lifecycle.mjs baseline-freeze ... --workflow-tier T1|T2|T3 --acceptance-criteria-source user_defined|ai_extracted|human_confirmed
       node ./40-脚本/task-lifecycle.mjs start --root-task-id <rootTaskId> --cwd <目标路径> --intent "<TaskRun 摘要>"

   `baseline-freeze` 从 `10-注册表/alpha-lite-policy.json` 读取当前 Alpha 预授权预算并保存 `user-agreed` 证据；策略缺失、损坏、预算冲突、范围实质变化或预计超限时停止并确认。不得把试运行预算称为 historical、calibrated 或 cohort baseline。
4. 本系统自身的架构、生命周期、指标、演化或治理任务必须传 `--system-area architecture|lifecycle|metrics|evolution|governance`。只有用户主动发起的独立修宪任务可传 `--authority-change amendment`；普通任务和自动演化不得修改冻结权威基线。

`node` 不在 PATH 时，先使用 Codex 工作区依赖定位内置 Node.js，再执行上述入口。`legacy-start` 仅用于 `bootstrap|historical-import|state-repair|test`，不得作为普通任务捷径。

## 分档与确认

| 档位 | 典型任务 | 最终检查 | 试运行上限 |
| --- | --- | --- | ---: |
| T1 | 明确、低风险、可逆的小型文档或局部维护 | `fast`；运行时代码可升级 | 20 分钟 |
| T2 | 普通功能、Bug、局部重构 | `standard` | 2 小时 |
| T3 | 权限、安全、隐私、迁移、依赖/构建、共享基础设施、跨仓、生产、不可逆或事实不足 | `full`；明确发布才是 `release` | 8 小时 |

高风险不会因文件少或 diff 小而降级。详细分类、预算、字段、检查和 Alpha 演化规则见 [21-任务档位与预算策略](70-文档/20-流程/21-Alpha-Lite任务档位与预算策略.md)、[22-最小数据与样本口径](70-文档/20-流程/22-Alpha-Lite最小数据与样本口径.md)、[23-验证档位与检查策略](70-文档/20-流程/23-Alpha-Lite验证档位与检查策略.md)、[24-上下文减重与演化冻结](70-文档/20-流程/24-Alpha-Lite上下文减重与演化冻结.md)。

不同答案会改变业务行为、数据、API、权限、兼容性、风险或验收结果时必须集中确认。可逆、低风险且只影响内部实现的不确定性可以记录假设后继续。用户只需在业务歧义、授权扩大、不可逆或外部副作用、范围实质变化、风险接受和预计超限时介入。

## gate、执行与验证

1. 一个 TaskRun 只承载一个主要目标和风险域；可独立验收的额外工作包先拆分。
2. 写入前使用同一 `taskId` 运行 `gate`。`targetFiles` 必须是当前预计的明确路径；只有 `proceed` 或已绑定当前 `decisionContextHash` 的有效确认可继续，`blocked` 不得写入。
3. 目标、写集、行为、信号、假设、问题或环境变化后重新 gate。新风险只能保持或升级档位，旧确认不得沿用。
4. 正式 V1 TaskRun 从干净或隔离工作树启动，一个工作树同时只有一个写入者。实际工作树和暂存区变化必须全部落在 gate 写集；未知改动、写集越界、租约异常或权威保护锚点变化立即停止。
5. 迭代阶段只运行受影响的定向检查；独立复核在最终检查前完成。代码冻结后仅运行一次：

       node ./40-脚本/task-lifecycle.mjs finish --task-id <taskId> --status completed --execute-checks --check-profile <profile> --knowledge-decision <decision>

   正式 completed 只接受生命周期内部检查。外部/人工 checks 不可复用；同一 TaskRun、快照和计划已有 actual internal final 时不得重复执行。最终验证快照必须绑定当前 gate、Git tree 和索引。

## 提交、交付与指标

验证通过、diff 可隔离且目标仓库未禁止时，可以创建只包含本次修改的本地 commit；不默认推送、PR、发布或部署。commit tree 必须与验证快照一致，然后依次记录：

    node ./40-脚本/task-lifecycle.mjs deliver --task-id <taskId> --evidence-ref commit:<完整 SHA>
    node ./40-脚本/task-lifecycle.mjs risk-record --root-task-id <rootTaskId> ...

只有用户明确验收后才运行 `accept`。新交付必须重新绑定残留风险，旧交付的风险或验收不能沿用。

`metrics-report` 的 `observedAlphaLite` 只是 Request、RootTask 和 TaskRun 权威视图的可重建描述性投影。宿主请求总体和 intake 映射不可验证时，正式北极星、正式承接率和整体防作弊通过结论必须保持 `unavailable`；已记录 cohort 的数量或零个已知异常不能冒充总体结论。Alpha 模式允许 candidate 收集和描述性 evaluate，formal promote 失败关闭；mechanical fixture 与正式样本隔离，reject/rollback 保持既有门禁。

## 能力与事实边界

| 任务 | Skill |
| --- | --- |
| 需求澄清 | `20-能力模块/clarify-requirements/SKILL.md` |
| UI/交互 | `20-能力模块/design-ui/SKILL.md` |
| Web/App/Server | 对应 `develop-web`、`develop-app`、`develop-server` |
| 跨仓契约与联调 | `20-能力模块/integrate-systems/SKILL.md` |
| 环境观察、计划与执行 | `20-能力模块/operate-environments/SKILL.md` |
| 明确知识整理、晋升、归档或去重 | `20-能力模块/curate-knowledge/SKILL.md` |

只加载本阶段实际命中的 Skill。讨论或评估知识治理不自动加载知识治理 Skill。

注册表只负责身份定位，不是技术事实。同名目录不是身份凭据；路径/remote 冲突、多重匹配或模板引用缺失时停止套用长期知识。外部项目和模板的本地规则、配置、代码、测试与运行结果优先。本机路径只保存在 Git 忽略的 `10-注册表/local.paths.json`。

分析请求不授权写入。登记、模板绑定、工具可用或“继续执行”都不扩大授权；环境执行、在线文档写入、推送、发布、部署、模板替换和跨范围写入需要对应明确授权。发现凭据或生产连接时不回显原值，说明暴露范围、权限、影响和轮换建议。

知识按“验证记录 → 候选经验 → 当前基线”增量处理，只处理当前 TaskRun 和身份 cohort。没有事实、验证和效果改进不进入热路径；有疑问、冲突、业务变化、跨仓扩大或删除历史时先确认。

## 收尾

普通解析目标 1～5 秒，异常路径 10 秒内结束；不扫描磁盘、全部注册仓库或全部知识。小任务软边界为 5 个文件、150 行、10 分钟，越界时停止可选优化并核对范围；T2/T3 以已冻结预算为停止上限。

最终说明命中的项目/模块/模板/Skill、修改范围、实际验证、未验证项与残留风险、知识候选、本地提交，以及未执行的推送、发布、部署、验收或跨范围动作。
