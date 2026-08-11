# Case Study: <Real task title>

> Status: Draft — not a published case study until every required field is backed by a real task.

## Metadata

| Field | Value |
| --- | --- |
| Repository | `<public URL or disclosed identifier>` |
| Task date | `<YYYY-MM-DD>` |
| AI-SYSTEM version | `<version or commit>` |
| Coding-agent host | `<host and relevant version>` |
| Task ID | `<AI-SYSTEM task ID>` |
| Pull request / commit | `<public link or redacted explanation>` |
| Disclosure status | `<public / anonymized with permission>` |

## 1. Real Problem and Context

Describe the user-visible or engineering problem, why it mattered, and the repository state before work began. Distinguish observed facts from assumptions.

## 2. Acceptance Criteria

List the criteria agreed before implementation.

- `A1` — `<criterion>`
- `A2` — `<criterion>`

## 3. Scope and Authorization

Record the authorized paths, existing user changes that had to remain isolated, and any separately authorized external actions.

```text
Authorized scope: <paths>
Existing changes: <paths or none>
External actions: <push/release/deploy/none>
```

## 4. Agent Setup

Describe the coding-agent host, model if disclosure is appropriate, entry instructions, relevant contracts, and repository context loaded for the task. Do not imply capabilities that the host did not have.

## 5. Implementation and ChangeSet

Summarize what changed and why. Link the final diff or list the exact changed files.

| File or component | Change | Acceptance IDs |
| --- | --- | --- |
| `<path>` | `<summary>` | `<A1>` |

## 6. Verification and Evidence

Record commands and results from the final ChangeSet. Evidence must be distinguishable from narrative claims.

| Evidence | Command or artifact | Result | Acceptance IDs | Notes |
| --- | --- | --- | --- | --- |
| `<ID>` | `<command or SHA-256-bound artifact>` | `<passed/failed>` | `<A1>` | `<boundary>` |

Include relevant SHA-256 values when artifacts were bound by content. Explain any unavailable or redacted evidence.

## 7. Specification, Decision, and Review Impact

Record the declared `specImpact`, mapped specification IDs, Decision records, and review outcome. If none applied, explain why.

## 8. Human Acceptance

Record the user's actual decision and date. Do not present agent self-verification as user acceptance.

```text
Decision: <accepted/rejected/pending>
Date: <YYYY-MM-DD>
User-reported reason or follow-up: <text>
```

## 9. Outcome

Describe the shipped result and its observable effect. Use measured values only when the measurement source is available.

## 10. Failures, Rework, and Limitations

Document failed checks, stale Evidence, gate false positives, incorrect assumptions, rework, and unresolved risks. A case study should remain useful when the task was not a clean success.

## 11. Reproduction

Provide the minimum commands and public inputs required to reproduce the verification. If reproduction is impossible because the repository is private, state that limitation explicitly.

## 12. Maintainer Notes

Capture what should change in AI-SYSTEM, its documentation, or its tests as a result of this real task. Link any follow-up Issue rather than inventing one for the case study.
