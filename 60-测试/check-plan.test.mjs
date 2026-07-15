import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertCheckSafety,
  buildWindowsBatchCommand,
  manifestChecks,
  mergeProjectAndTemplateChecks,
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
    }
  ];

  const merged = mergeProjectAndTemplateChecks(projectChecks, templateChecks);
  assert.deepEqual(merged.map((check) => check.name), ['template-contract', 'unit-test']);
  assert.deepEqual(merged[0].args, ['scripts/check-template.mjs']);
  assert.deepEqual(selectChecks(merged, 'fast').map((check) => check.name), ['template-contract']);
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
