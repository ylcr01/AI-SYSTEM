import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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

test('上下文解析拒绝不存在路径和显式身份不一致的路径', (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-light-target-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const projectRoot = path.join(workspace, 'project');
  const otherRoot = path.join(workspace, 'other');
  fs.mkdirSync(projectRoot);
  fs.mkdirSync(otherRoot);
  assert.equal(spawnSync('git', ['init', projectRoot], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', projectRoot, 'remote', 'add', 'origin', 'https://example.com/sample/project.git'
  ], { encoding: 'utf8' }).status, 0);
  const registry = {
    root: SYSTEM_ROOT,
    templates: { schemaVersion: 1, templates: [] },
    projects: {
      schemaVersion: 1,
      projects: [{
        id: 'sample',
        enabled: true,
        localPathKey: 'project.sample',
        entrypoints: { agents: 'AGENTS.md' },
        modules: []
      }]
    },
    localPaths: { 'project.sample': projectRoot }
  };
  assert.throws(
    () => buildContext({
      cwd: path.join(workspace, 'missing'),
      intent: '检查',
      registry
    }),
    /目标路径不可访问/
  );
  assert.throws(
    () => buildContext({
      cwd: otherRoot,
      project: 'sample',
      intent: '检查',
      registry
    }),
    /目标路径与上下文解析结果不一致/
  );
});

test('项目根可确定唯一模块、模板、主能力和项目仓库候选', (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-light-context-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const projectRoot = path.join(workspace, 'project');
  const moduleRoot = path.join(projectRoot, 'web');
  const templateRoot = path.join(workspace, 'template');
  fs.mkdirSync(path.join(moduleRoot, '.ai'), { recursive: true });
  fs.mkdirSync(path.join(templateRoot, '.ai'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, '.ai', '30-经验', '10-候选'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, 'AGENTS.md'), '# 项目入口\n');
  fs.writeFileSync(path.join(moduleRoot, 'AGENTS.md'), '# 模块入口\n');
  fs.writeFileSync(path.join(moduleRoot, '.ai', 'manifest.json'), JSON.stringify({ routes: [] }));
  fs.writeFileSync(path.join(templateRoot, 'AGENTS.md'), '# 模板入口\n');
  fs.writeFileSync(path.join(templateRoot, '.ai', 'manifest.json'), JSON.stringify({ routes: [] }));
  fs.writeFileSync(path.join(
    projectRoot,
    '.ai',
    '30-经验',
    '10-候选',
    'task-20260721000000000-1234abcd.json'
  ), JSON.stringify({
    status: 'candidate',
    scope: 'project',
    projectId: 'sample',
    summary: '表格唯一键必须稳定',
    rootCause: '使用数组序号导致刷新后错位',
    keywords: ['表格'],
    sourceTaskId: 'task-20260721000000000-1234abcd',
    verification: ['target-check']
  }, null, 2) + '\n');
  assert.equal(spawnSync('git', ['init', projectRoot], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', projectRoot, 'remote', 'add', 'origin', 'https://example.com/sample/project.git'
  ], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['init', templateRoot], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', [
    '-C', templateRoot, 'remote', 'add', 'origin', 'https://example.com/sample/template.git'
  ], { encoding: 'utf8' }).status, 0);

  const registry = {
    root: SYSTEM_ROOT,
    templates: {
      schemaVersion: 1,
      templates: [{
        id: 'web-template',
        role: 'web',
        enabled: true,
        repository: {
          canonicalRemote: 'example.com/sample/template',
          allowedRemotes: ['example.com/sample/template']
        },
        localPathKey: 'template.web',
        entrypoints: { agents: 'AGENTS.md', manifest: 'package.json' },
        knowledge: { mode: 'in-repo', root: '.ai', manifest: '.ai/manifest.json' }
      }]
    },
    projects: {
      schemaVersion: 1,
      projects: [{
        id: 'sample',
        enabled: true,
        localPathKey: 'project.sample',
        entrypoints: { agents: 'AGENTS.md' },
        modules: [{
          id: 'sample-web',
          role: 'web',
          localPathKey: 'project.sample.web',
          canonicalRemote: 'example.com/sample/project',
          subpath: 'web',
          templateId: 'web-template'
        }]
      }]
    },
    localPaths: {
      'project.sample': projectRoot,
      'project.sample.web': moduleRoot,
      'template.web': templateRoot
    }
  };
  const result = buildContext({
    cwd: projectRoot,
    intent: '澄清表格页面需求并实现前端修复',
    registry
  });
  assert.equal(result.context.project.id, 'sample');
  assert.equal(result.context.module.id, 'sample-web');
  assert.equal(result.context.template.id, 'web-template');
  assert.deepEqual(result.skills.map((item) => item.name), [
    'develop-web',
    'clarify-requirements'
  ]);
  assert.ok(result.filesToRead.includes(fs.realpathSync.native(
    path.join(templateRoot, '.ai', 'manifest.json')
  )));
  assert.ok(result.filesToRead.includes(path.join(
    SYSTEM_ROOT,
    '20-能力模块',
    'develop-web',
    '样板',
    '10-页面实现.md'
  )));
  assert.ok(result.filesToRead.includes(path.join(
    SYSTEM_ROOT,
    '30-知识库',
    '10-通用候选',
    '10-任务理解与根因确认.md'
  )));
  assert.equal(result.filesToRead.some((filePath) => (
    filePath.includes(path.join('develop-app', '样板'))
  )), false);
  assert.equal(result.experienceCandidates.length, 1);

  const mismatchedRole = buildContext({
    cwd: projectRoot,
    intent: '修复服务端接口实现',
    registry
  });
  assert.equal(mismatchedRole.context.module, undefined);
  assert.equal(mismatchedRole.context.moduleCandidates[0].id, 'sample-web');
  assert.deepEqual(mismatchedRole.skills.map((item) => item.name), ['develop-server']);
});
