import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTHORITY_BASELINE_REGISTRY,
  isKnownAuthorityBaselineVersion
} from '../40-脚本/lib/authority-baseline.mjs';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';
import {
  createRootTask,
  freezeExecutableBaseline,
  recordDelivery,
  recordTaskRunOutcome,
  readRootTask,
  removeNewRootTask
} from '../40-脚本/lib/root-task.mjs';
import {
  readTaskRunAuthority,
  taskRunFinishedEvent
} from '../40-脚本/lib/task-run-store.mjs';
import {
  acquireRootTaskLock,
  assertRootTaskLock,
  releaseRootTaskLock,
  rootTaskLockPath
} from '../40-脚本/lib/root-task-lock.mjs';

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

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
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

function writeProceedGate(stateRoot) {
  const gateFile = path.join(stateRoot, 'gate.json');
  fs.writeFileSync(gateFile, JSON.stringify({
    context: {
      goal: '验证可靠交付事件',
      scope: ['60-测试'],
      behaviorChanges: [],
      targetFiles: ['60-测试/root-task.test.mjs']
    },
    signals: [],
    assumptions: [],
    questions: []
  }));
  return gateFile;
}

test('RootTask creates a bounded legacy record without activating V1.0', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-create-'));
  const created = createRoot(stateRoot);
  assert.equal(created.rootTask.rootTaskId, 'root-test-goal');
  assert.equal(created.rootTask.summary, '交付一个经过验证的目标结果');
  assert.equal(created.rootTask.sourceReference, 'codex:test-thread');
  assert.equal(created.rootTask.versions.constitutionVersion, 'V1.0');
  assert.equal(created.rootTask.versions.metricContractVersion, 'legacy/unavailable');
  assert.equal(Object.hasOwn(created.rootTask, 'metricSample'), false);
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

test('formal start fails closed and explicit legacy starts can reuse one goal', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-link-'));
  createRoot(stateRoot);

  for (const taskId of ['task-root-link-a', 'task-root-link-b']) {
    const started = run([
      'legacy-start', '--compatibility-reason', 'test',
      '--state-root', stateRoot,
      '--cwd', SYSTEM_ROOT,
      '--task-id', taskId,
      '--root-task-id', 'root-test-goal',
      '--intent', '执行 RootTask 的一个必要工作包',
      '--task-type', 'system'
    ]);
    assert.equal(started.status, 0, started.stderr);
    const task = JSON.parse(started.stdout).task;
    assert.equal(task.schemaVersion, 5);
    assert.equal(task.rootTaskId, 'root-test-goal');
    assert.equal(task.contractBinding.metricContractVersion, 'legacy/unavailable');
    assert.equal(task.contractBinding.confidence, 'actual');
    assert.deepEqual(task.compatibility, {
      mode: 'legacy',
      reason: 'test',
      metricExcluded: true
    });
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

  const missingFormalRoot = run([
    'start', '--state-root', stateRoot, '--cwd', SYSTEM_ROOT,
    '--task-id', 'task-formal-without-root', '--intent', '正式入口不能隐式建 RootTask'
  ]);
  assert.equal(missingFormalRoot.status, 1);
  assert.match(missingFormalRoot.stderr, /必须显式传入.*root-task-id/);
  assert.equal(fs.existsSync(path.join(
    stateRoot,
    'task-run-events',
    'task-formal-without-root'
  )), false);

  const automaticIntent = '  验证默认 RootTask   入口  ';
  const automatic = run([
    'legacy-start', '--compatibility-reason', 'test',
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
  assert.equal(automaticTask.compatibility.metricExcluded, true);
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
    'legacy-start', '--compatibility-reason', 'test',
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
    'legacy-start', '--compatibility-reason', 'test',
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
    'legacy-start', '--compatibility-reason', 'test',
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

test('delivery and user acceptance events aggregate at RootTask without activating metrics', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-outcome-'));
  const started = run([
    'legacy-start', '--compatibility-reason', 'test', '--state-root', stateRoot,
    '--cwd', SYSTEM_ROOT,
    '--task-id', 'task-delivery-outcome',
    '--intent', '交付经过验证的结果并等待用户验收',
    '--task-type', 'system'
  ]);
  assert.equal(started.status, 0, started.stderr);
  const task = JSON.parse(started.stdout).task;

  const prematureAcceptance = run([
    'accept', '--state-root', stateRoot,
    '--root-task-id', task.rootTaskId,
    '--decision', 'passed',
    '--evidence-ref', 'codex:premature'
  ]);
  assert.equal(prematureAcceptance.status, 1);
  assert.match(prematureAcceptance.stderr, /已经记录的正式交付/);

  const gated = run([
    'gate', '--state-root', stateRoot,
    '--task-id', task.taskId,
    '--gate-file', writeProceedGate(stateRoot)
  ]);
  assert.equal(gated.status, 0, gated.stderr);
  const finished = run([
    'finish', '--state-root', stateRoot,
    '--task-id', task.taskId,
    '--status', 'completed',
    '--execute-checks', '--check-profile', 'fast',
    '--knowledge-decision', 'none'
  ]);
  assert.equal(finished.status, 0, finished.stderr);
  assert.equal(JSON.parse(finished.stdout).rootOutcomeRecorded, true);
  const taskAuthority = readTaskRunAuthority({ stateRoot, taskId: task.taskId });
  const finishedEvent = taskRunFinishedEvent(taskAuthority);
  const rootAfterFinish = readRootTask({ stateRoot, rootTaskId: task.rootTaskId }).rootTask;
  assert.equal(
    rootAfterFinish.outcome.taskRuns.results[0].taskFinishedEventHash,
    finishedEvent.eventHash
  );
  assert.equal(rootAfterFinish.outcome.taskRuns.results[0].sourceConfidence, 'actual');

  const repaired = run([
    'finish', '--state-root', stateRoot,
    '--task-id', task.taskId,
    '--status', 'completed'
  ]);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(JSON.parse(repaired.stdout).rootOutcomeRecorded, false);

  const beforeDelivery = Date.now();
  const delivered = run([
    'deliver', '--state-root', stateRoot,
    '--task-id', task.taskId,
    '--evidence-ref', 'commit:test-delivery'
  ]);
  assert.equal(delivered.status, 0, delivered.stderr);
  const deliveredRoot = JSON.parse(delivered.stdout).rootTask;
  assert.equal(deliveredRoot.outcome.state, 'delivered');
  assert.equal(deliveredRoot.outcome.taskRuns.statuses.completed, 1);
  assert.equal(deliveredRoot.outcome.taskRuns.pending, 0);
  assert.equal(deliveredRoot.outcome.firstFormalDelivery.taskId, task.taskId);
  assert.ok(Date.parse(deliveredRoot.outcome.firstFormalDelivery.deliveredAt) >= beforeDelivery);
  assert.equal(Object.hasOwn(deliveredRoot.outcome, 'northStar'), false);

  const duplicateDelivery = run([
    'deliver', '--state-root', stateRoot,
    '--task-id', task.taskId,
    '--evidence-ref', 'commit:test-delivery'
  ]);
  assert.equal(duplicateDelivery.status, 0, duplicateDelivery.stderr);
  assert.equal(JSON.parse(duplicateDelivery.stdout).idempotent, true);
  const resetDelivery = run([
    'deliver', '--state-root', stateRoot,
    '--task-id', task.taskId,
    '--evidence-ref', 'commit:replacement'
  ]);
  assert.equal(resetDelivery.status, 1);
  assert.match(resetDelivery.stderr, /不能重置/);

  const accepted = run([
    'accept', '--state-root', stateRoot,
    '--root-task-id', task.rootTaskId,
    '--decision', 'passed',
    '--evidence-ref', 'codex:user-accepted'
  ]);
  assert.equal(accepted.status, 0, accepted.stderr);
  const acceptedRoot = JSON.parse(accepted.stdout).rootTask;
  assert.equal(acceptedRoot.outcome.state, 'accepted');
  assert.equal(acceptedRoot.outcome.latestAcceptance.source, 'user');
  assert.equal(acceptedRoot.eventCount, 5);

  const duplicateAcceptance = run([
    'accept', '--state-root', stateRoot,
    '--root-task-id', task.rootTaskId,
    '--decision', 'passed',
    '--evidence-ref', 'codex:user-accepted'
  ]);
  assert.equal(duplicateAcceptance.status, 0, duplicateAcceptance.stderr);
  assert.equal(JSON.parse(duplicateAcceptance.stdout).idempotent, true);
});

test('executable baseline freezes first budget and versions later scope changes', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-baseline-'));
  createRoot(stateRoot);
  const scopeHash = hash('confirmed scope v1');
  const acceptanceHash = hash('confirmed acceptance criteria');
  const baselineArgs = [
    'baseline-freeze', '--state-root', stateRoot,
    '--root-task-id', 'root-test-goal',
    '--scope-hash', scopeHash,
    '--acceptance-hash', acceptanceHash,
    '--budget-ms', '600000',
    '--budget-source', 'user-agreed',
    '--evidence-ref', 'user:baseline-600000ms-confirmed'
  ];
  const invalidUserEvidence = run([
    ...baselineArgs.slice(0, baselineArgs.indexOf('--evidence-ref') + 1),
    'system:small-task-soft-budget'
  ]);
  assert.equal(invalidUserEvidence.status, 1);
  assert.match(invalidUserEvidence.stderr, /必须引用明确的 user:/);
  const unavailableCohort = run([
    ...baselineArgs.slice(0, baselineArgs.indexOf('--budget-source') + 1),
    'cohort-baseline',
    ...baselineArgs.slice(baselineArgs.indexOf('--budget-source') + 2)
  ]);
  assert.equal(unavailableCohort.status, 1);
  assert.match(unavailableCohort.stderr, /尚无受控 cohort 基线/);
  const frozen = run(baselineArgs);
  assert.equal(frozen.status, 0, frozen.stderr);
  const frozenRoot = JSON.parse(frozen.stdout).rootTask;
  assert.ok(Number.isFinite(Date.parse(frozenRoot.executableBaselineAt)));
  assert.equal(frozenRoot.executionBaseline.acceptanceCriteriaHash, acceptanceHash);
  assert.equal(frozenRoot.executionBaseline.scope.currentVersion, 1);
  assert.equal(frozenRoot.executionBaseline.scope.versions[0].scopeHash, scopeHash);
  assert.equal(frozenRoot.executionBaseline.budget.firstFrozenMs, 600000);
  assert.equal(frozenRoot.executionBaseline.budget.currentSupplementalMs, 600000);
  assert.equal(Object.hasOwn(frozenRoot, 'metricSample'), false);
  assert.equal(Object.hasOwn(frozenRoot.outcome, 'northStar'), false);

  const repeated = run(baselineArgs);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(JSON.parse(repeated.stdout).idempotent, true);
  const reset = run([
    ...baselineArgs.slice(0, baselineArgs.indexOf('--budget-ms') + 1),
    '900000',
    ...baselineArgs.slice(baselineArgs.indexOf('--budget-ms') + 2)
  ]);
  assert.equal(reset.status, 1);
  assert.match(reset.stderr, /不能重置/);

  const adjusted = run([
    'budget-adjust', '--state-root', stateRoot,
    '--root-task-id', 'root-test-goal',
    '--budget-ms', '900000',
    '--confirmation-ref', 'codex:user-budget-confirmed'
  ]);
  assert.equal(adjusted.status, 0, adjusted.stderr);
  const adjustedBaseline = JSON.parse(adjusted.stdout).rootTask.executionBaseline;
  assert.equal(adjustedBaseline.budget.firstFrozenMs, 600000);
  assert.equal(adjustedBaseline.budget.currentSupplementalMs, 900000);
  assert.equal(adjustedBaseline.budget.adjustments[0].confirmedBy, 'user');
  const repeatedAdjustment = run([
    'budget-adjust', '--state-root', stateRoot,
    '--root-task-id', 'root-test-goal',
    '--budget-ms', '900000',
    '--confirmation-ref', 'codex:user-budget-confirmed'
  ]);
  assert.equal(repeatedAdjustment.status, 0, repeatedAdjustment.stderr);
  assert.equal(JSON.parse(repeatedAdjustment.stdout).idempotent, true);

  const changedScopeHash = hash('confirmed scope v2 clarification');
  const changed = run([
    'scope-change', '--state-root', stateRoot,
    '--root-task-id', 'root-test-goal',
    '--scope-hash', changedScopeHash,
    '--change-kind', 'non-material',
    '--evidence-ref', 'codex:scope-clarified'
  ]);
  assert.equal(changed.status, 0, changed.stderr);
  const changedBaseline = JSON.parse(changed.stdout).rootTask.executionBaseline;
  assert.equal(changedBaseline.scope.currentVersion, 2);
  assert.equal(changedBaseline.scope.versions[1].changeKind, 'non-material');

  createRoot(stateRoot, 'root-successor-goal');
  const material = run([
    'scope-change', '--state-root', stateRoot,
    '--root-task-id', 'root-test-goal',
    '--scope-hash', hash('materially expanded goal'),
    '--change-kind', 'material',
    '--successor-root-task-id', 'root-successor-goal',
    '--evidence-ref', 'codex:user-expanded-goal'
  ]);
  assert.equal(material.status, 0, material.stderr);
  const superseded = JSON.parse(material.stdout).rootTask.executionBaseline.scope;
  assert.equal(superseded.status, 'superseded');
  assert.equal(superseded.versions[2].successorRootTaskId, 'root-successor-goal');
  const repeatedMaterial = run([
    'scope-change', '--state-root', stateRoot,
    '--root-task-id', 'root-test-goal',
    '--scope-hash', hash('materially expanded goal'),
    '--change-kind', 'material',
    '--successor-root-task-id', 'root-successor-goal',
    '--evidence-ref', 'codex:user-expanded-goal'
  ]);
  assert.equal(repeatedMaterial.status, 0, repeatedMaterial.stderr);
  assert.equal(JSON.parse(repeatedMaterial.stdout).idempotent, true);
  const postSupersession = run([
    'budget-adjust', '--state-root', stateRoot,
    '--root-task-id', 'root-test-goal',
    '--budget-ms', '1200000',
    '--confirmation-ref', 'codex:late-budget'
  ]);
  assert.equal(postSupersession.status, 1);
  assert.match(postSupersession.stderr, /不能继续调整预算/);
});

test('Alpha-Lite baseline uses preauthorized budgets and gate can only upgrade tier', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-alpha-baseline-'));
  const expected = {
    T1: { budgetMs: 1200000, profile: 'fast' },
    T2: { budgetMs: 7200000, profile: 'standard' },
    T3: { budgetMs: 28800000, profile: 'full' }
  };
  for (const [tier, values] of Object.entries(expected)) {
    const rootTaskId = 'root-alpha-' + tier.toLowerCase();
    createRoot(stateRoot, rootTaskId);
    const frozen = run([
      'baseline-freeze', '--state-root', stateRoot,
      '--root-task-id', rootTaskId,
      '--scope-hash', hash('scope-' + tier),
      '--acceptance-hash', hash('acceptance-' + tier),
      '--workflow-tier', tier,
      '--acceptance-criteria-source', 'ai_extracted',
      '--change-kind', tier === 'T1' ? 'documentation' : 'feature'
    ]);
    assert.equal(frozen.status, 0, frozen.stderr);
    const root = JSON.parse(frozen.stdout).rootTask;
    assert.equal(root.workflowTier, tier);
    assert.equal(root.policyId, 'alpha-lite-v1');
    assert.equal(root.acceptanceCriteriaSource, 'ai_extracted');
    assert.equal(root.executionBaseline.budget.firstFrozenMs, values.budgetMs);
    assert.equal(root.executionBaseline.budget.source, 'user-agreed');
    assert.equal(root.executionBaseline.evidenceReference,
      'user:alpha-lite-plan-approved-2026-07-19');
    assert.equal(root.alphaLite.checkProfile, values.profile);
  }

  const conflictingBudget = run([
    'baseline-freeze', '--state-root', stateRoot,
    '--root-task-id', 'root-alpha-t2',
    '--scope-hash', hash('scope-T2'),
    '--acceptance-hash', hash('acceptance-T2'),
    '--workflow-tier', 'T2',
    '--acceptance-criteria-source', 'ai_extracted',
    '--budget-ms', '1'
  ]);
  assert.equal(conflictingBudget.status, 1);
  assert.match(conflictingBudget.stderr, /预授权策略不一致/);

  const started = run([
    'legacy-start', '--compatibility-reason', 'test', '--state-root', stateRoot,
    '--cwd', SYSTEM_ROOT,
    '--task-id', 'task-alpha-upgrade', '--root-task-id', 'root-alpha-t1',
    '--intent', '验证 Alpha-Lite gate 升级'
  ]);
  assert.equal(started.status, 0, started.stderr);
  const initialTask = JSON.parse(started.stdout).task;
  assert.equal(initialTask.workflowTier, 'T1');
  assert.equal(initialTask.alphaLite.classificationHistory.length, 1);
  const gateFile = path.join(stateRoot, 'alpha-upgrade-gate.json');
  fs.writeFileSync(gateFile, JSON.stringify({
    context: {
      goal: '验证高风险信号升级',
      scope: ['临时测试'],
      behaviorChanges: ['权限风险'],
      targetFiles: ['60-测试/root-task.test.mjs']
    },
    signals: [{
      code: 'permission-discovered',
      kind: 'high-risk',
      source: 'project',
      evidenceRef: 'test:permission-risk'
    }],
    assumptions: [],
    questions: [{
      id: 'risk',
      question: '是否接受升级后的风险？',
      recommendation: '只验证升级事件',
      impact: '不执行仓库修改'
    }]
  }));
  const gated = run([
    'gate', '--state-root', stateRoot,
    '--task-id', initialTask.taskId, '--gate-file', gateFile
  ]);
  assert.equal(gated.status, 0, gated.stderr);
  const upgradedTask = JSON.parse(gated.stdout).task;
  assert.equal(upgradedTask.workflowTier, 'T3');
  assert.equal(upgradedTask.alphaLite.initialWorkflowTier, 'T1');
  assert.deepEqual(upgradedTask.alphaLite.classificationHistory.map((item) => item.tier), [
    'T1',
    'T3'
  ]);
  assert.equal(upgradedTask.alphaLite.classificationHistory[1].decisionContextHash,
    upgradedTask.decisionGate.decisionContextHash);
  const stableGateFile = path.join(stateRoot, 'alpha-stable-gate.json');
  fs.writeFileSync(stableGateFile, JSON.stringify({
    context: {
      goal: '验证后续低风险信号不会降级',
      scope: ['临时测试'],
      behaviorChanges: [],
      targetFiles: ['60-测试/root-task.test.mjs']
    },
    signals: [],
    assumptions: [],
    questions: []
  }));
  const stableGate = run([
    'gate', '--state-root', stateRoot,
    '--task-id', initialTask.taskId, '--gate-file', stableGateFile
  ]);
  assert.equal(stableGate.status, 0, stableGate.stderr);
  const stableTask = JSON.parse(stableGate.stdout).task;
  assert.equal(stableTask.workflowTier, 'T3');
  assert.equal(stableTask.decisionGate.decision, 'proceed');
  assert.equal(stableTask.decisionGate.resolution, null);
  assert.deepEqual(stableTask.alphaLite.classificationHistory.map((item) => item.tier), [
    'T1',
    'T3'
  ]);
  const shown = run([
    'show', '--state-root', stateRoot, '--task-id', initialTask.taskId
  ]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).task.workflowTier, 'T3');
  const finished = run([
    'finish', '--state-root', stateRoot, '--task-id', initialTask.taskId,
    '--status', 'failed', '--human-interventions', '2',
    '--failure-reason', 'test-fixture-dependency-unavailable',
    '--knowledge-decision', 'none'
  ]);
  assert.equal(finished.status, 0, finished.stderr);
  const finishedTask = JSON.parse(finished.stdout).task;
  assert.deepEqual(finishedTask.outcome.humanInterventionCount, {
    value: 2,
    confidence: 'reported'
  });
  assert.deepEqual(finishedTask.outcome.failureReason, {
    value: 'test-fixture-dependency-unavailable',
    confidence: 'reported'
  });
});

test('executable baseline cannot be frozen after a TaskRun is linked', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-late-baseline-'));
  const started = run([
    'legacy-start', '--compatibility-reason', 'test', '--state-root', stateRoot,
    '--cwd', SYSTEM_ROOT,
    '--task-id', 'task-late-baseline', '--intent', '先产生结果再尝试补预算',
    '--task-type', 'system'
  ]);
  assert.equal(started.status, 0, started.stderr);
  const task = JSON.parse(started.stdout).task;
  const beforeRepair = run([
    'root-show', '--state-root', stateRoot, '--root-task-id', task.rootTaskId
  ]);
  assert.equal(JSON.parse(beforeRepair.stdout).rootTask.outcome.taskRuns.terminal, 0);
  const late = run([
    'baseline-freeze', '--state-root', stateRoot,
    '--root-task-id', task.rootTaskId,
    '--scope-hash', hash('late scope'),
    '--acceptance-hash', hash('late acceptance'),
    '--budget-ms', '600000',
    '--budget-source', 'user-agreed',
    '--evidence-ref', 'user:too-late-600000ms-budget'
  ]);
  assert.equal(late.status, 1);
  assert.match(late.stderr, /不能事后冻结/);
});

test('V1 acceptance binds criteria, residual risk and post-delivery change evidence', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-acceptance-v1-'));
  createRoot(stateRoot, 'root-acceptance-v1');
  const criteriaHash = hash('V1 acceptance criteria');
  const frozen = run([
    'baseline-freeze', '--state-root', stateRoot,
    '--root-task-id', 'root-acceptance-v1',
    '--scope-hash', hash('V1 accepted scope'),
    '--acceptance-hash', criteriaHash,
    '--budget-ms', '600000', '--budget-source', 'user-agreed',
    '--evidence-ref', 'user:v1-600000ms-budget'
  ]);
  assert.equal(frozen.status, 0, frozen.stderr);
  const started = run([
    'legacy-start', '--compatibility-reason', 'test', '--state-root', stateRoot,
    '--cwd', SYSTEM_ROOT,
    '--task-id', 'task-acceptance-v1', '--intent', '按冻结标准交付并验收',
    '--root-task-id', 'root-acceptance-v1',
    '--task-type', 'system'
  ]);
  assert.equal(started.status, 0, started.stderr);
  const task = JSON.parse(started.stdout).task;
  const unresolved = run([
    'risk-record', '--state-root', stateRoot,
    '--root-task-id', task.rootTaskId,
    '--risk-hash', hash('known unresolved risk'),
    '--risk-status', 'unresolved',
    '--evidence-ref', 'checks:risk-scan'
  ]);
  assert.equal(unresolved.status, 0, unresolved.stderr);
  const unresolvedRisk = JSON.parse(unresolved.stdout).rootTask.outcome.residualRisk.latest;

  const gated = run([
    'gate', '--state-root', stateRoot, '--task-id', task.taskId,
    '--gate-file', writeProceedGate(stateRoot)
  ]);
  assert.equal(gated.status, 0, gated.stderr);
  const finished = run([
    'finish', '--state-root', stateRoot, '--task-id', task.taskId,
    '--status', 'completed', '--execute-checks', '--check-profile', 'fast',
    '--knowledge-decision', 'none'
  ]);
  assert.equal(finished.status, 0, finished.stderr);
  const delivered = run([
    'deliver', '--state-root', stateRoot, '--task-id', task.taskId,
    '--evidence-ref', 'commit:v1-acceptance'
  ]);
  assert.equal(delivered.status, 0, delivered.stderr);

  const unresolvedAcceptance = run([
    'accept', '--state-root', stateRoot, '--root-task-id', task.rootTaskId,
    '--decision', 'passed', '--evidence-ref', 'codex:user-review',
    '--criteria-hash', criteriaHash, '--criteria-decision', 'passed',
    '--criteria-evidence-ref', 'checks:all-passed',
    '--task-scope-version', '1',
    '--residual-risk-event-id', unresolvedRisk.eventId,
    '--no-unauthorized-side-effects', 'true',
    '--no-business-ambiguity', 'true'
  ]);
  assert.equal(unresolvedAcceptance.status, 1);
  assert.match(unresolvedAcceptance.stderr, /不满足 V1.0/);

  const cleared = run([
    'risk-record', '--state-root', stateRoot,
    '--root-task-id', task.rootTaskId,
    '--risk-hash', hash('no known residual risk'),
    '--risk-status', 'none',
    '--evidence-ref', 'checks:risk-cleared'
  ]);
  assert.equal(cleared.status, 0, cleared.stderr);
  const clearedRisk = JSON.parse(cleared.stdout).rootTask.outcome.residualRisk.latest;
  const accepted = run([
    'accept', '--state-root', stateRoot, '--root-task-id', task.rootTaskId,
    '--decision', 'passed', '--evidence-ref', 'codex:user-accepted-v1',
    '--criteria-hash', criteriaHash, '--criteria-decision', 'passed',
    '--criteria-evidence-ref', 'checks:all-passed',
    '--task-scope-version', '1',
    '--residual-risk-event-id', clearedRisk.eventId,
    '--no-unauthorized-side-effects', 'true',
    '--no-business-ambiguity', 'true'
  ]);
  assert.equal(accepted.status, 0, accepted.stderr);
  const acceptedRoot = JSON.parse(accepted.stdout).rootTask;
  assert.equal(acceptedRoot.outcome.latestAcceptance.assessment.criteriaDecision, 'passed');
  assert.equal(acceptedRoot.outcome.latestAcceptance.assessment.scopeVersion, 1);

  const rework = run([
    'post-delivery-change', '--state-root', stateRoot,
    '--root-task-id', task.rootTaskId,
    '--classification', 'substantive-rework',
    '--reason-code', 'implementation-defect',
    '--evidence-ref', 'issue:acceptance-defect'
  ]);
  assert.equal(rework.status, 0, rework.stderr);
  assert.equal(JSON.parse(rework.stdout).rootTask.outcome.substantiveReworkCount, 1);
  const prematureNewScope = run([
    'post-delivery-change', '--state-root', stateRoot,
    '--root-task-id', task.rootTaskId,
    '--classification', 'new-scope',
    '--reason-code', 'user-new-requirement',
    '--evidence-ref', 'codex:new-requirement'
  ]);
  assert.equal(prematureNewScope.status, 1);
  assert.match(prematureNewScope.stderr, /必须先记录实质性范围变化/);

  createRoot(stateRoot, 'root-v1-new-scope');
  const material = run([
    'scope-change', '--state-root', stateRoot,
    '--root-task-id', task.rootTaskId,
    '--scope-hash', hash('V1 newly expanded scope'),
    '--change-kind', 'material',
    '--successor-root-task-id', 'root-v1-new-scope',
    '--evidence-ref', 'codex:new-root-confirmed'
  ]);
  assert.equal(material.status, 0, material.stderr);
  const newScope = run([
    'post-delivery-change', '--state-root', stateRoot,
    '--root-task-id', task.rootTaskId,
    '--classification', 'new-scope',
    '--reason-code', 'user-new-requirement',
    '--evidence-ref', 'codex:new-requirement'
  ]);
  assert.equal(newScope.status, 0, newScope.stderr);
  assert.equal(
    JSON.parse(newScope.stdout).rootTask.outcome.postDeliveryChanges.at(-1).classification,
    'new-scope'
  );
});

test('RootTask exclusions are fixed, user-confirmed and immutable', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-exclusion-'));
  createRoot(stateRoot);
  const unrelatedMissing = run([
    'exclude', '--state-root', stateRoot, '--root-task-id', 'root-test-goal',
    '--reason-code', 'user-withdrawal', '--evidence-ref', 'codex:user-withdrawal',
    '--confirmation-ref', 'codex:user-confirmed-withdrawal'
  ]);
  assert.equal(unrelatedMissing.status, 1);
  assert.match(unrelatedMissing.stderr, /必须由用户确认/);
  const excluded = run([
    'exclude', '--state-root', stateRoot, '--root-task-id', 'root-test-goal',
    '--reason-code', 'user-withdrawal', '--evidence-ref', 'codex:user-withdrawal',
    '--confirmation-ref', 'codex:user-confirmed-withdrawal',
    '--unrelated-to-system-outcome', 'true'
  ]);
  assert.equal(excluded.status, 0, excluded.stderr);
  assert.equal(JSON.parse(excluded.stdout).rootTask.outcome.exclusion.confirmedBy, 'user');
  const repeated = run([
    'exclude', '--state-root', stateRoot, '--root-task-id', 'root-test-goal',
    '--reason-code', 'user-withdrawal', '--evidence-ref', 'codex:user-withdrawal',
    '--confirmation-ref', 'codex:user-confirmed-withdrawal',
    '--unrelated-to-system-outcome', 'true'
  ]);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(JSON.parse(repeated.stdout).idempotent, true);
  const reset = run([
    'exclude', '--state-root', stateRoot, '--root-task-id', 'root-test-goal',
    '--reason-code', 'duplicate-misclick', '--evidence-ref', 'codex:replacement',
    '--confirmation-ref', 'codex:user-confirmed-replacement',
    '--unrelated-to-system-outcome', 'true'
  ]);
  assert.equal(reset.status, 1);
  assert.match(reset.stderr, /不能重置/);
  const invalidReason = run([
    'exclude', '--state-root', stateRoot, '--root-task-id', 'root-test-goal',
    '--reason-code', 'task-too-hard', '--evidence-ref', 'codex:invalid',
    '--confirmation-ref', 'codex:user-confirmed-invalid',
    '--unrelated-to-system-outcome', 'true'
  ]);
  assert.equal(invalidReason.status, 1);
  assert.match(invalidReason.stderr, /固定集合/);
});

test('concurrent RootTask budget mutations serialize from the current chain head', async () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-budget-lock-'));
  createRoot(stateRoot);
  const frozen = run([
    'baseline-freeze', '--state-root', stateRoot,
    '--root-task-id', 'root-test-goal',
    '--scope-hash', hash('concurrent budget scope'),
    '--acceptance-hash', hash('concurrent budget acceptance'),
    '--budget-ms', '600000', '--budget-source', 'user-agreed',
    '--evidence-ref', 'user:concurrent-budget-baseline'
  ]);
  assert.equal(frozen.status, 0, frozen.stderr);

  const heldLock = acquireRootTaskLock({
    stateRoot,
    rootTaskId: 'root-test-goal',
    timeoutMs: 1000
  });
  const first = runAsync([
    'budget-adjust', '--state-root', stateRoot,
    '--root-task-id', 'root-test-goal', '--budget-ms', '900000',
    '--confirmation-ref', 'codex:concurrent-budget-a'
  ]);
  const second = runAsync([
    'budget-adjust', '--state-root', stateRoot,
    '--root-task-id', 'root-test-goal', '--budget-ms', '1200000',
    '--confirmation-ref', 'codex:concurrent-budget-b'
  ]);
  await delay(200);
  assert.equal(first.child.exitCode, null);
  assert.equal(second.child.exitCode, null);
  assert.equal(readRootTask({ stateRoot, rootTaskId: 'root-test-goal' }).events.length, 2);
  releaseRootTaskLock(heldLock);

  const results = await Promise.all([first.result, second.result]);
  results.forEach((result) => assert.equal(result.status, 0, result.stderr));
  const current = readRootTask({ stateRoot, rootTaskId: 'root-test-goal' });
  const adjustments = current.rootTask.executionBaseline.budget.adjustments;
  assert.equal(adjustments.length, 2);
  assert.equal(adjustments[0].fromBudgetMs, 600000);
  assert.equal(adjustments[1].fromBudgetMs, adjustments[0].toBudgetMs);
  assert.deepEqual(
    adjustments.map((item) => item.toBudgetMs).sort((a, b) => a - b),
    [900000, 1200000]
  );
  assert.equal(current.events.length, 4);
  assert.equal(fs.existsSync(rootTaskLockPath(stateRoot, 'root-test-goal')), false);
});

test('conflicting concurrent exclusions leave one valid immutable RootTask event', async () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-exclusion-lock-'));
  createRoot(stateRoot);
  const heldLock = acquireRootTaskLock({
    stateRoot,
    rootTaskId: 'root-test-goal',
    timeoutMs: 1000
  });
  const first = runAsync([
    'exclude', '--state-root', stateRoot, '--root-task-id', 'root-test-goal',
    '--reason-code', 'user-withdrawal', '--evidence-ref', 'codex:concurrent-withdrawal',
    '--confirmation-ref', 'codex:confirmed-concurrent-withdrawal',
    '--unrelated-to-system-outcome', 'true'
  ]);
  const second = runAsync([
    'exclude', '--state-root', stateRoot, '--root-task-id', 'root-test-goal',
    '--reason-code', 'duplicate-misclick', '--evidence-ref', 'codex:concurrent-duplicate',
    '--confirmation-ref', 'codex:confirmed-concurrent-duplicate',
    '--unrelated-to-system-outcome', 'true'
  ]);
  await delay(200);
  releaseRootTaskLock(heldLock);

  const results = await Promise.all([first.result, second.result]);
  assert.deepEqual(results.map((result) => result.status).sort(), [0, 1]);
  assert.match(results.find((result) => result.status === 1).stderr, /不能重置/);
  const current = readRootTask({ stateRoot, rootTaskId: 'root-test-goal' });
  assert.equal(current.events.length, 2);
  assert.ok(['user-withdrawal', 'duplicate-misclick']
    .includes(current.rootTask.outcome.exclusion.reasonCode));
});

test('RootTask event publication never replaces an occupied final sequence path', {
  concurrency: false
}, () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-event-no-replace-'));
  const created = createRoot(stateRoot);
  const eventPath = path.join(created.directory, '000002.json');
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
    assert.throws(() => freezeExecutableBaseline({
      stateRoot,
      rootTaskId: 'root-test-goal',
      scopeHash: hash('no replace scope'),
      acceptanceCriteriaHash: hash('no replace acceptance'),
      budgetMs: 600000,
      budgetSource: 'user-agreed',
      evidenceReference: 'user:no-replace-baseline'
    }), /EEXIST|already exists/);
    assert.equal(injected, true);
    assert.equal(fs.readFileSync(eventPath, 'utf8'), 'occupied-sequence\n');
  } finally {
    fs.linkSync = originalLink;
    fs.rmSync(eventPath, { force: true });
  }
  const unchanged = readRootTask({ stateRoot, rootTaskId: 'root-test-goal' });
  assert.equal(unchanged.events.length, 1);
  const pending = path.join(stateRoot, 'root-task-event-pending', 'root-test-goal');
  assert.deepEqual(fs.existsSync(pending) ? fs.readdirSync(pending) : [], []);
});

test('failed first RootTask publication leaves no empty authority directory and can retry', {
  concurrency: false
}, () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-first-publish-'));
  const rootTaskId = 'root-first-publish-retry';
  const directory = path.join(stateRoot, 'root-tasks', rootTaskId);
  const originalLink = fs.linkSync;
  let injected = false;
  try {
    fs.linkSync = (source, destination) => {
      if (!injected && path.resolve(destination) === path.resolve(path.join(directory, '000001.json'))) {
        injected = true;
        const error = new Error('injected unsupported atomic publication');
        error.code = 'EXDEV';
        throw error;
      }
      return originalLink(source, destination);
    };
    assert.throws(() => createRootTask({
      stateRoot,
      rootTaskId,
      summary: '验证首事件发布失败后可重试',
      sourceReference: 'codex:first-publication-retry',
      contentHash: hash('first publication retry')
    }), /unsupported atomic publication/);
  } finally {
    fs.linkSync = originalLink;
  }
  assert.equal(injected, true);
  assert.equal(fs.existsSync(directory), false);
  const retried = createRootTask({
    stateRoot,
    rootTaskId,
    summary: '验证首事件发布失败后可重试',
    sourceReference: 'codex:first-publication-retry',
    contentHash: hash('first publication retry')
  });
  assert.equal(retried.events.length, 1);
});

test('RootTask mutation locks bind their path and protect a newer generation', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-lock-binding-'));
  const rootTaskId = 'root-lock-binding';
  const oldOwner = acquireRootTaskLock({ stateRoot, rootTaskId, timeoutMs: 1000 });
  assert.throws(() => recordTaskRunOutcome({
    stateRoot,
    rootTaskId,
    taskId: 'task-inverse-lock-order',
    rootTaskLock: oldOwner
  }), /必须先取得 TaskRun 锁/);
  assert.throws(() => recordDelivery({
    stateRoot,
    taskId: 'task-delivery-lock-order',
    rootTaskLock: oldOwner
  }), /必须自行管理 RootTask 锁/);
  assert.equal(releaseRootTaskLock(oldOwner).released, true);
  const newOwner = acquireRootTaskLock({ stateRoot, rootTaskId, timeoutMs: 1000 });
  const replay = releaseRootTaskLock(oldOwner);
  assert.equal(replay.released, false);
  assert.equal(replay.reason, 'already-released');
  assertRootTaskLock(newOwner, { stateRoot, rootTaskId });
  releaseRootTaskLock(newOwner);

  const sourceRootTaskId = 'root-lock-source';
  const targetRootTaskId = 'root-lock-target';
  const sourceOwner = acquireRootTaskLock({
    stateRoot,
    rootTaskId: sourceRootTaskId,
    timeoutMs: 1000
  });
  const sourcePath = rootTaskLockPath(stateRoot, sourceRootTaskId);
  const targetPath = rootTaskLockPath(stateRoot, targetRootTaskId);
  fs.renameSync(sourcePath, targetPath);
  try {
    assert.throws(
      () => acquireRootTaskLock({ stateRoot, rootTaskId: targetRootTaskId, timeoutMs: 0 }),
      /owner 与 active 路径绑定不一致/
    );
  } finally {
    fs.renameSync(targetPath, sourcePath);
    releaseRootTaskLock(sourceOwner);
  }
});

test('RootTask creation rollback is bound to the exact created event generation', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-root-rollback-binding-'));
  const created = createRoot(stateRoot, 'root-rollback-binding');
  assert.throws(() => removeNewRootTask({
    stateRoot,
    rootTaskId: 'root-rollback-binding',
    expectedCreatedEventHash: '0'.repeat(64)
  }), /只能回滚本次新建/);
  assert.equal(
    readRootTask({ stateRoot, rootTaskId: 'root-rollback-binding' }).events.length,
    1
  );
  removeNewRootTask({
    stateRoot,
    rootTaskId: 'root-rollback-binding',
    expectedCreatedEventHash: created.events[0].eventHash
  });
  assert.equal(fs.existsSync(created.directory), false);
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
