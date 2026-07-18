import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';
import {
  createRootTask,
  linkTaskRun,
  recordTaskRunOutcome
} from '../40-脚本/lib/root-task.mjs';
import { checkSummary, checksForStorage } from '../40-脚本/lib/task-run.mjs';
import { appendTaskRunEvent } from '../40-脚本/lib/task-run-store.mjs';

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

function recordProceedGate(stateRoot, taskId, targetFiles = []) {
  const gateFile = path.join(stateRoot, 'decision-gate.json');
  fs.writeFileSync(gateFile, JSON.stringify({
    context: {
      goal: '验证现有任务生命周期',
      scope: ['test-fixture'],
      behaviorChanges: [],
      targetFiles
    },
    signals: [],
    assumptions: [],
    questions: []
  }));
  const result = run('task-lifecycle.mjs', [
    'gate',
    '--state-root', stateRoot,
    '--task-id', taskId,
    '--gate-file', gateFile
  ]);
  assert.equal(result.status, 0, result.stderr);
}

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function startFormalAlphaLiteTask(repositoryRoot, stateRoot, taskId) {
  const received = run('task-lifecycle.mjs', [
    'request-receive',
    '--state-root', stateRoot,
    '--intent', 'verify Alpha-Lite final check deduplication',
    '--source-ref', 'test:alpha-lite-final-dedup',
    '--content-hash', hash(taskId + ':request')
  ]);
  assert.equal(received.status, 0, received.stderr);
  const request = JSON.parse(received.stdout);
  const requestId = request.requestId ?? request.request?.requestId;
  const rootTaskId = request.rootTaskId
    ?? request.request?.rootTaskId
    ?? request.events?.[0]?.data?.rootTaskId
    ?? request.request?.events?.[0]?.data?.rootTaskId;
  assert.ok(requestId);
  assert.ok(rootTaskId);
  const decided = run('task-lifecycle.mjs', [
    'request-decide',
    '--state-root', stateRoot,
    '--request-id', requestId,
    '--decision', 'accepted',
    '--scope-decision', 'in-scope',
    '--scope-rule-id', 'authorized-local-engineering',
    '--evidence-ref', 'test:authorized-local-engineering'
  ]);
  assert.equal(decided.status, 0, decided.stderr);
  const frozen = run('task-lifecycle.mjs', [
    'baseline-freeze',
    '--state-root', stateRoot,
    '--root-task-id', rootTaskId,
    '--scope-hash', hash(taskId + ':scope'),
    '--acceptance-hash', hash(taskId + ':acceptance'),
    '--workflow-tier', 'T3',
    '--acceptance-criteria-source', 'user_defined',
    '--change-kind', 'feature'
  ]);
  assert.equal(frozen.status, 0, frozen.stderr);
  const started = run('task-lifecycle.mjs', [
    'start',
    '--state-root', stateRoot,
    '--cwd', repositoryRoot,
    '--task-id', taskId,
    '--root-task-id', rootTaskId,
    '--intent', 'verify Alpha-Lite final check deduplication'
  ]);
  assert.equal(started.status, 0, started.stderr);
  return JSON.parse(started.stdout).task;
}

function prepareCounterCheckRepository(prefix, exitCode) {
  const repositoryRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix + '-repo-'));
  const counterPath = path.join(os.tmpdir(), prefix + '-' + crypto.randomUUID() + '.count');
  fs.mkdirSync(path.join(repositoryRoot, '.ai'));
  fs.mkdirSync(path.join(repositoryRoot, 'scripts'));
  fs.writeFileSync(path.join(repositoryRoot, 'result.txt'), 'initial\n');
  fs.writeFileSync(path.join(repositoryRoot, 'scripts', 'check.mjs'), [
    "import fs from 'node:fs';",
    'const counterPath = ' + JSON.stringify(counterPath) + ';',
    "const current = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, 'utf8')) : 0;",
    "fs.writeFileSync(counterPath, String(current + 1));",
    'process.exit(' + exitCode + ');',
    ''
  ].join('\n'));
  fs.writeFileSync(path.join(repositoryRoot, '.ai', 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    role: 'server',
    checks: [{
      name: exitCode === 0 ? 'passing-final' : 'failing-final',
      command: 'node',
      args: ['scripts/check.mjs'],
      profiles: ['full'],
      sideEffect: 'none'
    }]
  }));
  runGitCommand(repositoryRoot, ['init']);
  runGitCommand(repositoryRoot, ['config', 'user.email', 'codex@example.invalid']);
  runGitCommand(repositoryRoot, ['config', 'user.name', 'Codex Test']);
  runGitCommand(repositoryRoot, ['add', '.']);
  runGitCommand(repositoryRoot, ['commit', '-m', 'counter check fixture']);
  return { repositoryRoot, counterPath };
}

function counterValue(counterPath) {
  return fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, 'utf8')) : 0;
}

function createEvolutionEvidence(stateRoot, taskId, status = 'completed') {
  const rootTaskId = 'root-' + taskId;
  const root = createRootTask({ stateRoot, rootTaskId, summary: '演化测试证据' }).rootTask;
  const running = {
    schemaVersion: 5,
    taskId,
    rootTaskId,
    contractBinding: { ...root.versions, confidence: 'actual' },
    compatibility: { mode: 'legacy', reason: 'test', metricExcluded: true },
    status: 'running',
    variant: 'baseline',
    startedAt: '2026-07-14T00:00:00.000Z',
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
    task: { ...running, status, finishedAt: '2026-07-14T00:00:01.000Z' }
  });
  recordTaskRunOutcome({ stateRoot, rootTaskId, taskId });
}

test('registry CLI probes external templates', () => {
  const result = run('validate-registry.mjs', ['--probe', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, true);
  const templates = JSON.parse(fs.readFileSync(
    path.join(SYSTEM_ROOT, '10-注册表', 'templates.json'),
    'utf8'
  ));
  assert.equal(
    output.probes.filter((probe) => probe.type === 'template').length,
    templates.templates.filter((template) => template.enabled).length
  );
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

test('check planner selects manifest checks by profile', () => {
  const localPaths = JSON.parse(fs.readFileSync(
    path.join(SYSTEM_ROOT, '10-注册表', 'local.paths.json'),
    'utf8'
  ));
  const modulePath = localPaths['project.vehicle-reservation.web'];
  const fast = run('run-checks.mjs', ['--cwd', modulePath, '--profile', 'fast']);
  assert.equal(fast.status, 0, fast.stderr);
  const fastOutput = JSON.parse(fast.stdout);
  assert.equal(fastOutput.profile, 'fast');
  assert.deepEqual(
    fastOutput.checks.map((check) => check.name),
    ['text-integrity', 'template-security']
  );

  const standard = run('run-checks.mjs', ['--cwd', modulePath, '--profile', 'standard']);
  assert.equal(standard.status, 0, standard.stderr);
  const standardOutput = JSON.parse(standard.stdout);
  assert.deepEqual(
    standardOutput.checks.map((check) => check.name),
    [
      'text-integrity',
      'template-security',
      'web-ele-typecheck'
    ]
  );
  const templateRoot = localPaths['template.web-vben'];
  const securityCheck = standardOutput.checks.find((check) => check.name === 'template-security');
  assert.equal(securityCheck.command, process.execPath);
  assert.deepEqual(securityCheck.args, [
    fs.realpathSync(path.join(templateRoot, 'scripts', 'check-template-security.mjs'))
  ]);
});

test('template check planner keeps template-only self tests', () => {
  const localPaths = JSON.parse(fs.readFileSync(
    path.join(SYSTEM_ROOT, '10-注册表', 'local.paths.json'),
    'utf8'
  ));
  const templateRoot = localPaths['template.web-vben'];
  const result = run('run-checks.mjs', ['--cwd', templateRoot, '--profile', 'standard']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    JSON.parse(result.stdout).checks.map((check) => check.name),
    [
      'text-integrity',
      'template-security',
      'template-security-tests',
      'web-core-tests',
      'web-ele-typecheck'
    ]
  );
});

test('check planner rejects an unknown profile', () => {
  const result = run('run-checks.mjs', ['--cwd', SYSTEM_ROOT, '--profile', 'quick']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--profile/);
});

test('system fast profile executes its required static check', () => {
  const result = run('run-checks.mjs', [
    '--cwd',
    SYSTEM_ROOT,
    '--profile',
    'fast',
    '--execute'
  ]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.status, 'passed');
  assert.equal(output.profile, 'fast');
  assert.equal(output.plannedChecks, 1);
  assert.equal(output.results[0].name, 'system-static');
});

test('failed check summaries retain the planned total after early stop', () => {
  assert.deepEqual(checkSummary({
    status: 'failed',
    plannedChecks: 3,
    results: [{ status: 1, error: null }]
  }), {
    passed: 0,
    total: 3,
    confidence: 'actual'
  });
});

test('stored check evidence keeps hashes instead of raw command output', () => {
  const secret = 'Authorization: Bearer should-not-be-stored';
  const stored = checksForStorage({
    mode: 'execute',
    profile: 'full',
    plannedChecks: 1,
    status: 'passed',
    ok: true,
    results: [{
      name: 'safe-check',
      command: 'tool --token should-not-be-stored',
      status: 0,
      durationMs: 12,
      stdout: secret,
      stderr: '',
      error: null
    }]
  });
  assert.equal(JSON.stringify(stored).includes('should-not-be-stored'), false);
  assert.equal(stored.results[0].stdout.bytes, Buffer.byteLength(secret));
  assert.match(stored.results[0].stdout.sha256, /^[a-f0-9]{64}$/);
});

test('check execution keeps multi-megabyte command output bounded', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-check-output-'));
  fs.mkdirSync(path.join(temporaryRoot, '.ai'));
  fs.mkdirSync(path.join(temporaryRoot, 'scripts'));
  fs.writeFileSync(path.join(temporaryRoot, 'scripts', 'large-output.mjs'), `
import fs from 'node:fs';
fs.writeSync(1, Buffer.alloc(4 * 1024 * 1024, 65));
fs.writeSync(1, Buffer.from('STDOUT-END'));
fs.writeSync(2, Buffer.alloc(4 * 1024 * 1024, 66));
fs.writeSync(2, Buffer.from('STDERR-END'));
`);
  fs.writeFileSync(path.join(temporaryRoot, '.ai', 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    role: 'server',
    checks: [{
      name: 'large-output',
      command: 'node',
      args: ['scripts/large-output.mjs'],
      profiles: ['full'],
      sideEffect: 'none'
    }]
  }));
  const result = run('run-checks.mjs', [
    '--cwd', temporaryRoot,
    '--profile', 'full',
    '--execute'
  ]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(Buffer.byteLength(result.stdout) < 32 * 1024);
  const output = JSON.parse(result.stdout);
  assert.equal(output.results[0].stdoutTruncated, true);
  assert.equal(output.results[0].stderrTruncated, true);
  assert.ok(output.results[0].stdoutBytes > 4 * 1024 * 1024);
  assert.ok(output.results[0].stderrBytes > 4 * 1024 * 1024);
});

test('check planner rejects malformed transient manifest metadata before execution', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-checks-'));
  fs.mkdirSync(path.join(temporaryRoot, '.ai'), { recursive: true });
  fs.writeFileSync(path.join(temporaryRoot, '.ai', 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    role: 'server',
    checks: [{
      name: 'invalid',
      command: 42,
      args: [{}],
      profiles: ['ful'],
      sideEffect: 'none'
    }]
  }));
  const result = run('run-checks.mjs', ['--cwd', temporaryRoot, '--execute']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /manifest 检查配置无效/);
});

test('ops check planning and execution reject curl and inline code before spawning them', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-unsafe-ops-checks-'));
  const marker = path.join(temporaryRoot, 'executed.txt');
  const manifestPath = path.join(temporaryRoot, '.ai', 'manifest.json');
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const writeManifest = (command, checkArgs) => fs.writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: 1,
    role: 'ops',
    checks: [{
      name: 'unsafe',
      command,
      args: checkArgs,
      sideEffect: 'none'
    }]
  }));

  writeManifest('curl', ['https://example.invalid']);
  const curlPlan = run('run-checks.mjs', ['--cwd', temporaryRoot]);
  assert.equal(curlPlan.status, 1);
  assert.match(curlPlan.stderr, /只允许使用 node/);

  writeManifest('node', ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'bad')`]);
  const inlinePlan = run('run-checks.mjs', ['--cwd', temporaryRoot]);
  const inlineExecute = run('run-checks.mjs', ['--cwd', temporaryRoot, '--execute']);
  assert.equal(inlinePlan.status, 1);
  assert.equal(inlineExecute.status, 1);
  assert.match(inlineExecute.stderr, /首个参数必须/);
  assert.equal(fs.existsSync(marker), false);
});

test('Windows batch checks keep quoted command separators inside one argument', {
  skip: process.platform !== 'win32'
}, () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-batch-'));
  const scriptRoot = path.join(temporaryRoot, 'batch checks');
  fs.mkdirSync(path.join(temporaryRoot, '.ai'), { recursive: true });
  fs.mkdirSync(scriptRoot, { recursive: true });
  const scriptPath = path.join(scriptRoot, 'verify.cmd');
  fs.writeFileSync(
    scriptPath,
    '@echo off\r\nnode -e "process.exit(process.argv[1] === \'x&y\' ? 0 : 2)" %*\r\n'
  );
  fs.writeFileSync(path.join(temporaryRoot, '.ai', 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    role: 'server',
    checks: [{
      name: 'batch-argument',
      command: scriptPath,
      args: ['x&y'],
      profiles: ['full'],
      sideEffect: 'none'
    }]
  }));
  const result = run('run-checks.mjs', ['--cwd', temporaryRoot, '--execute']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).status, 'passed');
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
  assert.equal(
    index.documents.some((document) => document.sourceType === 'template'
      && document.path.includes('10-指引')),
    false
  );
  assert.equal(new Set(index.documents.map((document) => document.id)).size, index.documents.length);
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
  const output = path.join(temporaryRoot, 'legacy-outcomes.jsonl');
  const first = run('record-outcome.mjs', [
    '--compatibility-reason',
    'test',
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

test('legacy outcome writer cannot overwrite the formal authority projection', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcomes-'));
  const result = run('record-outcome.mjs', [
    '--compatibility-reason', 'test',
    '--output', path.join(temporaryRoot, 'outcomes.jsonl'),
    '--task-id', 'task-legacy-writer',
    '--status', 'completed',
    '--knowledge-decision', 'none'
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /TaskRun 权威事件投影/);
  assert.equal(fs.existsSync(path.join(temporaryRoot, 'outcomes.jsonl')), false);
});

test('task lifecycle preserves unavailable metrics and finishes idempotently', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-run-'));
  const start = run('task-lifecycle.mjs', [
    'legacy-start', '--compatibility-reason', 'test',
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
  recordProceedGate(temporaryRoot, started.task.taskId);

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
  assert.equal(finished.task.execution.checkProvenance, 'none');
  assert.equal(finished.outcomeAppended, true);

  const repeated = run('task-lifecycle.mjs', finishArgs);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(JSON.parse(repeated.stdout).idempotent, true);
  const outcomes = fs.readFileSync(path.join(temporaryRoot, 'outcomes.jsonl'), 'utf8')
    .split(/\r?\n/)
    .filter(Boolean);
  assert.equal(outcomes.length, 1);
});

test('task lifecycle accepts structured knowledge evidence from a JSON file', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-knowledge-'));
  const evidenceFile = path.join(temporaryRoot, 'evidence.json');
  fs.writeFileSync(evidenceFile, JSON.stringify([{
    kind: 'incident',
    incidentId: 'incident-nginx-502',
    mode: 'observe',
    evidenceRefHash: 'sha256:example'
  }]));
  const start = run('task-lifecycle.mjs', [
    'legacy-start', '--compatibility-reason', 'test',
    '--state-root',
    temporaryRoot,
    '--cwd',
    SYSTEM_ROOT,
    '--intent',
    'verify structured knowledge evidence',
    '--task-type',
    'system'
  ]);
  assert.equal(start.status, 0, start.stderr);
  const taskId = JSON.parse(start.stdout).task.taskId;
  recordProceedGate(temporaryRoot, taskId);
  const finish = run('task-lifecycle.mjs', [
    'finish',
    '--state-root',
    temporaryRoot,
    '--task-id',
    taskId,
    '--status',
    'completed',
    '--knowledge-decision',
    'pending',
    '--knowledge-note',
    'root cause still being verified',
    '--knowledge-evidence-file',
    evidenceFile
  ]);
  assert.equal(finish.status, 0, finish.stderr);
  assert.deepEqual(JSON.parse(finish.stdout).task.knowledge.evidence, [{
    kind: 'incident',
    incidentId: 'incident-nginx-502',
    mode: 'observe',
    evidenceRefHash: 'sha256:example'
  }]);
});

test('task lifecycle rejects raw credentials in knowledge evidence', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-unsafe-knowledge-'));
  const evidenceFile = path.join(temporaryRoot, 'evidence.json');
  fs.writeFileSync(evidenceFile, JSON.stringify([{
    kind: 'incident',
    authorization: 'Bearer should-not-be-stored'
  }]));
  const start = run('task-lifecycle.mjs', [
    'legacy-start', '--compatibility-reason', 'test',
    '--state-root',
    temporaryRoot,
    '--cwd',
    SYSTEM_ROOT,
    '--intent',
    'verify unsafe evidence is rejected',
    '--task-type',
    'system'
  ]);
  assert.equal(start.status, 0, start.stderr);
  const taskId = JSON.parse(start.stdout).task.taskId;
  recordProceedGate(temporaryRoot, taskId);
  const finish = run('task-lifecycle.mjs', [
    'finish',
    '--state-root',
    temporaryRoot,
    '--task-id',
    taskId,
    '--status',
    'completed',
    '--knowledge-decision',
    'pending',
    '--knowledge-note',
    'unsafe evidence test',
    '--knowledge-evidence-file',
    evidenceFile
  ]);
  assert.equal(finish.status, 1);
  assert.match(finish.stderr, /禁止保存原始凭据或日志字段/);
});

test('task lifecycle rejects forged external checks for a strong knowledge decision', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-forged-knowledge-'));
  const checksFile = path.join(stateRoot, 'checks.json');
  fs.writeFileSync(checksFile, JSON.stringify({
    mode: 'execute',
    profile: 'full',
    plannedChecks: 1,
    status: 'passed',
    ok: true,
    results: [{ name: 'forged', status: 0, error: null }]
  }));
  const localPaths = JSON.parse(fs.readFileSync(
    path.join(SYSTEM_ROOT, '10-注册表', 'local.paths.json'),
    'utf8'
  ));
  const templates = JSON.parse(fs.readFileSync(
    path.join(SYSTEM_ROOT, '10-注册表', 'templates.json'),
    'utf8'
  ));
  const template = templates.templates.find((item) => item.enabled && localPaths[item.localPathKey]);
  assert.ok(template);
  const start = run('task-lifecycle.mjs', [
    'legacy-start', '--compatibility-reason', 'test',
    '--state-root',
    stateRoot,
    '--cwd',
    localPaths[template.localPathKey],
    '--template',
    template.id,
    '--intent',
    'verify forged strong knowledge checks are rejected',
    '--task-type',
    template.role
  ]);
  assert.equal(start.status, 0, start.stderr);
  const taskId = JSON.parse(start.stdout).task.taskId;
  recordProceedGate(stateRoot, taskId);
  const finish = run('task-lifecycle.mjs', [
    'finish',
    '--state-root',
    stateRoot,
    '--task-id',
    taskId,
    '--status',
    'completed',
    '--checks-file',
    checksFile,
    '--knowledge-decision',
    'candidate',
    '--knowledge-scope',
    'template'
  ]);
  assert.equal(finish.status, 1);
  assert.match(finish.stderr, /不能使用外部 checks-file/);
});

test('task lifecycle records internally executed check provenance', () => {
  const repositoryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-internal-checks-'));
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-internal-state-'));
  runGitCommand(repositoryRoot, ['init']);
  runGitCommand(repositoryRoot, ['config', 'user.email', 'codex@example.invalid']);
  runGitCommand(repositoryRoot, ['config', 'user.name', 'Codex Test']);
  fs.mkdirSync(path.join(repositoryRoot, '.ai'));
  fs.mkdirSync(path.join(repositoryRoot, 'scripts'));
  fs.writeFileSync(path.join(repositoryRoot, 'scripts', 'check.mjs'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(repositoryRoot, '.ai', 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    role: 'server',
    checks: [{
      name: 'safe-check',
      command: 'node',
      args: ['scripts/check.mjs'],
      profiles: ['full'],
      sideEffect: 'none'
    }]
  }));
  runGitCommand(repositoryRoot, ['add', '.']);
  runGitCommand(repositoryRoot, ['commit', '-m', 'test fixture']);
  const start = run('task-lifecycle.mjs', [
    'legacy-start', '--compatibility-reason', 'test',
    '--state-root',
    stateRoot,
    '--cwd',
    repositoryRoot,
    '--intent',
    'verify internal check provenance',
    '--task-type',
    'server'
  ]);
  assert.equal(start.status, 0, start.stderr);
  const taskId = JSON.parse(start.stdout).task.taskId;
  recordProceedGate(stateRoot, taskId);
  const finish = run('task-lifecycle.mjs', [
    'finish',
    '--state-root',
    stateRoot,
    '--task-id',
    taskId,
    '--status',
    'completed',
    '--execute-checks',
    '--check-profile',
    'full',
    '--knowledge-decision',
    'none'
  ]);
  assert.equal(finish.status, 0, finish.stderr);
  const task = JSON.parse(finish.stdout).task;
  assert.equal(task.execution.checkProvenance, 'internal-execution');
  assert.equal(task.execution.checkSummary.passed, 1);
  assert.equal(task.execution.verificationSnapshot.source, 'internal-execution');
  assert.equal(
    task.execution.verificationSnapshot.gateDecisionContextHash,
    task.decisionGate.decisionContextHash
  );
  assert.equal(
    task.execution.verificationSnapshot.beforeChecksTree,
    task.execution.verificationSnapshot.afterChecksTree
  );
  assert.ok(
    Date.parse(task.finishedAt) >= Date.parse(task.execution.verificationSnapshot.verifiedAt)
  );
});

test('task lifecycle requires an explicit profile and records failed check attempts', () => {
  const repositoryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-failed-checks-'));
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-failed-state-'));
  fs.mkdirSync(path.join(repositoryRoot, '.ai'));
  fs.mkdirSync(path.join(repositoryRoot, 'scripts'));
  fs.writeFileSync(
    path.join(repositoryRoot, 'scripts', 'check.mjs'),
    "process.stderr.write('Authorization: Bearer should-not-be-stored\\nEXPECTED-DIAGNOSTIC\\n'); process.exit(7);\n"
  );
  fs.writeFileSync(path.join(repositoryRoot, '.ai', 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    role: 'server',
    checks: [{
      name: 'failing-check',
      command: 'node',
      args: ['scripts/check.mjs'],
      profiles: ['full'],
      sideEffect: 'none'
    }]
  }));
  const start = run('task-lifecycle.mjs', [
    'legacy-start', '--compatibility-reason', 'test',
    '--state-root', stateRoot,
    '--cwd', repositoryRoot,
    '--intent', 'verify failed check attempt records',
    '--task-type', 'server'
  ]);
  assert.equal(start.status, 0, start.stderr);
  const taskId = JSON.parse(start.stdout).task.taskId;
  recordProceedGate(stateRoot, taskId);

  const missingProfile = run('task-lifecycle.mjs', [
    'finish',
    '--state-root', stateRoot,
    '--task-id', taskId,
    '--status', 'completed',
    '--execute-checks',
    '--knowledge-decision', 'none'
  ]);
  assert.equal(missingProfile.status, 1);
  assert.match(missingProfile.stderr, /必须显式提供 --check-profile/);

  const failed = run('task-lifecycle.mjs', [
    'finish',
    '--state-root', stateRoot,
    '--task-id', taskId,
    '--status', 'completed',
    '--execute-checks',
    '--check-profile', 'full',
    '--knowledge-decision', 'none'
  ]);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /failing-check \(exit-code\)/);
  const attemptsPath = path.join(stateRoot, 'task-checks', taskId + '-attempts.jsonl');
  const attempts = fs.readFileSync(attemptsPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].failure.name, 'check-orchestration');
  assert.equal(attempts[0].failure.kind, 'configuration-error');
  assert.equal(attempts[1].failure.name, 'failing-check');
  assert.match(attempts[1].failure.stderrTail, /EXPECTED-DIAGNOSTIC/);
  assert.match(attempts[1].failure.stderrTail, /Bearer \[REDACTED\]/);
  assert.equal(attempts[1].checks.results[0].status, 7);
  assert.equal(JSON.stringify(attempts).includes('should-not-be-stored'), false);
});

test('Alpha-Lite finish blocks identical failed finals and invalidates stale identities', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-alpha-failed-state-'));
  const { repositoryRoot, counterPath } = prepareCounterCheckRepository(
    'ai-rd-alpha-failed',
    7
  );
  const taskId = 'task-alpha-failed-final';
  const task = startFormalAlphaLiteTask(repositoryRoot, stateRoot, taskId);
  assert.equal(task.workflowTier, 'T3');
  assert.equal(task.schemaVersion, 6);
  recordProceedGate(stateRoot, taskId, ['result.txt']);
  const finishArgs = [
    'finish',
    '--state-root', stateRoot,
    '--task-id', taskId,
    '--status', 'completed',
    '--execute-checks',
    '--check-profile', 'full',
    '--knowledge-decision', 'none'
  ];

  const first = run('task-lifecycle.mjs', finishArgs);
  assert.equal(first.status, 1);
  assert.match(first.stderr, /failing-final/);
  assert.equal(counterValue(counterPath), 1);
  const attemptsPath = path.join(stateRoot, 'task-checks', taskId + '-attempts.jsonl');
  let attempts = fs.readFileSync(attemptsPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const firstActual = attempts.find((item) => item.provenance === 'internal-execution');
  assert.equal(firstActual.schemaVersion, 2);
  assert.equal(firstActual.phase, 'final');
  assert.equal(firstActual.status, 'failed');
  assert.equal(firstActual.confidence, 'actual');
  assert.match(firstActual.snapshotHash, /^[a-f0-9]{64}$/);
  assert.match(firstActual.planHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(firstActual.failedCheckNames, ['failing-final']);

  const duplicate = run('task-lifecycle.mjs', finishArgs);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /duplicate final blocked; rerun-failed-only: failing-final/);
  assert.equal(counterValue(counterPath), 1);
  attempts = fs.readFileSync(attemptsPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const decision = attempts.at(-1);
  assert.equal(decision.outcome, 'skipped');
  assert.equal(decision.provenance, 'internal-decision');
  assert.equal(decision.recommendedAction, 'rerun-failed-only');
  assert.equal(decision.checkPolicy.duplicateFinal, true);
  assert.equal(decision.checkPolicy.rerunFailedOnly, true);

  fs.writeFileSync(path.join(repositoryRoot, 'result.txt'), 'snapshot changed\n');
  const changedSnapshot = run('task-lifecycle.mjs', finishArgs);
  assert.equal(changedSnapshot.status, 1);
  assert.match(changedSnapshot.stderr, /failing-final/);
  assert.equal(counterValue(counterPath), 2);
  attempts = fs.readFileSync(attemptsPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const actualAttempts = attempts.filter((item) => item.provenance === 'internal-execution');
  assert.equal(actualAttempts.length, 2);
  assert.notEqual(actualAttempts[0].snapshotHash, actualAttempts[1].snapshotHash);
  assert.equal(actualAttempts[0].planHash, actualAttempts[1].planHash);

  const changedPlanArgs = [...finishArgs, '--check-timeout', '5000'];
  const changedPlan = run('task-lifecycle.mjs', changedPlanArgs);
  assert.equal(changedPlan.status, 1);
  assert.match(changedPlan.stderr, /failing-final/);
  assert.equal(counterValue(counterPath), 3);
  attempts = fs.readFileSync(attemptsPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const planAttempts = attempts.filter((item) => item.provenance === 'internal-execution');
  assert.equal(planAttempts.at(-2).snapshotHash, planAttempts.at(-1).snapshotHash);
  assert.notEqual(planAttempts.at(-2).planHash, planAttempts.at(-1).planHash);

  const oldSchemaRecord = {
    schemaVersion: 1,
    taskId,
    outcome: 'failed',
    provenance: 'internal-execution',
    profile: 'full',
    failure: { name: 'legacy-attempt' },
    checks: null
  };
  const forgedExternal = attempts.map((item) => item.provenance === 'internal-execution'
    ? { ...item, provenance: 'external-file' }
    : item);
  fs.writeFileSync(
    attemptsPath,
    [oldSchemaRecord, ...forgedExternal].map((item) => JSON.stringify(item)).join('\n') + '\n'
  );
  const externalNotReused = run('task-lifecycle.mjs', changedPlanArgs);
  assert.equal(externalNotReused.status, 1);
  assert.match(externalNotReused.stderr, /failing-final/);
  assert.equal(counterValue(counterPath), 4);
});

test('Alpha-Lite finish keeps a successful identical final idempotent', () => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-alpha-passed-state-'));
  const { repositoryRoot, counterPath } = prepareCounterCheckRepository(
    'ai-rd-alpha-passed',
    0
  );
  const taskId = 'task-alpha-passed-final';
  startFormalAlphaLiteTask(repositoryRoot, stateRoot, taskId);
  recordProceedGate(stateRoot, taskId);
  const finishArgs = [
    'finish',
    '--state-root', stateRoot,
    '--task-id', taskId,
    '--status', 'completed',
    '--execute-checks',
    '--check-profile', 'full',
    '--knowledge-decision', 'none'
  ];
  const first = run('task-lifecycle.mjs', finishArgs);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(counterValue(counterPath), 1);
  const completed = JSON.parse(first.stdout);
  assert.equal(completed.task.execution.alphaLiteCheckPolicy.duplicateFinal, false);
  assert.equal(completed.task.execution.verificationSnapshot.source, 'internal-execution');

  const repeated = run('task-lifecycle.mjs', finishArgs);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(JSON.parse(repeated.stdout).idempotent, true);
  assert.equal(counterValue(counterPath), 1);
});

test('task lifecycle cannot complete with unavailable executed checks', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-checks-'));
  const checksFile = path.join(temporaryRoot, 'checks.json');
  fs.writeFileSync(checksFile, JSON.stringify({
    mode: 'execute',
    profile: 'fast',
    status: 'unavailable',
    reason: 'no-checks-for-profile',
    ok: false,
    results: []
  }));
  const start = run('task-lifecycle.mjs', [
    'legacy-start', '--compatibility-reason', 'test',
    '--state-root',
    temporaryRoot,
    '--cwd',
    SYSTEM_ROOT,
    '--intent',
    '验证空检查不能形成假完成',
    '--task-type',
    'system'
  ]);
  assert.equal(start.status, 0, start.stderr);
  const taskId = JSON.parse(start.stdout).task.taskId;
  recordProceedGate(temporaryRoot, taskId);
  const rejected = run('task-lifecycle.mjs', [
    'finish',
    '--state-root',
    temporaryRoot,
    '--task-id',
    taskId,
    '--status',
    'completed',
    '--checks-file',
    checksFile,
    '--knowledge-decision',
    'none'
  ]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /不能使用外部 checks-file/);

  const failed = run('task-lifecycle.mjs', [
    'finish',
    '--state-root',
    temporaryRoot,
    '--task-id',
    taskId,
    '--status',
    'failed',
    '--checks-file',
    checksFile,
    '--knowledge-decision',
    'none'
  ]);
  assert.equal(failed.status, 0, failed.stderr);
  const task = JSON.parse(failed.stdout).task;
  assert.equal(task.execution.checkSummary.total, null);
  assert.equal(task.execution.checkSummary.confidence, 'unavailable');
  assert.equal(task.execution.checkProvenance, 'external-file');
});

test('task lifecycle preserves non-ASCII porcelain paths without quoted escapes', () => {
  const repositoryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-repo-'));
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-state-'));
  runGitCommand(repositoryRoot, ['init']);
  fs.writeFileSync(path.join(repositoryRoot, '中文.txt'), 'evidence\n');
  const start = run('task-lifecycle.mjs', [
    'legacy-start', '--compatibility-reason', 'test',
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
  recordProceedGate(stateRoot, taskId);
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
  const output = path.join(temporaryRoot, 'legacy-outcomes.jsonl');
  const record = run('record-outcome.mjs', [
    '--compatibility-reason',
    'test',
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
  createEvolutionEvidence(temporaryRoot, 'task-evidence');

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
    '--candidate-variant',
    'candidate-a',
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

test('automatic evolution rejects the V1.0 authoritative baseline as a target', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-evolution-authority-'));
  const result = run('manage-evolution.mjs', [
    'propose',
    '--state-root', temporaryRoot,
    '--cwd', SYSTEM_ROOT,
    '--target-type', 'policy',
    '--scope', 'system',
    '--target-files', '70-文档/10-架构/40-AI软件工程操作系统V1.0权威基线.md',
    '--problem', '尝试自动修改权威基线',
    '--hypothesis', '该目标必须被保护门禁拒绝',
    '--risk', 'high',
    '--rollback-plan', '不应产生提案'
  ]);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /不得把 V1.0 权威基线作为 target/);
});

test('system evolution proposal remains draft without multiple task evidence', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-evolution-'));
  createEvolutionEvidence(temporaryRoot, 'task-evidence', 'failed');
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

test('hand-written Outcome cannot substitute for a bound formal evolution artifact', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-evolution-'));
  createEvolutionEvidence(temporaryRoot, 'task-evidence');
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
    '--candidate-variant',
    'candidate-a',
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
    '5'
  ]);
  assert.equal(evaluation.status, 1);
  assert.match(evaluation.stderr, /baseline\/candidate Git artifact/);
  assert.equal(fs.existsSync(path.join(temporaryRoot, 'evolution', 'experiments')), false);
});

test('legacy synthetic proposal cannot be treated as an insufficient formal cohort', () => {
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
    '5'
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /baseline\/candidate Git artifact/);
});

test('manual Outcome rows cannot authorize promotion of an otherwise valid candidate commit', () => {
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

  createEvolutionEvidence(stateRoot, 'task-evidence');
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
    '5'
  ]);
  assert.equal(evaluation.status, 0, evaluation.stderr);
  const evaluated = JSON.parse(evaluation.stdout);
  assert.equal(evaluated.experiment.verdict, 'insufficient_evidence');
  assert.equal(evaluated.proposal.status, 'ready');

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
  assert.equal(promotion.status, 1);
  assert.match(promotion.stderr, /只有评测结论为 promote/);
  assert.equal(runGitCommand(repositoryRoot, ['rev-parse', 'HEAD']), runGitCommand(
    repositoryRoot,
    ['rev-parse', 'main']
  ));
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
    '--compatibility-reason', 'test',
    '--output',
    path.join(temporaryRoot, 'legacy-outcomes.jsonl'),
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

test('direct outcome recording cannot bypass strong knowledge gates', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcomes-'));
  const result = run('record-outcome.mjs', [
    '--compatibility-reason', 'test',
    '--output',
    path.join(temporaryRoot, 'legacy-outcomes.jsonl'),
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
  assert.match(result.stderr, /必须通过 task-lifecycle finish/);
});

test('direct validated outcome recording also requires task lifecycle evidence', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcomes-'));
  const result = run('record-outcome.mjs', [
    '--compatibility-reason', 'test',
    '--output',
    path.join(temporaryRoot, 'legacy-outcomes.jsonl'),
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
  assert.match(result.stderr, /必须通过 task-lifecycle finish/);
});
