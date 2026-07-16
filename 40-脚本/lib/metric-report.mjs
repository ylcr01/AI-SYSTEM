import fs from 'node:fs';
import path from 'node:path';
import { listRequests } from './request-intake.mjs';
import { LEGACY_CONTRACT_VERSION, readRootTask } from './root-task.mjs';
import { SYSTEM_ROOT } from './registry.mjs';
import { readServiceScopes } from './service-scope.mjs';
import { readTaskRun } from './task-run-store.mjs';

const ROOT_TASK_DIRECTORY_PATTERN = /^root-[a-z0-9][a-z0-9._-]{0,127}$/i;
const METRIC_CONTRACT_VERSION = 'V1.0';

function stateRoot(value) {
  return path.resolve(value ?? path.join(SYSTEM_ROOT, '80-运行状态'));
}

function boundary(value, name) {
  if (value === null || value === undefined) {
    return null;
  }
  if (!Number.isFinite(Date.parse(value))) {
    throw new Error(name + ' 必须是有效 ISO 时间');
  }
  return new Date(value).toISOString();
}

function ratio(numerator, denominator, emptyReason) {
  return {
    value: denominator === 0 ? null : numerator / denominator,
    numerator,
    denominator,
    confidence: denominator === 0 ? 'unavailable' : 'actual',
    reason: denominator === 0 ? emptyReason : null
  };
}

function guardedRatio(numerator, denominator, emptyReason, anomalyCount) {
  const result = ratio(numerator, denominator, emptyReason);
  return anomalyCount === 0 ? result : {
    ...result,
    value: null,
    confidence: 'unavailable',
    reason: 'anti-gaming-anomalies'
  };
}

function readRoots(root) {
  const directory = path.join(root, 'root-tasks');
  if (!fs.existsSync(directory)) {
    return [];
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isDirectory()
    || !ROOT_TASK_DIRECTORY_PATTERN.test(entry.name))) {
    throw new Error('RootTask 目录包含无法识别的条目');
  }
  return entries.map((entry) => (
    readRootTask({ stateRoot: root, rootTaskId: entry.name }).rootTask
  ));
}

function isV1(rootTask) {
  return rootTask.versions.metricContractVersion === METRIC_CONTRACT_VERSION
    && rootTask.versions.statisticalDefinitionVersion === METRIC_CONTRACT_VERSION;
}

function evaluateNorthStar(root, request, rootState) {
  const reasons = [];
  const baseline = root.executionBaseline;
  const firstDelivery = root.outcome.firstFormalDelivery;
  const firstAcceptance = firstDelivery
    ? root.outcome.acceptances.find((item) => item.deliveryEventId === firstDelivery.eventId)
    : null;
  const mainDurationMs = firstAcceptance
    ? Date.parse(firstAcceptance.recordedAt) - Date.parse(request.receivedAt)
    : null;

  if (!baseline) {
    reasons.push('executable-baseline-missing');
  }
  if (!firstDelivery) {
    reasons.push('first-formal-delivery-missing');
  }
  if (!firstAcceptance || firstAcceptance.decision !== 'passed') {
    reasons.push('first-formal-delivery-not-accepted');
  }
  if (root.outcome.latestAcceptance?.decision !== 'passed') {
    reasons.push('current-root-not-accepted');
  }
  if (baseline && firstAcceptance && mainDurationMs > baseline.budget.firstFrozenMs) {
    reasons.push('first-budget-exceeded');
  }
  if (mainDurationMs !== null && mainDurationMs < 0) {
    reasons.push('invalid-event-time-order');
  }
  if (root.outcome.substantiveReworkCount > 0) {
    reasons.push('substantive-rework-recorded');
  }
  if (root.taskRunIds.length === 0
    || root.outcome.taskRuns.pending > 0
    || root.outcome.taskRuns.statuses.completed !== root.taskRunIds.length) {
    reasons.push('necessary-task-runs-not-completed');
  }

  const taskRuns = [];
  for (const taskId of root.taskRunIds) {
    try {
      const task = readTaskRun({ stateRoot: rootState, taskId }).task;
      taskRuns.push(task);
      if (task.rootTaskId !== root.rootTaskId
        || task.contractBinding.constitutionVersion !== root.versions.constitutionVersion
        || task.contractBinding.metricContractVersion !== root.versions.metricContractVersion
        || task.contractBinding.statisticalDefinitionVersion
          !== root.versions.statisticalDefinitionVersion
        || task.contractBinding.serviceScopeVersion !== root.versions.serviceScopeVersion
        || task.contractBinding.confidence !== 'actual') {
        reasons.push('task-run-contract-mismatch');
      }
      if (task.status !== 'completed' || task.execution.checks?.status !== 'passed') {
        reasons.push('task-run-checks-not-passed');
      }
      if (task.execution.checkProvenance !== 'internal-execution'
        || task.execution.verificationSnapshot?.source !== 'internal-execution') {
        reasons.push('task-run-checks-not-internal');
      }
    } catch {
      reasons.push('task-run-evidence-missing');
    }
  }

  const assessment = firstAcceptance?.assessment;
  if (!assessment
    || assessment.criteriaDecision !== 'passed'
    || assessment.noUnauthorizedSideEffects !== true
    || assessment.noBusinessAmbiguity !== true) {
    reasons.push('acceptance-constraints-not-proven');
  }
  if (!root.outcome.residualRisk.latest
    || root.outcome.residualRisk.latest.status === 'unresolved') {
    reasons.push('residual-risk-not-cleared');
  }
  if (firstDelivery && !firstDelivery.artifact) {
    reasons.push('delivery-artifact-not-bound');
  }
  if (firstDelivery
    && root.outcome.residualRisk.latest?.deliveryEventId !== firstDelivery.eventId) {
    reasons.push('residual-risk-delivery-mismatch');
  }
  if (baseline?.scope.status === 'superseded') {
    reasons.push('root-scope-superseded');
  }

  return {
    rootTaskId: root.rootTaskId,
    requestId: request.requestId,
    included: true,
    passed: reasons.length === 0,
    mainDurationMs,
    firstFrozenBudgetMs: baseline?.budget.firstFrozenMs ?? null,
    taskRunCount: taskRuns.length,
    reasons: [...new Set(reasons)]
  };
}

export function buildMetricReport(options = {}) {
  const root = stateRoot(options.stateRoot);
  const receivedFrom = boundary(options.receivedFrom, 'receivedFrom');
  const receivedBefore = boundary(options.receivedBefore, 'receivedBefore');
  if (receivedFrom && receivedBefore && receivedFrom >= receivedBefore) {
    throw new Error('receivedFrom 必须早于 receivedBefore');
  }

  const generatedAt = new Date().toISOString();
  const allRequests = listRequests({ stateRoot: root }).requests;
  const requests = allRequests.filter((request) => (
    (!receivedFrom || request.receivedAt >= receivedFrom)
    && (!receivedBefore || request.receivedAt < receivedBefore)
  ));
  const roots = readRoots(root);
  const rootsById = new Map(roots.map((item) => [item.rootTaskId, item]));
  const requestsById = new Map(allRequests.map((item) => [item.requestId, item]));
  const allUniqueRoots = new Map();
  const scopeState = readServiceScopes({ registryFile: options.serviceScopeRegistry }).serviceScope;
  const publishedScopes = new Map(scopeState.versions.map((item) => (
    [item.contract.version, item.contractHash]
  )));
  const anomalies = [];
  const evaluations = [];
  const outside = [];
  const coverage = {
    totalRequests: requests.length,
    uniqueRequests: 0,
    duplicateRequests: 0,
    governedV1Requests: 0,
    legacyRequests: 0,
    inScope: 0,
    outOfScope: 0,
    requiresReview: 0,
    pendingDecision: 0,
    allowedExclusions: 0
  };
  let acceptanceNumerator = 0;
  let acceptanceDenominator = 0;
  let northStarNumerator = 0;
  let northStarDenominator = 0;

  for (const request of allRequests) {
    if (request.deduplication.status !== 'unique') {
      continue;
    }
    if (allUniqueRoots.has(request.rootTaskId)) {
      anomalies.push({
        code: 'multiple-unique-requests-share-root',
        rootTaskId: request.rootTaskId,
        requestIds: [allUniqueRoots.get(request.rootTaskId), request.requestId]
      });
    } else {
      allUniqueRoots.set(request.rootTaskId, request.requestId);
    }
  }

  for (const request of requests) {
    if (request.deduplication.status === 'duplicate') {
      coverage.duplicateRequests += 1;
      const original = requestsById.get(request.deduplication.duplicateOf);
      if (!original || original.rootTaskId !== request.rootTaskId
        || original.contentHash !== request.contentHash
        || original.sourceReference !== request.sourceReference) {
        anomalies.push({ code: 'duplicate-link-invalid', requestId: request.requestId });
      }
      continue;
    }

    coverage.uniqueRequests += 1;
    const rootTask = rootsById.get(request.rootTaskId);
    if (!rootTask) {
      anomalies.push({ code: 'request-root-missing', requestId: request.requestId });
      continue;
    }
    if (rootTask.sourceReference !== 'request:' + request.requestId
      || rootTask.contentHash !== request.contentHash
      || rootTask.versions.serviceScopeVersion !== request.serviceScopeVersion) {
      anomalies.push({ code: 'request-root-binding-mismatch', requestId: request.requestId });
      continue;
    }
    if (!isV1(rootTask)) {
      coverage.legacyRequests += 1;
      continue;
    }
    coverage.governedV1Requests += 1;
    if (request.serviceScopeVersion === LEGACY_CONTRACT_VERSION
      || publishedScopes.get(request.serviceScopeVersion) !== request.serviceScopeContractHash) {
      anomalies.push({ code: 'service-scope-evidence-missing', requestId: request.requestId });
      continue;
    }

    const scopeDecision = request.decision?.scopeDecision ?? null;
    if (scopeDecision === 'out-of-scope') {
      coverage.outOfScope += 1;
      outside.push({ requestId: request.requestId, rootTaskId: rootTask.rootTaskId });
      continue;
    }
    if (scopeDecision === 'in-scope') {
      coverage.inScope += 1;
    } else if (scopeDecision === 'requires-review') {
      coverage.requiresReview += 1;
    } else {
      coverage.pendingDecision += 1;
    }
    if (rootTask.outcome.exclusion) {
      coverage.allowedExclusions += 1;
      evaluations.push({
        rootTaskId: rootTask.rootTaskId,
        requestId: request.requestId,
        included: false,
        passed: null,
        reason: 'allowed-exclusion:' + rootTask.outcome.exclusion.reasonCode
      });
      continue;
    }

    acceptanceDenominator += 1;
    if (request.decision?.decision === 'accepted') {
      acceptanceNumerator += 1;
      northStarDenominator += 1;
      const evaluation = evaluateNorthStar(rootTask, request, root);
      evaluations.push(evaluation);
      if (evaluation.passed) {
        northStarNumerator += 1;
      }
    } else {
      evaluations.push({
        rootTaskId: rootTask.rootTaskId,
        requestId: request.requestId,
        included: false,
        passed: null,
        reason: request.status === 'pending' ? 'request-pending' : 'request-not-accepted'
      });
    }
  }

  for (const rootTask of roots) {
    if (isV1(rootTask) && !allUniqueRoots.has(rootTask.rootTaskId)) {
      anomalies.push({ code: 'v1-root-without-unique-request', rootTaskId: rootTask.rootTaskId });
    }
  }

  return {
    schemaVersion: 1,
    metricContractVersion: METRIC_CONTRACT_VERSION,
    statisticalDefinitionVersion: METRIC_CONTRACT_VERSION,
    generatedAt,
    period: { receivedFrom, receivedBefore, outcomeSnapshotAt: generatedAt },
    northStar: {
      name: '时间预算内首次验收通过率',
      ...guardedRatio(
        northStarNumerator,
        northStarDenominator,
        'no-accepted-v1-root-tasks',
        anomalies.length
      )
    },
    taskAcceptanceRate: {
      name: '任务承接率',
      ...guardedRatio(
        acceptanceNumerator,
        acceptanceDenominator,
        'no-effective-v1-requests',
        anomalies.length
      )
    },
    coverage: { ...coverage, outsideRequests: outside },
    samples: evaluations,
    antiGaming: {
      status: anomalies.length === 0 ? 'passed' : 'failed',
      anomalies
    },
    stateRoot: root
  };
}
