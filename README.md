# AI-SYSTEM

[![CI](https://github.com/ylcr01/AI-SYSTEM/actions/workflows/ci.yml/badge.svg)](https://github.com/ylcr01/AI-SYSTEM/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/ylcr01/AI-SYSTEM)](https://github.com/ylcr01/AI-SYSTEM/releases)

**A model-agnostic trust, verification, and governance layer for agentic software development.**

AI-SYSTEM connects coding agents that can read local files and run terminal commands to a deterministic engineering control layer. It keeps the model free to understand, design, and implement while making scope, changes, evidence, specification impact, review, and final human acceptance verifiable.

AI-SYSTEM does not run a resident agent service, replace a host's permission model, or turn instructions into local access. The current V2.2.1 release is a `runnable-baseline`; long-term `stable` status depends on evidence from real project tasks.

[中文概览](#中文概览) · [Architecture](#architecture) · [Trust Model](#trust-model) · [Case Studies](docs/case-studies/README.md)

## Why AI-SYSTEM

Coding agents can produce useful software quickly, but a successful command or plausible explanation does not prove that the right repository, authorized scope, current ChangeSet, acceptance criteria, and artifacts were verified together.

AI-SYSTEM adds a lightweight control loop around agentic implementation:

```text
Project facts + Manifest + relevant quality context
                         ↓
                  Agent implementation
                         ↓
              Current ChangeSet + Evidence
                         ↓
 Scope / Evidence / Review / Spec consistency / Human acceptance
```

The system is designed for teams and maintainers who want agent autonomy without giving up deterministic engineering controls.

## Trust Model

| Control | What AI-SYSTEM verifies |
| --- | --- |
| Project identity | The active Git root, repository context, and execution target are explicit. |
| Scope | Changed files remain inside the user-authorized boundary. |
| ChangeSet | Verification is bound to the current repository changes, not an earlier state. |
| Evidence | Evidence is schema-validated, bound to the Task and acceptance criteria, and can bind artifacts by SHA-256. |
| Acceptance-aware checks | Required verification covers must prove the relevant acceptance criteria. |
| Specification consistency | Configured BR/TR/SC/EX mappings and declared `specImpact` are checked against changed files and tests. |
| Decisions and review | High-impact changes can require a Decision record; explicit reviews are bound to a fresh Review Package. |
| Human acceptance | Only the user can produce the final acceptance decision. |

AI-SYSTEM controls deterministic facts and state transitions. It does not prescribe the model's reasoning process or claim that self-checks are independent review.

## Quick Start

Requirements:

- Git
- Node.js 20 or later
- A coding-agent host with local file and terminal access

Clone and verify the system:

```powershell
git clone https://github.com/ylcr01/AI-SYSTEM.git
cd AI-SYSTEM
$env:AI_RD_OS_ROOT = (Get-Location).Path
node ./40-脚本/check-system.mjs
node ./40-脚本/configure-model-entry.mjs 生成
```

On Bash-compatible shells, set the root with:

```bash
export AI_RD_OS_ROOT="$PWD"
```

The generated model-entry text can be added to the host's custom instructions. Project-level `AGENTS.md` or `CLAUDE.md` files may add project facts but must not weaken the trust gates.

## Controlled Task Workflow

Read-only engineering analysis builds a minimal repository context:

```powershell
node ./40-脚本/build-context.mjs --cwd <project> --intent "<goal>"
```

A repository write task starts with explicit acceptance criteria and scope:

```powershell
node ./40-脚本/task.mjs 准备 --cwd <project> `
  --intent "<goal>" --acceptance "<acceptance criteria>" --scope "."
```

After implementation, delivery recomputes the current ChangeSet and runs the configured gates:

```powershell
node ./40-脚本/task.mjs 交付 --task-id <task-id> --spec-impact none
```

The system may enter `waiting_acceptance` only after its required evidence is valid. Final acceptance remains a user action. External actions such as push, release, deployment, migration, or remote deletion require separate explicit authorization.

## Architecture

```text
AI-SYSTEM/
├── AGENTS.md                  Global model entry and non-bypassable rules
├── 00-大模型接入/             Host integration guidance
├── 10-注册表/                 Local project and template identities
├── 20-能力模块/               Quality contracts, skills, and exemplars
├── 30-知识库/                 Curated engineering knowledge
├── 40-脚本/                   Context, task, evidence, spec, and verification CLIs
├── 60-测试/                   Core, integration, and scenario tests
├── 70-文档/                   Architecture, trust gates, quality, and compatibility
└── 80-运行记录/               Ignored runtime state and generated release inventory
```

The execution trust kernel handles repository identity, scope, user changes, ChangeSet freshness, Evidence, review, handoff, and acceptance. The engineering quality kernel loads only task-relevant contracts and exemplars for structural work. Specification tracking remains opt-in through project mappings or explicit impact declarations.

Detailed documents:

- [Architecture and principles](70-文档/10-架构与原则.md)
- [Trust gates](70-文档/20-可信门禁.md)
- [Engineering quality system](70-文档/30-工程质量体系.md)
- [Compatibility and status](70-文档/50-兼容与状态.md)
- [Real-task validation plan](70-文档/60-真实任务验证计划.md)

## Supported Hosts

AI-SYSTEM is host-independent at the control-layer boundary. The host must provide local file access, terminal execution, and access to the target Git worktree.

| Host type | Integration path |
| --- | --- |
| Codex / ChatGPT Code | Generated custom instructions plus the root or project `AGENTS.md`. |
| Claude Code | Global or project `CLAUDE.md` that resolves `AI_RD_OS_ROOT` and loads the system entry. |
| Other local coding agents | Equivalent custom instructions that load `AGENTS.md` and preserve the same permission and trust boundaries. |

See [model host integration](00-大模型接入/接入说明.md) for the current boundary and setup.

## Verification

No third-party runtime dependencies are required. The verification profiles are executable directly with Node.js:

```powershell
node ./40-脚本/verify-system.mjs --profile tests
node ./40-脚本/verify-system.mjs --profile release
```

V2.2.1 currently contains:

- 47 core tests
- 23 integration tests
- 5 scenario tests

Pull requests run the `tests` profile in GitHub Actions. Pushes to `main`, version tags, and manual workflow runs execute the `release` profile, which includes the system check, all test groups, and release inventory generation.

## Case Studies

The [case-study directory](docs/case-studies/README.md) defines a reproducible format for documenting real software-engineering tasks from scope through ChangeSet, Evidence, verification, and user acceptance. Templates are not counted as adoption evidence, and fabricated tasks or metrics are not accepted.

## Project Status

V2.2.1 is technically runnable and passes the current automated gate. It remains a `runnable-baseline`, not a claim of long-term stability. Promotion to `stable` depends on 20–30 real project tasks and observed data about rework, false-positive gates, handoffs, and maintenance outcomes.

See [CHANGELOG.md](CHANGELOG.md) for version history.

## 中文概览

AI-SYSTEM 是面向 Agentic Software Development 的模型无关可信执行、验证与治理层。它通过 `AI_RD_OS_ROOT`、根 `AGENTS.md` 和宿主自定义指令接入具备本地文件与终端能力的编码模型，不引入常驻服务。

系统不限制模型自主理解、设计和实现，但会对项目身份、授权 Scope、用户已有改动、当前 ChangeSet、Evidence、Artifact SHA-256、Acceptance、规格一致性、Decision、显式 Review、Handoff 和最终用户验收实施可验证控制。

核心闭环：

```text
普通对话 → 直接回答
只读工程分析 → build-context
仓库写任务 → 准备 → 模型实现 → 验证与交付 → waiting_acceptance → 用户验收
外部写入 → 完整闭环 + 单独授权
```

当前版本仍为 `runnable-baseline`。是否升级为长期 `stable`，以真实项目中的退回、返工、门禁误报和接续效果为依据。真实案例必须记录真实任务、ChangeSet、Evidence 和用户验收，不以虚构 Issue、PR、指标或案例制造采用证据。

## License

Licensed under the [Apache License 2.0](LICENSE).
