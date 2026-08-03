import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  acceptTask,
  createTaskRecord,
  moveTaskStage,
  recordDelivery,
  showTask,
  taskReport,
  usageReport
} from '../40-脚本/lib/task-record.mjs';
import {
  executeRenamePlan,
  previewRenamePlan,
  validateRenamePlan
} from '../40-脚本/rename-directory.mjs';

const SYSTEM_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempState(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-light-task-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function context(projectRoot) {
  return {
    context: {
      kind: 'project-module',
      gitRoot: projectRoot,
      project: { id: 'sample', path: projectRoot },
      module: { id: 'sample-web', role: 'web' },
      template: { id: 'web-template' }
    },
    filesToRead: ['D:\\project\\AGENTS.md'],
    skills: [{ name: 'develop-web', path: 'D:\\skill\\SKILL.md' }]
  };
}

test('目录改名清单只允许目录与 local.paths 路径登记', (t) => {
  const root = tempState(t);
  const systemRoot = path.join(root, 'system');
  const directoryRoot = path.join(root, 'templates');
  const oldDirectory = path.join(directoryRoot, 'old-name');
  const newDirectory = path.join(directoryRoot, 'new-name');
  const registryDirectory = path.join(systemRoot, '10-注册表');
  const registryFile = path.join(registryDirectory, 'local.paths.json');
  fs.mkdirSync(oldDirectory, { recursive: true });
  fs.mkdirSync(registryDirectory, { recursive: true });
  fs.writeFileSync(registryFile, JSON.stringify({ 'template.example': oldDirectory }, null, 2) + '\n');

  const rawPlan = {
    schemaVersion: 1,
    kind: 'outer-directory-rename',
    moves: [{ from: oldDirectory, to: newDirectory }],
    registrations: [{
      file: registryFile,
      key: 'template.example',
      from: oldDirectory,
      to: newDirectory
    }]
  };
  const plan = validateRenamePlan(rawPlan, { systemRoot });
  const preview = previewRenamePlan(plan);
  assert.equal(preview.mode, 'preview');
  assert.deepEqual(preview.policy.doesNotRun, ['install', 'build', 'test', 'lint']);

  const executed = executeRenamePlan(plan);
  assert.equal(executed.mode, 'execute');
  assert.equal(fs.existsSync(oldDirectory), false);
  assert.equal(fs.existsSync(newDirectory), true);
  assert.equal(JSON.parse(fs.readFileSync(registryFile, 'utf8'))['template.example'], newDirectory);

  assert.throws(() => validateRenamePlan({
    ...rawPlan,
    templateId: 'should-not-be-here'
  }, { systemRoot }), /不允许的字段/);
});

test('准备拒绝不存在的目标路径', (t) => {
  const stateRoot = tempState(t);
  const missingPath = path.join(stateRoot, 'missing');
  const result = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '准备',
    '--cwd', missingPath,
    '--intent', '修改目标文件',
    '--state-root', stateRoot
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /目标路径不可访问/);
});

test('任务可从准备、阶段、交付走到用户验收', (t) => {
  const stateRoot = tempState(t);
  const projectRoot = path.join(stateRoot, 'project');
  fs.mkdirSync(projectRoot);
  const created = createTaskRecord({
    stateRoot,
    taskId: 'task-20260720000000000-1234abcd',
    summary: '实现一个轻量功能',
    cwd: stateRoot,
    context: context(projectRoot),
    acceptanceCriteria: '功能完成且目标检查通过',
    authorizedScope: 'D:\\project',
    baseline: {
      gitRoot: projectRoot,
      head: '1234567890123456789012345678901234567890',
      files: []
    },
    contextLookupMs: 25,
    startedAt: '2026-07-20T00:00:00.000Z',
    preparedAt: '2026-07-20T00:00:01.000Z'
  });
  assert.equal(created.task.context.projectId, 'sample');
  assert.equal(created.task.context.templateId, 'web-template');
  assert.equal(created.task.checkProfile, 'standard');
  assert.equal(created.task.acceptanceCriteria, '功能完成且目标检查通过');
  assert.equal(created.task.authorizedScope, 'D:\\project');

  const activeReport = taskReport({ stateRoot });
  assert.equal(activeReport.taskCount, 1);
  assert.equal(activeReport.activeCount, 1);

  moveTaskStage({
    stateRoot,
    taskId: created.task.taskId,
    name: '加载能力',
    at: '2026-07-20T00:00:02.000Z'
  });
  moveTaskStage({
    stateRoot,
    taskId: created.task.taskId,
    name: '编码',
    at: '2026-07-20T00:00:03.000Z'
  });
  assert.throws(() => recordDelivery({
    stateRoot,
    taskId: created.task.taskId,
    check: {
      status: 'passed',
      profile: 'fast',
      startedAt: '2026-07-20T00:00:08.000Z',
      finishedAt: '2026-07-20T00:00:09.000Z',
      results: [{ name: 'static', status: 0, durationMs: 1000 }]
    },
    knowledgeExperience: '表格刷新后保持稳定实体映射',
    knowledgeRootCause: '数组序号被误用为稳定业务标识',
    knowledgeKeywords: ['表格', '唯一键']
  }), /缺少经验触发现象/);

  const delivered = recordDelivery({
    stateRoot,
    taskId: created.task.taskId,
    check: {
      status: 'passed',
      profile: 'fast',
      startedAt: '2026-07-20T00:00:08.000Z',
      finishedAt: '2026-07-20T00:00:09.000Z',
      results: [{ name: 'static', status: 0, durationMs: 1000 }]
    },
    evidence: {
      fingerprint: 'delivery-fingerprint',
      files: [{ path: 'src/page.ts', hash: 'file-hash' }]
    },
    note: '实现完成',
    residualRisk: '无已知风险',
    knowledgeExperience: '表格刷新后保持稳定实体映射',
    knowledgeTrigger: '表格刷新后，选中项或编辑对象发生错位',
    knowledgeRootCause: '数组序号被误用为稳定业务标识',
    knowledgeAction: '确认实体标识来源，并在刷新和重新排序后继续使用稳定业务键',
    knowledgeVerification: '验证目标实体映射正确，并确认刷新前后的选择和编辑行为均未回归',
    knowledgeBoundary: '适用于列表顺序可能变化的实体映射；不适用于数组序号本身就是业务标识的场景',
    knowledgeKeywords: ['表格', '唯一键']
  });
  assert.equal(delivered.task.status, '等待验收');
  assert.equal(delivered.task.timingsMs.coding, 5000);
  assert.deepEqual(delivered.delivery.changedFiles, ['src/page.ts']);
  assert.equal(delivered.delivery.knowledgeExperience.scope, 'project');

  assert.throws(() => acceptTask({
    stateRoot,
    taskId: created.task.taskId,
    decision: 'passed',
    evidenceFingerprint: 'changed-fingerprint',
    at: '2026-07-20T00:00:11.000Z'
  }), /目标文件已经变化/);

  const accepted = acceptTask({
    stateRoot,
    taskId: created.task.taskId,
    decision: 'passed',
    evidenceFingerprint: 'delivery-fingerprint',
    at: '2026-07-20T00:00:12.000Z'
  });
  assert.equal(accepted.task.status, '已验收');
  assert.equal(accepted.task.firstPass, true);
  assert.equal(accepted.task.timingsMs.waitingForAcceptance, 3000);
  assert.throws(() => showTask({ stateRoot, taskId: created.task.taskId }), /未找到/);

  const report = taskReport({ stateRoot });
  assert.equal(report.taskCount, 1);
  assert.equal(report.acceptedCount, 1);
  assert.equal(report.firstPassRate, 1);
  assert.equal(report.bottleneck.stage, 'coding');
  const usage = usageReport({ stateRoot });
  assert.equal(usage.acceptedTaskCount, 1);
  assert.equal(usage.experienceCount, 1);
  const experienceFile = path.join(
    projectRoot,
    '.ai',
    '30-经验',
    created.task.taskId + '.json'
  );
  assert.equal(fs.existsSync(experienceFile), true);
  const experience = JSON.parse(fs.readFileSync(experienceFile, 'utf8'));
  assert.equal(experience.projectId, 'sample');
  assert.equal(experience.schemaVersion, 1);
  assert.equal(Object.hasOwn(experience, 'status'), false);
  assert.equal(experience.triggers.keywords[0], '表格');
  assert.match(experience.actions, /稳定业务键/);
  assert.match(experience.verification.requirements, /未回归/);
  assert.match(experience.boundaries, /不适用于/);
  assert.equal(experience.evidence.sourceTaskId, created.task.taskId);
  assert.equal(accepted.experienceFile, experienceFile);
  assert.equal(fs.existsSync(path.join(stateRoot, '项目候选')), false);
});

test('验证失败和用户退回都会形成返工事实', (t) => {
  const stateRoot = tempState(t);
  const taskId = 'task-20260720000000000-abcd1234';
  createTaskRecord({
    stateRoot,
    taskId,
    summary: '修复问题',
    cwd: stateRoot,
    context: context(stateRoot),
    startedAt: '2026-07-20T00:00:00.000Z',
    preparedAt: '2026-07-20T00:00:00.500Z'
  });
  recordDelivery({
    stateRoot,
    taskId,
    check: {
      status: 'failed',
      startedAt: '2026-07-20T00:00:01.000Z',
      finishedAt: '2026-07-20T00:00:02.000Z'
    }
  });
  assert.equal(showTask({ stateRoot, taskId }).task.reworkCount, 1);

  recordDelivery({
    stateRoot,
    taskId,
    check: {
      status: 'passed',
      startedAt: '2026-07-20T00:00:03.000Z',
      finishedAt: '2026-07-20T00:00:04.000Z'
    }
  });
  acceptTask({
    stateRoot,
    taskId,
    decision: 'rejected',
    at: '2026-07-20T00:00:05.000Z',
    note: '验收发现遗漏'
  });
  assert.equal(showTask({ stateRoot, taskId }).task.reworkCount, 2);

  recordDelivery({
    stateRoot,
    taskId,
    check: {
      status: 'passed',
      startedAt: '2026-07-20T00:00:06.000Z',
      finishedAt: '2026-07-20T00:00:07.000Z'
    }
  });
  const accepted = acceptTask({
    stateRoot,
    taskId,
    decision: 'passed',
    at: '2026-07-20T00:00:08.000Z'
  });
  assert.equal(accepted.task.firstPass, false);
  assert.equal(taskReport({ stateRoot }).reworkTaskCount, 1);
});

test('交付证据隔离原有和越界改动并阻止变化后的验收', (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-light-evidence-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const repository = path.join(workspace, 'repository');
  const stateRoot = path.join(workspace, 'state');
  const authorizedScope = path.join(repository, 'allowed');
  fs.mkdirSync(path.join(repository, '.ai'), { recursive: true });
  fs.mkdirSync(authorizedScope, { recursive: true });
  fs.writeFileSync(path.join(repository, '.ai', 'checks.json'), JSON.stringify({
    checks: [{
      name: 'target-check',
      command: 'node',
      args: ['-e', 'process.exit(0)'],
      profiles: ['fast'],
      sideEffect: 'none'
    }]
  }));
  fs.writeFileSync(path.join(repository, 'tracked.txt'), 'baseline\n');
  assert.equal(spawnSync('git', ['init', repository], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', repository, 'config', 'user.email', 'test@example.com'
  ], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', repository, 'config', 'user.name', 'Light Test'
  ], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['-C', repository, 'add', '.'], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', repository, 'commit', '-m', 'baseline'
  ], { encoding: 'utf8' }).status, 0);
  fs.writeFileSync(path.join(repository, 'user-existing.txt'), 'keep\n');

  const prepare = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '准备',
    '--cwd', repository,
    '--intent', '修改目标文件',
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--scope', authorizedScope
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.equal(prepare.status, 0, prepare.stderr);
  const taskId = JSON.parse(prepare.stdout)['任务编号'];
  const unsafeSkip = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--skip-checks'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.notEqual(unsafeSkip.status, 0);
  assert.match(unsafeSkip.stderr, /必须通过 --risk 说明原因/);
  const missingUnverified = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--skip-checks',
    '--evidence', '仅完成人工检查',
    '--risk', '自动检查不可用'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.notEqual(missingUnverified.status, 0);
  assert.match(missingUnverified.stderr, /必须通过 --unverified 明确未验证项/);
  const missingEvidence = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.notEqual(missingEvidence.status, 0);
  assert.match(missingEvidence.stderr, /缺少 --evidence/);
  const outsideFile = path.join(repository, 'outside.txt');
  fs.writeFileSync(outsideFile, 'outside scope\n');
  const outsideDelivery = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '目标静态检查',
    '--risk', '无已知风险'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.notEqual(outsideDelivery.status, 0);
  assert.match(outsideDelivery.stderr, /授权路径外/);
  fs.rmSync(outsideFile);
  const taskFile = path.join(authorizedScope, 'task-change.txt');
  fs.writeFileSync(taskFile, 'delivery\n');

  const deliver = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '目标静态检查通过',
    '--risk', '无已知风险'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.equal(deliver.status, 0, deliver.stderr);
  const delivery = JSON.parse(deliver.stdout);
  assert.equal(delivery['修改文件数量'], 1);
  assert.equal(typeof delivery['交付证据指纹'], 'string');

  fs.writeFileSync(taskFile, 'changed after delivery\n');
  const accept = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '验收',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--decision', '通过'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.notEqual(accept.status, 0);
  assert.match(accept.stderr, /必须重新验证和交付/);
});

test('命名检查只约束任务基线后新增的系统管理路径', (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-light-naming-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const repository = path.join(workspace, 'repository');
  const stateRoot = path.join(workspace, 'state');
  fs.mkdirSync(path.join(repository, '.ai'), { recursive: true });
  fs.writeFileSync(path.join(repository, '.ai', 'checks.json'), JSON.stringify({
    checks: [{
      name: 'target-check',
      command: 'node',
      args: ['-e', 'process.exit(0)'],
      profiles: ['fast'],
      sideEffect: 'none'
    }]
  }));
  fs.writeFileSync(path.join(repository, 'tracked.txt'), 'baseline\n');
  assert.equal(spawnSync('git', ['init', repository], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', repository, 'config', 'user.email', 'test@example.com'
  ], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', repository, 'config', 'user.name', 'Light Test'
  ], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['-C', repository, 'add', '.'], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', repository, 'commit', '-m', 'baseline'
  ], { encoding: 'utf8' }).status, 0);

  fs.writeFileSync(path.join(repository, '.ai', 'legacy bad.md'), '存量名称\n');
  const prepare = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '准备',
    '--cwd', repository,
    '--intent', '新增系统管理文件',
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--scope', repository
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.equal(prepare.status, 0, prepare.stderr);
  const taskId = JSON.parse(prepare.stdout)['任务编号'];

  const invalidFile = path.join(repository, '.ai', 'bad_name.md');
  fs.writeFileSync(invalidFile, '新增违规名称\n');
  const invalidDelivery = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '新增路径命名检查',
    '--risk', '无已知风险'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.notEqual(invalidDelivery.status, 0);
  assert.match(invalidDelivery.stderr, /bad_name\.md/);
  fs.rmSync(invalidFile);

  const temporaryName = path.join(repository, '.ai', 'report-final.md');
  const localFile = path.join(repository, '.ai', 'servers.local.md');
  fs.writeFileSync(temporaryName, '临时状态名称\n');
  fs.writeFileSync(localFile, '未忽略的本机文件\n');
  const hardRuleDelivery = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '新增路径命名检查',
    '--risk', '无已知风险'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.notEqual(hardRuleDelivery.status, 0);
  assert.match(hardRuleDelivery.stderr, /report-final\.md/);
  assert.match(hardRuleDelivery.stderr, /servers\.local\.md/);
  fs.rmSync(temporaryName);
  fs.rmSync(localFile);

  const validFile = path.join(repository, '.ai', '10-新增经验.md');
  fs.writeFileSync(validFile, '新增合规名称\n');
  fs.writeFileSync(path.join(repository, 'business_source.md'), '业务源码遵守项目规则\n');
  const validDelivery = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '新增路径命名和目标检查通过',
    '--risk', '无已知风险'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.equal(validDelivery.status, 0, validDelivery.stderr);
  const delivery = JSON.parse(validDelivery.stdout);
  assert.equal(delivery['修改文件数量'], 2);
});

test('AI 工作区根目录对全部新增路径执行命名检查', (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-light-workspace-naming-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const repository = path.join(workspace, '01-AI测试工作区');
  const stateRoot = path.join(workspace, 'state');
  fs.mkdirSync(path.join(repository, '.ai'), { recursive: true });
  fs.writeFileSync(path.join(repository, '.ai', 'checks.json'), JSON.stringify({
    checks: [{
      name: 'target-check',
      command: 'node',
      args: ['-e', 'process.exit(0)'],
      profiles: ['fast'],
      sideEffect: 'none'
    }]
  }));
  fs.writeFileSync(path.join(repository, 'tracked.txt'), 'baseline\n');
  assert.equal(spawnSync('git', ['init', repository], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', repository, 'config', 'user.email', 'test@example.com'
  ], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', repository, 'config', 'user.name', 'Light Test'
  ], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['-C', repository, 'add', '.'], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', repository, 'commit', '-m', 'baseline'
  ], { encoding: 'utf8' }).status, 0);

  const prepare = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '准备',
    '--cwd', repository,
    '--intent', '新增工作区文件',
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--scope', repository
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.equal(prepare.status, 0, prepare.stderr);
  const taskId = JSON.parse(prepare.stdout)['任务编号'];

  fs.writeFileSync(path.join(repository, 'bad_name.md'), '新增违规名称\n');
  const delivery = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '工作区新增路径命名检查',
    '--risk', '无已知风险'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.notEqual(delivery.status, 0);
  assert.match(delivery.stderr, /bad_name\.md/);
});

function verificationRepository(t, checkArgs, options = {}) {
  const workspace = tempState(t);
  const repository = path.join(workspace, 'repository');
  const stateRoot = path.join(workspace, 'state');
  fs.mkdirSync(path.join(repository, '.ai'), { recursive: true });
  fs.writeFileSync(path.join(repository, '.ai', 'checks.json'), JSON.stringify({
    checks: [{
      name: 'target-check',
      command: 'node',
      args: checkArgs,
      profiles: ['fast', 'standard', 'full'],
      sideEffect: 'none',
      cacheable: options.cacheable ?? true
    }]
  }));
  fs.writeFileSync(path.join(repository, 'target.txt'), 'baseline\n');
  assert.equal(spawnSync('git', ['init', repository], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', repository, 'config', 'user.email', 'test@example.com'
  ], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', repository, 'config', 'user.name', 'Light Test'
  ], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['-C', repository, 'add', '.'], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', repository, 'commit', '-m', 'baseline'
  ], { encoding: 'utf8' }).status, 0);
  return { repository, stateRoot };
}

function runTask(args, options = {}) {
  return spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    ...args
  ], {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...(options.env ?? {}) }
  });
}

test('未指定档位时普通任务默认使用标准验证', (t) => {
  const { repository, stateRoot } = verificationRepository(t, ['-e', 'process.exit(0)']);
  const prepare = runTask([
    '准备',
    '--cwd', repository,
    '--intent', '修改普通功能',
    '--state-root', stateRoot,
    '--scope', repository
  ]);
  assert.equal(prepare.status, 0, prepare.stderr);
  const taskId = JSON.parse(prepare.stdout)['任务编号'];
  fs.writeFileSync(path.join(repository, 'target.txt'), 'changed\n');

  const delivery = runTask([
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--evidence', '标准目标检查通过'
  ]);
  assert.equal(delivery.status, 0, delivery.stderr);
  assert.equal(JSON.parse(delivery.stdout)['验证档位'], '标准');
});

test('相同输入复用通过的验证证据', (t) => {
  const { repository, stateRoot } = verificationRepository(t, ['-e', 'process.exit(0)']);
  const prepare = runTask([
    '准备',
    '--cwd', repository,
    '--intent', '修改普通功能',
    '--state-root', stateRoot,
    '--scope', repository,
    '--profile', '轻量'
  ]);
  assert.equal(prepare.status, 0, prepare.stderr);
  const taskId = JSON.parse(prepare.stdout)['任务编号'];
  fs.writeFileSync(path.join(repository, 'target.txt'), 'changed\n');

  const first = runTask([
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '目标检查通过'
  ]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout)['验证证据复用'], false);

  const second = runTask([
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '复用未失效的目标检查'
  ]);
  assert.equal(second.status, 0, second.stderr);
  const delivery = JSON.parse(second.stdout);
  assert.equal(delivery['验证证据复用'], true);
  assert.equal(delivery['复用交付次数'], 1);
  assert.equal(delivery['验证耗时毫秒'], 0);
});

test('未声明可缓存的检查不会复用通过结果', (t) => {
  const { repository, stateRoot } = verificationRepository(
    t,
    ['-e', 'process.exit(0)'],
    { cacheable: false }
  );
  const prepare = runTask([
    '准备',
    '--cwd', repository,
    '--intent', '修改普通功能',
    '--state-root', stateRoot,
    '--scope', repository,
    '--profile', '轻量'
  ]);
  assert.equal(prepare.status, 0, prepare.stderr);
  const taskId = JSON.parse(prepare.stdout)['任务编号'];
  fs.writeFileSync(path.join(repository, 'target.txt'), 'changed\n');
  const deliveryArgs = [
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '目标检查通过'
  ];
  assert.equal(runTask(deliveryArgs).status, 0);
  const second = runTask(deliveryArgs);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout)['验证证据复用'], false);
});

test('自动检查改变任务输入后原证据立即失效', (t) => {
  const { repository, stateRoot } = verificationRepository(t, [
    '-e', "require('node:fs').writeFileSync('target.txt', 'check changed\\n')"
  ]);
  const prepare = runTask([
    '准备',
    '--cwd', repository,
    '--intent', '修改普通功能',
    '--state-root', stateRoot,
    '--scope', repository,
    '--profile', '轻量'
  ]);
  assert.equal(prepare.status, 0, prepare.stderr);
  const taskId = JSON.parse(prepare.stdout)['任务编号'];
  fs.writeFileSync(path.join(repository, 'target.txt'), 'user changed\n');

  const delivery = runTask([
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '目标检查'
  ]);
  assert.notEqual(delivery.status, 0);
  const output = JSON.parse(delivery.stdout);
  assert.equal(output['验证状态'], '不可用');
  assert.match(output['验证失败原因'], /自动验证改变了任务输入/);
});

test('环境输入真实变化后允许形成新的稳定验证证据', (t) => {
  const { repository, stateRoot } = verificationRepository(t, [
    '-e', "process.exit(process.env.TEST_SERVICE_READY === '1' ? 0 : 1)"
  ], { cacheable: false });
  const prepare = runTask([
    '准备',
    '--cwd', repository,
    '--intent', '验证服务集成',
    '--state-root', stateRoot,
    '--scope', repository,
    '--profile', '轻量'
  ]);
  assert.equal(prepare.status, 0, prepare.stderr);
  const taskId = JSON.parse(prepare.stdout)['任务编号'];
  fs.writeFileSync(path.join(repository, 'target.txt'), 'changed\n');
  const deliveryArgs = [
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '服务集成检查'
  ];
  const failed = runTask(deliveryArgs, { env: { TEST_SERVICE_READY: '0' } });
  assert.notEqual(failed.status, 0);

  const blocked = runTask(deliveryArgs, { env: { TEST_SERVICE_READY: '1' } });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /禁止重复运行失败检查/);

  const verified = runTask([
    ...deliveryArgs,
    '--input-change', 'environment',
    '--input-change-reason', '测试服务已经启动并完成健康检查'
  ], { env: { TEST_SERVICE_READY: '1' } });
  assert.equal(verified.status, 0, verified.stderr);
  const output = JSON.parse(verified.stdout);
  assert.equal(output['验证状态'], '通过');
  assert.equal(output['验证输入变化'].type, 'environment');
});

test('相同输入的失败检查只允许一次诊断性重试', (t) => {
  const { repository, stateRoot } = verificationRepository(t, ['-e', 'process.exit(1)']);
  const prepare = runTask([
    '准备',
    '--cwd', repository,
    '--intent', '修复普通功能',
    '--state-root', stateRoot,
    '--scope', repository,
    '--profile', '轻量'
  ]);
  assert.equal(prepare.status, 0, prepare.stderr);
  const taskId = JSON.parse(prepare.stdout)['任务编号'];
  fs.writeFileSync(path.join(repository, 'target.txt'), 'changed\n');
  const deliveryArgs = [
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '目标检查'
  ];

  const first = runTask(deliveryArgs);
  assert.notEqual(first.status, 0);
  const blocked = runTask(deliveryArgs);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /禁止重复运行失败检查/);

  const diagnostic = runTask([
    ...deliveryArgs,
    '--diagnostic-retry',
    '--retry-reason', '确认是否为偶发失败'
  ]);
  assert.notEqual(diagnostic.status, 0);
  const blockedAgain = runTask([
    ...deliveryArgs,
    '--diagnostic-retry',
    '--retry-reason', '再次确认'
  ]);
  assert.notEqual(blockedAgain.status, 0);
  assert.match(blockedAgain.stderr, /已经使用过一次诊断性重试/);
});

test('普通任务达到验证预算后停止并报告', (t) => {
  const { repository, stateRoot } = verificationRepository(t, [
    '-e', 'setTimeout(() => process.exit(0), 500)'
  ]);
  const prepare = runTask([
    '准备',
    '--cwd', repository,
    '--intent', '修改普通功能',
    '--state-root', stateRoot,
    '--scope', repository,
    '--profile', '轻量',
    '--verification-budget-seconds', '0.05'
  ]);
  assert.equal(prepare.status, 0, prepare.stderr);
  const taskId = JSON.parse(prepare.stdout)['任务编号'];
  fs.writeFileSync(path.join(repository, 'target.txt'), 'changed\n');

  const delivery = runTask([
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '目标检查'
  ]);
  assert.notEqual(delivery.status, 0);
  const output = JSON.parse(delivery.stdout);
  assert.equal(output['验证状态'], '不可用');
  assert.match(output['验证失败原因'], /验证达到预算/);
  const waiting = runTask([
    '查看',
    '--task-id', taskId,
    '--state-root', stateRoot
  ]);
  assert.equal(JSON.parse(waiting.stdout)['状态'], '等待用户决定');

  const continued = runTask([
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--continue-verification',
    '--continuation-note', '用户明确要求自行判断并继续',
    '--evidence', '用户授权后完成目标检查'
  ]);
  assert.equal(continued.status, 0, continued.stderr);
  assert.equal(JSON.parse(continued.stdout)['验证状态'], '通过');
});

test('完整验证档位不会把普通任务升级为高风险', (t) => {
  const { repository, stateRoot } = verificationRepository(t, [
    '-e', 'setTimeout(() => process.exit(0), 500)'
  ]);
  const prepare = runTask([
    '准备',
    '--cwd', repository,
    '--intent', '完整验证普通功能',
    '--state-root', stateRoot,
    '--scope', repository,
    '--profile', '完整',
    '--verification-budget-seconds', '0.05'
  ]);
  assert.equal(prepare.status, 0, prepare.stderr);
  const taskId = JSON.parse(prepare.stdout)['任务编号'];
  fs.writeFileSync(path.join(repository, 'target.txt'), 'changed\n');

  const delivery = runTask([
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '完整',
    '--evidence', '完整目标检查'
  ]);
  assert.notEqual(delivery.status, 0);
  const output = JSON.parse(delivery.stdout);
  assert.deepEqual(output['高风险升级原因'], []);
  assert.equal(output['验证状态'], '不可用');
  assert.match(output['验证失败原因'], /验证达到预算/);
});

test('任务文本中的风险关键词只提示而不强制升级', (t) => {
  const { repository, stateRoot } = verificationRepository(t, ['-e', 'process.exit(0)']);
  const prepare = runTask([
    '准备',
    '--cwd', repository,
    '--intent', '修改权限帮助文档',
    '--state-root', stateRoot,
    '--scope', repository,
    '--profile', '轻量'
  ]);
  assert.equal(prepare.status, 0, prepare.stderr);
  const taskId = JSON.parse(prepare.stdout)['任务编号'];
  fs.writeFileSync(path.join(repository, 'target.txt'), 'documentation changed\n');

  const delivery = runTask([
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '帮助文档目标检查通过'
  ]);
  assert.equal(delivery.status, 0, delivery.stderr);
  const output = JSON.parse(delivery.stdout);
  assert.deepEqual(output['高风险升级原因'], []);
  assert.ok(output['风险提示'].some((item) => item.includes('权限或安全')));
});

test('命中高风险条件时必须说明升级原因', (t) => {
  const { repository, stateRoot } = verificationRepository(t, ['-e', 'process.exit(0)']);
  const prepare = runTask([
    '准备',
    '--cwd', repository,
    '--intent', '修改权限校验',
    '--state-root', stateRoot,
    '--scope', repository,
    '--profile', '轻量'
  ]);
  assert.equal(prepare.status, 0, prepare.stderr);
  const taskId = JSON.parse(prepare.stdout)['任务编号'];
  fs.mkdirSync(path.join(repository, 'auth'));
  fs.writeFileSync(path.join(repository, 'auth', 'permission.txt'), 'changed\n');

  const missingReason = runTask([
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
    '--evidence', '权限路径检查'
  ]);
  assert.notEqual(missingReason.status, 0);
  assert.match(missingReason.stderr, /必须通过 --upgrade-reason/);

  const delivery = runTask([
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '完整',
    '--upgrade-reason', '权限修改需要增加相关验证',
    '--evidence', '权限路径检查通过'
  ]);
  assert.equal(delivery.status, 0, delivery.stderr);
  assert.ok(JSON.parse(delivery.stdout)['高风险升级原因']
    .some((reason) => reason.includes('权限或安全')));
});
