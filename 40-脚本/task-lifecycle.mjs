import { parseArgs } from './lib/args.mjs';
import { finishTask, showTask, startTask } from './lib/task-run.mjs';

const args = parseArgs(process.argv.slice(2));
const command = args._[0];

function optionalString(name) {
  const value = args[name];
  if (value === undefined || value === true || value === '') {
    return null;
  }
  return String(value);
}

function optionalBoolean(name) {
  const value = optionalString(name);
  if (value === null) {
    return null;
  }
  if (!['true', 'false'].includes(value)) {
    throw new Error('--' + name + ' 只能是 true 或 false');
  }
  return value === 'true';
}

function optionalNumber(name) {
  const value = optionalString(name);
  if (value === null) {
    return null;
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error('--' + name + ' 必须是非负数字');
  }
  return number;
}

function required(name) {
  const value = optionalString(name);
  if (value === null) {
    throw new Error('缺少参数 --' + name);
  }
  return value;
}

function printHelp() {
  console.log(`用法:
  node ./40-脚本/task-lifecycle.mjs start --cwd <path> --intent <summary>
  node ./40-脚本/task-lifecycle.mjs finish --task-id <id> --status <status>
  node ./40-脚本/task-lifecycle.mjs show --task-id <id>

finish 可选参数:
  --execute-checks
  --checks-file <run-checks-json>
  --turn-id <observability-turn-id>
  --first-pass true|false
  --rework <count>
  --user-corrections <count>
  --knowledge-decision none|pending|candidate|validated|promoted
  --knowledge-scope project|template|universal
  --knowledge-note <note>`);
}

try {
  let result;
  if (command === 'start') {
    result = startTask({
      cwd: args.cwd,
      intent: optionalString('intent') ?? '',
      project: optionalString('project'),
      template: optionalString('template'),
      cross: Boolean(args.cross),
      taskId: optionalString('task-id'),
      taskType: optionalString('task-type'),
      variant: optionalString('variant') ?? 'baseline',
      risk: optionalString('risk'),
      complexity: optionalString('complexity'),
      proposalId: optionalString('proposal-id'),
      stateRoot: optionalString('state-root')
    });
  } else if (command === 'finish') {
    result = finishTask({
      taskId: required('task-id'),
      status: required('status'),
      stateRoot: optionalString('state-root'),
      outcomes: optionalString('outcomes'),
      executeChecks: Boolean(args['execute-checks']),
      checksFile: optionalString('checks-file'),
      checkTimeout: optionalNumber('check-timeout'),
      turnId: optionalString('turn-id'),
      firstPass: optionalBoolean('first-pass'),
      reworkCount: optionalNumber('rework'),
      userCorrections: optionalNumber('user-corrections'),
      knowledgeDecision: optionalString('knowledge-decision'),
      knowledgeScope: optionalString('knowledge-scope'),
      knowledgeNote: optionalString('knowledge-note')
    });
  } else if (command === 'show') {
    result = showTask({
      taskId: required('task-id'),
      stateRoot: optionalString('state-root')
    });
  } else {
    printHelp();
    process.exitCode = command ? 1 : 0;
  }
  if (result) {
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error('任务生命周期失败: ' + error.message);
  process.exitCode = 1;
}
