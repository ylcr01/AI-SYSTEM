import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SYSTEM_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
export const VALID_ROLES = new Set(['web', 'app', 'server', 'docs', 'ops', 'other']);
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export function readJson(filePath, required = true) {
  if (!fs.existsSync(filePath)) {
    if (!required) {
      return null;
    }
    throw new Error('缺少 JSON 文件: ' + filePath);
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error('JSON 解析失败 ' + filePath + ': ' + error.message);
  }
}

export function normalizeRemote(value) {
  if (!value || typeof value !== 'string') {
    return '';
  }

  let normalized = value.trim().replaceAll('\\', '/');
  normalized = normalized.replace(/^ssh:\/\/git@/i, '');
  normalized = normalized.replace(/^git@([^:]+):/i, '$1/');
  normalized = normalized.replace(/^(https?|git):\/\//i, '');
  normalized = normalized.replace(/^[^@/]+@/, '');
  normalized = normalized.replace(/\/+$/, '');
  normalized = normalized.replace(/\.git$/i, '');
  return normalized.toLowerCase();
}

export function normalizePath(value) {
  if (!value) {
    return '';
  }
  const resolved = path.resolve(value);
  let comparable = resolved;
  try {
    comparable = fs.realpathSync.native(resolved);
  } catch {
    // 不存在的登记路径仍保留为绝对路径，交给后续身份检查报告。
  }
  return comparable.replaceAll('\\', '/').toLowerCase();
}

export function runGit(cwd, args, timeout = 3000) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout
  });
  if (result.error || result.status !== 0) {
    return null;
  }
  return result.stdout.trim();
}

export function findGitRoot(cwd) {
  const value = runGit(cwd, ['rev-parse', '--show-toplevel']);
  return value ? path.resolve(value) : null;
}

export function getGitRemote(gitRoot) {
  const origin = runGit(gitRoot, ['remote', 'get-url', 'origin']);
  if (origin) {
    return origin;
  }
  const remotes = runGit(gitRoot, ['remote']);
  const first = remotes ? remotes.split(/\r?\n/).filter(Boolean)[0] : null;
  return first ? runGit(gitRoot, ['remote', 'get-url', first]) : null;
}

export function loadRegistry(root = SYSTEM_ROOT) {
  const registryDir = path.join(root, '10-注册表');
  const templates = readJson(path.join(registryDir, 'templates.json'));
  const projects = readJson(path.join(registryDir, 'projects.json'));
  const localPaths = readJson(path.join(registryDir, 'local.paths.json'), false) ?? {};
  return { root, templates, projects, localPaths };
}

function addError(errors, location, message) {
  errors.push({ location, message });
}

function validateId(value, location, errors) {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    addError(errors, location, 'ID 必须使用小写字母、数字和连字符');
  }
}

function validateRemote(value, location, errors) {
  if (!normalizeRemote(value) || !normalizeRemote(value).includes('/')) {
    addError(errors, location, 'remote 必须包含主机和仓库路径');
  }
}

function validateSubpath(value, location, errors) {
  if (value === undefined) {
    return;
  }
  if (typeof value !== 'string' || !value) {
    addError(errors, location, 'subpath 必须是非空相对路径');
    return;
  }
  if (
    /^[A-Za-z]:/.test(value)
    || value.includes('\\')
    || path.posix.isAbsolute(value)
    || path.win32.isAbsolute(value)
    || value === '.'
    || value.endsWith('/')
    || value.split('/').some((segment) => segment === '.' || segment === '..')
    || path.posix.normalize(value) !== value
  ) {
    addError(errors, location, 'subpath 必须使用正斜杠且不能包含绝对路径、点段或多余分隔符');
  }
}

function validateKnownKeys(value, allowedKeys, location, errors) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return;
  }
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      addError(errors, location + '.' + key, '未知字段');
    }
  }
}

function validateRelativePath(value, location, errors) {
  if (typeof value !== 'string' || !value) {
    addError(errors, location, '必须是非空相对路径');
    return;
  }
  if (
    /^[A-Za-z]:/.test(value)
    || value.includes('\\')
    || path.posix.isAbsolute(value)
    || path.win32.isAbsolute(value)
    || value.endsWith('/')
    || value.split('/').some((segment) => segment === '.' || segment === '..')
    || path.posix.normalize(value) !== value
  ) {
    addError(errors, location, '必须使用正斜杠且不能越出仓库');
  }
}

function subpathsOverlap(first, second) {
  if (!first || !second) {
    return true;
  }
  return first === second
    || first.startsWith(second + '/')
    || second.startsWith(first + '/');
}

function registerRemoteOwner(remoteOwners, remoteValue, owner, location, errors) {
  const remote = normalizeRemote(remoteValue);
  if (!remote || !remote.includes('/')) {
    return;
  }
  const owners = remoteOwners.get(remote) ?? [];
  for (const existing of owners) {
    if (existing.kind === owner.kind && existing.id === owner.id) {
      continue;
    }
    if (
      existing.kind === 'template'
      || owner.kind === 'template'
      || subpathsOverlap(existing.subpath, owner.subpath)
    ) {
      addError(
        errors,
        location,
        'remote 身份与' + (existing.kind === 'template' ? '模板 ' : '模块 ') + existing.id + ' 冲突'
      );
      return;
    }
  }
  owners.push(owner);
  remoteOwners.set(remote, owners);
}

export function validateRegistry(registry) {
  const errors = [];
  const warnings = [];
  const templateIds = new Set();
  const templatesById = new Map();
  const remoteOwners = new Map();
  const projectIds = new Set();
  const moduleIds = new Set();
  const pathKeys = new Set();

  validateKnownKeys(registry.templates, ['schemaVersion', 'templates'], 'templates', errors);
  validateKnownKeys(registry.projects, ['schemaVersion', 'projects'], 'projects', errors);

  if (registry.templates?.schemaVersion !== 1) {
    addError(errors, 'templates.schemaVersion', '只支持版本 1');
  }
  if (!Array.isArray(registry.templates?.templates)) {
    addError(errors, 'templates.templates', '必须是数组');
  }
  if (registry.projects?.schemaVersion !== 1) {
    addError(errors, 'projects.schemaVersion', '只支持版本 1');
  }
  if (!Array.isArray(registry.projects?.projects)) {
    addError(errors, 'projects.projects', '必须是数组');
  }

  for (const [index, template] of (registry.templates?.templates ?? []).entries()) {
    const base = 'templates[' + index + ']';
    validateKnownKeys(template, [
      'id', 'role', 'enabled', 'repository', 'localPathKey', 'entrypoints', 'knowledge'
    ], base, errors);
    validateKnownKeys(template.repository, ['canonicalRemote', 'allowedRemotes'], base + '.repository', errors);
    validateKnownKeys(template.entrypoints, ['agents', 'manifest'], base + '.entrypoints', errors);
    validateKnownKeys(template.knowledge, ['mode', 'root', 'manifest'], base + '.knowledge', errors);
    validateId(template.id, base + '.id', errors);
    if (templateIds.has(template.id)) {
      addError(errors, base + '.id', '模板 ID 重复');
    }
    templateIds.add(template.id);
    templatesById.set(template.id, template);

    if (!VALID_ROLES.has(template.role)) {
      addError(errors, base + '.role', '未知角色');
    }
    if (typeof template.enabled !== 'boolean') {
      addError(errors, base + '.enabled', '必须是布尔值');
    }
    validateRemote(template.repository?.canonicalRemote, base + '.repository.canonicalRemote', errors);
    if (!Array.isArray(template.repository?.allowedRemotes) || template.repository.allowedRemotes.length === 0) {
      addError(errors, base + '.repository.allowedRemotes', '至少登记一个 remote');
    } else {
      const allowed = template.repository.allowedRemotes.map(normalizeRemote);
      for (const [remoteIndex, remote] of template.repository.allowedRemotes.entries()) {
        validateRemote(remote, base + '.repository.allowedRemotes[' + remoteIndex + ']', errors);
      }
      if (!allowed.includes(normalizeRemote(template.repository.canonicalRemote))) {
        addError(errors, base + '.repository.allowedRemotes', '必须包含 canonicalRemote');
      }
      if (template.enabled) {
        for (const remote of new Set(allowed.filter(Boolean))) {
          registerRemoteOwner(remoteOwners, remote, {
            kind: 'template',
            id: template.id,
            subpath: null
          }, base + '.repository.allowedRemotes', errors);
        }
      }
    }
    if (typeof template.localPathKey !== 'string' || template.localPathKey.length < 3) {
      addError(errors, base + '.localPathKey', '缺少本机路径键');
    }
    if (pathKeys.has(template.localPathKey)) {
      addError(errors, base + '.localPathKey', '路径键重复');
    }
    pathKeys.add(template.localPathKey);
    if (!template.entrypoints?.agents || !template.entrypoints?.manifest) {
      addError(errors, base + '.entrypoints', '必须登记 agents 和 manifest');
    } else {
      validateRelativePath(template.entrypoints.agents, base + '.entrypoints.agents', errors);
      validateRelativePath(template.entrypoints.manifest, base + '.entrypoints.manifest', errors);
    }
    if (!['in-repo', 'sidecar', 'none'].includes(template.knowledge?.mode)) {
      addError(errors, base + '.knowledge.mode', '未知知识模式');
    }
    if (!template.knowledge?.root) {
      addError(errors, base + '.knowledge.root', '缺少知识根目录');
    } else {
      validateRelativePath(template.knowledge.root, base + '.knowledge.root', errors);
    }
    if (!template.knowledge?.manifest) {
      addError(errors, base + '.knowledge.manifest', '缺少知识 manifest');
    } else {
      validateRelativePath(template.knowledge.manifest, base + '.knowledge.manifest', errors);
    }
    if (template.knowledge?.root && template.knowledge?.manifest
      && !template.knowledge.manifest.startsWith(template.knowledge.root + '/')) {
      addError(errors, base + '.knowledge.manifest', '知识 manifest 必须位于知识根目录内');
    }
  }

  for (const [index, project] of (registry.projects?.projects ?? []).entries()) {
    const base = 'projects[' + index + ']';
    validateKnownKeys(project, ['id', 'enabled', 'localPathKey', 'entrypoints', 'modules'], base, errors);
    validateKnownKeys(project.entrypoints, ['agents', 'docs'], base + '.entrypoints', errors);
    validateId(project.id, base + '.id', errors);
    if (projectIds.has(project.id)) {
      addError(errors, base + '.id', '项目 ID 重复');
    }
    projectIds.add(project.id);
    if (typeof project.enabled !== 'boolean') {
      addError(errors, base + '.enabled', '必须是布尔值');
    }
    if (typeof project.localPathKey !== 'string' || !project.localPathKey) {
      addError(errors, base + '.localPathKey', '缺少项目路径键');
    } else if (pathKeys.has(project.localPathKey)) {
      addError(errors, base + '.localPathKey', '路径键重复');
    } else {
      pathKeys.add(project.localPathKey);
    }
    if (!project.entrypoints?.agents) {
      addError(errors, base + '.entrypoints.agents', '缺少项目入口');
    } else {
      validateRelativePath(project.entrypoints.agents, base + '.entrypoints.agents', errors);
    }
    if (project.entrypoints?.docs) {
      validateRelativePath(project.entrypoints.docs, base + '.entrypoints.docs', errors);
    }
    if (!Array.isArray(project.modules)) {
      addError(errors, base + '.modules', '必须是数组');
      continue;
    }

    for (const [moduleIndex, module] of project.modules.entries()) {
      const moduleBase = base + '.modules[' + moduleIndex + ']';
      validateKnownKeys(module, [
        'id', 'role', 'localPathKey', 'canonicalRemote', 'subpath', 'templateId'
      ], moduleBase, errors);
      validateId(module.id, moduleBase + '.id', errors);
      if (moduleIds.has(module.id)) {
        addError(errors, moduleBase + '.id', '模块 ID 重复');
      }
      moduleIds.add(module.id);
      if (!VALID_ROLES.has(module.role)) {
        addError(errors, moduleBase + '.role', '未知角色');
      }
      if (!module.localPathKey) {
        addError(errors, moduleBase + '.localPathKey', '缺少模块路径键');
      } else if (pathKeys.has(module.localPathKey)) {
        addError(errors, moduleBase + '.localPathKey', '路径键重复');
      } else {
        pathKeys.add(module.localPathKey);
      }
      validateRemote(module.canonicalRemote, moduleBase + '.canonicalRemote', errors);
      validateSubpath(module.subpath, moduleBase + '.subpath', errors);
      if (project.enabled) {
        registerRemoteOwner(remoteOwners, module.canonicalRemote, {
          kind: 'module',
          id: module.id,
          subpath: module.subpath ?? null
        }, moduleBase + '.canonicalRemote', errors);
      }
      if (module.templateId && !templateIds.has(module.templateId)) {
        addError(errors, moduleBase + '.templateId', '引用不存在的模板 ' + module.templateId);
      } else if (module.templateId) {
        const template = templatesById.get(module.templateId);
        if (template.role !== module.role) {
          addError(errors, moduleBase + '.templateId', '模块角色与模板角色不一致');
        }
        if (project.enabled && !template.enabled) {
          addError(errors, moduleBase + '.templateId', '启用项目不能绑定已禁用模板');
        }
      }
    }
  }

  for (const [key, value] of Object.entries(registry.localPaths ?? {})) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) {
      addError(errors, 'local.paths.' + key, '路径必须是绝对路径字符串');
    }
    if (/(password|token|secret|private[-_]?key|access[-_]?key)/i.test(key)) {
      addError(errors, 'local.paths.' + key, '本机路径文件禁止保存凭据字段');
    }
    if (!pathKeys.has(key) && ![...(registry.projects?.projects ?? [])].some((project) => {
      if (project.localPathKey === key) {
        return true;
      }
      return project.modules?.some((module) => module.localPathKey === key);
    })) {
      warnings.push({ location: 'local.paths.' + key, message: '路径键当前未被注册表引用' });
    }
  }

  return { errors, warnings };
}

function inspectRepository(
  item,
  itemType,
  localPath,
  canonicalRemote,
  entrypoints,
  allowedRemotes = [],
  subpath = null
) {
  const result = {
    type: itemType,
    id: item.id,
    role: item.role,
    path: localPath ?? null,
    status: 'ready',
    errors: [],
    warnings: []
  };

  if (!localPath) {
    result.status = 'missing';
    result.errors.push('没有本机路径');
    return result;
  }
  if (!fs.existsSync(localPath)) {
    result.status = 'missing';
    result.errors.push('本机路径不存在');
    return result;
  }

  const gitRoot = findGitRoot(localPath);
  result.gitRoot = gitRoot;
  if (!gitRoot) {
    result.status = 'conflict';
    result.errors.push('登记路径不是独立 Git 根');
    return result;
  }
  if (subpath) {
    result.subpath = subpath;
    const expectedPath = path.resolve(gitRoot, subpath);
    if (normalizePath(expectedPath) !== normalizePath(localPath)) {
      result.status = 'conflict';
      result.errors.push('模块路径与 Git 根下的 subpath 不一致');
      return result;
    }
  } else if (normalizePath(gitRoot) !== normalizePath(localPath)) {
    result.status = 'conflict';
    result.errors.push('登记路径不是独立 Git 根；仓库内模块必须登记 subpath');
    return result;
  }

  const remote = getGitRemote(gitRoot);
  result.remote = normalizeRemote(remote);
  const acceptedRemotes = [canonicalRemote, ...allowedRemotes].map(normalizeRemote).filter(Boolean);
  if (!result.remote || !acceptedRemotes.includes(result.remote)) {
    result.status = 'conflict';
    result.errors.push('Git remote 与登记身份不一致');
  }

  for (const [name, relativePath] of Object.entries(entrypoints ?? {})) {
    if (relativePath && !fs.existsSync(path.join(localPath, relativePath))) {
      result.warnings.push('缺少入口 ' + name + ': ' + relativePath);
    }
  }

  const dirty = runGit(gitRoot, ['status', '--porcelain']);
  result.dirtyCount = dirty ? dirty.split(/\r?\n/).filter(Boolean).length : 0;
  if (result.dirtyCount > 0) {
    result.warnings.push('工作树存在 ' + result.dirtyCount + ' 个未提交变更');
  }
  result.branch = runGit(gitRoot, ['branch', '--show-current']);
  result.head = runGit(gitRoot, ['rev-parse', 'HEAD']);
  return result;
}

function enabledTemplates(registry) {
  return registry.templates.templates.filter((template) => template.enabled);
}

function enabledProjects(registry) {
  return registry.projects.projects.filter((project) => project.enabled);
}

function pathContains(parentPath, childPath) {
  const parent = normalizePath(parentPath);
  const child = normalizePath(childPath);
  return child === parent || child.startsWith(parent + '/');
}

function boundTemplate(registry, module) {
  if (!module.templateId) {
    return { template: null, templatePath: null };
  }
  const template = enabledTemplates(registry).find((item) => item.id === module.templateId);
  if (!template) {
    throw new Error('项目模块绑定的模板不可用: ' + module.templateId);
  }
  const templatePath = registry.localPaths[template.localPathKey] ?? null;
  const probe = inspectRepository(
    template,
    'template',
    templatePath,
    template.repository.canonicalRemote,
    { ...template.entrypoints, knowledge: template.knowledge?.manifest },
    template.repository.allowedRemotes
  );
  if (probe.errors.length > 0) {
    throw new Error('项目模块绑定的模板身份冲突: '
      + template.id + ' - ' + probe.errors.join('；'));
  }
  return { template, templatePath };
}

function withProjectModule(context, module) {
  const modulePath = context.registry.localPaths[module.localPathKey] ?? null;
  const probe = inspectRepository(
    module,
    'project-module',
    modulePath,
    module.canonicalRemote,
    { agents: 'AGENTS.md' },
    [],
    module.subpath
  );
  if (probe.errors.length > 0) {
    throw new Error('项目模块身份冲突: ' + module.id + ' - ' + probe.errors.join('；'));
  }
  const { template, templatePath } = boundTemplate(context.registry, module);
  return {
    ...context,
    kind: 'project-module',
    gitRoot: probe.gitRoot,
    remote: probe.remote,
    module,
    modulePath,
    template: template ?? null,
    templatePath,
    moduleCandidates: null
  };
}

export function selectProjectModule(context, role = null) {
  if (!context.project || context.module) {
    return context;
  }
  const enabledCandidates = context.project.modules.filter((module) => {
    const modulePath = context.registry.localPaths[module.localPathKey];
    return modulePath && fs.existsSync(modulePath);
  });
  const roleCandidates = role
    ? enabledCandidates.filter((module) => module.role === role)
    : enabledCandidates;
  const candidates = role ? roleCandidates : enabledCandidates;
  if (candidates.length === 1) {
    return withProjectModule(context, candidates[0]);
  }
  return {
    ...context,
    moduleCandidates: (candidates.length > 0 ? candidates : enabledCandidates).map((module) => ({
      id: module.id,
      role: module.role,
      path: context.registry.localPaths[module.localPathKey] ?? null,
      templateId: module.templateId ?? null
    }))
  };
}

export function resolveContext(options = {}) {
  const registry = options.registry ?? loadRegistry(options.root);
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const gitRoot = findGitRoot(cwd);
  const remote = gitRoot ? normalizeRemote(getGitRemote(gitRoot)) : '';
  const pathIdentity = gitRoot ? normalizePath(gitRoot) : normalizePath(cwd);
  const matches = [];
  const projectMatches = [];
  const identityConflicts = [];

  for (const template of enabledTemplates(registry)) {
    const localPath = registry.localPaths[template.localPathKey];
    const allowedRemotes = [
      template.repository.canonicalRemote,
      ...template.repository.allowedRemotes
    ].map(normalizeRemote);
    const remoteMatch = remote && allowedRemotes.includes(remote);
    const pathMatch = localPath && pathIdentity === normalizePath(localPath);
    if (pathMatch && !remoteMatch) {
      identityConflicts.push(template.id);
    } else if (pathMatch && remoteMatch) {
      matches.push({ kind: 'template', template, localPath });
    }
  }

  for (const project of enabledProjects(registry)) {
    const projectPath = registry.localPaths[project.localPathKey];
    const projectPathMatch = projectPath && pathContains(projectPath, cwd);
    const projectRemoteMatch = remote && project.modules.some((module) => (
      remote === normalizeRemote(module.canonicalRemote)
    ));
    if (projectPathMatch && !projectRemoteMatch) {
      identityConflicts.push(project.id);
    } else if (projectPathMatch && projectRemoteMatch) {
      projectMatches.push({ kind: 'project', project, localPath: projectPath });
    }
    for (const module of project.modules) {
      const localPath = registry.localPaths[module.localPathKey];
      const remoteMatch = remote && remote === normalizeRemote(module.canonicalRemote);
      const pathMatch = localPath && (
        module.subpath
          ? pathContains(localPath, cwd)
          : pathIdentity === normalizePath(localPath)
      );
      const identityMatch = remoteMatch && pathMatch;
      if (pathMatch && !remoteMatch) {
        identityConflicts.push(module.id);
      }
      if (identityMatch) {
        matches.push({ kind: 'project-module', project, module, localPath });
      }
    }
  }

  if (!matches.some((match) => match.kind === 'project-module')) {
    matches.push(...projectMatches);
  }

  if (options.projectId) {
    const explicitProject = enabledProjects(registry).find((project) => project.id === options.projectId);
    if (!explicitProject) {
      throw new Error('未找到项目: ' + options.projectId);
    }
    const projectPath = registry.localPaths[explicitProject.localPathKey] ?? null;
    if (!projectPath || !fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) {
      throw new Error('项目本机路径不可访问: ' + explicitProject.id);
    }
    const discoveredGitRoot = findGitRoot(projectPath);
    const projectGitRoot = discoveredGitRoot
      && normalizePath(discoveredGitRoot) === normalizePath(projectPath)
      ? discoveredGitRoot
      : null;
    return {
      kind: 'project',
      cwd: projectPath,
      gitRoot: projectGitRoot,
      remote: projectGitRoot ? normalizeRemote(getGitRemote(projectGitRoot)) : '',
      project: explicitProject,
      projectPath,
      registry
    };
  }

  if (options.templateId) {
    const explicitTemplate = enabledTemplates(registry).find((template) => template.id === options.templateId);
    if (!explicitTemplate) {
      throw new Error('未找到模板: ' + options.templateId);
    }
    const templatePath = registry.localPaths[explicitTemplate.localPathKey] ?? null;
    const probe = inspectRepository(
      explicitTemplate,
      'template',
      templatePath,
      explicitTemplate.repository.canonicalRemote,
      { ...explicitTemplate.entrypoints, knowledge: explicitTemplate.knowledge?.manifest },
      explicitTemplate.repository.allowedRemotes
    );
    if (probe.errors.length > 0) {
      throw new Error('模板身份冲突: ' + explicitTemplate.id + ' - ' + probe.errors.join('；'));
    }
    return {
      kind: 'template',
      cwd: templatePath,
      gitRoot: probe.gitRoot,
      remote: probe.remote,
      template: explicitTemplate,
      templatePath,
      registry
    };
  }

  if (identityConflicts.length > 0) {
    throw new Error('登记路径的 Git remote 与身份冲突: ' + identityConflicts.join(', '));
  }

  if (matches.length > 1) {
    throw new Error('项目或模板身份发生多重匹配: ' + matches.map((item) => {
      return item.module?.id ?? item.template?.id ?? item.project?.id;
    }).join(', '));
  }

  if (matches.length === 1) {
    const match = matches[0];
    if (match.kind === 'project-module') {
      return withProjectModule({
        kind: 'project',
        cwd,
        gitRoot,
        remote,
        project: match.project,
        projectPath: registry.localPaths[match.project.localPathKey] ?? null,
        registry
      }, match.module);
    }
    if (match.kind === 'project') {
      return {
        kind: match.kind,
        cwd,
        gitRoot,
        remote,
        project: match.project,
        projectPath: match.localPath,
        registry
      };
    }
    return {
      kind: match.kind,
      cwd,
      gitRoot,
      remote,
      template: match.template,
      templatePath: match.localPath,
      registry
    };
  }

  return {
    kind: 'transient',
    cwd,
    gitRoot,
    remote,
    registry
  };
}

export function publicContext(context) {
  const result = {
    kind: context.kind,
    cwd: context.cwd,
    gitRoot: context.gitRoot,
    remote: context.remote,
    branch: context.gitRoot ? runGit(context.gitRoot, ['branch', '--show-current']) : null,
    head: context.gitRoot ? runGit(context.gitRoot, ['rev-parse', 'HEAD']) : null
  };
  if (context.project) {
    result.project = {
      id: context.project.id,
      path: context.projectPath,
      entrypoints: context.project.entrypoints
    };
  }
  if (context.module) {
    result.module = {
      id: context.module.id,
      role: context.module.role,
      path: context.modulePath,
      subpath: context.module.subpath ?? null,
      templateId: context.module.templateId ?? null
    };
  }
  if (Array.isArray(context.moduleCandidates) && context.moduleCandidates.length > 0) {
    result.moduleCandidates = context.moduleCandidates;
  }
  if (context.template) {
    result.template = {
      id: context.template.id,
      role: context.template.role,
      path: context.templatePath,
      entrypoints: context.template.entrypoints,
      knowledge: context.template.knowledge
    };
  }
  return result;
}
