import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertDecisionGateAllowsCompletion,
  evaluateDecisionGate,
  resolveDecisionGate
} from '../40-脚本/lib/decision-gate.mjs';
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

function gateInput(overrides = {}) {
  return {
    context: {
      goal: '验证通用决策门禁',
      scope: ['40-脚本'],
      behaviorChanges: []
    },
    signals: [],
    assumptions: [],
    questions: [],
    ...overrides
  };
}

test('decision gate proceeds without material signals', () => {
  const gate = evaluateDecisionGate(gateInput(), '2026-07-15T00:00:00.000Z');
  assert.equal(gate.decision, 'proceed');
  assert.equal(gate.context.goal, '验证通用决策门禁');
  assert.match(gate.decisionContextHash, /^[a-f0-9]{64}$/);
});

test('decision gate records bounded assumptions without adding another decision state', () => {
  const gate = evaluateDecisionGate(gateInput({
    signals: [{
      code: 'internal-name-inferred',
      kind: 'bounded-assumption',
      source: 'inference',
      evidenceRef: 'project code nearby'
    }],
    assumptions: ['只调整内部命名，不改变公开行为']
  }));
  assert.equal(gate.decision, 'proceed');
  assert.deepEqual(gate.reasonCodes, ['bounded-assumption']);
  assert.equal(gate.assumptions.length, 1);
});

test('material uncertainty requires a question and confirmation', () => {
  assert.throws(() => evaluateDecisionGate(gateInput({
    signals: [{
      code: 'delete-semantics',
      kind: 'material-uncertainty',
      source: 'inference'
    }]
  })), /待确认问题/);

  const gate = evaluateDecisionGate(gateInput({
    signals: [{
      code: 'delete-semantics',
      kind: 'material-uncertainty',
      source: 'inference'
    }],
    questions: [{
      id: 'delete-mode',
      question: '删除用户应该软删除还是物理删除？',
      recommendation: '软删除',
      impact: '影响恢复、审计和接口语义'
    }]
  }));
  assert.equal(gate.decision, 'confirm');
});

test('blocking signals take precedence over confirmation signals', () => {
  const gate = evaluateDecisionGate(gateInput({
    signals: [
      {
        code: 'production-change',
        kind: 'high-risk',
        source: 'policy'
      },
      {
        code: 'missing-authorization',
        kind: 'authorization-gap',
        source: 'policy'
      }
    ]
  }));
  assert.equal(gate.decision, 'blocked');
  assert.throws(() => assertDecisionGateAllowsCompletion({
    schemaVersion: 3,
    decisionGate: gate
  }, 'completed'), /blocked 决策/);
});

test('decision gate rejects plaintext credentials', () => {
  assert.throws(() => evaluateDecisionGate(gateInput({
    assumptions: ['token=should-not-be-stored']
  })), /疑似凭据/);
});

test('confirmation is bound to the current decision context hash', () => {
  const gate = evaluateDecisionGate(gateInput({
    signals: [{
      code: 'api-compatibility',
      kind: 'material-uncertainty',
      source: 'skill'
    }],
    questions: [{
      id: 'compatibility',
      question: '是否保留旧字段兼容？'
    }]
  }));
  assert.throws(() => resolveDecisionGate(gate, {
    decision: 'approve',
    decisionContextHash: 'outdated'
  }), /上下文已变更/);
  const approved = resolveDecisionGate(gate, {
    decision: 'approve',
    decisionContextHash: gate.decisionContextHash
  });
  assert.equal(approved.resolution.status, 'approved');
});

test('task lifecycle requires a gate and invalidates approval after context changes', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-decision-gate-'));
  const confirmFile = path.join(stateRoot, 'confirm.json');
  const changedFile = path.join(stateRoot, 'changed.json');
  fs.writeFileSync(confirmFile, JSON.stringify(gateInput({
    signals: [{
      code: 'public-behavior',
      kind: 'material-uncertainty',
      source: 'inference'
    }],
    questions: [{
      id: 'behavior',
      question: '是否改变公开行为？'
    }]
  })));
  fs.writeFileSync(changedFile, JSON.stringify(gateInput({
    context: {
      goal: '验证通用决策门禁',
      scope: ['40-脚本', '70-文档'],
      behaviorChanges: []
    },
    signals: [{
      code: 'public-behavior',
      kind: 'material-uncertainty',
      source: 'inference'
    }],
    questions: [{
      id: 'behavior',
      question: '是否改变公开行为？'
    }]
  })));

  const start = run([
    'start',
    '--state-root', stateRoot,
    '--cwd', SYSTEM_ROOT,
    '--intent', '验证决策门禁命令',
    '--task-type', 'system'
  ]);
  assert.equal(start.status, 0, start.stderr);
  const taskId = JSON.parse(start.stdout).task.taskId;

  const unfinished = run([
    'finish',
    '--state-root', stateRoot,
    '--task-id', taskId,
    '--status', 'completed',
    '--knowledge-decision', 'none'
  ]);
  assert.equal(unfinished.status, 1);
  assert.match(unfinished.stderr, /尚未完成变更决策门禁/);

  const gated = run([
    'gate',
    '--state-root', stateRoot,
    '--task-id', taskId,
    '--gate-file', confirmFile
  ]);
  assert.equal(gated.status, 0, gated.stderr);
  const decisionContextHash = JSON.parse(gated.stdout).task.decisionGate.decisionContextHash;
  const confirmed = run([
    'confirm',
    '--state-root', stateRoot,
    '--task-id', taskId,
    '--decision-context-hash', decisionContextHash,
    '--decision', 'approve'
  ]);
  assert.equal(confirmed.status, 0, confirmed.stderr);

  const regated = run([
    'gate',
    '--state-root', stateRoot,
    '--task-id', taskId,
    '--gate-file', changedFile
  ]);
  assert.equal(regated.status, 0, regated.stderr);
  assert.equal(JSON.parse(regated.stdout).task.decisionGate.resolution, null);

  const invalidated = run([
    'finish',
    '--state-root', stateRoot,
    '--task-id', taskId,
    '--status', 'completed',
    '--knowledge-decision', 'none'
  ]);
  assert.equal(invalidated.status, 1);
  assert.match(invalidated.stderr, /尚未获得有效确认/);
});
