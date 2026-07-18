import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  appendOutcome,
  buildOutcomeProjectionSnapshot,
  outcomeProjectionManifestPath,
  readAuthoritativeOutcomeProjection,
  reconcileOutcomeProjection
} from '../40-脚本/lib/outcome.mjs';
import {
  acquireOutcomeProjectionLock,
  releaseOutcomeProjectionLock
} from '../40-脚本/lib/outcome-projection-lock.mjs';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';
import {
  createRootTask,
  linkTaskRun,
  readRootTask,
  recordTaskRunOutcome
} from '../40-脚本/lib/root-task.mjs';
import {
  appendTaskRunEvent,
  readTaskRunAuthority,
  taskRunFinishedEvent,
  taskRunViewPath
} from '../40-脚本/lib/task-run-store.mjs';
import { finishTask } from '../40-脚本/lib/task-run.mjs';

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function reconcileInChild(stateRoot) {
  const moduleUrl = pathToFileURL(path.join(
    SYSTEM_ROOT,
    '40-脚本',
    'lib',
    'outcome.mjs'
  )).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { reconcileOutcomeProjection } from ${JSON.stringify(moduleUrl)};
    process.stdout.write(JSON.stringify(reconcileOutcomeProjection({
      stateRoot: ${JSON.stringify(stateRoot)}
    }).records.map((record) => record.taskId)));
  `], { cwd: SYSTEM_ROOT, windowsHide: true });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  return new Promise((resolve) => {
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function createTerminalTask(stateRoot, suffix, options = {}) {
  const rootTaskId = options.rootTaskId ?? 'root-outcome-' + suffix;
  const taskId = 'task-outcome-' + suffix;
  const root = options.rootTaskId
    ? readRootTask({ stateRoot, rootTaskId }).rootTask
    : createRootTask({
      stateRoot,
      rootTaskId,
      summary: '验证 Outcome 权威投影 ' + suffix
    }).rootTask;
  const startedAt = '2026-07-17T00:00:00.000Z';
  const running = {
    schemaVersion: options.schemaVersion ?? 5,
    taskId,
    rootTaskId,
    contractBinding: options.contractBinding ?? { ...root.versions, confidence: 'actual' },
    compatibility: Object.prototype.hasOwnProperty.call(options, 'compatibility')
      ? options.compatibility
      : { mode: 'legacy', reason: 'test', metricExcluded: true },
    status: 'running',
    variant: 'baseline',
    startedAt,
    finishedAt: null,
    classification: {
      taskType: { value: 'system', confidence: 'reported' },
      risk: { value: 'low', confidence: 'reported' },
      complexity: { value: 'small', confidence: 'reported' }
    },
    context: { context: { project: null, module: null, template: { id: 'template-test' } } },
    execution: {
      checks: null,
      checkProvenance: 'none',
      checkSummary: { passed: null, total: null, confidence: 'unavailable' },
      verificationSnapshot: null
    },
    observability: { turnId: null },
    outcome: {
      firstPass: { value: null, confidence: 'unavailable' },
      reworkCount: { value: null, confidence: 'unavailable' },
      userCorrections: { value: null, confidence: 'unavailable' },
      durationMs: { value: 1000, confidence: 'derived' },
      ...(options.outcome ?? {})
    },
    knowledge: { decision: 'none', scope: null, note: null, confidence: 'reported', evidence: [] },
    evidence: [],
    evolution: { proposalId: null, role: null, artifactHash: null }
  };
  const created = appendTaskRunEvent({ stateRoot, eventType: 'task.created', task: running });
  linkTaskRun({ stateRoot, rootTaskId, taskId });
  const terminal = {
    ...running,
    status: 'completed',
    finishedAt: '2026-07-17T00:00:01.000Z'
  };
  appendTaskRunEvent({
    stateRoot,
    eventType: 'task.finished',
    expectedPreviousEventHash: created.event.eventHash,
    task: terminal
  });
  recordTaskRunOutcome({ stateRoot, rootTaskId, taskId });
  return { rootTaskId, taskId };
}

test('empty authority creates a readable empty Outcome projection', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-empty-'));
  const projection = reconcileOutcomeProjection({ stateRoot });
  assert.equal(fs.existsSync(path.join(stateRoot, 'outcomes.jsonl')), true);
  assert.equal(fs.readFileSync(path.join(stateRoot, 'outcomes.jsonl'), 'utf8'), '');
  assert.equal(projection.records.length, 0);
  assert.equal(readAuthoritativeOutcomeProjection({ stateRoot }).records.length, 0);
});

test('low-level legacy append cannot target the formal Outcome projection', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-append-'));
  assert.throws(() => appendOutcome(path.join(stateRoot, 'outcomes.jsonl'), {
    taskId: 'task-forged'
  }), /只读权威投影/);
});

test('Outcome projection binds Task and Root events and rebuilds byte-identically', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-rebuild-'));
  const fixture = createTerminalTask(stateRoot, 'rebuild');
  const first = reconcileOutcomeProjection({ stateRoot });
  assert.equal(first.records.length, 1);
  const record = first.records[0];
  const task = readTaskRunAuthority({ stateRoot, taskId: fixture.taskId });
  const finished = taskRunFinishedEvent(task);
  const root = readRootTask({ stateRoot, rootTaskId: fixture.rootTaskId });
  const rootResult = root.rootTask.outcome.taskRuns.results[0];
  const rootEvent = root.events.find((event) => event.eventId === rootResult.eventId);
  assert.equal(record.authority.eventHash, finished.eventHash);
  assert.equal(record.authority.rootTask.eventHash, rootEvent.eventHash);
  assert.equal(record.rootTaskId, fixture.rootTaskId);
  assert.equal(record.sampleClass, 'legacy-test');
  assert.equal(record.templateExpected, true);
  assert.equal(record.templateMatched, null);
  assert.equal(path.isAbsolute(record.evidence.taskRunPath), false);
  const content = first.content;
  fs.rmSync(taskRunViewPath(stateRoot, fixture.taskId));
  fs.rmSync(path.join(stateRoot, 'outcomes.jsonl'));
  const rebuilt = reconcileOutcomeProjection({ stateRoot });
  assert.equal(rebuilt.content, content);
  assert.equal(task.events.filter((event) => event.eventType === 'task.finished').length, 1);
});

test('Task-declared V1 is not classified as formal without a matching executable RootTask', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-contract-'));
  const fixture = createTerminalTask(stateRoot, 'declared-v1', {
    schemaVersion: 6,
    compatibility: null,
    contractBinding: {
      constitutionVersion: 'V1.0',
      metricContractVersion: 'V1.0',
      statisticalDefinitionVersion: 'V1.0',
      serviceScopeVersion: 'V1.0',
      confidence: 'actual'
    }
  });
  const projection = reconcileOutcomeProjection({ stateRoot });
  const record = projection.records.find((item) => item.taskId === fixture.taskId);
  assert.equal(record.sampleClass, 'task-declared-v1-unverified');
  assert.equal(record.contract.metricContractVersion, 'V1.0');
});

test('legacy Outcome bytes are content-addressed before authority replacement', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-legacy-'));
  createTerminalTask(stateRoot, 'legacy');
  const legacy = '{"taskId":"task-forged","status":"completed","firstPass":true}\n';
  fs.writeFileSync(path.join(stateRoot, 'outcomes.jsonl'), legacy);
  const projection = reconcileOutcomeProjection({ stateRoot });
  const archive = path.join(
    stateRoot,
    'outcome-legacy-snapshots',
    sha256(legacy) + '.jsonl'
  );
  assert.equal(projection.legacyArchive, archive);
  assert.equal(fs.readFileSync(archive, 'utf8'), legacy);
  assert.deepEqual(projection.records.map((record) => record.taskId), ['task-outcome-legacy']);
  const second = reconcileOutcomeProjection({ stateRoot });
  assert.equal(second.legacyArchive, null);
  assert.equal(fs.readdirSync(path.dirname(archive)).filter((name) => name.endsWith('.jsonl')).length, 1);
});

test('an empty orphan TaskRun event directory is quarantined as a rebuildable anomaly', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-orphan-'));
  createTerminalTask(stateRoot, 'valid');
  fs.mkdirSync(path.join(stateRoot, 'task-run-events', 'task-empty-orphan'), { recursive: true });
  const snapshot = buildOutcomeProjectionSnapshot({ stateRoot });
  assert.deepEqual(snapshot.records.map((record) => record.taskId), ['task-outcome-valid']);
  assert.equal(snapshot.anomalies.some((item) => (
    item.taskId === 'task-empty-orphan' && item.code === 'task-run-authority-unreadable'
  )), true);
  const projection = reconcileOutcomeProjection({ stateRoot });
  assert.equal(projection.records.length, 1);
});

test('legacy TaskRun views without authority events remain visible in projection coverage', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-legacy-view-'));
  createTerminalTask(stateRoot, 'authority');
  const legacyTaskId = 'task-legacy-view-only';
  fs.mkdirSync(path.join(stateRoot, 'task-runs'), { recursive: true });
  fs.writeFileSync(path.join(stateRoot, 'task-runs', legacyTaskId + '.json'), JSON.stringify({
    taskId: legacyTaskId,
    rootTaskId: 'root-legacy-view-only',
    status: 'completed',
    variant: 'baseline'
  }));
  const projection = reconcileOutcomeProjection({ stateRoot });
  assert.equal(projection.records.length, 1);
  assert.equal(projection.complete, false);
  assert.equal(projection.coverage.sourceCount, 2);
  assert.equal(projection.coverage.includedCount, 1);
  assert.equal(projection.anomalies.some((item) => (
    item.taskId === legacyTaskId
      && item.code === 'legacy-view-only-authority-unavailable'
      && item.errorCode === 'AUTHORITY_EVENTS_MISSING'
  )), true);
});

test('one invalid Outcome record is quarantined without hiding other authoritative tasks', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-invalid-record-'));
  createTerminalTask(stateRoot, 'valid-record');
  const invalid = createTerminalTask(stateRoot, 'invalid-record', {
    outcome: { reworkCount: { value: -1, confidence: 'reported' } }
  });
  const projection = buildOutcomeProjectionSnapshot({ stateRoot });
  assert.deepEqual(projection.records.map((record) => record.taskId), ['task-outcome-valid-record']);
  assert.equal(projection.coverage.fatalAnomalyCount, 1);
  assert.equal(projection.anomalies.some((item) => (
    item.taskId === invalid.taskId
      && item.code === 'task-run-outcome-invalid'
      && item.errorCode === 'OUTCOME_SCHEMA_INVALID'
  )), true);
});

test('RootTask rejects a replaced task.finished event generation with unchanged business fields', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-aba-'));
  const fixture = createTerminalTask(stateRoot, 'aba');
  const eventPath = path.join(
    stateRoot,
    'task-run-events',
    fixture.taskId,
    '000002.json'
  );
  const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  const { eventHash: ignored, ...unsigned } = {
    ...event,
    eventId: event.eventId + '-replacement'
  };
  const replacement = {
    ...unsigned,
    eventHash: sha256(JSON.stringify(unsigned))
  };
  fs.writeFileSync(eventPath, JSON.stringify(replacement, null, 2) + '\n');
  assert.throws(() => recordTaskRunOutcome({
    stateRoot,
    rootTaskId: fixture.rootTaskId,
    taskId: fixture.taskId
  }), /源事件代际与当前事实冲突/);
});

test('legacy-unavailable Root binding fails finish with explicit state-repair guidance', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-state-repair-'));
  const fixture = createTerminalTask(stateRoot, 'state-repair');
  const rootEventPath = path.join(stateRoot, 'root-tasks', fixture.rootTaskId, '000003.json');
  const rootEvent = JSON.parse(fs.readFileSync(rootEventPath, 'utf8'));
  const { eventHash: ignored, ...unsigned } = {
    ...rootEvent,
    data: {
      ...rootEvent.data,
      taskFinishedEventHash: null
    }
  };
  fs.writeFileSync(rootEventPath, JSON.stringify({
    ...unsigned,
    eventHash: sha256(JSON.stringify(unsigned))
  }, null, 2) + '\n');
  assert.throws(() => finishTask({
    stateRoot,
    taskId: fixture.taskId,
    status: 'completed'
  }), /state-repair/);
});

test('TaskRun authority rejects duplicate event IDs', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-task-event-id-'));
  const fixture = createTerminalTask(stateRoot, 'duplicate-task-event');
  const eventRoot = path.join(stateRoot, 'task-run-events', fixture.taskId);
  const created = JSON.parse(fs.readFileSync(path.join(eventRoot, '000001.json'), 'utf8'));
  const finishedPath = path.join(eventRoot, '000002.json');
  const finished = JSON.parse(fs.readFileSync(finishedPath, 'utf8'));
  const { eventHash: ignored, ...unsigned } = {
    ...finished,
    eventId: created.eventId
  };
  fs.writeFileSync(finishedPath, JSON.stringify({
    ...unsigned,
    eventHash: sha256(JSON.stringify(unsigned))
  }, null, 2) + '\n');
  assert.throws(() => readTaskRunAuthority({
    stateRoot,
    taskId: fixture.taskId
  }), /事件链校验失败/);
});

test('post-terminal observability updates the derived Outcome without changing terminal facts', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-observability-'));
  const fixture = createTerminalTask(stateRoot, 'observability');
  const before = readTaskRunAuthority({ stateRoot, taskId: fixture.taskId });
  const finished = taskRunFinishedEvent(before);
  const linked = appendTaskRunEvent({
    stateRoot,
    taskId: fixture.taskId,
    eventType: 'observability.linked',
    expectedPreviousEventHash: before.events.at(-1).eventHash,
    task: {
      ...before.task,
      observability: {
        ...before.task.observability,
        turnId: 'turn-outcome-observability',
        reportPath: 'observability/turn-outcome-observability.json'
      }
    }
  });
  const projection = reconcileOutcomeProjection({ stateRoot });
  const record = projection.records.find((item) => item.taskId === fixture.taskId);
  assert.equal(record.evidence.observabilityTaskId, 'turn-outcome-observability');
  assert.equal(record.authority.eventHash, finished.eventHash);
  assert.equal(record.authority.headEventHash, linked.event.eventHash);
  assert.notEqual(record.authority.headEventHash, record.authority.eventHash);
});

test('RootTask authority rejects duplicate event IDs before Outcome can misbind them', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-root-event-id-'));
  const first = createTerminalTask(stateRoot, 'duplicate-event-a');
  createTerminalTask(stateRoot, 'duplicate-event-b', { rootTaskId: first.rootTaskId });
  const eventRoot = path.join(stateRoot, 'root-tasks', first.rootTaskId);
  const firstFinished = JSON.parse(fs.readFileSync(path.join(eventRoot, '000003.json'), 'utf8'));
  const secondFinishedPath = path.join(eventRoot, '000005.json');
  const secondFinished = JSON.parse(fs.readFileSync(secondFinishedPath, 'utf8'));
  const { eventHash: ignored, ...unsigned } = {
    ...secondFinished,
    eventId: firstFinished.eventId
  };
  fs.writeFileSync(secondFinishedPath, JSON.stringify({
    ...unsigned,
    eventHash: sha256(JSON.stringify(unsigned))
  }, null, 2) + '\n');
  assert.throws(() => readRootTask({
    stateRoot,
    rootTaskId: first.rootTaskId
  }), /事件链校验失败/);
  const projection = buildOutcomeProjectionSnapshot({ stateRoot });
  assert.equal(projection.complete, false);
  assert.equal(projection.anomalies.some((item) => (
    item.code === 'root-task-authority-unreadable'
      && item.errorCode === 'AUTHORITY_INTEGRITY'
  )), true);
});

test('a stale authority-shaped projection is not archived as legacy after a manifest crash window', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-stale-projection-'));
  createTerminalTask(stateRoot, 'stale-a');
  const first = reconcileOutcomeProjection({ stateRoot });
  fs.rmSync(outcomeProjectionManifestPath(stateRoot));
  createTerminalTask(stateRoot, 'stale-b');
  const second = reconcileOutcomeProjection({ stateRoot });
  const expectedArchive = path.join(
    stateRoot,
    'outcome-untrusted-projection-snapshots',
    sha256(first.content) + '.jsonl'
  );
  assert.equal(second.legacyArchive, null);
  assert.equal(second.untrustedProjectionArchive, expectedArchive);
  assert.equal(fs.readFileSync(expectedArchive, 'utf8'), first.content);
});

test('concurrent projection rebuilds serialize to one complete deterministic file', async () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcome-concurrent-'));
  createTerminalTask(stateRoot, 'concurrent-b');
  createTerminalTask(stateRoot, 'concurrent-a');
  const held = acquireOutcomeProjectionLock({ stateRoot, timeoutMs: 1000 });
  const first = reconcileInChild(stateRoot);
  const second = reconcileInChild(stateRoot);
  await new Promise((resolve) => setTimeout(resolve, 200));
  releaseOutcomeProjectionLock(held);
  const results = await Promise.all([first, second]);
  results.forEach((result) => assert.equal(result.status, 0, result.stderr));
  const expected = ['task-outcome-concurrent-a', 'task-outcome-concurrent-b'];
  results.forEach((result) => assert.deepEqual(JSON.parse(result.stdout), expected));
  const before = fs.readFileSync(path.join(stateRoot, 'outcomes.jsonl'), 'utf8');
  reconcileOutcomeProjection({ stateRoot });
  assert.equal(fs.readFileSync(path.join(stateRoot, 'outcomes.jsonl'), 'utf8'), before);
});
