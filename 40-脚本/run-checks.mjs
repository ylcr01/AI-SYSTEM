import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from './lib/args.mjs';
import { findGitRoot, resolveContext } from './lib/registry.mjs';

const args = parseArgs(process.argv.slice(2));
const cwd = path.resolve(args.cwd ?? process.cwd());
const profile = String(args.profile ?? 'full');
const PROFILES = new Set(['fast', 'standard', 'full', 'release']);

function readJson(filePath) {
  return fs.existsSync(filePath)
    ? JSON.parse(fs.readFileSync(filePath, 'utf8'))
    : null;
}

function manifestChecks(manifest, source) {
  if (!manifest || !Array.isArray(manifest.checks)) {
    return [];
  }
  return manifest.checks.map((check, index) => {
    if (!check || typeof check !== 'object'
      || typeof check.name !== 'string'
      || typeof check.command !== 'string'
      || !Array.isArray(check.args)
      || check.args.some((item) => typeof item !== 'string')
      || (check.cacheable !== undefined && typeof check.cacheable !== 'boolean')
      || (check.profiles !== undefined
        && (!Array.isArray(check.profiles)
          || check.profiles.some((item) => !PROFILES.has(item))))) {
      throw new Error(source + ' 的 checks[' + index + '] 无效');
    }
    if (/[\0\r\n]/.test(check.command)
      || check.args.some((item) => /[\0\r\n]/.test(item))) {
      throw new Error(check.name + ' 包含不安全的命令字符');
    }
    const sideEffect = check.sideEffect ?? 'workspace';
    if (!['none', 'workspace', 'external'].includes(sideEffect)) {
      throw new Error(check.name + ' 的副作用声明无效');
    }
    if (check.cacheable === true && sideEffect !== 'none') {
      throw new Error(check.name + ' 只有无副作用检查才能声明 cacheable');
    }
    const name = check.name.toLowerCase();
    const inferredProfiles = /text|integrity|format|spell/.test(name)
      ? ['fast', 'standard', 'full', 'release']
      : /type|test|compile/.test(name)
        ? ['standard', 'full', 'release']
        : ['full', 'release'];
    return {
      name: check.name,
      command: check.command,
      args: check.args,
      profiles: check.profiles ?? inferredProfiles,
      sideEffect,
      cacheable: check.cacheable === true,
      source
    };
  });
}

function packageChecks(root) {
  const packageJson = readJson(path.join(root, 'package.json'));
  if (!packageJson?.scripts) {
    return [];
  }
  const manager = fs.existsSync(path.join(root, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm';
  return ['typecheck', 'lint', 'test', 'build']
    .filter((name) => packageJson.scripts[name])
    .map((name) => ({
      name,
      command: manager,
      args: manager === 'npm' ? ['run', name] : [name],
      profiles: ['typecheck', 'lint'].includes(name)
        ? ['fast', 'standard', 'full', 'release']
        : name === 'test'
          ? ['standard', 'full', 'release']
          : ['full', 'release'],
      sideEffect: 'workspace',
      cacheable: false,
      source: 'package.json'
    }));
}

function checkRole(check) {
  const name = check.name.toLowerCase();
  if (/type[-_ ]?check/.test(name)) {
    return 'typecheck';
  }
  if (/(^|[-_ ])lint($|[-_ ])/.test(name)) {
    return 'lint';
  }
  if (/tests?|specs?/.test(name)) {
    return 'test';
  }
  if (/(^|[-_ ])build($|[-_ ])/.test(name)) {
    return 'build';
  }
  return null;
}

function mergeChecks(ecosystemChecks, templateChecks, projectChecks) {
  const declaredChecks = [...templateChecks, ...projectChecks];
  const declaredRoles = new Set(declaredChecks.map(checkRole).filter(Boolean));
  const merged = new Map();
  for (const checks of [
    ecosystemChecks.filter((check) => !declaredRoles.has(checkRole(check))),
    templateChecks,
    projectChecks
  ]) {
    for (const check of checks) {
      merged.set(check.name, check);
    }
  }
  return [...merged.values()];
}

function discover(context, root) {
  const projectManifestPath = fs.existsSync(path.join(root, '.ai', 'checks.json'))
    ? path.join(root, '.ai', 'checks.json')
    : path.join(root, '.ai', 'manifest.json');
  const templateManifestPath = context.templatePath && context.template?.knowledge?.manifest
    ? path.join(context.templatePath, context.template.knowledge.manifest)
    : null;
  const projectChecks = manifestChecks(readJson(projectManifestPath), projectManifestPath);
  const templateChecks = templateManifestPath
    ? manifestChecks(readJson(templateManifestPath), templateManifestPath)
    : [];
  const ecosystemChecks = packageChecks(root);
  if (fs.existsSync(path.join(root, 'mvnw.cmd'))) {
    ecosystemChecks.push({
      name: 'compile',
      command: path.join(root, 'mvnw.cmd'),
      args: ['-DskipTests', 'compile'],
      profiles: ['standard', 'full', 'release'],
      sideEffect: 'workspace',
      cacheable: false,
      source: 'mvnw.cmd'
    });
  }
  const checks = mergeChecks(ecosystemChecks, templateChecks, projectChecks);
  return checks.filter((check) => check.profiles.includes(profile));
}

function changedFiles(root) {
  const result = spawnSync('git', ['-C', root, 'status', '--porcelain=v1', '-z'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  if (result.status !== 0) {
    return [];
  }
  const fields = result.stdout.split('\0');
  const files = [];
  for (let index = 0; index < fields.length; index += 1) {
    const record = fields[index];
    if (!record || record.length < 4) {
      continue;
    }
    const status = record.slice(0, 2);
    files.push(record.slice(3));
    if (/[RC]/.test(status)) {
      const originalPath = fields[index + 1];
      if (status.includes('R') && originalPath) {
        files.push(originalPath);
      }
      index += 1;
    }
  }
  return files;
}

function resolveCommand(command) {
  if (process.platform !== 'win32') {
    return { command, argsPrefix: [] };
  }
  const extension = path.extname(command).toLowerCase();
  if (['.cmd', '.bat'].includes(extension)) {
    return {
      command: process.env.ComSpec ?? 'cmd.exe',
      argsPrefix: ['/d', '/s', '/c', command]
    };
  }
  if (extension) {
    return { command, argsPrefix: [] };
  }
  const located = spawnSync('where.exe', [command], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  const candidate = located.status === 0
    ? located.stdout.split(/\r?\n/).find((item) => /\.(cmd|bat)$/i.test(item.trim()))
    : null;
  return candidate
    ? {
      command: process.env.ComSpec ?? 'cmd.exe',
      argsPrefix: ['/d', '/s', '/c', candidate.trim()]
    }
    : { command, argsPrefix: [] };
}

function tail(value, maximum = 4000) {
  const text = String(value ?? '');
  return {
    text: text.slice(-maximum),
    bytes: Buffer.byteLength(text),
    truncated: text.length > maximum
  };
}

function execute(check, root, timeout) {
  const startedAt = Date.now();
  const command = resolveCommand(check.command);
  const execution = spawnSync(command.command, [...command.argsPrefix, ...check.args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    shell: false,
    maxBuffer: 4 * 1024 * 1024
  });
  return {
    name: check.name,
    source: check.source,
    status: execution.status,
    durationMs: Date.now() - startedAt,
    stdout: tail(execution.stdout),
    stderr: tail(execution.stderr),
    error: execution.error?.message ?? null
  };
}

try {
  if (!PROFILES.has(profile)) {
    throw new Error('检查档位只能是 fast、standard、full 或 release');
  }
  const context = resolveContext({ cwd });
  const gitRoot = context.gitRoot ?? findGitRoot(cwd) ?? cwd;
  const checkRoot = context.modulePath ?? gitRoot;
  const checks = discover(context, checkRoot);
  if (!args.execute) {
    console.log(JSON.stringify({
      mode: 'plan',
      profile,
      gitRoot,
      checkRoot,
      templateId: context.template?.id ?? null,
      changedFiles: changedFiles(gitRoot),
      checks
    }, null, 2));
  } else {
    const externalCheck = checks.find((check) => check.sideEffect === 'external');
    if (externalCheck) {
      throw new Error('自动检查禁止执行外部写入: ' + externalCheck.name);
    }
    const results = [];
    for (const check of checks) {
      const result = execute(check, checkRoot, Number(args.timeout ?? 600000));
      results.push(result);
      if (result.status !== 0 || result.error) {
        break;
      }
    }
    const ok = checks.length > 0
      && results.length === checks.length
      && results.every((item) => item.status === 0 && !item.error);
    console.log(JSON.stringify({
      mode: 'execute',
      profile,
      gitRoot,
      checkRoot,
      templateId: context.template?.id ?? null,
      changedFiles: changedFiles(gitRoot),
      plannedChecks: checks.length,
      status: checks.length === 0 ? 'unavailable' : ok ? 'passed' : 'failed',
      reason: checks.length === 0 ? 'no-checks-for-profile' : null,
      ok,
      results
    }, null, 2));
    if (!ok) {
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error('检查失败: ' + error.message);
  process.exitCode = 1;
}
