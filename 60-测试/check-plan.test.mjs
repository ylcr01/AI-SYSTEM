import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertCheckSafety,
  buildWindowsBatchCommand,
  manifestChecks,
  mergeProjectAndTemplateChecks,
  planChecks,
  selectChecks,
  validateManifestChecks,
  validateManifestRoutes
} from '../40-脚本/lib/check-plan.mjs';

test('required template checks cannot be replaced by project checks', () => {
  const templateChecks = [
    {
      name: 'template-contract',
      command: 'node',
      args: ['scripts/check-template.mjs'],
      profiles: ['fast', 'standard', 'full', 'release'],
      sideEffect: 'none',
      required: true
    },
    {
      name: 'template-self-test',
      command: 'node',
      args: ['--test'],
      profiles: ['standard', 'full', 'release'],
      sideEffect: 'none',
      required: false
    }
  ];
  const projectChecks = [
    {
      name: 'template-contract',
      command: 'node',
      args: ['scripts/skip-template-check.mjs'],
      profiles: null,
      sideEffect: null,
      required: false
    },
    {
      name: 'unit-test',
      command: 'npm',
      args: ['test'],
      profiles: ['standard', 'full', 'release'],
      sideEffect: 'none',
      required: false
    },
    {
      name: 'template-self-test',
      command: 'npm',
      args: ['run', 'template-self-test'],
      profiles: null,
      sideEffect: null,
      required: false
    }
  ];

  const merged = mergeProjectAndTemplateChecks(projectChecks, templateChecks);
  assert.deepEqual(
    merged.map((check) => check.name),
    ['template-contract', 'unit-test', 'template-self-test']
  );
  assert.deepEqual(merged[0].args, ['scripts/check-template.mjs']);
  assert.deepEqual(merged[2].profiles, ['standard', 'full', 'release']);
  assert.equal(merged[2].sideEffect, 'none');
  assert.deepEqual(selectChecks(merged, 'fast').map((check) => check.name), ['template-contract']);
});

test('portable required template checks resolve inside the template root', () => {
  const templateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-portable-check-'));
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-portable-project-'));
  fs.mkdirSync(path.join(templateRoot, 'scripts'));
  fs.writeFileSync(
    path.join(templateRoot, 'scripts', 'scan.mjs'),
    'process.stdout.write(process.cwd());\n'
  );
  const templateChecks = manifestChecks({
    role: 'web',
    checks: [{
      name: 'security-scan',
      command: 'pnpm',
      args: ['run', 'check:security'],
      portableScript: 'scripts/scan.mjs',
      profiles: ['fast', 'standard', 'full', 'release'],
      sideEffect: 'none',
      required: true
    }]
  }, 'web', templateRoot);

  const merged = mergeProjectAndTemplateChecks([], templateChecks, { templateRoot });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].command, process.execPath);
  assert.deepEqual(merged[0].args, [fs.realpathSync(path.join(templateRoot, 'scripts', 'scan.mjs'))]);
  assert.equal(Object.hasOwn(merged[0], 'portableScript'), false);
  const execution = spawnSync(merged[0].command, merged[0].args, {
    cwd: projectRoot,
    encoding: 'utf8',
    windowsHide: true
  });
  assert.equal(execution.status, 0, execution.stderr);
  assert.equal(path.resolve(execution.stdout), path.resolve(projectRoot));
});

test('portable template checks fail closed on unsafe paths or incomplete metadata', () => {
  const parentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-portable-invalid-'));
  const templateRoot = path.join(parentRoot, 'template');
  fs.mkdirSync(path.join(templateRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(parentRoot, 'outside.mjs'), 'process.exit(0);\n');
  const check = {
    name: 'security-scan',
    command: 'pnpm',
    args: ['run', 'check:security'],
    profiles: ['fast'],
    sideEffect: 'none',
    required: true
  };
  for (const portableScript of [
    '../outside.mjs',
    path.join(parentRoot, 'outside.mjs'),
    'scripts/missing.mjs',
    'scripts/../outside.mjs',
    'scripts/scan.txt',
    'scripts/scan:stream.mjs'
  ]) {
    const issues = validateManifestChecks({
      role: 'web',
      checks: [{ ...check, portableScript }]
    }, { role: 'web', checkRoot: templateRoot });
    assert.ok(issues.some((issue) => issue.location.endsWith('.portableScript')));
  }
  const metadataIssues = validateManifestChecks({
    role: 'web',
    checks: [{ ...check, portableScript: 'scripts/missing.mjs', required: false, sideEffect: undefined }]
  }, { role: 'web', checkRoot: templateRoot });
  assert.ok(metadataIssues.some((issue) => issue.location.endsWith('.portableScript')
    && issue.message.includes('required')));
  assert.ok(metadataIssues.some((issue) => issue.location.endsWith('.sideEffect')));
});

test('portable template checks reject symbolic-link escape', (t) => {
  const parentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-portable-symlink-'));
  const templateRoot = path.join(parentRoot, 'template');
  fs.mkdirSync(path.join(templateRoot, 'scripts'), { recursive: true });
  const outside = path.join(parentRoot, 'outside');
  const linked = path.join(templateRoot, 'scripts', 'linked');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'scan.mjs'), 'process.exit(0);\n');
  try {
    fs.symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) {
      t.skip('current platform cannot create a directory symbolic link');
      return;
    }
    throw error;
  }
  const issues = validateManifestChecks({
    role: 'web',
    checks: [{
      name: 'security-scan',
      command: 'pnpm',
      args: ['run', 'check:security'],
      portableScript: 'scripts/linked/scan.mjs',
      profiles: ['fast'],
      sideEffect: 'none',
      required: true
    }]
  }, { role: 'web', checkRoot: templateRoot });
  assert.ok(issues.some((issue) => issue.location.endsWith('.portableScript')));
});

test('ops checks require an explicit no-side-effect declaration', () => {
  const checkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-ops-check-'));
  fs.mkdirSync(path.join(checkRoot, 'scripts'));
  fs.writeFileSync(path.join(checkRoot, 'scripts', 'check.mjs'), 'process.exit(0);\n');
  assert.throws(
    () => assertCheckSafety([{
      name: 'inventory-check',
      command: 'node',
      args: ['scripts/check.mjs'],
      sideEffect: null
    }], 'ops', checkRoot),
    /sideEffect=none/
  );
  assert.doesNotThrow(() => assertCheckSafety([{
    name: 'inventory-check',
    command: 'node',
    args: ['scripts/check.mjs'],
    sideEffect: 'none'
  }], 'ops', checkRoot));
});

test('ops checks only allow repository-local Node.js scripts or safe node tests', () => {
  const parentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-ops-allowlist-'));
  const checkRoot = path.join(parentRoot, 'repository');
  fs.mkdirSync(path.join(checkRoot, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(checkRoot, 'test'));
  fs.writeFileSync(path.join(checkRoot, 'scripts', 'validate.mjs'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(checkRoot, 'test', 'safe.test.mjs'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(parentRoot, 'outside.mjs'), 'process.exit(0);\n');

  const safe = {
    name: 'validate-inventory',
    command: 'node',
    args: ['scripts/validate.mjs'],
    sideEffect: 'none'
  };
  assert.doesNotThrow(() => assertCheckSafety([safe], 'ops', checkRoot));
  assert.doesNotThrow(() => assertCheckSafety([{
    ...safe,
    command: process.execPath,
    args: ['--test', 'test/safe.test.mjs']
  }], 'ops', checkRoot));
  assert.doesNotThrow(() => assertCheckSafety([{
    ...safe,
    args: ['--test']
  }], 'ops', checkRoot));
  assert.throws(() => assertCheckSafety([{
    ...safe,
    command: 'curl',
    args: ['https://example.invalid']
  }], 'ops', checkRoot), /只允许使用 node/);
  assert.throws(() => assertCheckSafety([{
    ...safe,
    args: ['-e', 'process.exit(0)']
  }], 'ops', checkRoot), /首个参数必须/);
  assert.throws(() => assertCheckSafety([{
    ...safe,
    args: ['../outside.mjs']
  }], 'ops', checkRoot), /checkRoot 内真实/);
});

test('checks declaring an external side effect are rejected', () => {
  assert.throws(
    () => assertCheckSafety([{
      name: 'deploy',
      command: 'ssh',
      args: [],
      sideEffect: 'external'
    }]),
    /外部副作用/
  );
});

test('manifest check metadata fails closed on invalid commands, arguments, and profiles', () => {
  const manifest = {
    role: 'server',
    checks: [{
      name: 'invalid',
      command: 42,
      args: [{}],
      profiles: ['ful'],
      sideEffect: 'none'
    }]
  };
  const issues = validateManifestChecks(manifest);
  assert.ok(issues.some((issue) => issue.location.endsWith('.command')));
  assert.ok(issues.some((issue) => issue.location.endsWith('.args')));
  assert.ok(issues.some((issue) => issue.location.endsWith('.profiles')));
  assert.throws(() => manifestChecks(manifest), /manifest 检查配置无效/);
});

test('Windows batch command quoting rejects expansion characters and contains separators', () => {
  assert.throws(
    () => buildWindowsBatchCommand('tool.cmd', ['a"b']),
    /不安全字符/
  );
  assert.throws(
    () => buildWindowsBatchCommand('tool.cmd', ['%PATH%']),
    /不安全字符/
  );
  assert.equal(
    buildWindowsBatchCommand('C:\\Program Files\\tool.cmd', ['x&y', 'a b']),
    'call "C:\\Program Files\\tool.cmd" "x&y" "a b"'
  );
});

test('manifest routes reject empty keywords and non-string read entries', () => {
  const issues = validateManifestRoutes({
    routes: [{ id: 'invalid', keywords: [''], read: [{}] }]
  }, { required: true });
  assert.ok(issues.some((issue) => issue.location.endsWith('.keywords')));
  assert.ok(issues.some((issue) => issue.location.endsWith('.read')));
});

test('impact-aware standard checks select only required and affected groups', () => {
  const checks = [
    {
      name: 'static',
      profiles: ['fast', 'standard', 'full'],
      required: true,
      impacts: ['70-文档/']
    },
    {
      name: 'routing',
      profiles: ['standard'],
      required: false,
      impacts: ['40-脚本/lib/routing.mjs']
    },
    {
      name: 'full',
      profiles: ['full'],
      required: false,
      impacts: null
    }
  ];
  const docs = planChecks(checks, 'standard', {
    impactAware: true,
    changedFiles: ['70-文档/example.md'],
    changeConfidence: 'actual'
  });
  assert.equal(docs.effectiveProfile, 'standard');
  assert.deepEqual(docs.checks.map((check) => check.name), ['static']);

  const routing = planChecks(checks, 'standard', {
    impactAware: true,
    changedFiles: ['40-脚本/lib/routing.mjs'],
    changeConfidence: 'actual'
  });
  assert.equal(routing.effectiveProfile, 'standard');
  assert.deepEqual(routing.checks.map((check) => check.name), ['static', 'routing']);
});

test('impact-aware standard checks fail closed to full for unknown changes', () => {
  const checks = [
    {
      name: 'static',
      profiles: ['fast', 'standard', 'full'],
      required: true,
      impacts: ['70-文档/']
    },
    {
      name: 'full',
      profiles: ['full'],
      required: false,
      impacts: null
    }
  ];
  const unknown = planChecks(checks, 'standard', {
    impactAware: true,
    changedFiles: ['40-脚本/lib/shared.mjs'],
    changeConfidence: 'actual'
  });
  assert.equal(unknown.effectiveProfile, 'full');
  assert.equal(unknown.fallbackReason, 'unmapped-changed-files');
  assert.deepEqual(unknown.checks.map((check) => check.name), ['static', 'full']);

  const unavailable = planChecks(checks, 'standard', {
    impactAware: true,
    changedFiles: [],
    changeConfidence: 'unavailable'
  });
  assert.equal(unavailable.effectiveProfile, 'full');
  assert.equal(unavailable.fallbackReason, 'changed-files-unavailable');
});

test('manifests without impact-aware selection keep profile-only behavior', () => {
  const checks = [
    { name: 'one', profiles: ['standard'], required: false, impacts: ['one.mjs'] },
    { name: 'two', profiles: ['standard'], required: false, impacts: ['two.mjs'] }
  ];
  const plan = planChecks(checks, 'standard', {
    impactAware: false,
    changedFiles: ['one.mjs'],
    changeConfidence: 'actual'
  });
  assert.deepEqual(plan.checks.map((check) => check.name), ['one', 'two']);
});

test('manifest impact paths reject traversal and glob patterns', () => {
  const issues = validateManifestChecks({
    checkSelection: { impactAware: true },
    checks: [{
      name: 'invalid-impact',
      command: 'node',
      args: ['--test'],
      impacts: ['../outside.mjs', '60-测试/*.mjs']
    }]
  });
  assert.ok(issues.some((issue) => issue.location.endsWith('.impacts')));
});
