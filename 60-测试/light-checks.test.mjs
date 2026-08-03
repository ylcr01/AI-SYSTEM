import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SYSTEM_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('完整检查只运行明确列出的轻量内核测试', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(SYSTEM_ROOT, '.ai', 'checks.json'), 'utf8'));
  const fullChecks = manifest.checks.filter((check) => check.profiles.includes('full'));
  assert.equal(fullChecks.length, 2);
  const testCheck = fullChecks.find((check) => check.name === 'lightweight-core-tests');
  assert.ok(testCheck);
  assert.ok(testCheck.args.includes('60-测试/light-task.test.mjs'));
  assert.notDeepEqual(testCheck.args, ['--test']);
  assert.ok(testCheck.args.every((argument) => !argument.startsWith('80-运行状态')));
  assert.ok(fullChecks.every((check) => check.cacheable === false));
});

test('包测试命令不从仓库根目录递归发现测试', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(SYSTEM_ROOT, 'package.json'), 'utf8'));
  assert.match(packageJson.scripts.test, /60-测试\/light-task\.test\.mjs/);
  assert.notEqual(packageJson.scripts.test.trim(), 'node --test');
});

test('包默认检查在轻量档位包含类型和静态检查', (t) => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-package-checks-'));
  t.after(() => fs.rmSync(repository, { recursive: true, force: true }));
  fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      lint: 'node -e "process.exit(0)"',
      test: 'node -e "process.exit(0)"',
      build: 'node -e "process.exit(0)"'
    }
  }));
  const result = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'run-checks.mjs'),
    '--cwd', repository,
    '--profile', 'fast'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.checks.map((check) => check.name), ['typecheck', 'lint']);
  assert.ok(output.checks.every((check) => check.cacheable === false));
});

test('项目清单与生态默认检查合并且同名项目检查优先', (t) => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-merged-checks-'));
  t.after(() => fs.rmSync(repository, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repository, '.ai'));
  fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
    scripts: {
      typecheck: 'node -e "process.exit(0)"',
      lint: 'node -e "process.exit(1)"'
    }
  }));
  fs.writeFileSync(path.join(repository, '.ai', 'checks.json'), JSON.stringify({
    checks: [{
      name: 'lint',
      command: 'node',
      args: ['-e', 'process.exit(0)'],
      profiles: ['standard'],
      sideEffect: 'none',
      cacheable: false
    }, {
      name: 'project-check',
      command: 'node',
      args: ['-e', 'process.exit(0)'],
      profiles: ['standard'],
      sideEffect: 'none',
      cacheable: false
    }]
  }));
  const result = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'run-checks.mjs'),
    '--cwd', repository,
    '--profile', 'standard'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.checks.map((check) => check.name), [
    'typecheck',
    'lint',
    'project-check'
  ]);
  assert.equal(output.checks.filter((check) => check.name === 'lint').length, 1);
  assert.match(output.checks.find((check) => check.name === 'lint').source, /\.ai[\\/]checks\.json$/);
});

test('项目已声明同类测试时不重复运行包测试脚本', (t) => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-replaced-checks-'));
  t.after(() => fs.rmSync(repository, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repository, '.ai'));
  fs.writeFileSync(path.join(repository, 'package.json'), JSON.stringify({
    scripts: {
      test: 'node -e "process.exit(1)"'
    }
  }));
  fs.writeFileSync(path.join(repository, '.ai', 'checks.json'), JSON.stringify({
    checks: [{
      name: 'project-core-tests',
      command: 'node',
      args: ['-e', 'process.exit(0)'],
      profiles: ['standard'],
      sideEffect: 'none',
      cacheable: false
    }]
  }));
  const result = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'run-checks.mjs'),
    '--cwd', repository,
    '--profile', 'standard'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.checks.map((check) => check.name), ['project-core-tests']);
});

test('只有无副作用检查才能声明可缓存', (t) => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-cacheable-checks-'));
  t.after(() => fs.rmSync(repository, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repository, '.ai'));
  fs.writeFileSync(path.join(repository, '.ai', 'checks.json'), JSON.stringify({
    checks: [{
      name: 'unsafe-cache',
      command: 'node',
      args: ['-e', 'process.exit(0)'],
      profiles: ['fast'],
      sideEffect: 'workspace',
      cacheable: true
    }]
  }));
  const result = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'run-checks.mjs'),
    '--cwd', repository,
    '--profile', 'fast'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /只有无副作用检查才能声明 cacheable/);
});

test('自动检查拒绝执行声明为外部写入的命令', (t) => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-light-checks-'));
  t.after(() => fs.rmSync(repository, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repository, '.ai'), { recursive: true });
  fs.writeFileSync(path.join(repository, '.ai', 'checks.json'), JSON.stringify({
    checks: [{
      name: 'external-write',
      command: 'node',
      args: ['-e', 'process.exit(0)'],
      profiles: ['fast'],
      sideEffect: 'external'
    }]
  }));
  const result = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'run-checks.mjs'),
    '--cwd', repository,
    '--profile', 'fast',
    '--execute'
  ], { cwd: SYSTEM_ROOT, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /禁止执行外部写入/);
});
