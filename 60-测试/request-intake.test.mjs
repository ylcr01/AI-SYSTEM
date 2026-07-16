import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';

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

function receive(stateRoot, registry, requestId, content, source = 'codex:thread-test') {
  return run([
    'request-receive', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', requestId, '--intent', content, '--source-ref', source,
    '--content-hash', hash(content)
  ]);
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
  const tampered = run(['request-show', '--state-root', stateRoot, '--request-id', 'request-outside']);
  assert.equal(tampered.status, 1);
  assert.match(tampered.stderr, /事件链校验失败/);
});
