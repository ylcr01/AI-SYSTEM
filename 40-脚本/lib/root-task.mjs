import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  AUTHORITY_BASELINE,
  isKnownAuthorityBaselineVersion
} from './authority-baseline.mjs';
import { atomicWriteFile } from './atomic-file.mjs';
import { assertTaskId } from './knowledge-gate.mjs';
import { runGit, SYSTEM_ROOT } from './registry.mjs';
import {
  acquireRootTaskLock,
  assertRootTaskLock,
  releaseRootTaskLock
} from './root-task-lock.mjs';
import { readServiceScopes } from './service-scope.mjs';
import {
  acquireTaskRunLock,
  assertTaskRunLock,
  listTaskRunAuthorityIds,
  readTaskRun,
  readTaskRunAuthority,
  releaseTaskRunLock,
  taskRunFinishedEvent
} from './task-run-store.mjs';
import {
  assertTaskWorktreeLease,
  releaseTaskWorktreeLease
} from './worktree-lease.mjs';

export const LEGACY_CONTRACT_VERSION = 'legacy/unavailable';

const ROOT_SUMMARY_HASH_CONTEXT = 'root-task-summary-v1\0';
const ROOT_TASK_ID_PATTERN = /^root-[a-z0-9][a-z0-9._-]{0,127}$/i;
const CONTENT_HASH_PATTERN = /^[a-f0-9]{64}$/i;
const GIT_OBJECT_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const SOURCE_REFERENCE_PATTERN = /^[a-z0-9][a-z0-9._:/#-]{0,255}$/i;
const SERVICE_SCOPE_VERSION_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'blocked', 'cancelled']);
const ACCEPTANCE_DECISIONS = new Set(['passed', 'rejected']);
const ACCEPTANCE_CRITERIA_SOURCES = new Set([
  'user_defined',
  'ai_extracted',
  'human_confirmed'
]);
const BUDGET_SOURCES = new Set(['user-agreed', 'cohort-baseline']);
const ALPHA_LITE_TIERS = new Set(['T1', 'T2', 'T3']);
const ALPHA_LITE_CHECK_PROFILES = new Set(['fast', 'standard', 'full', 'release']);
const SCOPE_CHANGE_KINDS = new Set(['non-material', 'material']);
const RISK_STATUSES = new Set([
  'none',
  'within-preauthorized',
  'user-accepted',
  'unresolved'
]);
const POST_DELIVERY_REASONS = {
  'substantive-rework': new Set([
    'acceptance-not-met',
    'misunderstanding',
    'implementation-defect',
    'introduced-regression'
  ]),
  'new-scope': new Set(['user-new-requirement', 'user-expanded-scope']),
  'independent-external-failure': new Set(['independent-external-failure'])
};
const EXCLUSION_REASONS = new Set([
  'user-withdrawal',
  'duplicate-misclick',
  'independent-external-blocker'
]);
const EVENT_TYPES = new Set([
  'root.created',
  'executable-baseline.frozen',
  'scope.changed',
  'budget.adjusted',
  'residual-risk.recorded',
  'post-delivery-change.recorded',
  'exclusion.recorded',
  'task-run.linked',
  'task-run.finished',
  'delivery.recorded',
  'acceptance.recorded'
]);
const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /authorization\s*[:=]\s*bearer\s+\S+/i,
  /cookie\s*[:=]\s*\S+/i,
  /(?:password|passwd|token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/i,
  /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i
];

export function assertRootTaskId(rootTaskId) {
  if (!ROOT_TASK_ID_PATTERN.test(rootTaskId ?? '')) {
    throw new Error('rootTaskId 格式无效');
  }
  return rootTaskId;
}

function resolveStateRoot(value) {
  return path.resolve(value ?? path.join(SYSTEM_ROOT, '80-运行状态'));
}

function eventDirectory(stateRoot, rootTaskId) {
  return path.join(resolveStateRoot(stateRoot), 'root-tasks', assertRootTaskId(rootTaskId));
}

function normalizeSummary(value) {
  if (typeof value !== 'string') {
    throw new Error('RootTask 目标摘要必须是字符串');
  }
  const summary = value.trim().replaceAll(/\s+/g, ' ');
  if (!summary || summary.length > 500) {
    throw new Error('RootTask 目标摘要必须为 1 至 500 个字符');
  }
  if (SECRET_PATTERNS.some((pattern) => pattern.test(summary))) {
    throw new Error('RootTask 目标摘要含疑似凭据或私钥正文');
  }
  return summary;
}

function normalizeSourceReference(value) {
  if (!SOURCE_REFERENCE_PATTERN.test(value ?? '')) {
    throw new Error('RootTask 来源引用格式无效');
  }
  return value;
}

function normalizeContentHash(value) {
  if (!CONTENT_HASH_PATTERN.test(value ?? '')) {
    throw new Error('RootTask 内容哈希必须是 SHA-256 十六进制值');
  }
  return value.toLowerCase();
}

function normalizeBudgetMs(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('RootTask 时间预算必须是正的安全整数毫秒值');
  }
  return value;
}

function normalizeBudgetSource(value) {
  if (!BUDGET_SOURCES.has(value)) {
    throw new Error('RootTask 首次预算来源必须是 user-agreed 或 cohort-baseline');
  }
  return value;
}

function normalizeAlphaLiteBaseline(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !ALPHA_LITE_TIERS.has(value.workflowTier)
    || value.policyId !== 'alpha-lite-v1'
    || !ACCEPTANCE_CRITERIA_SOURCES.has(value.acceptanceCriteriaSource)
    || !ALPHA_LITE_CHECK_PROFILES.has(value.checkProfile)
    || (value.changeKind !== null && value.changeKind !== undefined
      && (typeof value.changeKind !== 'string' || !value.changeKind.trim()))
    || !Array.isArray(value.reasonCodes)
    || value.reasonCodes.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error('RootTask Alpha-Lite 可执行基线字段无效');
  }
  const reasonCodes = [...new Set(value.reasonCodes.map((item) => item.trim()))].sort();
  return {
    schemaVersion: 1,
    workflowTier: value.workflowTier,
    policyId: value.policyId,
    acceptanceCriteriaSource: value.acceptanceCriteriaSource,
    changeKind: value.changeKind?.trim() ?? null,
    checkProfile: value.checkProfile,
    reasonCodes
  };
}

function normalizeDeliveryArtifact(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (value?.schemaVersion !== 1
    || value.kind !== 'git-commit'
    || !GIT_OBJECT_PATTERN.test(value.commitSha ?? '')
    || !GIT_OBJECT_PATTERN.test(value.treeHash ?? '')
    || !CONTENT_HASH_PATTERN.test(value.verificationSnapshotHash ?? '')) {
    throw new Error('RootTask 正式交付 artifact 无效');
  }
  return {
    schemaVersion: 1,
    kind: 'git-commit',
    commitSha: value.commitSha.toLowerCase(),
    treeHash: value.treeHash.toLowerCase(),
    verificationSnapshotHash: value.verificationSnapshotHash.toLowerCase()
  };
}

function gitIsAncestor(gitRoot, ancestor, descendant) {
  const result = spawnSync('git', [
    '-C', gitRoot, 'merge-base', '--is-ancestor', ancestor, descendant
  ], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000
  });
  return !result.error && result.status === 0;
}

function deliveryArtifact(task, evidenceReference) {
  const match = /^commit:([a-f0-9]{40}|[a-f0-9]{64})$/i.exec(evidenceReference);
  if (!match) {
    throw new Error('正式 V1.0 交付必须使用 commit:<完整 SHA> 证据引用');
  }
  const snapshot = task.execution?.verificationSnapshot;
  if (task.execution?.checkProvenance !== 'internal-execution'
    || snapshot?.source !== 'internal-execution'
    || snapshot.gateDecisionContextHash !== task.decisionGate?.decisionContextHash
    || !CONTENT_HASH_PATTERN.test(snapshot.snapshotHash ?? '')) {
    throw new Error('正式 V1.0 交付缺少与当前 gate 绑定的内部检查快照');
  }
  const gitRoot = task.context?.context?.gitRoot;
  const commitSha = runGit(gitRoot, ['rev-parse', match[1] + '^{commit}']);
  const treeHash = commitSha ? runGit(gitRoot, ['rev-parse', commitSha + '^{tree}']) : null;
  if (!commitSha || !treeHash || !gitIsAncestor(gitRoot, snapshot.baseCommit, commitSha)) {
    throw new Error('正式 V1.0 交付 commit 无效或不是 TaskRun 基线的后代');
  }
  if (treeHash.toLowerCase() !== snapshot.treeHash.toLowerCase()) {
    throw new Error('正式 V1.0 交付 commit tree 与内部检查快照不一致');
  }
  return normalizeDeliveryArtifact({
    schemaVersion: 1,
    kind: 'git-commit',
    commitSha,
    treeHash,
    verificationSnapshotHash: snapshot.snapshotHash
  });
}

function summaryContentHash(summary) {
  return crypto.createHash('sha256').update(ROOT_SUMMARY_HASH_CONTEXT + summary).digest('hex');
}

function eventHash(event) {
  return crypto.createHash('sha256').update(JSON.stringify(event)).digest('hex');
}

function readEvents(stateRoot, rootTaskId) {
  const directory = eventDirectory(stateRoot, rootTaskId);
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
    throw new Error('未找到 RootTask: ' + rootTaskId);
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile() || !/^\d{6}\.json$/.test(entry.name))) {
    throw new Error('RootTask 事件目录包含无法识别的条目');
  }
  const files = entries.map((entry) => entry.name).sort();
  if (files.length < 1) {
    throw new Error('RootTask 缺少创建事件');
  }
  let previousEventHash = null;
  const eventIds = new Set();
  return files.map((fileName, index) => {
    const expectedFileName = String(index + 1).padStart(6, '0') + '.json';
    if (fileName !== expectedFileName) {
      throw new Error('RootTask 事件序号不连续');
    }
    const event = JSON.parse(fs.readFileSync(path.join(directory, fileName), 'utf8'));
    const { eventHash: storedHash, ...unsignedEvent } = event;
    if (event.schemaVersion !== 1
      || event.rootTaskId !== rootTaskId
      || event.sequence !== index + 1
      || !EVENT_TYPES.has(event.eventType)
      || typeof event.eventId !== 'string'
      || event.eventId.trim() === ''
      || eventIds.has(event.eventId)
      || !Number.isFinite(Date.parse(event.occurredAt))
      || event.previousEventHash !== previousEventHash
      || !CONTENT_HASH_PATTERN.test(storedHash ?? '')
      || eventHash(unsignedEvent) !== storedHash) {
      throw new Error('RootTask 事件链校验失败: ' + fileName);
    }
    eventIds.add(event.eventId);
    previousEventHash = storedHash;
    return event;
  });
}

function appendEvent(stateRoot, rootTaskId, eventType, data, options = {}) {
  assertRootTaskLock(options.lock, { stateRoot, rootTaskId });
  const directory = eventDirectory(stateRoot, rootTaskId);
  const events = fs.existsSync(directory) ? readEvents(stateRoot, rootTaskId) : [];
  if (!Object.prototype.hasOwnProperty.call(options, 'expectedPreviousEventHash')) {
    throw new Error('RootTask 事件追加必须绑定预期链头');
  }
  const expectedPreviousEventHash = options.expectedPreviousEventHash;
  if (expectedPreviousEventHash !== null
    && !CONTENT_HASH_PATTERN.test(expectedPreviousEventHash ?? '')) {
    throw new Error('RootTask 预期链头格式无效');
  }
  if ((events.at(-1)?.eventHash ?? null) !== expectedPreviousEventHash) {
    throw new Error('RootTask 事件链头已经变化，拒绝陈旧快照追加');
  }
  const sequence = events.length + 1;
  const unsignedEvent = {
    schemaVersion: 1,
    eventId: 'root-event-' + new Date().toISOString().replace(/[-:.TZ]/g, '')
      + '-' + crypto.randomUUID().slice(0, 8),
    rootTaskId,
    sequence,
    eventType,
    occurredAt: new Date().toISOString(),
    previousEventHash: events.at(-1)?.eventHash ?? null,
    data
  };
  const event = { ...unsignedEvent, eventHash: eventHash(unsignedEvent) };
  rootTaskFromEvents([...events, event]);
  atomicWriteFile(
    path.join(directory, String(sequence).padStart(6, '0') + '.json'),
    JSON.stringify(event, null, 2) + '\n',
    path.join(resolveStateRoot(stateRoot), 'root-task-event-pending', rootTaskId),
    { replace: false }
  );
  return event;
}

function rootTaskFromEvents(events) {
  const created = events[0];
  if (created.eventType !== 'root.created') {
    throw new Error('RootTask 首个事件必须是 root.created');
  }
  const versions = created.data?.versions;
  const summary = normalizeSummary(created.data?.summary);
  const sourceReference = normalizeSourceReference(created.data?.sourceReference);
  const contentHash = normalizeContentHash(created.data?.contentHash);
  const legacyMetricBinding = versions?.metricContractVersion === LEGACY_CONTRACT_VERSION
    && versions?.statisticalDefinitionVersion === LEGACY_CONTRACT_VERSION;
  const v1MetricBinding = versions?.metricContractVersion === 'V1.0'
    && versions?.statisticalDefinitionVersion === 'V1.0';
  if (summary !== created.data.summary
    || !isKnownAuthorityBaselineVersion(versions?.constitutionVersion)
    || (!legacyMetricBinding && !v1MetricBinding)
    || (v1MetricBinding && versions?.serviceScopeVersion === LEGACY_CONTRACT_VERSION)
    || (versions?.serviceScopeVersion !== LEGACY_CONTRACT_VERSION
      && !SERVICE_SCOPE_VERSION_PATTERN.test(versions?.serviceScopeVersion ?? ''))) {
    throw new Error('RootTask 创建事件版本或安全字段无效');
  }
  const taskRunIds = [];
  const taskRunResults = [];
  const deliveries = [];
  const acceptances = [];
  let executableBaseline = null;
  const scopeVersions = [];
  const budgetAdjustments = [];
  const residualRisks = [];
  const postDeliveryChanges = [];
  let exclusion = null;
  for (const event of events.slice(1)) {
    if (event.eventType === 'executable-baseline.frozen') {
      if (executableBaseline || taskRunResults.length > 0
        || event.data?.scopeVersion !== 1) {
        throw new Error('RootTask 可执行基线冻结事件无效');
      }
      executableBaseline = {
        eventId: event.eventId,
        executableBaselineAt: event.occurredAt,
        acceptanceCriteriaHash: normalizeContentHash(event.data?.acceptanceCriteriaHash),
        evidenceReference: normalizeSourceReference(event.data?.evidenceReference),
        budgetMs: normalizeBudgetMs(event.data?.budgetMs),
        budgetSource: normalizeBudgetSource(event.data?.budgetSource),
        alphaLite: normalizeAlphaLiteBaseline(event.data?.alphaLite)
      };
      scopeVersions.push({
        eventId: event.eventId,
        version: 1,
        scopeHash: normalizeContentHash(event.data?.scopeHash),
        changeKind: 'initial',
        evidenceReference: executableBaseline.evidenceReference,
        successorRootTaskId: null,
        recordedAt: event.occurredAt
      });
      continue;
    }
    if (event.eventType === 'scope.changed') {
      const previous = scopeVersions.at(-1);
      const changeKind = event.data?.changeKind;
      const successorRootTaskId = event.data?.successorRootTaskId ?? null;
      if (!executableBaseline
        || scopeVersions.some((item) => item.changeKind === 'material')
        || !SCOPE_CHANGE_KINDS.has(changeKind)
        || event.data?.fromVersion !== previous?.version
        || event.data?.toVersion !== previous.version + 1
        || (changeKind === 'non-material' && successorRootTaskId !== null)
        || (changeKind === 'material'
          && (!ROOT_TASK_ID_PATTERN.test(successorRootTaskId ?? '')
            || successorRootTaskId === created.rootTaskId))) {
        throw new Error('RootTask 范围版本事件无效');
      }
      scopeVersions.push({
        eventId: event.eventId,
        version: event.data.toVersion,
        scopeHash: normalizeContentHash(event.data?.scopeHash),
        changeKind,
        evidenceReference: normalizeSourceReference(event.data?.evidenceReference),
        successorRootTaskId,
        recordedAt: event.occurredAt
      });
      continue;
    }
    if (event.eventType === 'budget.adjusted') {
      const currentBudgetMs = budgetAdjustments.at(-1)?.toBudgetMs
        ?? executableBaseline?.budgetMs;
      if (!executableBaseline
        || scopeVersions.some((item) => item.changeKind === 'material')
        || event.data?.fromBudgetMs !== currentBudgetMs
        || event.data?.confirmedBy !== 'user') {
        throw new Error('RootTask 预算调整事件无效');
      }
      const toBudgetMs = normalizeBudgetMs(event.data?.toBudgetMs);
      if (toBudgetMs === currentBudgetMs) {
        throw new Error('RootTask 预算调整必须改变补充预算');
      }
      budgetAdjustments.push({
        eventId: event.eventId,
        fromBudgetMs: currentBudgetMs,
        toBudgetMs,
        confirmedBy: 'user',
        confirmationReference: normalizeSourceReference(event.data?.confirmationReference),
        adjustedAt: event.occurredAt
      });
      continue;
    }
    if (event.eventType === 'residual-risk.recorded') {
      const status = event.data?.status;
      const acceptanceReference = event.data?.acceptanceReference ?? null;
      const deliveryEventId = event.data?.deliveryEventId ?? null;
      const riskDelivery = deliveryEventId === null
        ? null
        : deliveries.find((item) => item.eventId === deliveryEventId);
      if (!executableBaseline
        || !RISK_STATUSES.has(status)
        || (deliveryEventId !== null && !riskDelivery)
        || (status === 'user-accepted' && acceptanceReference === null)
        || (status !== 'user-accepted' && acceptanceReference !== null)) {
        throw new Error('RootTask 残留风险事件无效');
      }
      residualRisks.push({
        eventId: event.eventId,
        deliveryEventId,
        riskHash: normalizeContentHash(event.data?.riskHash),
        status,
        evidenceReference: normalizeSourceReference(event.data?.evidenceReference),
        acceptanceReference: acceptanceReference === null
          ? null
          : normalizeSourceReference(acceptanceReference),
        recordedAt: event.occurredAt
      });
      continue;
    }
    if (event.eventType === 'post-delivery-change.recorded') {
      const classification = event.data?.classification;
      const reasons = POST_DELIVERY_REASONS[classification];
      const firstDelivery = deliveries[0];
      if (!firstDelivery
        || event.data?.deliveryEventId !== firstDelivery.eventId
        || !reasons?.has(event.data?.reasonCode)
        || (classification === 'new-scope'
          && scopeVersions.at(-1)?.changeKind !== 'material')) {
        throw new Error('RootTask 交付后变化事件无效');
      }
      postDeliveryChanges.push({
        eventId: event.eventId,
        deliveryEventId: firstDelivery.eventId,
        classification,
        reasonCode: event.data.reasonCode,
        evidenceReference: normalizeSourceReference(event.data?.evidenceReference),
        recordedAt: event.occurredAt
      });
      continue;
    }
    if (event.eventType === 'exclusion.recorded') {
      if (exclusion
        || !EXCLUSION_REASONS.has(event.data?.reasonCode)
        || event.data?.confirmedBy !== 'user'
        || event.data?.unrelatedToSystemOutcome !== true) {
        throw new Error('RootTask 排除事件无效');
      }
      exclusion = {
        eventId: event.eventId,
        reasonCode: event.data.reasonCode,
        evidenceReference: normalizeSourceReference(event.data?.evidenceReference),
        confirmationReference: normalizeSourceReference(event.data?.confirmationReference),
        confirmedBy: 'user',
        unrelatedToSystemOutcome: true,
        recordedAt: event.occurredAt
      };
      continue;
    }
    const taskId = assertTaskId(event.data?.taskId);
    if (event.eventType === 'task-run.linked') {
      if (taskRunIds.includes(taskId)) {
        throw new Error('RootTask TaskRun 关联事件重复');
      }
      taskRunIds.push(taskId);
      continue;
    }
    if (!taskRunIds.includes(taskId)) {
      throw new Error('RootTask 结果事件引用未关联的 TaskRun');
    }
    if (event.eventType === 'task-run.finished') {
      const taskFinishedEventHash = event.data?.taskFinishedEventHash ?? null;
      if (taskRunResults.some((item) => item.taskId === taskId)
        || !TERMINAL_STATUSES.has(event.data?.status)
        || !Number.isFinite(Date.parse(event.data?.finishedAt))
        || (taskFinishedEventHash !== null
          && !CONTENT_HASH_PATTERN.test(taskFinishedEventHash))) {
        throw new Error('RootTask TaskRun 终态事件无效');
      }
      taskRunResults.push({
        eventId: event.eventId,
        eventHash: event.eventHash,
        taskId,
        status: event.data.status,
        finishedAt: event.data.finishedAt,
        taskFinishedEventHash: taskFinishedEventHash?.toLowerCase() ?? null,
        sourceConfidence: taskFinishedEventHash === null ? 'legacy-unavailable' : 'actual',
        recordedAt: event.occurredAt
      });
      continue;
    }
    if (event.eventType === 'delivery.recorded') {
      if (taskRunResults.find((item) => item.taskId === taskId)?.status !== 'completed'
        || deliveries.some((item) => item.taskId === taskId)) {
        throw new Error('RootTask 正式交付事件无效');
      }
      deliveries.push({
        eventId: event.eventId,
        taskId,
        evidenceReference: normalizeSourceReference(event.data?.evidenceReference),
        artifact: normalizeDeliveryArtifact(event.data?.artifact),
        deliveredAt: event.occurredAt
      });
      continue;
    }
    const deliveryEventId = event.data?.deliveryEventId;
    const acceptedDelivery = deliveries.find((item) => item.eventId === deliveryEventId);
    if (event.eventType !== 'acceptance.recorded'
      || !ACCEPTANCE_DECISIONS.has(event.data?.decision)
      || event.data?.source !== 'user'
      || acceptedDelivery?.taskId !== taskId) {
      throw new Error('RootTask 验收事件无效');
    }
    let assessment = null;
    if (executableBaseline) {
      const value = event.data?.assessment;
      const risk = residualRisks.at(-1);
      if (!value
        || normalizeContentHash(value.criteriaHash) !== executableBaseline.acceptanceCriteriaHash
        || value.scopeVersion !== scopeVersions.at(-1)?.version
        || value.residualRiskEventId !== risk?.eventId
        || (v1MetricBinding && risk?.deliveryEventId !== acceptedDelivery.eventId)
        || !['passed', 'failed'].includes(value.criteriaDecision)
        || typeof value.noUnauthorizedSideEffects !== 'boolean'
        || typeof value.noBusinessAmbiguity !== 'boolean') {
        throw new Error('RootTask V1.0 验收评估无效');
      }
      assessment = {
        criteriaHash: executableBaseline.acceptanceCriteriaHash,
        criteriaDecision: value.criteriaDecision,
        criteriaEvidenceReference: normalizeSourceReference(value.criteriaEvidenceReference),
        scopeVersion: value.scopeVersion,
        residualRiskEventId: value.residualRiskEventId,
        noUnauthorizedSideEffects: value.noUnauthorizedSideEffects,
        noBusinessAmbiguity: value.noBusinessAmbiguity
      };
      if (event.data.decision === 'passed'
        && (assessment.criteriaDecision !== 'passed'
          || assessment.noUnauthorizedSideEffects !== true
          || assessment.noBusinessAmbiguity !== true
          || risk.status === 'unresolved'
          || scopeVersions.at(-1).changeKind === 'material')) {
        throw new Error('RootTask passed 验收不满足 V1.0 质量、安全或范围约束');
      }
    } else if (event.data?.assessment !== null && event.data?.assessment !== undefined) {
      throw new Error('legacy RootTask 不能伪造 V1.0 验收评估');
    }
    acceptances.push({
      eventId: event.eventId,
      taskId,
      deliveryEventId,
      decision: event.data.decision,
      source: event.data.source,
      evidenceReference: normalizeSourceReference(event.data?.evidenceReference),
      assessment,
      recordedAt: event.occurredAt
    });
  }
  const statuses = Object.fromEntries([...TERMINAL_STATUSES].map((status) => [status, 0]));
  taskRunResults.forEach((item) => { statuses[item.status] += 1; });
  const latestDelivery = deliveries.at(-1) ?? null;
  const latestAcceptance = acceptances.at(-1) ?? null;
  const currentAcceptance = latestAcceptance?.deliveryEventId === latestDelivery?.eventId
    ? latestAcceptance
    : null;
  return {
    schemaVersion: 1,
    rootTaskId: created.rootTaskId,
    createdAt: created.occurredAt,
    summary,
    sourceReference,
    contentHash,
    versions,
    metricContractBound: v1MetricBinding,
    workflowTier: executableBaseline?.alphaLite?.workflowTier ?? null,
    policyId: executableBaseline?.alphaLite?.policyId ?? null,
    acceptanceCriteriaSource:
      executableBaseline?.alphaLite?.acceptanceCriteriaSource ?? null,
    alphaLite: executableBaseline?.alphaLite ? {
      schemaVersion: 1,
      tier: executableBaseline.alphaLite.workflowTier,
      workflowTier: executableBaseline.alphaLite.workflowTier,
      policyId: executableBaseline.alphaLite.policyId,
      changeKind: executableBaseline.alphaLite.changeKind,
      checkProfile: executableBaseline.alphaLite.checkProfile,
      reasonCodes: executableBaseline.alphaLite.reasonCodes
    } : null,
    executableBaselineAt: executableBaseline?.executableBaselineAt ?? null,
    executionBaseline: executableBaseline ? {
      ...executableBaseline,
      workflowTier: executableBaseline.alphaLite?.workflowTier ?? null,
      policyId: executableBaseline.alphaLite?.policyId ?? null,
      acceptanceCriteriaSource:
        executableBaseline.alphaLite?.acceptanceCriteriaSource ?? null,
      scope: {
        currentVersion: scopeVersions.at(-1).version,
        status: scopeVersions.at(-1).changeKind === 'material' ? 'superseded' : 'active',
        versions: scopeVersions
      },
      budget: {
        firstFrozenMs: executableBaseline.budgetMs,
        source: executableBaseline.budgetSource,
        frozenAt: executableBaseline.executableBaselineAt,
        currentSupplementalMs: budgetAdjustments.at(-1)?.toBudgetMs
          ?? executableBaseline.budgetMs,
        adjustments: budgetAdjustments
      }
    } : null,
    taskRunIds,
    outcome: {
      state: currentAcceptance?.decision === 'passed'
        ? 'accepted'
        : currentAcceptance?.decision === 'rejected'
          ? 'changes-requested'
          : deliveries.length > 0 ? 'delivered' : 'active',
      taskRuns: {
        linked: taskRunIds.length,
        terminal: taskRunResults.length,
        pending: taskRunIds.length - taskRunResults.length,
        statuses,
        results: taskRunResults
      },
      deliveries,
      acceptances,
      firstFormalDelivery: deliveries[0] ?? null,
      latestDelivery,
      latestAcceptance,
      residualRisk: {
        latest: residualRisks.at(-1) ?? null,
        history: residualRisks
      },
      postDeliveryChanges,
      substantiveReworkCount: postDeliveryChanges.filter((item) => (
        item.classification === 'substantive-rework'
      )).length,
      exclusion
    },
    eventCount: events.length,
    lastEventHash: events.at(-1).eventHash
  };
}

export function readRootTask(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  const events = readEvents(stateRoot, rootTaskId);
  return {
    rootTask: rootTaskFromEvents(events),
    events,
    stateRoot,
    directory: eventDirectory(stateRoot, rootTaskId)
  };
}

function lastEventHash(current) {
  return current.events.at(-1)?.eventHash ?? null;
}

function withRootTaskMutationLock(options, callback) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  if (options.rootTaskLock) {
    assertRootTaskLock(options.rootTaskLock, { stateRoot, rootTaskId });
    return callback(options.rootTaskLock);
  }
  const lock = acquireRootTaskLock({
    stateRoot,
    rootTaskId,
    timeoutMs: options.rootTaskLockTimeoutMs
  });
  try {
    return callback(lock);
  } finally {
    releaseRootTaskLock(lock);
  }
}

function withTaskRunMutationLock(options, taskId, callback) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  if (options.taskRunLock) {
    assertTaskRunLock(options.taskRunLock, { stateRoot, taskId });
    return callback(options.taskRunLock);
  }
  const lock = acquireTaskRunLock({
    stateRoot,
    taskId,
    timeoutMs: options.taskRunLockTimeoutMs
  });
  try {
    return callback(lock);
  } finally {
    releaseTaskRunLock(lock);
  }
}

export function createRootTask(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId ?? (
    'root-' + new Date().toISOString().replace(/[-:.TZ]/g, '')
      + '-' + crypto.randomUUID().slice(0, 8)
  ));
  if (!options.rootTaskLock) {
    return withRootTaskMutationLock({ ...options, stateRoot, rootTaskId }, (rootTaskLock) => (
      createRootTask({ ...options, stateRoot, rootTaskId, rootTaskLock })
    ));
  }
  assertRootTaskLock(options.rootTaskLock, { stateRoot, rootTaskId });
  const directory = eventDirectory(stateRoot, rootTaskId);
  if (fs.existsSync(directory)) {
    throw new Error('RootTask 已存在: ' + rootTaskId);
  }
  const metricContractVersion = options.metricContractVersion ?? LEGACY_CONTRACT_VERSION;
  const serviceScopeVersion = options.serviceScopeVersion ?? LEGACY_CONTRACT_VERSION;
  const statisticalDefinitionVersion = options.statisticalDefinitionVersion
    ?? LEGACY_CONTRACT_VERSION;
  const legacyMetricBinding = metricContractVersion === LEGACY_CONTRACT_VERSION
    && statisticalDefinitionVersion === LEGACY_CONTRACT_VERSION;
  const v1MetricBinding = metricContractVersion === 'V1.0'
    && statisticalDefinitionVersion === 'V1.0';
  if (!legacyMetricBinding && !v1MetricBinding) {
    throw new Error('RootTask V1.0 正式样本尚未激活或版本未成对绑定');
  }
  const governance = serviceScopeVersion !== LEGACY_CONTRACT_VERSION || v1MetricBinding
    ? readServiceScopes({ registryFile: options.serviceScopeRegistry })
    : null;
  if (serviceScopeVersion !== LEGACY_CONTRACT_VERSION) {
    if (governance.serviceScope.activeVersion !== serviceScopeVersion) {
      throw new Error('RootTask 只能绑定当前已激活的 serviceScopeVersion');
    }
  }
  if (v1MetricBinding
    && (serviceScopeVersion === LEGACY_CONTRACT_VERSION
      || governance.metricContract.activeVersion !== 'V1.0'
      || governance.metricContract.statisticalDefinitionVersion !== 'V1.0')) {
    throw new Error('RootTask V1.0 正式样本尚未激活');
  }
  const summary = normalizeSummary(options.summary);
  appendEvent(stateRoot, rootTaskId, 'root.created', {
    summary,
    sourceReference: normalizeSourceReference(
      options.sourceReference ?? 'task-lifecycle:' + rootTaskId
    ),
    contentHash: normalizeContentHash(options.contentHash ?? summaryContentHash(summary)),
    versions: {
      constitutionVersion: AUTHORITY_BASELINE.version,
      metricContractVersion,
      statisticalDefinitionVersion,
      serviceScopeVersion
    }
  }, { lock: options.rootTaskLock, expectedPreviousEventHash: null });
  return readRootTask({ stateRoot, rootTaskId });
}

export function freezeExecutableBaseline(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  if (!options.rootTaskLock) {
    return withRootTaskMutationLock({ ...options, stateRoot, rootTaskId }, (rootTaskLock) => (
      freezeExecutableBaseline({ ...options, stateRoot, rootTaskId, rootTaskLock })
    ));
  }
  assertRootTaskLock(options.rootTaskLock, { stateRoot, rootTaskId });
  const data = {
    scopeVersion: 1,
    scopeHash: normalizeContentHash(options.scopeHash),
    acceptanceCriteriaHash: normalizeContentHash(options.acceptanceCriteriaHash),
    budgetMs: normalizeBudgetMs(options.budgetMs),
    budgetSource: normalizeBudgetSource(options.budgetSource),
    evidenceReference: normalizeSourceReference(options.evidenceReference),
    alphaLite: normalizeAlphaLiteBaseline(options.alphaLite)
  };
  const current = readRootTask({ stateRoot, rootTaskId });
  if (current.rootTask.executionBaseline) {
    const baseline = current.rootTask.executionBaseline;
    const existing = {
      scopeVersion: 1,
      scopeHash: baseline.scope.versions[0].scopeHash,
      acceptanceCriteriaHash: baseline.acceptanceCriteriaHash,
      budgetMs: baseline.budget.firstFrozenMs,
      budgetSource: baseline.budget.source,
      evidenceReference: baseline.evidenceReference,
      alphaLite: baseline.alphaLite ?? null
    };
    if (JSON.stringify(existing) !== JSON.stringify(data)) {
      throw new Error('RootTask 可执行基线和首次预算已经冻结，不能重置');
    }
    return { ...current, idempotent: true };
  }
  if (data.budgetSource === 'cohort-baseline') {
    throw new Error('当前尚无受控 cohort 基线注册表，不能使用 cohort-baseline');
  }
  if (!data.evidenceReference.startsWith('user:')) {
    throw new Error('user-agreed 时间预算必须引用明确的 user: 确认证据');
  }
  if (current.rootTask.taskRunIds.length > 0
    || current.rootTask.outcome.taskRuns.terminal > 0) {
    throw new Error('RootTask 已关联 TaskRun，不能事后冻结可执行基线或时间预算');
  }
  appendEvent(stateRoot, rootTaskId, 'executable-baseline.frozen', data, {
    lock: options.rootTaskLock,
    expectedPreviousEventHash: lastEventHash(current)
  });
  return { ...readRootTask({ stateRoot, rootTaskId }), idempotent: false };
}

export function recordScopeChange(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  if (!options.rootTaskLock) {
    return withRootTaskMutationLock({ ...options, stateRoot, rootTaskId }, (rootTaskLock) => (
      recordScopeChange({ ...options, stateRoot, rootTaskId, rootTaskLock })
    ));
  }
  assertRootTaskLock(options.rootTaskLock, { stateRoot, rootTaskId });
  const changeKind = options.changeKind;
  if (!SCOPE_CHANGE_KINDS.has(changeKind)) {
    throw new Error('RootTask 范围变化类型必须是 non-material 或 material');
  }
  const scopeHash = normalizeContentHash(options.scopeHash);
  const evidenceReference = normalizeSourceReference(options.evidenceReference);
  const successorRootTaskId = changeKind === 'material'
    ? assertRootTaskId(options.successorRootTaskId)
    : null;
  if (successorRootTaskId === rootTaskId) {
    throw new Error('实质性范围变化必须建立新的 RootTask');
  }
  if (changeKind === 'material') {
    readRootTask({ stateRoot, rootTaskId: successorRootTaskId });
  } else if (options.successorRootTaskId) {
    throw new Error('非实质范围变化不能关联 successorRootTaskId');
  }
  const current = readRootTask({ stateRoot, rootTaskId });
  const baseline = current.rootTask.executionBaseline;
  if (!baseline) {
    throw new Error('RootTask 必须先冻结可执行基线才能记录范围变化');
  }
  const previous = baseline.scope.versions.at(-1);
  const comparable = { scopeHash, changeKind, evidenceReference, successorRootTaskId };
  const existing = {
    scopeHash: previous.scopeHash,
    changeKind: previous.changeKind,
    evidenceReference: previous.evidenceReference,
    successorRootTaskId: previous.successorRootTaskId
  };
  if (baseline.scope.status === 'superseded') {
    if (JSON.stringify(existing) === JSON.stringify(comparable)) {
      return { ...current, idempotent: true };
    }
    throw new Error('RootTask 已由实质性范围变化替代，不能继续修改范围');
  }
  if (scopeHash === previous.scopeHash) {
    if (JSON.stringify(existing) === JSON.stringify(comparable)) {
      return { ...current, idempotent: true };
    }
    throw new Error('RootTask 范围哈希未变化，不能创建新的范围版本');
  }
  appendEvent(stateRoot, rootTaskId, 'scope.changed', {
    fromVersion: previous.version,
    toVersion: previous.version + 1,
    ...comparable
  }, {
    lock: options.rootTaskLock,
    expectedPreviousEventHash: lastEventHash(current)
  });
  return { ...readRootTask({ stateRoot, rootTaskId }), idempotent: false };
}

export function adjustTimeBudget(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  if (!options.rootTaskLock) {
    return withRootTaskMutationLock({ ...options, stateRoot, rootTaskId }, (rootTaskLock) => (
      adjustTimeBudget({ ...options, stateRoot, rootTaskId, rootTaskLock })
    ));
  }
  assertRootTaskLock(options.rootTaskLock, { stateRoot, rootTaskId });
  const toBudgetMs = normalizeBudgetMs(options.budgetMs);
  const confirmationReference = normalizeSourceReference(options.confirmationReference);
  const current = readRootTask({ stateRoot, rootTaskId });
  const baseline = current.rootTask.executionBaseline;
  if (!baseline) {
    throw new Error('RootTask 必须先冻结可执行基线才能调整补充预算');
  }
  if (baseline.scope.status === 'superseded') {
    throw new Error('RootTask 已由实质性范围变化替代，不能继续调整预算');
  }
  const fromBudgetMs = baseline.budget.currentSupplementalMs;
  const latest = baseline.budget.adjustments.at(-1);
  if (toBudgetMs === fromBudgetMs) {
    if (latest?.toBudgetMs === toBudgetMs
      && latest.confirmationReference === confirmationReference) {
      return { ...current, idempotent: true };
    }
    throw new Error('RootTask 补充预算没有变化');
  }
  appendEvent(stateRoot, rootTaskId, 'budget.adjusted', {
    fromBudgetMs,
    toBudgetMs,
    confirmedBy: 'user',
    confirmationReference
  }, {
    lock: options.rootTaskLock,
    expectedPreviousEventHash: lastEventHash(current)
  });
  return { ...readRootTask({ stateRoot, rootTaskId }), idempotent: false };
}

export function recordResidualRisk(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  if (!options.rootTaskLock) {
    return withRootTaskMutationLock({ ...options, stateRoot, rootTaskId }, (rootTaskLock) => (
      recordResidualRisk({ ...options, stateRoot, rootTaskId, rootTaskLock })
    ));
  }
  assertRootTaskLock(options.rootTaskLock, { stateRoot, rootTaskId });
  const status = options.status;
  if (!RISK_STATUSES.has(status)) {
    throw new Error('RootTask 残留风险状态无效');
  }
  const current = readRootTask({ stateRoot, rootTaskId });
  if (!current.rootTask.executionBaseline) {
    throw new Error('RootTask 必须先冻结可执行基线才能记录残留风险');
  }
  const formalV1 = current.rootTask.versions.metricContractVersion === 'V1.0'
    && current.rootTask.versions.statisticalDefinitionVersion === 'V1.0';
  const delivery = current.rootTask.outcome.latestDelivery;
  if (formalV1 && !delivery) {
    throw new Error('正式 V1.0 残留风险必须在正式交付后记录并绑定该交付');
  }
  const data = {
    deliveryEventId: formalV1 ? delivery.eventId : null,
    riskHash: normalizeContentHash(options.riskHash),
    status,
    evidenceReference: normalizeSourceReference(options.evidenceReference),
    acceptanceReference: options.acceptanceReference
      ? normalizeSourceReference(options.acceptanceReference)
      : null
  };
  if ((status === 'user-accepted') !== Boolean(data.acceptanceReference)) {
    throw new Error('只有 user-accepted 残留风险必须且只能保存用户接受引用');
  }
  const latest = current.rootTask.outcome.residualRisk.latest;
  const existing = latest ? {
    deliveryEventId: latest.deliveryEventId,
    riskHash: latest.riskHash,
    status: latest.status,
    evidenceReference: latest.evidenceReference,
    acceptanceReference: latest.acceptanceReference
  } : null;
  if (existing && JSON.stringify(existing) === JSON.stringify(data)) {
    return { ...current, idempotent: true };
  }
  appendEvent(stateRoot, rootTaskId, 'residual-risk.recorded', data, {
    lock: options.rootTaskLock,
    expectedPreviousEventHash: lastEventHash(current)
  });
  return { ...readRootTask({ stateRoot, rootTaskId }), idempotent: false };
}

export function recordPostDeliveryChange(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  if (!options.rootTaskLock) {
    return withRootTaskMutationLock({ ...options, stateRoot, rootTaskId }, (rootTaskLock) => (
      recordPostDeliveryChange({ ...options, stateRoot, rootTaskId, rootTaskLock })
    ));
  }
  assertRootTaskLock(options.rootTaskLock, { stateRoot, rootTaskId });
  const classification = options.classification;
  const reasonCode = options.reasonCode;
  if (!POST_DELIVERY_REASONS[classification]?.has(reasonCode)) {
    throw new Error('RootTask 交付后变化分类或原因无效');
  }
  const evidenceReference = normalizeSourceReference(options.evidenceReference);
  const current = readRootTask({ stateRoot, rootTaskId });
  const firstDelivery = current.rootTask.outcome.firstFormalDelivery;
  if (!firstDelivery) {
    throw new Error('RootTask 只有首次正式交付后才能记录返工或其他交付后变化');
  }
  if (classification === 'new-scope'
    && current.rootTask.executionBaseline?.scope.status !== 'superseded') {
    throw new Error('新增需求或扩大范围必须先记录实质性范围变化和新 RootTask');
  }
  const data = {
    deliveryEventId: firstDelivery.eventId,
    classification,
    reasonCode,
    evidenceReference
  };
  const duplicate = current.rootTask.outcome.postDeliveryChanges.find((item) => (
    item.deliveryEventId === data.deliveryEventId
    && item.classification === classification
    && item.reasonCode === reasonCode
    && item.evidenceReference === evidenceReference
  ));
  if (duplicate) {
    return { ...current, idempotent: true };
  }
  appendEvent(stateRoot, rootTaskId, 'post-delivery-change.recorded', data, {
    lock: options.rootTaskLock,
    expectedPreviousEventHash: lastEventHash(current)
  });
  return { ...readRootTask({ stateRoot, rootTaskId }), idempotent: false };
}

export function recordExclusion(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  if (!options.rootTaskLock) {
    return withRootTaskMutationLock({ ...options, stateRoot, rootTaskId }, (rootTaskLock) => (
      recordExclusion({ ...options, stateRoot, rootTaskId, rootTaskLock })
    ));
  }
  assertRootTaskLock(options.rootTaskLock, { stateRoot, rootTaskId });
  if (!EXCLUSION_REASONS.has(options.reasonCode)) {
    throw new Error('RootTask 排除原因不在 V1.0 固定集合中');
  }
  const data = {
    reasonCode: options.reasonCode,
    evidenceReference: normalizeSourceReference(options.evidenceReference),
    confirmationReference: normalizeSourceReference(options.confirmationReference),
    confirmedBy: 'user',
    unrelatedToSystemOutcome: options.unrelatedToSystemOutcome === true
  };
  if (!data.unrelatedToSystemOutcome) {
    throw new Error('RootTask 排除必须由用户确认与系统耗时、质量、失败或未完成无关');
  }
  const current = readRootTask({ stateRoot, rootTaskId });
  const exclusion = current.rootTask.outcome.exclusion;
  if (exclusion) {
    const existing = {
      reasonCode: exclusion.reasonCode,
      evidenceReference: exclusion.evidenceReference,
      confirmationReference: exclusion.confirmationReference,
      confirmedBy: exclusion.confirmedBy,
      unrelatedToSystemOutcome: exclusion.unrelatedToSystemOutcome
    };
    if (JSON.stringify(existing) === JSON.stringify(data)) {
      return { ...current, idempotent: true };
    }
    throw new Error('RootTask 排除事件已经记录，不能重置');
  }
  appendEvent(stateRoot, rootTaskId, 'exclusion.recorded', data, {
    lock: options.rootTaskLock,
    expectedPreviousEventHash: lastEventHash(current)
  });
  return { ...readRootTask({ stateRoot, rootTaskId }), idempotent: false };
}

export function removeNewRootTask(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  if (!options.rootTaskLock) {
    return withRootTaskMutationLock({ ...options, stateRoot, rootTaskId }, (rootTaskLock) => (
      removeNewRootTask({ ...options, stateRoot, rootTaskId, rootTaskLock })
    ));
  }
  assertRootTaskLock(options.rootTaskLock, { stateRoot, rootTaskId });
  const taskId = options.taskId ? assertTaskId(options.taskId) : null;
  const expectedCreatedEventHash = options.expectedCreatedEventHash;
  if (!CONTENT_HASH_PATTERN.test(expectedCreatedEventHash ?? '')) {
    throw new Error('RootTask rollback 必须绑定本次 root.created eventHash');
  }
  const events = readEvents(stateRoot, rootTaskId);
  const linkedTaskId = events[1]?.eventType === 'task-run.linked'
    ? events[1].data?.taskId
    : null;
  if (events.length < 1
    || events.length > 2
    || events[0].eventType !== 'root.created'
    || events[0].eventHash !== expectedCreatedEventHash
    || (events.length === 2 && (!taskId || linkedTaskId !== taskId))) {
    throw new Error('只能回滚本次新建且没有其他关联的 RootTask');
  }
  const directory = eventDirectory(stateRoot, rootTaskId);
  for (const event of events.slice().reverse()) {
    fs.rmSync(path.join(directory, String(event.sequence).padStart(6, '0') + '.json'));
  }
  fs.rmdirSync(directory);
}

export function linkTaskRun(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  const taskId = assertTaskId(options.taskId);
  if (options.rootTaskLock && !options.taskRunLock) {
    throw new Error('跨 TaskRun/RootTask 变更必须先取得 TaskRun 锁');
  }
  if (!options.taskRunLock) {
    return withTaskRunMutationLock({ ...options, stateRoot }, taskId, (taskRunLock) => (
      linkTaskRun({ ...options, stateRoot, rootTaskId, taskId, taskRunLock })
    ));
  }
  assertTaskRunLock(options.taskRunLock, { stateRoot, taskId });
  if (!options.rootTaskLock) {
    return withRootTaskMutationLock({ ...options, stateRoot, rootTaskId }, (rootTaskLock) => (
      linkTaskRun({
        ...options,
        stateRoot,
        rootTaskId,
        taskId,
        taskRunLock: options.taskRunLock,
        rootTaskLock
      })
    ));
  }
  assertRootTaskLock(options.rootTaskLock, { stateRoot, rootTaskId });
  const current = readRootTask({ stateRoot, rootTaskId });
  if (current.rootTask.taskRunIds.includes(taskId)) {
    return { ...current, idempotent: true };
  }
  let task;
  try {
    task = readTaskRun({ stateRoot, taskId, lock: options.taskRunLock }).task;
  } catch {
    throw new Error('RootTask 不能关联不存在或无效的 TaskRun: ' + taskId);
  }
  if (task.taskId !== taskId || task.rootTaskId !== rootTaskId) {
    throw new Error('RootTask 与 TaskRun 关联身份不一致');
  }
  appendEvent(stateRoot, rootTaskId, 'task-run.linked', { taskId }, {
    lock: options.rootTaskLock,
    expectedPreviousEventHash: lastEventHash(current)
  });
  return { ...readRootTask({ stateRoot, rootTaskId }), idempotent: false };
}

export function recordTaskRunOutcome(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  const taskId = assertTaskId(options.taskId);
  if (options.rootTaskLock && !options.taskRunLock) {
    throw new Error('跨 TaskRun/RootTask 变更必须先取得 TaskRun 锁');
  }
  if (!options.taskRunLock) {
    return withTaskRunMutationLock({ ...options, stateRoot }, taskId, (taskRunLock) => (
      recordTaskRunOutcome({ ...options, stateRoot, rootTaskId, taskId, taskRunLock })
    ));
  }
  assertTaskRunLock(options.taskRunLock, { stateRoot, taskId });
  if (!options.rootTaskLock) {
    return withRootTaskMutationLock({ ...options, stateRoot, rootTaskId }, (rootTaskLock) => (
      recordTaskRunOutcome({
        ...options,
        stateRoot,
        rootTaskId,
        taskId,
        taskRunLock: options.taskRunLock,
        rootTaskLock
      })
    ));
  }
  assertRootTaskLock(options.rootTaskLock, { stateRoot, rootTaskId });
  const current = readRootTask({ stateRoot, rootTaskId });
  const taskSnapshot = readTaskRun({ stateRoot, taskId, lock: options.taskRunLock });
  const task = taskSnapshot.task;
  if (!current.rootTask.taskRunIds.includes(taskId)
    || task.rootTaskId !== rootTaskId
    || !TERMINAL_STATUSES.has(task.status)
    || !task.finishedAt) {
    throw new Error('RootTask 只能记录所属 TaskRun 的真实终态');
  }
  const existing = current.rootTask.outcome.taskRuns.results.find((item) => item.taskId === taskId);
  if (existing) {
    if (existing.status !== task.status
      || existing.finishedAt !== task.finishedAt) {
      throw new Error('RootTask 已记录的 TaskRun 终态与当前事实冲突');
    }
    if (existing.taskFinishedEventHash === null) {
      return { ...current, idempotent: true };
    }
    const finishedEvent = taskRunFinishedEvent(taskSnapshot);
    if (existing.taskFinishedEventHash !== finishedEvent.eventHash) {
      throw new Error('RootTask 已记录的 TaskRun 源事件代际与当前事实冲突');
    }
    return { ...current, idempotent: true };
  }
  const finishedEvent = taskRunFinishedEvent(taskSnapshot);
  appendEvent(stateRoot, rootTaskId, 'task-run.finished', {
    taskId,
    status: task.status,
    finishedAt: task.finishedAt,
    taskFinishedEventHash: finishedEvent.eventHash
  }, {
    lock: options.rootTaskLock,
    expectedPreviousEventHash: lastEventHash(current)
  });
  return { ...readRootTask({ stateRoot, rootTaskId }), idempotent: false };
}

export function reconcileTaskRunOutcomes(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const results = [];
  const anomalies = [];
  for (const taskId of listTaskRunAuthorityIds({ stateRoot })) {
    let snapshot;
    try {
      snapshot = readTaskRunAuthority({ stateRoot, taskId });
    } catch (error) {
      anomalies.push({
        taskId,
        code: 'task-run-authority-unreadable',
        errorCode: error?.code ?? error?.name ?? 'Error'
      });
      continue;
    }
    if (!TERMINAL_STATUSES.has(snapshot.task.status)) {
      continue;
    }
    const finishedEvents = snapshot.events.filter((event) => event.eventType === 'task.finished');
    if (finishedEvents.length !== 1 || finishedEvents[0].schemaVersion !== 2) {
      anomalies.push({
        taskId,
        code: 'legacy-or-ambiguous-task-finished',
        eventCount: finishedEvents.length,
        eventSchemaVersions: finishedEvents.map((event) => event.schemaVersion)
      });
      continue;
    }
    if (!snapshot.task.rootTaskId) {
      throw new Error('事件支持的终态 TaskRun 缺少 rootTaskId: ' + taskId);
    }
    const recorded = recordTaskRunOutcome({
      stateRoot,
      rootTaskId: snapshot.task.rootTaskId,
      taskId
    });
    const projected = recorded.rootTask.outcome.taskRuns.results
      .find((item) => item.taskId === taskId);
    results.push({
      taskId,
      rootTaskId: snapshot.task.rootTaskId,
      repaired: !recorded.idempotent,
      taskFinishedEventHash: projected?.taskFinishedEventHash ?? null,
      sourceConfidence: projected?.sourceConfidence ?? 'unavailable'
    });
  }
  return { stateRoot, results, anomalies };
}

function assertFormalTaskRunAuthority(rootTask, taskSnapshot) {
  const task = taskSnapshot.task;
  const result = rootTask.outcome.taskRuns.results.find((item) => item.taskId === task.taskId);
  const finishedEvent = taskRunFinishedEvent(taskSnapshot);
  if (task.schemaVersion < 6
    || task.compatibility !== null
    || task.coordination?.mode !== 'formal-worktree-lease'
    || task.rootTaskId !== rootTask.rootTaskId
    || result?.status !== task.status
    || result?.finishedAt !== task.finishedAt
    || result?.taskFinishedEventHash !== finishedEvent.eventHash
    || result?.sourceConfidence !== 'actual') {
    throw new Error('正式 V1.0 交付与验收要求 schema 6 TaskRun 和精确 task.finished→RootTask 权威绑定；legacy-unavailable 必须先显式 state-repair');
  }
}

export function recordDelivery(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const taskId = assertTaskId(options.taskId);
  if (options.rootTaskLock) {
    throw new Error('正式交付必须自行管理 RootTask 锁并在释放后处理工作树租约');
  }
  if (!options.taskRunLock) {
    return withTaskRunMutationLock({ ...options, stateRoot }, taskId, (taskRunLock) => (
      recordDelivery({ ...options, stateRoot, taskId, taskRunLock })
    ));
  }
  assertTaskRunLock(options.taskRunLock, { stateRoot, taskId });
  const taskSnapshot = readTaskRun({ stateRoot, taskId, lock: options.taskRunLock });
  const task = taskSnapshot.task;
  const rootTaskId = assertRootTaskId(task.rootTaskId);
  const evidenceReference = normalizeSourceReference(options.evidenceReference);
  const beforeLock = readRootTask({ stateRoot, rootTaskId });
  const beforeLockDelivery = beforeLock.rootTask.outcome.deliveries
    .find((item) => item.taskId === taskId);
  if (!beforeLockDelivery) {
    assertTaskWorktreeLease(task, { stateRoot });
  }
  let deliveryResult;
  withRootTaskMutationLock({ ...options, stateRoot, rootTaskId }, (rootTaskLock) => {
    let current = readRootTask({ stateRoot, rootTaskId });
    const existing = current.rootTask.outcome.deliveries
      .find((item) => item.taskId === taskId);
    if (existing) {
      if (existing.evidenceReference !== evidenceReference) {
        throw new Error('同一 TaskRun 的正式交付事件不能重置');
      }
      deliveryResult = { ...current, deliveryEventId: existing.eventId, idempotent: true };
      return;
    }
    assertTaskWorktreeLease(task, { stateRoot });
    recordTaskRunOutcome({
      stateRoot,
      rootTaskId,
      taskId,
      taskRunLock: options.taskRunLock,
      rootTaskLock
    });
    current = readRootTask({ stateRoot, rootTaskId });
    const checks = task.execution?.checkSummary;
    if (task.status !== 'completed'
      || !Number.isInteger(checks?.total)
      || checks.total < 1
      || checks.passed !== checks.total) {
      throw new Error('正式交付需要已完成 TaskRun 和至少一项全部通过的检查');
    }
    const formalV1 = current.rootTask.versions.metricContractVersion === 'V1.0'
      && current.rootTask.versions.statisticalDefinitionVersion === 'V1.0';
    if (formalV1) {
      assertFormalTaskRunAuthority(current.rootTask, taskSnapshot);
    }
    const artifact = formalV1 ? deliveryArtifact(task, evidenceReference) : null;
    const deliveryEvent = appendEvent(stateRoot, rootTaskId, 'delivery.recorded', {
      taskId,
      evidenceReference,
      artifact
    }, {
      lock: rootTaskLock,
      expectedPreviousEventHash: lastEventHash(current)
    });
    deliveryResult = {
      ...readRootTask({ stateRoot, rootTaskId }),
      deliveryEventId: deliveryEvent.eventId,
      idempotent: false
    };
  });
  let leaseRelease;
  try {
    leaseRelease = releaseTaskWorktreeLease(task, {
      stateRoot,
      reason: 'delivery-recorded',
      evidenceReference: 'root-task:delivery:' + taskId,
      metadata: { deliveryEventId: deliveryResult.deliveryEventId }
    });
  } catch (error) {
    throw new Error('正式交付已记录，但工作树租约释放失败: ' + error.message, {
      cause: error
    });
  }
  const { deliveryEventId, ...result } = deliveryResult;
  return { ...result, leaseRelease };
}

export function recordAcceptance(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  if (!options.rootTaskLock) {
    return withRootTaskMutationLock({ ...options, stateRoot, rootTaskId }, (rootTaskLock) => (
      recordAcceptance({ ...options, stateRoot, rootTaskId, rootTaskLock })
    ));
  }
  assertRootTaskLock(options.rootTaskLock, { stateRoot, rootTaskId });
  const decision = options.decision;
  if (!ACCEPTANCE_DECISIONS.has(decision)) {
    throw new Error('验收 decision 必须是 passed 或 rejected');
  }
  const current = readRootTask({ stateRoot, rootTaskId });
  const delivery = current.rootTask.outcome.deliveries.at(-1);
  if (!delivery) {
    throw new Error('验收必须关联已经记录的正式交付');
  }
  if (current.rootTask.versions.metricContractVersion === 'V1.0'
    && current.rootTask.versions.statisticalDefinitionVersion === 'V1.0') {
    assertFormalTaskRunAuthority(current.rootTask, readTaskRunAuthority({
      stateRoot,
      taskId: delivery.taskId
    }));
  }
  const evidenceReference = normalizeSourceReference(options.evidenceReference);
  const baseline = current.rootTask.executionBaseline;
  let assessment = null;
  if (baseline) {
    const risk = current.rootTask.outcome.residualRisk.latest;
    if (!risk) {
      throw new Error('V1.0 验收前必须记录最新残留风险');
    }
    assessment = {
      criteriaHash: normalizeContentHash(options.criteriaHash),
      criteriaDecision: options.criteriaDecision,
      criteriaEvidenceReference: normalizeSourceReference(options.criteriaEvidenceReference),
      scopeVersion: options.scopeVersion,
      residualRiskEventId: options.residualRiskEventId,
      noUnauthorizedSideEffects: options.noUnauthorizedSideEffects,
      noBusinessAmbiguity: options.noBusinessAmbiguity
    };
    if (assessment.criteriaHash !== baseline.acceptanceCriteriaHash
      || !['passed', 'failed'].includes(assessment.criteriaDecision)
      || !Number.isSafeInteger(assessment.scopeVersion)
      || assessment.scopeVersion !== baseline.scope.currentVersion
      || assessment.residualRiskEventId !== risk.eventId
      || (current.rootTask.metricContractBound && risk.deliveryEventId !== delivery.eventId)
      || typeof assessment.noUnauthorizedSideEffects !== 'boolean'
      || typeof assessment.noBusinessAmbiguity !== 'boolean') {
      throw new Error('V1.0 验收评估必须绑定当前标准、范围、风险和完整约束结果');
    }
    if (decision === 'passed'
      && (assessment.criteriaDecision !== 'passed'
        || assessment.noUnauthorizedSideEffects !== true
        || assessment.noBusinessAmbiguity !== true
        || risk.status === 'unresolved'
        || baseline.scope.status === 'superseded')) {
      throw new Error('passed 验收不满足 V1.0 质量、安全、风险或范围约束');
    }
  }
  const latest = current.rootTask.outcome.latestAcceptance;
  if (latest?.deliveryEventId === delivery.eventId
    && latest.decision === decision
    && latest.evidenceReference === evidenceReference
    && JSON.stringify(latest.assessment) === JSON.stringify(assessment)) {
    return { ...current, idempotent: true };
  }
  appendEvent(stateRoot, rootTaskId, 'acceptance.recorded', {
    taskId: delivery.taskId,
    deliveryEventId: delivery.eventId,
    decision,
    source: 'user',
    evidenceReference,
    assessment
  }, {
    lock: options.rootTaskLock,
    expectedPreviousEventHash: lastEventHash(current)
  });
  return { ...readRootTask({ stateRoot, rootTaskId }), idempotent: false };
}
