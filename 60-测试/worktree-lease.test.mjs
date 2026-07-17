import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRootTask } from '../40-脚本/lib/root-task.mjs';
import { recoverWorktreeLease } from '../40-脚本/lib/task-run.mjs';
import { appendTaskRunEvent } from '../40-脚本/lib/task-run-store.mjs';
import {
  acquireWorktreeLease,
  assertTaskWorktreeLease,
  inspectWorktreeLease,
  releaseWorktreeLease,
  resolveWorktreeIdentity,
  taskWorktreeLeaseRequirement,
  worktreeLeasePaths
} from '../40-脚本/lib/worktree-lease.mjs';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';

function run(args) {
  return spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task-lifecycle.mjs'),
    ...args
  ], {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000
  });
}

function runAsync(args) {
  return new Promise((resolve, reject) => {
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
    child.once('error', reject);
    child.once('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function stableValue(value) {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

function ownerHash(record) {
  const { recordHash, ...unsigned } = record;
  return crypto.createHash('sha256')
    .update('ai-rd-os-worktree-write-lease-v1\0' + JSON.stringify(stableValue(unsigned)))
    .digest('hex');
}

function prepareRepository(directory, name = 'repository') {
  const repository = path.join(directory, name);
  fs.mkdirSync(repository, { recursive: true });
  fs.writeFileSync(path.join(repository, 'README.md'), 'lease fixture\n');
  git(repository, ['init']);
  git(repository, ['config', 'user.email', 'codex@example.invalid']);
  git(repository, ['config', 'user.name', 'Codex Test']);
  git(repository, ['add', '.']);
  git(repository, ['commit', '-m', 'lease fixture']);
  return repository;
}

function acquire(repository, stateRoot, suffix) {
  fs.mkdirSync(stateRoot, { recursive: true });
  return acquireWorktreeLease({
    cwd: repository,
    stateRoot,
    taskId: 'task-' + suffix,
    rootTaskId: 'root-' + suffix
  });
}

function release(acquired, reason = 'task-terminal') {
  return releaseWorktreeLease({
    identity: acquired.identity,
    leaseId: acquired.lease.leaseId,
    ownerRecordHash: acquired.lease.recordHash,
    taskId: acquired.lease.taskId,
    rootTaskId: acquired.lease.rootTaskId,
    stateRoot: acquired.lease.stateRoot,
    identityHash: acquired.identity.identityHash,
    reason,
    evidenceReference: 'test:' + acquired.lease.taskId,
    metadata: {}
  });
}

function acquireInExitedChild(repository, stateRoot, taskId, rootTaskId) {
  fs.mkdirSync(stateRoot, { recursive: true });
  const moduleUrl = pathToFileURL(path.join(
    SYSTEM_ROOT,
    '40-脚本',
    'lib',
    'worktree-lease.mjs'
  )).href;
  const script = `
import { acquireWorktreeLease } from ${JSON.stringify(moduleUrl)};
const acquired = acquireWorktreeLease({
  cwd: ${JSON.stringify(repository)},
  stateRoot: ${JSON.stringify(stateRoot)},
  taskId: ${JSON.stringify(taskId)},
  rootTaskId: ${JSON.stringify(rootTaskId)}
});
process.stdout.write(JSON.stringify(acquired));
`;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function prepareRegistry(directory) {
  const registry = path.join(directory, 'service-scopes.json');
  const scopeFile = path.join(directory, 'scope.json');
  fs.writeFileSync(scopeFile, JSON.stringify({
    schemaVersion: 1,
    version: 'lease-scope-v1',
    summary: '工作树租约正式测试范围',
    defaultDecision: 'requires-review',
    rules: [
      { id: 'lease-code', decision: 'in-scope', description: '正式工作树租约测试' },
      { id: 'production', decision: 'out-of-scope', description: '未授权生产写入' }
    ]
  }));
  const published = run([
    'scope-publish', '--scope-registry', registry, '--scope-file', scopeFile
  ]);
  assert.equal(published.status, 0, published.stderr);

  const approvalState = path.join(directory, 'approval-state');
  const approvalTaskId = 'task-lease-scope-approval';
  const decisionContextHash = hash('lease-test-activation');
  appendTaskRunEvent({
    stateRoot: approvalState,
    eventType: 'task.created',
    task: {
      schemaVersion: 5,
      taskId: approvalTaskId,
      status: 'running',
      context: {
        context: { gitRoot: SYSTEM_ROOT },
        authorityBaseline: { systemArea: 'metrics' }
      },
      decisionGate: {
        decision: 'confirm',
        decisionContextHash,
        context: { targetFiles: [registry] },
        signals: [{ kind: 'high-risk' }],
        resolution: {
          status: 'approved',
          decisionContextHash
        }
      }
    }
  });
  const activationArgs = [
    '--scope-registry', registry,
    '--state-root', approvalState,
    '--task-id', approvalTaskId,
    '--decision-context-hash', decisionContextHash
  ];
  const scopeActivated = run([
    'scope-activate', '--scope-version', 'lease-scope-v1', ...activationArgs
  ]);
  assert.equal(scopeActivated.status, 0, scopeActivated.stderr);
  const metricsActivated = run(['metrics-activate', ...activationArgs]);
  assert.equal(metricsActivated.status, 0, metricsActivated.stderr);
  return registry;
}

function prepareFormalRoot(stateRoot, registry, suffix) {
  const requestId = 'request-worktree-lease-' + suffix;
  const rootTaskId = 'root-worktree-lease-' + suffix;
  const intent = '工作树租约正式测试 ' + suffix;
  const received = run([
    'request-receive', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', requestId, '--root-task-id', rootTaskId,
    '--intent', intent, '--source-ref', 'codex:worktree-lease-' + suffix,
    '--content-hash', hash(intent)
  ]);
  assert.equal(received.status, 0, received.stderr);
  const decided = run([
    'request-decide', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', requestId, '--decision', 'accepted',
    '--scope-decision', 'in-scope', '--scope-rule-id', 'lease-code',
    '--evidence-ref', 'scope:worktree-lease-' + suffix
  ]);
  assert.equal(decided.status, 0, decided.stderr);
  const frozen = run([
    'baseline-freeze', '--state-root', stateRoot, '--root-task-id', rootTaskId,
    '--scope-hash', hash('scope-' + suffix),
    '--acceptance-hash', hash('acceptance-' + suffix),
    '--budget-ms', '3600000', '--budget-source', 'user-agreed',
    '--evidence-ref', 'user:worktree-lease-budget-' + suffix
  ]);
  assert.equal(frozen.status, 0, frozen.stderr);
  return rootTaskId;
}

function prepareCheckedRepository(directory) {
  const repository = path.join(directory, 'formal-repository');
  fs.mkdirSync(path.join(repository, '.ai'), { recursive: true });
  fs.mkdirSync(path.join(repository, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(repository, 'result.txt'), 'before\n');
  fs.writeFileSync(path.join(repository, 'scripts', 'check.mjs'), `
import fs from 'node:fs';
const value = fs.readFileSync(new URL('../result.txt', import.meta.url), 'utf8');
process.exit(value === 'good\\n' ? 0 : 1);
`);
  fs.writeFileSync(path.join(repository, '.ai', 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    role: 'server',
    checks: [{
      name: 'worktree-lease-check',
      command: process.execPath,
      args: ['scripts/check.mjs'],
      profiles: ['full'],
      sideEffect: 'none'
    }]
  }));
  git(repository, ['init']);
  git(repository, ['config', 'user.email', 'codex@example.invalid']);
  git(repository, ['config', 'user.name', 'Codex Test']);
  git(repository, ['add', '.']);
  git(repository, ['commit', '-m', 'formal lease fixture']);
  return repository;
}

function writeProceedGate(directory, suffix) {
  const gateFile = path.join(directory, 'gate-' + suffix + '.json');
  fs.writeFileSync(gateFile, JSON.stringify({
    context: {
      goal: '验证正式工作树租约 ' + suffix,
      scope: ['result.txt'],
      behaviorChanges: ['更新测试结果'],
      targetFiles: ['result.txt']
    },
    signals: [],
    assumptions: [],
    questions: []
  }));
  return gateFile;
}

test('worktree lease uses canonical git-dir identity and cannot be bypassed by stateRoot', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-worktree-lease-'));
  const repository = prepareRepository(directory);
  const nested = path.join(repository, 'nested');
  fs.mkdirSync(nested);
  const first = acquire(repository, path.join(directory, 'state-a'), 'canonical-a');
  const nestedIdentity = resolveWorktreeIdentity(nested, { verifyFilesystem: false });
  assert.equal(nestedIdentity.identityHash, first.identity.identityHash);
  assert.equal(inspectWorktreeLease({ cwd: nested }).lease.taskId, 'task-canonical-a');

  assert.throws(() => acquire(repository, path.join(directory, 'state-b'), 'canonical-b'),
    (error) => error.code === 'AI_RD_WORKTREE_LEASE_CONFLICT');
  assert.throws(() => releaseWorktreeLease({
    identity: first.identity,
    leaseId: first.lease.leaseId,
    ownerRecordHash: first.lease.recordHash,
    taskId: first.lease.taskId,
    rootTaskId: first.lease.rootTaskId,
    stateRoot: path.join(directory, 'state-b'),
    identityHash: first.identity.identityHash,
    reason: 'task-terminal',
    evidenceReference: 'test:wrong-state-root',
    metadata: {}
  }), (error) => error.code === 'AI_RD_WORKTREE_LEASE_NOT_OWNER');
  assert.throws(() => releaseWorktreeLease({
    identity: first.identity,
    leaseId: crypto.randomUUID(),
    ownerRecordHash: first.lease.recordHash,
    taskId: first.lease.taskId,
    rootTaskId: first.lease.rootTaskId,
    stateRoot: first.lease.stateRoot,
    identityHash: first.identity.identityHash,
    reason: 'task-terminal',
    evidenceReference: 'test:wrong-owner',
    metadata: {}
  }), (error) => error.code === 'AI_RD_WORKTREE_LEASE_NOT_OWNER');
  assert.equal(inspectWorktreeLease({ cwd: repository }).status, 'held');

  const released = release(first);
  assert.equal(released.released, true);
  assert.equal(inspectWorktreeLease({ cwd: repository }).status, 'available');
  const repeated = release(first);
  assert.equal(repeated.idempotent, true);
});

test('old valid owner is never reclaimed and corrupt owner fails closed', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-worktree-lease-old-'));
  const repository = prepareRepository(directory);
  const held = acquire(repository, path.join(directory, 'state'), 'old-owner');
  const owner = JSON.parse(fs.readFileSync(held.paths.ownerFile, 'utf8'));
  owner.acquiredAt = '2000-01-01T00:00:00.000Z';
  owner.recordHash = ownerHash(owner);
  fs.writeFileSync(held.paths.ownerFile, JSON.stringify(owner, null, 2) + '\n');
  assert.throws(() => acquire(repository, path.join(directory, 'other-state'), 'new-owner'),
    (error) => error.code === 'AI_RD_WORKTREE_LEASE_CONFLICT');

  fs.writeFileSync(held.paths.ownerFile, '{broken\n');
  assert.throws(() => inspectWorktreeLease({ cwd: repository }),
    (error) => error.code === 'AI_RD_WORKTREE_LEASE_CORRUPT');
  assert.throws(() => acquire(repository, path.join(directory, 'third-state'), 'third-owner'),
    (error) => error.code === 'AI_RD_WORKTREE_LEASE_CORRUPT');
  assert.equal(fs.readFileSync(held.paths.ownerFile, 'utf8'), '{broken\n');
});

test('an empty or incomplete active directory fails closed instead of being replaced', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-worktree-empty-active-'));
  const repository = prepareRepository(directory);
  const identity = resolveWorktreeIdentity(repository, { verifyFilesystem: false });
  const paths = worktreeLeasePaths(identity);
  fs.mkdirSync(paths.activeDirectory, { recursive: true });
  assert.throws(() => acquire(repository, path.join(directory, 'state'), 'empty-active'),
    (error) => error.code === 'AI_RD_WORKTREE_LEASE_CORRUPT');
  assert.equal(fs.existsSync(paths.activeDirectory), true);
  assert.deepEqual(fs.readdirSync(paths.activeDirectory), []);
});

test('a committed release transition is completed before the next acquisition', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-worktree-releasing-'));
  const repository = prepareRepository(directory);
  const held = acquire(repository, path.join(directory, 'state-a'), 'releasing-a');
  fs.writeFileSync(held.paths.historyDirectory, 'temporarily blocked\n');
  assert.throws(() => release(held));
  assert.equal(inspectWorktreeLease({ cwd: repository }).status, 'releasing');
  assert.throws(() => recoverWorktreeLease({
    cwd: repository,
    taskId: held.lease.taskId,
    rootTaskId: held.lease.rootTaskId,
    expectedLeaseId: held.lease.leaseId,
    expectedRecordHash: held.lease.recordHash,
    evidenceReference: 'user:cannot-relabel-native-release',
    confirmed: true,
    ownerInactiveConfirmed: true
  }), /已经提交原生命周期释放记录/);
  fs.rmSync(held.paths.historyDirectory);

  const next = acquire(repository, path.join(directory, 'state-b'), 'releasing-b');
  assert.equal(next.lease.taskId, 'task-releasing-b');
  assert.equal(fs.existsSync(path.join(
    held.paths.releaseRecordsDirectory,
    held.lease.leaseId + '.json'
  )), true);
  assert.equal(release(held).idempotent, true);
  assert.equal(inspectWorktreeLease({ cwd: repository }).lease.leaseId, next.lease.leaseId);
  assert.equal(release(next).released, true);
});

test('linked worktrees have different writer identities under one repository identity', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-worktree-linked-'));
  const repository = prepareRepository(directory, 'main');
  const linked = path.join(directory, 'linked');
  git(repository, ['worktree', 'add', '-b', 'lease-linked-test', linked]);
  const first = acquire(repository, path.join(directory, 'state-main'), 'linked-main');
  const second = acquire(linked, path.join(directory, 'state-linked'), 'linked-secondary');
  assert.notEqual(first.identity.worktreeId, second.identity.worktreeId);
  assert.equal(first.identity.repositoryId, second.identity.repositoryId);
  assert.notEqual(first.identity.gitDir, second.identity.gitDir);
  assert.equal(release(first).released, true);
  assert.equal(release(second).released, true);
});

test('schema 5 formal task is grandfathered while schema 6 requires a lease binding', () => {
  const contractBinding = {
    metricContractVersion: 'V1.0',
    statisticalDefinitionVersion: 'V1.0'
  };
  assert.deepEqual(taskWorktreeLeaseRequirement({ schemaVersion: 5, contractBinding }), {
    required: false,
    grandfathered: true
  });
  assert.deepEqual(assertTaskWorktreeLease({ schemaVersion: 5, contractBinding }), {
    required: false,
    grandfathered: true
  });
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-worktree-schema-'));
  assert.throws(() => assertTaskWorktreeLease({
    schemaVersion: 6,
    taskId: 'task-missing-binding',
    rootTaskId: 'root-missing-binding',
    contractBinding
  }, { stateRoot }), (error) => error.code === 'AI_RD_WORKTREE_LEASE_CORRUPT');
  assert.deepEqual(taskWorktreeLeaseRequirement({ schemaVersion: 6 }), {
    required: true,
    grandfathered: false
  });
});

test('manual recovery requires confirmation, a clean tree, and a stopped local start owner', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-worktree-recovery-'));
  const repository = prepareRepository(directory);
  const stateRoot = path.join(directory, 'state');
  const rootTaskId = 'root-recovery-orphan';
  createRootTask({
    stateRoot,
    rootTaskId,
    summary: '工作树租约启动孤儿恢复测试',
    sourceReference: 'test:lease-recovery',
    contentHash: hash('工作树租约启动孤儿恢复测试')
  });
  const held = acquireInExitedChild(
    repository,
    stateRoot,
    'task-recovery-orphan',
    rootTaskId
  );
  assert.throws(() => recoverWorktreeLease({
    cwd: repository,
    taskId: held.lease.taskId,
    rootTaskId,
    expectedLeaseId: held.lease.leaseId,
    expectedRecordHash: held.lease.recordHash,
    evidenceReference: 'user:recovery-test',
    confirmed: false,
    ownerInactiveConfirmed: true
  }), /显式传入 --confirm-recovery true/);
  assert.throws(() => recoverWorktreeLease({
    cwd: repository,
    taskId: held.lease.taskId,
    rootTaskId,
    expectedLeaseId: held.lease.leaseId,
    expectedRecordHash: held.lease.recordHash,
    evidenceReference: 'user:recovery-test',
    confirmed: true,
    ownerInactiveConfirmed: false
  }), /显式确认 owner 已停止/);

  fs.writeFileSync(path.join(repository, 'README.md'), 'dirty\n');
  assert.throws(() => recoverWorktreeLease({
    cwd: repository,
    taskId: held.lease.taskId,
    rootTaskId,
    expectedLeaseId: held.lease.leaseId,
    expectedRecordHash: held.lease.recordHash,
    evidenceReference: 'user:recovery-test',
    confirmed: true,
    ownerInactiveConfirmed: true
  }), /只允许在干净且可验证的 Git 工作树执行/);
  assert.equal(inspectWorktreeLease({ cwd: repository }).status, 'held');
  git(repository, ['restore', 'README.md']);

  const recovered = recoverWorktreeLease({
    cwd: repository,
    taskId: held.lease.taskId,
    rootTaskId,
    expectedLeaseId: held.lease.leaseId,
    expectedRecordHash: held.lease.recordHash,
    evidenceReference: 'user:recovery-test',
    confirmed: true,
    ownerInactiveConfirmed: true
  });
  assert.equal(recovered.status, 'available');
  assert.equal(recovered.recovery.manualEvidenceRecorded, true);
  assert.equal(recovered.recovery.supersededByLifecycle, false);
  assert.equal(recovered.recovery.release.reason, 'start-rollback');
  assert.equal(recovered.recovery.release.metadata.recoveryEvidenceReference, 'user:recovery-test');
  assert.equal(fs.existsSync(path.join(
    held.paths.releaseRecordsDirectory,
    held.lease.leaseId + '.json'
  )), true);
  const repeated = recoverWorktreeLease({
    cwd: repository,
    taskId: held.lease.taskId,
    rootTaskId,
    expectedLeaseId: held.lease.leaseId,
    expectedRecordHash: held.lease.recordHash,
    evidenceReference: 'user:recovery-test',
    confirmed: true,
    ownerInactiveConfirmed: true
  });
  assert.equal(repeated.recovery.idempotent, true);

  const liveRootTaskId = 'root-recovery-live-owner';
  createRootTask({
    stateRoot,
    rootTaskId: liveRootTaskId,
    summary: '工作树租约活动进程恢复拒绝测试',
    sourceReference: 'test:lease-live-owner',
    contentHash: hash('工作树租约活动进程恢复拒绝测试')
  });
  const live = acquireWorktreeLease({
    cwd: repository,
    stateRoot,
    taskId: 'task-recovery-live-owner',
    rootTaskId: liveRootTaskId
  });
  const oldRecoveryWhileNewOwner = recoverWorktreeLease({
    cwd: repository,
    taskId: held.lease.taskId,
    rootTaskId,
    expectedLeaseId: held.lease.leaseId,
    expectedRecordHash: held.lease.recordHash,
    evidenceReference: 'user:recovery-test',
    confirmed: true,
    ownerInactiveConfirmed: true
  });
  assert.equal(oldRecoveryWhileNewOwner.recovery.idempotent, true);
  assert.equal(inspectWorktreeLease({ cwd: repository }).lease.leaseId, live.lease.leaseId);
  assert.throws(() => recoverWorktreeLease({
    cwd: repository,
    taskId: held.lease.taskId,
    rootTaskId,
    expectedLeaseId: held.lease.leaseId,
    expectedRecordHash: held.lease.recordHash,
    evidenceReference: 'user:different-recovery-evidence',
    confirmed: true,
    ownerInactiveConfirmed: true
  }), /没有与预期证据匹配的工作树租约恢复历史/);
  assert.equal(inspectWorktreeLease({ cwd: repository }).lease.leaseId, live.lease.leaseId);
  assert.throws(() => recoverWorktreeLease({
    cwd: repository,
    taskId: live.lease.taskId,
    rootTaskId: liveRootTaskId,
    expectedLeaseId: live.lease.leaseId,
    expectedRecordHash: live.lease.recordHash,
    evidenceReference: 'user:live-owner-refused',
    confirmed: true,
    ownerInactiveConfirmed: true
  }), /owner 进程仍在运行/);
  assert.equal(inspectWorktreeLease({ cwd: repository }).lease.leaseId, live.lease.leaseId);
  assert.equal(release(live).released, true);

  const createdOnlyRootTaskId = 'root-recovery-created-only';
  const createdOnlyTaskId = 'task-recovery-created-only';
  createRootTask({
    stateRoot,
    rootTaskId: createdOnlyRootTaskId,
    summary: '工作树租约 task.created 启动孤儿恢复测试',
    sourceReference: 'test:lease-created-only',
    contentHash: hash('工作树租约 task.created 启动孤儿恢复测试')
  });
  const createdOnly = acquireInExitedChild(
    repository,
    stateRoot,
    createdOnlyTaskId,
    createdOnlyRootTaskId
  );
  appendTaskRunEvent({
    stateRoot,
    eventType: 'task.created',
    task: {
      schemaVersion: 6,
      taskId: createdOnlyTaskId,
      rootTaskId: createdOnlyRootTaskId,
      contractBinding: {
        metricContractVersion: 'V1.0',
        statisticalDefinitionVersion: 'V1.0'
      },
      coordination: {
        schemaVersion: 1,
        mode: 'formal-worktree-lease',
        worktreeLease: createdOnly.binding
      },
      status: 'running',
      context: { context: { gitRoot: repository } }
    }
  });
  assert.throws(() => recoverWorktreeLease({
    cwd: repository,
    taskId: createdOnlyTaskId,
    rootTaskId: createdOnlyRootTaskId,
    expectedLeaseId: createdOnly.lease.leaseId,
    expectedRecordHash: createdOnly.lease.recordHash,
    evidenceReference: 'user:created-only-recovery',
    confirmed: true,
    ownerInactiveConfirmed: true
  }), /普通恢复不得并发删除事件.*state-repair/);
  assert.equal(inspectWorktreeLease({ cwd: repository }).lease.leaseId,
    createdOnly.lease.leaseId);
  assert.equal(fs.existsSync(path.join(stateRoot, 'task-runs', createdOnlyTaskId + '.json')), true);
  assert.equal(fs.existsSync(path.join(stateRoot, 'task-run-events', createdOnlyTaskId)), true);
});

test('formal lifecycle has one concurrent writer, rolls back dirty start, and releases at the right boundary', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-worktree-formal-'));
  const stateRoot = path.join(directory, 'state');
  const registry = prepareRegistry(directory);
  const rootOne = prepareFormalRoot(stateRoot, registry, 'one');
  const rootTwo = prepareFormalRoot(stateRoot, registry, 'two');
  const dirtyRoot = prepareFormalRoot(stateRoot, registry, 'dirty');
  const repository = prepareCheckedRepository(directory);
  const taskOne = 'task-worktree-lease-one';
  const taskTwo = 'task-worktree-lease-two';
  const dirtyTask = 'task-worktree-lease-dirty';
  const startArgs = (taskId, rootTaskId) => [
    'start', '--state-root', stateRoot, '--scope-registry', registry,
    '--cwd', repository, '--task-id', taskId, '--root-task-id', rootTaskId,
    '--intent', '验证正式工作树租约 ' + taskId
  ];

  fs.writeFileSync(path.join(repository, 'result.txt'), 'dirty-start\n');
  const dirtyStart = run(startArgs(dirtyTask, dirtyRoot));
  assert.equal(dirtyStart.status, 1);
  assert.match(dirtyStart.stderr, /必须在干净且可验证的 Git 工作树中启动/);
  assert.equal(JSON.parse(run(['lease-show', '--cwd', repository]).stdout).status, 'available');
  assert.equal(fs.existsSync(path.join(stateRoot, 'task-runs', dirtyTask + '.json')), false);
  assert.equal(fs.existsSync(path.join(stateRoot, 'task-run-events', dirtyTask)), false);
  const dirtyRootView = JSON.parse(run([
    'root-show', '--state-root', stateRoot, '--root-task-id', dirtyRoot
  ]).stdout).rootTask;
  assert.equal(dirtyRootView.taskRunIds.includes(dirtyTask), false);
  git(repository, ['restore', 'result.txt']);

  const starts = await Promise.all([
    runAsync(startArgs(taskOne, rootOne)),
    runAsync(startArgs(taskTwo, rootTwo))
  ]);
  assert.equal(starts.filter((result) => result.status === 0).length, 1);
  assert.equal(starts.filter((result) => result.status === 1).length, 1);
  const winnerIndex = starts.findIndex((result) => result.status === 0);
  const loserIndex = 1 - winnerIndex;
  const winnerTask = winnerIndex === 0 ? taskOne : taskTwo;
  const winnerRoot = winnerIndex === 0 ? rootOne : rootTwo;
  const loserTask = loserIndex === 0 ? taskOne : taskTwo;
  const loserRoot = loserIndex === 0 ? rootOne : rootTwo;
  const started = starts[winnerIndex];
  const conflicting = starts[loserIndex];
  assert.equal(started.status, 0, started.stderr);
  const startedTask = JSON.parse(started.stdout).task;
  assert.equal(startedTask.schemaVersion, 6);
  assert.equal(startedTask.coordination.mode, 'formal-worktree-lease');

  assert.equal(conflicting.status, 1);
  assert.match(conflicting.stderr, /工作树已由正式 TaskRun 持有/);
  assert.equal(fs.existsSync(path.join(stateRoot, 'task-runs', loserTask + '.json')), false);
  assert.equal(fs.existsSync(path.join(stateRoot, 'task-run-events', loserTask)), false);
  const loserRootView = JSON.parse(run([
    'root-show', '--state-root', stateRoot, '--root-task-id', loserRoot
  ]).stdout).rootTask;
  assert.equal(loserRootView.taskRunIds.includes(loserTask), false);

  const active = JSON.parse(run(['lease-show', '--cwd', repository]).stdout);
  assert.equal(active.status, 'held');
  assert.equal(active.lease.taskId, winnerTask);
  const copiedStateRoot = path.join(directory, 'copied-state');
  fs.mkdirSync(path.join(copiedStateRoot, 'task-runs'), { recursive: true });
  fs.mkdirSync(path.join(copiedStateRoot, 'task-run-events'), { recursive: true });
  const originalTaskFile = path.join(stateRoot, 'task-runs', winnerTask + '.json');
  const originalTaskBeforeCopiedGate = fs.readFileSync(originalTaskFile, 'utf8');
  fs.copyFileSync(originalTaskFile, path.join(copiedStateRoot, 'task-runs', winnerTask + '.json'));
  fs.cpSync(
    path.join(stateRoot, 'task-run-events', winnerTask),
    path.join(copiedStateRoot, 'task-run-events', winnerTask),
    { recursive: true }
  );
  assert.throws(() => assertTaskWorktreeLease(startedTask, { stateRoot: copiedStateRoot }),
    (error) => error.code === 'AI_RD_WORKTREE_LEASE_CORRUPT');
  const copiedGate = run([
    'gate', '--state-root', copiedStateRoot, '--task-id', winnerTask,
    '--gate-file', writeProceedGate(directory, 'copied-state')
  ]);
  assert.equal(copiedGate.status, 1);
  assert.match(copiedGate.stderr, /lease binding/);
  assert.equal(fs.readFileSync(originalTaskFile, 'utf8'), originalTaskBeforeCopiedGate);
  assert.equal(JSON.parse(run(['lease-show', '--cwd', repository]).stdout).lease.taskId, winnerTask);
  assert.throws(() => recoverWorktreeLease({
    cwd: repository,
    taskId: winnerTask,
    rootTaskId: winnerRoot,
    expectedLeaseId: active.lease.leaseId,
    expectedRecordHash: active.lease.recordHash,
    evidenceReference: 'user:running-recovery-refused',
    confirmed: true,
    ownerInactiveConfirmed: true
  }), /运行中的正式 TaskRun 不能恢复租约/);

  const gateOne = run([
    'gate', '--state-root', stateRoot, '--task-id', winnerTask,
    '--gate-file', writeProceedGate(directory, 'winner')
  ]);
  assert.equal(gateOne.status, 0, gateOne.stderr);
  fs.writeFileSync(path.join(repository, 'result.txt'), 'good\n');
  const finished = run([
    'finish', '--state-root', stateRoot, '--task-id', winnerTask,
    '--status', 'completed', '--execute-checks', '--check-profile', 'full',
    '--knowledge-decision', 'none'
  ]);
  assert.equal(finished.status, 0, finished.stderr);
  assert.equal(JSON.parse(run(['lease-show', '--cwd', repository]).stdout).lease.taskId, winnerTask);

  const baselineCommit = startedTask.baseline.git.head;
  const rejectedDelivery = run([
    'deliver', '--state-root', stateRoot, '--task-id', winnerTask,
    '--evidence-ref', 'commit:' + baselineCommit
  ]);
  assert.equal(rejectedDelivery.status, 1);
  assert.match(rejectedDelivery.stderr, /commit tree 与内部检查快照不一致/);
  assert.equal(JSON.parse(run(['lease-show', '--cwd', repository]).stdout).lease.taskId, winnerTask);

  git(repository, ['add', 'result.txt']);
  git(repository, ['commit', '-m', 'checked lease delivery']);
  const checkedCommit = git(repository, ['rev-parse', 'HEAD']);
  const delivered = run([
    'deliver', '--state-root', stateRoot, '--task-id', winnerTask,
    '--evidence-ref', 'commit:' + checkedCommit
  ]);
  assert.equal(delivered.status, 0, delivered.stderr);
  assert.equal(JSON.parse(run(['lease-show', '--cwd', repository]).stdout).status, 'available');

  const secondStarted = run(startArgs(loserTask, loserRoot));
  assert.equal(secondStarted.status, 0, secondStarted.stderr);
  const repeatedDelivery = run([
    'deliver', '--state-root', stateRoot, '--task-id', winnerTask,
    '--evidence-ref', 'commit:' + checkedCommit
  ]);
  assert.equal(repeatedDelivery.status, 0, repeatedDelivery.stderr);
  assert.equal(JSON.parse(run(['lease-show', '--cwd', repository]).stdout).lease.taskId, loserTask);
  const repeatedFinish = run([
    'finish', '--state-root', stateRoot, '--task-id', winnerTask,
    '--status', 'completed', '--knowledge-decision', 'none'
  ]);
  assert.equal(repeatedFinish.status, 0, repeatedFinish.stderr);
  assert.equal(JSON.parse(run(['lease-show', '--cwd', repository]).stdout).lease.taskId, loserTask);

  const gateTwo = run([
    'gate', '--state-root', stateRoot, '--task-id', loserTask,
    '--gate-file', writeProceedGate(directory, 'loser')
  ]);
  assert.equal(gateTwo.status, 0, gateTwo.stderr);
  fs.writeFileSync(path.join(repository, 'result.txt'), 'bad\n');
  const failedCheck = run([
    'finish', '--state-root', stateRoot, '--task-id', loserTask,
    '--status', 'completed', '--execute-checks', '--check-profile', 'full',
    '--knowledge-decision', 'none'
  ]);
  assert.equal(failedCheck.status, 1);
  assert.match(failedCheck.stderr, /验证未通过/);
  assert.equal(JSON.parse(run(['lease-show', '--cwd', repository]).stdout).lease.taskId, loserTask);

  const cancelled = run([
    'finish', '--state-root', stateRoot, '--task-id', loserTask,
    '--status', 'cancelled', '--knowledge-decision', 'none'
  ]);
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(JSON.parse(run(['lease-show', '--cwd', repository]).stdout).status, 'available');
});

test('same stateRoot and taskId concurrent starts cannot delete the winning generation', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-worktree-task-generation-'));
  const stateRoot = path.join(directory, 'state');
  const registry = prepareRegistry(directory);
  const rootMain = prepareFormalRoot(stateRoot, registry, 'same-id-main');
  const rootLinked = prepareFormalRoot(stateRoot, registry, 'same-id-linked');
  const repository = prepareCheckedRepository(directory);
  const linked = path.join(directory, 'linked');
  git(repository, ['worktree', 'add', '-b', 'same-id-linked', linked]);
  const taskId = 'task-worktree-same-generation';
  const startArgs = (cwd, rootTaskId) => [
    'start', '--state-root', stateRoot, '--scope-registry', registry,
    '--cwd', cwd, '--task-id', taskId, '--root-task-id', rootTaskId,
    '--intent', '验证相同 TaskRun ID 的启动代际隔离'
  ];

  const starts = await Promise.all([
    runAsync(startArgs(repository, rootMain)),
    runAsync(startArgs(linked, rootLinked))
  ]);
  assert.equal(starts.filter((result) => result.status === 0).length, 1);
  assert.equal(starts.filter((result) => result.status === 1).length, 1);
  const winnerIndex = starts.findIndex((result) => result.status === 0);
  const winnerRoot = winnerIndex === 0 ? rootMain : rootLinked;
  const loserRoot = winnerIndex === 0 ? rootLinked : rootMain;
  const winnerRepository = winnerIndex === 0 ? repository : linked;
  const loserRepository = winnerIndex === 0 ? linked : repository;
  const winnerTask = JSON.parse(starts[winnerIndex].stdout).task;
  assert.equal(winnerTask.rootTaskId, winnerRoot);
  assert.equal(fs.existsSync(path.join(stateRoot, 'task-runs', taskId + '.json')), true);
  assert.equal(fs.existsSync(path.join(stateRoot, 'task-run-events', taskId, '000001.json')), true);

  const winnerRootView = JSON.parse(run([
    'root-show', '--state-root', stateRoot, '--root-task-id', winnerRoot
  ]).stdout).rootTask;
  const loserRootView = JSON.parse(run([
    'root-show', '--state-root', stateRoot, '--root-task-id', loserRoot
  ]).stdout).rootTask;
  assert.equal(winnerRootView.taskRunIds.includes(taskId), true);
  assert.equal(loserRootView.taskRunIds.includes(taskId), false);
  assert.equal(JSON.parse(run(['lease-show', '--cwd', winnerRepository]).stdout).lease.taskId, taskId);
  assert.equal(JSON.parse(run(['lease-show', '--cwd', loserRepository]).stdout).status, 'available');
  const loserLeasePaths = worktreeLeasePaths(resolveWorktreeIdentity(
    loserRepository,
    { verifyFilesystem: false }
  ));
  const loserHistoryIds = fs.readdirSync(loserLeasePaths.historyDirectory);
  assert.equal(loserHistoryIds.length, 1);
  const loserOwner = JSON.parse(fs.readFileSync(path.join(
    loserLeasePaths.historyDirectory,
    loserHistoryIds[0],
    'owner.json'
  ), 'utf8'));
  const loserRelease = JSON.parse(fs.readFileSync(path.join(
    loserLeasePaths.releaseRecordsDirectory,
    loserHistoryIds[0] + '.json'
  ), 'utf8'));
  assert.equal(loserOwner.taskId, taskId);
  assert.equal(loserOwner.rootTaskId, loserRoot);
  assert.equal(loserRelease.ownerRecordHash, loserOwner.recordHash);
  assert.equal(loserRelease.reason, 'start-rollback');
  assert.equal(loserRelease.evidenceReference, 'lifecycle:start-rollback');

  const gated = run([
    'gate', '--state-root', stateRoot, '--task-id', taskId,
    '--gate-file', writeProceedGate(directory, 'same-generation')
  ]);
  assert.equal(gated.status, 0, gated.stderr);
  const cancelled = run([
    'finish', '--state-root', stateRoot, '--task-id', taskId,
    '--status', 'cancelled', '--knowledge-decision', 'none'
  ]);
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(JSON.parse(run(['lease-show', '--cwd', winnerRepository]).stdout).status, 'available');
  assert.equal(JSON.parse(run(['lease-show', '--cwd', loserRepository]).stdout).status, 'available');
});
