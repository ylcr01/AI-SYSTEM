import { parseArgs } from './lib/args.mjs';
import { publicContext, resolveContext } from './lib/registry.mjs';

const args = parseArgs(process.argv.slice(2));

try {
  const context = resolveContext({
    cwd: args.cwd,
    projectId: args.project,
    templateId: args.template
  });
  console.log(JSON.stringify(publicContext(context), null, 2));
} catch (error) {
  console.error('上下文解析失败: ' + error.message);
  process.exitCode = 1;
}
