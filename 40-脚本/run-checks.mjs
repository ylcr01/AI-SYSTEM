import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from './lib/args.mjs';
import { findGitRoot } from './lib/registry.mjs';

const args = parseArgs(process.argv.slice(2));
const cwd = path.resolve(args.cwd ?? process.cwd());
const gitRoot = findGitRoot(cwd) ?? cwd;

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
  return preferred.filter((name) => scripts[name]).map((name) => ({
    name,
    command: manager,
    args: manager === 'npm' ? ['run', name] : [name]
  }));
}

function discoverChecks(root) {
  const manifestPath = path.join(root, '.ai', 'manifest.json');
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
  const checks = discoverChecks(gitRoot);
  if (!args.execute) {
    console.log(JSON.stringify({
      mode: 'plan',
      gitRoot,
      checks,
      note: '添加 --execute 后才会运行外部仓库命令'
    }, null, 2));
  } else {
    const timeout = Number(args.timeout ?? 600000);
    const results = [];
    for (const check of checks) {
      const startedAt = Date.now();
      const result = spawnSync(check.command, check.args, {
        cwd: gitRoot,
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
    console.log(JSON.stringify({ mode: 'execute', gitRoot, ok, results }, null, 2));
    if (!ok) {
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error('验证编排失败: ' + error.message);
  process.exitCode = 1;
}
