import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertAlphaLiteCheckPolicy,
  selectAlphaLiteCheckPolicy
} from '../40-脚本/lib/alpha-lite-check-policy.mjs';

const TASK_ID = 'task-alpha-lite-c';
const SNAPSHOT_HASH = 'snapshot-1';
const PLAN_HASH = 'plan-1';

function decide(input) {
  const decision = selectAlphaLiteCheckPolicy({ phase: 'final', ...input });
  assert.equal(assertAlphaLiteCheckPolicy(decision), decision);
  return decision;
}

function previousCheck(overrides = {}) {
  return {
    taskId: TASK_ID,
    phase: 'final',
    provenance: 'internal',
    confidence: 'actual',
    snapshotHash: SNAPSHOT_HASH,
    planHash: PLAN_HASH,
    status: 'passed',
    failedCheckNames: [],
    ...overrides
  };
}

test('T0 and T0R do not select a write-task check profile', () => {
  for (const tier of ['T0', 'T0R']) {
    const decision = decide({ tier, changeKinds: [] });
    assert.equal(decision.requestedProfile, null);
    assert.equal(decision.effectiveProfile, null);
    assert.equal(decision.confidence, 'unavailable');
  }
});

test('T1 documentation and static metadata select fast', () => {
  assert.equal(decide({ tier: 'T1', changeKinds: ['documentation'] }).effectiveProfile, 'fast');
  assert.equal(decide({
    tier: 'T1',
    changeKinds: ['static-metadata', 'documentation']
  }).effectiveProfile, 'fast');
});

test('T1 runtime code and T2 select standard', () => {
  assert.equal(decide({ tier: 'T1', changeKinds: ['runtime-code'] }).effectiveProfile, 'standard');
  assert.equal(decide({ tier: 'T1', changeKinds: [] }).effectiveProfile, 'standard');
  assert.equal(decide({ tier: 'T2', changeKinds: ['documentation'] }).effectiveProfile, 'standard');
});

test('T3 selects full and only an explicit release request selects release', () => {
  const highRisk = decide({ tier: 'T3', changeKinds: ['runtime-code'] });
  assert.equal(highRisk.requestedProfile, 'full');
  assert.equal(highRisk.effectiveProfile, 'full');
  assert.deepEqual(highRisk.nonDowngradableReasonCodes, ['tier-t3']);

  const release = decide({
    tier: 'T3',
    changeKinds: ['runtime-code'],
    releaseRequested: true
  });
  assert.equal(release.requestedProfile, 'release');
  assert.equal(release.effectiveProfile, 'release');
  assert.deepEqual(release.nonDowngradableReasonCodes, ['release-requested', 'tier-t3']);
});

test('every named high-risk signal fails closed to full even for a one-line change', () => {
  const signals = [
    'authentication',
    'authorization',
    'permission',
    'security',
    'secret',
    'privacy',
    'sensitive-data',
    'database-migration',
    'data-migration',
    'destructive-operation',
    'public-api',
    'compatibility',
    'shared-infrastructure',
    'dependency',
    'build-configuration',
    'ci-infrastructure',
    'cross-repository-contract',
    'production-side-effect',
    'external-side-effect',
    'authority-baseline',
    'automatic-execution-rule'
  ];

  for (const signal of signals) {
    const decision = decide({
      tier: 'T1',
      changeKinds: ['runtime-code'],
      changeSize: 1,
      riskSignals: [signal]
    });
    assert.equal(decision.effectiveProfile, 'full', signal);
    assert.deepEqual(decision.escalationReasonCodes, [signal]);
    assert.deepEqual(decision.nonDowngradableReasonCodes, [signal]);
  }
});

test('unknown risk signals, unknown impacts, and shared files fail closed to full', () => {
  const unknown = decide({
    tier: 'T2',
    changeKinds: ['runtime-code'],
    riskSignals: ['new-risk-kind'],
    unknownImpacts: true
  });
  assert.equal(unknown.effectiveProfile, 'full');
  assert.deepEqual(unknown.nonDowngradableReasonCodes, [
    'unknown-impacts',
    'unrecognized-risk-signal'
  ]);

  const shared = decide({
    tier: 'T2',
    changeKinds: ['runtime-code'],
    sharedFiles: ['40-脚本/lib/shared.mjs']
  });
  assert.equal(shared.effectiveProfile, 'full');
  assert.deepEqual(shared.nonDowngradableReasonCodes, ['shared-files']);
});

test('missing required checks cannot be filtered by a lower profile', () => {
  const decision = decide({
    tier: 'T1',
    changeKinds: ['documentation'],
    requiredChecksMissing: true
  });
  assert.equal(decision.requestedProfile, 'fast');
  assert.equal(decision.effectiveProfile, 'full');
  assert.deepEqual(decision.nonDowngradableReasonCodes, ['required-checks-missing']);
});

test('same TaskRun, snapshot, and plan actual internal final is duplicate', () => {
  const decision = decide({
    tier: 'T2',
    changeKinds: ['runtime-code'],
    taskId: TASK_ID,
    snapshotHash: SNAPSHOT_HASH,
    planHash: PLAN_HASH,
    previousCheck: previousCheck()
  });
  assert.equal(decision.duplicateFinal, true);
  assert.equal(decision.confidence, 'actual');
});

test('external checks and mismatched TaskRun, snapshot, or plan are not reusable', () => {
  const variants = [
    previousCheck({ provenance: 'external' }),
    previousCheck({ taskId: 'task-other' }),
    previousCheck({ snapshotHash: 'snapshot-other' }),
    previousCheck({ planHash: 'plan-other' })
  ];
  for (const summary of variants) {
    const decision = decide({
      tier: 'T2',
      changeKinds: ['runtime-code'],
      taskId: TASK_ID,
      snapshotHash: SNAPSHOT_HASH,
      planHash: PLAN_HASH,
      previousCheck: summary
    });
    assert.equal(decision.duplicateFinal, false);
  }
});

test('unchanged code and plan can suggest rerunning only failed checks', () => {
  const decision = decide({
    tier: 'T2',
    changeKinds: ['runtime-code'],
    taskId: TASK_ID,
    snapshotHash: SNAPSHOT_HASH,
    planHash: PLAN_HASH,
    previousCheck: previousCheck({
      status: 'failed',
      failedCheckNames: ['unit-test']
    })
  });
  assert.equal(decision.duplicateFinal, true);
  assert.equal(decision.rerunFailedOnly, true);
});

test('code, plan, or shared prerequisite changes disable failed-only reruns', () => {
  const variants = [
    { snapshotHash: 'snapshot-new' },
    { planHash: 'plan-new' },
    { sharedPrerequisitesChanged: true }
  ];
  for (const variant of variants) {
    const decision = decide({
      tier: 'T2',
      changeKinds: ['runtime-code'],
      taskId: TASK_ID,
      snapshotHash: SNAPSHOT_HASH,
      planHash: PLAN_HASH,
      previousCheck: previousCheck({
        status: 'failed',
        failedCheckNames: ['unit-test'],
        ...variant
      }),
      ...(variant.sharedPrerequisitesChanged === true ? variant : {})
    });
    assert.equal(decision.rerunFailedOnly, false);
  }
});

test('reason codes are stably sorted and deduplicated', () => {
  const decision = decide({
    tier: 'T2',
    changeKinds: ['runtime-code'],
    riskSignals: [
      { code: 'permission' },
      'authentication',
      'permission'
    ],
    sharedFiles: true,
    unknownImpacts: true
  });
  assert.deepEqual(decision.escalationReasonCodes, [
    'authentication',
    'permission',
    'shared-files',
    'unknown-impacts'
  ]);
  assert.deepEqual(decision.nonDowngradableReasonCodes, decision.escalationReasonCodes);
});

test('module rejects invalid decisions and has no execution, filesystem, or Git imports', () => {
  assert.throws(
    () => assertAlphaLiteCheckPolicy({ schemaVersion: 1 }),
    /phase 无效/
  );
  assert.throws(
    () => assertAlphaLiteCheckPolicy({
      ...decide({ tier: 'T2', changeKinds: ['runtime-code'] }),
      nonDowngradableReasonCodes: ['z', 'a']
    }),
    /稳定排序且去重/
  );
  assert.throws(
    () => assertAlphaLiteCheckPolicy({
      ...decide({ tier: 'T3', changeKinds: ['runtime-code'] }),
      effectiveProfile: 'fast'
    }),
    /不得降低请求 profile/
  );

  const source = fs.readFileSync(
    new URL('../40-脚本/lib/alpha-lite-check-policy.mjs', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /from ['"]node:(?:fs|child_process)['"]/);
  assert.doesNotMatch(source, /\b(?:spawn|spawnSync|exec|execFile|writeFile|git)\b/);
});
