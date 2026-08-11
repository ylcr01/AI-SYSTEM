# AI-SYSTEM Case Studies

This directory is reserved for reproducible records of real software-engineering tasks completed with AI-SYSTEM. A case study should show how scope, implementation, ChangeSet, verification, Evidence, and human acceptance behaved in practice.

## Publication Rules

- Document only work that actually happened in a real repository.
- Link public commits, pull requests, issues, and artifacts when disclosure is permitted.
- Redact credentials, personal data, private repository names, internal URLs, and confidential business information.
- Mark unavailable evidence as unavailable and explain why; do not replace it with invented data.
- Separate agent self-checks from independent review and user acceptance.
- Report failures, gate false positives, rework, and limitations as well as successful outcomes.
- Do not count this template, synthetic demonstrations, or fabricated metrics as adoption evidence.
- Obtain the repository owner's permission before publishing third-party project details.

## Required Shape

Each published case should let a reader trace this sequence:

```text
Real task → Acceptance → Scope → Agent work → ChangeSet
          → Verification → Evidence → Human acceptance → Outcome
```

Copy [TEMPLATE.md](TEMPLATE.md) only after a real task exists. Rename the copy to a stable, descriptive slug such as `repository-task-summary.md` and replace every placeholder. An unfinished template is not a case study.

## Suggested Portfolio

A useful initial portfolio contains three to five cases with different risk profiles, for example:

- a bounded bug fix;
- a feature with acceptance-aware integration tests;
- a specification-impacting change with traceability;
- a task that was blocked by stale or invalid Evidence;
- a maintenance or release task with explicit external-action authorization.

These are categories, not claims that such cases already exist.
