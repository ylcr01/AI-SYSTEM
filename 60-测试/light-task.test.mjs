import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  acceptTask,
  createTaskRecord,
  moveTaskStage,
  recordDelivery,
  showTask,
  taskReport
} from '../40-脚本/lib/task-record.mjs';

function tempState(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-light-task-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function context() {
  return {
    context: {
      kind: 'project-module',
      gitRoot: 'D:\\project',
      project: { id: 'sample' },
      module: { id: 'sample-web', role: 'web' },
      template: { id: 'web-template' }
    },
    filesToRead: ['D:\\project\\AGENTS.md'],
    skills: [{ name: 'develop-web', path: 'D:\\skill\\SKILL.md' }]
  };
}

test('任务可从准备、阶段、交付走到用户验收', (t) => {
  const stateRoot = tempState(t);
  const created = createTaskRecord({
    stateRoot,
    taskId: 'task-20260720000000000-1234abcd',
    summary: '实现一个轻量功能',
    cwd: stateRoot,
    context: context(),
    contextLookupMs: 25,
    startedAt: '2026-07-20T00:00:00.000Z',
    preparedAt: '2026-07-20T00:00:01.000Z'
  });
  assert.equal(created.task.context.projectId, 'sample');
  assert.equal(created.task.context.templateId, 'web-template');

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
    note: '实现完成',
    residualRisk: '无已知风险'
  });
  assert.equal(delivered.task.status, '等待验收');
  assert.equal(delivered.task.timingsMs.coding, 5000);

  const accepted = acceptTask({
    stateRoot,
    taskId: created.task.taskId,
    decision: 'passed',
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
});

test('验证失败和用户退回都会形成返工事实', (t) => {
  const stateRoot = tempState(t);
  const taskId = 'task-20260720000000000-abcd1234';
  createTaskRecord({
    stateRoot,
    taskId,
    summary: '修复问题',
    cwd: stateRoot,
    context: context(),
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
