import assert from 'node:assert/strict';
import fs from 'node:fs';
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
