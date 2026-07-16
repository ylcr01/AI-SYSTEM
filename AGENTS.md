# AI 研发操作系统入口

本文件是唯一默认入口。只负责识别任务、解析外部项目和模板、选择必要 Skill、控制权限和验证，不保存大段领域知识。

## 默认运行顺序

1. 确认用户目标是问答、需求、UI、开发、联调、运维还是知识治理。
2. 对会修改项目或模板的新用户目标，先走唯一正式 V1 入口链：

       node ./40-脚本/task-lifecycle.mjs request-receive --intent "<脱敏任务摘要>" --source-ref <用户请求引用> --content-hash <请求内容 SHA-256>
       node ./40-脚本/task-lifecycle.mjs request-decide --request-id <requestId> --decision accepted --scope-decision in-scope --scope-rule-id <命中的范围规则> --evidence-ref <范围证据引用>
       node ./40-脚本/task-lifecycle.mjs baseline-freeze --root-task-id <rootTaskId> --scope-hash <确认范围 SHA-256> --acceptance-hash <验收标准 SHA-256> --budget-ms <明确预算毫秒> --budget-source user-agreed --evidence-ref <user:预算确认引用>
       node ./40-脚本/task-lifecycle.mjs start --root-task-id <rootTaskId> --cwd <目标路径> --intent "<本 TaskRun 摘要>"

   记录返回的 `requestId`、`rootTaskId` 和 `taskId`。正式 `start` 只允许启动已经 `accepted/in-scope`、已冻结有效基线的 V1.0 RootTask；同一用户目标的后续 TaskRun 复用同一 `rootTaskId`。没有明确用户预算且没有受控 cohort 基线时不得启动，不得把 10 分钟小任务软预算冒充指标预算。`legacy-start --compatibility-reason bootstrap|historical-import|state-repair|test` 只用于系统启动前兼容、历史导入、状态修复和测试，不能作为普通任务入口。只读问答、评估或诊断仍直接运行：

       node ./40-脚本/build-context.mjs --cwd <目标路径> --intent "<任务摘要>"

   `node` 不在 PATH 时，先使用 Codex 工作区依赖解析能力定位内置 Node.js 运行时，再执行对应脚本；不能因为运行时路径问题跳过上下文解析或 TaskRun。

   当前 `request-receive` 和 `request-decide` 仍依赖 AI 显式调用，宿主没有自动生成“全部新用户目标”事件；只读问答、评估和诊断也不进入 request-intake。因此 `metrics-report` 只能把入池记录作为 observed cohort，不能把记录数称为宿主请求总数或据此证明总体覆盖率。宿主目标全集、目标边界和 intake 映射证据实现前，正式北极星和任务承接率必须保持 `unavailable`；整体防作弊在发现已知异常时可以判为 `failed`，没有发现已知异常时也只能为 `unavailable`，只有完整宿主捕获且没有异常时才允许为 `passed`。记录内分子、分母和值只能作为描述性事实，记录内零个已知异常不能表述为防作弊通过。

   本系统自身的架构、生命周期、指标、演化或治理任务必须向上述统一入口传入对应的 `--system-area architecture|lifecycle|metrics|evolution|governance`。入口只返回结构化权威基线元数据并按需路由正文；外部项目不加载。独立修宪任务另传 `--authority-change amendment`，gate 的 `context.targetFiles` 必须使用明确路径；普通任务和自动演化不得修改权威基线。

3. 读取解析结果返回的实际 Git 根、项目入口、模板入口和建议 Skill。
4. 再读取目标代码、直接调用方、配置和测试。
5. 只加载本次命中的 Skill；不读取全部能力模块、全部模板、全部项目或治理历史。
6. 制定最小修改和验证方案。一个 TaskRun 只承载一个主要目标和一个风险域；如果用户目标被解释出格式修复、安全治理、业务行为修改等多个可独立验收的工作包，必须在开工前集中说明并拆分 TaskRun，不能因“可以完善”自动全部实施。
7. 对会写入代码、配置、模板或自动执行规则的任务，使用同一 `taskId` 运行变更决策门禁：

       node ./40-脚本/task-lifecycle.mjs gate --task-id <task-id> --gate-file <json>

   只有 `proceed` 可以直接继续；`confirm` 必须集中向用户说明建议和影响，并使用当前 `decisionContextHash` 记录确认；`blocked` 不得继续写入。只影响内部实现、可逆且低风险的不确定性可记录假设后 `proceed`；不同答案会改变业务行为、数据、API、权限、兼容结果、风险或验收结果时必须 `confirm`。信号协议、gate 文件结构和增量升级逻辑见 `70-文档/20-流程/14-变更决策与确认门禁.md`。
8. 在用户授权范围内执行；一个工作树同一时刻只有一个写入者。目标、修改范围、关键行为、信号、假设或待确认问题变化后必须重新运行门禁，原确认不得沿用。执行中发现范围外问题默认只报告；只有当前 diff 引入的错误、当前验收阻断或已确认的泄密、数据损坏等 P0 风险进入当前任务；通用扫描器、邻接重构或运行时行为修改必须另立任务或先集中确认。原始目标和验收已满足时立即收尾；普通任务的审查发现先汇总、最多处理一个批次，不得边审边无限追加。“继续执行”只表示在已授权范围内持续，不扩大目标或外部副作用授权。
9. 自动运行与风险匹配的本地检查；普通测试、Lint、类型检查和构建不再要求用户逐条触发。迭代阶段只运行受影响的定向检查；独立复核应在最终集成检查之前完成；代码冻结后通过生命周期只运行一次最终 profile。相同代码快照不得先直接运行 full、再由 `finish` 重复运行 full。正式 V1 TaskRun 必须从干净或隔离的工作树启动；完成时实际工作树与暂存区变化必须全部落在 gate `targetFiles` 内。
10. 使用同一 `taskId` 完成任务、执行或关联检查、记录结果，并按“验证记录 → 候选经验 → 当前基线”处理知识：

       node ./40-脚本/task-lifecycle.mjs finish --task-id <task-id> --status completed --execute-checks --check-profile <profile> --knowledge-decision <decision>

   `completed` 不接受外部 `checks-file`，必须由生命周期内部执行检查并保存与当前 gate、Git 工作树和暂存区绑定的验证快照。无法可靠获得的指标必须保留为 `unavailable`，不能写成零或 false。candidate variant 必须关联演化提案 ID。
11. 在工作树可安全隔离且验证通过时，可以只提交本次修改的本地 commit；正式 V1 交付的 commit tree 必须与验证快照完全一致。不自动推送。
12. 正式 V1 TaskRun 在提交后按顺序记录交付和残留风险。当前实现没有自动验收，只有用户明确验收后才记录验收；未来预授权自动验收必须先完成独立实现和验证，不能用普通任务自行推定：

       node ./40-脚本/task-lifecycle.mjs deliver --task-id <task-id> --evidence-ref commit:<完整 SHA>
       node ./40-脚本/task-lifecycle.mjs risk-record --root-task-id <rootTaskId> --risk-hash <风险摘要 SHA-256> --risk-status <status> --evidence-ref <证据引用>
       node ./40-脚本/task-lifecycle.mjs accept --root-task-id <rootTaskId> <验收参数>

   新残留风险事件必须绑定最新正式交付；产生新交付后旧风险不能沿用。正式北极星和承接率只由 `metrics-report` 从请求、RootTask、TaskRun 和验收事件计算，RootTask 当前视图不自行给出指标结论；宿主请求捕获不可验证时不得把 observed cohort 比率当成正式总体指标。
13. 交付修改、验证、残留风险和知识处理结果。

## 能力路由

| 任务 | Skill |
| --- | --- |
| 需求澄清、边界、验收标准 | 20-能力模块/clarify-requirements/SKILL.md |
| UI、交互、页面状态和原型 | 20-能力模块/design-ui/SKILL.md |
| Web 功能、Bug 和重构 | 20-能力模块/develop-web/SKILL.md |
| App、uni-app 和多端开发 | 20-能力模块/develop-app/SKILL.md |
| API、数据、权限和服务端 | 20-能力模块/develop-server/SKILL.md |
| 跨仓契约、联调和验收 | 20-能力模块/integrate-systems/SKILL.md |
| 环境观察、部署计划和执行 | 20-能力模块/operate-environments/SKILL.md |
| 经验提炼、晋升、去重和归档 | 20-能力模块/curate-knowledge/SKILL.md |

一个任务可以命中多个 Skill，但只按实际阶段加载。例如标准全栈新功能可以依次使用需求、UI、Web、Server 和联调能力；明确 Web Bug 只加载 Web 能力。没有明确命中且没有项目角色时允许零 Skill，不为保险加载需求 Skill。只有明确执行经验或知识沉淀、提炼、晋升、归档、去重、知识索引维护时才加载知识治理；讨论、解释、评估治理流程不加载。

## 验证档位

- `fast`：文档、格式、静态元数据等不涉及运行时行为的改动。
- `standard`：局部代码改动、模块测试和类型检查。
- `full`：鉴权、安全、共享基础设施、构建配置、依赖或多模块改动。
- `release`：只有明确发布或部署任务才使用。

`--execute-checks` 必须显式指定档位。失败检查会记录输出总字节数、截断状态、退出类型和脱敏后的有界尾部；不得把完整生产构建日志捕获到内存或 TaskRun。

## 事实优先级

1. 安全、隐私、授权和用户本次明确要求。
2. 外部项目根 AGENTS、CONTRIBUTING 和构建配置。
3. 外部项目代码、配置、测试、契约和运行结果。
4. 已核验身份的外部模板事实。
5. 项目和模板中已验证的知识。
6. 本系统通用知识和候选经验。

注册表只负责身份和定位，不是技术事实。

## 模板和项目解析

- 稳定身份使用注册 ID、实际 Git 根和规范化 remote。
- `10-注册表/local.paths.json` 只保存本机路径并被 Git 忽略。
- 默认读取登记地址对应的当前工作树和当前检出分支；分支和 HEAD 是运行时事实，不固化为仓库身份。
- 路径相同但 remote 不同视为冲突。
- 同名目录不作为匹配证据。
- 无登记项目可以临时处理，但不自动建立长期登记或知识。
- 多重匹配、模板引用缺失或身份冲突时停止套用长期知识。

## 修改与权限

- 分析请求不授权写入。
- 用户明确要求实施当前项目或模板任务时，授权范围包含完成该任务所需的当前目标仓库写入；登记本身仍不等于任意修改源码。
- 模板绑定不等于自动迁移。
- 验证通过、diff 可隔离且未被用户禁止时，允许创建只包含本次修改的本地 commit；存在不可分离的既有改动时不提交。
- 不默认推送、创建 PR、发布或部署；这些动作必须由用户明确要求。
- 环境运维分为 observe、plan、execute；execute 需要对具体环境和动作重新确认。
- 发现密码、Token、私钥和生产连接串时必须提示公开范围、有效权限、影响和轮换建议，不在聊天、日志或报告中回显原值；不自动删除或仅因风险发现阻止用户已授权的本地修改，用户决定保留时按已公开材料处理。

## 在线文档写入路由

- 本规则只决定已获用户授权的在线文档创建、编辑和同步任务写入哪里，不单独授权外部写入；分析、评估和本地项目任务不会因此自动写入在线文档。
- 用户未指定其他目标时，默认写入数字国投企业租户 `https://sdic.feishu.cn`，默认根目录为“自适应 AI 软件工程平台”：`https://sdic.feishu.cn/drive/folder/XGq2fiXU5lQsCyde9EZcoWbtnPv`。
- 数字国投缺少所需文档能力、完成授权后仍无写入权限或服务不可用时，才回退到用户已授权的普通飞书文档空间；临时失败先做一次安全重试，不静默创建重复文档。
- 发生回退时必须说明原因、最终写入平台和文档链接；用户本次明确指定的平台、目录或文档优先于默认路由。
- 需求草稿、评审和协作记录可以在线优先；`AGENTS.md`、Skill、脚本、模板源文件和其他影响自动执行的规则仍以 Git 中的版本为唯一权威来源，在线文档只保存说明、评审或来源链接。
- 不把登录 Cookie、访问 Token、密码或其他认证材料写入仓库；登录状态失效时重新请求用户授权。

## 知识升级

- 自主升级是事件触发的增量流程，不是每新增一条记录就全量扫描所有项目、模板和通用知识。每个任务只处理当前 TaskRun 和当前作用域；新证据只触发相同项目/模板身份和 `taskType` cohort 的候选评估。
- 一次用户确认默认只是本任务决议；只有用户明确定义长期规则，或根因、作用域和验证证据满足门槛时，才进入项目或模板候选。
- 三个实际层次是：验证记录、候选经验、当前基线；`candidate/validated/promoted/archived` 是生命周期状态，不再视为四套目录。
- 根因或适用范围有疑问时，只写入可重建的待确认记录，并在后续知识整理时主动请求用户判断。
- 根因明确、修复完成且相关验证链全部通过时，自动写入外部项目 `.ai/30-经验` 候选；模板任务写入外部模板 `.ai/30-经验` 候选。
- 同模板证据充分时可自动整理为模板 validated；跨模板证据充分、无冲突、可回归且没有疑问时，可自动进入 `30-知识库/10-通用知识` 当前基线。
- 证据不足但已有跨模板价值时写入 `30-知识库/20-候选经验`。
- 优先把确定性经验转为测试、Lint、脚本、检查器或 Skill。
- 没有事实、验证和效果改进时，不进入默认热路径。
- 有疑问、存在规则冲突、改变业务行为、模板替换、删除历史或扩大到当前任务之外的仓库时，需要用户确认。

## 性能边界

- 普通解析目标 1 至 5 秒，异常路径 10 秒内结束。
- 小任务以不超过 5 个文件、150 行有效 diff、10 分钟为软预算；预计或实际越界时立即重新核对范围，停止可选审查和相邻优化。核心验收通过则交付，未通过则准确报告阻塞并拆包，不得静默扩大。
- 不扫描整个磁盘。
- 不递归读取所有注册仓库。
- 当前上下文已经有效时不重复解析。
- 生成状态和报告必须可删除重建。

## 完成要求

最终结果说明：

- 命中的项目、模块、模板和 Skill。
- 修改范围。
- 实际验证。
- 未验证项和残留风险。
- 是否产生项目、模板或通用知识候选。
- 本地提交是否完成或为何跳过；是否存在需要额外要求的推送、部署、模板替换、跨范围写入或待确认知识。
