import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRegistry, normalizeRemote, probeRegistry, validateRegistry } from '../40-脚本/lib/registry.mjs';

test('normalizeRemote normalizes HTTPS and SSH remotes', () => {
  assert.equal(
    normalizeRemote('git@gitee.com:yudaocode/yudao-ui-admin-vben.git'),
    'gitee.com/yudaocode/yudao-ui-admin-vben'
  );
  assert.equal(
    normalizeRemote('https://Gitee.com/yudaocode/yudao-ui-admin-vben.git/'),
    'gitee.com/yudaocode/yudao-ui-admin-vben'
  );
});

test('current registry is structurally valid', () => {
  const result = validateRegistry(loadRegistry());
  assert.deepEqual(result.errors, []);
});

test('missing template reference fails validation', () => {
  const registry = loadRegistry();
  registry.projects.projects.push({
    id: 'example',
    enabled: true,
    localPathKey: 'project.example',
    entrypoints: { agents: 'AGENTS.md' },
    modules: [
      {
        id: 'example-web',
        role: 'web',
        localPathKey: 'project.example.web',
        canonicalRemote: 'example.com/example/web',
        templateId: 'missing-template'
      }
    ]
  });
  const result = validateRegistry(registry);
  assert.ok(result.errors.some((item) => item.location.endsWith('.templateId')));
});

test('invalid project module subpath fails validation', () => {
  const registry = loadRegistry();
  registry.projects.projects.push({
    id: 'invalid-subpath',
    enabled: true,
    localPathKey: 'project.invalid-subpath',
    entrypoints: { agents: 'AGENTS.md' },
    modules: [
      {
        id: 'invalid-subpath-web',
        role: 'web',
        localPathKey: 'project.invalid-subpath.web',
        canonicalRemote: 'example.com/example/monorepo',
        subpath: '../web',
        templateId: 'web-vben'
      }
    ]
  });
  const result = validateRegistry(registry);
  assert.ok(result.errors.some((item) => item.location.endsWith('.subpath')));
});

test('registered external templates have no identity errors', () => {
  const probes = probeRegistry(loadRegistry()).filter((probe) => probe.type === 'template');
  assert.equal(probes.length, 3);
  assert.ok(probes.every((probe) => probe.errors.length === 0));
});

test('registered project subpath modules have no identity errors', () => {
  const probes = probeRegistry(loadRegistry()).filter((probe) => probe.type === 'project-module');
  const web = probes.find((probe) => probe.id === 'vehicle-reservation-web');
  assert.equal(web.status, 'ready');
  assert.equal(web.subpath, 'yudao-ui/yudao-ui-admin-vben');
  assert.deepEqual(web.errors, []);
});

test('remote mismatch fails closed', () => {
  const registry = loadRegistry();
  registry.templates.templates[0].repository.canonicalRemote = 'example.com/wrong/repository';
  registry.templates.templates[0].repository.allowedRemotes = ['example.com/wrong/repository'];
  const probes = probeRegistry(registry);
  const web = probes.find((probe) => probe.id === 'web-vben');
  assert.equal(web.status, 'conflict');
  assert.ok(web.errors.some((message) => message.includes('remote')));
});

test('registered template accepts an explicitly allowed remote', () => {
  const registry = loadRegistry();
  const actualRemote = registry.templates.templates[0].repository.canonicalRemote;
  registry.templates.templates[0].repository.canonicalRemote = 'example.com/canonical/web-vben';
  registry.templates.templates[0].repository.allowedRemotes = [
    registry.templates.templates[0].repository.canonicalRemote,
    actualRemote
  ];
  const probes = probeRegistry(registry);
  const web = probes.find((probe) => probe.id === 'web-vben');
  assert.equal(web.status, 'ready');
  assert.deepEqual(web.errors, []);
});
