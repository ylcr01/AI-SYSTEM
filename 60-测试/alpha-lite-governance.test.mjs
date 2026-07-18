import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  decideAlphaLiteEvolutionAction,
  selectAlphaLiteContext
} from '../40-脚本/lib/alpha-lite-governance.mjs';

const stableFingerprint = {
  target: 'web-admin',
  cwd: 'D:/projects/web-admin',
  gitHead: 'abc123',
  scopeHash: 'scope-1',
  ruleIdentityHash: 'rules-1'
};

test('ordinary Web bug selects only project facts and the matched Web Skill', () => {
  const result = selectAlphaLiteContext({
    confidence: 'actual',
    candidates: [
      { kind: 'root-agents', reference: 'AGENTS.md' },
      { kind: 'project-rule', reference: 'web/AGENTS.md' },
      { kind: 'project-fact', reference: 'web/src/login.ts', relevant: true },
      { kind: 'direct-test', reference: 'web/test/login.test.ts' },
      { kind: 'skill', reference: 'develop-web/SKILL.md', skillId: 'develop-web', matched: true },
      { kind: 'skill', reference: 'develop-server/SKILL.md', skillId: 'develop-server' },
      { kind: 'governance-history', reference: 'history.md' }
    ]
  });
  assert.deepEqual(result.selectedSkills, ['develop-web']);
  assert.deepEqual(result.include.map((item) => item.reference), [
    'web/test/login.test.ts',
    'web/src/login.ts',
    'web/AGENTS.md',
    'AGENTS.md',
    'develop-web/SKILL.md'
  ]);
  assert.equal(result.confidence, 'actual');
});

test('knowledge governance audit does not load the curation Skill', () => {
  const result = selectAlphaLiteContext({
    knowledgeOperation: 'audit',
    candidates: [{
      kind: 'skill',
      reference: 'curate-knowledge/SKILL.md',
      skillId: 'curate-knowledge',
      skillCategory: 'knowledge-governance',
      matched: true
    }]
  });
  assert.deepEqual(result.selectedSkills, []);
  assert.equal(result.exclude[0].reasonCode, 'knowledge-governance-not-execution');
});

test('explicit experience curation loads the knowledge governance Skill', () => {
  const result = selectAlphaLiteContext({
    knowledgeOperation: 'curate',
    candidates: [{
      kind: 'skill',
      reference: 'curate-knowledge/SKILL.md',
      skillId: 'curate-knowledge',
      skillCategory: 'knowledge-governance',
      matched: true
    }]
  });
  assert.deepEqual(result.selectedSkills, ['curate-knowledge']);
  assert.equal(result.include[0].reasonCode, 'knowledge-governance-operation');
});

test('duplicate central, project and template rules keep the most specific and newest fact', () => {
  const result = selectAlphaLiteContext({
    candidates: [
      { kind: 'root-agents', reference: 'AGENTS.md', identity: 'format-rule' },
      {
        kind: 'project-fact',
        reference: 'project/new-rule.md',
        identity: 'format-rule',
        relevant: true,
        updatedAt: '2026-07-19T10:00:00Z'
      },
      {
        kind: 'project-fact',
        reference: 'project/old-rule.md',
        identity: 'format-rule',
        relevant: true,
        updatedAt: '2026-07-18T10:00:00Z'
      },
      { kind: 'template-rule', reference: 'template/AGENTS.md', identity: 'format-rule', relevant: true }
    ]
  });
  assert.deepEqual(result.include.map((item) => item.reference), ['project/new-rule.md']);
  assert.deepEqual(result.exclude.map((item) => item.reasonCode), [
    'superseded-by-newer',
    'superseded-by-more-specific',
    'superseded-by-more-specific'
  ]);
});

test('Git HEAD or target scope changes require context refresh', () => {
  assert.equal(selectAlphaLiteContext({
    currentFingerprint: stableFingerprint,
    previousFingerprint: { ...stableFingerprint }
  }).requiresRefresh, false);
  assert.equal(selectAlphaLiteContext({
    currentFingerprint: { ...stableFingerprint, gitHead: 'def456' },
    previousFingerprint: stableFingerprint
  }).requiresRefresh, true);
  assert.equal(selectAlphaLiteContext({
    currentFingerprint: { ...stableFingerprint, scopeHash: 'scope-2' },
    previousFingerprint: stableFingerprint
  }).requiresRefresh, true);
});

test('Alpha formal promotion always fails closed', () => {
  const result = decideAlphaLiteEvolutionAction({
    mode: 'alpha',
    action: 'promote',
    evidenceClass: 'formal-effect',
    promotionAuthorized: true
  });
  assert.equal(result.allowed, false);
  assert.ok(result.reasonCodes.includes('alpha-formal-promotion-frozen'));
  assert.equal(result.requiresUserConfirmation, true);
});

test('Alpha candidate collection and descriptive evaluation remain allowed', () => {
  const collect = decideAlphaLiteEvolutionAction({
    mode: 'alpha',
    action: 'collect',
    evidenceClass: 'formal-effect'
  });
  const evaluate = decideAlphaLiteEvolutionAction({
    mode: 'alpha',
    action: 'evaluate',
    evidenceClass: 'formal-effect'
  });
  assert.equal(collect.allowed, true);
  assert.ok(collect.reasonCodes.includes('candidate-collection-allowed'));
  assert.equal(evaluate.allowed, true);
  assert.ok(evaluate.reasonCodes.includes('descriptive-evaluation-only'));
});

test('mechanical evidence is allowed only inside an explicit test fixture', () => {
  const outsideFixture = decideAlphaLiteEvolutionAction({
    mode: 'alpha',
    action: 'promote',
    evidenceClass: 'mechanical-test'
  });
  const fixture = decideAlphaLiteEvolutionAction({
    mode: 'alpha',
    action: 'promote',
    evidenceClass: 'mechanical-test',
    mechanicalFixture: true
  });
  assert.equal(outsideFixture.allowed, false);
  assert.ok(outsideFixture.reasonCodes.includes('mechanical-fixture-required'));
  assert.equal(fixture.allowed, true);
  assert.ok(fixture.reasonCodes.includes('mechanical-fixture-promotion-only'));
  assert.equal(fixture.requiresUserConfirmation, false);
});

test('reject remains allowed and rollback requires an actually promoted target', () => {
  const reject = decideAlphaLiteEvolutionAction({
    mode: 'alpha',
    action: 'reject',
    evidenceClass: 'mechanical-test'
  });
  const invalidRollback = decideAlphaLiteEvolutionAction({
    mode: 'alpha',
    action: 'rollback',
    evidenceClass: 'formal-effect'
  });
  const rollback = decideAlphaLiteEvolutionAction({
    mode: 'alpha',
    action: 'rollback',
    evidenceClass: 'formal-effect',
    targetWasPromoted: true
  });
  assert.equal(reject.allowed, true);
  assert.ok(reject.reasonCodes.includes('mechanical-rejection-preserved'));
  assert.equal(invalidRollback.allowed, false);
  assert.equal(rollback.allowed, true);
  assert.ok(rollback.reasonCodes.includes('rollback-mechanism-preserved'));
});

test('normal mode never grants promotion authority by itself', () => {
  const denied = decideAlphaLiteEvolutionAction({
    mode: 'normal',
    action: 'promote',
    evidenceClass: 'formal-effect'
  });
  const delegated = decideAlphaLiteEvolutionAction({
    mode: 'normal',
    action: 'promote',
    evidenceClass: 'formal-effect',
    promotionAuthorized: true
  });
  assert.equal(denied.allowed, false);
  assert.ok(denied.reasonCodes.includes('existing-promotion-authority-required'));
  assert.equal(delegated.allowed, true);
});

test('policy results are stable, deduplicated and the module has no filesystem or Git imports', () => {
  const input = {
    candidates: Object.freeze([
      Object.freeze({ kind: 'root-agents', reference: 'AGENTS.md' }),
      Object.freeze({ kind: 'root-agents', reference: 'AGENTS.md' })
    ]),
    currentFingerprint: Object.freeze({ ...stableFingerprint }),
    previousFingerprint: Object.freeze({ ...stableFingerprint })
  };
  Object.freeze(input);
  assert.deepEqual(selectAlphaLiteContext(input), selectAlphaLiteContext(input));
  assert.equal(selectAlphaLiteContext(input).include.length, 1);
  const source = fs.readFileSync(fileURLToPath(new URL(
    '../40-脚本/lib/alpha-lite-governance.mjs',
    import.meta.url
  )), 'utf8');
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /node:(?:fs|child_process)|\b(?:spawn|exec|git)Sync\b/);
});
