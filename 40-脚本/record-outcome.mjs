import path from 'node:path';
import { parseArgs } from './lib/args.mjs';
import { appendOutcome, createOutcomeRecord } from './lib/outcome.mjs';
import { SYSTEM_ROOT } from './lib/registry.mjs';

const args = parseArgs(process.argv.slice(2));

function required(name) {
  const value = args[name];
  if (value === undefined || value === true || value === '') {
    throw new Error('缺少参数 --' + name);
  }
  return String(value);
}

function optionalBooleanValue(name) {
  if (args[name] === undefined) {
    return null;
  }
  if (!['true', 'false'].includes(String(args[name]))) {
    throw new Error('--' + name + ' 只能是 true 或 false');
  }
  return String(args[name]) === 'true';
}

function optionalNumberValue(name) {
  if (args[name] === undefined) {
    return null;
  }
  const value = Number(args[name]);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error('--' + name + ' 必须是非负数字');
  }
  return value;
}

function optionalString(name) {
  const value = args[name];
  if (value === undefined || value === true || value === '') {
    return null;
  }
  return String(value);
}

try {
  const status = required('status');
  const knowledgeDecision = optionalString('knowledge-decision');
  if (['candidate', 'validated', 'promoted'].includes(knowledgeDecision)) {
    throw new Error('强知识决策必须通过 task-lifecycle finish 的内部检查与 TaskRun 证据门禁');
  }
  const record = createOutcomeRecord({
    taskId: required('task-id'),
    variant: String(args.variant ?? 'baseline'),
    status,
    firstPass: optionalBooleanValue('first-pass'),
    reworkCount: optionalNumberValue('rework'),
    checksPassed: optionalNumberValue('checks-passed'),
    checksTotal: optionalNumberValue('checks-total'),
    durationMs: optionalNumberValue('duration-ms'),
    knowledgeFiles: optionalNumberValue('knowledge-files'),
    templateExpected: optionalBooleanValue('template-expected'),
    templateMatched: optionalBooleanValue('template-matched'),
    userCorrections: optionalNumberValue('user-corrections'),
    knowledgeDecision,
    knowledgeScope: optionalString('knowledge-scope'),
    knowledgeNote: optionalString('knowledge-note'),
    taskType: optionalString('task-type'),
    projectId: optionalString('project-id'),
    moduleId: optionalString('module-id'),
    templateId: optionalString('template-id'),
    risk: optionalString('risk'),
    complexity: optionalString('complexity'),
    proposalId: optionalString('proposal-id')
  });
  const output = path.resolve(args.output ?? path.join(SYSTEM_ROOT, '80-运行状态', 'outcomes.jsonl'));
  const result = appendOutcome(output, record);
  console.log(JSON.stringify({ ok: true, output, taskId: record.taskId, appended: result.appended }, null, 2));
} catch (error) {
  console.error('任务结果记录失败: ' + error.message);
  process.exitCode = 1;
}
