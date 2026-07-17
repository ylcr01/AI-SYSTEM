import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';
import {
  acquireTaskRunLock,
  appendTaskRunEvent,
  assertTaskRunLock,
  readTaskRun,
  releaseTaskRunLock,
  taskRunEventDirectory,
  taskRunLockPath,
  taskRunViewPath
} from '../40-脚本/lib/task-run-store.mjs';

const STORE_MODULE_URL = pathToFileURL(path.join(
  SYSTEM_ROOT,
  '40-脚本',
  'lib',
  'task-run-store.mjs'
)).href;

function run(args) {
  return spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task-lifecycle.mjs'),
    ...args
  ], {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
}

function runAsync(args) {
  const child = spawn(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task-lifecycle.mjs'),
    ...args
  ], {
    cwd: SYSTEM_ROOT,
    windowsHide: true
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  return {
    child,
    result: new Promise((resolve) => {
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    })
  };
}

function writeGate(stateRoot, suffix = 'default') {
  const gateFile = path.join(stateRoot, 'gate-' + suffix + '.json');
  fs.writeFileSync(gateFile, JSON.stringify({
    context: {
      goal: '验证 TaskRun 事件持久化 ' + suffix,
      scope: ['60-测试'],
      behaviorChanges: [],
      targetFiles: ['60-测试/task-run-store.test.mjs']
    },
    signals: [],
    assumptions: [],
    questions: []
  }));
  return gateFile;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function abandonedLock(stateRoot, taskId) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { acquireTaskRunLock } from ${JSON.stringify(STORE_MODULE_URL)};
    const lock = acquireTaskRunLock({
      stateRoot: ${JSON.stringify(stateRoot)},
      taskId: ${JSON.stringify(taskId)},
      timeoutMs: 1000
    });
    process.stdout.write(JSON.stringify(lock));
  `], {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function rebuildFromFiles(stateRoot, taskId) {
  let task = null;
  for (const fileName of eventFiles(stateRoot, taskId)) {
    const event = JSON.parse(fs.readFileSync(
      path.join(taskRunEventDirectory(stateRoot, taskId), fileName),
      'utf8'
    ));
    task = event.data.task ?? { ...task, ...event.data.patch };
  }
  return task;
}

function resignEvent(event) {
  const { eventHash, ...unsigned } = event;
  return {
    ...unsigned,
    eventHash: crypto.createHash('sha256').update(JSON.stringify(unsigned)).digest('hex')
  };
}

function start(stateRoot, taskId) {
  const result = run([
    'legacy-start', '--compatibility-reason', 'test', '--state-root', stateRoot, '--cwd', SYSTEM_ROOT,
    '--task-id', taskId, '--intent', '验证 TaskRun 追加事件', '--task-type', 'system'
  ]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).task;
}

function eventFiles(stateRoot, taskId) {
  return fs.readdirSync(taskRunEventDirectory(stateRoot, taskId)).sort();
}

test('TaskRun appends lifecycle events and rebuilds a disposable current view', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-events-'));
  const taskId = 'task-event-flow';
  const started = start(stateRoot, taskId);
  const viewPath = taskRunViewPath(stateRoot, taskId);
  assert.equal(started.schemaVersion, 5);
  assert.deepEqual(eventFiles(stateRoot, taskId), ['000001.json']);
  const createdEventPath = path.join(taskRunEventDirectory(stateRoot, taskId), '000001.json');
  const createdEvent = JSON.parse(fs.readFileSync(createdEventPath, 'utf8'));
  assert.equal(createdEvent.schemaVersion, 2);
  fs.writeFileSync(createdEventPath, JSON.stringify(resignEvent({
    ...createdEvent,
    schemaVersion: 1
  }), null, 2) + '\n');

  const damagedView = { ...started, schemaVersion: 1, status: 'completed' };
  fs.writeFileSync(viewPath, JSON.stringify(damagedView, null, 2) + '\n');
  const gate = run([
    'gate', '--state-root', stateRoot, '--task-id', taskId,
    '--gate-file', writeGate(stateRoot)
  ]);
  assert.equal(gate.status, 0, gate.stderr);
  assert.equal(JSON.parse(gate.stdout).task.schemaVersion, 5);
  assert.deepEqual(eventFiles(stateRoot, taskId), ['000001.json', '000002.json']);

  fs.rmSync(viewPath);
  const shown = run(['show', '--state-root', stateRoot, '--task-id', taskId]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).task.status, 'running');
  assert.equal(fs.existsSync(viewPath), true);

  const finished = run([
    'finish', '--state-root', stateRoot, '--task-id', taskId,
    '--status', 'cancelled', '--knowledge-decision', 'none'
  ]);
  assert.equal(finished.status, 0, finished.stderr);
  assert.deepEqual(eventFiles(stateRoot, taskId), [
    '000001.json', '000002.json', '000003.json'
  ]);
  const eventDirectory = taskRunEventDirectory(stateRoot, taskId);
  const events = eventFiles(stateRoot, taskId).map((fileName) => (
    JSON.parse(fs.readFileSync(path.join(eventDirectory, fileName), 'utf8'))
  ));
  assert.deepEqual(events.map((event) => event.eventType), [
    'task.created', 'decision-gate.evaluated', 'task.finished'
  ]);
  assert.deepEqual(events.map((event) => event.schemaVersion), [1, 2, 2]);
  assert.equal(events[1].data.task, undefined);
  assert.ok(events[1].data.patch.decisionGate);

  events[1].data.patch.schemaVersion = 1;
  fs.writeFileSync(path.join(eventDirectory, '000002.json'), JSON.stringify(events[1], null, 2));
  const tampered = run(['show', '--state-root', stateRoot, '--task-id', taskId]);
  assert.equal(tampered.status, 1);
  assert.match(tampered.stderr, /TaskRun 事件链校验失败/);
});

test('legacy TaskRun migrates on first write and schema versions only move forward', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-migration-'));
  const taskId = 'task-legacy-migration';
  const started = start(stateRoot, taskId);
  const viewPath = taskRunViewPath(stateRoot, taskId);
  fs.rmSync(taskRunEventDirectory(stateRoot, taskId), { recursive: true });
  fs.writeFileSync(viewPath, JSON.stringify({ ...started, schemaVersion: 2 }, null, 2) + '\n');

  const gate = run([
    'gate', '--state-root', stateRoot, '--task-id', taskId,
    '--gate-file', writeGate(stateRoot)
  ]);
  assert.equal(gate.status, 0, gate.stderr);
  const gatedTask = JSON.parse(gate.stdout).task;
  assert.equal(gatedTask.schemaVersion, 3);
  const eventDirectory = taskRunEventDirectory(stateRoot, taskId);
  const events = eventFiles(stateRoot, taskId).map((fileName) => (
    JSON.parse(fs.readFileSync(path.join(eventDirectory, fileName), 'utf8'))
  ));
  assert.deepEqual(events.map((event) => event.eventType), [
    'task.imported', 'decision-gate.evaluated'
  ]);
  assert.deepEqual(events.map((event) => event.taskSchemaVersion), [2, 3]);

  assert.throws(() => appendTaskRunEvent({
    stateRoot,
    eventType: 'decision-gate.evaluated',
    expectedPreviousEventHash: events.at(-1).eventHash,
    task: { ...gatedTask, schemaVersion: 2 }
  }), /schemaVersion 不能降级/);

  fs.writeFileSync(viewPath, JSON.stringify({ ...gatedTask, schemaVersion: 1 }, null, 2) + '\n');
  const shown = run(['show', '--state-root', stateRoot, '--task-id', taskId]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).task.schemaVersion, 3);
});

test('event publication fails instead of replacing an occupied sequence path', {
  concurrency: false
}, () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-event-no-replace-'));
  const taskId = 'task-event-no-replace';
  start(stateRoot, taskId);
  const before = readTaskRun({ stateRoot, taskId });
  const eventPath = path.join(taskRunEventDirectory(stateRoot, taskId), '000002.json');
  const nextTask = {
    ...before.task,
    decisionGate: {
      ...before.task.decisionGate,
      decisionContextHash: 'b'.repeat(64)
    }
  };
  const originalLink = fs.linkSync;
  let injected = false;
  try {
    fs.linkSync = (source, destination) => {
      if (!injected && path.resolve(destination) === path.resolve(eventPath)) {
        injected = true;
        fs.linkSync = originalLink;
        fs.writeFileSync(destination, 'occupied-sequence\n', { flag: 'wx' });
      }
      return originalLink(source, destination);
    };
    assert.throws(() => appendTaskRunEvent({
      stateRoot,
      eventType: 'decision-gate.evaluated',
      expectedPreviousEventHash: before.events.at(-1).eventHash,
      task: nextTask
    }), /EEXIST|already exists/);
    assert.equal(injected, true);
    assert.equal(fs.readFileSync(eventPath, 'utf8'), 'occupied-sequence\n');
  } finally {
    fs.linkSync = originalLink;
    fs.rmSync(eventPath, { force: true });
  }
  const unchanged = readTaskRun({ stateRoot, taskId });
  assert.equal(unchanged.events.length, 1);
  assert.deepEqual(unchanged.task, before.task);
});

test('concurrent finish calls serialize to one terminal event and one outcome', async () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-finish-lock-'));
  const taskId = 'task-concurrent-finish';
  start(stateRoot, taskId);
  const gated = run([
    'gate', '--state-root', stateRoot, '--task-id', taskId,
    '--gate-file', writeGate(stateRoot)
  ]);
  assert.equal(gated.status, 0, gated.stderr);

  const heldLock = acquireTaskRunLock({ stateRoot, taskId, timeoutMs: 1000 });
  const args = [
    'finish', '--state-root', stateRoot, '--task-id', taskId,
    '--status', 'completed', '--knowledge-decision', 'none'
  ];
  const first = runAsync(args);
  const second = runAsync(args);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(first.child.exitCode, null);
  assert.equal(second.child.exitCode, null);
  releaseTaskRunLock(heldLock);

  const results = await Promise.all([first.result, second.result]);
  results.forEach((result) => assert.equal(result.status, 0, result.stderr));
  assert.deepEqual(results.map((result) => JSON.parse(result.stdout).idempotent).sort(), [false, true]);
  const terminalEvents = eventFiles(stateRoot, taskId).map((fileName) => (
    JSON.parse(fs.readFileSync(path.join(taskRunEventDirectory(stateRoot, taskId), fileName), 'utf8'))
  )).filter((event) => event.eventType === 'task.finished');
  assert.equal(terminalEvents.length, 1);
  const outcomes = fs.readFileSync(path.join(stateRoot, 'outcomes.jsonl'), 'utf8')
    .split(/\r?\n/)
    .filter(Boolean);
  assert.equal(outcomes.length, 1);
  const rootTaskId = JSON.parse(results[0].stdout).task.rootTaskId;
  const root = run(['root-show', '--state-root', stateRoot, '--root-task-id', rootTaskId]);
  assert.equal(root.status, 0, root.stderr);
  assert.equal(JSON.parse(root.stdout).rootTask.outcome.taskRuns.results.length, 1);
});

test('generation lock recovers a dead owner and old release replay cannot touch the new owner', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-stale-lock-'));
  const taskId = 'task-stale-finish-lock';
  const abandoned = abandonedLock(stateRoot, taskId);
  const filePath = taskRunLockPath(stateRoot, taskId);
  const recovered = acquireTaskRunLock({ stateRoot, taskId, timeoutMs: 1000 });
  assert.notEqual(recovered.token, abandoned.token);
  assertTaskRunLock(recovered, { stateRoot, taskId });
  const replay = releaseTaskRunLock(abandoned);
  assert.equal(replay.released, false);
  assert.equal(replay.reason, 'already-released');
  assertTaskRunLock(recovered, { stateRoot, taskId });
  assert.equal(releaseTaskRunLock(recovered).released, true);
  assert.equal(fs.existsSync(filePath), false);
});

test('legacy schema 1 file lock fails closed instead of unsafe concurrent migration', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-legacy-lock-'));
  const taskId = 'task-legacy-file-lock';
  const filePath = taskRunLockPath(stateRoot, taskId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({
    schemaVersion: 1,
    taskId,
    pid: 2147483647,
    token: 'legacy-lock',
    acquiredAt: new Date().toISOString()
  }) + '\n');

  assert.throws(() => acquireTaskRunLock({ stateRoot, taskId, timeoutMs: 0 }), /state-repair/);
  assert.equal(fs.readFileSync(filePath, 'utf8').includes('legacy-lock'), true);
});

test('corrupt active lock fails closed and remains available for state repair evidence', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-corrupt-lock-'));
  const taskId = 'task-corrupt-active-lock';
  const filePath = taskRunLockPath(stateRoot, taskId);
  fs.mkdirSync(filePath, { recursive: true });
  fs.writeFileSync(path.join(filePath, 'owner.json'), '{"schemaVersion":2}\n');

  assert.throws(() => acquireTaskRunLock({ stateRoot, taskId, timeoutMs: 0 }), /锁记录损坏/);
  assert.equal(fs.existsSync(path.join(filePath, 'owner.json')), true);
});

test('valid owner record placed under another task path fails closed', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-misbound-lock-'));
  const sourceTaskId = 'task-owner-source';
  const targetTaskId = 'task-owner-target';
  const abandoned = abandonedLock(stateRoot, sourceTaskId);
  const targetPath = taskRunLockPath(stateRoot, targetTaskId);
  fs.renameSync(abandoned.filePath, targetPath);

  assert.throws(
    () => acquireTaskRunLock({ stateRoot, taskId: targetTaskId, timeoutMs: 0 }),
    /owner 与 active 路径绑定不一致/
  );
  assert.equal(fs.existsSync(path.join(targetPath, 'owner.json')), true);
});

test('late duplicate release cannot archive a newly acquired generation', { concurrency: false }, () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-release-aba-'));
  const taskId = 'task-release-aba';
  const oldOwner = acquireTaskRunLock({ stateRoot, taskId, timeoutMs: 1000 });
  const originalRename = fs.renameSync;
  let innerRelease = null;
  let newOwner = null;
  let intercepted = false;
  try {
    fs.renameSync = (source, destination) => {
      if (!intercepted && path.resolve(source) === path.resolve(oldOwner.filePath)) {
        intercepted = true;
        fs.renameSync = originalRename;
        innerRelease = releaseTaskRunLock(oldOwner);
        newOwner = acquireTaskRunLock({ stateRoot, taskId, timeoutMs: 1000 });
        return originalRename(source, destination);
      }
      return originalRename(source, destination);
    };
    const outerRelease = releaseTaskRunLock(oldOwner);
    assert.equal(intercepted, true);
    assert.equal(innerRelease.released, true);
    assert.equal(outerRelease.released, false);
    assert.equal(outerRelease.reason, 'already-released');
    assertTaskRunLock(newOwner, { stateRoot, taskId });
  } finally {
    fs.renameSync = originalRename;
    if (newOwner) {
      releaseTaskRunLock(newOwner);
    }
  }
});

test('late stale reclaimer cannot archive the generation acquired by another reclaimer', {
  concurrency: false
}, () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-reclaim-aba-'));
  const taskId = 'task-reclaim-aba';
  const abandoned = abandonedLock(stateRoot, taskId);
  const originalRename = fs.renameSync;
  let newOwner = null;
  let intercepted = false;
  try {
    fs.renameSync = (source, destination) => {
      if (!intercepted && path.resolve(source) === path.resolve(abandoned.filePath)) {
        intercepted = true;
        fs.renameSync = originalRename;
        newOwner = acquireTaskRunLock({ stateRoot, taskId, timeoutMs: 1000 });
        return originalRename(source, destination);
      }
      return originalRename(source, destination);
    };
    assert.throws(
      () => acquireTaskRunLock({ stateRoot, taskId, timeoutMs: 0 }),
      /等待锁超时/
    );
    assert.equal(intercepted, true);
    assertTaskRunLock(newOwner, { stateRoot, taskId });
  } finally {
    fs.renameSync = originalRename;
    if (newOwner) {
      releaseTaskRunLock(newOwner);
    }
  }
});

test('concurrent gate mutations wait for the same lock and preserve a current event-backed view', async () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-gate-lock-'));
  const taskId = 'task-concurrent-gate';
  start(stateRoot, taskId);
  const heldLock = acquireTaskRunLock({ stateRoot, taskId, timeoutMs: 1000 });
  const first = runAsync([
    'gate', '--state-root', stateRoot, '--task-id', taskId,
    '--gate-file', writeGate(stateRoot, 'first')
  ]);
  const second = runAsync([
    'gate', '--state-root', stateRoot, '--task-id', taskId,
    '--gate-file', writeGate(stateRoot, 'second')
  ]);
  await delay(200);
  assert.equal(first.child.exitCode, null);
  assert.equal(second.child.exitCode, null);
  releaseTaskRunLock(heldLock);

  const results = await Promise.all([first.result, second.result]);
  results.forEach((result) => assert.equal(result.status, 0, result.stderr));
  assert.deepEqual(eventFiles(stateRoot, taskId), [
    '000001.json', '000002.json', '000003.json'
  ]);
  const rebuilt = rebuildFromFiles(stateRoot, taskId);
  const currentView = JSON.parse(fs.readFileSync(taskRunViewPath(stateRoot, taskId), 'utf8'));
  assert.deepEqual(currentView, rebuilt);
  assert.deepEqual(readTaskRun({ stateRoot, taskId }).task, rebuilt);
});

test('direct event append rejects a stale expected chain head', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-event-cas-'));
  const taskId = 'task-event-cas';
  start(stateRoot, taskId);
  const stale = readTaskRun({ stateRoot, taskId });
  assert.throws(() => appendTaskRunEvent({
    stateRoot,
    eventType: 'decision-gate.evaluated',
    task: {
      ...stale.task,
      decisionGate: {
        ...stale.task.decisionGate,
        decisionContextHash: 'd'.repeat(64)
      }
    }
  }), /必须提供 expectedPreviousEventHash/);
  const gated = run([
    'gate', '--state-root', stateRoot, '--task-id', taskId,
    '--gate-file', writeGate(stateRoot, 'cas-winner')
  ]);
  assert.equal(gated.status, 0, gated.stderr);
  const current = readTaskRun({ stateRoot, taskId });

  assert.throws(() => appendTaskRunEvent({
    stateRoot,
    eventType: 'decision-gate.evaluated',
    expectedPreviousEventHash: stale.events.at(-1).eventHash,
    task: {
      ...stale.task,
      decisionGate: {
        ...stale.task.decisionGate,
        decisionContextHash: 'c'.repeat(64)
      }
    }
  }), /事件链头已经变化/);
  const unchanged = readTaskRun({ stateRoot, taskId });
  assert.equal(unchanged.events.length, current.events.length);
  assert.deepEqual(unchanged.task, current.task);
});

test('view repair deterministically re-reads events after a concurrent append', {
  concurrency: false
}, () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-view-lock-'));
  const taskId = 'task-concurrent-view-repair';
  start(stateRoot, taskId);
  const initialGate = run([
    'gate', '--state-root', stateRoot, '--task-id', taskId,
    '--gate-file', writeGate(stateRoot, 'initial')
  ]);
  assert.equal(initialGate.status, 0, initialGate.stderr);
  const before = readTaskRun({ stateRoot, taskId });
  const viewPath = taskRunViewPath(stateRoot, taskId);
  fs.rmSync(viewPath);
  const nextTask = {
    ...before.task,
    decisionGate: {
      ...before.task.decisionGate,
      decisionContextHash: 'a'.repeat(64),
      assessedAt: new Date().toISOString()
    }
  };
  const originalExists = fs.existsSync;
  let injected = false;
  try {
    fs.existsSync = (candidate) => {
      if (!injected && path.resolve(candidate) === path.resolve(viewPath)) {
        injected = true;
        fs.existsSync = originalExists;
        appendTaskRunEvent({
          stateRoot,
          eventType: 'decision-gate.evaluated',
          expectedPreviousEventHash: before.events.at(-1).eventHash,
          task: nextTask
        });
        return false;
      }
      return originalExists(candidate);
    };
    const repaired = readTaskRun({ stateRoot, taskId });
    assert.equal(injected, true);
    assert.equal(repaired.task.decisionGate.decisionContextHash, 'a'.repeat(64));
    assert.deepEqual(JSON.parse(fs.readFileSync(viewPath, 'utf8')), repaired.task);
    assert.deepEqual(repaired.task, rebuildFromFiles(stateRoot, taskId));
  } finally {
    fs.existsSync = originalExists;
  }
});

test('same taskId starts serialize and the losing start cannot remove the winner', async () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-start-lock-'));
  const taskId = 'task-concurrent-start';
  const heldLock = acquireTaskRunLock({ stateRoot, taskId, timeoutMs: 1000 });
  const args = [
    'legacy-start', '--compatibility-reason', 'test', '--state-root', stateRoot,
    '--cwd', SYSTEM_ROOT, '--task-id', taskId, '--intent', '验证相同任务启动互斥',
    '--task-type', 'system'
  ];
  const first = runAsync(args);
  const second = runAsync(args);
  await delay(200);
  assert.equal(first.child.exitCode, null);
  assert.equal(second.child.exitCode, null);
  releaseTaskRunLock(heldLock);

  const results = await Promise.all([first.result, second.result]);
  assert.deepEqual(results.map((result) => result.status).sort(), [0, 1]);
  const winner = JSON.parse(results.find((result) => result.status === 0).stdout).task;
  assert.equal(winner.taskId, taskId);
  assert.deepEqual(eventFiles(stateRoot, taskId), ['000001.json']);
  assert.equal(readTaskRun({ stateRoot, taskId }).task.rootTaskId, winner.rootTaskId);
  const root = run(['root-show', '--state-root', stateRoot, '--root-task-id', winner.rootTaskId]);
  assert.equal(root.status, 0, root.stderr);
  assert.deepEqual(JSON.parse(root.stdout).rootTask.taskRunIds, [taskId]);
});

test('event state machine rejects a stale mutation that would regress a terminal TaskRun', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-terminal-regression-'));
  const taskId = 'task-terminal-regression';
  const started = start(stateRoot, taskId);
  const finished = run([
    'finish', '--state-root', stateRoot, '--task-id', taskId,
    '--status', 'cancelled', '--knowledge-decision', 'none'
  ]);
  assert.equal(finished.status, 0, finished.stderr);
  const terminalSnapshot = readTaskRun({ stateRoot, taskId });
  const eventCount = terminalSnapshot.events.length;

  assert.throws(() => appendTaskRunEvent({
    stateRoot,
    eventType: 'decision-gate.evaluated',
    expectedPreviousEventHash: terminalSnapshot.events.at(-1).eventHash,
    task: {
      ...started,
      decisionGate: {
        ...started.decisionGate,
        decision: 'proceed'
      }
    }
  }), /终态 TaskRun/);
  const unchanged = readTaskRun({ stateRoot, taskId });
  assert.equal(unchanged.task.status, 'cancelled');
  assert.equal(unchanged.events.length, eventCount);
});
