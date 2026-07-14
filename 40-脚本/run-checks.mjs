import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from './lib/args.mjs';
import { findGitRoot, resolveContext } from './lib/registry.mjs';

const args = parseArgs(process.argv.slice(2));
const cwd = path.resolve(args.cwd ?? process.cwd());
let context;
let gitRoot;
let checkRoot;

function readPackageScripts(root) {
  const filePath = path.join(root, 'package.json');
  if (!fs.existsSync(filePath)) {
    return null;
  }
  const packageJson = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const scripts = packageJson.scripts ?? {};
  const manager = fs.existsSync(path.join(root, 'pnpm-lock.yaml'))
    ? 'pnpm'
    : fs.existsSync(path.join(root, 'yarn.lock'))
      ? 'yarn'
      : 'npm';
  const preferred = ['typecheck', 'type-check', 'lint', 'test', 'build'];
  return preferred.filter((name) => scripts[name]).map((name) => {
    const managerArgs = manager === 'npm' ? ['run', name] : [name];
    return {
      name,
      command: process.platform === 'win32' ? process.env.ComSpec ?? 'cmd.exe' : manager,
      args: process.platform === 'win32'
        ? ['/d', '/s', '/c', [manager, ...managerArgs].join(' ')]
        : managerArgs
    };
  });
}

function readManifestChecks(manifestPath) {
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (Array.isArray(manifest.checks)) {
      return manifest.checks.map((check) => ({
        name: check.name,
        command: check.command,
        args: check.args ?? []
      }));
    }
  }
  return null;
}

function discoverChecks(root) {
  const projectChecks = readManifestChecks(path.join(root, '.ai', 'manifest.json'));
  if (projectChecks) {
    return projectChecks;
  }

  if (context.templatePath && context.template?.knowledge?.manifest) {
    const templateChecks = readManifestChecks(path.join(
      context.templatePath,
      context.template.knowledge.manifest
    ));
    if (templateChecks) {
      return templateChecks;
    }
  }

  const packageChecks = readPackageScripts(root);
  if (packageChecks) {
    return packageChecks;
  }
  if (fs.existsSync(path.join(root, 'mvnw.cmd'))) {
    return [
      { name: 'compile', command: path.join(root, 'mvnw.cmd'), args: ['-DskipTests', 'compile'] },
      { name: 'test', command: path.join(root, 'mvnw.cmd'), args: ['test'] }
    ];
  }
  if (fs.existsSync(path.join(root, 'pom.xml'))) {
    return [
      { name: 'compile', command: 'mvn', args: ['-DskipTests', 'compile'] },
      { name: 'test', command: 'mvn', args: ['test'] }
    ];
  }
  return [];
}

try {
  context = resolveContext({ cwd });
  gitRoot = context.gitRoot ?? findGitRoot(cwd) ?? cwd;
  checkRoot = context.modulePath ?? gitRoot;
  const checks = discoverChecks(checkRoot);
  if (!args.execute) {
    console.log(JSON.stringify({
      mode: 'plan',
      gitRoot,
      checkRoot,
      templateId: context.template?.id ?? null,
      checks,
      note: '添加 --execute 后才会运行外部仓库命令'
    }, null, 2));
  } else {
    const timeout = Number(args.timeout ?? 600000);
    const results = [];
    for (const check of checks) {
      const startedAt = Date.now();
      const result = spawnSync(check.command, check.args, {
        cwd: checkRoot,
        encoding: 'utf8',
        windowsHide: true,
        timeout
      });
      results.push({
        name: check.name,
        command: [check.command, ...check.args].join(' '),
        status: result.status,
        durationMs: Date.now() - startedAt,
        stdout: result.stdout?.slice(-4000) ?? '',
        stderr: result.stderr?.slice(-4000) ?? '',
        error: result.error?.message ?? null
      });
      if (result.status !== 0 || result.error) {
        break;
      }
    }
    const ok = results.length === checks.length && results.every((item) => item.status === 0 && !item.error);
    console.log(JSON.stringify({
      mode: 'execute',
      gitRoot,
      checkRoot,
      templateId: context.template?.id ?? null,
      ok,
      results
    }, null, 2));
    if (!ok) {
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error('验证编排失败: ' + error.message);
  process.exitCode = 1;
}
