import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildContext } from '../40-脚本/lib/context-builder.mjs';

const SYSTEM_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('系统自身上下文只返回当前入口，不扫描全部项目和能力', () => {
  const result = buildContext({ cwd: SYSTEM_ROOT, intent: '检查轻量上下文' });
  assert.equal(result.context.kind, 'transient');
  assert.equal(result.context.gitRoot, SYSTEM_ROOT);
  assert.ok(result.filesToRead.includes(path.join(SYSTEM_ROOT, 'AGENTS.md')));
  assert.ok(result.filesToRead.length <= 5);
  assert.deepEqual(result.skills, []);
});

test('显式项目不存在时失败，不按名称猜测身份', () => {
  assert.throws(
    () => buildContext({ cwd: SYSTEM_ROOT, project: 'not-registered', intent: '检查' }),
    /未找到项目/
  );
});
