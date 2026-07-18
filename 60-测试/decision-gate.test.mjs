import crypto from 'node:crypto';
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
import {
  authorityBaselineSnapshot,
  authorityRegistryPath,
  isAuthorityProtectionPath
} from '../40-脚本/lib/authority-baseline.mjs';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';
import { authorityBaselineChanged } from '../40-脚本/lib/task-run.mjs';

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

function runGit(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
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

const AUTHORITY_BASELINE_PATH = '70-文档/10-架构/40-AI软件工程操作系统V1.0权威基线.md';

function writeEvolutionProposalFixture(stateRoot, proposalId) {
  const commitSha = runGit(SYSTEM_ROOT, ['rev-parse', 'HEAD']).trim();
  const targetFiles = [{
    path: AUTHORITY_BASELINE_PATH,
    blobHash: runGit(SYSTEM_ROOT, [
      'rev-parse', commitSha + ':' + AUTHORITY_BASELINE_PATH
    ]).trim()
  }];
  const artifact = {
    schemaVersion: 1,
    kind: 'git-target-artifact',
    repositoryIdentity: 'decision-gate-test',
    repositoryRoot: SYSTEM_ROOT,
    commitSha,
    treeHash: runGit(SYSTEM_ROOT, ['rev-parse', commitSha + '^{tree}']).trim(),
    targetFiles,
    targetFingerprint: crypto.createHash('sha256')
      .update(JSON.stringify(targetFiles))
      .digest('hex')
  };
  artifact.artifactHash = crypto.createHash('sha256')
    .update('evolution-artifact-v1\0' + JSON.stringify(artifact))
    .digest('hex');
  const proposalRoot = path.join(stateRoot, 'evolution', 'proposals');
  fs.mkdirSync(proposalRoot, { recursive: true });
  fs.writeFileSync(path.join(proposalRoot, proposalId + '.json'), JSON.stringify({
    schemaVersion: 2,
    proposalId,
    baseline: { artifact },
    candidate: { variant: 'candidate-a', artifact: null }
  }));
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

test('confirmation is invalid after the normalized environment changes', () => {
  const input = gateInput({
    context: {
      goal: '验证修宪环境绑定',
      scope: ['70-文档/10-架构'],
      behaviorChanges: ['升级宪法版本'],
      targetFiles: [AUTHORITY_BASELINE_PATH],
      environment: {
        gitRoot: SYSTEM_ROOT,
        branch: 'main',
        head: 'before',
        authorityId: 'authority-v1',
        authorityVersion: 'V1.0'
      }
    },
    signals: [{
      code: 'amendment',
      kind: 'high-risk',
      source: 'policy'
    }],
    questions: [{ id: 'approve-amendment', question: '是否修宪？' }]
  });
  const gate = evaluateDecisionGate(input);
  const changed = evaluateDecisionGate({
    ...input,
    context: {
      ...input.context,
      environment: { ...input.context.environment, head: 'after' }
    }
  });

  assert.notEqual(changed.decisionContextHash, gate.decisionContextHash);
  assert.throws(() => resolveDecisionGate(changed, {
    decision: 'approve',
    decisionContextHash: gate.decisionContextHash
  }), /上下文已变更/);
});

test('authority baseline changes are blocked for normal tasks and confirmed for amendments', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-authority-gate-'));
  const gateFile = path.join(stateRoot, 'authority.json');
  const changedGateFile = path.join(stateRoot, 'authority-changed.json');
  fs.writeFileSync(gateFile, JSON.stringify(gateInput({
    context: {
      goal: '修改 V1.0 权威基线',
      scope: ['70-文档/10-架构'],
      behaviorChanges: ['调整架构宪法'],
      targetFiles: [AUTHORITY_BASELINE_PATH]
    }
  })));
  fs.writeFileSync(changedGateFile, JSON.stringify(gateInput({
    context: {
      goal: '修改 V1.0 权威基线',
      scope: ['70-文档/10-架构', '40-脚本'],
      behaviorChanges: ['调整架构宪法'],
      targetFiles: [AUTHORITY_BASELINE_PATH]
    }
  })));

  const normalStart = run([
    'legacy-start', '--compatibility-reason', 'test', '--state-root', stateRoot, '--cwd', SYSTEM_ROOT,
    '--intent', '普通系统架构实现', '--system-area', 'architecture'
  ]);
  assert.equal(normalStart.status, 0, normalStart.stderr);
  const normalTaskId = JSON.parse(normalStart.stdout).task.taskId;
  const blocked = run([
    'gate', '--state-root', stateRoot, '--task-id', normalTaskId, '--gate-file', gateFile
  ]);
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.equal(JSON.parse(blocked.stdout).task.decisionGate.decision, 'blocked');

  const evolutionProposalId = 'evo-authority-test';
  writeEvolutionProposalFixture(stateRoot, evolutionProposalId);
  const evolutionStart = run([
    'legacy-start', '--compatibility-reason', 'test', '--state-root', stateRoot, '--cwd', SYSTEM_ROOT,
    '--intent', '自动演化尝试修改权威基线', '--system-area', 'evolution',
    '--authority-change', 'amendment', '--proposal-id', evolutionProposalId
  ]);
  assert.equal(evolutionStart.status, 0, evolutionStart.stderr);
  const evolutionTaskId = JSON.parse(evolutionStart.stdout).task.taskId;
  const evolutionBlocked = run([
    'gate', '--state-root', stateRoot, '--task-id', evolutionTaskId, '--gate-file', gateFile
  ]);
  assert.equal(evolutionBlocked.status, 0, evolutionBlocked.stderr);
  const evolutionGate = JSON.parse(evolutionBlocked.stdout).task.decisionGate;
  assert.equal(evolutionGate.decision, 'blocked');
  assert.ok(evolutionGate.signals.some((signal) => signal.code === 'authority-baseline-evolution-target'));

  const amendmentStart = run([
    'legacy-start', '--compatibility-reason', 'test', '--state-root', stateRoot, '--cwd', SYSTEM_ROOT,
    '--intent', '用户主动发起独立修宪', '--system-area', 'architecture',
    '--authority-change', 'amendment'
  ]);
  assert.equal(amendmentStart.status, 0, amendmentStart.stderr);
  const amendmentTaskId = JSON.parse(amendmentStart.stdout).task.taskId;
  const gated = run([
    'gate', '--state-root', stateRoot, '--task-id', amendmentTaskId, '--gate-file', gateFile
  ]);
  assert.equal(gated.status, 0, gated.stderr);
  const firstGate = JSON.parse(gated.stdout).task.decisionGate;
  assert.equal(firstGate.decision, 'confirm');
  assert.ok(firstGate.context.environment.head);
  const confirmed = run([
    'confirm', '--state-root', stateRoot, '--task-id', amendmentTaskId,
    '--decision-context-hash', firstGate.decisionContextHash, '--decision', 'approve'
  ]);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  const regated = run([
    'gate', '--state-root', stateRoot, '--task-id', amendmentTaskId,
    '--gate-file', changedGateFile
  ]);
  assert.equal(regated.status, 0, regated.stderr);
  assert.equal(JSON.parse(regated.stdout).task.decisionGate.resolution, null);
});

test('task completion rebuilds a tampered view before checking the authority anchor', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-authority-finish-'));
  const gateFile = path.join(stateRoot, 'ordinary.json');
  fs.writeFileSync(gateFile, JSON.stringify(gateInput({
    context: {
      goal: '修改普通生命周期实现',
      scope: ['40-脚本'],
      behaviorChanges: [],
      targetFiles: ['40-脚本/task-lifecycle.mjs']
    }
  })));
  const started = run([
    'legacy-start', '--compatibility-reason', 'test', '--state-root', stateRoot, '--cwd', SYSTEM_ROOT,
    '--intent', '普通生命周期实现', '--system-area', 'lifecycle'
  ]);
  assert.equal(started.status, 0, started.stderr);
  const startedTask = JSON.parse(started.stdout).task;
  const taskId = startedTask.taskId;
  const gated = run([
    'gate', '--state-root', stateRoot, '--task-id', taskId, '--gate-file', gateFile
  ]);
  assert.equal(gated.status, 0, gated.stderr);
  assert.equal(JSON.parse(gated.stdout).task.decisionGate.decision, 'proceed');

  const taskPath = path.join(stateRoot, 'task-runs', taskId + '.json');
  const task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
  task.baseline.authority.sha256 = '0'.repeat(64);
  fs.writeFileSync(taskPath, JSON.stringify(task, null, 2));
  const finished = run([
    'finish', '--state-root', stateRoot, '--task-id', taskId,
    '--status', 'completed', '--knowledge-decision', 'none'
  ]);
  assert.equal(finished.status, 0, finished.stderr);
  const finishedTask = JSON.parse(finished.stdout).task;
  assert.equal(finishedTask.baseline.authority.sha256, startedTask.baseline.authority.sha256);
  assert.equal(JSON.parse(fs.readFileSync(taskPath, 'utf8')).baseline.authority.sha256,
    startedTask.baseline.authority.sha256);
});

test('task completion detects a staged authority change after the worktree content is restored', () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-authority-index-'));
  const filePath = path.join(repository, ...AUTHORITY_BASELINE_PATH.split('/'));
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  runGit(repository, ['init']);
  fs.writeFileSync(filePath, 'baseline\n');
  runGit(repository, ['add', AUTHORITY_BASELINE_PATH]);
  runGit(repository, [
    '-c', 'user.name=AI RD Test',
    '-c', 'user.email=ai-rd-test@example.invalid',
    'commit', '-m', 'baseline'
  ]);
  const baselineSha256 = crypto.createHash('sha256').update('baseline\n').digest('hex');
  const baselineIndexEntry = runGit(repository, [
    'ls-files', '--stage', '--', AUTHORITY_BASELINE_PATH
  ]).trim();
  fs.writeFileSync(filePath, 'unauthorized amendment\n');
  runGit(repository, ['add', AUTHORITY_BASELINE_PATH]);
  fs.writeFileSync(filePath, 'baseline\n');
  const status = runGit(repository, ['status', '--porcelain=v1', '-z'])
    .split('\0')
    .filter(Boolean);

  assert.equal(fs.readFileSync(filePath, 'utf8'), 'baseline\n');
  assert.equal(runGit(repository, ['show', ':' + AUTHORITY_BASELINE_PATH]), 'unauthorized amendment\n');
  assert.equal(status.length, 1);
  assert.match(status[0], /^MM /);
  assert.equal(authorityBaselineChanged({
    baselineSha256,
    protectionAnchor: {
      schemaVersion: 1,
      baseline: { path: filePath, sha256: baselineSha256, indexEntry: baselineIndexEntry },
      registry: { path: filePath, sha256: baselineSha256, indexEntry: baselineIndexEntry }
    },
    status,
    gitRoot: repository
  }), true);
});

test('task-start protection anchor cannot be redirected by the current registry path', () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-authority-anchor-'));
  const baselinePath = path.join(repository, 'authority.md');
  const registryPath = path.join(repository, 'authority-registry.mjs');
  fs.writeFileSync(baselinePath, 'baseline\n');
  fs.writeFileSync(registryPath, 'registry\n');
  const protectionAnchor = {
    schemaVersion: 1,
    baseline: {
      path: baselinePath,
      sha256: crypto.createHash('sha256').update('baseline\n').digest('hex')
    },
    registry: {
      path: registryPath,
      sha256: crypto.createHash('sha256').update('registry\n').digest('hex')
    }
  };
  fs.writeFileSync(baselinePath, 'redirected authority\n');

  assert.equal(authorityBaselineChanged({
    baselineSha256: protectionAnchor.baseline.sha256,
    protectionAnchor,
    status: [],
    gitRoot: repository
  }), true);
  assert.equal(isAuthorityProtectionPath(registryPath, repository, protectionAnchor), true);

  const liveSnapshot = authorityBaselineSnapshot();
  assert.equal(liveSnapshot.protectionAnchor.schemaVersion, 1);
  assert.equal(liveSnapshot.protectionAnchor.registry.path, authorityRegistryPath());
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
    'legacy-start', '--compatibility-reason', 'test',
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

test('task completion rejects a staged out-of-scope change hidden by restored worktree content', () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-gate-index-scope-'));
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-gate-index-state-'));
  fs.mkdirSync(path.join(repository, '.ai'));
  fs.mkdirSync(path.join(repository, 'scripts'));
  fs.writeFileSync(path.join(repository, 'allowed.txt'), 'allowed\n');
  fs.writeFileSync(path.join(repository, 'outside.txt'), 'original\n');
  fs.writeFileSync(path.join(repository, 'scripts', 'check.mjs'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(repository, '.ai', 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    role: 'server',
    checks: [{
      name: 'scope-check',
      command: 'node',
      args: ['scripts/check.mjs'],
      profiles: ['full'],
      sideEffect: 'none'
    }]
  }));
  runGit(repository, ['init']);
  runGit(repository, ['config', 'user.email', 'codex@example.invalid']);
  runGit(repository, ['config', 'user.name', 'Codex Test']);
  runGit(repository, ['add', '.']);
  runGit(repository, ['commit', '-m', 'scope fixture']);

  const started = run([
    'legacy-start', '--compatibility-reason', 'test',
    '--state-root', stateRoot, '--cwd', repository,
    '--intent', '验证暂存区不能绕过 gate 修改范围', '--task-type', 'server'
  ]);
  assert.equal(started.status, 0, started.stderr);
  const taskId = JSON.parse(started.stdout).task.taskId;
  const gateFile = path.join(stateRoot, 'scope-gate.json');
  fs.writeFileSync(gateFile, JSON.stringify(gateInput({
    context: {
      goal: '只允许修改目标文件',
      scope: ['allowed.txt'],
      behaviorChanges: [],
      targetFiles: ['allowed.txt']
    }
  })));
  const gated = run([
    'gate', '--state-root', stateRoot, '--task-id', taskId, '--gate-file', gateFile
  ]);
  assert.equal(gated.status, 0, gated.stderr);

  fs.writeFileSync(path.join(repository, 'outside.txt'), 'staged-only\n');
  runGit(repository, ['add', 'outside.txt']);
  fs.writeFileSync(path.join(repository, 'outside.txt'), 'original\n');
  const rejected = run([
    'finish', '--state-root', stateRoot, '--task-id', taskId,
    '--status', 'completed', '--execute-checks', '--check-profile', 'full',
    '--knowledge-decision', 'none'
  ]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /实际修改超出 gate targetFiles: outside.txt/);
});
