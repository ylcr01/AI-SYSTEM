import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from './lib/args.mjs';
import { SYSTEM_ROOT } from './lib/registry.mjs';

const args = parseArgs(process.argv.slice(2));

function required(name) {
  const value = args[name];
  if (value === undefined || value === true || value === '') {
    throw new Error('缺少参数 --' + name);
  }
  return String(value);
}

function booleanValue(name, fallback = false) {
  if (args[name] === undefined) {
    return fallback;
  }
  if (!['true', 'false'].includes(String(args[name]))) {
    throw new Error('--' + name + ' 只能是 true 或 false');
  }
  return String(args[name]) === 'true';
}

function numberValue(name, fallback = 0) {
  if (args[name] === undefined) {
    return fallback;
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
  if (!['completed', 'failed', 'blocked', 'cancelled'].includes(status)) {
    throw new Error('--status 值无效');
  }
  const checksPassed = numberValue('checks-passed');
  const checksTotal = numberValue('checks-total');
  if (checksPassed > checksTotal) {
    throw new Error('checks-passed 不能大于 checks-total');
  }
  const knowledgeDecision = String(args['knowledge-decision'] ?? 'none');
  if (!['none', 'pending', 'candidate', 'validated', 'promoted'].includes(knowledgeDecision)) {
    throw new Error('--knowledge-decision 值无效');
  }
  const knowledgeScope = optionalString('knowledge-scope');
  if (knowledgeScope && !['project', 'template', 'universal'].includes(knowledgeScope)) {
    throw new Error('--knowledge-scope 值无效');
  }
  const knowledgeNote = optionalString('knowledge-note');
  if (knowledgeDecision === 'pending' && !knowledgeNote) {
    throw new Error('pending 需要 --knowledge-note 说明待确认内容');
  }
  if (['candidate', 'validated', 'promoted'].includes(knowledgeDecision)) {
    if (!knowledgeScope) {
      throw new Error(knowledgeDecision + ' 需要 --knowledge-scope');
    }
    if (status !== 'completed' || checksTotal === 0 || checksPassed !== checksTotal) {
      throw new Error(knowledgeDecision + ' 需要任务完成且至少一项相关检查全部通过');
    }
  }
  if (['validated', 'promoted'].includes(knowledgeDecision) && !knowledgeNote) {
    throw new Error(knowledgeDecision + ' 需要 --knowledge-note 记录作用域证据');
  }
  const record = {
    schemaVersion: 1,
    taskId: required('task-id'),
    recordedAt: new Date().toISOString(),
    variant: String(args.variant ?? 'baseline'),
    status,
    firstPass: booleanValue('first-pass'),
    reworkCount: numberValue('rework'),
    checksPassed,
    checksTotal,
    durationMs: numberValue('duration-ms'),
    knowledgeFiles: numberValue('knowledge-files'),
    templateExpected: booleanValue('template-expected'),
    templateMatched: booleanValue('template-matched'),
    userCorrections: numberValue('user-corrections'),
    knowledge: {
      decision: knowledgeDecision,
      scope: knowledgeScope,
      note: knowledgeNote
    }
  };
  const output = path.resolve(args.output ?? path.join(SYSTEM_ROOT, '80-运行状态', 'outcomes.jsonl'));
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.appendFileSync(output, JSON.stringify(record) + '\n', 'utf8');
  console.log(JSON.stringify({ ok: true, output, taskId: record.taskId }, null, 2));
} catch (error) {
  console.error('任务结果记录失败: ' + error.message);
  process.exitCode = 1;
}
