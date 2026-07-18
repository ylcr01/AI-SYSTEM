const COHORT_ID = 'alpha-lite-v1';
const SAMPLE_CLASSES = [
  'formal-v1',
  'legacy',
  'mechanical-test',
  'unavailable'
];
const CONFIDENCES = new Set(['actual', 'derived', 'reported', 'unavailable']);
const TIERS = new Set(['T1', 'T2', 'T3']);
const ACCEPTANCE_SOURCES = new Set([
  'user_defined',
  'ai_extracted',
  'human_confirmed'
]);
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'blocked', 'cancelled']);
const HASH_PATTERN = /^[a-f0-9]{64}$/i;
const GIT_OBJECT_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const MEASUREMENT_FIELDS = [
  'receivedAt',
  'executableBaselineAt',
  'firstDeliveryAt',
  'acceptedAt',
  'budgetMs',
  'budgetSource',
  'durationMs',
  'executionDurationMs',
  'firstPass',
  'reworkCount',
  'humanInterventionCount',
  'providerTokens',
  'failureReason',
  'checkSummary',
  'deliveryEvidence',
  'acceptanceEvidence'
];
const PERCENTILE_FIELDS = [
  'budgetMs',
  'durationMs',
  'executionDurationMs',
  'reworkCount',
  'humanInterventionCount',
  'providerTokens'
];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unavailable() {
  return { value: null, confidence: 'unavailable' };
}

function measurement(value, confidence) {
  return value === null || value === undefined || !CONFIDENCES.has(confidence)
    || confidence === 'unavailable'
    ? unavailable()
    : { value, confidence };
}

function validIso(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function timestamp(value) {
  return validIso(value) ? measurement(new Date(value).toISOString(), 'actual') : unavailable();
}

function ordered(items, timeField, idField) {
  return [...items].sort((left, right) => {
    const leftTime = validIso(left?.[timeField]) ? Date.parse(left[timeField]) : Number.MAX_SAFE_INTEGER;
    const rightTime = validIso(right?.[timeField]) ? Date.parse(right[timeField]) : Number.MAX_SAFE_INTEGER;
    return leftTime - rightTime || String(left?.[idField] ?? '').localeCompare(String(right?.[idField] ?? ''));
  });
}

function confidenceFor(values) {
  if (values.some((item) => item.confidence === 'reported')) {
    return 'reported';
  }
  return values.every((item) => item.confidence === 'actual') ? 'actual' : 'derived';
}

function numericMeasurement(value) {
  if (!isObject(value) || value.confidence === 'unavailable'
    || !CONFIDENCES.has(value.confidence)
    || !Number.isFinite(value.value) || value.value < 0) {
    return unavailable();
  }
  return measurement(value.value, value.confidence);
}

function sumMeasurements(values) {
  const normalized = values.map(numericMeasurement);
  if (normalized.length === 0 || normalized.some((item) => item.confidence === 'unavailable')) {
    return unavailable();
  }
  return measurement(
    normalized.reduce((total, item) => total + item.value, 0),
    confidenceFor(normalized)
  );
}

function explicitTier(rootTask, taskRuns) {
  const candidates = [
    rootTask?.tier,
    rootTask?.alphaLite?.tier,
    ...taskRuns.flatMap((task) => [
      task?.tier,
      task?.alphaLite?.tier,
      task?.classification?.tier?.value
    ])
  ].filter((value) => TIERS.has(value));
  const distinct = [...new Set(candidates)];
  return { value: distinct.length === 1 ? distinct[0] : null, mismatch: distinct.length > 1 };
}

function acceptanceCriteriaSource(request, rootTask) {
  const candidates = [
    rootTask?.executionBaseline?.acceptanceCriteriaSource,
    rootTask?.acceptanceCriteriaSource,
    request?.acceptanceCriteriaSource
  ].filter((value) => ACCEPTANCE_SOURCES.has(value));
  const distinct = [...new Set(candidates)];
  return { value: distinct.length === 1 ? distinct[0] : null, mismatch: distinct.length > 1 };
}

function mechanicalMarker(request, rootTask, taskRuns) {
  const sources = [request?.sourceReference, rootTask?.sourceReference];
  return request?.sampleClass === 'mechanical-test'
    || rootTask?.sampleClass === 'mechanical-test'
    || request?.mechanicalTest === true
    || rootTask?.mechanicalTest === true
    || sources.some((value) => /^(?:fixture|mechanical-test):/i.test(value ?? ''))
    || taskRuns.some((task) => task?.sampleClass === 'mechanical-test'
      || task?.mechanicalTest === true
      || task?.compatibility?.reason === 'test');
}

function legacyMarker(request, rootTask, taskRuns) {
  const versions = rootTask?.versions ?? {};
  return request?.sampleClass === 'legacy'
    || rootTask?.sampleClass === 'legacy'
    || request?.serviceScopeVersion === 'legacy/unavailable'
    || versions.metricContractVersion === 'legacy/unavailable'
    || versions.statisticalDefinitionVersion === 'legacy/unavailable'
    || taskRuns.some((task) => task?.sampleClass === 'legacy'
      || task?.compatibility?.mode === 'legacy');
}

function formalV1Binding(rootTask) {
  const versions = rootTask?.versions ?? {};
  return rootTask?.metricContractBound === true
    && versions.constitutionVersion === 'V1.0'
    && versions.metricContractVersion === 'V1.0'
    && versions.statisticalDefinitionVersion === 'V1.0'
    && typeof versions.serviceScopeVersion === 'string'
    && versions.serviceScopeVersion !== 'legacy/unavailable';
}

function sampleClass(request, rootTask, taskRuns) {
  if (mechanicalMarker(request, rootTask, taskRuns)) {
    return 'mechanical-test';
  }
  if (legacyMarker(request, rootTask, taskRuns)) {
    return 'legacy';
  }
  return formalV1Binding(rootTask) ? 'formal-v1' : 'unavailable';
}

function sameContract(task, rootTask) {
  const taskContract = task?.contractBinding ?? {};
  const rootContract = rootTask?.versions ?? {};
  return taskContract.confidence === 'actual'
    && taskContract.constitutionVersion === rootContract.constitutionVersion
    && taskContract.metricContractVersion === rootContract.metricContractVersion
    && taskContract.statisticalDefinitionVersion === rootContract.statisticalDefinitionVersion
    && taskContract.serviceScopeVersion === rootContract.serviceScopeVersion;
}

function validDelivery(delivery, task) {
  const artifact = delivery?.artifact;
  const snapshot = task?.execution?.verificationSnapshot;
  return typeof delivery?.eventId === 'string'
    && typeof delivery?.taskId === 'string'
    && /^commit:(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(delivery?.evidenceReference ?? '')
    && artifact?.schemaVersion === 1
    && artifact.kind === 'git-commit'
    && GIT_OBJECT_PATTERN.test(artifact.commitSha ?? '')
    && GIT_OBJECT_PATTERN.test(artifact.treeHash ?? '')
    && HASH_PATTERN.test(artifact.verificationSnapshotHash ?? '')
    && task?.status === 'completed'
    && task?.execution?.checkProvenance === 'internal-execution'
    && snapshot?.source === 'internal-execution'
    && snapshot.snapshotHash === artifact.verificationSnapshotHash
    && snapshot.treeHash === artifact.treeHash;
}

function deliveryEvidence(delivery) {
  if (!delivery) {
    return unavailable();
  }
  return measurement({
    eventId: delivery.eventId,
    taskId: delivery.taskId,
    evidenceReference: delivery.evidenceReference,
    artifact: {
      schemaVersion: delivery.artifact.schemaVersion,
      kind: delivery.artifact.kind,
      commitSha: delivery.artifact.commitSha,
      treeHash: delivery.artifact.treeHash,
      verificationSnapshotHash: delivery.artifact.verificationSnapshotHash
    }
  }, 'actual');
}

function acceptanceEvidence(acceptance) {
  if (!acceptance) {
    return unavailable();
  }
  return measurement({
    eventId: acceptance.eventId,
    taskId: acceptance.taskId,
    deliveryEventId: acceptance.deliveryEventId,
    decision: acceptance.decision,
    source: acceptance.source,
    evidenceReference: acceptance.evidenceReference
  }, 'actual');
}

function aggregateCheckSummary(taskRuns) {
  const summaries = taskRuns.map((task) => task?.execution?.checkSummary).map((summary) => {
    if (!isObject(summary) || summary.confidence === 'unavailable'
      || !CONFIDENCES.has(summary.confidence)
      || !Number.isSafeInteger(summary.passed) || summary.passed < 0
      || !Number.isSafeInteger(summary.total) || summary.total < summary.passed) {
      return null;
    }
    return summary;
  });
  if (summaries.length === 0 || summaries.some((summary) => summary === null)) {
    return unavailable();
  }
  return measurement({
    passed: summaries.reduce((total, item) => total + item.passed, 0),
    total: summaries.reduce((total, item) => total + item.total, 0)
  }, confidenceFor(summaries));
}

function failureReason(taskRuns, latestAcceptance) {
  const reasons = [];
  let confidence = 'derived';
  for (const task of taskRuns) {
    const explicit = task?.outcome?.failureReason ?? task?.failureReason;
    if (isObject(explicit) && explicit.confidence !== 'unavailable'
      && CONFIDENCES.has(explicit.confidence) && explicit.value !== null) {
      const values = Array.isArray(explicit.value) ? explicit.value : [explicit.value];
      reasons.push(...values.map(String));
      confidence = explicit.confidence;
    } else if (['failed', 'blocked', 'cancelled'].includes(task?.status)) {
      reasons.push('task-run-status:' + task.status);
    } else if (!TERMINAL_STATUSES.has(task?.status)) {
      reasons.push('task-run-incomplete');
    }
  }
  if (latestAcceptance?.decision === 'rejected') {
    reasons.push('acceptance-rejected');
  }
  const distinct = [...new Set(reasons)].sort();
  return distinct.length === 0 ? unavailable() : measurement(distinct, confidence);
}

function duration(start, end) {
  if (start.confidence === 'unavailable' || end.confidence === 'unavailable') {
    return unavailable();
  }
  const value = Date.parse(end.value) - Date.parse(start.value);
  return value < 0 ? unavailable() : measurement(value, 'derived');
}

function addIssue(issues, location, message) {
  issues.push({ location, message });
}

function validateMeasurement(value, location, issues) {
  if (!isObject(value) || !Object.hasOwn(value, 'value')
    || !CONFIDENCES.has(value.confidence)) {
    addIssue(issues, location, '必须是合法 measurement');
    return;
  }
  if ((value.confidence === 'unavailable') !== (value.value === null)) {
    addIssue(issues, location, 'unavailable 必须且只能使用 null 值');
  }
}

export function validateAlphaLiteObservation(observation) {
  const issues = [];
  if (!isObject(observation)) {
    return [{ location: 'observation', message: '必须是对象' }];
  }
  if (observation.schemaVersion !== 1) {
    addIssue(issues, 'schemaVersion', '只支持版本 1');
  }
  if (observation.cohortId !== COHORT_ID) {
    addIssue(issues, 'cohortId', '必须是 alpha-lite-v1');
  }
  if (!SAMPLE_CLASSES.includes(observation.sampleClass)) {
    addIssue(issues, 'sampleClass', '样本类别无效');
  }
  if (typeof observation.eligible !== 'boolean') {
    addIssue(issues, 'eligible', '必须是布尔值');
  }
  if (observation.eligible && (observation.sampleClass !== 'formal-v1'
    || observation.exclusionReasons?.length !== 0)) {
    addIssue(issues, 'eligible', '只有无排除原因的 formal-v1 可以 eligible');
  }
  if (!Array.isArray(observation.exclusionReasons)
    || observation.exclusionReasons.some((value) => typeof value !== 'string')
    || new Set(observation.exclusionReasons).size !== observation.exclusionReasons.length
    || observation.exclusionReasons.join('\0') !== [...observation.exclusionReasons].sort().join('\0')) {
    addIssue(issues, 'exclusionReasons', '必须是排序且不重复的字符串数组');
  }
  if (observation.requestId !== null && typeof observation.requestId !== 'string') {
    addIssue(issues, 'requestId', '必须是字符串或 null');
  }
  if (typeof observation.rootTaskId !== 'string' || !observation.rootTaskId) {
    addIssue(issues, 'rootTaskId', '必须是非空字符串');
  }
  if (!Array.isArray(observation.taskRunIds)
    || observation.taskRunIds.some((value) => typeof value !== 'string' || !value)
    || new Set(observation.taskRunIds).size !== observation.taskRunIds.length
    || observation.taskRunIds.join('\0') !== [...observation.taskRunIds].sort().join('\0')) {
    addIssue(issues, 'taskRunIds', '必须是排序且不重复的 TaskRun id 数组');
  }
  if (observation.goalReference !== null && typeof observation.goalReference !== 'string') {
    addIssue(issues, 'goalReference', '必须是字符串或 null');
  }
  if (observation.variant !== null && !['baseline', 'candidate'].includes(observation.variant)) {
    addIssue(issues, 'variant', '必须是 baseline、candidate 或 null');
  }
  if (observation.tier !== null && !TIERS.has(observation.tier)) {
    addIssue(issues, 'tier', '必须是 T1、T2、T3 或 null');
  }
  if (observation.acceptanceCriteriaSource !== null
    && !ACCEPTANCE_SOURCES.has(observation.acceptanceCriteriaSource)) {
    addIssue(issues, 'acceptanceCriteriaSource', '验收标准来源无效');
  }
  for (const field of MEASUREMENT_FIELDS) {
    validateMeasurement(observation[field], field, issues);
  }
  for (const field of ['budgetMs', 'durationMs', 'executionDurationMs', 'reworkCount',
    'humanInterventionCount', 'providerTokens']) {
    if (observation[field]?.confidence !== 'unavailable'
      && (!Number.isFinite(observation[field].value) || observation[field].value < 0)) {
      addIssue(issues, field, '可用值必须是非负数');
    }
  }
  if (observation.firstPass?.confidence !== 'unavailable'
    && typeof observation.firstPass.value !== 'boolean') {
    addIssue(issues, 'firstPass', '可用值必须是布尔值');
  }
  if (observation.budgetSource?.confidence !== 'unavailable'
    && !['user-agreed', 'cohort-baseline'].includes(observation.budgetSource.value)) {
    addIssue(issues, 'budgetSource', '可用值必须是合法预算来源');
  }
  if (observation.failureReason?.confidence !== 'unavailable'
    && (!Array.isArray(observation.failureReason.value)
      || observation.failureReason.value.length === 0
      || observation.failureReason.value.some((value) => typeof value !== 'string' || !value))) {
    addIssue(issues, 'failureReason', '可用值必须是非空原因数组');
  }
  const checks = observation.checkSummary?.value;
  if (observation.checkSummary?.confidence !== 'unavailable'
    && (!isObject(checks)
      || !Number.isSafeInteger(checks.passed) || checks.passed < 0
      || !Number.isSafeInteger(checks.total) || checks.total < checks.passed)) {
    addIssue(issues, 'checkSummary', '可用值必须是合法检查计数');
  }
  const delivery = observation.deliveryEvidence?.value;
  if (observation.deliveryEvidence?.confidence !== 'unavailable'
    && (!isObject(delivery)
      || typeof delivery.eventId !== 'string'
      || typeof delivery.taskId !== 'string'
      || delivery.artifact?.kind !== 'git-commit'
      || !GIT_OBJECT_PATTERN.test(delivery.artifact?.commitSha ?? '')
      || !GIT_OBJECT_PATTERN.test(delivery.artifact?.treeHash ?? '')
      || !HASH_PATTERN.test(delivery.artifact?.verificationSnapshotHash ?? ''))) {
    addIssue(issues, 'deliveryEvidence', '可用值必须是合法 Git 交付证据');
  }
  const acceptance = observation.acceptanceEvidence?.value;
  if (observation.acceptanceEvidence?.confidence !== 'unavailable'
    && (!isObject(acceptance)
      || typeof acceptance.eventId !== 'string'
      || typeof acceptance.taskId !== 'string'
      || typeof acceptance.deliveryEventId !== 'string'
      || !['passed', 'rejected'].includes(acceptance.decision)
      || acceptance.source !== 'user')) {
    addIssue(issues, 'acceptanceEvidence', '可用值必须是用户验收事件');
  }
  for (const field of ['receivedAt', 'executableBaselineAt', 'firstDeliveryAt', 'acceptedAt']) {
    if (observation[field]?.confidence !== 'unavailable' && !validIso(observation[field].value)) {
      addIssue(issues, field, '可用值必须是 ISO 时间');
    }
  }
  return issues;
}

export function buildAlphaLiteObservation({ request = null, rootTask, taskRuns = [] } = {}) {
  if (!isObject(rootTask) || typeof rootTask.rootTaskId !== 'string' || !rootTask.rootTaskId) {
    throw new Error('rootTask 必须是已读取的 RootTask 当前视图');
  }
  const suppliedTasks = Array.isArray(taskRuns) ? taskRuns : [];
  const tasks = [...suppliedTasks].sort((left, right) => (
    String(left?.taskId ?? '').localeCompare(String(right?.taskId ?? ''))
  ));
  const reasons = new Set();
  const classification = sampleClass(request, rootTask, tasks);
  const rootTaskRunIds = Array.isArray(rootTask.taskRunIds)
    ? rootTask.taskRunIds.filter((value) => typeof value === 'string').sort()
    : [];
  const taskIds = tasks.map((task) => task?.taskId).filter((value) => typeof value === 'string');
  const taskMap = new Map(tasks.map((task) => [task?.taskId, task]));
  const results = rootTask.outcome?.taskRuns?.results ?? [];
  const resultMap = new Map(results.map((result) => [result?.taskId, result]));
  const deliveries = ordered(rootTask.outcome?.deliveries ?? [], 'deliveredAt', 'eventId');
  const acceptances = ordered(rootTask.outcome?.acceptances ?? [], 'recordedAt', 'eventId');
  const firstDelivery = deliveries[0] ?? null;
  const latestDelivery = deliveries.at(-1) ?? null;
  const latestAcceptance = acceptances.at(-1) ?? null;
  const tier = explicitTier(rootTask, tasks);
  const criteriaSource = acceptanceCriteriaSource(request, rootTask);
  const variants = [...new Set(tasks.map((task) => task?.variant).filter((value) => (
    value === 'baseline' || value === 'candidate'
  )))];

  if (classification === 'mechanical-test') {
    reasons.add('mechanical-test-excluded');
  } else if (classification === 'legacy') {
    reasons.add('legacy-excluded');
  } else if (classification === 'unavailable') {
    reasons.add('formal-v1-contract-unavailable');
  }
  if (request?.deduplication?.status === 'duplicate') {
    reasons.add('duplicate-request');
  }
  if (tasks.some((task) => task?.sampleClass === 'view-only'
    || task?.compatibility?.mode === 'view-only')) {
    reasons.add('view-only-task-run');
  }
  if (tier.mismatch) {
    reasons.add('tier-mismatch');
  }
  if (criteriaSource.mismatch) {
    reasons.add('acceptance-criteria-source-mismatch');
  }
  if (variants.length > 1) {
    reasons.add('mixed-task-run-variants');
  }

  if (classification === 'formal-v1') {
    if (!isObject(request)) {
      reasons.add('request-missing');
    } else {
      if (request.deduplication?.status !== 'unique') reasons.add('request-not-unique');
      if (request.status !== 'accepted' || request.decision?.decision !== 'accepted') {
        reasons.add('request-not-accepted');
      }
      if (request.decision?.scopeDecision !== 'in-scope') reasons.add('request-not-in-scope');
      if (request.rootTaskId !== rootTask.rootTaskId) reasons.add('request-root-task-mismatch');
      if (rootTask.sourceReference !== 'request:' + request.requestId) {
        reasons.add('root-task-request-source-mismatch');
      }
      if (!validIso(request.receivedAt)) reasons.add('request-received-at-missing');
    }
    const baseline = rootTask.executionBaseline;
    if (!isObject(baseline)
      || typeof baseline.eventId !== 'string'
      || !validIso(baseline.executableBaselineAt)
      || !HASH_PATTERN.test(baseline.acceptanceCriteriaHash ?? '')
      || baseline.scope?.status !== 'active'
      || !Number.isSafeInteger(baseline.budget?.firstFrozenMs)
      || baseline.budget.firstFrozenMs <= 0
      || !['user-agreed', 'cohort-baseline'].includes(baseline.budget?.source)) {
      reasons.add('executable-baseline-invalid');
    }
    if (rootTaskRunIds.length === 0 || tasks.length === 0) {
      reasons.add('formal-task-run-missing');
    }
    if (new Set(taskIds).size !== taskIds.length) reasons.add('duplicate-task-run-view');
    for (const taskId of rootTaskRunIds) {
      if (!taskMap.has(taskId)) reasons.add('task-run-view-missing');
    }
    for (const task of tasks) {
      if (!rootTaskRunIds.includes(task.taskId)) reasons.add('task-run-not-linked');
      if (task.rootTaskId !== rootTask.rootTaskId) reasons.add('task-run-root-mismatch');
      if (task.compatibility !== null || Number(task.schemaVersion) < 6) {
        reasons.add('task-run-not-formal-v1');
      }
      if (!sameContract(task, rootTask)) reasons.add('task-run-contract-mismatch');
      const result = resultMap.get(task.taskId);
      if (TERMINAL_STATUSES.has(task.status)) {
        if (!result || result.status !== task.status
          || result.sourceConfidence !== 'actual'
          || !HASH_PATTERN.test(result.taskFinishedEventHash ?? '')) {
          reasons.add('task-run-terminal-source-mismatch');
        }
      } else if (result) {
        reasons.add('task-run-terminal-source-mismatch');
      }
      if (!['none', 'internal-execution'].includes(task.execution?.checkProvenance ?? 'none')
        || (task.execution?.verificationSnapshot
          && task.execution.verificationSnapshot.source !== 'internal-execution')) {
        reasons.add('external-checks-not-authoritative');
      }
    }
    for (const result of results) {
      if (!taskMap.has(result?.taskId)) reasons.add('task-run-result-without-view');
    }
    if (latestDelivery && !validDelivery(latestDelivery, taskMap.get(latestDelivery.taskId))) {
      reasons.add('latest-delivery-verification-mismatch');
    }
    if (latestAcceptance) {
      if (!latestDelivery
        || latestAcceptance.deliveryEventId !== latestDelivery.eventId
        || latestAcceptance.taskId !== latestDelivery.taskId) {
        reasons.add('acceptance-latest-delivery-mismatch');
      }
      if (latestAcceptance.source !== 'user') reasons.add('acceptance-source-not-user');
    }
  }

  const receivedAt = timestamp(request?.receivedAt);
  const executableBaselineAt = timestamp(rootTask.executionBaseline?.executableBaselineAt);
  const firstDeliveryAt = timestamp(firstDelivery?.deliveredAt);
  const acceptanceCurrent = latestAcceptance?.source === 'user'
    && latestAcceptance.deliveryEventId === latestDelivery?.eventId
    && latestAcceptance.taskId === latestDelivery?.taskId;
  const acceptedAt = acceptanceCurrent && latestAcceptance.decision === 'passed'
    ? timestamp(latestAcceptance.recordedAt)
    : unavailable();
  const firstAcceptance = firstDelivery
    ? acceptances.find((item) => item.deliveryEventId === firstDelivery.eventId
      && item.source === 'user')
    : null;
  const firstPass = firstAcceptance
    ? measurement(firstAcceptance.decision === 'passed', 'derived')
    : unavailable();
  const rootRework = rootTask.outcome?.substantiveReworkCount;
  const reworkCount = Number.isSafeInteger(rootRework) && rootRework >= 0
    ? measurement(rootRework, 'actual')
    : sumMeasurements(tasks.map((task) => task?.outcome?.reworkCount));
  const humanInterventionCount = sumMeasurements(tasks.map((task) => (
    task?.outcome?.humanInterventionCount ?? task?.outcome?.userCorrections
  )));
  const providerTokens = sumMeasurements(tasks.map((task) => task?.observability?.providerTokens));
  const latestDeliveryValid = latestDelivery
    && validDelivery(latestDelivery, taskMap.get(latestDelivery.taskId));
  const observation = {
    schemaVersion: 1,
    cohortId: COHORT_ID,
    sampleClass: classification,
    eligible: classification === 'formal-v1' && reasons.size === 0,
    exclusionReasons: [...reasons].sort(),
    requestId: typeof request?.requestId === 'string' ? request.requestId : null,
    rootTaskId: rootTask.rootTaskId,
    taskRunIds: [...new Set(rootTaskRunIds.length > 0 ? rootTaskRunIds : taskIds)].sort(),
    goalReference: typeof request?.sourceReference === 'string'
      ? request.sourceReference
      : typeof rootTask.sourceReference === 'string' ? rootTask.sourceReference : null,
    variant: variants.length === 1 ? variants[0] : null,
    tier: tier.value,
    acceptanceCriteriaSource: criteriaSource.value,
    receivedAt,
    executableBaselineAt,
    firstDeliveryAt,
    acceptedAt,
    budgetMs: Number.isSafeInteger(rootTask.executionBaseline?.budget?.firstFrozenMs)
      && rootTask.executionBaseline.budget.firstFrozenMs > 0
      ? measurement(rootTask.executionBaseline.budget.firstFrozenMs, 'actual')
      : unavailable(),
    budgetSource: ['user-agreed', 'cohort-baseline'].includes(
      rootTask.executionBaseline?.budget?.source
    ) ? measurement(rootTask.executionBaseline.budget.source, 'actual') : unavailable(),
    durationMs: duration(receivedAt, acceptedAt),
    executionDurationMs: duration(executableBaselineAt, acceptedAt),
    firstPass,
    reworkCount,
    humanInterventionCount,
    providerTokens,
    failureReason: failureReason(tasks, latestAcceptance),
    checkSummary: aggregateCheckSummary(tasks),
    deliveryEvidence: latestDeliveryValid ? deliveryEvidence(latestDelivery) : unavailable(),
    acceptanceEvidence: acceptanceCurrent ? acceptanceEvidence(latestAcceptance) : unavailable()
  };
  const issues = validateAlphaLiteObservation(observation);
  if (issues.length > 0) {
    throw new Error('Alpha-Lite observation 无效: ' + issues.map((issue) => (
      issue.location + ' ' + issue.message
    )).join('; '));
  }
  return observation;
}

function fieldCoverage(observations) {
  return Object.fromEntries(MEASUREMENT_FIELDS.map((field) => {
    const counts = { actual: 0, derived: 0, reported: 0, unavailable: 0 };
    for (const observation of observations) {
      counts[observation[field].confidence] += 1;
    }
    const available = counts.actual + counts.derived + counts.reported;
    return [field, {
      available,
      missing: counts.unavailable,
      actual: counts.actual,
      derived: counts.derived,
      reported: counts.reported,
      coverage: observations.length === 0 ? null : available / observations.length
    }];
  }));
}

function nearestRank(values, percentile) {
  const index = Math.max(0, Math.ceil(percentile * values.length) - 1);
  return values[index];
}

function percentiles(observations) {
  const minimumSampleSize = 5;
  if (observations.length < minimumSampleSize) {
    return {
      status: 'unavailable',
      reason: 'insufficient-observed-samples',
      minimumSampleSize,
      method: 'nearest-rank',
      fields: {}
    };
  }
  const fields = {};
  for (const field of PERCENTILE_FIELDS) {
    const values = observations.map((observation) => observation[field])
      .filter((item) => item.confidence !== 'unavailable' && Number.isFinite(item.value))
      .map((item) => item.value)
      .sort((left, right) => left - right);
    fields[field] = values.length < minimumSampleSize ? {
      sampleCount: values.length,
      confidence: 'unavailable',
      reason: 'insufficient-available-values',
      p50: null,
      p90: null,
      p95: null
    } : {
      sampleCount: values.length,
      confidence: 'derived',
      reason: null,
      p50: nearestRank(values, 0.5),
      p90: nearestRank(values, 0.9),
      p95: nearestRank(values, 0.95)
    };
  }
  return {
    status: 'descriptive-only',
    reason: null,
    minimumSampleSize,
    method: 'nearest-rank',
    fields
  };
}

function classSummary(sampleClassValue, observations) {
  const classObservations = observations.filter((observation) => (
    observation.sampleClass === sampleClassValue
  ));
  const statisticsObservations = sampleClassValue === 'formal-v1'
    ? classObservations.filter((observation) => observation.eligible)
    : classObservations;
  const tierDistribution = { T1: 0, T2: 0, T3: 0, unavailable: 0 };
  for (const observation of statisticsObservations) {
    tierDistribution[observation.tier ?? 'unavailable'] += 1;
  }
  return {
    sampleCount: classObservations.length,
    eligibleCount: classObservations.filter((observation) => observation.eligible).length,
    statisticsSampleCount: statisticsObservations.length,
    tierDistribution,
    fieldCoverage: fieldCoverage(statisticsObservations),
    percentiles: percentiles(statisticsObservations)
  };
}

export function summarizeObservedAlphaCohort(observations) {
  if (!Array.isArray(observations)) {
    throw new Error('observations 必须是数组');
  }
  for (const [index, observation] of observations.entries()) {
    const issues = validateAlphaLiteObservation(observation);
    if (issues.length > 0) {
      throw new Error('observations[' + index + '] 无效: ' + issues.map((issue) => (
        issue.location + ' ' + issue.message
      )).join('; '));
    }
  }
  const groups = new Map();
  for (const observation of observations) {
    const group = groups.get(observation.rootTaskId) ?? [];
    group.push(observation);
    groups.set(observation.rootTaskId, group);
  }
  const included = [];
  const exclusions = [];
  for (const rootTaskId of [...groups.keys()].sort()) {
    const group = groups.get(rootTaskId);
    if (group.length > 1) {
      const variants = new Set(group.map((item) => item.variant).filter(Boolean));
      exclusions.push({
        rootTaskId,
        reasons: [
          'duplicate-root-task',
          ...(variants.size > 1 ? ['mixed-root-variants'] : [])
        ]
      });
      continue;
    }
    const observation = group[0];
    included.push(observation);
    if (!observation.eligible) {
      exclusions.push({
        rootTaskId,
        reasons: [...observation.exclusionReasons]
      });
    }
  }
  const sampleClassCounts = Object.fromEntries(SAMPLE_CLASSES.map((value) => [
    value,
    included.filter((observation) => observation.sampleClass === value).length
  ]));
  return {
    schemaVersion: 1,
    cohortId: COHORT_ID,
    populationScope: 'observed-alpha-cohort',
    limitations: [
      'descriptive-only',
      'host-request-capture-unavailable'
    ],
    hostPopulationCoverage: unavailable(),
    inputObservationCount: observations.length,
    observedRootTaskCount: groups.size,
    includedRootTaskCount: included.length,
    eligibleFormalRootTaskCount: included.filter((observation) => observation.eligible).length,
    sampleClassCounts,
    classes: Object.fromEntries(SAMPLE_CLASSES.map((value) => [
      value,
      classSummary(value, included)
    ])),
    exclusions
  };
}
