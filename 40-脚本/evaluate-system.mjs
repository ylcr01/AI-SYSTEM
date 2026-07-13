import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from './lib/args.mjs';
import { SYSTEM_ROOT } from './lib/registry.mjs';

const args = parseArgs(process.argv.slice(2));
const input = path.resolve(args.input ?? path.join(SYSTEM_ROOT, '80-运行状态', 'outcomes.jsonl'));

function ratio(numerator, denominator) {
  return denominator === 0 ? null : Number((numerator / denominator).toFixed(4));
}

function average(values) {
  return values.length === 0
    ? null
    : Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2));
}

function aggregate(records) {
  const completed = records.filter((record) => record.status === 'completed');
  const templateExpected = records.filter((record) => record.templateExpected);
  const checksPassed = records.reduce((sum, record) => sum + record.checksPassed, 0);
  const checksTotal = records.reduce((sum, record) => sum + record.checksTotal, 0);
  return {
    tasks: records.length,
    completionRate: ratio(completed.length, records.length),
    firstPassRate: ratio(records.filter((record) => record.firstPass).length, records.length),
    verificationPassRate: ratio(checksPassed, checksTotal),
    templateMatchRate: ratio(
      templateExpected.filter((record) => record.templateMatched).length,
      templateExpected.length
    ),
    averageRework: average(records.map((record) => record.reworkCount)),
    averageUserCorrections: average(records.map((record) => record.userCorrections)),
    averageDurationMs: average(records.map((record) => record.durationMs)),
    averageKnowledgeFiles: average(records.map((record) => record.knowledgeFiles))
  };
}

function summarizeKnowledge(records) {
  const decisions = records.reduce((result, record) => {
    const decision = record.knowledge?.decision ?? 'none';
    result[decision] = (result[decision] ?? 0) + 1;
    return result;
  }, {});
  const pending = records.filter((record) => record.knowledge?.decision === 'pending').map((record) => ({
    taskId: record.taskId,
    recordedAt: record.recordedAt,
    scope: record.knowledge.scope,
    note: record.knowledge.note
  }));
  return { decisions, pending };
}

try {
  if (!fs.existsSync(input)) {
    console.log(JSON.stringify({ input, records: 0, variants: {} }, null, 2));
  } else {
    const records = fs.readFileSync(input, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line, index) => {
        try {
          return JSON.parse(line);
        } catch (error) {
          throw new Error('第 ' + (index + 1) + ' 行不是有效 JSON: ' + error.message);
        }
      });
    const groups = records.reduce((result, record) => {
      const variant = record.variant ?? 'baseline';
      result[variant] = [...(result[variant] ?? []), record];
      return result;
    }, {});
    const variants = Object.fromEntries(
      Object.entries(groups).map(([variant, values]) => [variant, aggregate(values)])
    );
    console.log(JSON.stringify({
      input,
      records: records.length,
      variants,
      knowledge: summarizeKnowledge(records)
    }, null, 2));
  }
} catch (error) {
  console.error('系统效果评测失败: ' + error.message);
  process.exitCode = 1;
}
