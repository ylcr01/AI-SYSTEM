import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildAlphaLiteObservation,
  summarizeObservedAlphaCohort,
  validateAlphaLiteObservation
} from '../40-脚本/lib/alpha-lite-observation.mjs';

const MODULE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '40-脚本',
  'lib',
  'alpha-lite-observation.mjs'
);

function sha1(value) {
  return crypto.createHash('sha1').update(value).digest('hex');
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function clone(value) {
  return structuredClone(value);
}

function formalFixture(suffix = 'one', options = {}) {
  const requestId = 'request-alpha-' + suffix;
  const rootTaskId = 'root-alpha-' + suffix;
  const taskId = 'task-alpha-' + suffix;
  const status = options.status ?? 'completed';
  const terminal = ['completed', 'failed', 'blocked', 'cancelled'].includes(status);
  const hasDelivery = options.delivery ?? status === 'completed';
  const hasAcceptance = options.accepted ?? hasDelivery;
  const receivedAt = '2026-07-19T00:00:00.000Z';
  const executableBaselineAt = '2026-07-19T00:00:00.100Z';
  const deliveredAt = '2026-07-19T00:00:00.500Z';
  const acceptedAt = new Date(Date.parse(receivedAt)
    + (options.acceptedOffsetMs ?? 1000)).toISOString();
  const versions = {
    constitutionVersion: 'V1.0',
    metricContractVersion: 'V1.0',
    statisticalDefinitionVersion: 'V1.0',
    serviceScopeVersion: 'personal-small-team-v1'
  };
  const commitSha = sha1('commit-' + suffix);
  const treeHash = sha1('tree-' + suffix);
  const snapshotHash = sha256('snapshot-' + suffix);
  const task = {
    schemaVersion: 6,
    taskId,
    rootTaskId,
    contractBinding: { ...versions, confidence: 'actual' },
    compatibility: null,
    status,
    variant: 'baseline',
    startedAt: executableBaselineAt,
    finishedAt: terminal ? deliveredAt : null,
    alphaLite: { tier: 'T2' },
    execution: {
      checkProvenance: 'internal-execution',
      checkSummary: {
        passed: status === 'completed' ? 3 : 2,
        total: 3,
        confidence: 'actual'
      },
      verificationSnapshot: hasDelivery ? {
        source: 'internal-execution',
        snapshotHash,
        treeHash
      } : null
    },
    observability: {
      providerTokens: { value: 1200, confidence: 'actual' }
    },
    outcome: {
      firstPass: { value: null, confidence: 'unavailable' },
      reworkCount: { value: 0, confidence: 'reported' },
      userCorrections: { value: 0, confidence: 'reported' },
      durationMs: { value: 400, confidence: 'derived' },
      ...(options.failureReason ? {
        failureReason: { value: options.failureReason, confidence: 'reported' }
      } : {})
    }
  };
  const result = terminal ? {
    eventId: 'root-event-result-' + suffix,
    taskId,
    status,
    taskFinishedEventHash: sha256('finished-' + suffix),
    sourceConfidence: 'actual',
    finishedAt: deliveredAt
  } : null;
  const delivery = hasDelivery ? {
    eventId: 'root-event-delivery-' + suffix,
    taskId,
    evidenceReference: 'commit:' + commitSha,
    artifact: {
      schemaVersion: 1,
      kind: 'git-commit',
      commitSha,
      treeHash,
      verificationSnapshotHash: snapshotHash
    },
    deliveredAt
  } : null;
  const acceptance = hasAcceptance ? {
    eventId: 'root-event-acceptance-' + suffix,
    taskId,
    deliveryEventId: delivery.eventId,
    decision: options.acceptanceDecision ?? 'passed',
    source: 'user',
    evidenceReference: 'user:acceptance-' + suffix,
    recordedAt: acceptedAt
  } : null;
  const request = {
    schemaVersion: 1,
    requestId,
    rootTaskId,
    receivedAt,
    sourceReference: 'codex-task:' + suffix,
    serviceScopeVersion: versions.serviceScopeVersion,
    acceptanceCriteriaSource: 'user_defined',
    deduplication: { status: 'unique', duplicateOf: null },
    status: 'accepted',
    decision: {
      decision: 'accepted',
      scopeDecision: 'in-scope',
      scopeRuleId: 'authorized-local-engineering'
    }
  };
  const rootTask = {
    schemaVersion: 1,
    rootTaskId,
    createdAt: receivedAt,
    sourceReference: 'request:' + requestId,
    versions,
    metricContractBound: true,
    executionBaseline: {
      eventId: 'root-event-baseline-' + suffix,
      executableBaselineAt,
      acceptanceCriteriaHash: sha256('acceptance-' + suffix),
      acceptanceCriteriaSource: 'user_defined',
      scope: { currentVersion: 1, status: 'active', versions: [] },
      budget: {
        firstFrozenMs: 7200000,
        source: 'user-agreed',
        frozenAt: executableBaselineAt,
        currentSupplementalMs: 7200000,
        adjustments: []
      }
    },
    taskRunIds: [taskId],
    outcome: {
      taskRuns: {
        linked: 1,
        terminal: terminal ? 1 : 0,
        pending: terminal ? 0 : 1,
        statuses: {
          completed: status === 'completed' ? 1 : 0,
          failed: status === 'failed' ? 1 : 0,
          blocked: status === 'blocked' ? 1 : 0,
          cancelled: status === 'cancelled' ? 1 : 0
        },
        results: result ? [result] : []
      },
      deliveries: delivery ? [delivery] : [],
      acceptances: acceptance ? [acceptance] : [],
      firstFormalDelivery: delivery,
      latestDelivery: delivery,
      latestAcceptance: acceptance,
      substantiveReworkCount: 0,
      residualRisk: { latest: null, history: [] },
      postDeliveryChanges: [],
      exclusion: null
    }
  };
  return { request, rootTask, taskRuns: [task] };
}

function addCompletedTask(fixture, suffix) {
  const task = clone(fixture.taskRuns[0]);
  task.taskId = 'task-alpha-' + suffix;
  task.execution.verificationSnapshot.snapshotHash = sha256('snapshot-' + suffix);
  task.execution.verificationSnapshot.treeHash = sha1('tree-' + suffix);
  fixture.taskRuns.push(task);
  fixture.rootTask.taskRunIds.push(task.taskId);
  fixture.rootTask.outcome.taskRuns.linked += 1;
  fixture.rootTask.outcome.taskRuns.terminal += 1;
  fixture.rootTask.outcome.taskRuns.statuses.completed += 1;
  fixture.rootTask.outcome.taskRuns.results.push({
    eventId: 'root-event-result-' + suffix,
    taskId: task.taskId,
    status: 'completed',
    taskFinishedEventHash: sha256('finished-' + suffix),
    sourceConfidence: 'actual',
    finishedAt: task.finishedAt
  });
  return fixture;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

test('complete formal RootTask creates one eligible Alpha-Lite observation', () => {
  const observation = buildAlphaLiteObservation(formalFixture());
  assert.equal(observation.sampleClass, 'formal-v1');
  assert.equal(observation.eligible, true);
  assert.deepEqual(observation.exclusionReasons, []);
  assert.equal(observation.tier, 'T2');
  assert.equal(observation.firstPass.value, true);
  assert.equal(observation.durationMs.value, 1000);
  assert.equal(observation.deliveryEvidence.confidence, 'actual');
  assert.equal(observation.acceptanceEvidence.confidence, 'actual');
  assert.deepEqual(validateAlphaLiteObservation(observation), []);
});

test('multiple TaskRuns aggregate to a single RootTask sample', () => {
  const fixture = addCompletedTask(formalFixture('multi'), 'multi-second');
  const observation = buildAlphaLiteObservation(fixture);
  const summary = summarizeObservedAlphaCohort([observation]);
  assert.deepEqual(observation.taskRunIds, [
    'task-alpha-multi',
    'task-alpha-multi-second'
  ]);
  assert.equal(observation.checkSummary.value.passed, 6);
  assert.equal(summary.observedRootTaskCount, 1);
  assert.equal(summary.eligibleFormalRootTaskCount, 1);
});

test('legacy and mechanical fixtures stay isolated from formal-v1', () => {
  const legacy = formalFixture('legacy');
  legacy.request.serviceScopeVersion = 'legacy/unavailable';
  legacy.rootTask.versions.metricContractVersion = 'legacy/unavailable';
  legacy.rootTask.versions.statisticalDefinitionVersion = 'legacy/unavailable';
  legacy.rootTask.metricContractBound = false;
  legacy.taskRuns[0].compatibility = { mode: 'legacy', reason: 'bootstrap' };
  const mechanical = formalFixture('mechanical');
  mechanical.taskRuns[0].compatibility = { mode: 'legacy', reason: 'test' };
  const observations = [
    buildAlphaLiteObservation(legacy),
    buildAlphaLiteObservation(mechanical)
  ];
  const summary = summarizeObservedAlphaCohort(observations);
  assert.equal(observations[0].sampleClass, 'legacy');
  assert.equal(observations[1].sampleClass, 'mechanical-test');
  assert.equal(summary.sampleClassCounts['formal-v1'], 0);
  assert.equal(summary.classes.legacy.statisticsSampleCount, 1);
  assert.equal(summary.classes['mechanical-test'].statisticsSampleCount, 1);
});

test('missing acceptance stays unavailable without inventing success or failure', () => {
  const fixture = formalFixture('unaccepted', { accepted: false });
  const observation = buildAlphaLiteObservation(fixture);
  assert.equal(observation.eligible, true);
  assert.deepEqual(observation.acceptedAt, { value: null, confidence: 'unavailable' });
  assert.deepEqual(observation.firstPass, { value: null, confidence: 'unavailable' });
  assert.deepEqual(observation.acceptanceEvidence, {
    value: null,
    confidence: 'unavailable'
  });
});

test('failed, timed out and incomplete tasks remain in the observed formal denominator', () => {
  const failed = formalFixture('failed', { status: 'failed', delivery: false, accepted: false });
  const timedOut = formalFixture('timeout', {
    status: 'failed',
    delivery: false,
    accepted: false,
    failureReason: 'timeout'
  });
  const incomplete = formalFixture('incomplete', {
    status: 'running',
    delivery: false,
    accepted: false
  });
  const observations = [failed, timedOut, incomplete].map(buildAlphaLiteObservation);
  const summary = summarizeObservedAlphaCohort(observations);
  assert.equal(observations.every((item) => item.eligible), true);
  assert.deepEqual(observations[1].failureReason, {
    value: ['timeout'],
    confidence: 'reported'
  });
  assert.equal(observations[2].failureReason.value.includes('task-run-incomplete'), true);
  assert.equal(summary.observedRootTaskCount, 3);
  assert.equal(summary.classes['formal-v1'].statisticsSampleCount, 3);
});

test('missing tokens, intervention counts and phase times lower coverage without zero defaults', () => {
  const fixture = formalFixture('coverage', {
    status: 'running',
    delivery: false,
    accepted: false
  });
  fixture.taskRuns[0].observability.providerTokens = {
    value: null,
    confidence: 'unavailable'
  };
  fixture.taskRuns[0].outcome.userCorrections = {
    value: null,
    confidence: 'unavailable'
  };
  const observation = buildAlphaLiteObservation(fixture);
  const coverage = summarizeObservedAlphaCohort([observation])
    .classes['formal-v1'].fieldCoverage;
  assert.deepEqual(observation.providerTokens, { value: null, confidence: 'unavailable' });
  assert.deepEqual(observation.humanInterventionCount, {
    value: null,
    confidence: 'unavailable'
  });
  assert.equal(coverage.providerTokens.missing, 1);
  assert.equal(coverage.firstDeliveryAt.missing, 1);
  assert.equal(coverage.acceptedAt.missing, 1);
});

test('acceptance that does not bind the latest delivery fails closed', () => {
  const fixture = formalFixture('mismatch');
  fixture.rootTask.outcome.acceptances[0].deliveryEventId = 'root-event-delivery-old';
  fixture.rootTask.outcome.latestAcceptance = fixture.rootTask.outcome.acceptances[0];
  const observation = buildAlphaLiteObservation(fixture);
  assert.equal(observation.eligible, false);
  assert.equal(observation.exclusionReasons.includes(
    'acceptance-latest-delivery-mismatch'
  ), true);
  assert.equal(observation.acceptanceEvidence.confidence, 'unavailable');
});

test('percentiles require five available samples and use the documented nearest-rank rule', () => {
  const observations = [1000, 2000, 3000, 4000, 5000].map((offset, index) => (
    buildAlphaLiteObservation(formalFixture('p' + index, { acceptedOffsetMs: offset }))
  ));
  const four = summarizeObservedAlphaCohort(observations.slice(0, 4))
    .classes['formal-v1'].percentiles;
  const five = summarizeObservedAlphaCohort(observations)
    .classes['formal-v1'].percentiles;
  assert.equal(four.status, 'unavailable');
  assert.deepEqual(four.fields, {});
  assert.equal(five.status, 'descriptive-only');
  assert.equal(five.fields.durationMs.p50, 3000);
  assert.equal(five.fields.durationMs.p90, 5000);
  assert.equal(five.fields.durationMs.p95, 5000);
});

test('input order does not change projection or cohort summary', () => {
  const forward = addCompletedTask(formalFixture('order'), 'order-second');
  const reversed = clone(forward);
  reversed.taskRuns.reverse();
  reversed.rootTask.taskRunIds.reverse();
  reversed.rootTask.outcome.taskRuns.results.reverse();
  const first = buildAlphaLiteObservation(forward);
  const second = buildAlphaLiteObservation(reversed);
  assert.deepEqual(second, first);
  const another = buildAlphaLiteObservation(formalFixture('another'));
  assert.deepEqual(
    summarizeObservedAlphaCohort([first, another]),
    summarizeObservedAlphaCohort([another, second])
  );
});

test('projection is input-only and has no state, file or Git side effects', () => {
  const fixture = deepFreeze(formalFixture('pure'));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-lite-pure-'));
  const before = fs.readdirSync(directory);
  const first = buildAlphaLiteObservation(fixture);
  const second = buildAlphaLiteObservation(fixture);
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.deepEqual(second, first);
  assert.deepEqual(fs.readdirSync(directory), before);
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(/);
});

test('duplicate RootTask observations and mixed variants are excluded from summary statistics', () => {
  const baseline = buildAlphaLiteObservation(formalFixture('duplicate'));
  const candidate = clone(baseline);
  candidate.variant = 'candidate';
  const summary = summarizeObservedAlphaCohort([baseline, candidate]);
  assert.equal(summary.observedRootTaskCount, 1);
  assert.equal(summary.includedRootTaskCount, 0);
  assert.deepEqual(summary.exclusions, [{
    rootTaskId: baseline.rootTaskId,
    reasons: ['duplicate-root-task', 'mixed-root-variants']
  }]);
});
