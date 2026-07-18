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
    timeout: 15000
  });
}

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function approveActivation(directory, registry) {
  const stateRoot = path.join(directory, 'approval-state');
  const taskId = 'task-metric-report-approval';
  const started = run([
    'legacy-start', '--compatibility-reason', 'test', '--state-root', stateRoot,
    '--cwd', SYSTEM_ROOT,
    '--task-id', taskId, '--intent', '批准指标报告测试激活', '--system-area', 'metrics'
  ]);
  assert.equal(started.status, 0, started.stderr);
  const gateFile = path.join(directory, 'activation-gate.json');
  fs.writeFileSync(gateFile, JSON.stringify({
    context: {
      goal: '激活临时指标报告注册表',
      scope: ['临时测试注册表'],
      behaviorChanges: ['启用临时 V1.0 样本'],
      targetFiles: [registry]
    },
    signals: [{
      code: 'metric-report-test',
      kind: 'high-risk',
      source: 'user',
      evidenceRef: '测试批准'
    }],
    assumptions: [],
    questions: [{
      id: 'approve',
      question: '是否激活？',
      recommendation: '批准',
      impact: '只影响临时目录'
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

function prepareRegistry(directory) {
  const registry = path.join(directory, 'service-scopes.json');
  const scopeFile = path.join(directory, 'scope.json');
  fs.writeFileSync(scopeFile, JSON.stringify({
    schemaVersion: 1,
    version: 'scope-v1',
    summary: '指标报告测试范围',
    defaultDecision: 'requires-review',
    rules: [
      { id: 'code', decision: 'in-scope', description: '经过验证的代码交付' },
      { id: 'production', decision: 'out-of-scope', description: '未授权生产写入' }
    ]
  }));
  assert.equal(run([
    'scope-publish', '--scope-registry', registry, '--scope-file', scopeFile
  ]).status, 0);
  const approval = approveActivation(directory, registry);
  const activationArgs = [
    '--scope-registry', registry, '--state-root', approval.stateRoot,
    '--task-id', approval.taskId, '--decision-context-hash', approval.decisionContextHash
  ];
  assert.equal(run(['scope-activate', '--scope-version', 'scope-v1', ...activationArgs]).status, 0);
  return { registry, approval, activationArgs };
}

function receive(stateRoot, registry, requestId, intent, source = 'codex:metric-report') {
  const result = run([
    'request-receive', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', requestId, '--intent', intent, '--source-ref', source,
    '--content-hash', hash(intent)
  ]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).request;
}

function decide(stateRoot, registry, requestId, decision, scopeDecision, ruleId) {
  const args = [
    'request-decide', '--state-root', stateRoot, '--scope-registry', registry,
    '--request-id', requestId, '--decision', decision,
    '--scope-decision', scopeDecision, '--evidence-ref', 'scope:' + requestId
  ];
  if (ruleId) {
    args.push('--scope-rule-id', ruleId);
  }
  const result = run(args);
  assert.equal(result.status, 0, result.stderr);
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

function prepareDeliveryRepository(directory) {
  const repository = path.join(directory, 'delivery-repository');
  fs.mkdirSync(path.join(repository, '.ai'), { recursive: true });
  fs.mkdirSync(path.join(repository, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(repository, 'scripts', 'check.mjs'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(repository, 'result.txt'), 'before\n');
  fs.writeFileSync(path.join(repository, '.ai', 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    role: 'server',
    checks: [{
      name: 'delivery-check',
      command: 'node',
      args: ['scripts/check.mjs'],
      profiles: ['full'],
      sideEffect: 'none'
    }]
  }));
  git(repository, ['init']);
  git(repository, ['config', 'user.email', 'codex@example.invalid']);
  git(repository, ['config', 'user.name', 'Codex Test']);
  git(repository, ['add', '.']);
  git(repository, ['commit', '-m', 'delivery fixture']);
  return repository;
}

function completeAcceptedRoot(directory, stateRoot, registry, rootTaskId) {
  const criteriaHash = hash('metric report acceptance criteria');
  const baseline = run([
    'baseline-freeze', '--state-root', stateRoot, '--root-task-id', rootTaskId,
    '--scope-hash', hash('metric report scope'), '--acceptance-hash', criteriaHash,
    '--workflow-tier', 'T2', '--acceptance-criteria-source', 'user_defined',
    '--change-kind', 'feature'
  ]);
  assert.equal(baseline.status, 0, baseline.stderr);
  const repository = prepareDeliveryRepository(directory);
  const taskId = 'task-metric-report-success';
  const started = run([
    'start', '--state-root', stateRoot, '--scope-registry', registry,
    '--cwd', repository,
    '--task-id', taskId, '--root-task-id', rootTaskId,
    '--intent', '完成指标报告成功样本'
  ]);
  assert.equal(started.status, 0, started.stderr);
  const startedTask = JSON.parse(started.stdout).task;
  assert.equal(startedTask.workflowTier, 'T2');
  assert.equal(startedTask.policyId, 'alpha-lite-v1');
  const gateFile = path.join(directory, 'proceed-gate.json');
  fs.writeFileSync(gateFile, JSON.stringify({
    context: {
      goal: '完成成功样本',
      scope: ['临时测试状态'],
      behaviorChanges: [],
      targetFiles: ['result.txt']
    },
    signals: [],
    assumptions: [],
    questions: []
  }));
  assert.equal(run([
    'gate', '--state-root', stateRoot, '--task-id', taskId, '--gate-file', gateFile
  ]).status, 0);
  fs.writeFileSync(path.join(repository, 'result.txt'), 'after\n');
  const finished = run([
    'finish', '--state-root', stateRoot, '--task-id', taskId,
    '--status', 'completed', '--execute-checks', '--check-profile', 'full',
    '--knowledge-decision', 'none'
  ]);
  assert.equal(finished.status, 0, finished.stderr);
  const finishedTask = JSON.parse(finished.stdout).task;
  assert.equal(finishedTask.execution.verificationSnapshot.changedFiles[0], 'result.txt');
  assert.equal(finishedTask.execution.alphaLiteCheckPolicy.requestedProfile, 'standard');
  assert.equal(finishedTask.execution.alphaLiteCheckPolicy.effectiveProfile, 'standard');
  assert.deepEqual(finishedTask.outcome.humanInterventionCount, {
    value: null,
    confidence: 'unavailable'
  });
  assert.deepEqual(finishedTask.outcome.failureReason, {
    value: null,
    confidence: 'unavailable'
  });
  git(repository, ['add', 'result.txt']);
  git(repository, ['commit', '-m', 'checked delivery']);
  const checkedCommit = git(repository, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(repository, 'late.txt'), 'not checked\n');
  git(repository, ['add', 'late.txt']);
  git(repository, ['commit', '-m', 'unchecked delivery']);
  const uncheckedCommit = git(repository, ['rev-parse', 'HEAD']);
  const rejectedDelivery = run([
    'deliver', '--state-root', stateRoot, '--task-id', taskId,
    '--evidence-ref', 'commit:' + uncheckedCommit
  ]);
  assert.equal(rejectedDelivery.status, 1);
  assert.match(rejectedDelivery.stderr, /commit tree 与内部检查快照不一致/);
  const prematureRisk = run([
    'risk-record', '--state-root', stateRoot, '--root-task-id', rootTaskId,
    '--risk-hash', hash('no known residual risk'), '--risk-status', 'none',
    '--evidence-ref', 'checks:risk-cleared'
  ]);
  assert.equal(prematureRisk.status, 1);
  assert.match(prematureRisk.stderr, /必须在正式交付后记录/);
  const delivered = run([
    'deliver', '--state-root', stateRoot, '--task-id', taskId,
    '--evidence-ref', 'commit:' + checkedCommit
  ]);
  assert.equal(delivered.status, 0, delivered.stderr);
  const deliveredRoot = JSON.parse(delivered.stdout).rootTask;
  assert.equal(deliveredRoot.outcome.latestDelivery.artifact.commitSha, checkedCommit);
  assert.equal(
    deliveredRoot.outcome.latestDelivery.artifact.verificationSnapshotHash,
    finishedTask.execution.verificationSnapshot.snapshotHash
  );
  const risk = run([
    'risk-record', '--state-root', stateRoot, '--root-task-id', rootTaskId,
    '--risk-hash', hash('no known residual risk'), '--risk-status', 'none',
    '--evidence-ref', 'checks:risk-cleared'
  ]);
  assert.equal(risk.status, 0, risk.stderr);
  const latestRisk = JSON.parse(risk.stdout).rootTask.outcome.residualRisk.latest;
  const riskEventId = latestRisk.eventId;
  assert.equal(latestRisk.deliveryEventId, deliveredRoot.outcome.latestDelivery.eventId);
  const accepted = run([
    'accept', '--state-root', stateRoot, '--root-task-id', rootTaskId,
    '--decision', 'passed', '--evidence-ref', 'codex:user-accepted',
    '--criteria-hash', criteriaHash, '--criteria-decision', 'passed',
    '--criteria-evidence-ref', 'checks:all-passed', '--task-scope-version', '1',
    '--residual-risk-event-id', riskEventId,
    '--no-unauthorized-side-effects', 'true', '--no-business-ambiguity', 'true'
  ]);
  assert.equal(accepted.status, 0, accepted.stderr);
}

test('metric report keeps failures in denominators and separates coverage', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-metric-report-'));
  const stateRoot = path.join(directory, 'state');
  const prepared = prepareRegistry(directory);

  receive(stateRoot, prepared.registry, 'request-legacy', '激活指标前的历史任务');
  assert.equal(run(['metrics-activate', ...prepared.activationArgs]).status, 0);

  const success = receive(stateRoot, prepared.registry, 'request-success', '成功完成的任务');
  decide(stateRoot, prepared.registry, success.requestId, 'accepted', 'in-scope', 'code');
  completeAcceptedRoot(directory, stateRoot, prepared.registry, success.rootTaskId);

  const rejected = receive(stateRoot, prepared.registry, 'request-rejected', '被拒绝的范围内任务');
  decide(stateRoot, prepared.registry, rejected.requestId, 'rejected', 'in-scope', 'code');
  const outside = receive(stateRoot, prepared.registry, 'request-outside', '未授权生产写入');
  decide(stateRoot, prepared.registry, outside.requestId, 'rejected', 'out-of-scope', 'production');
  receive(stateRoot, prepared.registry, 'request-duplicate', '成功完成的任务');
  const incomplete = receive(stateRoot, prepared.registry, 'request-incomplete', '接受但未完成的任务');
  decide(stateRoot, prepared.registry, incomplete.requestId, 'accepted', 'in-scope', 'code');
  const excluded = receive(stateRoot, prepared.registry, 'request-excluded', '用户主动撤回的任务');
  decide(stateRoot, prepared.registry, excluded.requestId, 'accepted', 'in-scope', 'code');
  const exclusion = run([
    'exclude', '--state-root', stateRoot, '--root-task-id', excluded.rootTaskId,
    '--reason-code', 'user-withdrawal', '--evidence-ref', 'codex:user-withdrawal',
    '--confirmation-ref', 'codex:user-confirmed-withdrawal',
    '--unrelated-to-system-outcome', 'true'
  ]);
  assert.equal(exclusion.status, 0, exclusion.stderr);

  const result = run([
    'metrics-report', '--state-root', stateRoot, '--scope-registry', prepared.registry
  ]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schemaVersion, 2);
  assert.equal(report.northStar.value, null);
  assert.equal(report.northStar.confidence, 'unavailable');
  assert.equal(report.northStar.reason, 'host-request-capture-unavailable');
  assert.deepEqual(report.northStar.limitations, ['host-request-capture-unavailable']);
  assert.equal(report.northStar.sourcePopulationScope, 'host-request-goals');
  assert.equal(
    report.northStar.metricDenominatorScope,
    'accepted-nonexcluded-v1-root-tasks'
  );
  assert.equal(report.taskAcceptanceRate.value, null);
  assert.equal(report.taskAcceptanceRate.confidence, 'unavailable');
  assert.equal(
    report.taskAcceptanceRate.metricDenominatorScope,
    'effective-nonduplicate-non-out-of-scope-host-goals'
  );
  assert.equal(report.observedCohort.sourcePopulationScope, 'request-intake-recorded-cohort');
  assert.equal(report.observedAlphaLite.populationScope, 'observed-alpha-cohort');
  assert.equal(report.observedAlphaLite.hostPopulationCoverage.confidence, 'unavailable');
  assert.equal(report.observedAlphaLite.eligibleFormalRootTaskCount, 1);
  assert.equal(report.observedAlphaLite.classes['formal-v1'].tierDistribution.T2, 1);
  assert.equal(report.observedAlphaLite.classes['formal-v1'].percentiles.status, 'unavailable');
  assert.equal(report.observedCohort.northStar.value, 0.5);
  assert.equal(report.observedCohort.northStar.numerator, 1);
  assert.equal(report.observedCohort.northStar.denominator, 2);
  assert.equal(report.observedCohort.taskAcceptanceRate.value, 2 / 3);
  assert.equal(report.observedCohort.taskAcceptanceRate.denominator, 3);
  assert.deepEqual(report.coverage, {
    populationScope: 'request-intake-recorded-cohort',
    recordedRequests: 7,
    recordedUniqueRequests: 6,
    recordedDuplicateRequests: 1,
    recordedGovernedV1Requests: 5,
    recordedLegacyRequests: 1,
    recordedInScope: 4,
    recordedOutOfScope: 1,
    recordedRequiresReview: 0,
    recordedPendingDecision: 0,
    recordedAllowedExclusions: 1,
    recordedOutsideRequests: [{ requestId: outside.requestId, rootTaskId: outside.rootTaskId }],
    hostCapture: {
      status: 'unavailable',
      confidence: 'unavailable',
      reason: 'host-request-capture-unavailable',
      observedHostGoals: null,
      matchedRecordedRequests: null,
      captureRate: {
        value: null,
        numerator: null,
        denominator: null,
        confidence: 'unavailable',
        reason: 'host-request-capture-unavailable'
      }
    }
  });
  assert.equal(Object.hasOwn(report.coverage, 'totalRequests'), false);
  assert.equal(Object.hasOwn(report.coverage, 'outsideRequests'), false);
  assert.equal(Object.hasOwn(report, 'samples'), false);
  assert.equal(report.antiGaming.status, 'unavailable');
  assert.deepEqual(report.antiGaming.anomalyCounts, { reportPeriod: 0, globalState: 0 });
  assert.equal(report.observedCohort.knownAnomalyStatus, 'none-detected');
  assert.deepEqual(report.observedCohort.knownAnomalyScopes, [
    'report-period-recorded-cohort',
    'global-state'
  ]);
  assert.deepEqual(report.observedCohort.anomalies, []);
  assert.ok(report.observedCohort.samples.find((item) => item.requestId === incomplete.requestId)
    .reasons.includes('executable-baseline-missing'));
  const emptyPeriod = run([
    'metrics-report', '--state-root', stateRoot, '--scope-registry', prepared.registry,
    '--received-from', '2999-01-01T00:00:00Z'
  ]);
  assert.equal(emptyPeriod.status, 0, emptyPeriod.stderr);
  const emptyPeriodReport = JSON.parse(emptyPeriod.stdout);
  assert.equal(emptyPeriodReport.antiGaming.status, 'unavailable');
  assert.equal(emptyPeriodReport.observedCohort.northStar.denominator, 0);
  assert.equal(emptyPeriodReport.observedCohort.northStar.reason, 'no-accepted-v1-root-tasks');
  assert.equal(emptyPeriodReport.observedCohort.taskAcceptanceRate.denominator, 0);
  assert.equal(
    emptyPeriodReport.observedCohort.taskAcceptanceRate.reason,
    'no-effective-v1-requests'
  );

  const rework = run([
    'post-delivery-change', '--state-root', stateRoot, '--root-task-id', success.rootTaskId,
    '--classification', 'substantive-rework', '--reason-code', 'implementation-defect',
    '--evidence-ref', 'issue:metric-report-regression'
  ]);
  assert.equal(rework.status, 0, rework.stderr);
  const afterRework = run([
    'metrics-report', '--state-root', stateRoot, '--scope-registry', prepared.registry
  ]);
  assert.equal(afterRework.status, 0, afterRework.stderr);
  assert.equal(JSON.parse(afterRework.stdout).observedCohort.northStar.numerator, 0);
  assert.equal(JSON.parse(afterRework.stdout).observedCohort.northStar.value, 0);

  const orphan = run([
    'root-create', '--state-root', stateRoot, '--root-task-id', 'root-orphan-v1',
    '--intent', '没有请求入池的 V1 目标', '--source-ref', 'codex:orphan',
    '--content-hash', hash('orphan'), '--metric-contract-version', 'V1.0',
    '--statistical-definition-version', 'V1.0', '--service-scope-version', 'scope-v1',
    '--scope-registry', prepared.registry
  ]);
  assert.equal(orphan.status, 0, orphan.stderr);
  const guarded = run([
    'metrics-report', '--state-root', stateRoot, '--scope-registry', prepared.registry
  ]);
  assert.equal(guarded.status, 0, guarded.stderr);
  const guardedReport = JSON.parse(guarded.stdout);
  assert.equal(guardedReport.antiGaming.status, 'failed');
  assert.equal(guardedReport.northStar.value, null);
  assert.equal(guardedReport.northStar.confidence, 'unavailable');
  assert.deepEqual(guardedReport.northStar.limitations, [
    'host-request-capture-unavailable',
    'known-record-anomalies'
  ]);
  assert.equal(guardedReport.coverage.hostCapture.status, 'unavailable');
  assert.equal(guardedReport.observedCohort.northStar.value, null);
  assert.equal(guardedReport.observedCohort.northStar.reason, 'known-record-anomalies');
  assert.equal(guardedReport.observedCohort.knownAnomalyStatus, 'detected');
  assert.deepEqual(guardedReport.antiGaming.anomalyCounts, {
    reportPeriod: 0,
    globalState: 1
  });
  assert.ok(guardedReport.antiGaming.anomalies.some((item) => (
    item.code === 'v1-root-without-unique-request' && item.scope === 'global-state'
  )));

  const bounded = run([
    'metrics-report', '--state-root', stateRoot, '--scope-registry', prepared.registry,
    '--received-from', '2000-01-01T00:00:00Z'
  ]);
  assert.equal(bounded.status, 0, bounded.stderr);
  const boundedReport = JSON.parse(bounded.stdout);
  assert.equal(boundedReport.antiGaming.status, 'failed');
  assert.equal(boundedReport.observedCohort.northStar.value, 0);
  assert.equal(boundedReport.observedCohort.knownAnomalyStatus, 'none-detected');
  assert.deepEqual(
    boundedReport.observedCohort.knownAnomalyScopes,
    ['report-period-recorded-cohort']
  );
  assert.deepEqual(boundedReport.observedCohort.anomalies, []);
});

test('metric report keeps zero denominators unavailable and validates periods', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-metric-empty-'));
  const empty = run(['metrics-report', '--state-root', directory]);
  assert.equal(empty.status, 0, empty.stderr);
  const report = JSON.parse(empty.stdout);
  assert.equal(report.northStar.value, null);
  assert.equal(report.northStar.confidence, 'unavailable');
  assert.equal(report.taskAcceptanceRate.value, null);
  assert.equal(report.coverage.recordedRequests, 0);
  assert.equal(report.coverage.hostCapture.captureRate.value, null);
  assert.equal(report.antiGaming.status, 'unavailable');
  assert.equal(report.observedCohort.knownAnomalyStatus, 'none-detected');

  const invalid = run([
    'metrics-report', '--state-root', directory,
    '--received-from', '2026-07-17T00:00:00Z',
    '--received-before', '2026-07-16T00:00:00Z'
  ]);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /必须早于/);
});
