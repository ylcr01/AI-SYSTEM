import { parseArgs } from './lib/args.mjs';
import { buildContext } from './lib/context-builder.mjs';

const args = parseArgs(process.argv.slice(2));

try {
  const result = buildContext({
    cwd: args.cwd,
    project: args.project,
    template: args.template,
    intent: args.intent ?? '',
    cross: Boolean(args.cross),
    systemArea: args['system-area'],
    authorityChange: args['authority-change']
  });
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error('上下文构建失败: ' + error.message);
  process.exitCode = 1;
}
