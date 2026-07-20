import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  loadRegistry,
  normalizeRemote,
  resolveContext,
  validateRegistry
} from '../40-脚本/lib/registry.mjs';

const SYSTEM_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('项目和模板注册表结构有效', () => {
  const registry = loadRegistry(SYSTEM_ROOT);
  const result = validateRegistry(registry);
  assert.deepEqual(result.errors, []);
  assert.ok(registry.templates.templates.length > 0);
  assert.ok(registry.projects.projects.length > 0);
});

test('仓库地址标准化后仍可用于身份比较', () => {
  assert.equal(
    normalizeRemote('https://gitee.com/example/project.git'),
    'gitee.com/example/project'
  );
  assert.equal(resolveContext({ cwd: SYSTEM_ROOT }).kind, 'transient');
});
