import path from 'node:path';
import { parseArgs } from './lib/args.mjs';
import { readOutcomeRecords, summarizeOutcomes } from './lib/evaluation.mjs';
import { SYSTEM_ROOT } from './lib/registry.mjs';

const args = parseArgs(process.argv.slice(2));
const input = path.resolve(args.input ?? path.join(SYSTEM_ROOT, '80-运行状态', 'outcomes.jsonl'));

try {
  const records = readOutcomeRecords(input);
  if (records.length === 0) {
    console.log(JSON.stringify({ input, records: 0, variants: {} }, null, 2));
  } else {
    console.log(JSON.stringify({
      input,
      ...summarizeOutcomes(records)
    }, null, 2));
  }
} catch (error) {
  console.error('系统效果评测失败: ' + error.message);
  process.exitCode = 1;
}
