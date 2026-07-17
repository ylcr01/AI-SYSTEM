import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decideRequest,
  listRequests,
  readRequest,
  receiveRequest,
  recoverRequestIntake
} from '../40-脚本/lib/request-intake.mjs';
import {
  acquireRequestIntakeLock,
  releaseRequestIntakeLock
} from '../40-脚本/lib/request-intake-lock.mjs';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';
import {
  createRootTask,
  freezeExecutableBaseline,
  removeNewRootTask
} from '../40-脚本/lib/root-task.mjs';

function run(args) {
  return spawnSync(process.execPath, [path.join(SYSTEM_ROOT, '40-脚本', 'task-lifecycle.mjs'), ...args], {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
}

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function receiveArgs(stateRoot, registry, requestId, content, source = 'codex:thread-test') {
  return [
    'request-receive', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', requestId, '--intent', content, '--source-ref', source,
    '--content-hash', hash(content)
  ];
}

function receive(stateRoot, registry, requestId, content, source = 'codex:thread-test') {
  return run(receiveArgs(stateRoot, registry, requestId, content, source));
}

function runAsync(args) {
  let child;
  const promise = new Promise((resolve, reject) => {
    child = spawn(
      process.execPath,
      [path.join(SYSTEM_ROOT, '40-脚本', 'task-lifecycle.mjs'), ...args],
      { cwd: SYSTEM_ROOT, windowsHide: true }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('异步 lifecycle 测试超时'));
    }, 20000);
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('close', (status, signal) => {
      clearTimeout(timeout);
      resolve({ status, signal, stdout, stderr });
    });
  });
  promise.child = child;
  return promise;
}

function shortDelay() {
  return new Promise((resolve) => setTimeout(resolve, 200));
}

function crashAtPublication(options, publicationPath) {
  const moduleUrl = new URL('../40-脚本/lib/request-intake.mjs', import.meta.url).href;
  const script = `
import fs from 'node:fs';
import path from 'node:path';
const originalLink = fs.linkSync;
const originalRename = fs.renameSync;
fs.linkSync = (source, destination) => {
  if (path.resolve(destination) === path.resolve(${JSON.stringify(publicationPath)})) {
    process.exit(86);
  }
  return originalLink(source, destination);
};
fs.renameSync = (source, destination) => {
  if (path.resolve(destination) === path.resolve(${JSON.stringify(publicationPath)})) {
    process.exit(86);
  }
  return originalRename(source, destination);
};
const { receiveRequest } = await import(${JSON.stringify(moduleUrl)});
receiveRequest({
  stateRoot: ${JSON.stringify(options.stateRoot)},
  serviceScopeRegistry: ${JSON.stringify(options.registry)},
  requestId: ${JSON.stringify(options.requestId)},
  rootTaskId: ${JSON.stringify(options.rootTaskId)},
  summary: ${JSON.stringify(options.summary)},
  sourceReference: ${JSON.stringify(options.sourceReference)},
  contentHash: ${JSON.stringify(hash(options.summary))}
});
`;
  return spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
}

function crashAfterRootCreation(options) {
  return crashAtPublication(options, path.join(
    options.stateRoot,
    'request-events',
    options.requestId
  ));
}

function approveScope(directory, registry) {
  const stateRoot = path.join(directory, 'approval-state');
  const taskId = 'task-request-scope-approval';
  assert.equal(run([
    'legacy-start', '--compatibility-reason', 'test', '--state-root', stateRoot,
    '--cwd', SYSTEM_ROOT, '--task-id', taskId,
    '--intent', '批准请求入池测试范围', '--system-area', 'metrics'
  ]).status, 0);
  const gateFile = path.join(directory, 'scope-gate.json');
  fs.writeFileSync(gateFile, JSON.stringify({
    context: {
      goal: '激活请求入池测试范围',
      scope: ['临时测试注册表'],
      behaviorChanges: ['改变测试服务范围'],
      targetFiles: [registry]
    },
    signals: [{ code: 'scope', kind: 'high-risk', source: 'user', evidenceRef: '测试批准' }],
    assumptions: [],
    questions: [{
      id: 'approve',
      question: '是否激活？',
      recommendation: '批准',
      impact: '只影响临时测试'
    }]
  }));
  const gated = run(['gate', '--state-root', stateRoot, '--task-id', taskId, '--gate-file', gateFile]);
  assert.equal(gated.status, 0, gated.stderr);
  const decisionContextHash = JSON.parse(gated.stdout).task.decisionGate.decisionContextHash;
  assert.equal(run([
    'confirm', '--state-root', stateRoot, '--task-id', taskId,
    '--decision-context-hash', decisionContextHash, '--decision', 'approve'
  ]).status, 0);
  return { stateRoot, taskId, decisionContextHash };
}

function activateTestScope(directory, registry) {
  const scopeFile = path.join(directory, 'scope.json');
  fs.writeFileSync(scopeFile, JSON.stringify({
    schemaVersion: 1,
    version: 'scope-v1',
    summary: '请求入池测试范围',
    defaultDecision: 'requires-review',
    rules: [
      { id: 'code', decision: 'in-scope', description: '经过验证的代码交付' },
      { id: 'production', decision: 'out-of-scope', description: '未授权生产写入' }
    ]
  }));
  assert.equal(run(['scope-publish', '--scope-registry', registry, '--scope-file', scopeFile]).status, 0);
  const approval = approveScope(directory, registry);
  const activated = run([
    'scope-activate', '--scope-registry', registry, '--scope-version', 'scope-v1',
    '--state-root', approval.stateRoot, '--task-id', approval.taskId,
    '--decision-context-hash', approval.decisionContextHash
  ]);
  assert.equal(activated.status, 0, activated.stderr);
}

test('request intake keeps exact duplicates and immutable legacy decisions', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-intake-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const first = receive(stateRoot, registry, 'request-first', '交付一个经过验证的功能');
  assert.equal(first.status, 0, first.stderr);
  const firstRequest = JSON.parse(first.stdout).request;
  assert.equal(firstRequest.deduplication.status, 'unique');
  assert.equal(firstRequest.serviceScopeVersion, 'legacy/unavailable');
  assert.equal(firstRequest.status, 'pending');

  const duplicate = receive(stateRoot, registry, 'request-duplicate', '交付一个经过验证的功能');
  assert.equal(duplicate.status, 0, duplicate.stderr);
  const duplicateRequest = JSON.parse(duplicate.stdout).request;
  assert.equal(duplicateRequest.deduplication.status, 'duplicate');
  assert.equal(duplicateRequest.rootTaskId, firstRequest.rootTaskId);
  assert.equal(duplicateRequest.decision.decision, 'rejected');
  assert.equal(fs.readdirSync(path.join(stateRoot, 'root-tasks')).length, 1);

  const different = receive(stateRoot, registry, 'request-different', '交付另一个经过验证的功能');
  assert.equal(different.status, 0, different.stderr);
  assert.notEqual(JSON.parse(different.stdout).request.rootTaskId, firstRequest.rootTaskId);
  assert.equal(fs.readdirSync(path.join(stateRoot, 'root-tasks')).length, 2);

  const unresolvedAcceptance = run([
    'request-decide', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', 'request-first', '--decision', 'accepted',
    '--scope-decision', 'requires-review', '--evidence-ref', 'user:accepted'
  ]);
  assert.equal(unresolvedAcceptance.status, 1);
  assert.match(unresolvedAcceptance.stderr, /必须明确判定为 in-scope/);
  const decided = run([
    'request-decide', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', 'request-first', '--decision', 'rejected',
    '--scope-decision', 'requires-review', '--evidence-ref', 'user:rejected'
  ]);
  assert.equal(decided.status, 0, decided.stderr);
  assert.equal(JSON.parse(decided.stdout).request.status, 'rejected');
  const repeated = run([
    'request-decide', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', 'request-first', '--decision', 'rejected',
    '--scope-decision', 'requires-review', '--evidence-ref', 'user:rejected'
  ]);
  assert.equal(JSON.parse(repeated.stdout).idempotent, true);
  const reset = run([
    'request-decide', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', 'request-first', '--decision', 'rejected',
    '--scope-decision', 'requires-review', '--evidence-ref', 'user:changed'
  ]);
  assert.equal(reset.status, 1);
  assert.match(reset.stderr, /不能重置/);
});

test('request intake binds active scope and validates rule evidence', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-scope-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  activateTestScope(directory, registry);

  const received = receive(stateRoot, registry, 'request-active', '实现本地功能');
  assert.equal(received.status, 0, received.stderr);
  const request = JSON.parse(received.stdout).request;
  assert.equal(request.serviceScopeVersion, 'scope-v1');
  assert.match(request.serviceScopeContractHash, /^[a-f0-9]{64}$/);
  const root = run(['root-show', '--state-root', stateRoot, '--root-task-id', request.rootTaskId]);
  assert.equal(JSON.parse(root.stdout).rootTask.versions.serviceScopeVersion, 'scope-v1');

  const invalidRule = run([
    'request-decide', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', 'request-active', '--decision', 'accepted',
    '--scope-decision', 'in-scope', '--scope-rule-id', 'production',
    '--evidence-ref', 'scope:wrong-rule'
  ]);
  assert.equal(invalidRule.status, 1);
  assert.match(invalidRule.stderr, /规则证据不一致/);
  const accepted = run([
    'request-decide', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', 'request-active', '--decision', 'accepted',
    '--scope-decision', 'in-scope', '--scope-rule-id', 'code',
    '--evidence-ref', 'scope:code'
  ]);
  assert.equal(accepted.status, 0, accepted.stderr);

  const outside = receive(stateRoot, registry, 'request-outside', '执行未授权生产写入');
  assert.equal(outside.status, 0, outside.stderr);
  const outsideAccepted = run([
    'request-decide', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', 'request-outside', '--decision', 'accepted',
    '--scope-decision', 'out-of-scope', '--scope-rule-id', 'production',
    '--evidence-ref', 'scope:production'
  ]);
  assert.equal(outsideAccepted.status, 1);
  assert.match(outsideAccepted.stderr, /必须明确判定为 in-scope/);
  assert.equal(run([
    'request-decide', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', 'request-outside', '--decision', 'rejected',
    '--scope-decision', 'out-of-scope', '--scope-rule-id', 'production',
    '--evidence-ref', 'scope:production'
  ]).status, 0);

  const requestFile = path.join(stateRoot, 'request-intake', 'request-outside.json');
  const raw = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
  raw.events[0].data.summary = '覆盖历史摘要';
  fs.writeFileSync(requestFile, JSON.stringify(raw, null, 2));
  const projected = run(['request-show', '--state-root', stateRoot, '--request-id', 'request-outside']);
  assert.equal(projected.status, 0, projected.stderr);
  assert.equal(JSON.parse(projected.stdout).request.summary, '执行未授权生产写入');

  const eventFile = path.join(stateRoot, 'request-events', 'request-outside', '000001.json');
  const event = JSON.parse(fs.readFileSync(eventFile, 'utf8'));
  event.data.summary = '覆盖权威事件';
  fs.writeFileSync(eventFile, JSON.stringify(event, null, 2));
  const tampered = run(['request-show', '--state-root', stateRoot, '--request-id', 'request-outside']);
  assert.equal(tampered.status, 1);
  assert.match(tampered.stderr, /事件链校验失败/);
});

test('concurrent exact receives create one unique Request and one RootTask', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-concurrent-receive-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const lock = acquireRequestIntakeLock({ stateRoot });
  const first = runAsync(receiveArgs(
    stateRoot,
    registry,
    'request-concurrent-first',
    '并发接收同一个真实目标'
  ));
  const second = runAsync(receiveArgs(
    stateRoot,
    registry,
    'request-concurrent-second',
    '并发接收同一个真实目标'
  ));
  try {
    await shortDelay();
    assert.equal(first.child.exitCode, null);
    assert.equal(second.child.exitCode, null);
  } finally {
    const originalRename = fs.renameSync;
    let injectedRetireEperm = false;
    fs.renameSync = (source, destination) => {
      if (!injectedRetireEperm && path.resolve(source) === path.resolve(lock.filePath)) {
        injectedRetireEperm = true;
        const error = new Error('injected transient Windows lock retirement failure');
        error.code = 'EPERM';
        throw error;
      }
      return originalRename(source, destination);
    };
    try {
      releaseRequestIntakeLock(lock);
    } finally {
      fs.renameSync = originalRename;
    }
    assert.equal(injectedRetireEperm, true);
  }
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map((result) => result.status), [0, 0], results.map((item) => item.stderr).join('\n'));
  const requests = results.map((result) => JSON.parse(result.stdout).request);
  assert.deepEqual(
    requests.map((request) => request.deduplication.status).sort(),
    ['duplicate', 'unique']
  );
  const unique = requests.find((request) => request.deduplication.status === 'unique');
  const duplicate = requests.find((request) => request.deduplication.status === 'duplicate');
  assert.ok(unique.receivedAt <= duplicate.receivedAt);
  assert.equal(new Set(requests.map((request) => request.rootTaskId)).size, 1);
  assert.equal(fs.readdirSync(path.join(stateRoot, 'root-tasks')).length, 1);
  assert.equal(fs.readdirSync(path.join(stateRoot, 'request-events')).length, 2);
});

test('duplicate publication holds the canonical RootTask lock', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-duplicate-root-lock-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const rootTaskId = 'root-request-duplicate-root-lock';
  const content = '重复 Request 必须锁定 canonical RootTask';
  receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId: 'request-duplicate-root-lock-canonical',
    rootTaskId,
    summary: content,
    sourceReference: 'codex:duplicate-root-lock',
    contentHash: hash(content)
  });
  const createdEvent = JSON.parse(fs.readFileSync(path.join(
    stateRoot,
    'root-tasks',
    rootTaskId,
    '000001.json'
  ), 'utf8'));
  const duplicateRequestId = 'request-duplicate-root-lock-candidate';
  const duplicateEventDirectory = path.join(stateRoot, 'request-events', duplicateRequestId);
  const originalRename = fs.renameSync;
  let contested = false;
  try {
    fs.renameSync = (source, destination) => {
      if (!contested && path.resolve(destination) === path.resolve(duplicateEventDirectory)) {
        contested = true;
        assert.throws(() => removeNewRootTask({
          stateRoot,
          rootTaskId,
          expectedCreatedEventHash: createdEvent.eventHash,
          rootTaskLockTimeoutMs: 0
        }), /等待锁超时/);
      }
      return originalRename(source, destination);
    };
    const duplicate = receiveRequest({
      stateRoot,
      serviceScopeRegistry: registry,
      requestId: duplicateRequestId,
      summary: content,
      sourceReference: 'codex:duplicate-root-lock',
      contentHash: hash(content)
    });
    assert.equal(duplicate.request.deduplication.status, 'duplicate');
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(contested, true);
  assert.equal(fs.existsSync(path.join(stateRoot, 'root-tasks', rootTaskId)), true);
});

test('duplicate rejects a same-binding replacement of its canonical RootTask generation', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-replaced-root-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const rootTaskId = 'root-request-replaced-root';
  const canonicalRequestId = 'request-replaced-root-canonical';
  const content = '重复 Request 校验 canonical RootTask 身份';
  receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId: canonicalRequestId,
    rootTaskId,
    summary: content,
    sourceReference: 'codex:replaced-root',
    contentHash: hash(content)
  });
  const createdEvent = JSON.parse(fs.readFileSync(path.join(
    stateRoot,
    'root-tasks',
    rootTaskId,
    '000001.json'
  ), 'utf8'));
  removeNewRootTask({
    stateRoot,
    rootTaskId,
    expectedCreatedEventHash: createdEvent.eventHash
  });
  createRootTask({
    stateRoot,
    rootTaskId,
    summary: content,
    sourceReference: 'request:' + canonicalRequestId,
    contentHash: hash(content)
  });

  assert.throws(() => receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId: 'request-replaced-root-candidate',
    summary: content,
    sourceReference: 'codex:replaced-root',
    contentHash: hash(content)
  }), /canonical Request 与 RootTask 身份不一致/);
  assert.equal(fs.existsSync(path.join(
    stateRoot,
    'request-events',
    'request-replaced-root-candidate'
  )), false);
  const recovered = recoverRequestIntake({ stateRoot });
  assert.equal(recovered.scanned, 0);
  assert.equal(fs.existsSync(path.join(
    stateRoot,
    'request-transaction-active',
    'request-replaced-root-candidate.json'
  )), false);
  const terminal = JSON.parse(fs.readFileSync(path.join(
    stateRoot,
    'request-transactions',
    'request-replaced-root-candidate',
    '000002.json'
  ), 'utf8'));
  assert.equal(terminal.eventType, 'request-receipt.aborted');
  assert.equal(terminal.data.reasonCode, 'synchronous-failure');
});

test('new-protocol canonical Request never falls back to legacy generation adoption', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-missing-generation-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const canonicalRequestId = 'request-missing-generation-canonical';
  const content = '新协议 Request 缺少代际事务时失败关闭';
  const canonical = receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId: canonicalRequestId,
    rootTaskId: 'root-request-missing-generation',
    summary: content,
    sourceReference: 'codex:missing-generation',
    contentHash: hash(content)
  });
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(
      stateRoot,
      'request-events',
      canonicalRequestId,
      '000001.json'
    ), 'utf8')).data.rootGenerationProtocol,
    'transaction-terminal-v1'
  );
  fs.rmSync(path.join(stateRoot, 'request-transactions', canonicalRequestId), {
    recursive: true
  });

  assert.throws(() => receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId: 'request-missing-generation-duplicate',
    summary: content,
    sourceReference: 'codex:missing-generation',
    contentHash: hash(content)
  }), /RootTask 创建代际事务缺失/);
  assert.equal(canonical.request.deduplication.status, 'unique');
  assert.equal(fs.existsSync(path.join(
    stateRoot,
    'request-root-bindings',
    canonicalRequestId + '.json'
  )), false);
});

test('incomplete duplicate recovery rejects a same-binding canonical RootTask replacement', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-recovery-root-aba-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const rootTaskId = 'root-request-recovery-root-aba';
  const canonicalRequestId = 'request-recovery-root-aba-canonical';
  const duplicateRequestId = 'request-recovery-root-aba-duplicate';
  const content = '恢复中的 duplicate 拒绝 canonical RootTask ABA';
  receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId: canonicalRequestId,
    rootTaskId,
    summary: content,
    sourceReference: 'codex:recovery-root-aba',
    contentHash: hash(content)
  });
  const originalCreated = JSON.parse(fs.readFileSync(path.join(
    stateRoot,
    'root-tasks',
    rootTaskId,
    '000001.json'
  ), 'utf8'));
  const crashed = crashAfterRootCreation({
    stateRoot,
    registry,
    requestId: duplicateRequestId,
    rootTaskId,
    summary: content,
    sourceReference: 'codex:recovery-root-aba'
  });
  assert.equal(crashed.status, 86, crashed.stderr);
  removeNewRootTask({
    stateRoot,
    rootTaskId,
    expectedCreatedEventHash: originalCreated.eventHash
  });
  createRootTask({
    stateRoot,
    rootTaskId,
    summary: content,
    sourceReference: 'request:' + canonicalRequestId,
    contentHash: hash(content)
  });

  assert.throws(() => recoverRequestIntake({ stateRoot }), /canonical Request 与 RootTask 身份不一致/);
  assert.equal(fs.existsSync(path.join(
    stateRoot,
    'request-transaction-active',
    duplicateRequestId + '.json'
  )), true);
  assert.equal(fs.existsSync(path.join(stateRoot, 'request-events', duplicateRequestId)), false);
});

test('committed duplicate cleanup holds the canonical RootTask lock', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-committed-root-lock-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const rootTaskId = 'root-request-committed-root-lock';
  const canonicalRequestId = 'request-committed-root-lock-canonical';
  const duplicateRequestId = 'request-committed-root-lock-duplicate';
  const content = '清理 committed active 时保持 canonical RootTask 锁';
  receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId: canonicalRequestId,
    rootTaskId,
    summary: content,
    sourceReference: 'codex:committed-root-lock',
    contentHash: hash(content)
  });
  receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId: duplicateRequestId,
    summary: content,
    sourceReference: 'codex:committed-root-lock',
    contentHash: hash(content)
  });
  const createdEvent = JSON.parse(fs.readFileSync(path.join(
    stateRoot,
    'root-tasks',
    rootTaskId,
    '000001.json'
  ), 'utf8'));
  const activeDirectory = path.join(stateRoot, 'request-transaction-active');
  const activePath = path.join(activeDirectory, duplicateRequestId + '.json');
  fs.mkdirSync(activeDirectory, { recursive: true });
  fs.copyFileSync(path.join(
    stateRoot,
    'request-transactions',
    duplicateRequestId,
    '000001.json'
  ), activePath, fs.constants.COPYFILE_EXCL);

  const originalRemove = fs.rmSync;
  let contested = false;
  try {
    fs.rmSync = (target, ...args) => {
      if (!contested && path.resolve(target) === path.resolve(activePath)) {
        contested = true;
        assert.throws(() => removeNewRootTask({
          stateRoot,
          rootTaskId,
          expectedCreatedEventHash: createdEvent.eventHash,
          rootTaskLockTimeoutMs: 0
        }), /等待锁超时/);
      }
      return originalRemove(target, ...args);
    };
    const recovered = recoverRequestIntake({ stateRoot });
    assert.equal(recovered.cleaned, 1);
  } finally {
    fs.rmSync = originalRemove;
  }
  assert.equal(contested, true);
  assert.equal(fs.existsSync(activePath), false);
  assert.equal(fs.existsSync(path.join(stateRoot, 'root-tasks', rootTaskId)), true);
});

test('committed duplicate recovery rejects a same-binding canonical RootTask replacement', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-committed-root-aba-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const rootTaskId = 'root-request-committed-root-aba';
  const canonicalRequestId = 'request-committed-root-aba-canonical';
  const duplicateRequestId = 'request-committed-root-aba-duplicate';
  const content = 'committed duplicate 拒绝 canonical RootTask ABA';
  receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId: canonicalRequestId,
    rootTaskId,
    summary: content,
    sourceReference: 'codex:committed-root-aba',
    contentHash: hash(content)
  });
  receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId: duplicateRequestId,
    summary: content,
    sourceReference: 'codex:committed-root-aba',
    contentHash: hash(content)
  });
  const originalCreated = JSON.parse(fs.readFileSync(path.join(
    stateRoot,
    'root-tasks',
    rootTaskId,
    '000001.json'
  ), 'utf8'));
  const activeDirectory = path.join(stateRoot, 'request-transaction-active');
  const activePath = path.join(activeDirectory, duplicateRequestId + '.json');
  fs.mkdirSync(activeDirectory, { recursive: true });
  fs.copyFileSync(path.join(
    stateRoot,
    'request-transactions',
    duplicateRequestId,
    '000001.json'
  ), activePath, fs.constants.COPYFILE_EXCL);
  removeNewRootTask({
    stateRoot,
    rootTaskId,
    expectedCreatedEventHash: originalCreated.eventHash
  });
  createRootTask({
    stateRoot,
    rootTaskId,
    summary: content,
    sourceReference: 'request:' + canonicalRequestId,
    contentHash: hash(content)
  });

  assert.throws(() => recoverRequestIntake({ stateRoot }), /canonical Request 与 RootTask 身份不一致/);
  assert.equal(fs.existsSync(activePath), true);
});

test('committed unique recovery rejects a same-binding RootTask replacement', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-committed-unique-aba-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const rootTaskId = 'root-request-committed-unique-aba';
  const requestId = 'request-committed-unique-aba';
  const content = 'committed unique 拒绝 RootTask ABA';
  receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId,
    rootTaskId,
    summary: content,
    sourceReference: 'codex:committed-unique-aba',
    contentHash: hash(content)
  });
  const originalCreated = JSON.parse(fs.readFileSync(path.join(
    stateRoot,
    'root-tasks',
    rootTaskId,
    '000001.json'
  ), 'utf8'));
  const activeDirectory = path.join(stateRoot, 'request-transaction-active');
  const activePath = path.join(activeDirectory, requestId + '.json');
  fs.mkdirSync(activeDirectory, { recursive: true });
  fs.copyFileSync(path.join(
    stateRoot,
    'request-transactions',
    requestId,
    '000001.json'
  ), activePath, fs.constants.COPYFILE_EXCL);
  removeNewRootTask({
    stateRoot,
    rootTaskId,
    expectedCreatedEventHash: originalCreated.eventHash
  });
  createRootTask({
    stateRoot,
    rootTaskId,
    summary: content,
    sourceReference: 'request:' + requestId,
    contentHash: hash(content)
  });

  assert.throws(
    () => recoverRequestIntake({ stateRoot }),
    /committed 终态与 RootTask 创建代际不一致/
  );
  assert.equal(fs.existsSync(activePath), true);
});

test('concurrent conflicting decisions preserve the first immutable event', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-concurrent-decision-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  assert.equal(receive(
    stateRoot,
    registry,
    'request-decision-race',
    '并发决定同一个请求'
  ).status, 0);
  const lock = acquireRequestIntakeLock({ stateRoot });
  const first = runAsync([
    'request-decide', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', 'request-decision-race', '--decision', 'rejected',
    '--scope-decision', 'requires-review', '--evidence-ref', 'user:race-first'
  ]);
  const second = runAsync([
    'request-decide', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', 'request-decision-race', '--decision', 'rejected',
    '--scope-decision', 'requires-review', '--evidence-ref', 'user:race-second'
  ]);
  try {
    await shortDelay();
    assert.equal(first.child.exitCode, null);
    assert.equal(second.child.exitCode, null);
  } finally {
    releaseRequestIntakeLock(lock);
  }
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map((result) => result.status).sort(), [0, 1]);
  const request = readRequest({ stateRoot, requestId: 'request-decision-race' }).request;
  assert.ok(['user:race-first', 'user:race-second'].includes(request.decision.evidenceReference));
  assert.equal(request.eventCount, 2);
  assert.equal(
    fs.readdirSync(path.join(stateRoot, 'request-events', 'request-decision-race')).length,
    2
  );
  assert.match(results.find((result) => result.status === 1).stderr, /不能重置/);
});

test('legacy Request view migrates without changing existing event evidence', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-legacy-migration-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  assert.equal(receive(
    stateRoot,
    registry,
    'request-legacy-migration',
    '迁移旧 Request 记录'
  ).status, 0);
  const viewFile = path.join(stateRoot, 'request-intake', 'request-legacy-migration.json');
  const legacy = JSON.parse(fs.readFileSync(viewFile, 'utf8'));
  delete legacy.events[0].data.rootGenerationProtocol;
  const { eventHash: ignoredEventHash, ...legacyUnsignedEvent } = legacy.events[0];
  legacy.events[0].eventHash = hash(JSON.stringify(legacyUnsignedEvent));
  fs.writeFileSync(viewFile, JSON.stringify(legacy, null, 2) + '\n');
  fs.rmSync(path.join(stateRoot, 'request-events', 'request-legacy-migration'), {
    recursive: true
  });
  fs.rmSync(path.join(stateRoot, 'request-transactions', 'request-legacy-migration'), {
    recursive: true
  });

  const decided = run([
    'request-decide', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', 'request-legacy-migration', '--decision', 'rejected',
    '--scope-decision', 'requires-review', '--evidence-ref', 'user:legacy-migrated'
  ]);
  assert.equal(decided.status, 0, decided.stderr);
  const migratedEvents = fs.readdirSync(
    path.join(stateRoot, 'request-events', 'request-legacy-migration')
  ).sort();
  assert.deepEqual(migratedEvents, ['000001.json', '000002.json']);
  const firstEvent = JSON.parse(fs.readFileSync(path.join(
    stateRoot,
    'request-events',
    'request-legacy-migration',
    '000001.json'
  ), 'utf8'));
  assert.deepEqual(firstEvent, legacy.events[0]);
  assert.equal(JSON.parse(fs.readFileSync(viewFile, 'utf8')).events.length, 2);
  const duplicate = receive(
    stateRoot,
    registry,
    'request-legacy-migration-duplicate',
    '迁移旧 Request 记录'
  );
  assert.equal(duplicate.status, 0, duplicate.stderr);
  assert.equal(JSON.parse(duplicate.stdout).request.deduplication.status, 'duplicate');
  const adoptedBinding = JSON.parse(fs.readFileSync(path.join(
    stateRoot,
    'request-root-bindings',
    'request-legacy-migration.json'
  ), 'utf8'));
  const rootCreated = JSON.parse(fs.readFileSync(path.join(
    stateRoot,
    'root-tasks',
    JSON.parse(duplicate.stdout).request.rootTaskId,
    '000001.json'
  ), 'utf8'));
  assert.equal(adoptedBinding.eventType, 'request-root.legacy-adopted');
  assert.equal(adoptedBinding.rootCreatedEventHash, rootCreated.eventHash);
  removeNewRootTask({
    stateRoot,
    rootTaskId: rootCreated.rootTaskId,
    expectedCreatedEventHash: rootCreated.eventHash
  });
  createRootTask({
    stateRoot,
    rootTaskId: rootCreated.rootTaskId,
    summary: '迁移旧 Request 记录',
    sourceReference: 'request:request-legacy-migration',
    contentHash: hash('迁移旧 Request 记录')
  });
  const replacedLegacyDuplicate = receive(
    stateRoot,
    registry,
    'request-legacy-migration-replaced-duplicate',
    '迁移旧 Request 记录'
  );
  assert.equal(replacedLegacyDuplicate.status, 1);
  assert.match(replacedLegacyDuplicate.stderr, /legacy Request 的 RootTask 代际已经变化/);
});

test('first Request event directory becomes visible only with a complete event', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-first-visible-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const requestId = 'request-first-visible';
  const eventDirectory = path.join(stateRoot, 'request-events', requestId);
  const originalRename = fs.renameSync;
  let inspected = false;
  try {
    fs.renameSync = (source, destination) => {
      if (!inspected && path.resolve(destination) === path.resolve(eventDirectory)) {
        inspected = true;
        assert.equal(
          listRequests({ stateRoot }).requests.some((request) => request.requestId === requestId),
          false
        );
      }
      return originalRename(source, destination);
    };
    receiveRequest({
      stateRoot,
      serviceScopeRegistry: registry,
      requestId,
      summary: '首事件目录完整可见',
      sourceReference: 'codex:first-visible',
      contentHash: hash('首事件目录完整可见')
    });
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(inspected, true);
  assert.equal(readRequest({ stateRoot, requestId }).request.eventCount, 1);
});

test('Request event publication never replaces an occupied sequence', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-no-replace-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId: 'request-no-replace',
    summary: '验证 Request 不覆盖发布',
    sourceReference: 'codex:no-replace',
    contentHash: hash('验证 Request 不覆盖发布')
  });
  const eventPath = path.join(stateRoot, 'request-events', 'request-no-replace', '000002.json');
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
    assert.throws(() => decideRequest({
      stateRoot,
      serviceScopeRegistry: registry,
      requestId: 'request-no-replace',
      decision: 'rejected',
      scopeDecision: 'requires-review',
      scopeRuleId: null,
      evidenceReference: 'user:no-replace'
    }), /EEXIST|already exists/);
    assert.equal(injected, true);
    assert.equal(fs.readFileSync(eventPath, 'utf8'), 'occupied-sequence\n');
  } finally {
    fs.linkSync = originalLink;
    fs.rmSync(eventPath, { force: true });
  }
  assert.equal(readRequest({ stateRoot, requestId: 'request-no-replace' }).request.eventCount, 1);
  const pending = path.join(stateRoot, 'request-event-pending', 'request-no-replace');
  assert.deepEqual(fs.existsSync(pending) ? fs.readdirSync(pending) : [], []);
});

test('idempotent decision retry rebuilds a view after projection failure', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-view-retry-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const requestId = 'request-view-retry';
  receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId,
    summary: '决策 view 失败后幂等修复',
    sourceReference: 'codex:view-retry',
    contentHash: hash('决策 view 失败后幂等修复')
  });
  const viewPath = path.join(stateRoot, 'request-intake', requestId + '.json');
  const originalRename = fs.renameSync;
  let injected = false;
  try {
    fs.renameSync = (source, destination) => {
      if (!injected && path.resolve(destination) === path.resolve(viewPath)) {
        injected = true;
        const error = new Error('injected Request view failure');
        error.code = 'EXDEV';
        throw error;
      }
      return originalRename(source, destination);
    };
    assert.throws(() => decideRequest({
      stateRoot,
      serviceScopeRegistry: registry,
      requestId,
      decision: 'rejected',
      scopeDecision: 'requires-review',
      scopeRuleId: null,
      evidenceReference: 'user:view-retry'
    }), /injected Request view failure/);
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(injected, true);
  assert.equal(readRequest({ stateRoot, requestId }).request.eventCount, 2);
  assert.equal(JSON.parse(fs.readFileSync(viewPath, 'utf8')).events.length, 1);

  const retried = decideRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId,
    decision: 'rejected',
    scopeDecision: 'requires-review',
    scopeRuleId: null,
    evidenceReference: 'user:view-retry'
  });
  assert.equal(retried.idempotent, true);
  assert.equal(JSON.parse(fs.readFileSync(viewPath, 'utf8')).events.length, 2);
});

test('failed first Request publication rolls back only the new RootTask and records abort', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-first-publish-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const requestId = 'request-first-publication-failure';
  const rootTaskId = 'root-first-request-publication-failure';
  const eventDirectory = path.join(stateRoot, 'request-events', requestId);
  const originalRename = fs.renameSync;
  let injected = false;
  try {
    fs.renameSync = (source, destination) => {
      if (!injected && path.resolve(destination) === path.resolve(eventDirectory)) {
        injected = true;
        const error = new Error('injected Request publication failure');
        error.code = 'EXDEV';
        throw error;
      }
      return originalRename(source, destination);
    };
    assert.throws(() => receiveRequest({
      stateRoot,
      serviceScopeRegistry: registry,
      requestId,
      rootTaskId,
      summary: '首次 Request 发布失败',
      sourceReference: 'codex:first-request-failure',
      contentHash: hash('首次 Request 发布失败')
    }), /injected Request publication failure/);
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(injected, true);
  assert.equal(fs.existsSync(path.join(stateRoot, 'root-tasks', rootTaskId)), false);
  assert.equal(fs.existsSync(eventDirectory), false);
  assert.equal(fs.existsSync(path.join(stateRoot, 'request-transaction-active', requestId + '.json')), false);
  const transactionFiles = fs.readdirSync(path.join(stateRoot, 'request-transactions', requestId)).sort();
  assert.deepEqual(transactionFiles, ['000001.json', '000002.json']);
  const terminal = JSON.parse(fs.readFileSync(path.join(
    stateRoot,
    'request-transactions',
    requestId,
    '000002.json'
  ), 'utf8'));
  assert.equal(terminal.eventType, 'request-receipt.aborted');
  assert.equal(terminal.data.reasonCode, 'synchronous-rollback');

  const retried = receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId: 'request-first-publication-retry',
    rootTaskId: 'root-first-request-publication-retry',
    summary: '首次 Request 发布重试',
    sourceReference: 'codex:first-request-retry',
    contentHash: hash('首次 Request 发布重试')
  });
  assert.equal(retried.request.deduplication.status, 'unique');
});

test('a RootTask published before a transient read failure remains recoverable', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-root-read-failure-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const requestId = 'request-root-read-failure';
  const rootTaskId = 'root-request-read-failure';
  const rootEventPath = path.join(stateRoot, 'root-tasks', rootTaskId, '000001.json');
  const originalRead = fs.readFileSync;
  let injected = false;
  try {
    fs.readFileSync = (filePath, ...args) => {
      if (!injected
        && path.resolve(filePath) === path.resolve(rootEventPath)
        && fs.existsSync(rootEventPath)) {
        injected = true;
        const error = new Error('injected RootTask read failure');
        error.code = 'EIO';
        throw error;
      }
      return originalRead(filePath, ...args);
    };
    assert.throws(() => receiveRequest({
      stateRoot,
      serviceScopeRegistry: registry,
      requestId,
      rootTaskId,
      summary: 'RootTask 发布后读取瞬时失败',
      sourceReference: 'codex:root-read-failure',
      contentHash: hash('RootTask 发布后读取瞬时失败')
    }), /injected RootTask read failure/);
  } finally {
    fs.readFileSync = originalRead;
  }
  assert.equal(injected, true);
  assert.equal(fs.existsSync(rootEventPath), true);
  assert.equal(fs.existsSync(path.join(stateRoot, 'request-events', requestId)), false);
  assert.equal(fs.existsSync(path.join(
    stateRoot,
    'request-transaction-active',
    requestId + '.json'
  )), true);
  assert.deepEqual(
    fs.readdirSync(path.join(stateRoot, 'request-transactions', requestId)).sort(),
    ['000001.json']
  );

  const recovered = recoverRequestIntake({ stateRoot });
  assert.equal(recovered.recovered, 1);
  assert.equal(readRequest({ stateRoot, requestId }).request.rootTaskId, rootTaskId);
});

test('pre-publication crashes recover active, transaction and RootTask boundaries', {
  concurrency: false
}, () => {
  for (const stage of ['active', 'transaction', 'root']) {
    const directory = fs.mkdtempSync(path.join(
      os.tmpdir(),
      'ai-rd-request-' + stage + '-empty-recovery-'
    ));
    const stateRoot = path.join(directory, 'state');
    const registry = path.join(directory, 'service-scopes.json');
    const requestId = 'request-' + stage + '-empty-recovery';
    const rootTaskId = 'root-request-' + stage + '-empty-recovery';
    const options = {
      stateRoot,
      registry,
      requestId,
      rootTaskId,
      summary: '恢复 ' + stage + ' 发布前空目录',
      sourceReference: 'codex:' + stage + '-empty-recovery'
    };
    const publicationPath = stage === 'active'
      ? path.join(stateRoot, 'request-transaction-active', requestId + '.json')
      : stage === 'transaction'
        ? path.join(stateRoot, 'request-transactions', requestId, '000001.json')
        : path.join(stateRoot, 'root-tasks', rootTaskId, '000001.json');
    const crashed = crashAtPublication(options, publicationPath);
    assert.equal(crashed.status, 86, crashed.stderr);
    assert.equal(fs.existsSync(publicationPath), false);

    const recovered = recoverRequestIntake({ stateRoot });
    if (stage === 'active') {
      assert.equal(recovered.scanned, 0);
      assert.equal(fs.existsSync(path.join(
        stateRoot,
        'request-transaction-active',
        requestId + '.json'
      )), false);
      assert.deepEqual(
        fs.existsSync(path.join(stateRoot, 'request-transactions'))
          ? fs.readdirSync(path.join(stateRoot, 'request-transactions'))
          : [],
        []
      );
      assert.deepEqual(
        fs.existsSync(path.join(stateRoot, 'root-tasks'))
          ? fs.readdirSync(path.join(stateRoot, 'root-tasks'))
          : [],
        []
      );
      const retried = receive(
        stateRoot,
        registry,
        requestId,
        options.summary,
        options.sourceReference
      );
      assert.equal(retried.status, 0, retried.stderr);
      assert.equal(JSON.parse(retried.stdout).request.deduplication.status, 'unique');
      continue;
    }
    assert.equal(recovered.scanned, 1);
    assert.equal(recovered.aborted, 1);
    assert.equal(fs.existsSync(path.join(
      stateRoot,
      'request-transaction-active',
      requestId + '.json'
    )), false);
    const terminal = JSON.parse(fs.readFileSync(path.join(
      stateRoot,
      'request-transactions',
      requestId,
      '000002.json'
    ), 'utf8'));
    assert.equal(terminal.eventType, 'request-receipt.aborted');
    assert.equal(terminal.data.reasonCode, 'no-authority-published');
    const transactionPending = path.join(
      stateRoot,
      'request-transaction-pending',
      requestId
    );
    assert.deepEqual(
      fs.existsSync(transactionPending) ? fs.readdirSync(transactionPending) : [],
      []
    );
    if (stage === 'root') {
      assert.equal(fs.existsSync(path.join(stateRoot, 'root-tasks', rootTaskId)), false);
      const rootPending = path.join(stateRoot, 'root-task-event-pending', rootTaskId);
      assert.deepEqual(fs.existsSync(rootPending) ? fs.readdirSync(rootPending) : [], []);
    }
  }
});

test('process crash after RootTask creation is recovered from the active transaction', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-crash-recovery-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const requestId = 'request-crash-recovery';
  const rootTaskId = 'root-request-crash-recovery';
  const crashed = crashAfterRootCreation({
    stateRoot,
    registry,
    requestId,
    rootTaskId,
    summary: '模拟 RootTask 创建后的进程崩溃',
    sourceReference: 'codex:request-crash'
  });
  assert.equal(crashed.status, 86, crashed.stderr);
  assert.equal(fs.existsSync(path.join(stateRoot, 'root-tasks', rootTaskId)), true);
  assert.equal(fs.existsSync(path.join(
    stateRoot,
    'request-events',
    requestId,
    '000001.json'
  )), false);
  assert.equal(fs.existsSync(path.join(
    stateRoot,
    'request-transaction-active',
    requestId + '.json'
  )), true);

  const recovered = recoverRequestIntake({ stateRoot });
  assert.equal(recovered.scanned, 1);
  assert.equal(recovered.recovered, 1);
  assert.equal(readRequest({ stateRoot, requestId }).request.rootTaskId, rootTaskId);
  assert.equal(fs.existsSync(path.join(
    stateRoot,
    'request-transaction-active',
    requestId + '.json'
  )), false);
  const pending = path.join(stateRoot, 'request-event-pending', requestId);
  assert.deepEqual(fs.existsSync(pending) ? fs.readdirSync(pending) : [], []);
  const terminal = JSON.parse(fs.readFileSync(path.join(
    stateRoot,
    'request-transactions',
    requestId,
    '000002.json'
  ), 'utf8'));
  assert.equal(terminal.eventType, 'request-receipt.committed');
});

test('committed terminal does not clear active after Request authority is lost', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-committed-loss-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const requestId = 'request-committed-loss';
  receiveRequest({
    stateRoot,
    serviceScopeRegistry: registry,
    requestId,
    rootTaskId: 'root-request-committed-loss',
    summary: '提交后 Request 权威丢失',
    sourceReference: 'codex:committed-loss',
    contentHash: hash('提交后 Request 权威丢失')
  });
  const transactionFirst = path.join(
    stateRoot,
    'request-transactions',
    requestId,
    '000001.json'
  );
  const activeDirectory = path.join(stateRoot, 'request-transaction-active');
  const activePath = path.join(activeDirectory, requestId + '.json');
  fs.mkdirSync(activeDirectory, { recursive: true });
  fs.copyFileSync(transactionFirst, activePath, fs.constants.COPYFILE_EXCL);
  fs.rmSync(path.join(stateRoot, 'request-events', requestId), { recursive: true });
  fs.rmSync(path.join(stateRoot, 'request-intake', requestId + '.json'));

  assert.throws(() => recoverRequestIntake({ stateRoot }), /已 committed 但 Request 权威事件缺失/);
  assert.equal(fs.existsSync(activePath), true);
});

test('recovery refuses to adopt a RootTask changed before Request publication', {
  concurrency: false
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-request-recovery-conflict-'));
  const stateRoot = path.join(directory, 'state');
  const registry = path.join(directory, 'service-scopes.json');
  const requestId = 'request-recovery-conflict';
  const rootTaskId = 'root-request-recovery-conflict';
  const crashed = crashAfterRootCreation({
    stateRoot,
    registry,
    requestId,
    rootTaskId,
    summary: '拒绝收养已变化的 RootTask',
    sourceReference: 'codex:request-recovery-conflict'
  });
  assert.equal(crashed.status, 86, crashed.stderr);
  freezeExecutableBaseline({
    stateRoot,
    rootTaskId,
    scopeHash: hash('recovery conflict scope'),
    acceptanceCriteriaHash: hash('recovery conflict acceptance'),
    budgetMs: 600000,
    budgetSource: 'user-agreed',
    evidenceReference: 'user:recovery-conflict'
  });

  assert.throws(() => recoverRequestIntake({ stateRoot }), /RootTask 已发生额外变更/);
  assert.equal(fs.existsSync(path.join(
    stateRoot,
    'request-events',
    requestId,
    '000001.json'
  )), false);
  assert.equal(fs.existsSync(path.join(
    stateRoot,
    'request-transaction-active',
    requestId + '.json'
  )), true);
});
