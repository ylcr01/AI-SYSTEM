import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';
import {
  appendTaskRunEvent,
  taskRunEventDirectory,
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
    'start', '--state-root', stateRoot, '--cwd', SYSTEM_ROOT,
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
