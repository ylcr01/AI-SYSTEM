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
  const outsideFile = path.join(repository, 'outside.txt');
  fs.writeFileSync(outsideFile, 'outside scope\n');
  const outsideDelivery = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'task.mjs'),
    '交付',
    '--task-id', taskId,
    '--state-root', stateRoot,
    '--profile', '轻量',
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
