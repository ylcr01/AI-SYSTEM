import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';

function run(script, args = []) {
  return spawnSync(process.execPath, [path.join(SYSTEM_ROOT, '40-脚本', script), ...args], {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
}

function runGitCommand(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('registry CLI probes external templates', () => {
  const result = run('validate-registry.mjs', ['--probe', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.probes.filter((probe) => probe.type === 'template').length, 3);
});

test('check planner does not execute commands by default', () => {
  const result = run('run-checks.mjs', ['--cwd', SYSTEM_ROOT]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.mode, 'plan');
});

test('check planner uses a registered subpath module and its template checks', () => {
  const localPaths = JSON.parse(fs.readFileSync(
    path.join(SYSTEM_ROOT, '10-注册表', 'local.paths.json'),
    'utf8'
  ));
  const modulePath = localPaths['project.vehicle-reservation.web'];
  const result = run('run-checks.mjs', ['--cwd', modulePath]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(path.resolve(output.checkRoot), path.resolve(modulePath));
  assert.equal(output.templateId, 'web-vben');
  assert.ok(output.checks.some((check) => check.name === 'web-ele-typecheck'));
});

test('context builder routes template knowledge by intent', () => {
  const registry = JSON.parse(fs.readFileSync(
    path.join(SYSTEM_ROOT, '10-注册表', 'local.paths.json'),
    'utf8'
  ));
  const result = run('build-context.mjs', [
    '--cwd',
    registry['template.web-vben'],
    '--intent',
    '修复登录菜单问题'
  ]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.ok(output.filesToRead.some((filePath) => filePath.endsWith('.ai\\manifest.json')));
  assert.ok(output.filesToRead.some((filePath) => filePath.includes('10-开发基线.md')));
  assert.ok(output.filesToRead.some((filePath) => filePath.includes('10-核心链路检查.md')));
});

test('knowledge index is generated without absolute local paths', () => {
  const result = run('maintain-knowledge.mjs', ['--index']);
  assert.equal(result.status, 0, result.stderr);
  const indexPath = path.join(SYSTEM_ROOT, '30-知识库', '30-知识索引', 'generated.json');
  const content = fs.readFileSync(indexPath, 'utf8');
  assert.equal(content.includes('D:/'), false);
  assert.equal(content.includes('D:\\'), false);
  const index = JSON.parse(content);
  assert.ok(index.count >= 2);
});

test('registry manager can add a project and template-bound module without touching the live registry', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-registry-'));
  const registryRoot = path.join(temporaryRoot, '10-注册表');
  fs.mkdirSync(registryRoot, { recursive: true });
  fs.copyFileSync(
    path.join(SYSTEM_ROOT, '10-注册表', 'templates.json'),
    path.join(registryRoot, 'templates.json')
  );
  fs.writeFileSync(
    path.join(registryRoot, 'projects.json'),
    JSON.stringify({ schemaVersion: 1, projects: [] }, null, 2)
  );
  fs.writeFileSync(path.join(registryRoot, 'local.paths.json'), '{}');

  const result = run('manage-registry.mjs', [
    'add-project',
    '--root',
    temporaryRoot,
    '--id',
    'test-project'
  ]);
  assert.equal(result.status, 0, result.stderr);
  const moduleResult = run('manage-registry.mjs', [
    'add-module',
    '--root',
    temporaryRoot,
    '--project',
    'test-project',
    '--id',
    'test-project-web',
    '--role',
    'web',
    '--remote',
    'https://example.com/test/project-web.git',
    '--subpath',
    'apps/web',
    '--template',
    'web-vben'
  ]);
  assert.equal(moduleResult.status, 0, moduleResult.stderr);
  const projects = JSON.parse(fs.readFileSync(path.join(registryRoot, 'projects.json'), 'utf8'));
  assert.equal(projects.projects[0].id, 'test-project');
  assert.equal(projects.projects[0].modules[0].id, 'test-project-web');
  assert.equal(projects.projects[0].modules[0].subpath, 'apps/web');
  assert.equal(projects.projects[0].modules[0].templateId, 'web-vben');
});

test('registry manager exposes project onboarding help', () => {
  const result = run('manage-registry.mjs', ['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /add-project/);
  assert.match(result.stdout, /add-module/);
  assert.match(result.stdout, /bind-template/);
  assert.match(result.stdout, /直接编辑 templates\.json/);
});

test('task outcomes can be recorded and evaluated by variant', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcomes-'));
  const output = path.join(temporaryRoot, 'outcomes.jsonl');
  const first = run('record-outcome.mjs', [
    '--output',
    output,
    '--task-id',
    'task-1',
    '--variant',
    'candidate-a',
    '--status',
    'completed',
    '--first-pass',
    'true',
    '--checks-passed',
    '3',
    '--checks-total',
    '3',
    '--duration-ms',
    '1000',
    '--knowledge-decision',
    'pending',
    '--knowledge-scope',
    'project',
    '--knowledge-note',
    '需要用户确认是否属于长期项目约束'
  ]);
  assert.equal(first.status, 0, first.stderr);
  const second = run('evaluate-system.mjs', ['--input', output]);
  assert.equal(second.status, 0, second.stderr);
  const evaluation = JSON.parse(second.stdout);
  assert.equal(evaluation.records, 1);
  assert.equal(evaluation.variants['candidate-a'].firstPassRate, 1);
  assert.equal(evaluation.variants['candidate-a'].verificationPassRate, 1);
  assert.equal(evaluation.knowledge.decisions.pending, 1);
  assert.equal(evaluation.knowledge.pending[0].taskId, 'task-1');
});

test('task lifecycle preserves unavailable metrics and finishes idempotently', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-run-'));
  const start = run('task-lifecycle.mjs', [
    'start',
    '--state-root',
    temporaryRoot,
    '--cwd',
    SYSTEM_ROOT,
    '--intent',
    '验证统一任务生命周期',
    '--task-type',
    'system'
  ]);
  assert.equal(start.status, 0, start.stderr);
  const started = JSON.parse(start.stdout);
  assert.equal(started.task.status, 'running');
  assert.equal(started.task.outcome.firstPass.value, null);
  assert.equal(started.task.outcome.firstPass.confidence, 'unavailable');

  const finishArgs = [
    'finish',
    '--state-root',
    temporaryRoot,
    '--task-id',
    started.task.taskId,
    '--status',
    'completed',
    '--knowledge-decision',
    'none'
  ];
  const finish = run('task-lifecycle.mjs', finishArgs);
  assert.equal(finish.status, 0, finish.stderr);
  const finished = JSON.parse(finish.stdout);
  assert.equal(finished.task.status, 'completed');
  assert.equal(finished.task.execution.checkSummary.total, null);
  assert.equal(finished.task.execution.checkSummary.confidence, 'unavailable');
  assert.equal(finished.outcomeAppended, true);

  const repeated = run('task-lifecycle.mjs', finishArgs);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(JSON.parse(repeated.stdout).idempotent, true);
  const outcomes = fs.readFileSync(path.join(temporaryRoot, 'outcomes.jsonl'), 'utf8')
    .split(/\r?\n/)
    .filter(Boolean);
  assert.equal(outcomes.length, 1);
});

test('task lifecycle preserves non-ASCII porcelain paths without quoted escapes', () => {
  const repositoryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-repo-'));
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-state-'));
  runGitCommand(repositoryRoot, ['init']);
  fs.writeFileSync(path.join(repositoryRoot, '中文.txt'), 'evidence\n');
  const start = run('task-lifecycle.mjs', [
    'start',
    '--state-root',
    stateRoot,
    '--cwd',
    repositoryRoot,
    '--intent',
    '验证 Git 状态路径',
    '--task-type',
    'system'
  ]);
  assert.equal(start.status, 0, start.stderr);
  const taskId = JSON.parse(start.stdout).task.taskId;
  const finish = run('task-lifecycle.mjs', [
    'finish',
    '--state-root',
    stateRoot,
    '--task-id',
    taskId,
    '--status',
    'completed',
    '--knowledge-decision',
    'none'
  ]);
  assert.equal(finish.status, 0, finish.stderr);
  const changedFiles = JSON.parse(finish.stdout).task.execution.changedFiles;
  assert.deepEqual(changedFiles, ['中文.txt']);
});

test('recorded unavailable metrics do not become false zeroes', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcomes-'));
  const output = path.join(temporaryRoot, 'outcomes.jsonl');
  const record = run('record-outcome.mjs', [
    '--output',
    output,
    '--task-id',
    'task-unavailable',
    '--status',
    'completed',
    '--knowledge-decision',
    'none'
  ]);
  assert.equal(record.status, 0, record.stderr);
  const stored = JSON.parse(fs.readFileSync(output, 'utf8').trim());
  assert.equal(stored.firstPass, null);
  assert.equal(stored.reworkCount, null);
  assert.equal(stored.checksTotal, null);
  assert.equal(stored.confidence.firstPass, 'unavailable');

  const evaluation = run('evaluate-system.mjs', ['--input', output]);
  assert.equal(evaluation.status, 0, evaluation.stderr);
  const summary = JSON.parse(evaluation.stdout).variants.baseline;
  assert.equal(summary.firstPassRate, null);
  assert.equal(summary.averageRework, null);
  assert.equal(summary.verificationPassRate, null);
  assert.equal(summary.availability.firstPass, 0);
});

test('evolution proposal links real task evidence and captures base hashes', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-evolution-'));
  const taskRoot = path.join(temporaryRoot, 'task-runs');
  fs.mkdirSync(taskRoot, { recursive: true });
  fs.writeFileSync(path.join(taskRoot, 'task-evidence.json'), JSON.stringify({
    schemaVersion: 2,
    taskId: 'task-evidence',
    status: 'completed',
    variant: 'baseline',
    finishedAt: '2026-07-14T00:00:00.000Z',
    classification: {
      taskType: { value: 'system', confidence: 'reported' },
      risk: { value: 'low', confidence: 'reported' },
      complexity: { value: 'small', confidence: 'reported' }
    },
    context: { context: {} },
    execution: { checkSummary: { passed: 1, total: 1, confidence: 'actual' } }
  }, null, 2));

  const result = run('manage-evolution.mjs', [
    'propose',
    '--state-root',
    temporaryRoot,
    '--cwd',
    SYSTEM_ROOT,
    '--proposal-id',
    'evo-project-test',
    '--target-type',
    'workflow',
    '--scope',
    'project',
    '--target-files',
    'AGENTS.md',
    '--problem',
    '任务缺少统一证据链',
    '--hypothesis',
    '统一 taskId 可以减少结果错配',
    '--evidence-task-ids',
    'task-evidence',
    '--expected-metrics',
    'firstPassRate,userCorrections',
    '--risk',
    'low',
    '--rollback-plan',
    '恢复目标文件基线哈希'
  ]);
  assert.equal(result.status, 0, result.stderr);
  const proposal = JSON.parse(result.stdout).proposal;
  assert.equal(proposal.status, 'ready');
  assert.equal(proposal.evidence[0].taskId, 'task-evidence');
  assert.match(proposal.target.files[0].sha256, /^[a-f0-9]{64}$/);
  assert.match(proposal.baseline.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(fs.existsSync(path.join(
    temporaryRoot,
    'evolution-reports',
    'evo-project-test.md'
  )), true);
});

test('system evolution proposal remains draft without multiple task evidence', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-evolution-'));
  const taskRoot = path.join(temporaryRoot, 'task-runs');
  fs.mkdirSync(taskRoot, { recursive: true });
  fs.writeFileSync(path.join(taskRoot, 'task-evidence.json'), JSON.stringify({
    taskId: 'task-evidence',
    status: 'failed',
    variant: 'baseline',
    classification: {},
    context: { context: {} },
    execution: {}
  }));
  const result = run('manage-evolution.mjs', [
    'propose',
    '--state-root',
    temporaryRoot,
    '--cwd',
    SYSTEM_ROOT,
    '--target-type',
    'policy',
    '--scope',
    'system',
    '--target-files',
    'AGENTS.md',
    '--problem',
    '重复返工',
    '--hypothesis',
    '增加门禁可能减少返工',
    '--evidence-task-ids',
    'task-evidence',
    '--risk',
    'medium',
    '--rollback-plan',
    '恢复原策略'
  ]);
  assert.equal(result.status, 0, result.stderr);
  const proposal = JSON.parse(result.stdout).proposal;
  assert.equal(proposal.status, 'draft');
  assert.match(proposal.statusReason, /需要 3 个/);
});

test('evolution evaluation compares complete cohorts and links every task id', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-evolution-'));
  const taskRoot = path.join(temporaryRoot, 'task-runs');
  fs.mkdirSync(taskRoot, { recursive: true });
  fs.writeFileSync(path.join(taskRoot, 'task-evidence.json'), JSON.stringify({
    taskId: 'task-evidence',
    status: 'completed',
    variant: 'baseline',
    classification: {
      taskType: { value: 'system' },
      risk: { value: 'low' },
      complexity: { value: 'small' }
    },
    context: { context: {} },
    execution: { checkSummary: { passed: 1, total: 1, confidence: 'actual' } }
  }));
  const proposalResult = run('manage-evolution.mjs', [
    'propose',
    '--state-root',
    temporaryRoot,
    '--cwd',
    SYSTEM_ROOT,
    '--proposal-id',
    'evo-evaluate-test',
    '--target-type',
    'workflow',
    '--scope',
    'project',
    '--target-files',
    'AGENTS.md',
    '--problem',
    '首轮通过率偏低',
    '--hypothesis',
    '统一完成协议可以减少返工',
    '--evidence-task-ids',
    'task-evidence',
    '--expected-metrics',
    'firstPassRate,averageRework',
    '--risk',
    'low',
    '--rollback-plan',
    '恢复原流程'
  ]);
  assert.equal(proposalResult.status, 0, proposalResult.stderr);

  const records = [
    ['baseline-1', 'baseline', false, 1],
    ['baseline-2', 'baseline', true, 1],
    ['candidate-1', 'candidate-a', true, 0],
    ['candidate-2', 'candidate-a', true, 0]
  ].map(([taskId, variant, firstPass, reworkCount]) => ({
    schemaVersion: 2,
    taskId,
    recordedAt: '2026-07-14T00:00:00.000Z',
    variant,
    cohort: {
      taskType: 'system',
      projectId: null,
      moduleId: null,
      templateId: null,
      risk: 'low',
      complexity: 'small'
    },
    status: 'completed',
    firstPass,
    reworkCount,
    checksPassed: 1,
    checksTotal: 1,
    durationMs: 100,
    knowledgeFiles: null,
    templateExpected: null,
    templateMatched: null,
    userCorrections: 0,
    evolution: variant === 'candidate-a' ? { proposalId: 'evo-evaluate-test' } : { proposalId: null },
    knowledge: { decision: 'none', scope: null, note: null }
  }));
  const outcomes = path.join(temporaryRoot, 'outcomes.jsonl');
  fs.writeFileSync(outcomes, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  const evaluation = run('manage-evolution.mjs', [
    'evaluate',
    '--state-root',
    temporaryRoot,
    '--proposal-id',
    'evo-evaluate-test',
    '--input',
    outcomes,
    '--candidate-variant',
    'candidate-a',
    '--min-samples',
    '2'
  ]);
  assert.equal(evaluation.status, 0, evaluation.stderr);
  const output = JSON.parse(evaluation.stdout);
  assert.equal(output.experiment.verdict, 'promote');
  assert.equal(output.proposal.status, 'accepted');
  assert.deepEqual(output.experiment.taskIds.sort(), [
    'baseline-1',
    'baseline-2',
    'candidate-1',
    'candidate-2'
  ]);
  assert.equal(output.experiment.comparisons[0].metrics.every((metric) => {
    return metric.result === 'improved';
  }), true);
  const report = fs.readFileSync(path.join(
    temporaryRoot,
    'evolution-reports',
    'evo-evaluate-test.md'
  ), 'utf8');
  assert.match(report, /结论：`promote`/);
  assert.match(report, /baseline-1/);
  assert.match(report, /candidate-2/);
});

test('evolution evaluation reports insufficient evidence for incomplete cohorts', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-evolution-'));
  const proposalRoot = path.join(temporaryRoot, 'evolution', 'proposals');
  fs.mkdirSync(proposalRoot, { recursive: true });
  fs.writeFileSync(path.join(proposalRoot, 'evo-insufficient.json'), JSON.stringify({
    proposalId: 'evo-insufficient',
    status: 'ready',
    target: { files: [] },
    candidate: { variant: 'candidate-a' },
    expectedMetrics: ['firstPassRate'],
    history: []
  }));
  const outcomes = path.join(temporaryRoot, 'outcomes.jsonl');
  fs.writeFileSync(outcomes, [
    { taskId: 'baseline-1', variant: 'baseline', status: 'completed', firstPass: true, cohort: {} },
    { taskId: 'candidate-1', variant: 'candidate-a', status: 'completed', firstPass: true, cohort: {} }
  ].map((record) => JSON.stringify(record)).join('\n') + '\n');
  const result = run('manage-evolution.mjs', [
    'evaluate',
    '--state-root',
    temporaryRoot,
    '--proposal-id',
    'evo-insufficient',
    '--input',
    outcomes,
    '--candidate-variant',
    'candidate-a',
    '--min-samples',
    '1'
  ]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.experiment.verdict, 'insufficient_evidence');
  assert.equal(output.proposal.status, 'ready');
  assert.equal(output.experiment.taskIds.length, 0);
});

test('low risk accepted proposal can be promoted and rolled back with real git checks', () => {
  const repositoryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-evolution-repo-'));
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-evolution-state-'));
  fs.writeFileSync(path.join(repositoryRoot, 'target.txt'), 'baseline\n');
  fs.writeFileSync(path.join(repositoryRoot, 'package.json'), JSON.stringify({
    private: true,
    scripts: {
      test: 'node -e "process.exit(0)"'
    }
  }, null, 2));
  runGitCommand(repositoryRoot, ['init']);
  runGitCommand(repositoryRoot, ['config', 'user.email', 'test@example.com']);
  runGitCommand(repositoryRoot, ['config', 'user.name', 'Evolution Test']);
  runGitCommand(repositoryRoot, ['add', '.']);
  runGitCommand(repositoryRoot, ['commit', '-m', 'baseline']);
  runGitCommand(repositoryRoot, ['branch', '-M', 'main']);
  runGitCommand(repositoryRoot, ['switch', '-c', 'candidate']);
  fs.writeFileSync(path.join(repositoryRoot, 'target.txt'), 'candidate\n');
  runGitCommand(repositoryRoot, ['add', 'target.txt']);
  runGitCommand(repositoryRoot, ['commit', '-m', 'candidate change']);
  const candidateRef = runGitCommand(repositoryRoot, ['rev-parse', 'HEAD']);
  runGitCommand(repositoryRoot, ['switch', 'main']);

  const taskRoot = path.join(stateRoot, 'task-runs');
  fs.mkdirSync(taskRoot, { recursive: true });
  fs.writeFileSync(path.join(taskRoot, 'task-evidence.json'), JSON.stringify({
    taskId: 'task-evidence',
    status: 'completed',
    variant: 'baseline',
    classification: {
      taskType: { value: 'system' },
      risk: { value: 'low' },
      complexity: { value: 'small' }
    },
    context: { context: {} },
    execution: { checkSummary: { passed: 1, total: 1, confidence: 'actual' } }
  }));
  const proposalResult = run('manage-evolution.mjs', [
    'propose',
    '--state-root',
    stateRoot,
    '--cwd',
    repositoryRoot,
    '--proposal-id',
    'evo-promotion-test',
    '--target-type',
    'workflow',
    '--scope',
    'project',
    '--target-files',
    'target.txt',
    '--problem',
    '现有流程效果较差',
    '--hypothesis',
    'candidate 可以改善首轮通过率',
    '--evidence-task-ids',
    'task-evidence',
    '--candidate-ref',
    candidateRef,
    '--candidate-variant',
    'candidate-a',
    '--expected-metrics',
    'firstPassRate',
    '--risk',
    'low',
    '--rollback-plan',
    'revert promotion commit'
  ]);
  assert.equal(proposalResult.status, 0, proposalResult.stderr);
  const outcomes = path.join(stateRoot, 'outcomes.jsonl');
  fs.writeFileSync(outcomes, [
    { taskId: 'baseline-1', variant: 'baseline', firstPass: false },
    { taskId: 'candidate-1', variant: 'candidate-a', firstPass: true }
  ].map((record) => JSON.stringify({
    schemaVersion: 2,
    recordedAt: '2026-07-14T00:00:00.000Z',
    cohort: { taskType: 'system', risk: 'low', complexity: 'small' },
    status: 'completed',
    reworkCount: 0,
    checksPassed: 1,
    checksTotal: 1,
    durationMs: 100,
    knowledgeFiles: null,
    templateExpected: null,
    templateMatched: null,
    userCorrections: 0,
    knowledge: { decision: 'none' },
    evolution: record.variant === 'candidate-a'
      ? { proposalId: 'evo-promotion-test' }
      : { proposalId: null },
    ...record
  })).join('\n') + '\n');
  const evaluation = run('manage-evolution.mjs', [
    'evaluate',
    '--state-root',
    stateRoot,
    '--proposal-id',
    'evo-promotion-test',
    '--input',
    outcomes,
    '--candidate-variant',
    'candidate-a',
    '--min-samples',
    '1'
  ]);
  assert.equal(evaluation.status, 0, evaluation.stderr);
  assert.equal(JSON.parse(evaluation.stdout).proposal.status, 'accepted');

  const promotion = run('manage-evolution.mjs', [
    'promote',
    '--state-root',
    stateRoot,
    '--proposal-id',
    'evo-promotion-test',
    '--repository-root',
    repositoryRoot,
    '--confirm-repository'
  ]);
  assert.equal(promotion.status, 0, promotion.stderr);
  const promoted = JSON.parse(promotion.stdout).proposal;
  assert.equal(promoted.status, 'promoted');
  assert.equal(fs.readFileSync(path.join(repositoryRoot, 'target.txt'), 'utf8').trim(), 'candidate');
  assert.equal(promoted.activation.checks.ok, true);

  const rollback = run('manage-evolution.mjs', [
    'rollback',
    '--state-root',
    stateRoot,
    '--proposal-id',
    'evo-promotion-test',
    '--repository-root',
    repositoryRoot,
    '--confirm-repository',
    '--confirm'
  ]);
  assert.equal(rollback.status, 0, rollback.stderr);
  const rolledBack = JSON.parse(rollback.stdout).proposal;
  assert.equal(rolledBack.status, 'rolled_back');
  assert.equal(fs.readFileSync(path.join(repositoryRoot, 'target.txt'), 'utf8').trim(), 'baseline');
  assert.equal(rolledBack.activation.rollbackChecks.ok, true);
  assert.equal(runGitCommand(repositoryRoot, ['status', '--porcelain=v1']), '');
});

test('high risk proposal fails closed before repository mutation', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-evolution-state-'));
  const proposalRoot = path.join(stateRoot, 'evolution', 'proposals');
  fs.mkdirSync(proposalRoot, { recursive: true });
  fs.writeFileSync(path.join(proposalRoot, 'evo-high-risk.json'), JSON.stringify({
    proposalId: 'evo-high-risk',
    status: 'accepted',
    decision: { verdict: 'promote', taskIds: ['task-1'] },
    risk: 'high',
    target: { type: 'policy', files: [] },
    history: []
  }));
  const result = run('manage-evolution.mjs', [
    'promote',
    '--state-root',
    stateRoot,
    '--proposal-id',
    'evo-high-risk'
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /不自动晋升 high 风险/);
});

test('pending knowledge outcome requires a note', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcomes-'));
  const result = run('record-outcome.mjs', [
    '--output',
    path.join(temporaryRoot, 'outcomes.jsonl'),
    '--task-id',
    'task-pending',
    '--status',
    'completed',
    '--knowledge-decision',
    'pending'
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /knowledge-note/);
});

test('knowledge candidate requires completed checks and a scope', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcomes-'));
  const result = run('record-outcome.mjs', [
    '--output',
    path.join(temporaryRoot, 'outcomes.jsonl'),
    '--task-id',
    'task-candidate',
    '--status',
    'completed',
    '--knowledge-decision',
    'candidate',
    '--knowledge-scope',
    'project'
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /检查全部通过/);
});

test('validated knowledge outcome requires scope evidence', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcomes-'));
  const result = run('record-outcome.mjs', [
    '--output',
    path.join(temporaryRoot, 'outcomes.jsonl'),
    '--task-id',
    'task-validated',
    '--status',
    'completed',
    '--checks-passed',
    '1',
    '--checks-total',
    '1',
    '--knowledge-decision',
    'validated',
    '--knowledge-scope',
    'template'
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /作用域证据/);
});
