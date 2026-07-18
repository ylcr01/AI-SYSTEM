import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildContext, existingFile, inferLocalRole } from '../40-脚本/lib/context-builder.mjs';
import { AUTHORITY_BASELINE, authorityBaselineSnapshot } from '../40-脚本/lib/authority-baseline.mjs';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';

test('context entrypoints must stay inside the repository boundary', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-context-'));
  const repository = path.join(parent, 'repository');
  fs.mkdirSync(path.join(repository, '.ai'), { recursive: true });
  fs.writeFileSync(path.join(repository, '.ai', 'guide.md'), 'guide\n');
  fs.writeFileSync(path.join(parent, 'outside.md'), 'outside\n');

  assert.equal(
    existingFile(repository, '.ai/guide.md', '.ai'),
    path.join(repository, '.ai', 'guide.md')
  );
  assert.throws(
    () => existingFile(repository, '../outside.md'),
    /路径越界/
  );
  assert.throws(
    () => existingFile(repository, 'outside.md', '.ai'),
    /路径越界/
  );
});

test('an unregistered template can infer a supported role from its local manifest', () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-context-role-'));
  fs.mkdirSync(path.join(repository, '.ai'), { recursive: true });
  fs.writeFileSync(
    path.join(repository, '.ai', 'manifest.json'),
    JSON.stringify({ schemaVersion: 1, role: 'ops' })
  );

  assert.equal(inferLocalRole(repository), 'ops');

  fs.writeFileSync(
    path.join(repository, '.ai', 'manifest.json'),
    JSON.stringify({ schemaVersion: 1, role: 'unknown-role' })
  );
  assert.equal(inferLocalRole(repository), null);
});

test('system work routes the authoritative baseline through a structured area', () => {
  const result = buildContext({
    cwd: SYSTEM_ROOT,
    intent: '实现系统生命周期入口',
    systemArea: 'lifecycle'
  });

  assert.equal(result.authorityBaseline.id, AUTHORITY_BASELINE.id);
  assert.equal(result.authorityBaseline.documentIdentity, 'AI 软件工程操作系统唯一权威目标与原则基线');
  assert.equal(result.authorityBaseline.version, 'V1.0');
  assert.equal(result.authorityBaseline.systemArea, 'lifecycle');
  assert.equal(result.authorityBaseline.changeMode, 'read-only');
  assert.ok(result.filesToRead.includes(result.authorityBaseline.path));
});

test('external work does not load the authoritative baseline', () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-external-context-'));
  const result = buildContext({ cwd: repository, intent: '修改外部项目生命周期代码' });

  assert.equal(result.authorityBaseline, null);
  assert.equal(authorityBaselineSnapshot(repository), null);
  assert.equal(result.filesToRead.some((filePath) => filePath.endsWith(AUTHORITY_BASELINE.relativePath)), false);
  assert.throws(
    () => buildContext({ cwd: repository, systemArea: 'lifecycle' }),
    /只适用于 AI 研发操作系统自身任务/
  );
});

test('context builder returns Alpha-Lite tiers without creating lifecycle state', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-alpha-context-state-'));
  const before = fs.readdirSync(stateRoot);
  const shared = {
    scopeClear: true,
    riskKnown: true,
    reversible: true,
    externalSideEffects: false,
    checksCanCover: true,
    highRiskSignals: []
  };
  const cases = [
    [{ writeTask: false, repositoryFactsRequired: false }, 'T0', null, null],
    [{ writeTask: false, repositoryFactsRequired: true }, 'T0R', null, null],
    [{
      writeTask: true,
      changeKind: 'documentation',
      lowRisk: true,
      estimatedFiles: 1,
      estimatedDiffLines: 10,
      ...shared
    }, 'T1', 'fast', 1200000],
    [{ writeTask: true, changeKind: 'bug-fix', ...shared }, 'T2', 'standard', 7200000],
    [{
      writeTask: true,
      changeKind: 'localized-maintenance',
      lowRisk: true,
      estimatedFiles: 1,
      estimatedDiffLines: 1,
      ...shared,
      highRiskSignals: ['auth-or-authorization']
    }, 'T3', 'full', 28800000]
  ];

  for (const [alphaLiteInput, tier, checkProfile, budgetMs] of cases) {
    const result = buildContext({
      cwd: SYSTEM_ROOT,
      intent: 'Alpha-Lite 上下文分类',
      systemArea: 'lifecycle',
      alphaLiteInput
    });
    assert.equal(result.alphaLite.policyId, 'alpha-lite-v1');
    assert.equal(result.alphaLite.classification.tier, tier);
    assert.equal(result.alphaLite.classification.checkProfile, checkProfile);
    assert.equal(result.alphaLite.classification.budgetMs, budgetMs);
  }
  assert.deepEqual(fs.readdirSync(stateRoot), before);
});
