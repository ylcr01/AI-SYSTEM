import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from './lib/args.mjs';
import { buildContext } from './lib/context-builder.mjs';
import {
  acceptTask,
  cancelTask,
  createTaskRecord,
  listActiveTasks,
  moveTaskStage,
  recordDelivery,
  showTask,
  taskReport
} from './lib/task-record.mjs';

const args = parseArgs(process.argv.slice(2));
const actionAliases = new Map([
  ['prepare', '准备'],
  ['stage', '阶段'],
  ['deliver', '交付'],
  ['accept', '验收'],
  ['show', '查看'],
  ['list', '列表'],
  ['report', '汇总'],
  ['cancel', '取消']
]);
const action = actionAliases.get(args._[0]) ?? args._[0] ?? '帮助';

function required(name) {
  const value = args[name];
  if (value === undefined || value === true || String(value).trim() === '') {
    throw new Error('缺少 --' + name);
  }
  return String(value);
}

function profile(value) {
  const aliases = {
    light: 'fast',
    normal: 'standard',
    complete: 'full',
    '轻量': 'fast',
    '标准': 'standard',
    '完整': 'full'
  };
  const normalized = aliases[String(value ?? '轻量')] ?? String(value ?? 'fast');
  if (!['fast', 'standard', 'full'].includes(normalized)) {
    throw new Error('检查档位只能是轻量、标准或完整');
  }
  return normalized;
}

function compactChecks(result) {
  return (result?.results ?? []).map((item) => ({
    name: item.name,
    status: item.status,
    durationMs: item.durationMs,
    error: item.error ?? null
  }));
}

function runChecks(task, requestedProfile) {
  const startedAt = new Date();
  if (args['skip-checks']) {
    return {
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 0,
      status: 'skipped',
      profile: requestedProfile,
      results: []
    };
  }
  const commandArgs = [
    path.join(import.meta.dirname, 'run-checks.mjs'),
    '--cwd', task.cwd,
    '--profile', requestedProfile,
    '--execute'
  ];
  const execution = spawnSync(process.execPath, commandArgs, {
    cwd: task.cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: Number(args.timeout ?? 600000),
    maxBuffer: 4 * 1024 * 1024
  });
  const finishedAt = new Date();
  let output = null;
  try {
    output = JSON.parse(execution.stdout);
  } catch {
    // 非 JSON 输出会作为验证不可用处理，不猜测成功。
  }
  return {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    status: output?.ok === true && execution.status === 0 ? 'passed' : 'failed',
    profile: requestedProfile,
    results: compactChecks(output),
    failure: execution.error?.message ?? execution.stderr?.trim() ?? null
  };
}

function changedFilesFile(value) {
  if (!value) {
    return [];
  }
  const filePath = path.resolve(String(value));
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new Error('--changed-files-file 必须是字符串数组');
  }
  return parsed;
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

function help() {
  console.log(`轻量任务入口：
  node ./40-脚本/task.mjs 准备 --cwd <项目路径> --intent <任务摘要> [--profile 轻量|标准|完整]
  node ./40-脚本/task.mjs 阶段 --task-id <编号> --name 需求理解|加载能力|编码
  node ./40-脚本/task.mjs 交付 --task-id <编号> [--profile 轻量|标准|完整] [--note <说明>] [--risk <风险>]
  node ./40-脚本/task.mjs 验收 --task-id <编号> --decision 通过|退回 [--note <说明>]
  node ./40-脚本/task.mjs 查看 --task-id <编号>
  node ./40-脚本/task.mjs 列表
  node ./40-脚本/task.mjs 汇总
  node ./40-脚本/task.mjs 取消 --task-id <编号> [--note <原因>]

说明：阶段计时是任务边界时间，不声称能测量模型内部思考。未标记的阶段保持未记录。`);
}

try {
  if (action === '准备') {
    const startedAt = new Date();
    const cwd = path.resolve(args.cwd ?? process.cwd());
    const intent = required('intent');
    const contextStartedAt = Date.now();
    const context = buildContext({
      cwd,
      project: args.project,
      template: args.template,
      intent,
      cross: Boolean(args.cross)
    });
    print(createTaskRecord({
      stateRoot: args['state-root'],
      summary: intent,
      cwd,
      checkProfile: profile(args.profile),
      context,
      contextLookupMs: Date.now() - contextStartedAt,
      startedAt,
      preparedAt: new Date()
    }));
  } else if (action === '阶段') {
    print(moveTaskStage({
      stateRoot: args['state-root'],
      taskId: required('task-id'),
      name: required('name')
    }));
  } else if (action === '交付') {
    const current = showTask({
      stateRoot: args['state-root'],
      taskId: required('task-id')
    }).task;
    const requestedProfile = profile(args.profile ?? current.checkProfile);
    const check = runChecks(current, requestedProfile);
    const result = recordDelivery({
      stateRoot: args['state-root'],
      taskId: current.taskId,
      check,
      changedFiles: changedFilesFile(args['changed-files-file']),
      note: args.note,
      residualRisk: args.risk,
      knowledgeCandidate: args['knowledge-candidate']
    });
    print(result);
    if (check.status === 'failed') {
      process.exitCode = 1;
    }
  } else if (action === '验收') {
    const decision = required('decision');
    print(acceptTask({
      stateRoot: args['state-root'],
      taskId: required('task-id'),
      decision: decision === '通过' ? 'passed' : decision === '退回' ? 'rejected' : decision,
      note: args.note
    }));
  } else if (action === '查看') {
    print(showTask({ stateRoot: args['state-root'], taskId: required('task-id') }));
  } else if (action === '列表') {
    print(listActiveTasks({ stateRoot: args['state-root'] }));
  } else if (action === '汇总') {
    print(taskReport({ stateRoot: args['state-root'] }));
  } else if (action === '取消') {
    print(cancelTask({
      stateRoot: args['state-root'],
      taskId: required('task-id'),
      note: args.note
    }));
  } else {
    help();
  }
} catch (error) {
  console.error('轻量任务失败: ' + error.message);
  process.exitCode = 1;
}
