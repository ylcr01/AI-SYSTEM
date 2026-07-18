# 协调者 Worktree、合并与回滚手册

> 本文件是 Alpha-Lite 改造的协调操作说明，不是新的执行权威源。实际执行必须遵循仓库根 `AGENTS.md`、Git 状态和可复现验证结果。

## 1. 适用方式

协调者在一个新的 Codex 对话中使用本手册。Agent A～D、集成 Agent、独立验证 Agent 也各自使用新的对话；不要把当前长对话继续作为实施上下文。

协调者负责建立共同基线、分配隔离 worktree、校验写集、收集提交和控制串行集成。协调者不替实施 Agent 修改其专属文件，也不自动推送、发布或部署。

## 2. 开始前冻结

在主仓库记录：

- 主仓库绝对路径；
- 当前分支和完整 HEAD；
- `git status --short` 结果；
- 用户确认的改造范围和验收标准；
- 总控任务预算及证据引用；
- A～D、集成和验证任务的预定分支、worktree 路径。

正式实施必须从干净的共同 HEAD 开始。主工作树有用户未提交改动时，不清理、不覆盖，改用基于确定 commit 的独立 worktree；无法隔离时停止。

建议分支：

```text
codex/alpha-lite-a-policy
codex/alpha-lite-b-observation
codex/alpha-lite-c-checks
codex/alpha-lite-d-governance
codex/alpha-lite-integration
```

每个 worktree 同一时刻只有一个写入者；一个 Agent 不跨 worktree 写入。

## 3. 创建隔离 worktree

先为所有目录选择同一父目录，并确认解析后的目标都位于该父目录内。以下是占位示例，执行时替换为本机绝对路径：

```powershell
git worktree add -b codex/alpha-lite-a-policy <worktree-a> <base-sha>
git worktree add -b codex/alpha-lite-b-observation <worktree-b> <base-sha>
git worktree add -b codex/alpha-lite-c-checks <worktree-c> <base-sha>
git worktree add -b codex/alpha-lite-d-governance <worktree-d> <base-sha>
git worktree add -b codex/alpha-lite-integration <worktree-integration> <base-sha>
git worktree list --porcelain
```

不得复用已有的不明目录，不得通过复制整个 `.git` 目录制造工作树。若分支或目标目录已存在，先查明归属，不自动删除或重建。

## 4. 并行派发

在四个新的 Codex 对话中分别提供：

- 对应的 `01`、`02`、`03` 或 `04` 任务包；
- `00-总控依赖与并行执行契约.md`；
- 对应 worktree 的绝对路径；
- 共同 `<base-sha>`；
- 用户已经批准的任务档位、预算和证据引用；
- “只允许修改任务包列出的专属文件，不推送”的明确要求。

四个 Agent 可同时执行，但不得提前修改共享入口。每个 Agent 完成后返回完整 commit SHA、实际修改文件、测试结果和残留风险。

## 5. 接收提交的机械校验

对每个提交先核对父提交和写集：

```powershell
git show --no-patch --format=fuller <agent-sha>
git diff-tree --no-commit-id --name-only -r <agent-sha>
git diff --check <base-sha>..<agent-sha>
```

必须逐项确认：

- 提交源自共同基线或声明的任务分支；
- 只包含该 Agent 的允许写集；
- 没有修改 `AGENTS.md`、共享入口、其他 Agent 文件或模板仓库；
- 测试结果对应提交后的工作树；
- 不包含临时日志、运行状态、密钥或本机路径。

越界提交不进入集成分支。要求原 Agent 在自己的 worktree 中整理并产生新的可隔离提交，协调者不代为混选未知改动。

## 6. 串行集成

四个提交全部通过写集校验后，在集成 worktree 中按 A、B、C、D 的稳定顺序引入：

```powershell
git status --short
git cherry-pick <agent-a-sha>
git cherry-pick <agent-b-sha>
git cherry-pick <agent-c-sha>
git cherry-pick <agent-d-sha>
git status --short
```

理论上四个专属写集互不重叠；若仍发生冲突，说明任务包或提交越界。停止集成并定位责任提交，不在冲突状态下即兴改变架构。确认不保留冲突状态时，可在集成 worktree 执行 `git cherry-pick --abort`，然后由原 Agent 修正提交。

四个提交进入集成分支后，新开集成 Agent 对话，提供 `05-集成Agent统一入口与生命周期接线.md`、四个 SHA、共同基线和集成 worktree 路径。集成 Agent 是唯一允许修改共享入口的写入者。

## 7. 独立验证与返工

集成 Agent 完成提交、正式最终验证和本地交付记录后，新开只读验证对话并提供 `06-独立验证Agent审计与验收.md`。

发现问题时：

- A～D 专属模块问题退回原 Agent 的 worktree；
- 共享接线问题退回集成 Agent；
- 跨写集问题由协调者新建一个范围明确的修复任务；
- 修复提交重新进入集成分支后，旧最终验证快照失效，集成 Agent 必须重新完成一次与新提交树绑定的最终验证；
- 独立验证仍只验证，不直接修复。

## 8. 合并主分支

只有满足以下条件才向用户申请本地合并确认：

- A～D 和集成提交均已记录；
- 集成分支工作树干净；
- 正式最终验证通过并与集成 commit tree 一致；
- 独立验证结论为 `passed`；
- 残留风险已记录；
- 用户确认接受当前集成结果。

用户确认前保留集成分支，不改主分支。确认后优先采用能保留清晰提交历史的本地合并方式，并再次核对主分支实际 HEAD。默认不推送。

## 9. 回滚策略

### 9.1 尚未进入主分支

停止后续集成，保留各提交和审计证据。只有在用户确认不再需要时才移除 worktree 或分支；移除前再次确认目标绝对路径位于预定 worktree 父目录，且工作树干净。

### 9.2 已本地合并但未推送

不要使用破坏性 reset 覆盖未知工作。创建新的回滚任务，优先对已合并提交执行可审计的 `git revert`，然后运行与影响匹配的验证。

### 9.3 已推送或被其他工作依赖

本方案不自动处理远端回滚。必须单独获得用户对目标分支、影响范围和外部协调的授权，再通过新的回滚提交实施。

### 9.4 Alpha 策略回滚

若 Alpha-Lite 行为本身导致风险，先通过明确开关或策略回退到现有 V1 行为，保留已采集的事实事件；不得为“恢复干净”删除审计、拒绝或失败证据。

## 10. 清理条件

在用户验收、必要回滚窗口结束并确认无未提交改动后，才清理临时 worktree。清理不等于删除分支和提交证据。任何递归删除前必须先解析绝对路径并确认其位于预定父目录内。

协调记录至少保留：共同基线、所有提交 SHA、写集校验、集成顺序、最终验证快照、独立审计结论、用户验收和是否推送。

## 11. 完成条件

- 所有实施对话和 worktree 相互隔离；
- A～D 没有共享写文件，集成阶段严格串行；
- 每个进入集成的提交均通过写集和基线校验；
- 最终验证只对冻结后的提交树执行一次；
- 用户验收前不改主分支，默认不推送；
- 回滚可通过提交和证据重建，不依赖删除历史。
