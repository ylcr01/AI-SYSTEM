import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from './lib/args.mjs';
import {
  assertCheckSafety,
  buildWindowsBatchCommand,
  CHECK_PROFILES,
  manifestChecks,
  mergeProjectAndTemplateChecks,
  planChecks
} from './lib/check-plan.mjs';
import { runCommandWithTail } from './lib/check-executor.mjs';
import { findGitRoot, resolveContext } from './lib/registry.mjs';

const args = parseArgs(process.argv.slice(2));
const cwd = path.resolve(args.cwd ?? process.cwd());
const profile = String(args.profile ?? 'full');
let context;
let gitRoot;
let checkRoot;

if (!CHECK_PROFILES.has(profile)) {
  console.error('--profile 只能是 fast、standard、full 或 release');
  process.exit(1);
}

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
    const profiles = ['lint', 'build'].includes(name)
      ? ['full', 'release']
      : ['standard', 'full', 'release'];
    return {
      name,
      command: process.platform === 'win32' ? process.env.ComSpec ?? 'cmd.exe' : manager,
      args: process.platform === 'win32'
        ? ['/d', '/s', '/c', [manager, ...managerArgs].join(' ')]
        : managerArgs,
      profiles,
      sideEffect: null,
      required: false
    };
  });
}

function readManifest(manifestPath) {
  if (manifestPath && fs.existsSync(manifestPath)) {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  }
  return null;
}

function gitPaths(root, gitArgs) {
  const result = spawnSync('git', ['-C', root, ...gitArgs], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  if (result.error || result.status !== 0) {
    return null;
  }
  return result.stdout.split('\0').filter(Boolean);
}

function discoverChangedFiles(root, baseRef) {
  const reference = baseRef ? String(baseRef) : 'HEAD';
  if (reference.startsWith('-') || /[\0\r\n]/.test(reference)) {
    return { files: [], confidence: 'unavailable' };
  }
  const tracked = gitPaths(root, ['diff', '--relative', '--name-only', '-z', reference, '--']);
  const untracked = gitPaths(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (!tracked || !untracked) {
    return { files: [], confidence: 'unavailable' };
  }
  return {
    files: [...new Set([...tracked, ...untracked])],
    confidence: 'actual'
  };
}

function resolveWindowsCommand(command) {
  const extension = path.extname(command).toLowerCase();
  if (extension === '.exe' || extension === '.com') {
    return { command, batch: false };
  }
  if (extension === '.cmd' || extension === '.bat') {
    return { command, batch: true };
  }
  const located = spawnSync('where.exe', [command], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  const candidates = located.status === 0
    ? located.stdout.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)
    : [];
  const native = candidates.find((item) => ['.exe', '.com'].includes(path.extname(item).toLowerCase()));
  if (native) {
    return { command: native, batch: false };
  }
  const batch = candidates.find((item) => ['.cmd', '.bat'].includes(path.extname(item).toLowerCase()));
  return batch
    ? { command: batch, batch: true }
    : { command, batch: false };
}

function spawnCheck(check, options) {
  if (process.platform !== 'win32') {
    return runCommandWithTail(check.command, check.args, options);
  }
  const resolved = resolveWindowsCommand(check.command);
  if (!resolved.batch) {
    return runCommandWithTail(resolved.command, check.args, options);
  }
  const commandLine = buildWindowsBatchCommand(resolved.command, check.args);
  return runCommandWithTail(
    process.env.ComSpec ?? 'cmd.exe',
    ['/d', '/s', '/v:off', '/c', commandLine],
    { ...options, windowsVerbatimArguments: true }
  );
}

function discoverChecks(root) {
  const checksManifestPath = path.join(root, '.ai', 'checks.json');
  const projectManifestPath = fs.existsSync(checksManifestPath)
    ? checksManifestPath
    : path.join(root, '.ai', 'manifest.json');
  const templateManifestPath = context.templatePath && context.template?.knowledge?.manifest
    ? path.join(context.templatePath, context.template.knowledge.manifest)
    : null;
  const projectManifest = readManifest(projectManifestPath);
  const templateManifest = templateManifestPath
    && path.resolve(templateManifestPath) !== path.resolve(projectManifestPath)
    ? readManifest(templateManifestPath)
    : null;
  const role = context.module?.role
    ?? context.template?.role
    ?? projectManifest?.role
    ?? templateManifest?.role
    ?? null;
  const projectChecks = manifestChecks(projectManifest, role, root);
  const templateChecks = manifestChecks(
    templateManifest,
    context.template?.role ?? templateManifest?.role ?? null,
    context.templatePath
  ) ?? [];
  let checks;

  if (projectChecks) {
    checks = mergeProjectAndTemplateChecks(projectChecks, templateChecks, {
      templateRoot: context.templatePath
    });
  } else if (templateChecks.length > 0) {
    checks = mergeProjectAndTemplateChecks([], templateChecks, {
      templateRoot: context.templatePath
    });
  } else {
    checks = readPackageScripts(root);
  }
  if (!checks && fs.existsSync(path.join(root, 'mvnw.cmd'))) {
    checks = [
      {
        name: 'compile',
        command: path.join(root, 'mvnw.cmd'),
        args: ['-DskipTests', 'compile'],
        profiles: ['standard', 'full', 'release'],
        sideEffect: null,
        required: false
      },
      {
        name: 'test',
        command: path.join(root, 'mvnw.cmd'),
        args: ['test'],
        profiles: ['full', 'release'],
        sideEffect: null,
        required: false
      }
    ];
  }
  if (!checks && fs.existsSync(path.join(root, 'pom.xml'))) {
    checks = [
      {
        name: 'compile',
        command: 'mvn',
        args: ['-DskipTests', 'compile'],
        profiles: ['standard', 'full', 'release'],
        sideEffect: null,
        required: false
      },
      {
        name: 'test',
        command: 'mvn',
        args: ['test'],
        profiles: ['full', 'release'],
        sideEffect: null,
        required: false
      }
    ];
  }
  assertCheckSafety(checks ?? [], role, root);
  const changes = discoverChangedFiles(root, args['base-ref']);
  const plan = planChecks(checks ?? [], profile, {
    impactAware: projectManifest?.checkSelection?.impactAware === true,
    changedFiles: changes.files,
    changeConfidence: changes.confidence
  });
  return { ...plan, role };
}

try {
  context = resolveContext({ cwd });
  gitRoot = context.gitRoot ?? findGitRoot(cwd) ?? cwd;
  checkRoot = context.modulePath ?? gitRoot;
  const plan = discoverChecks(checkRoot);
  const { checks, role } = plan;
  if (!args.execute) {
    console.log(JSON.stringify({
      mode: 'plan',
      profile: plan.effectiveProfile,
      requestedProfile: plan.requestedProfile,
      gitRoot,
      checkRoot,
      templateId: context.template?.id ?? null,
      role,
      changedFiles: plan.changedFiles,
      unmatchedFiles: plan.unmatchedFiles,
      fallbackReason: plan.fallbackReason,
      checks,
      note: '添加 --execute 后才会运行外部仓库命令'
    }, null, 2));
  } else {
    const timeout = Number(args.timeout ?? 600000);
    const results = [];
    for (const check of checks) {
      const startedAt = Date.now();
      const result = spawnCheck(check, {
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
        stdout: result.stdout ?? '',
        stdoutBytes: result.stdoutBytes ?? 0,
        stdoutTruncated: result.stdoutTruncated ?? false,
        stderr: result.stderr ?? '',
        stderrBytes: result.stderrBytes ?? 0,
        stderrTruncated: result.stderrTruncated ?? false,
        error: result.error?.message ?? null
      });
      if (result.status !== 0 || result.error) {
        break;
      }
    }
    const noChecks = checks.length === 0;
    const ok = !noChecks
      && results.length === checks.length
      && results.every((item) => item.status === 0 && !item.error);
    console.log(JSON.stringify({
      mode: 'execute',
      profile: plan.effectiveProfile,
      requestedProfile: plan.requestedProfile,
      gitRoot,
      checkRoot,
      templateId: context.template?.id ?? null,
      role,
      changedFiles: plan.changedFiles,
      unmatchedFiles: plan.unmatchedFiles,
      fallbackReason: plan.fallbackReason,
      plannedChecks: checks.length,
      status: noChecks ? 'unavailable' : ok ? 'passed' : 'failed',
      reason: noChecks ? 'no-checks-for-profile' : null,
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
