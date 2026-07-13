import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';

function run(script, args = []) {
  return spawnSync(process.execPath, [path.join(SYSTEM_ROOT, '40-脚本', script), ...args], {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
}

test('registry CLI probes external templates', () => {
  const result = run('validate-registry.mjs', ['--probe', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.probes.filter((probe) => probe.type === 'template').length, 3);
});

test('check planner does not execute commands by default', () => {
  const result = run('run-checks.mjs', ['--cwd', SYSTEM_ROOT]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.mode, 'plan');
});

test('check planner uses a registered subpath module and its template checks', () => {
  const localPaths = JSON.parse(fs.readFileSync(
    path.join(SYSTEM_ROOT, '10-注册表', 'local.paths.json'),
    'utf8'
  ));
  const modulePath = localPaths['project.vehicle-reservation.web'];
  const result = run('run-checks.mjs', ['--cwd', modulePath]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(path.resolve(output.checkRoot), path.resolve(modulePath));
  assert.equal(output.templateId, 'web-vben');
  assert.ok(output.checks.some((check) => check.name === 'web-ele-typecheck'));
});

test('context builder routes template knowledge by intent', () => {
  const registry = JSON.parse(fs.readFileSync(
    path.join(SYSTEM_ROOT, '10-注册表', 'local.paths.json'),
    'utf8'
  ));
  const result = run('build-context.mjs', [
    '--cwd',
    registry['template.web-vben'],
    '--intent',
    '修复登录菜单问题'
  ]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.ok(output.filesToRead.some((filePath) => filePath.endsWith('.ai\\manifest.json')));
  assert.ok(output.filesToRead.some((filePath) => filePath.includes('10-开发基线.md')));
  assert.ok(output.filesToRead.some((filePath) => filePath.includes('10-核心链路检查.md')));
});

test('knowledge index is generated without absolute local paths', () => {
  const result = run('maintain-knowledge.mjs', ['--index']);
  assert.equal(result.status, 0, result.stderr);
  const indexPath = path.join(SYSTEM_ROOT, '30-知识库', '30-知识索引', 'generated.json');
  const content = fs.readFileSync(indexPath, 'utf8');
  assert.equal(content.includes('D:/'), false);
  assert.equal(content.includes('D:\\'), false);
  const index = JSON.parse(content);
  assert.ok(index.count >= 2);
});

test('registry manager can add a project and template-bound module without touching the live registry', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-registry-'));
  const registryRoot = path.join(temporaryRoot, '10-注册表');
  fs.mkdirSync(registryRoot, { recursive: true });
  fs.copyFileSync(
    path.join(SYSTEM_ROOT, '10-注册表', 'templates.json'),
    path.join(registryRoot, 'templates.json')
  );
  fs.writeFileSync(
    path.join(registryRoot, 'projects.json'),
    JSON.stringify({ schemaVersion: 1, projects: [] }, null, 2)
  );
  fs.writeFileSync(path.join(registryRoot, 'local.paths.json'), '{}');

  const result = run('manage-registry.mjs', [
    'add-project',
    '--root',
    temporaryRoot,
    '--id',
    'test-project'
  ]);
  assert.equal(result.status, 0, result.stderr);
  const moduleResult = run('manage-registry.mjs', [
    'add-module',
    '--root',
    temporaryRoot,
    '--project',
    'test-project',
    '--id',
    'test-project-web',
    '--role',
    'web',
    '--remote',
    'https://example.com/test/project-web.git',
    '--subpath',
    'apps/web',
    '--template',
    'web-vben'
  ]);
  assert.equal(moduleResult.status, 0, moduleResult.stderr);
  const projects = JSON.parse(fs.readFileSync(path.join(registryRoot, 'projects.json'), 'utf8'));
  assert.equal(projects.projects[0].id, 'test-project');
  assert.equal(projects.projects[0].modules[0].id, 'test-project-web');
  assert.equal(projects.projects[0].modules[0].subpath, 'apps/web');
  assert.equal(projects.projects[0].modules[0].templateId, 'web-vben');
});

test('registry manager exposes project onboarding help', () => {
  const result = run('manage-registry.mjs', ['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /add-project/);
  assert.match(result.stdout, /add-module/);
  assert.match(result.stdout, /bind-template/);
  assert.match(result.stdout, /直接编辑 templates\.json/);
});

test('task outcomes can be recorded and evaluated by variant', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcomes-'));
  const output = path.join(temporaryRoot, 'outcomes.jsonl');
  const first = run('record-outcome.mjs', [
    '--output',
    output,
    '--task-id',
    'task-1',
    '--variant',
    'candidate-a',
    '--status',
    'completed',
    '--first-pass',
    'true',
    '--checks-passed',
    '3',
    '--checks-total',
    '3',
    '--duration-ms',
    '1000',
    '--knowledge-decision',
    'pending',
    '--knowledge-scope',
    'project',
    '--knowledge-note',
    '需要用户确认是否属于长期项目约束'
  ]);
  assert.equal(first.status, 0, first.stderr);
  const second = run('evaluate-system.mjs', ['--input', output]);
  assert.equal(second.status, 0, second.stderr);
  const evaluation = JSON.parse(second.stdout);
  assert.equal(evaluation.records, 1);
  assert.equal(evaluation.variants['candidate-a'].firstPassRate, 1);
  assert.equal(evaluation.variants['candidate-a'].verificationPassRate, 1);
  assert.equal(evaluation.knowledge.decisions.pending, 1);
  assert.equal(evaluation.knowledge.pending[0].taskId, 'task-1');
});

test('pending knowledge outcome requires a note', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcomes-'));
  const result = run('record-outcome.mjs', [
    '--output',
    path.join(temporaryRoot, 'outcomes.jsonl'),
    '--task-id',
    'task-pending',
    '--status',
    'completed',
    '--knowledge-decision',
    'pending'
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /knowledge-note/);
});

test('knowledge candidate requires completed checks and a scope', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcomes-'));
  const result = run('record-outcome.mjs', [
    '--output',
    path.join(temporaryRoot, 'outcomes.jsonl'),
    '--task-id',
    'task-candidate',
    '--status',
    'completed',
    '--knowledge-decision',
    'candidate',
    '--knowledge-scope',
    'project'
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /检查全部通过/);
});

test('validated knowledge outcome requires scope evidence', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-outcomes-'));
  const result = run('record-outcome.mjs', [
    '--output',
    path.join(temporaryRoot, 'outcomes.jsonl'),
    '--task-id',
    'task-validated',
    '--status',
    'completed',
    '--checks-passed',
    '1',
    '--checks-total',
    '1',
    '--knowledge-decision',
    'validated',
    '--knowledge-scope',
    'template'
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /作用域证据/);
});
