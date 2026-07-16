import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTHORITY_BASELINE_REGISTRY,
  isKnownAuthorityBaselineVersion
} from '../40-脚本/lib/authority-baseline.mjs';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';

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

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function createRoot(stateRoot, rootTaskId = 'root-test-goal') {
  const result = run([
    'root-create',
    '--state-root', stateRoot,
    '--root-task-id', rootTaskId,
    '--intent', '交付一个经过验证的目标结果',
    '--source-ref', 'codex:test-thread',
    '--content-hash', hash('raw request fixture')
  ]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('RootTask creates a bounded legacy record without activating V1.0', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-create-'));
  const created = createRoot(stateRoot);
  assert.equal(created.rootTask.rootTaskId, 'root-test-goal');
  assert.equal(created.rootTask.summary, '交付一个经过验证的目标结果');
  assert.equal(created.rootTask.sourceReference, 'codex:test-thread');
  assert.equal(created.rootTask.versions.constitutionVersion, 'V1.0');
  assert.equal(created.rootTask.versions.metricContractVersion, 'legacy/unavailable');
  assert.equal(created.rootTask.metricSample, false);
  assert.equal(created.rootTask.eventCount, 1);
  assert.equal(isKnownAuthorityBaselineVersion(created.rootTask.versions.constitutionVersion), true);
  assert.equal(isKnownAuthorityBaselineVersion('V9.9'), false);
  assert.ok(Object.hasOwn(AUTHORITY_BASELINE_REGISTRY, 'V1.0'));

  const duplicate = run([
    'root-create',
    '--state-root', stateRoot,
    '--root-task-id', 'root-test-goal',
    '--intent', '重复目标',
    '--source-ref', 'codex:test-thread',
    '--content-hash', hash('duplicate')
  ]);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /RootTask 已存在/);

  const prematureV1 = run([
    'root-create',
    '--state-root', stateRoot,
    '--root-task-id', 'root-premature-v1',
    '--intent', '不能提前进入正式指标样本',
    '--source-ref', 'codex:test-thread',
    '--content-hash', hash('premature'),
    '--metric-contract-version', 'V1.0'
  ]);
  assert.equal(prematureV1.status, 1);
  assert.match(prematureV1.stderr, /正式样本尚未激活/);

  const secret = run([
    'root-create',
    '--state-root', stateRoot,
    '--root-task-id', 'root-secret',
    '--intent', '修复 token=plain-text-secret',
    '--source-ref', 'codex:test-thread',
    '--content-hash', hash('secret')
  ]);
  assert.equal(secret.status, 1);
  assert.match(secret.stderr, /疑似凭据/);
  assert.equal(fs.existsSync(path.join(stateRoot, 'root-tasks', 'root-secret')), false);
});

test('TaskRun defaults to one RootTask and explicit starts can reuse one goal', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-link-'));
  createRoot(stateRoot);

  for (const taskId of ['task-root-link-a', 'task-root-link-b']) {
    const started = run([
      'start',
      '--state-root', stateRoot,
      '--cwd', SYSTEM_ROOT,
      '--task-id', taskId,
      '--root-task-id', 'root-test-goal',
      '--intent', '执行 RootTask 的一个必要工作包',
      '--task-type', 'system'
    ]);
    assert.equal(started.status, 0, started.stderr);
    const task = JSON.parse(started.stdout).task;
    assert.equal(task.schemaVersion, 4);
    assert.equal(task.rootTaskId, 'root-test-goal');
    assert.equal(task.contractBinding.metricContractVersion, 'legacy/unavailable');
    assert.equal(task.contractBinding.confidence, 'actual');
    assert.equal(task.baseline.authority.protectionAnchor.schemaVersion, 1);
    assert.deepEqual(task.evidence[0], {
      type: 'root-task',
      rootTaskId: 'root-test-goal',
      confidence: 'actual'
    });
  }

  const shown = run([
    'root-show',
    '--state-root', stateRoot,
    '--root-task-id', 'root-test-goal'
  ]);
  assert.equal(shown.status, 0, shown.stderr);
  const rootTask = JSON.parse(shown.stdout).rootTask;
  assert.deepEqual(rootTask.taskRunIds, ['task-root-link-a', 'task-root-link-b']);
  assert.equal(rootTask.eventCount, 3);

  const automaticIntent = '  验证默认 RootTask   入口  ';
  const automatic = run([
    'start',
    '--state-root', stateRoot,
    '--cwd', SYSTEM_ROOT,
    '--task-id', 'task-default-root',
    '--intent', automaticIntent,
    '--task-type', 'system'
  ]);
  assert.equal(automatic.status, 0, automatic.stderr);
  const automaticTask = JSON.parse(automatic.stdout).task;
  assert.match(automaticTask.rootTaskId, /^root-/);
  assert.equal(automaticTask.contractBinding.metricContractVersion, 'legacy/unavailable');
  assert.equal(automaticTask.contractBinding.confidence, 'actual');
  const automaticRootResult = run([
    'root-show',
    '--state-root', stateRoot,
    '--root-task-id', automaticTask.rootTaskId
  ]);
  assert.equal(automaticRootResult.status, 0, automaticRootResult.stderr);
  const automaticRoot = JSON.parse(automaticRootResult.stdout).rootTask;
  assert.equal(automaticRoot.summary, '验证默认 RootTask 入口');
  assert.equal(automaticRoot.sourceReference, 'task-lifecycle:' + automaticTask.rootTaskId);
  assert.equal(automaticRoot.contentHash, hash(
    'root-task-summary-v1\0' + automaticRoot.summary
  ));
  assert.deepEqual(automaticRoot.taskRunIds, ['task-default-root']);
  assert.equal(automaticRoot.eventCount, 2);

  const rootCountBeforeDuplicate = fs.readdirSync(path.join(stateRoot, 'root-tasks')).length;
  const duplicateTask = run([
    'start',
    '--state-root', stateRoot,
    '--cwd', SYSTEM_ROOT,
    '--task-id', 'task-default-root',
    '--intent', '重复 TaskRun 不应遗留 RootTask',
    '--task-type', 'system'
  ]);
  assert.equal(duplicateTask.status, 1);
  assert.match(duplicateTask.stderr, /TaskRun 已存在/);
  assert.equal(
    fs.readdirSync(path.join(stateRoot, 'root-tasks')).length,
    rootCountBeforeDuplicate
  );

  const rejectedRoot = run([
    'start',
    '--state-root', stateRoot,
    '--cwd', SYSTEM_ROOT,
    '--task-id', 'task-rejected-root',
    '--intent', '修复 token=plain-text-secret',
    '--task-type', 'system'
  ]);
  assert.equal(rejectedRoot.status, 1);
  assert.match(rejectedRoot.stderr, /疑似凭据/);
  assert.equal(fs.existsSync(path.join(
    stateRoot,
    'task-run-events',
    'task-rejected-root'
  )), false);
  assert.equal(
    fs.readdirSync(path.join(stateRoot, 'root-tasks')).length,
    rootCountBeforeDuplicate
  );

  const missing = run([
    'start',
    '--state-root', stateRoot,
    '--cwd', SYSTEM_ROOT,
    '--task-id', 'task-missing-root',
    '--root-task-id', 'root-missing',
    '--intent', '不能关联不存在的目标',
    '--task-type', 'system'
  ]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /未找到 RootTask/);
  assert.equal(fs.existsSync(path.join(
    stateRoot,
    'task-runs',
    'task-missing-root.json'
  )), false);
});

test('RootTask event hashes expose overwritten history', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-tamper-'));
  const created = createRoot(stateRoot);
  const eventPath = path.join(created.directory, '000001.json');
  const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  event.data.summary = '被覆盖的历史';
  fs.writeFileSync(eventPath, JSON.stringify(event, null, 2) + '\n');

  const shown = run([
    'root-show',
    '--state-root', stateRoot,
    '--root-task-id', 'root-test-goal'
  ]);
  assert.equal(shown.status, 1);
  assert.match(shown.stderr, /事件链校验失败/);
});
