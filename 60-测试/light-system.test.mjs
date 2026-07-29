import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SYSTEM_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function run(script, args = []) {
  return spawnSync(process.execPath, [path.join(SYSTEM_ROOT, '40-脚本', script), ...args], {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000
  });
}

test('通用经验统一使用可执行的五段结构', () => {
  const knowledgeRoot = path.join(SYSTEM_ROOT, '30-知识库', '10-通用经验');
  const files = fs.readdirSync(knowledgeRoot)
    .filter((name) => name.endsWith('.md') && name !== 'README.md');
  for (const name of files) {
    const content = fs.readFileSync(path.join(knowledgeRoot, name), 'utf8');
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    assert.ok(match, name + ' 缺少 front matter');
    assert.match(match[1], /^scope: universal$/m, name);
    assert.match(match[1], /^triggers: \[[^\]]+\]$/m, name);
    assert.match(match[1], /^source: .+$/m, name);
    assert.deepEqual(
      [...match[2].matchAll(/^## (.+)$/gm)].map((item) => item[1]),
      ['触发现象', '根本原因', '处理方法', '验证要求', '适用边界'],
      name
    );
  }
});

test('系统自检确认轻量内核和必要骨架完整', () => {
  const result = run('check-system.mjs');
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, true);
  assert.ok(output.scripts <= 6);
  assert.ok(output.libraries <= 5);
  assert.equal(output.tests, 5);
  assert.equal(output.knowledgeLayers, 1);
  assert.ok(output.knowledgeDocuments >= 1);
  assert.equal(output.indexedKnowledgeDocuments, output.knowledgeDocuments);
  assert.equal(output.runtimeLayers, 1);
  assert.equal(output.sampleLibraries, 5);
  assert.equal(output.requiredSkills, 8);
  assert.equal(output.namingPolicy, 'incremental');
});

test('完整检查计划只包含两项明确检查', () => {
  const result = run('run-checks.mjs', ['--cwd', SYSTEM_ROOT, '--profile', 'full']);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.mode, 'plan');
  assert.equal(output.checks.length, 2);
  assert.deepEqual(output.checks.map((item) => item.name), [
    'system-static',
    'lightweight-core-tests'
  ]);
});
