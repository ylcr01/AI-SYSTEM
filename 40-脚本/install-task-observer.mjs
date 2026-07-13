import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './lib/args.mjs';

const args = parseArgs(process.argv.slice(2));
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const hookScript = path.join(scriptDirectory, 'task-observer-hook.mjs');
const codexHome = path.resolve(String(args['codex-home'] ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex')));
const hooksPath = path.join(codexHome, 'hooks.json');
const command = `"${process.execPath}" "${hookScript}"`;

function loadHooks() {
  if (!fs.existsSync(hooksPath)) {
    return { hooks: {} };
  }
  const parsed = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('hooks.json 顶层必须是 JSON 对象');
  }
  parsed.hooks ??= {};
  if (!parsed.hooks || typeof parsed.hooks !== 'object' || Array.isArray(parsed.hooks)) {
    throw new Error('hooks 字段必须是 JSON 对象');
  }
  return parsed;
}

function isOurHook(hook) {
  return hook?.type === 'command'
    && typeof hook.command === 'string'
    && hook.command.toLowerCase().includes('task-observer-hook.mjs');
}

function removeOurHooks(config) {
  const groups = Array.isArray(config.hooks.Stop) ? config.hooks.Stop : [];
  config.hooks.Stop = groups.map((group) => ({
    ...group,
    hooks: Array.isArray(group.hooks) ? group.hooks.filter((hook) => !isOurHook(hook)) : []
  })).filter((group) => group.hooks.length > 0);
  if (config.hooks.Stop.length === 0) {
    delete config.hooks.Stop;
  }
}

function backup() {
  if (!fs.existsSync(hooksPath)) {
    return null;
  }
  const suffix = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = hooksPath + '.backup-' + suffix;
  fs.copyFileSync(hooksPath, backupPath);
  return backupPath;
}

try {
  const config = loadHooks();
  removeOurHooks(config);
  const uninstall = args.uninstall === true || String(args.uninstall) === 'true';
  if (!uninstall) {
    config.hooks.Stop ??= [];
    config.hooks.Stop.push({
      matcher: '',
      hooks: [{ type: 'command', command }]
    });
  }
  const backupPath = backup();
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(hooksPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
  JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  console.log(JSON.stringify({
    ok: true,
    action: uninstall ? 'uninstalled' : 'installed',
    hooksPath,
    backupPath,
    command: uninstall ? null : command,
    trustRequired: !uninstall,
    trustInstruction: uninstall ? null : '在 Codex 中运行 /hooks，审核并信任新增的用户级 Stop Hook。'
  }, null, 2));
} catch (error) {
  console.error('任务观测 Hook 配置失败: ' + error.message);
  process.exitCode = 1;
}
