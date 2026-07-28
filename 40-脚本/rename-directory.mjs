import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './lib/args.mjs';
import { atomicWriteFile } from './lib/atomic-file.mjs';
import { SYSTEM_ROOT } from './lib/registry.mjs';

const PLAN_KIND = 'outer-directory-rename';
const PLAN_KEYS = new Set(['schemaVersion', 'kind', 'moves', 'registrations']);
const MOVE_KEYS = new Set(['from', 'to']);
const REGISTRATION_KEYS = new Set(['file', 'key', 'from', 'to']);

function comparablePath(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(left, right) {
  return comparablePath(left) === comparablePath(right);
}

function assertObject(value, message) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(message);
  }
}

function assertOnlyKeys(value, allowed, message) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new Error(message + ': ' + key);
    }
  }
}

function requireString(value, message) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(message);
  }
  return value;
}

function isNested(parent, child) {
  const relative = path.relative(parent, child);
  return relative && !path.isAbsolute(relative)
    && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function normalizeMove(rawMove, index) {
  assertObject(rawMove, 'moves[' + index + '] 必须是对象');
  assertOnlyKeys(rawMove, MOVE_KEYS, 'moves[' + index + '] 不允许的字段');
  const from = path.resolve(requireString(rawMove.from, 'moves[' + index + '].from 必须是路径'));
  const to = path.resolve(requireString(rawMove.to, 'moves[' + index + '].to 必须是路径'));
  if (samePath(from, to)) {
    throw new Error('moves[' + index + '] 的新旧路径不能相同');
  }
  if (!samePath(path.dirname(from), path.dirname(to))) {
    throw new Error('moves[' + index + '] 只能改名，不能移动到其他父目录');
  }
  return { from, to };
}

function normalizeRegistration(rawRegistration, index, planDirectory, systemRoot) {
  assertObject(rawRegistration, 'registrations[' + index + '] 必须是对象');
  assertOnlyKeys(rawRegistration, REGISTRATION_KEYS, 'registrations[' + index + '] 不允许的字段');
  const file = path.resolve(planDirectory, requireString(
    rawRegistration.file,
    'registrations[' + index + '].file 必须是路径'
  ));
  const registryDirectory = path.join(path.resolve(systemRoot), '10-注册表');
  const allowedFile = /^local\.paths(?:\.example)?\.json$/u.test(path.basename(file));
  if (!allowedFile || !isNested(registryDirectory, file)) {
    throw new Error('registrations[' + index + '] 只能修改 10-注册表 下的 local.paths JSON');
  }
  return {
    file,
    key: requireString(rawRegistration.key, 'registrations[' + index + '].key 必须是字符串'),
    from: path.resolve(requireString(rawRegistration.from, 'registrations[' + index + '].from 必须是路径')),
    to: path.resolve(requireString(rawRegistration.to, 'registrations[' + index + '].to 必须是路径'))
  };
}

export function validateRenamePlan(rawPlan, options = {}) {
  assertObject(rawPlan, '改名清单必须是 JSON 对象');
  assertOnlyKeys(rawPlan, PLAN_KEYS, '改名清单不允许的字段');
  if (rawPlan.schemaVersion !== 1 || rawPlan.kind !== PLAN_KIND) {
    throw new Error('改名清单必须包含 schemaVersion: 1 和 kind: "' + PLAN_KIND + '"');
  }
  if (!Array.isArray(rawPlan.moves) || rawPlan.moves.length === 0) {
    throw new Error('改名清单至少需要一个 moves 项');
  }
  if (rawPlan.registrations !== undefined && !Array.isArray(rawPlan.registrations)) {
    throw new Error('registrations 必须是数组');
  }

  const planDirectory = path.resolve(options.planDirectory ?? process.cwd());
  const systemRoot = path.resolve(options.systemRoot ?? SYSTEM_ROOT);
  const moves = rawPlan.moves.map(normalizeMove);
  const sources = new Set();
  const targets = new Set();
  for (const move of moves) {
    const source = comparablePath(move.from);
    const target = comparablePath(move.to);
    if (sources.has(source) || targets.has(target)) {
      throw new Error('moves 中存在重复的源路径或目标路径');
    }
    sources.add(source);
    targets.add(target);
  }
  for (const move of moves) {
    for (const other of moves) {
      if (move !== other && (isNested(move.from, other.from) || isNested(move.to, other.to))) {
        throw new Error('moves 不能包含嵌套目录');
      }
    }
  }

  const registrations = (rawPlan.registrations ?? []).map((item, index) => {
    return normalizeRegistration(item, index, planDirectory, systemRoot);
  });
  const registrationKeys = new Set();
  for (const registration of registrations) {
    const key = comparablePath(registration.file) + '\u0000' + registration.key;
    if (registrationKeys.has(key)) {
      throw new Error('registrations 中同一文件的路径键不能重复: ' + registration.key);
    }
    registrationKeys.add(key);
    const pairedMove = moves.some((move) => {
      return samePath(move.from, registration.from) && samePath(move.to, registration.to);
    });
    if (!pairedMove) {
      throw new Error('registrations 的新旧路径必须与某个 moves 项完全对应');
    }
  }
  return { schemaVersion: 1, kind: PLAN_KIND, moves, registrations, systemRoot };
}

export function loadRenamePlan(planPath, options = {}) {
  const absolutePlanPath = path.resolve(planPath);
  let rawPlan;
  try {
    rawPlan = JSON.parse(fs.readFileSync(absolutePlanPath, 'utf8'));
  } catch (error) {
    throw new Error('无法读取改名清单: ' + error.message);
  }
  return validateRenamePlan(rawPlan, {
    planDirectory: path.dirname(absolutePlanPath),
    systemRoot: options.systemRoot ?? SYSTEM_ROOT
  });
}

function readRegistrationFile(file) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error('无法读取路径登记文件 ' + file + ': ' + error.message);
  }
  assertObject(value, '路径登记文件必须是 JSON 对象: ' + file);
  return value;
}

function prepareExecution(plan) {
  for (const move of plan.moves) {
    if (!fs.existsSync(move.from) || !fs.statSync(move.from).isDirectory()) {
      throw new Error('源目录不存在或不是目录: ' + move.from);
    }
    if (fs.existsSync(move.to)) {
      throw new Error('目标目录已存在: ' + move.to);
    }
  }
  const files = new Map();
  for (const registration of plan.registrations) {
    if (!files.has(registration.file)) {
      files.set(registration.file, readRegistrationFile(registration.file));
    }
    const value = files.get(registration.file)[registration.key];
    if (typeof value !== 'string' || !samePath(value, registration.from)) {
      throw new Error('路径登记与清单中的旧路径不一致: ' + registration.file + ' :: ' + registration.key);
    }
  }
  return files;
}

export function previewRenamePlan(plan) {
  prepareExecution(plan);
  return {
    mode: 'preview',
    kind: plan.kind,
    moves: plan.moves,
    registrations: plan.registrations,
    policy: {
      changes: ['最外层目录', 'local.paths 路径登记'],
      doesNotChange: ['模板 ID', '路径键', 'package 名', '源码', '项目文档', '运行时名称'],
      doesNotRun: ['install', 'build', 'test', 'lint'],
      verification: ['源目录存在', '目标目录不存在', '登记 JSON 可解析', '执行后新旧路径与登记一致']
    }
  };
}

export function executeRenamePlan(plan) {
  const files = prepareExecution(plan);
  const originals = new Map([...files].map(([file, value]) => [file, JSON.stringify(value, null, 2) + '\n']));
  const moved = [];
  const written = [];
  try {
    for (const move of plan.moves) {
      fs.renameSync(move.from, move.to);
      moved.push(move);
    }
    for (const registration of plan.registrations) {
      files.get(registration.file)[registration.key] = registration.to;
    }
    for (const [file, value] of files) {
      atomicWriteFile(file, JSON.stringify(value, null, 2) + '\n', path.join(plan.systemRoot, '80-运行记录', '.pending'));
      written.push(file);
    }
  } catch (error) {
    for (const file of written.reverse()) {
      try { atomicWriteFile(file, originals.get(file), path.join(plan.systemRoot, '80-运行记录', '.pending')); } catch {}
    }
    for (const move of moved.reverse()) {
      try {
        if (fs.existsSync(move.to) && !fs.existsSync(move.from)) fs.renameSync(move.to, move.from);
      } catch {}
    }
    throw error;
  }
  for (const move of plan.moves) {
    if (fs.existsSync(move.from) || !fs.existsSync(move.to)) {
      throw new Error('目录改名后的路径验证失败: ' + move.from + ' -> ' + move.to);
    }
  }
  for (const registration of plan.registrations) {
    const value = readRegistrationFile(registration.file)[registration.key];
    if (typeof value !== 'string' || !samePath(value, registration.to)) {
      throw new Error('路径登记后的验证失败: ' + registration.file + ' :: ' + registration.key);
    }
  }
  return { mode: 'execute', kind: plan.kind, moves: plan.moves, registrations: plan.registrations };
}

function printHelp() {
  console.log(`目录改名执行器：
  node ./40-脚本/rename-directory.mjs --plan <rename-plan.json>
  node ./40-脚本/rename-directory.mjs --plan <rename-plan.json> --execute

默认只预览。清单只允许最外层目录改名和 10-注册表/local.paths*.json 的直接路径更新。

清单示例：
{
  "schemaVersion": 1,
  "kind": "outer-directory-rename",
  "moves": [{ "from": "D:/work/old", "to": "D:/work/new" }],
  "registrations": [{
    "file": "D:/00-AI研发工作区/01-AI研发操作系统/10-注册表/local.paths.json",
    "key": "template.example",
    "from": "D:/work/old",
    "to": "D:/work/new"
  }]
}`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return printHelp();
  if (!args.plan || typeof args.plan !== 'string') {
    throw new Error('缺少参数 --plan <rename-plan.json>');
  }
  const plan = loadRenamePlan(args.plan);
  const result = args.execute ? executeRenamePlan(plan) : previewRenamePlan(plan);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error('目录改名执行器失败: ' + error.message);
    process.exitCode = 1;
  }
}
