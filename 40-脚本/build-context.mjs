import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from './lib/args.mjs';
import { buildContext } from './lib/context-builder.mjs';

const args = parseArgs(process.argv.slice(2));

function optionalAlphaLiteInput(value) {
  if (value === undefined || value === true || value === '') {
    return null;
  }
  const filePath = path.resolve(String(value));
  const stat = fs.statSync(filePath);
  if (stat.size > 64 * 1024) {
    throw new Error('--alpha-lite-input 文件不能超过 64 KiB');
  }
  const input = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('--alpha-lite-input 必须包含 JSON 对象');
  }
  return input;
}

try {
  const result = buildContext({
    cwd: args.cwd,
    project: args.project,
    template: args.template,
    intent: args.intent ?? '',
    cross: Boolean(args.cross),
    systemArea: args['system-area'],
    authorityChange: args['authority-change'],
    alphaLiteInput: optionalAlphaLiteInput(args['alpha-lite-input'])
  });
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error('上下文构建失败: ' + error.message);
  process.exitCode = 1;
}
