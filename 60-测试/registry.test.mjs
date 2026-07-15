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
  const registry = loadRegistry();
  const probes = probeRegistry(registry).filter((probe) => probe.type === 'template');
  assert.equal(probes.length, registry.templates.templates.filter((template) => template.enabled).length);
  assert.ok(probes.every((probe) => probe.errors.length === 0));
});

test('project module can only bind a template with the same role', () => {
  const registry = loadRegistry();
  registry.projects.projects[0].modules[0].templateId = 'app-uniapp';
  const result = validateRegistry(registry);
  assert.ok(result.errors.some((item) => {
    return item.location.endsWith('.templateId') && item.message.includes('角色');
  }));
});

test('unknown registry fields and escaping entrypoints fail validation', () => {
  const registry = loadRegistry();
  registry.templates.templates[0].unexpected = true;
  registry.templates.templates[0].entrypoints.agents = '../AGENTS.md';
  const result = validateRegistry(registry);
  assert.ok(result.errors.some((item) => item.location.endsWith('.unexpected')));
  assert.ok(result.errors.some((item) => item.location.endsWith('.entrypoints.agents')));
});

test('drive-relative entrypoints and incomplete knowledge configuration fail validation', () => {
  const registry = loadRegistry();
  registry.templates.templates[0].entrypoints.agents = 'C:outside.md';
  delete registry.templates.templates[0].knowledge.root;
  const result = validateRegistry(registry);
  assert.ok(result.errors.some((item) => item.location.endsWith('.entrypoints.agents')));
  assert.ok(result.errors.some((item) => item.location.endsWith('.knowledge.root')));
});

test('ambiguous remote ownership fails while disjoint monorepo subpaths remain valid', () => {
  const registry = loadRegistry();
  registry.projects.projects.push({
    id: 'shared-monorepo',
    enabled: true,
    localPathKey: 'project.shared-monorepo',
    entrypoints: { agents: 'AGENTS.md' },
    modules: [
      {
        id: 'shared-web',
        role: 'web',
        localPathKey: 'project.shared-monorepo.web',
        canonicalRemote: 'example.com/team/shared',
        subpath: 'apps/web',
        templateId: 'web-vben'
      },
      {
        id: 'shared-server',
        role: 'server',
        localPathKey: 'project.shared-monorepo.server',
        canonicalRemote: 'example.com/team/shared',
        subpath: 'apps/server',
        templateId: 'server-ruoyi'
      }
    ]
  });
  assert.deepEqual(validateRegistry(registry).errors, []);

  delete registry.projects.projects.at(-1).modules[1].subpath;
  let result = validateRegistry(registry);
  assert.ok(result.errors.some((item) => item.message.includes('remote 身份')));

  registry.projects.projects.at(-1).modules[1].canonicalRemote =
    registry.templates.templates[0].repository.canonicalRemote;
  result = validateRegistry(registry);
  assert.ok(result.errors.some((item) => item.message.includes('模板 web-vben')));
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
