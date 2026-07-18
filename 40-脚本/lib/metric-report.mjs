import fs from 'node:fs';
import path from 'node:path';
import {
  buildAlphaLiteObservation,
  summarizeObservedAlphaCohort
} from './alpha-lite-observation.mjs';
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
    reason: 'known-record-anomalies'
  };
}

function unavailablePopulationMetric(name, metricDenominatorScope, anomalyCount) {
  return {
    name,
    value: null,
    numerator: null,
    denominator: null,
    confidence: 'unavailable',
    reason: 'host-request-capture-unavailable',
    limitations: [
      'host-request-capture-unavailable',
      ...(anomalyCount === 0 ? [] : ['known-record-anomalies'])
    ],
    sourcePopulationScope: 'host-request-goals',
    metricDenominatorScope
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

function observedAlphaLite(roots, requests, rootState, requestIds, bounded) {
  const requestsByRoot = new Map();
  for (const request of requests) {
    const current = requestsByRoot.get(request.rootTaskId);
    if (!current || (current.deduplication?.status === 'duplicate'
      && request.deduplication?.status === 'unique')) {
      requestsByRoot.set(request.rootTaskId, request);
    }
  }
  const observations = [];
  for (const rootTask of roots) {
    const request = requestsByRoot.get(rootTask.rootTaskId) ?? null;
    if (bounded && (!request || !requestIds.has(request.requestId))) {
      continue;
    }
    const taskRuns = [];
    for (const taskId of rootTask.taskRunIds) {
      try {
        const task = readTaskRun({ stateRoot: rootState, taskId }).task;
        const alphaLite = task.decisionGate?.alphaLite ?? task.alphaLite;
        taskRuns.push(alphaLite && alphaLite !== task.alphaLite ? {
          ...task,
          tier: alphaLite.workflowTier,
          workflowTier: alphaLite.workflowTier,
          alphaLite
        } : task);
      } catch {
        // Missing views are represented by the pure projection as an exclusion reason.
      }
    }
    const effectiveTiers = [...new Set(taskRuns
      .map((task) => task.alphaLite?.workflowTier)
      .filter(Boolean))];
    const effectiveTier = effectiveTiers.length === 1 ? effectiveTiers[0] : null;
    const projectedRoot = effectiveTier ? {
      ...rootTask,
      tier: effectiveTier,
      workflowTier: effectiveTier,
      alphaLite: {
        ...rootTask.alphaLite,
        tier: effectiveTier,
        workflowTier: effectiveTier
      }
    } : rootTask;
    observations.push(buildAlphaLiteObservation({ request, rootTask: projectedRoot, taskRuns }));
  }
  return summarizeObservedAlphaCohort(observations);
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
  const requestIds = new Set(requests.map((request) => request.requestId));
  const hasPeriodBoundary = Boolean(receivedFrom || receivedBefore);
  const roots = readRoots(root);
  const rootsById = new Map(roots.map((item) => [item.rootTaskId, item]));
  const requestsById = new Map(allRequests.map((item) => [item.requestId, item]));
  const allUniqueRoots = new Map();
  const scopeState = readServiceScopes({ registryFile: options.serviceScopeRegistry }).serviceScope;
  const publishedScopes = new Map(scopeState.versions.map((item) => (
    [item.contract.version, item.contractHash]
  )));
  const globalStateAnomalies = [];
  const periodAnomalies = [];
  const evaluations = [];
  const outside = [];
  const coverage = {
    populationScope: 'request-intake-recorded-cohort',
    recordedRequests: requests.length,
    recordedUniqueRequests: 0,
    recordedDuplicateRequests: 0,
    recordedGovernedV1Requests: 0,
    recordedLegacyRequests: 0,
    recordedInScope: 0,
    recordedOutOfScope: 0,
    recordedRequiresReview: 0,
    recordedPendingDecision: 0,
    recordedAllowedExclusions: 0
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
      globalStateAnomalies.push({
        code: 'multiple-unique-requests-share-root',
        scope: 'global-state',
        rootTaskId: request.rootTaskId,
        requestIds: [allUniqueRoots.get(request.rootTaskId), request.requestId]
      });
    } else {
      allUniqueRoots.set(request.rootTaskId, request.requestId);
    }
  }

  for (const request of requests) {
    if (request.deduplication.status === 'duplicate') {
      coverage.recordedDuplicateRequests += 1;
      const original = requestsById.get(request.deduplication.duplicateOf);
      if (!original || original.rootTaskId !== request.rootTaskId
        || original.contentHash !== request.contentHash
        || original.sourceReference !== request.sourceReference) {
        periodAnomalies.push({
          code: 'duplicate-link-invalid',
          scope: 'report-period-recorded-cohort',
          requestId: request.requestId
        });
      }
      continue;
    }

    coverage.recordedUniqueRequests += 1;
    const rootTask = rootsById.get(request.rootTaskId);
    if (!rootTask) {
      periodAnomalies.push({
        code: 'request-root-missing',
        scope: 'report-period-recorded-cohort',
        requestId: request.requestId
      });
      continue;
    }
    if (rootTask.sourceReference !== 'request:' + request.requestId
      || rootTask.contentHash !== request.contentHash
      || rootTask.versions.serviceScopeVersion !== request.serviceScopeVersion) {
      periodAnomalies.push({
        code: 'request-root-binding-mismatch',
        scope: 'report-period-recorded-cohort',
        requestId: request.requestId
      });
      continue;
    }
    if (!isV1(rootTask)) {
      coverage.recordedLegacyRequests += 1;
      continue;
    }
    coverage.recordedGovernedV1Requests += 1;
    if (request.serviceScopeVersion === LEGACY_CONTRACT_VERSION
      || publishedScopes.get(request.serviceScopeVersion) !== request.serviceScopeContractHash) {
      periodAnomalies.push({
        code: 'service-scope-evidence-missing',
        scope: 'report-period-recorded-cohort',
        requestId: request.requestId
      });
      continue;
    }

    const scopeDecision = request.decision?.scopeDecision ?? null;
    if (scopeDecision === 'out-of-scope') {
      coverage.recordedOutOfScope += 1;
      outside.push({ requestId: request.requestId, rootTaskId: rootTask.rootTaskId });
      continue;
    }
    if (scopeDecision === 'in-scope') {
      coverage.recordedInScope += 1;
    } else if (scopeDecision === 'requires-review') {
      coverage.recordedRequiresReview += 1;
    } else {
      coverage.recordedPendingDecision += 1;
    }
    if (rootTask.outcome.exclusion) {
      coverage.recordedAllowedExclusions += 1;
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
      globalStateAnomalies.push({
        code: 'v1-root-without-unique-request',
        scope: 'global-state',
        rootTaskId: rootTask.rootTaskId
      });
    }
  }

  const cohortGlobalAnomalies = globalStateAnomalies.filter((anomaly) => (
    !hasPeriodBoundary
    || anomaly.requestIds?.some((requestId) => requestIds.has(requestId))
  ));
  const cohortAnomalies = [...periodAnomalies, ...cohortGlobalAnomalies];
  const knownAnomalies = [...globalStateAnomalies, ...periodAnomalies];
  const alphaLiteSummary = observedAlphaLite(
    roots,
    allRequests,
    root,
    requestIds,
    hasPeriodBoundary
  );

  const observedNorthStar = {
    name: '已记录 cohort 的时间预算内首次验收通过率',
    metricDenominatorScope: 'recorded-accepted-nonexcluded-v1-root-tasks',
    ...guardedRatio(
      northStarNumerator,
      northStarDenominator,
      'no-accepted-v1-root-tasks',
      cohortAnomalies.length
    )
  };
  const observedTaskAcceptanceRate = {
    name: '已记录 cohort 的任务承接率',
    metricDenominatorScope: 'recorded-effective-nonduplicate-non-out-of-scope-goals',
    ...guardedRatio(
      acceptanceNumerator,
      acceptanceDenominator,
      'no-effective-v1-requests',
      cohortAnomalies.length
    )
  };

  return {
    schemaVersion: 2,
    metricContractVersion: METRIC_CONTRACT_VERSION,
    statisticalDefinitionVersion: METRIC_CONTRACT_VERSION,
    generatedAt,
    period: { receivedFrom, receivedBefore, outcomeSnapshotAt: generatedAt },
    northStar: unavailablePopulationMetric(
      '时间预算内首次验收通过率',
      'accepted-nonexcluded-v1-root-tasks',
      knownAnomalies.length
    ),
    taskAcceptanceRate: unavailablePopulationMetric(
      '任务承接率',
      'effective-nonduplicate-non-out-of-scope-host-goals',
      knownAnomalies.length
    ),
    observedCohort: {
      sourcePopulationScope: 'request-intake-recorded-cohort',
      northStar: observedNorthStar,
      taskAcceptanceRate: observedTaskAcceptanceRate,
      knownAnomalyStatus: cohortAnomalies.length === 0 ? 'none-detected' : 'detected',
      knownAnomalyScopes: [
        'report-period-recorded-cohort',
        ...(cohortGlobalAnomalies.length > 0 || !hasPeriodBoundary ? ['global-state'] : [])
      ],
      anomalies: cohortAnomalies,
      samples: evaluations
    },
    observedAlphaLite: alphaLiteSummary,
    coverage: {
      ...coverage,
      recordedOutsideRequests: outside,
      hostCapture: {
        status: 'unavailable',
        confidence: 'unavailable',
        reason: 'host-request-capture-unavailable',
        observedHostGoals: null,
        matchedRecordedRequests: null,
        captureRate: {
          value: null,
          numerator: null,
          denominator: null,
          confidence: 'unavailable',
          reason: 'host-request-capture-unavailable'
        }
      }
    },
    antiGaming: {
      status: knownAnomalies.length === 0 ? 'unavailable' : 'failed',
      confidence: knownAnomalies.length === 0 ? 'unavailable' : 'actual',
      reason: knownAnomalies.length === 0
        ? 'host-request-capture-unavailable'
        : 'known-anomalies-detected',
      anomalyCounts: {
        reportPeriod: periodAnomalies.length,
        globalState: globalStateAnomalies.length
      },
      anomalies: knownAnomalies
    },
    stateRoot: root
  };
}
