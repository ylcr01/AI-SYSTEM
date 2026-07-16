import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';
import {
  acquireTaskRunLock,
  appendTaskRunEvent,
  releaseTaskRunLock,
  taskRunEventDirectory,
  taskRunLockPath,
  taskRunViewPath
} from '../40-脚本/lib/task-run-store.mjs';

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

function writeGate(stateRoot) {
  const gateFile = path.join(stateRoot, 'gate.json');
  fs.writeFileSync(gateFile, JSON.stringify({
    context: {
      goal: '验证 TaskRun 事件持久化',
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
  assert.equal(started.schemaVersion, 4);
  assert.deepEqual(eventFiles(stateRoot, taskId), ['000001.json']);

  const damagedView = { ...started, schemaVersion: 1, status: 'completed' };
  fs.writeFileSync(viewPath, JSON.stringify(damagedView, null, 2) + '\n');
  const gate = run([
    'gate', '--state-root', stateRoot, '--task-id', taskId,
    '--gate-file', writeGate(stateRoot)
  ]);
  assert.equal(gate.status, 0, gate.stderr);
  assert.equal(JSON.parse(gate.stdout).task.schemaVersion, 4);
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
    task: { ...gatedTask, schemaVersion: 2 }
  }), /schemaVersion 不能降级/);

  fs.writeFileSync(viewPath, JSON.stringify({ ...gatedTask, schemaVersion: 1 }, null, 2) + '\n');
  const shown = run(['show', '--state-root', stateRoot, '--task-id', taskId]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).task.schemaVersion, 3);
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

test('finish lock recovers only after its recorded process has exited', async () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-stale-lock-'));
  const taskId = 'task-stale-finish-lock';
  const owner = spawn(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  const ownerPid = owner.pid;
  await new Promise((resolve) => owner.on('close', resolve));
  const filePath = taskRunLockPath(stateRoot, taskId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({
    schemaVersion: 1,
    taskId,
    pid: ownerPid,
    token: 'abandoned-lock',
    acquiredAt: new Date().toISOString()
  }) + '\n');

  const recovered = acquireTaskRunLock({ stateRoot, taskId, timeoutMs: 1000 });
  assert.notEqual(recovered.token, 'abandoned-lock');
  assert.equal(releaseTaskRunLock(recovered).released, true);
  assert.equal(fs.existsSync(filePath), false);
});
