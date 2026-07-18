# Request 事件并发与创建恢复

更新日期：2026-07-17

## 1. 文档定位与事实分层

本文是 Request 本机事件存储和 Request→RootTask 创建恢复协议的实现说明，不是新的执行权威源。默认入口、授权和正式 V1 生命周期仍以仓库根 `AGENTS.md` 为准，架构目标和指标口径仍以权威基线为准。

| 类型 | 本轮事实 |
| --- | --- |
| 已提交 Git 基线 | `ee6af0fb6452cdf67f3d3dab99c466d4372c8a1e` 已包含本文的 Request intake 全局代际锁、不可变事件、兼容 view、旧记录迁移和 Request→RootTask 主动恢复。 |
| 当前未提交工作树候选 | 后续候选不改变 Request 协议；它增加 TaskRun→RootTask 精确终态绑定和 Outcome 权威投影，详见 [19-Outcome投影与演化样本完整性.md](19-Outcome投影与演化样本完整性.md)。 |
| 文档宣称 | 本文描述已提交 Request 协议及未提交 Outcome 扩展的边界和运维要求；不能替代代码、运行状态或可复现测试。 |
| 可复现运行结果 | 最新 `request-intake.test.mjs` 21/21，通过四类共享代际锁联合回归 59/59。迭代中先后发现不完整 Request/事务/Root 发布边界、Root 发布后瞬时读取、Windows 锁退役 `EPERM`、duplicate 复用 Root、committed 清理 active 和同字段 Root ABA 竞态并修复；失败与环境误报见第 7 节。它们都是临时目录机械/故障注入证据，不是真实 V1 cohort。 |
| 长期目标 | 宿主完整捕获 Request，并使 Request、RootTask、TaskRun、Outcome、交付、验收和外部副作用形成可对账闭环，以真实 cohort 证明净收益。当前尚未达到。 |

## 2. 已提交 Request 协议修复的历史基线问题

本轮收敛起点的 `request-intake.mjs` 先扫描全部 view 判断 exact duplicate，再创建 RootTask，最后整份写入 `request-intake/<requestId>.json`。决策同样读取整份 JSON、在内存追加第二个事件后用普通覆盖写回。

这会产生三个可复现问题：

- 两个并发 exact Request 都可能在对方写入前看到“没有 unique”，从而各建一个 RootTask；
- 两个冲突决策都可能返回成功，后写整份 JSON 覆盖先写决策；
- 进程在 RootTask 创建后、Request view 写入前退出，会留下无法从 Request 侧发现的孤立 RootTask。同步 `catch` 回滚不能覆盖进程直接退出。

机制存在并不等于效果已改善。`ee6af0f` 已提交协议关闭了被测试的单机状态一致性问题；模型表现、用户验收和长期收益仍需真实样本。

## 3. 文件布局与权威性

```text
<stateRoot>/
  request-events/<requestId>/
    000001.json                         # request.received 权威事件
    000002.json                         # 可选 request.decided 权威事件
  request-intake/<requestId>.json       # 可重建兼容 view
  request-transactions/<requestId>/
    000001.json                         # request-receipt.initiated
    000002.json                         # committed（含 root.created hash）或 aborted
  request-root-bindings/
    <legacyRequestId>.json              # legacy 首次复用时采纳的 Root 代际
  request-transaction-active/
    <requestId>.json                    # 待对账主动记录，终态后删除
  request-intake-locks/global.lock/
    owner.json                          # 当前本机 Request 变更 owner
  request-event-pending/<requestId>/... # 非权威完整 pending
  request-view-pending/<requestId>/...  # 非权威 view pending
  request-transaction-*-pending/...     # 非权威事务 pending
  request-root-binding-pending/...      # 非权威 legacy 代际采纳 pending
```

权威解释如下：

- 存在连续 `request-events/<requestId>/000001.json...` 时，事件目录是 Request 业务事实；`request-intake` 只是不参与判定的兼容 view，损坏 view 不改变读取结果；
- 只有旧 `request-intake` view、尚无事件目录时，该旧 schema 1 文件继续作为兼容权威。下一次 Request 接收会批量迁移仍为 legacy view 的记录，目标 Request 的首次决策也会迁移自身；迁移保留原事件 ID、时间、哈希和顺序；
- `request-transactions` 是跨 Request/RootTask 创建恢复证据，不替代 Request、RootTask 或用户验收；
- 新协议 `request.received` 带 `rootGenerationProtocol=transaction-terminal-v1`，对应 committed 事务绑定实际 `root.created.eventHash`；事务目录缺失、损坏或哈希不匹配时失败关闭，不能改走 legacy；
- 真正 legacy 首事件没有上述 marker；它在第一次 exact duplicate 复用时，同时持有 Request 和 canonical Root 锁，以不可覆盖的 `request-root.legacy-adopted` 记录采纳当时可验证的 `root.created.eventHash`。该记录只能证明采纳时快照，不能追溯证明更早历史从未被替换；
- active、pending 和锁是协调状态，不能计为已接收、已交付或已验收。

事件哈希可发现普通覆盖、顺序损坏和内容不一致，但不是外部签名、WORM 或对本机高权限主体的防篡改证明。

## 4. Request 单对象变更协议

`request-receive` 和 `request-decide` 共用同一 `stateRoot` 的全局代际锁：

1. 取得完整、路径绑定的 owner；同机死亡 owner 归档后才能新建代际；
2. 先对账 active 创建事务；
3. 在锁内重读 Request 事件和 exact duplicate 集合；
4. 构造带序号、前序哈希和本事件哈希的完整候选事件；
5. 首事件先在唯一 pending 目录中形成完整 `000001.json`，再把整个目录原子重命名为最终 Request 目录；后续事件先写唯一 pending 文件，再用同卷硬链接发布最终序号文件；
6. 最终路径存在时失败，不能替换已有事件；
7. 从权威事件重建兼容 view；
8. 释放 owner 并永久保留旧代际 history；Windows 出现瞬时 `EPERM` 时，只在 active 仍是同一 token 和 record hash 的前提下有界重试，owner 改变、损坏或超时均不继续退役。

因此并发 exact Request 会按锁取得顺序形成一个 `unique` 和一个 `duplicate`；duplicate 复用 canonical RootTask。并发冲突决策中只有先取得锁并发布的决策成功，后到者重读后只能幂等返回相同决策或拒绝不同决策。

全局锁是个人/小团队单机实现的简单选择。它避免按内容键、requestId 和 RootTask 多锁组合产生新死锁，但把同一 `stateRoot` 的 Request 变更串行化；当前没有真实吞吐数据证明需要细粒度锁。

## 5. Request→RootTask 创建恢复协议

新 Request 使用以下顺序：

```text
Request intake global lock
  → 发布 active + initiated 事务记录
  → 取得目标 RootTask 锁
  → 创建新的 RootTask，或在锁内重读并验证 canonical RootTask
  → 不可覆盖发布 request.received
  → 重建兼容 view
  → 追加 committed 事务终态
  → 删除 active 记录
  → 释放 RootTask 锁
```

固定锁顺序是 `Request intake → RootTask`。当前 RootTask 路径不会反向取得 Request intake 锁。create 和 duplicate reuse 都从锁内校验起一直持有目标 RootTask 锁，直到 Request 发布和事务终态完成；复用还核对 canonical Request 的 unique 身份、RootTask ID、摘要、`request:<canonicalRequestId>` 来源、内容哈希、服务范围版本和原始 `root.created.eventHash`。事务 `initiated` 在创建 RootTask 前保存完整 `request.received` 事件、create/reuse 模式、canonical Request 和预期 RootTask 身份/版本；reuse 同时保存预期 Root 创建代际，committed 终态为 create/reuse 都保存实际代际，因此恢复不从 pending 或自然语言猜测意图。

它不是数据库原子事务。两个对象仍分步发布，依靠主动记录在崩溃后收敛：

| 恢复观察 | 行为 |
| --- | --- |
| committed 已记录但 active 尚在 | 在 Root 锁内再次校验 Request 首事件、RootTask/canonical 身份和 `root.created.eventHash`，重建 view 后仍在同一锁内删除 active。 |
| aborted 已记录但 active 尚在 | 确认 Request 权威事件不存在并校验事务代际后删除 active。 |
| unique RootTask 存在、Request 未发布 | 校验 RootTask 的 ID、摘要、来源、内容哈希和版本，发布事务中原始 Request 事件并提交。 |
| Request 和 RootTask 都存在 | 校验 Request 首事件哈希与 RootTask 绑定，补写 view/事务终态。 |
| unique RootTask 与 Request 都不存在 | 记录 `aborted/no-authority-published`；同一 requestId 不复用，重试必须使用新 ID。 |
| Request 已发布但 RootTask 缺失 | 失败关闭并保留证据，不能删除 Request 或猜测重建 RootTask。 |
| RootTask 身份/版本不匹配 | 失败关闭，不收养、不覆盖、不自动回滚未知 RootTask。 |
| duplicate 的 canonical Request 或 RootTask 缺失、被替换、身份或 `root.created.eventHash` 不一致 | 在 RootTask 锁内失败关闭；不发布 duplicate Request，不把同 ID/同字段重建对象当作同一代际。 |
| 新协议 canonical 的事务目录缺失或无有效 committed 代际 | 失败关闭，不生成 legacy 采纳记录；marker 禁止静默降级。 |
| 发布前进程退出在 active 前留下可识别 pending/空父目录，或留下事务/Root 最终空目录 | 未完整发布的对象不算权威事件；按已发布的最高权威边界恢复或记录 abort，并只清理可识别的非权威 pending/空目录。 |

同步失败且本次新 RootTask 尚未产生 Request 事件时，回滚必须绑定返回的 `root.created.eventHash`；成功回滚后追加 `aborted/synchronous-rollback`。如果 Request 权威事件已经发布，则不回滚 RootTask，下一次对账补齐 view 和事务终态。

## 6. 触发方式与可能漏记

| 动作/事件 | 当前生成者 | 是否宿主自动 |
| --- | --- | --- |
| `request.received`、创建事务和 RootTask | AI 或用户显式调用 `request-receive` 后由脚本生成 | 否 |
| `request.decided` | AI 显式调用 `request-decide` 后由脚本生成 | 否 |
| 事务恢复 | 下一次 `request-receive`、`request-decide`，或代码显式调用 `recoverRequestIntake` | 否；没有后台守护进程 |
| exact duplicate 分类、事件 ID/时间/哈希、事务终态 | 脚本在上述调用内部自动生成 | 仅调用内部自动 |
| `request-root.legacy-adopted` | 真正 legacy canonical 第一次被 exact duplicate 复用时，由脚本在双锁内自动生成 | 仅调用内部自动；不是原始历史回填 |
| 宿主全部新目标、补充消息、纠偏和首次完成声明 | 尚无完整捕获 | 可能漏记 |

所以 21/21 测试不能证明宿主请求覆盖率。`metrics-report` 仍只能把已入池记录称为 observed cohort；宿主总体、正式北极星和任务承接率继续按既有规则保持 `unavailable`。

## 7. 可复现机械证据

```text
node --test 60-测试/request-intake.test.mjs
=> 21 passed, 0 failed

node --test --test-concurrency=1 \
  60-测试/task-run-store.test.mjs \
  60-测试/root-task.test.mjs \
  60-测试/worktree-lease.test.mjs \
  60-测试/request-intake.test.mjs
=> 59 passed, 0 failed
```

Request 的 21 项覆盖：

1. 顺序 exact duplicate、不可变决策和 RootTask 复用；
2. 激活服务范围与规则证据；
3. 双进程并发 exact receive 只形成一个 unique RootTask；
4. duplicate 发布窗口持有 canonical RootTask 锁，删除 API 不能交错成功；
5. canonical RootTask 被同 ID、同业务字段但新 `root.created` 代际替换时，正常 duplicate 被拒绝；
6. 新协议 canonical 丢失事务时拒绝改走 legacy 采纳；
7. 未完成 duplicate 事务恢复拒绝同字段 Root ABA；
8. 已 committed 的 duplicate 在恢复并删除 active 时仍持续持有 canonical RootTask 锁；
9. committed duplicate 恢复拒绝同字段 Root ABA；
10. committed unique 恢复拒绝同字段 Root ABA；
11. 双进程冲突 decision 只保留第一个不可变事件；
12. legacy view 迁移保留首事件全部证据，首次复用采纳当时代际，采纳后的同字段替换被拒绝；
13. 首事件目录只在完整事件已经形成后一次可见；
14. 已占用事件序号不能被替换；
15. 决策 view 写入失败后的幂等重试可重建 view；
16. 首次 Request 发布同步失败只回滚本次 RootTask 并记录 abort；
17. RootTask 已发布后的瞬时读取失败保留 active 并可恢复；
18. active、事务首事件和 Root 首事件三个发布前退出边界可收敛；
19. RootTask 创建后的进程直接退出可由主动事务恢复；
20. committed 后 Request 权威丢失时拒绝清理 active；
21. Request 发布前 RootTask 已发生额外变化时拒绝收养。

迭代证据不能折叠成“首轮全过”：早期崩溃注入为 7/8，暴露首事件硬链接前的空最终目录；随后审计又复现空事务目录、空 Root 目录和 Root 已发布后瞬时读取失败。审查环境的一次 12/14 中，`.git/objects` 权限是沙箱环境失败，global Request 锁在 Windows 等待者存在时退役 `EPERM` 是真实候选失败；加入“同 owner 有界重试”后 14/14。只读并发复核随后稳定复现 duplicate 在未锁 canonical RootTask 时仍可 committed、而 Root 已被删除的 P0 竞态；修复后新增两项回归。新增测试的两次 15/16 分别是夹具先命中既有 `contentHash` 防线、以及测试误把同步 aborted 后已清理 active 期望成待恢复，均按环境/测试设计失败保留，不冒充产品缺陷；修正断言后为 16/16。文档/代码对照又发现 committed 分支在锁内校验 Root 后先解锁、再清 active 的竞态，清理移入同一 Root 锁并形成 17/17。最终并发复核进一步稳定复现“删除 canonical Root 后按完全相同业务字段重建”仍被复用的 ABA；候选因此新增 committed `root.created.eventHash`、新协议 marker、legacy 一次性采纳和 normal/incomplete/committed 三类代际回归。之后两次 19/20 都是测试期望问题：一次伪 legacy 夹具仍带新 marker，一次机制返回了比通用断言更精确的 legacy 代际错误；修正夹具/断言后为 20/20，再补 unique committed 分支形成最终 21/21，四类共享锁联合为 59/59。

这些数字只证明相应快照在本机临时目录中的机械行为。它们不构成真实请求覆盖、长期稳定、模型质量改善或治理净收益证据。

## 8. 明确未证明和剩余 P0

- 没有宿主级自动请求 envelope、目标边界和 intake 映射，未入池目标仍可能漏记；
- 没有后台扫描；如果崩溃后不再发生 Request 变更，active 会保留到人工或后续调用触发；
- 任一损坏、未知或绑定冲突的 active 当前会让全局 recover-all 失败关闭，从而阻塞该 `stateRoot` 的全部 Request 变更；在 doctor/quarantine 实现前这是 cohort 级可用性风险；
- 没有多机 fencing、网络文件系统协议、介质损坏恢复或断电 `fsync` 持久性证明；
- Request→RootTask 是恢复协议，不是原子事务；后续候选为 TaskRun→RootTask→Outcome 增加精确绑定和 reconciliation，但仍不覆盖一致高水位、Git/Proposal 事务或外部副作用；
- metrics 扫描仍缺坏对象隔离和一致高水位，状态备份、doctor 和全链路恢复演练尚未完成；
- Outcome 权威投影和 RootTask 级演化已有未提交候选与机械证据；迁移前旧 Outcome 96 条、无 manifest、候选 records=0，正式效果仍未证明；
- 当前只有机械测试，没有足够真实 V1 baseline/candidate、缺陷逃逸、治理耗时或净收益数据。

因此当前可以表述为“Request 本机并发与创建恢复机制已进入提交基线并有机械证据”，不能表述为“请求总体已完整捕获”“跨对象原子事务已实现”“系统已稳定生产运行”或“自我升级已有效”。
