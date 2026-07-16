import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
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

function prepareCleanRepository(directory) {
  const repository = path.join(directory, 'repository');
  fs.mkdirSync(repository);
  fs.writeFileSync(path.join(repository, 'README.md'), 'test repository\n');
  for (const args of [
    ['init'],
    ['config', 'user.email', 'codex@example.invalid'],
    ['config', 'user.name', 'Codex Test'],
    ['add', '.'],
    ['commit', '-m', 'test fixture']
  ]) {
    const result = spawnSync('git', ['-C', repository, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000
    });
    assert.equal(result.status, 0, result.stderr);
  }
  return repository;
}

function contract(version, summary = '处理个人和小团队的软件工程任务') {
  return {
    schemaVersion: 1,
    version,
    summary,
    defaultDecision: 'requires-review',
    rules: [
      {
        id: 'validated-code-delivery',
        decision: 'in-scope',
        description: '在授权范围内完成目标到经过自动检查的代码交付'
      },
      {
        id: 'unapproved-production-write',
        decision: 'out-of-scope',
        description: '没有具体授权的生产或外部系统写入'
      }
    ]
  };
}

function writeContract(directory, value) {
  const filePath = path.join(directory, value.version + '.json');
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
  return filePath;
}

function approveActivation(directory, registry) {
  const stateRoot = path.join(directory, 'state');
  const taskId = 'task-scope-approval';
  const started = run([
    'legacy-start', '--compatibility-reason', 'test', '--state-root', stateRoot,
    '--cwd', SYSTEM_ROOT,
    '--task-id', taskId, '--intent', '批准测试服务范围激活',
    '--system-area', 'metrics', '--task-type', 'service-scope-contract'
  ]);
  assert.equal(started.status, 0, started.stderr);
  const gateFile = path.join(directory, 'gate.json');
  fs.writeFileSync(gateFile, JSON.stringify({
    context: {
      goal: '激活测试服务范围',
      scope: ['测试注册表'],
      behaviorChanges: ['改变当前服务范围版本'],
      targetFiles: [registry]
    },
    signals: [{
      code: 'scope-activation',
      kind: 'high-risk',
      source: 'user',
      evidenceRef: '测试中的明确激活批准'
    }],
    assumptions: [],
    questions: [{
      id: 'approve-scope',
      question: '是否激活测试服务范围？',
      recommendation: '批准',
      impact: '只影响临时测试注册表'
    }]
  }));
  const gated = run(['gate', '--state-root', stateRoot, '--task-id', taskId, '--gate-file', gateFile]);
  assert.equal(gated.status, 0, gated.stderr);
  const decisionContextHash = JSON.parse(gated.stdout).task.decisionGate.decisionContextHash;
  const confirmed = run([
    'confirm', '--state-root', stateRoot, '--task-id', taskId,
    '--decision-context-hash', decisionContextHash, '--decision', 'approve'
  ]);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  return { stateRoot, taskId, decisionContextHash };
}

function activationArgs(registry, version, approval) {
  return [
    'scope-activate', '--scope-registry', registry, '--scope-version', version,
    '--state-root', approval.stateRoot, '--task-id', approval.taskId,
    '--decision-context-hash', approval.decisionContextHash
  ];
}

function metricActivationArgs(registry, approval) {
  return [
    'metrics-activate', '--scope-registry', registry,
    '--state-root', approval.stateRoot, '--task-id', approval.taskId,
    '--decision-context-hash', approval.decisionContextHash
  ];
}

function receiveArgs(stateRoot, registry, requestId, intent) {
  return [
    'request-receive', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', requestId, '--intent', intent, '--source-ref', 'codex:metric-binding-test',
    '--content-hash', crypto.createHash('sha256').update(intent).digest('hex')
  ];
}

test('service scope versions publish, activate and retain rollback history', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-service-scope-'));
  const registry = path.join(directory, 'service-scopes.json');
  const v1File = writeContract(directory, contract('scope-v1'));
  const publishV1 = run(['scope-publish', '--scope-registry', registry, '--scope-file', v1File]);
  assert.equal(publishV1.status, 0, publishV1.stderr);
  const published = JSON.parse(publishV1.stdout);
  assert.equal(published.serviceScope.activeVersion, null);
  assert.equal(published.serviceScope.versions.length, 1);
  assert.equal(published.serviceScope.eventCount, 1);

  const duplicate = run(['scope-publish', '--scope-registry', registry, '--scope-file', v1File]);
  assert.equal(duplicate.status, 0, duplicate.stderr);
  assert.equal(JSON.parse(duplicate.stdout).idempotent, true);

  const unapproved = run(['scope-activate', '--scope-registry', registry, '--scope-version', 'scope-v1']);
  assert.equal(unapproved.status, 1);
  assert.match(unapproved.stderr, /--task-id/);
  const approval = approveActivation(directory, registry);
  const wrongApproval = run(activationArgs(registry, 'scope-v1', {
    ...approval,
    decisionContextHash: '0'.repeat(64)
  }));
  assert.equal(wrongApproval.status, 1);
  assert.match(wrongApproval.stderr, /缺少匹配目标文件/);
  const activateV1 = run(activationArgs(registry, 'scope-v1', approval));
  assert.equal(activateV1.status, 0, activateV1.stderr);
  assert.equal(JSON.parse(activateV1.stdout).serviceScope.activeVersion, 'scope-v1');
  const repeatedActivation = run(activationArgs(registry, 'scope-v1', approval));
  assert.equal(JSON.parse(repeatedActivation.stdout).idempotent, true);

  const v2File = writeContract(directory, contract('scope-v2', '扩展后的服务范围'));
  assert.equal(run(['scope-publish', '--scope-registry', registry, '--scope-file', v2File]).status, 0);
  assert.equal(run(activationArgs(registry, 'scope-v2', approval)).status, 0);
  assert.equal(run(activationArgs(registry, 'scope-v1', approval)).status, 0);
  const shown = run(['scope-show', '--scope-registry', registry]);
  assert.equal(shown.status, 0, shown.stderr);
  const finalState = JSON.parse(shown.stdout).serviceScope;
  assert.equal(finalState.activeVersion, 'scope-v1');
  assert.equal(finalState.versions.length, 2);
  assert.deepEqual(finalState.activations.map((item) => item.version), [
    'scope-v1', 'scope-v2', 'scope-v1'
  ]);
  assert.equal(finalState.eventCount, 5);
});

test('service scope registry rejects conflicting, unknown, secret and tampered data', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-service-scope-invalid-'));
  const registry = path.join(directory, 'service-scopes.json');
  const approval = approveActivation(directory, registry);
  const v1File = writeContract(directory, contract('scope-v1'));
  assert.equal(run(['scope-publish', '--scope-registry', registry, '--scope-file', v1File]).status, 0);

  const conflictingFile = writeContract(directory, contract('scope-v1', '不同内容'));
  const conflicting = run(['scope-publish', '--scope-registry', registry, '--scope-file', conflictingFile]);
  assert.equal(conflicting.status, 1);
  assert.match(conflicting.stderr, /内容不同/);

  const unknown = run(activationArgs(registry, 'scope-unknown', approval));
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /只能激活已经发布/);

  const secretFile = writeContract(directory, contract('scope-secret', '处理 token=plain-text-secret'));
  const secret = run(['scope-publish', '--scope-registry', registry, '--scope-file', secretFile]);
  assert.equal(secret.status, 1);
  assert.match(secret.stderr, /疑似凭据/);

  const raw = JSON.parse(fs.readFileSync(registry, 'utf8'));
  raw.events[0].data.contract.summary = '被覆盖的历史';
  fs.writeFileSync(registry, JSON.stringify(raw, null, 2));
  const tampered = run(['scope-show', '--scope-registry', registry]);
  assert.equal(tampered.status, 1);
  assert.match(tampered.stderr, /事件链校验失败/);
});

test('metric V1 activation binds new roots without rewriting history', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-metric-activation-'));
  const registry = path.join(directory, 'service-scopes.json');
  const stateRoot = path.join(directory, 'request-state');
  const repository = prepareCleanRepository(directory);
  const approval = approveActivation(directory, registry);

  const noScope = run(metricActivationArgs(registry, approval));
  assert.equal(noScope.status, 1);
  assert.match(noScope.stderr, /必须先激活 serviceScopeVersion/);

  const v1File = writeContract(directory, contract('scope-v1'));
  assert.equal(run(['scope-publish', '--scope-registry', registry, '--scope-file', v1File]).status, 0);
  assert.equal(run(activationArgs(registry, 'scope-v1', approval)).status, 0);

  const legacyRequest = run(receiveArgs(stateRoot, registry, 'request-before-metric', '激活前请求'));
  assert.equal(legacyRequest.status, 0, legacyRequest.stderr);
  const legacyRootId = JSON.parse(legacyRequest.stdout).request.rootTaskId;
  const legacyRoot = run([
    'root-show', '--state-root', stateRoot, '--root-task-id', legacyRootId
  ]);
  assert.equal(legacyRoot.status, 0, legacyRoot.stderr);
  assert.equal(JSON.parse(legacyRoot.stdout).rootTask.versions.metricContractVersion,
    'legacy/unavailable');

  const wrongApproval = run(metricActivationArgs(registry, {
    ...approval,
    decisionContextHash: '0'.repeat(64)
  }));
  assert.equal(wrongApproval.status, 1);
  assert.match(wrongApproval.stderr, /缺少匹配目标文件/);

  const activated = run(metricActivationArgs(registry, approval));
  assert.equal(activated.status, 0, activated.stderr);
  const activatedState = JSON.parse(activated.stdout);
  assert.equal(activatedState.metricContract.activeVersion, 'V1.0');
  assert.equal(activatedState.metricContract.statisticalDefinitionVersion, 'V1.0');
  assert.equal(activatedState.metricContract.activation.serviceScopeVersion, 'scope-v1');
  assert.match(activatedState.metricContract.activation.authorityBaselineHash, /^[a-f0-9]{64}$/);
  const repeated = run(metricActivationArgs(registry, approval));
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(JSON.parse(repeated.stdout).idempotent, true);

  const v1Request = run(receiveArgs(stateRoot, registry, 'request-after-metric', '激活后请求'));
  assert.equal(v1Request.status, 0, v1Request.stderr);
  const v1RequestRecord = JSON.parse(v1Request.stdout).request;
  const v1RootId = v1RequestRecord.rootTaskId;
  const v1Root = run(['root-show', '--state-root', stateRoot, '--root-task-id', v1RootId]);
  assert.equal(v1Root.status, 0, v1Root.stderr);
  const boundRoot = JSON.parse(v1Root.stdout).rootTask;
  assert.equal(boundRoot.versions.metricContractVersion, 'V1.0');
  assert.equal(boundRoot.versions.statisticalDefinitionVersion, 'V1.0');
  assert.equal(boundRoot.versions.serviceScopeVersion, 'scope-v1');
  assert.equal(boundRoot.metricContractBound, true);
  assert.equal(Object.hasOwn(boundRoot, 'metricSample'), false);

  const pendingStart = run([
    'start', '--state-root', stateRoot, '--scope-registry', registry,
    '--cwd', repository, '--task-id', 'task-metric-pending',
    '--root-task-id', v1RootId, '--intent', '未决策请求不能启动'
  ]);
  assert.equal(pendingStart.status, 1);
  assert.match(pendingStart.stderr, /必须已 accepted 且明确 in-scope/);
  const decided = run([
    'request-decide', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', v1RequestRecord.requestId, '--decision', 'accepted',
    '--scope-decision', 'in-scope', '--scope-rule-id', 'validated-code-delivery',
    '--evidence-ref', 'scope:validated-code-delivery'
  ]);
  assert.equal(decided.status, 0, decided.stderr);
  const missingBaseline = run([
    'start', '--state-root', stateRoot, '--scope-registry', registry,
    '--cwd', repository, '--task-id', 'task-metric-no-baseline',
    '--root-task-id', v1RootId, '--intent', '未冻结基线不能启动'
  ]);
  assert.equal(missingBaseline.status, 1);
  assert.match(missingBaseline.stderr, /必须冻结有效的可执行基线/);
  const frozen = run([
    'baseline-freeze', '--state-root', stateRoot, '--root-task-id', v1RootId,
    '--scope-hash', crypto.createHash('sha256').update('scope').digest('hex'),
    '--acceptance-hash', crypto.createHash('sha256').update('acceptance').digest('hex'),
    '--budget-ms', '600000', '--budget-source', 'user-agreed',
    '--evidence-ref', 'user:explicit-600000ms-budget'
  ]);
  assert.equal(frozen.status, 0, frozen.stderr);

  const started = run([
    'start', '--state-root', stateRoot, '--scope-registry', registry,
    '--cwd', repository,
    '--task-id', 'task-metric-bound', '--root-task-id', v1RootId,
    '--intent', '验证 TaskRun 继承指标版本'
  ]);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(JSON.parse(started.stdout).task.contractBinding.metricContractVersion, 'V1.0');
  const taskGateFile = path.join(directory, 'task-gate.json');
  fs.writeFileSync(taskGateFile, JSON.stringify({
    context: {
      goal: '验证正式 TaskRun 完成约束',
      scope: ['测试仓库'],
      behaviorChanges: [],
      targetFiles: ['README.md']
    },
    signals: [],
    assumptions: [],
    questions: []
  }));
  const taskGate = run([
    'gate', '--state-root', stateRoot, '--task-id', 'task-metric-bound',
    '--gate-file', taskGateFile
  ]);
  assert.equal(taskGate.status, 0, taskGate.stderr);
  const uncheckedFinish = run([
    'finish', '--state-root', stateRoot, '--task-id', 'task-metric-bound',
    '--status', 'completed', '--knowledge-decision', 'none'
  ]);
  assert.equal(uncheckedFinish.status, 1);
  assert.match(uncheckedFinish.stderr, /正式 V1\.0 completed TaskRun 必须由生命周期内部执行检查/);
  const stillRunning = run([
    'show', '--state-root', stateRoot, '--task-id', 'task-metric-bound'
  ]);
  assert.equal(stillRunning.status, 0, stillRunning.stderr);
  assert.equal(JSON.parse(stillRunning.stdout).task.status, 'running');
  const pendingRoot = run([
    'root-show', '--state-root', stateRoot, '--root-task-id', v1RootId
  ]);
  assert.equal(pendingRoot.status, 0, pendingRoot.stderr);
  assert.equal(JSON.parse(pendingRoot.stdout).rootTask.outcome.taskRuns.pending, 1);
  assert.equal(JSON.parse(pendingRoot.stdout).rootTask.outcome.taskRuns.statuses.completed, 0);

  const v2File = writeContract(directory, contract('scope-v2', '切换后的服务范围'));
  assert.equal(run(['scope-publish', '--scope-registry', registry, '--scope-file', v2File]).status, 0);
  assert.equal(run(activationArgs(registry, 'scope-v2', approval)).status, 0);
  const stillActive = run(['scope-show', '--scope-registry', registry]);
  assert.equal(stillActive.status, 0, stillActive.stderr);
  assert.equal(JSON.parse(stillActive.stdout).metricContract.activeVersion, 'V1.0');

  const postSwitch = run(receiveArgs(stateRoot, registry, 'request-after-scope-switch', '范围切换后请求'));
  assert.equal(postSwitch.status, 0, postSwitch.stderr);
  const postSwitchRoot = run([
    'root-show', '--state-root', stateRoot, '--root-task-id',
    JSON.parse(postSwitch.stdout).request.rootTaskId
  ]);
  assert.equal(postSwitchRoot.status, 0, postSwitchRoot.stderr);
  const switchedRoot = JSON.parse(postSwitchRoot.stdout).rootTask;
  assert.equal(switchedRoot.versions.metricContractVersion, 'V1.0');
  assert.equal(switchedRoot.versions.serviceScopeVersion, 'scope-v2');
});
