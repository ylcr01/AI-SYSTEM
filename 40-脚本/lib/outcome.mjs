import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { atomicWriteFile } from './atomic-file.mjs';
import {
  acquireOutcomeProjectionLock,
  assertOutcomeProjectionLock,
  releaseOutcomeProjectionLock
} from './outcome-projection-lock.mjs';
import { SYSTEM_ROOT } from './registry.mjs';
import { readRootTask } from './root-task.mjs';
import {
  listTaskRunAuthorityIds,
  readTaskRunAuthority,
  taskRunFinishedAuthority
} from './task-run-store.mjs';

const STATUSES = new Set(['completed', 'failed', 'blocked', 'cancelled']);
const TASK_ID_PATTERN = /^task-[a-z0-9][a-z0-9._-]{0,127}$/i;
const KNOWLEDGE_DECISIONS = new Set(['none', 'pending', 'candidate', 'validated', 'promoted']);
const KNOWLEDGE_SCOPES = new Set(['project', 'template', 'universal']);
const OUTCOME_PROJECTION_SCHEMA_VERSION = 1;

function assertOptionalNumber(value, name) {
  if (value === null || value === undefined) {
    return null;
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(name + ' 必须是非负数字或 unavailable');
  }
  return value;
}

function confidence(value, source = 'reported') {
  return value === null || value === undefined ? 'unavailable' : source;
}

export function createOutcomeRecord(input) {
  if (!input.taskId) {
    throw new Error('缺少 taskId');
  }
  if (!STATUSES.has(input.status)) {
    throw new Error('status 值无效');
  }
  const checksPassed = assertOptionalNumber(input.checksPassed, 'checksPassed');
  const checksTotal = assertOptionalNumber(input.checksTotal, 'checksTotal');
  if ((checksPassed === null) !== (checksTotal === null)) {
    throw new Error('checksPassed 和 checksTotal 必须同时提供或同时 unavailable');
  }
  if (checksPassed !== null && checksPassed > checksTotal) {
    throw new Error('checksPassed 不能大于 checksTotal');
  }
  const knowledgeDecision = input.knowledgeDecision ?? null;
  if (knowledgeDecision !== null && !KNOWLEDGE_DECISIONS.has(knowledgeDecision)) {
    throw new Error('knowledgeDecision 值无效');
  }
  const knowledgeScope = input.knowledgeScope ?? null;
  if (knowledgeScope !== null && !KNOWLEDGE_SCOPES.has(knowledgeScope)) {
    throw new Error('knowledgeScope 值无效');
  }
  const knowledgeNote = input.knowledgeNote ?? null;
  if (knowledgeDecision === 'pending' && !knowledgeNote) {
    throw new Error('pending 需要 knowledge-note 说明待确认内容');
  }
  if (['candidate', 'validated', 'promoted'].includes(knowledgeDecision)) {
    if (!knowledgeScope) {
      throw new Error(knowledgeDecision + ' 需要 knowledgeScope');
    }
    if (input.status !== 'completed' || checksTotal === null || checksTotal === 0 || checksPassed !== checksTotal) {
      throw new Error(knowledgeDecision + ' 需要任务完成且至少一项相关检查全部通过');
    }
  }
  if (['validated', 'promoted'].includes(knowledgeDecision) && !knowledgeNote) {
    throw new Error(knowledgeDecision + ' 需要 knowledgeNote 记录作用域证据');
  }
  const firstPass = input.firstPass ?? null;
  const reworkCount = assertOptionalNumber(input.reworkCount, 'reworkCount');
  const durationMs = assertOptionalNumber(input.durationMs, 'durationMs');
  const knowledgeFiles = assertOptionalNumber(input.knowledgeFiles, 'knowledgeFiles');
  const templateExpected = input.templateExpected ?? null;
  const templateMatched = input.templateMatched ?? null;
  const userCorrections = assertOptionalNumber(input.userCorrections, 'userCorrections');
  const metricSource = input.metricSource ?? 'reported';

  return {
    schemaVersion: 2,
    taskId: String(input.taskId),
    recordedAt: input.recordedAt ?? new Date().toISOString(),
    variant: String(input.variant ?? 'baseline'),
    cohort: {
      taskType: input.taskType ?? null,
      projectId: input.projectId ?? null,
      moduleId: input.moduleId ?? null,
      templateId: input.templateId ?? null,
      risk: input.risk ?? null,
      complexity: input.complexity ?? null
    },
    status: input.status,
    firstPass,
    reworkCount,
    checksPassed,
    checksTotal,
    durationMs,
    knowledgeFiles,
    templateExpected,
    templateMatched,
    userCorrections,
    confidence: {
      firstPass: confidence(firstPass, metricSource),
      reworkCount: confidence(reworkCount, metricSource),
      checks: confidence(checksTotal, input.checkSource ?? metricSource),
      durationMs: confidence(durationMs, input.durationSource ?? metricSource),
      knowledgeFiles: confidence(knowledgeFiles, metricSource),
      templateExpected: confidence(templateExpected, metricSource),
      templateMatched: confidence(templateMatched, metricSource),
      userCorrections: confidence(userCorrections, metricSource),
      knowledgeDecision: confidence(knowledgeDecision, input.knowledgeSource ?? metricSource)
    },
    knowledge: {
      decision: knowledgeDecision,
      scope: knowledgeScope,
      note: knowledgeNote,
      evidence: input.knowledgeEvidence ?? []
    },
    evidence: {
      taskRunPath: input.taskRunPath ?? null,
      observabilityTaskId: input.observabilityTaskId ?? null
    },
    evolution: {
      proposalId: input.proposalId ?? null
    }
  };
}

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function resolveStateRoot(value) {
  return path.resolve(value ?? path.join(SYSTEM_ROOT, '80-运行状态'));
}

export function outcomeProjectionPath(stateRoot) {
  return path.join(resolveStateRoot(stateRoot), 'outcomes.jsonl');
}

export function outcomeProjectionManifestPath(stateRoot) {
  return path.join(resolveStateRoot(stateRoot), 'outcomes.projection.json');
}

function measurementValue(value) {
  return value?.value ?? null;
}

function measurementConfidence(value) {
  return value?.confidence ?? 'unavailable';
}

function taskDeclaredFormalV1(task) {
  return task.compatibility === null
    && task.contractBinding?.metricContractVersion === 'V1.0'
    && task.contractBinding?.statisticalDefinitionVersion === 'V1.0'
    && task.contractBinding?.confidence === 'actual';
}

function v1ContractBoundSample(task, root, originEventType) {
  if (!taskDeclaredFormalV1(task)
    || originEventType !== 'task.created'
    || task.schemaVersion < 6
    || task.coordination?.mode !== 'formal-worktree-lease'
    || task.coordination?.worktreeLease?.schemaVersion !== 1
    || !/^[a-f0-9]{64}$/.test(task.coordination?.worktreeLease?.ownerRecordHash ?? '')
    || root.versions?.metricContractVersion !== 'V1.0'
    || root.versions?.statisticalDefinitionVersion !== 'V1.0'
    || !root.executionBaseline
    || root.executionBaseline.scope?.status !== 'active') {
    return false;
  }
  return [
    'constitutionVersion',
    'metricContractVersion',
    'statisticalDefinitionVersion',
    'serviceScopeVersion'
  ].every((name) => task.contractBinding?.[name] === root.versions?.[name]);
}

export function createOutcomeRecordFromTaskAuthority(snapshot) {
  const finishedAuthority = taskRunFinishedAuthority(snapshot);
  const task = finishedAuthority.task;
  const currentTask = snapshot.task;
  const finishedEvent = finishedAuthority.event;
  const headEvent = snapshot.events.at(-1) ?? finishedEvent;
  const originEventType = snapshot.events[0]?.eventType ?? null;
  const checks = task.execution?.checkSummary ?? {};
  const templateId = task.context?.context?.template?.id ?? null;
  const record = createOutcomeRecord({
    taskId: task.taskId,
    recordedAt: finishedEvent.occurredAt,
    variant: task.variant,
    status: task.status,
    firstPass: measurementValue(task.outcome?.firstPass),
    reworkCount: measurementValue(task.outcome?.reworkCount),
    checksPassed: checks.passed ?? null,
    checksTotal: checks.total ?? null,
    durationMs: measurementValue(task.outcome?.durationMs),
    knowledgeFiles: null,
    templateExpected: templateId ? true : null,
    templateMatched: null,
    userCorrections: measurementValue(task.outcome?.userCorrections),
    knowledgeDecision: task.knowledge?.decision ?? null,
    knowledgeScope: task.knowledge?.scope ?? null,
    knowledgeNote: task.knowledge?.note ?? null,
    knowledgeEvidence: task.knowledge?.evidence ?? [],
    taskType: task.classification?.taskType?.value ?? null,
    projectId: task.context?.context?.project?.id ?? null,
    moduleId: task.context?.context?.module?.id ?? null,
    templateId,
    risk: task.classification?.risk?.value ?? null,
    complexity: task.classification?.complexity?.value ?? null,
    metricSource: 'reported',
    checkSource: checks.confidence ?? 'unavailable',
    durationSource: measurementConfidence(task.outcome?.durationMs),
    knowledgeSource: task.knowledge?.confidence ?? 'unavailable',
    taskRunPath: path.relative(snapshot.stateRoot, snapshot.filePath).replaceAll('\\', '/'),
    observabilityTaskId: currentTask.observability?.turnId ?? null,
    proposalId: task.evolution?.proposalId ?? null
  });
  record.schemaVersion = 3;
  record.sampleClass = task.compatibility?.mode === 'legacy'
    ? 'legacy-' + (task.compatibility.reason ?? 'unavailable')
    : taskDeclaredFormalV1(task)
      ? 'task-declared-v1-unverified'
      : 'unclassified';
  record.contract = {
    constitutionVersion: task.contractBinding?.constitutionVersion ?? null,
    metricContractVersion: task.contractBinding?.metricContractVersion ?? null,
    statisticalDefinitionVersion: task.contractBinding?.statisticalDefinitionVersion ?? null,
    serviceScopeVersion: task.contractBinding?.serviceScopeVersion ?? null,
    confidence: task.contractBinding?.confidence ?? 'unavailable'
  };
  record.compatibility = task.compatibility ?? null;
  record.originConfidence = originEventType === 'task.created' ? 'actual' : 'legacy-imported';
  record.confidence.firstPass = measurementConfidence(task.outcome?.firstPass);
  record.confidence.reworkCount = measurementConfidence(task.outcome?.reworkCount);
  record.confidence.userCorrections = measurementConfidence(task.outcome?.userCorrections);
  record.evidence = {
    ...record.evidence,
    taskFinishedEventId: finishedEvent.eventId,
    taskFinishedEventHash: finishedEvent.eventHash,
    taskHeadEventId: headEvent.eventId,
    taskHeadEventHash: headEvent.eventHash
  };
  record.authority = {
    schemaVersion: 1,
    source: 'task-run-event',
    eventType: 'task.finished',
    eventId: finishedEvent.eventId,
    eventHash: finishedEvent.eventHash,
    headEventId: headEvent.eventId,
    headEventHash: headEvent.eventHash,
    confidence: 'actual'
  };
  record.evolution = {
    ...record.evolution,
    role: task.evolution?.role ?? null,
    artifactHash: task.evolution?.artifactHash ?? null
  };
  return record;
}

function outcomeSource(snapshot) {
  const task = snapshot.task;
  const head = snapshot.events.at(-1) ?? null;
  return {
    taskId: task.taskId,
    rootTaskId: task.rootTaskId ?? null,
    status: task.status,
    variant: task.variant ?? 'baseline',
    proposalId: task.evolution?.proposalId ?? null,
    evolutionRole: task.evolution?.role ?? null,
    evolutionArtifactHash: task.evolution?.artifactHash ?? null,
    eventCount: snapshot.events.length,
    headEventHash: head?.eventHash ?? null,
    finishedEventHash: null,
    projection: 'excluded'
  };
}

function classifiedAuthorityError(error) {
  const message = String(error?.message ?? '');
  let errorCode = error?.code ?? null;
  if (!errorCode && /缺少创建事件/.test(message)) {
    errorCode = 'EMPTY_AUTHORITY';
  } else if (!errorCode && /事件链|事件序号|校验失败|终态不一致|数量必须为/.test(message)) {
    errorCode = 'AUTHORITY_INTEGRITY';
  } else if (!errorCode && /未找到|不存在/.test(message)) {
    errorCode = 'AUTHORITY_NOT_FOUND';
  }
  errorCode ??= 'AUTHORITY_READ_FAILED';
  return {
    errorCode,
    retryable: ['EBUSY', 'EMFILE', 'ENFILE'].includes(errorCode)
  };
}

export function buildOutcomeProjectionSnapshot(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const records = [];
  const sources = [];
  const anomalies = [];
  const authorityTaskIds = listTaskRunAuthorityIds({ stateRoot });
  for (const taskId of authorityTaskIds) {
    let snapshot;
    try {
      snapshot = readTaskRunAuthority({ stateRoot, taskId });
    } catch (error) {
      const classification = classifiedAuthorityError(error);
      sources.push({
        taskId,
        rootTaskId: null,
        status: null,
        variant: null,
        proposalId: null,
        eventCount: 0,
        headEventHash: null,
        finishedEventHash: null,
        projection: 'unreadable'
      });
      anomalies.push({
        taskId,
        code: 'task-run-authority-unreadable',
        ...classification
      });
      continue;
    }
    const source = outcomeSource(snapshot);
    if (!STATUSES.has(snapshot.task.status)) {
      source.projection = 'non-terminal';
      sources.push(source);
      continue;
    }
    const finishedEvents = snapshot.events.filter((event) => event.eventType === 'task.finished');
    if (finishedEvents.length !== 1 || finishedEvents[0].schemaVersion !== 2) {
      source.projection = 'legacy-unverified';
      sources.push(source);
      anomalies.push({
        taskId,
        code: 'legacy-or-ambiguous-task-finished',
        eventCount: finishedEvents.length,
        eventSchemaVersions: finishedEvents.map((event) => event.schemaVersion)
      });
      continue;
    }
    let record;
    try {
      record = createOutcomeRecordFromTaskAuthority(snapshot);
    } catch {
      source.projection = 'invalid-outcome';
      sources.push(source);
      anomalies.push({
        taskId,
        rootTaskId: snapshot.task.rootTaskId ?? null,
        code: 'task-run-outcome-invalid',
        errorCode: 'OUTCOME_SCHEMA_INVALID',
        retryable: false
      });
      continue;
    }
    let rootResult = null;
    let rootFinishedEvent = null;
    let rootHeadEventHash = null;
    let rootTask = null;
    if (!snapshot.task.rootTaskId) {
      source.projection = 'root-unbound';
      sources.push(source);
      anomalies.push({
        taskId,
        rootTaskId: null,
        code: 'task-run-root-id-missing',
        taskFinishedEventHash: record.authority.eventHash
      });
      continue;
    }
    try {
      const root = readRootTask({ stateRoot, rootTaskId: snapshot.task.rootTaskId });
      rootTask = root.rootTask;
      rootResult = rootTask.outcome.taskRuns.results
        .find((item) => item.taskId === taskId) ?? null;
      rootFinishedEvent = root.events.find((event) => (
        event.eventId === rootResult?.eventId
        && event.eventHash === rootResult?.eventHash
        && event.eventType === 'task-run.finished'
        && event.data?.taskId === taskId
        && event.data?.taskFinishedEventHash === record.authority.eventHash
      )) ?? null;
      rootHeadEventHash = rootTask.lastEventHash;
    } catch (error) {
      const classification = classifiedAuthorityError(error);
      source.projection = 'root-unreadable';
      sources.push(source);
      anomalies.push({
        taskId,
        rootTaskId: snapshot.task.rootTaskId,
        code: 'root-task-authority-unreadable',
        ...classification
      });
      continue;
    }
    if (rootResult?.status !== snapshot.task.status
      || rootResult?.finishedAt !== snapshot.task.finishedAt
      || rootResult?.taskFinishedEventHash !== record.authority.eventHash
      || rootResult?.sourceConfidence !== 'actual'
      || rootFinishedEvent?.eventType !== 'task-run.finished') {
      source.projection = 'root-unbound';
      sources.push(source);
      anomalies.push({
        taskId,
        rootTaskId: snapshot.task.rootTaskId ?? null,
        code: 'task-run-root-binding-missing-or-conflicting',
        taskFinishedEventHash: record.authority.eventHash,
        rootTaskFinishedEventHash: rootResult?.taskFinishedEventHash ?? null
      });
      continue;
    }
    if (v1ContractBoundSample(snapshot.task, rootTask, snapshot.events[0]?.eventType)) {
      record.sampleClass = 'v1-contract-bound';
    }
    source.finishedEventHash = record.authority.eventHash;
    source.rootTaskEventHash = rootFinishedEvent.eventHash;
    source.rootTaskHeadEventHash = rootHeadEventHash;
    source.projection = 'included';
    record.rootTaskId = snapshot.task.rootTaskId;
    record.authority.rootTask = {
      source: 'root-task-event',
      eventType: 'task-run.finished',
      eventId: rootFinishedEvent.eventId,
      eventHash: rootFinishedEvent.eventHash,
      confidence: 'actual'
    };
    sources.push(source);
    records.push(record);
  }
  const authorityTaskIdSet = new Set(authorityTaskIds);
  const viewRoot = path.join(stateRoot, 'task-runs');
  if (fs.existsSync(viewRoot)) {
    const legacyViews = fs.readdirSync(viewRoot, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name.slice(0, -5))
      .filter((taskId) => TASK_ID_PATTERN.test(taskId) && !authorityTaskIdSet.has(taskId))
      .sort();
    for (const taskId of legacyViews) {
      let task = null;
      let errorCode = null;
      try {
        task = JSON.parse(fs.readFileSync(path.join(viewRoot, taskId + '.json'), 'utf8'));
        if (task?.taskId !== taskId) {
          errorCode = 'VIEW_IDENTITY_MISMATCH';
        }
      } catch {
        errorCode = 'VIEW_UNREADABLE';
      }
      sources.push({
        taskId,
        rootTaskId: task?.rootTaskId ?? null,
        status: task?.status ?? null,
        variant: task?.variant ?? null,
        proposalId: task?.evolution?.proposalId ?? null,
        eventCount: 0,
        headEventHash: null,
        finishedEventHash: null,
        projection: 'legacy-view-only'
      });
      anomalies.push({
        taskId,
        code: 'legacy-view-only-authority-unavailable',
        errorCode: errorCode ?? 'AUTHORITY_EVENTS_MISSING',
        retryable: false
      });
    }
  }
  records.sort((left, right) => left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0);
  const content = records.map((record) => JSON.stringify(record)).join('\n')
    + (records.length > 0 ? '\n' : '');
  const fatalAnomalies = anomalies.filter((anomaly) => (
    [
      'task-run-authority-unreadable',
      'root-task-authority-unreadable',
      'task-run-outcome-invalid'
    ].includes(anomaly.code)
  ));
  const authoritySources = sources.filter((source) => source.projection !== 'legacy-view-only');
  const terminalAuthoritySources = authoritySources.filter((source) => STATUSES.has(source.status));
  const boundTerminalSources = terminalAuthoritySources.filter((source) => source.projection === 'included');
  const sampleClasses = Object.fromEntries([...new Set(records.map((record) => record.sampleClass))]
    .sort()
    .map((sampleClass) => [sampleClass, records.filter((record) => (
      record.sampleClass === sampleClass
    )).length]));
  return {
    stateRoot,
    records,
    sources,
    anomalies,
    complete: anomalies.length === 0,
    integrityComplete: fatalAnomalies.length === 0,
    coverage: {
      sourceCount: sources.length,
      authorityEventSourceCount: authoritySources.length,
      legacyViewOnlyCount: sources.length - authoritySources.length,
      includedCount: records.length,
      excludedCount: sources.length - records.length,
      anomalyCount: anomalies.length,
      fatalAnomalyCount: fatalAnomalies.length,
      terminalAuthorityCount: terminalAuthoritySources.length,
      rootBoundTerminalCount: boundTerminalSources.length,
      authorityEventCoverage: sources.length === 0
        ? null
        : authoritySources.length / sources.length,
      rootBindingCoverage: terminalAuthoritySources.length === 0
        ? null
        : boundTerminalSources.length / terminalAuthoritySources.length,
      sampleClasses,
      confidence: 'actual'
    },
    content,
    contentHash: hash(content)
  };
}

function parseOutcomeLines(content, label) {
  const records = content.split(/\r?\n/).filter(Boolean).map((line, index) => {
    try {
      return JSON.parse(line);
    } catch (error) {
      throw new Error(label + ' 第 ' + (index + 1) + ' 行不是有效 JSON: ' + error.message);
    }
  });
  const seen = new Set();
  for (const record of records) {
    if (typeof record?.taskId !== 'string' || !record.taskId) {
      throw new Error(label + ' 包含缺少 taskId 的记录');
    }
    if (seen.has(record.taskId)) {
      throw new Error(label + ' 包含重复 taskId: ' + record.taskId);
    }
    seen.add(record.taskId);
  }
  return records;
}

function isAuthorityProjection(records) {
  return records.every((record) => (
    record.schemaVersion === 3
    && record.authority?.schemaVersion === 1
    && record.authority?.source === 'task-run-event'
    && record.authority?.eventType === 'task.finished'
    && /^[a-f0-9]{64}$/.test(record.authority?.eventHash ?? '')
  ));
}

function manifestAuthenticatesProjection(manifest, content, records) {
  return Boolean(manifest
    && manifest.schemaVersion === OUTCOME_PROJECTION_SCHEMA_VERSION
    && manifest.projectionKind === 'task-run-event-derived'
    && manifest.projectionFile === 'outcomes.jsonl'
    && manifest.projectionHash === hash(content)
    && JSON.stringify(manifest.taskIds) === JSON.stringify(records.map((record) => record.taskId))
    && isAuthorityProjection(records));
}

function publishOutcomeArchive(stateRoot, directoryName, content) {
  if (content === null || content === undefined) {
    return null;
  }
  const contentHash = hash(content);
  const archive = path.join(stateRoot, directoryName, contentHash + '.jsonl');
  if (fs.existsSync(archive)) {
    if (fs.readFileSync(archive, 'utf8') !== content) {
      throw new Error('Outcome 归档哈希路径内容冲突: ' + archive);
    }
    return archive;
  }
  try {
    atomicWriteFile(
      archive,
      content,
      path.join(stateRoot, directoryName, '.pending'),
      { replace: false }
    );
  } catch (error) {
    if (error.code !== 'EEXIST' || fs.readFileSync(archive, 'utf8') !== content) {
      throw error;
    }
  }
  return archive;
}

function stableManifest(snapshot) {
  return {
    schemaVersion: OUTCOME_PROJECTION_SCHEMA_VERSION,
    projectionKind: 'task-run-event-derived',
    projectionFile: 'outcomes.jsonl',
    projectionHash: snapshot.contentHash,
    recordCount: snapshot.records.length,
    taskIds: snapshot.records.map((record) => record.taskId),
    complete: snapshot.complete,
    integrityComplete: snapshot.integrityComplete,
    coverage: snapshot.coverage,
    observedTaskRunHeads: snapshot.sources,
    anomalies: snapshot.anomalies
  };
}

function reconcileOutcomeProjectionLocked(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  assertOutcomeProjectionLock(options.lock, { stateRoot });
  const snapshot = buildOutcomeProjectionSnapshot({ stateRoot });
  const output = outcomeProjectionPath(stateRoot);
  const outputExists = fs.existsSync(output);
  const existingContent = outputExists ? fs.readFileSync(output, 'utf8') : null;
  const manifestPath = outcomeProjectionManifestPath(stateRoot);
  let existingManifest = null;
  try {
    existingManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    existingManifest = null;
  }
  let existingRecords = [];
  let existingIsProjection = false;
  if (existingContent !== null) {
    try {
      existingRecords = parseOutcomeLines(existingContent, '现有 Outcome');
      existingIsProjection = isAuthorityProjection(existingRecords);
    } catch {
      existingIsProjection = false;
    }
  }
  const existingIsAuthenticatedProjection = existingContent !== null
    && manifestAuthenticatesProjection(existingManifest, existingContent, existingRecords);
  const archiveRequired = existingContent !== null
    && existingContent !== snapshot.content
    && !existingIsAuthenticatedProjection;
  const legacyArchive = archiveRequired && !existingIsProjection
    ? publishOutcomeArchive(stateRoot, 'outcome-legacy-snapshots', existingContent)
    : null;
  const untrustedProjectionArchive = archiveRequired && existingIsProjection
    ? publishOutcomeArchive(stateRoot, 'outcome-untrusted-projection-snapshots', existingContent)
    : null;
  const projectionChanged = !outputExists || existingContent !== snapshot.content;
  if (projectionChanged) {
    atomicWriteFile(
      output,
      snapshot.content,
      path.join(stateRoot, 'outcome-projection-pending')
    );
  }
  const previousTaskIds = new Set(existingIsProjection
    ? existingRecords.map((record) => record.taskId)
    : []);
  const currentTaskIds = new Set(snapshot.records.map((record) => record.taskId));
  const addedTaskIds = [...currentTaskIds].filter((taskId) => !previousTaskIds.has(taskId));
  const removedTaskIds = [...previousTaskIds].filter((taskId) => !currentTaskIds.has(taskId));
  const stable = stableManifest(snapshot);
  const {
    generatedAt: ignoredGeneratedAt,
    legacyArchive: ignoredArchive,
    untrustedProjectionArchive: ignoredUntrustedArchive,
    ...existingStable
  } = existingManifest ?? {};
  const manifestChanged = JSON.stringify(existingStable) !== JSON.stringify(stable)
    || Boolean(legacyArchive && existingManifest?.legacyArchive !== legacyArchive)
    || Boolean(untrustedProjectionArchive
      && existingManifest?.untrustedProjectionArchive !== untrustedProjectionArchive);
  const manifest = manifestChanged ? {
    ...stable,
    generatedAt: new Date().toISOString(),
    legacyArchive: legacyArchive ?? existingManifest?.legacyArchive ?? null,
    untrustedProjectionArchive: untrustedProjectionArchive
      ?? existingManifest?.untrustedProjectionArchive
      ?? null
  } : existingManifest;
  if (manifestChanged) {
    atomicWriteFile(
      manifestPath,
      JSON.stringify(manifest, null, 2) + '\n',
      path.join(stateRoot, 'outcome-projection-pending')
    );
  }
  return {
    ...snapshot,
    output,
    manifestPath,
    manifest,
    legacyArchive,
    untrustedProjectionArchive,
    projectionChanged,
    manifestChanged,
    addedTaskIds,
    removedTaskIds
  };
}

export function reconcileOutcomeProjection(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  if (options.lock) {
    return reconcileOutcomeProjectionLocked({ ...options, stateRoot });
  }
  const lock = acquireOutcomeProjectionLock({
    stateRoot,
    timeoutMs: options.lockTimeoutMs
  });
  try {
    return reconcileOutcomeProjectionLocked({ ...options, stateRoot, lock });
  } finally {
    releaseOutcomeProjectionLock(lock);
  }
}

export function readAuthoritativeOutcomeProjection(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const defaultInput = outcomeProjectionPath(stateRoot);
  const input = path.resolve(options.input ?? defaultInput);
  const lock = acquireOutcomeProjectionLock({ stateRoot, timeoutMs: options.lockTimeoutMs });
  try {
    const current = options.reconcile === false
      ? buildOutcomeProjectionSnapshot({ stateRoot })
      : reconcileOutcomeProjection({ stateRoot, lock });
    const content = input === defaultInput
      ? current.content
      : fs.readFileSync(input, 'utf8');
    const records = input === defaultInput
      ? current.records
      : parseOutcomeLines(content, 'Outcome 权威投影');
    if (!isAuthorityProjection(records)) {
      throw new Error('Outcome 输入不是 TaskRun 权威事件投影');
    }
    if (hash(content) !== current.contentHash || content !== current.content) {
      throw new Error('Outcome 输入与当前 TaskRun 权威事件快照不一致');
    }
    return {
      stateRoot,
      input,
      records,
      projectionHash: current.contentHash,
      sources: current.sources,
      anomalies: current.anomalies,
      complete: current.complete,
      integrityComplete: current.integrityComplete,
      coverage: current.coverage,
      manifest: current.manifest ?? stableManifest(current)
    };
  } finally {
    releaseOutcomeProjectionLock(lock);
  }
}

export function appendOutcome(output, record) {
  if (path.basename(path.resolve(output)).toLowerCase() === 'outcomes.jsonl') {
    throw new Error('outcomes.jsonl 是只读权威投影，只能由 reconcileOutcomeProjection 原子发布');
  }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  let existing = null;
  if (fs.existsSync(output)) {
    existing = fs.readFileSync(output, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((item) => item.taskId === record.taskId) ?? null;
  }
  if (existing) {
    return { record: existing, appended: false };
  }
  fs.appendFileSync(output, JSON.stringify(record) + '\n', 'utf8');
  return { record, appended: true };
}
