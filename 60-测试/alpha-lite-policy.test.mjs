import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  alphaLiteBudgetForTier,
  classifyAlphaLiteTask,
  loadAlphaLitePolicy
} from '../40-脚本/lib/alpha-lite-policy.mjs';

const SYSTEM_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POLICY_PATH = path.join(SYSTEM_ROOT, '10-注册表', 'alpha-lite-policy.json');
const MODULE_PATH = path.join(SYSTEM_ROOT, '40-脚本', 'lib', 'alpha-lite-policy.mjs');
const policy = loadAlphaLitePolicy(POLICY_PATH);
const HIGH_RISK_SIGNALS = [
  'auth-or-authorization',
  'build-infrastructure',
  'compatibility',
  'concurrent-write-unisolated',
  'cross-repository',
  'data-migration',
  'dependency-change',
  'destructive-git',
  'external-system-write',
  'full-verification-requested',
  'irreversible-action',
  'major-risk-uncovered',
  'privacy',
  'production-environment',
  'public-api',
  'release-requested',
  'security-policy',
  'sensitive-data'
];

function writeInput(overrides = {}) {
  return {
    writeTask: true,
    changeKind: 'localized-maintenance',
    scopeClear: true,
    riskKnown: true,
    lowRisk: true,
    reversible: true,
    externalSideEffects: false,
    checksCanCover: true,
    estimatedFiles: 1,
    estimatedDiffLines: 10,
    highRiskSignals: [],
    ...overrides
  };
}

function clonePolicy() {
  return JSON.parse(JSON.stringify(policy));
}

function writePolicyFixture(value) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-lite-policy-'));
  const filePath = path.join(directory, 'policy.json');
  fs.writeFileSync(filePath, typeof value === 'string' ? value : JSON.stringify(value));
  return filePath;
}

test('general knowledge answer is T0 without lifecycle budget or checks', () => {
  assert.deepEqual(classifyAlphaLiteTask({
    writeTask: false,
    repositoryFactsRequired: false
  }, policy), {
    schemaVersion: 1,
    tier: 'T0',
    writeTask: false,
    checkProfile: null,
    budgetMs: null,
    budgetSource: null,
    budgetEvidenceReference: null,
    requiresConfirmation: false,
    reasonCodes: ['general-answer'],
    confidence: 'derived'
  });
});

test('repository audit is T0R without write checks', () => {
  const result = classifyAlphaLiteTask({
    writeTask: false,
    repositoryFactsRequired: true
  }, policy);
  assert.equal(result.tier, 'T0R');
  assert.equal(result.writeTask, false);
  assert.equal(result.checkProfile, null);
  assert.deepEqual(result.reasonCodes, ['repository-read']);
});

test('bounded Markdown correction is T1 with fast checks', () => {
  const result = classifyAlphaLiteTask(writeInput({ changeKind: 'documentation' }), policy);
  assert.equal(result.tier, 'T1');
  assert.equal(result.checkProfile, 'fast');
  assert.equal(result.budgetMs, 1200000);
  assert.equal(result.requiresConfirmation, false);
});

test('local business bug is T2 with standard checks', () => {
  const result = classifyAlphaLiteTask(writeInput({ changeKind: 'bug-fix' }), policy);
  assert.equal(result.tier, 'T2');
  assert.equal(result.checkProfile, 'standard');
  assert.equal(result.budgetMs, 7200000);
});

test('one-line permission change remains T3 with full checks', () => {
  const result = classifyAlphaLiteTask(writeInput({
    estimatedDiffLines: 1,
    highRiskSignals: ['auth-or-authorization']
  }), policy);
  assert.equal(result.tier, 'T3');
  assert.equal(result.checkProfile, 'full');
  assert.equal(result.requiresConfirmation, true);
  assert.deepEqual(result.reasonCodes, ['auth-or-authorization']);
});

test('every supported high-risk signal fails closed as T3', () => {
  for (const signal of HIGH_RISK_SIGNALS) {
    const result = classifyAlphaLiteTask(writeInput({ highRiskSignals: [signal] }), policy);
    assert.equal(result.tier, 'T3', signal);
    assert.equal(result.checkProfile, signal === 'release-requested' ? 'release' : 'full', signal);
    assert.equal(result.requiresConfirmation, true, signal);
  }
  const externalWrite = classifyAlphaLiteTask(writeInput({ externalSideEffects: true }), policy);
  assert.equal(externalWrite.tier, 'T3');
  assert.ok(externalWrite.reasonCodes.includes('external-system-write'));
});

test('unknown write risk fails closed and never becomes T1', () => {
  const result = classifyAlphaLiteTask({
    writeTask: true,
    changeKind: 'documentation',
    scopeClear: true,
    riskKnown: false,
    lowRisk: true,
    reversible: true,
    externalSideEffects: false,
    checksCanCover: true,
    estimatedFiles: 1,
    estimatedDiffLines: 1
  }, policy);
  assert.equal(result.tier, 'T3');
  assert.equal(result.requiresConfirmation, true);
  assert.equal(result.confidence, 'unavailable');
  assert.ok(result.reasonCodes.includes('risk-unknown'));
});

test('policy budgets and user-agreed authority load exactly', () => {
  assert.equal(alphaLiteBudgetForTier('T0', policy), null);
  assert.equal(alphaLiteBudgetForTier('T1', policy), 1200000);
  assert.equal(alphaLiteBudgetForTier('T2', policy), 7200000);
  assert.equal(alphaLiteBudgetForTier('T3', policy), 28800000);
  assert.equal(policy.budgetAuthority.source, 'user-agreed');
  assert.equal(
    policy.budgetAuthority.evidenceReference,
    'user:alpha-lite-plan-approved-2026-07-19'
  );
});

test('policy loading rejects unknown schema, tier, mode and invalid budgets', () => {
  const unknownSchema = clonePolicy();
  unknownSchema.schemaVersion = 2;
  assert.throws(() => loadAlphaLitePolicy(writePolicyFixture(unknownSchema)), /schemaVersion/);

  const unknownTier = clonePolicy();
  unknownTier.budgetsMs.T4 = 1;
  assert.throws(() => loadAlphaLitePolicy(writePolicyFixture(unknownTier)), /未知或缺失档位/);

  const unknownMode = clonePolicy();
  unknownMode.mode = 'historical';
  assert.throws(() => loadAlphaLitePolicy(writePolicyFixture(unknownMode)), /mode/);

  for (const invalidBudget of [0, -1, 1.5]) {
    const invalid = clonePolicy();
    invalid.budgetsMs.T2 = invalidBudget;
    assert.throws(() => loadAlphaLitePolicy(writePolicyFixture(invalid)), /正整数/);
  }
  assert.throws(() => loadAlphaLitePolicy(writePolicyFixture('{broken')), /配置加载失败/);
  assert.throws(() => alphaLiteBudgetForTier('T4', policy), /未知 Alpha-Lite 档位/);
});

test('reason codes are sorted, deduplicated and deterministic', () => {
  const input = writeInput({
    highRiskSignals: [
      'production-environment',
      'auth-or-authorization',
      'production-environment'
    ]
  });
  const first = classifyAlphaLiteTask(input, policy);
  const second = classifyAlphaLiteTask(input, policy);
  assert.deepEqual(first.reasonCodes, [
    'auth-or-authorization',
    'production-environment'
  ]);
  assert.deepEqual(second, first);
});

test('file and diff limits upgrade eligible local changes to T2, not T3', () => {
  const result = classifyAlphaLiteTask(writeInput({
    estimatedFiles: 6,
    estimatedDiffLines: 151
  }), policy);
  assert.equal(result.tier, 'T2');
  assert.deepEqual(result.reasonCodes, [
    'standard-write-task',
    't1-diff-limit-exceeded',
    't1-file-limit-exceeded'
  ]);
});

test('policy module has no Git, lifecycle or filesystem write capability', () => {
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.doesNotMatch(source, /node:child_process|spawnSync|execSync/);
  assert.doesNotMatch(source, /writeFile|appendFile|mkdir|rmSync/);
  assert.doesNotMatch(source, /task-lifecycle|task-run|decision-gate/);
  assert.doesNotMatch(source, /(?:spawnSync|execSync|execFileSync)\s*\(\s*['"]git['"]/i);
});
