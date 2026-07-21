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
});

test('包测试命令不从仓库根目录递归发现测试', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(SYSTEM_ROOT, 'package.json'), 'utf8'));
  assert.match(packageJson.scripts.test, /60-测试\/light-task\.test\.mjs/);
  assert.notEqual(packageJson.scripts.test.trim(), 'node --test');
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
