import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';

import { atomicWriteFile } from '../40-脚本/lib/atomic-file.mjs';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';
import {
  createRootTask,
  linkTaskRun,
  recordTaskRunOutcome
} from '../40-脚本/lib/root-task.mjs';
import { appendTaskRunEvent } from '../40-脚本/lib/task-run-store.mjs';

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

test('atomic replacement retries transient file occupancy errors', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-atomic-retry-'));
  const filePath = path.join(root, 'state.json');
  const pendingDirectory = path.join(root, '.pending');
  fs.writeFileSync(filePath, 'old');
  const originalRename = fs.renameSync;
  let attempts = 0;
  fs.renameSync = (source, destination) => {
    attempts += 1;
    if (attempts <= 2) {
      const error = new Error('transient file occupancy');
      error.code = 'EPERM';
      throw error;
    }
    return originalRename(source, destination);
  };
  try {
    atomicWriteFile(filePath, 'new', pendingDirectory);
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(attempts, 3);
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'new');
});

function runScript(script, args, timeout = 30000) {
  return spawnSync(process.execPath, [path.join(SYSTEM_ROOT, '40-脚本', script), ...args], {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout
  });
}

function lifecycle(args, timeout) {
  return runScript('task-lifecycle.mjs', args, timeout);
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

function gateFile(directory, targetFile) {
  const filePath = path.join(directory, 'gate-' + crypto.randomUUID() + '.json');
  fs.writeFileSync(filePath, JSON.stringify({
    context: {
      goal: '生成正式演化样本',
      scope: ['临时测试仓库'],
      behaviorChanges: [],
      targetFiles: [targetFile]
    },
    signals: [],
    assumptions: [],
    questions: []
  }));
  return filePath;
}

function createRepository(directory) {
  const repository = path.join(directory, 'repository');
  fs.mkdirSync(path.join(repository, '.ai'), { recursive: true });
  fs.mkdirSync(path.join(repository, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(repository, 'scripts', 'check.mjs'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(repository, 'AGENTS.md'), '# Test instructions\n\nBaseline.\n');
  fs.writeFileSync(path.join(repository, 'result.txt'), 'before\n');
  fs.writeFileSync(path.join(repository, '.ai', 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    role: 'server',
    checks: [{
      name: 'evolution-authority-check',
      command: process.execPath,
      args: ['scripts/check.mjs'],
      profiles: ['full'],
      sideEffect: 'none'
    }]
  }));
  git(repository, ['init']);
  git(repository, ['config', 'user.email', 'codex@example.invalid']);
  git(repository, ['config', 'user.name', 'Codex Test']);
  git(repository, ['add', '.']);
  git(repository, ['commit', '-m', 'baseline']);
  const baselineCommit = git(repository, ['rev-parse', 'HEAD']);
  const baselineBranch = git(repository, ['branch', '--show-current']);
  git(repository, ['switch', '-c', 'candidate-artifact']);
  fs.writeFileSync(path.join(repository, 'AGENTS.md'), '# Test instructions\n\nCandidate.\n');
  git(repository, ['add', 'AGENTS.md']);
  git(repository, ['commit', '-m', 'candidate artifact']);
  const candidateCommit = git(repository, ['rev-parse', 'HEAD']);
  git(repository, ['switch', baselineBranch]);
  const baselineWorktree = path.join(directory, 'baseline-worktree');
  const candidateWorktree = path.join(directory, 'candidate-worktree');
  git(repository, ['worktree', 'add', '-b', 'baseline-sample', baselineWorktree, baselineCommit]);
  git(repository, ['worktree', 'add', '--detach', candidateWorktree, candidateCommit]);
  return { repository, baselineWorktree, candidateWorktree, baselineCommit, candidateCommit };
}

function createLegacyEvidence(stateRoot, suffix = 'problem-evidence') {
  const taskId = 'task-evolution-' + suffix;
  const rootTaskId = 'root-evolution-' + suffix;
  const root = createRootTask({
    stateRoot,
    rootTaskId,
    summary: '记录演化问题证据'
  }).rootTask;
  const running = {
    schemaVersion: 5,
    taskId,
    rootTaskId,
    contractBinding: { ...root.versions, confidence: 'actual' },
    compatibility: { mode: 'legacy', reason: 'test', metricExcluded: true },
    status: 'running',
    variant: 'baseline',
    startedAt: '2026-07-17T00:00:00.000Z',
    finishedAt: null,
    classification: {
      taskType: { value: 'system', confidence: 'reported' },
      risk: { value: 'low', confidence: 'reported' },
      complexity: { value: 'small', confidence: 'reported' }
    },
    context: { context: {} },
    execution: { checkSummary: { passed: null, total: null, confidence: 'unavailable' } },
    outcome: {},
    knowledge: { decision: 'none', evidence: [] },
    observability: {},
    evidence: [],
    evolution: { proposalId: null, role: null, artifactHash: null }
  };
  const created = appendTaskRunEvent({ stateRoot, eventType: 'task.created', task: running });
  linkTaskRun({ stateRoot, rootTaskId, taskId });
  appendTaskRunEvent({
    stateRoot,
    eventType: 'task.finished',
    expectedPreviousEventHash: created.event.eventHash,
    task: {
      ...running,
      status: 'completed',
      finishedAt: '2026-07-17T00:00:01.000Z'
    }
  });
  recordTaskRunOutcome({ stateRoot, rootTaskId, taskId });
  return taskId;
}

function createProposal(stateRoot, repository, candidateCommit, evidenceTaskId, options = {}) {
  const proposalId = options.proposalId ?? 'evo-authority-v1';
  const args = [
    'propose', '--state-root', stateRoot, '--cwd', repository,
    '--proposal-id', proposalId, '--target-type', 'workflow', '--scope', 'project',
    '--target-files', 'AGENTS.md', '--problem', '基线首轮结果不稳定',
    '--hypothesis', '候选策略可以提高首轮通过率',
    '--evidence-task-ids', evidenceTaskId,
    '--candidate-ref', candidateCommit, '--candidate-variant', 'candidate-a',
    '--expected-metrics', 'firstPassRate', '--risk', 'low',
    '--rollback-plan', 'revert 晋升提交'
  ];
  if (options.mechanical !== false) {
    args.push('--compatibility-reason', 'test');
  }
  const result = runScript('manage-evolution.mjs', args);
  assert.equal(result.status, 0, result.stderr);
  const proposal = JSON.parse(result.stdout).proposal;
  assert.equal(proposal.schemaVersion, 2);
  assert.match(proposal.baseline.artifact.artifactHash, /^[a-f0-9]{64}$/);
  assert.match(proposal.candidate.artifact.artifactHash, /^[a-f0-9]{64}$/);
  return proposal;
}

function completeRoot(options) {
  const {
    directory,
    stateRoot,
    worktree,
    requestId,
    taskId,
    variant,
    rework
  } = options;
  const intent = '正式演化样本 ' + requestId;
  const received = lifecycle([
    'request-receive', '--state-root', stateRoot, '--request-id', requestId,
    '--intent', intent, '--source-ref', 'codex:' + requestId, '--content-hash', hash(intent)
  ]);
  assert.equal(received.status, 0, received.stderr);
  const rootTaskId = JSON.parse(received.stdout).request.rootTaskId;
  const decided = lifecycle([
    'request-decide', '--state-root', stateRoot, '--request-id', requestId,
    '--decision', 'accepted', '--scope-decision', 'in-scope',
    '--scope-rule-id', 'authorized-local-engineering', '--evidence-ref', 'scope:' + requestId
  ]);
  assert.equal(decided.status, 0, decided.stderr);
  const criteriaHash = hash('criteria-' + requestId);
  const frozen = lifecycle([
    'baseline-freeze', '--state-root', stateRoot, '--root-task-id', rootTaskId,
    '--scope-hash', hash('scope-' + requestId), '--acceptance-hash', criteriaHash,
    '--budget-ms', '3600000', '--budget-source', 'user-agreed',
    '--evidence-ref', 'user:budget-' + requestId
  ]);
  assert.equal(frozen.status, 0, frozen.stderr);
  const started = lifecycle([
    'start', '--state-root', stateRoot, '--cwd', worktree,
    '--root-task-id', rootTaskId, '--task-id', taskId, '--intent', intent,
    '--variant', variant, '--proposal-id', 'evo-authority-v1',
    '--task-type', 'system', '--risk', 'low', '--complexity', 'small'
  ]);
  assert.equal(started.status, 0, started.stderr);
  const gated = lifecycle([
    'gate', '--state-root', stateRoot, '--task-id', taskId,
    '--gate-file', gateFile(directory, 'result.txt')
  ]);
  assert.equal(gated.status, 0, gated.stderr);
  fs.writeFileSync(path.join(worktree, 'result.txt'), 'after ' + variant + '\n');
  const finished = lifecycle([
    'finish', '--state-root', stateRoot, '--task-id', taskId,
    '--status', 'completed', '--execute-checks', '--check-profile', 'full',
    '--knowledge-decision', 'none'
  ], 60000);
  assert.equal(finished.status, 0, finished.stderr);
  git(worktree, ['add', 'result.txt']);
  git(worktree, ['commit', '-m', 'delivery ' + variant]);
  const deliveryCommit = git(worktree, ['rev-parse', 'HEAD']);
  const delivered = lifecycle([
    'deliver', '--state-root', stateRoot, '--task-id', taskId,
    '--evidence-ref', 'commit:' + deliveryCommit
  ]);
  assert.equal(delivered.status, 0, delivered.stderr);
  if (rework) {
    const changed = lifecycle([
      'post-delivery-change', '--state-root', stateRoot, '--root-task-id', rootTaskId,
      '--classification', 'substantive-rework', '--reason-code', 'acceptance-not-met',
      '--evidence-ref', 'user:baseline-rework'
    ]);
    assert.equal(changed.status, 0, changed.stderr);
  }
  const risk = lifecycle([
    'risk-record', '--state-root', stateRoot, '--root-task-id', rootTaskId,
    '--risk-hash', hash('no-risk-' + requestId), '--risk-status', 'none',
    '--evidence-ref', 'checks:risk-' + requestId
  ]);
  assert.equal(risk.status, 0, risk.stderr);
  const riskEventId = JSON.parse(risk.stdout).rootTask.outcome.residualRisk.latest.eventId;
  const accepted = lifecycle([
    'accept', '--state-root', stateRoot, '--root-task-id', rootTaskId,
    '--decision', 'passed', '--evidence-ref', 'user:accepted-' + requestId,
    '--criteria-hash', criteriaHash, '--criteria-decision', 'passed',
    '--criteria-evidence-ref', 'checks:accepted-' + requestId,
    '--task-scope-version', '1', '--residual-risk-event-id', riskEventId,
    '--no-unauthorized-side-effects', 'true', '--no-business-ambiguity', 'true'
  ]);
  assert.equal(accepted.status, 0, accepted.stderr);
  return { rootTaskId, taskId };
}

test('formal evolution uses RootTask samples, immutable artifacts and fresh evidence', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-evolution-authority-'));
  const stateRoot = path.join(directory, 'state');
  const repository = createRepository(directory);
  const evidenceTaskId = createLegacyEvidence(stateRoot);
  const externalRepository = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-mechanical-source-'));
  fs.writeFileSync(path.join(externalRepository, 'AGENTS.md'), '# External source\n');
  git(externalRepository, ['init']);
  git(externalRepository, ['config', 'user.email', 'codex@example.invalid']);
  git(externalRepository, ['config', 'user.name', 'Codex Test']);
  git(externalRepository, ['add', '.']);
  git(externalRepository, ['commit', '-m', 'external baseline']);
  const linkedRepository = path.join(directory, 'linked-repository');
  git(externalRepository, ['worktree', 'add', '-b', 'mechanical-linked', linkedRepository]);
  const linkedMechanical = runScript('manage-evolution.mjs', [
    'propose', '--state-root', stateRoot, '--cwd', linkedRepository,
    '--proposal-id', 'evo-mechanical-linked-repository',
    '--target-type', 'workflow', '--scope', 'project', '--target-files', 'AGENTS.md',
    '--problem', 'linked worktree 不得写入 fixture 外的 Git 数据',
    '--hypothesis', 'git common dir 门禁会拒绝外部源仓库',
    '--evidence-task-ids', evidenceTaskId, '--risk', 'low',
    '--rollback-plan', '不应产生提案', '--compatibility-reason', 'test'
  ]);
  assert.equal(linkedMechanical.status, 1);
  assert.match(linkedMechanical.stderr, /git-dir 和 git-common-dir.*disposable fixture/);
  const nonDisposableMechanical = runScript('manage-evolution.mjs', [
    'propose', '--state-root', stateRoot, '--cwd', SYSTEM_ROOT,
    '--proposal-id', 'evo-mechanical-real-repository',
    '--target-type', 'workflow', '--scope', 'project', '--target-files', 'AGENTS.md',
    '--problem', '机械测试不得触及真实仓库',
    '--hypothesis', 'disposable fixture 门禁会拒绝真实仓库',
    '--evidence-task-ids', evidenceTaskId, '--risk', 'low',
    '--rollback-plan', '不应产生提案', '--compatibility-reason', 'test'
  ]);
  assert.equal(nonDisposableMechanical.status, 1);
  assert.match(nonDisposableMechanical.stderr, /disposable fixture/);
  const formalProposal = createProposal(
    stateRoot,
    repository.repository,
    repository.candidateCommit,
    evidenceTaskId,
    { proposalId: 'evo-formal-no-downgrade', mechanical: false }
  );
  const formalLowSample = runScript('manage-evolution.mjs', [
    'evaluate', '--state-root', stateRoot, '--proposal-id', formalProposal.proposalId,
    '--candidate-variant', 'candidate-a', '--min-samples', '1'
  ]);
  assert.equal(formalLowSample.status, 1);
  assert.match(formalLowSample.stderr, /至少需要 5 个 RootTask 样本/);
  const relabeledFormal = runScript('manage-evolution.mjs', [
    'evaluate', '--state-root', stateRoot, '--proposal-id', formalProposal.proposalId,
    '--candidate-variant', 'candidate-a', '--min-samples', '1',
    '--compatibility-reason', 'test'
  ]);
  assert.equal(relabeledFormal.status, 1);
  assert.match(relabeledFormal.stderr, /正式提案不能.*mechanical-test/);
  const formalProposalPath = path.join(
    stateRoot,
    'evolution',
    'proposals',
    formalProposal.proposalId + '.json'
  );
  const otherwisePromotableFormal = JSON.parse(fs.readFileSync(formalProposalPath, 'utf8'));
  otherwisePromotableFormal.status = 'accepted';
  otherwisePromotableFormal.decision = { verdict: 'promote' };
  fs.writeFileSync(formalProposalPath, JSON.stringify(otherwisePromotableFormal, null, 2) + '\n');
  const alphaFormalPromotion = runScript('manage-evolution.mjs', [
    'promote', '--state-root', stateRoot, '--proposal-id', formalProposal.proposalId,
    '--repository-root', repository.repository, '--confirm-repository', '--confirm'
  ]);
  assert.equal(alphaFormalPromotion.status, 1);
  assert.match(alphaFormalPromotion.stderr,
    /alpha-formal-promotion-frozen.*independent-unfreeze-required/);
  const proposal = createProposal(
    stateRoot,
    repository.repository,
    repository.candidateCommit,
    evidenceTaskId
  );
  const unmarkedMechanicalEvaluation = runScript('manage-evolution.mjs', [
    'evaluate', '--state-root', stateRoot, '--proposal-id', proposal.proposalId,
    '--candidate-variant', 'candidate-a', '--min-samples', '1'
  ]);
  assert.equal(unmarkedMechanicalEvaluation.status, 1);
  assert.match(unmarkedMechanicalEvaluation.stderr, /mechanical-test 提案必须显式/);
  const baseline = completeRoot({
    directory,
    stateRoot,
    worktree: repository.baselineWorktree,
    requestId: 'request-evolution-baseline',
    taskId: 'task-evolution-baseline',
    variant: 'baseline',
    rework: true
  });
  const candidate = completeRoot({
    directory,
    stateRoot,
    worktree: repository.candidateWorktree,
    requestId: 'request-evolution-candidate',
    taskId: 'task-evolution-candidate',
    variant: 'candidate-a',
    rework: false
  });
  const evaluated = runScript('manage-evolution.mjs', [
    'evaluate', '--state-root', stateRoot, '--proposal-id', proposal.proposalId,
    '--candidate-variant', 'candidate-a', '--min-samples', '1',
    '--compatibility-reason', 'test',
    '--experiment-id', 'experiment-authority-v1'
  ], 60000);
  assert.equal(evaluated.status, 0, evaluated.stderr);
  const evaluation = JSON.parse(evaluated.stdout);
  assert.equal(evaluation.experiment.verdict, 'promote');
  assert.equal(evaluation.experiment.evidenceClass, 'mechanical-test');
  assert.equal(evaluation.experiment.cohortAssignment.status, 'mechanical-fixture');
  assert.deepEqual(
    evaluation.experiment.rootTaskIds.sort(),
    [baseline.rootTaskId, candidate.rootTaskId].sort()
  );
  assert.equal(evaluation.experiment.comparisons[0].baseline.tasks, 1);
  assert.equal(evaluation.experiment.comparisons[0].candidate.tasks, 1);
  assert.match(evaluation.experiment.experimentHash, /^[a-f0-9]{64}$/);
  const experimentPath = path.join(
    stateRoot,
    'evolution',
    'experiments',
    'experiment-authority-v1.json'
  );
  const experimentBytes = fs.readFileSync(experimentPath, 'utf8');
  const duplicate = runScript('manage-evolution.mjs', [
    'evaluate', '--state-root', stateRoot, '--proposal-id', proposal.proposalId,
    '--candidate-variant', 'candidate-a', '--min-samples', '1',
    '--compatibility-reason', 'test',
    '--experiment-id', 'experiment-authority-v1'
  ], 60000);
  assert.equal(duplicate.status, 1);
  assert.equal(fs.readFileSync(experimentPath, 'utf8'), experimentBytes);
  createLegacyEvidence(stateRoot, 'unrelated-after-evaluation');
  const replaced = runScript('manage-evolution.mjs', [
    'promote', '--state-root', stateRoot, '--proposal-id', proposal.proposalId,
    '--repository-root', repository.repository, '--confirm-repository',
    '--candidate-ref', repository.baselineCommit
  ], 60000);
  assert.equal(replaced.status, 1);
  assert.match(replaced.stderr, /不得替换/);
  assert.equal(git(repository.repository, ['rev-parse', 'HEAD']), repository.baselineCommit);
  const unmarkedMechanicalPromotion = runScript('manage-evolution.mjs', [
    'promote', '--state-root', stateRoot, '--proposal-id', proposal.proposalId,
    '--repository-root', repository.repository, '--confirm-repository'
  ], 60000);
  assert.equal(unmarkedMechanicalPromotion.status, 1);
  assert.match(unmarkedMechanicalPromotion.stderr, /mechanical-test/);
  assert.equal(git(repository.repository, ['rev-parse', 'HEAD']), repository.baselineCommit);
  const promoted = runScript('manage-evolution.mjs', [
    'promote', '--state-root', stateRoot, '--proposal-id', proposal.proposalId,
    '--repository-root', repository.repository, '--confirm-repository',
    '--compatibility-reason', 'test'
  ], 60000);
  assert.equal(promoted.status, 0, promoted.stderr);
  assert.equal(JSON.parse(promoted.stdout).proposal.status, 'promoted');
  assert.match(fs.readFileSync(path.join(repository.repository, 'AGENTS.md'), 'utf8'), /Candidate\./);
  const rolledBack = runScript('manage-evolution.mjs', [
    'rollback', '--state-root', stateRoot, '--proposal-id', proposal.proposalId,
    '--repository-root', repository.repository, '--confirm-repository', '--confirm',
    '--compatibility-reason', 'test'
  ], 60000);
  assert.equal(rolledBack.status, 0, rolledBack.stderr);
  assert.equal(JSON.parse(rolledBack.stdout).proposal.status, 'rolled_back');
  assert.match(fs.readFileSync(path.join(repository.repository, 'AGENTS.md'), 'utf8'), /Baseline\./);
});

test('selected RootTask drift blocks promotion before Git mutation', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-evolution-stale-'));
  const stateRoot = path.join(directory, 'state');
  const repository = createRepository(directory);
  const proposal = createProposal(
    stateRoot,
    repository.repository,
    repository.candidateCommit,
    createLegacyEvidence(stateRoot)
  );
  completeRoot({
    directory,
    stateRoot,
    worktree: repository.baselineWorktree,
    requestId: 'request-stale-baseline',
    taskId: 'task-stale-baseline',
    variant: 'baseline',
    rework: true
  });
  const candidate = completeRoot({
    directory,
    stateRoot,
    worktree: repository.candidateWorktree,
    requestId: 'request-stale-candidate',
    taskId: 'task-stale-candidate',
    variant: 'candidate-a',
    rework: false
  });
  const evaluated = runScript('manage-evolution.mjs', [
    'evaluate', '--state-root', stateRoot, '--proposal-id', proposal.proposalId,
    '--candidate-variant', 'candidate-a', '--min-samples', '1',
    '--compatibility-reason', 'test'
  ], 60000);
  assert.equal(evaluated.status, 0, evaluated.stderr);
  assert.equal(JSON.parse(evaluated.stdout).experiment.verdict, 'promote');
  const changed = lifecycle([
    'post-delivery-change', '--state-root', stateRoot, '--root-task-id', candidate.rootTaskId,
    '--classification', 'substantive-rework', '--reason-code', 'acceptance-not-met',
    '--evidence-ref', 'user:stale-after-evaluation'
  ]);
  assert.equal(changed.status, 0, changed.stderr);
  const promoted = runScript('manage-evolution.mjs', [
    'promote', '--state-root', stateRoot, '--proposal-id', proposal.proposalId,
    '--repository-root', repository.repository, '--confirm-repository',
    '--compatibility-reason', 'test'
  ], 60000);
  assert.equal(promoted.status, 1);
  assert.match(promoted.stderr, /重新评测|不再全部处于可晋升状态/);
  assert.equal(git(repository.repository, ['rev-parse', 'HEAD']), repository.baselineCommit);
  assert.match(fs.readFileSync(path.join(repository.repository, 'AGENTS.md'), 'utf8'), /Baseline\./);
});
