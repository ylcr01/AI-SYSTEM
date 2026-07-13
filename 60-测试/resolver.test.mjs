import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRegistry, publicContext, resolveContext, SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';

test('explicit template id resolves registered template', () => {
  const context = resolveContext({ templateId: 'web-vben' });
  assert.equal(context.kind, 'template');
  assert.equal(context.template.id, 'web-vben');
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

test('unregistered system root remains transient', () => {
  const context = resolveContext({ cwd: SYSTEM_ROOT });
  assert.equal(context.kind, 'transient');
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
