import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadRegistry,
  normalizePath,
  publicContext,
  resolveContext,
  SYSTEM_ROOT
} from '../40-脚本/lib/registry.mjs';

test('explicit template id resolves registered template', () => {
  const context = resolveContext({ templateId: 'web-vben' });
  assert.equal(context.kind, 'template');
  assert.equal(context.template.id, 'web-vben');
  assert.equal(context.cwd, context.templatePath);
  assert.equal(normalizePath(context.gitRoot), normalizePath(context.templatePath));
  assert.equal(context.remote, 'gitee.com/yudaocode/yudao-ui-admin-vben');
});

test('explicit project id anchors context to the registered project path', () => {
  const registry = loadRegistry();
  const context = resolveContext({
    cwd: SYSTEM_ROOT,
    projectId: 'vehicle-reservation',
    registry
  });
  assert.equal(context.kind, 'project');
  assert.equal(context.cwd, registry.localPaths['project.vehicle-reservation']);
  assert.equal(context.projectPath, registry.localPaths['project.vehicle-reservation']);
  assert.notEqual(context.gitRoot, SYSTEM_ROOT);
});

test('registered template path resolves by Git identity', () => {
  const registry = loadRegistry();
  const templatePath = registry.localPaths['template.app-uniapp'];
  const context = resolveContext({ cwd: templatePath, registry });
  assert.equal(context.kind, 'template');
  assert.equal(context.template.id, 'app-uniapp');
  const output = publicContext(context);
  assert.equal(typeof output.branch, 'string');
  assert.match(output.head, /^[0-9a-f]{40}$/);
});

test('matching remote at an unregistered path does not mix two working trees', () => {
  const registry = loadRegistry();
  const templatePath = registry.localPaths['template.app-uniapp'];
  registry.localPaths['template.app-uniapp'] = templatePath + '-another-clone';
  const context = resolveContext({ cwd: templatePath, registry });
  assert.equal(context.kind, 'transient');
  assert.equal(context.template, undefined);
});

test('unregistered system root remains transient', () => {
  const context = resolveContext({ cwd: SYSTEM_ROOT });
  assert.equal(context.kind, 'transient');
});

test('registered monorepo subpath resolves only inside the module directory', () => {
  const registry = loadRegistry();
  const modulePath = registry.localPaths['project.vehicle-reservation.web'];
  const projectPath = registry.localPaths['project.vehicle-reservation'];
  const context = resolveContext({ cwd: modulePath, registry });
  assert.equal(context.kind, 'project-module');
  assert.equal(context.project.id, 'vehicle-reservation');
  assert.equal(context.module.id, 'vehicle-reservation-web');
  assert.equal(context.template.id, 'web-vben');
  assert.equal(context.modulePath, modulePath);
  assert.equal(publicContext(context).module.subpath, 'yudao-ui/yudao-ui-admin-vben');

  const rootContext = resolveContext({ cwd: projectPath, registry });
  assert.equal(rootContext.kind, 'transient');
});

test('multiple identity matches fail closed', () => {
  const registry = loadRegistry();
  const duplicate = structuredClone(registry.templates.templates[0]);
  duplicate.id = 'web-vben-copy';
  duplicate.localPathKey = 'template.web-vben-copy';
  registry.templates.templates.push(duplicate);
  registry.localPaths[duplicate.localPathKey] = registry.localPaths['template.web-vben'];
  assert.throws(
    () => resolveContext({ cwd: registry.localPaths['template.web-vben'], registry }),
    /多重匹配/
  );
});

test('registered path with a mismatched remote fails closed during resolution', () => {
  const registry = loadRegistry();
  registry.templates.templates[0].repository.canonicalRemote = 'example.com/wrong/repository';
  registry.templates.templates[0].repository.allowedRemotes = ['example.com/wrong/repository'];
  assert.throws(
    () => resolveContext({ cwd: registry.localPaths['template.web-vben'], registry }),
    /remote.*冲突/
  );
});
