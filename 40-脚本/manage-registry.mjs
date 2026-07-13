import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from './lib/args.mjs';
import { loadRegistry, normalizeRemote, SYSTEM_ROOT, validateRegistry } from './lib/registry.mjs';

const args = parseArgs(process.argv.slice(2));
const command = args.help ? 'help' : args._[0] ?? 'list';
const root = path.resolve(args.root ?? SYSTEM_ROOT);
const registry = loadRegistry(root);

function required(name) {
  const value = args[name];
  if (!value || typeof value !== 'string') {
    throw new Error('缺少参数 --' + name);
  }
  return value;
}

function writeJsonAtomic(filePath, value) {
  const temporary = filePath + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(temporary, filePath);
}

function validateBeforeWrite() {
  const result = validateRegistry(registry);
  if (result.errors.length > 0) {
    throw new Error('修改后注册表无效: ' + result.errors.map((item) => {
      return item.location + ' ' + item.message;
    }).join('; '));
  }
}

function saveStable() {
  validateBeforeWrite();
  writeJsonAtomic(path.join(root, '10-注册表', 'templates.json'), registry.templates);
  writeJsonAtomic(path.join(root, '10-注册表', 'projects.json'), registry.projects);
}

function saveLocal() {
  validateBeforeWrite();
  writeJsonAtomic(path.join(root, '10-注册表', 'local.paths.json'), registry.localPaths);
}

function findProject(projectId) {
  const project = registry.projects.projects.find((item) => item.id === projectId);
  if (!project) {
    throw new Error('未找到项目 ' + projectId);
  }
  return project;
}

function findModule(moduleId) {
  for (const project of registry.projects.projects) {
    const module = project.modules.find((item) => item.id === moduleId);
    if (module) {
      return { project, module };
    }
  }
  throw new Error('未找到模块 ' + moduleId);
}

function list() {
  console.log(JSON.stringify({
    templates: registry.templates.templates.map((item) => ({
      id: item.id,
      role: item.role,
      enabled: item.enabled,
      remote: item.repository.canonicalRemote,
      path: registry.localPaths[item.localPathKey] ?? null
    })),
    projects: registry.projects.projects.map((project) => ({
      id: project.id,
      enabled: project.enabled,
      path: registry.localPaths[project.localPathKey] ?? null,
      modules: project.modules.map((module) => ({
        id: module.id,
        role: module.role,
        templateId: module.templateId ?? null,
        subpath: module.subpath ?? null,
        path: registry.localPaths[module.localPathKey] ?? null
      }))
    }))
  }, null, 2));
}

function help() {
  console.log(`注册表管理命令：
  list
  add-template --id <id> --role <role> --remote <git-remote> [--path <local-path>]
  add-project --id <id> [--path <project-parent>]
  add-module --project <project-id> --id <module-id> --role <role> --remote <git-remote> [--path <module-path>] [--subpath <git-relative-subpath>] [--template <template-id>]
  bind-template --module <module-id> --template <template-id|none>
  set-enabled --kind <template|project> --id <id> --enabled <true|false>
  set-path --key <local-path-key> --path <local-path>
  remove-path --key <local-path-key>
  remove --kind <template|project> --id <id> --confirm <id>

也可以直接编辑 templates.json、projects.json 和 local.paths.json；修改后运行 validate-registry.mjs --probe --json。
登记和绑定不会复制代码、迁移代码、提交或推送。`);
}

function addTemplate() {
  const id = required('id');
  if (registry.templates.templates.some((item) => item.id === id)) {
    throw new Error('模板 ID 已存在: ' + id);
  }
  const role = required('role');
  const remote = normalizeRemote(required('remote'));
  const localPathKey = String(args['path-key'] ?? 'template.' + id);
  registry.templates.templates.push({
    id,
    role,
    enabled: true,
    repository: {
      canonicalRemote: remote,
      allowedRemotes: [remote]
    },
    localPathKey,
    entrypoints: {
      agents: String(args.agents ?? 'AGENTS.md'),
      manifest: String(args.manifest ?? (role === 'server' ? 'pom.xml' : 'package.json'))
    },
    knowledge: {
      mode: String(args['knowledge-mode'] ?? 'in-repo'),
      root: String(args['knowledge-root'] ?? '.ai'),
      manifest: String(args['knowledge-manifest'] ?? '.ai/manifest.json')
    }
  });
  if (args.path) {
    registry.localPaths[localPathKey] = path.resolve(String(args.path));
  }
  saveStable();
  if (args.path) {
    saveLocal();
  }
}

function addProject() {
  const id = required('id');
  if (registry.projects.projects.some((item) => item.id === id)) {
    throw new Error('项目 ID 已存在: ' + id);
  }
  const localPathKey = String(args['path-key'] ?? 'project.' + id);
  registry.projects.projects.push({
    id,
    enabled: true,
    localPathKey,
    entrypoints: {
      agents: String(args.agents ?? 'AGENTS.md'),
      docs: String(args.docs ?? 'docs')
    },
    modules: []
  });
  if (args.path) {
    registry.localPaths[localPathKey] = path.resolve(String(args.path));
  }
  saveStable();
  if (args.path) {
    saveLocal();
  }
}

function addModule() {
  const project = findProject(required('project'));
  const id = required('id');
  if (registry.projects.projects.some((item) => item.modules.some((module) => module.id === id))) {
    throw new Error('模块 ID 已存在: ' + id);
  }
  const role = required('role');
  const localPathKey = String(args['path-key'] ?? 'project.' + project.id + '.' + role);
  const module = {
    id,
    role,
    localPathKey,
    canonicalRemote: normalizeRemote(required('remote'))
  };
  if (args.subpath) {
    module.subpath = String(args.subpath).replaceAll('\\', '/');
  }
  if (args.template && args.template !== 'none') {
    module.templateId = String(args.template);
  }
  project.modules.push(module);
  if (args.path) {
    registry.localPaths[localPathKey] = path.resolve(String(args.path));
  }
  saveStable();
  if (args.path) {
    saveLocal();
  }
}

function bindTemplate() {
  const { module } = findModule(required('module'));
  const templateId = required('template');
  if (templateId === 'none') {
    delete module.templateId;
  } else {
    if (!registry.templates.templates.some((item) => item.id === templateId)) {
      throw new Error('未找到模板 ' + templateId);
    }
    module.templateId = templateId;
  }
  saveStable();
}

function setEnabled() {
  const kind = required('kind');
  const id = required('id');
  const enabled = required('enabled') === 'true';
  const collection = kind === 'template'
    ? registry.templates.templates
    : kind === 'project'
      ? registry.projects.projects
      : null;
  if (!collection) {
    throw new Error('kind 只能是 template 或 project');
  }
  const item = collection.find((entry) => entry.id === id);
  if (!item) {
    throw new Error('未找到 ' + kind + ': ' + id);
  }
  item.enabled = enabled;
  saveStable();
}

function setPath() {
  const key = required('key');
  registry.localPaths[key] = path.resolve(required('path'));
  saveLocal();
}

function removePath() {
  const key = required('key');
  delete registry.localPaths[key];
  saveLocal();
}

function removeItem() {
  const kind = required('kind');
  const id = required('id');
  if (args.confirm !== id) {
    throw new Error('硬删除登记需要 --confirm ' + id + '；默认应先 set-enabled false');
  }
  if (kind === 'template') {
    const references = registry.projects.projects.flatMap((project) => {
      return project.modules.filter((module) => module.templateId === id).map((module) => module.id);
    });
    if (references.length > 0) {
      throw new Error('模板仍被模块引用: ' + references.join(', '));
    }
    const target = registry.templates.templates.find((item) => item.id === id);
    if (!target) {
      throw new Error('未找到模板 ' + id);
    }
    registry.templates.templates = registry.templates.templates.filter((item) => item.id !== id);
    delete registry.localPaths[target.localPathKey];
  } else if (kind === 'project') {
    const target = findProject(id);
    registry.projects.projects = registry.projects.projects.filter((item) => item.id !== id);
    delete registry.localPaths[target.localPathKey];
    for (const module of target.modules) {
      delete registry.localPaths[module.localPathKey];
    }
  } else {
    throw new Error('kind 只能是 template 或 project');
  }
  saveStable();
  saveLocal();
}

const handlers = {
  help,
  list,
  'add-template': addTemplate,
  'add-project': addProject,
  'add-module': addModule,
  'bind-template': bindTemplate,
  'set-enabled': setEnabled,
  'set-path': setPath,
  'remove-path': removePath,
  remove: removeItem
};

try {
  const handler = handlers[command];
  if (!handler) {
    throw new Error('未知命令 ' + command);
  }
  handler();
  if (command !== 'list' && command !== 'help') {
    console.log('注册表操作完成: ' + command);
  }
} catch (error) {
  console.error('注册表操作失败: ' + error.message);
  process.exitCode = 1;
}
