import fs from 'node:fs';
import path from 'node:path';
import {
  publicContext,
  resolveContext,
  selectProjectModule,
  SYSTEM_ROOT
} from './registry.mjs';

const ROLE_SKILLS = {
  web: 'develop-web',
  app: 'develop-app',
  server: 'develop-server'
};

const INTENT_SKILLS = [
  { name: 'clarify-requirements', pattern: /需求|澄清|确认范围|验收标准|requirement/i },
  { name: 'design-ui', pattern: /界面|交互|页面|表单|表格|弹窗|\bui\b|\bux\b/i },
  { name: 'integrate-systems', pattern: /联调|集成|接口契约|跨仓|对接|integration/i },
  { name: 'operate-environments', pattern: /环境|部署|发布|运行服务|日志|运维|deploy|runtime/i },
  { name: 'curate-knowledge', pattern: /经验|知识|提炼|晋升|归档|去重|knowledge/i }
];

function pathContains(parentPath, childPath) {
  const relative = path.relative(parentPath, childPath);
  return relative === ''
    || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

export function existingFile(base, relativePath, allowedRoot = base) {
  if (!base || !relativePath || typeof relativePath !== 'string') {
    return null;
  }
  const root = path.resolve(allowedRoot ?? base);
  const candidate = path.resolve(base, relativePath);
  if (!pathContains(root, candidate)
    || !fs.existsSync(candidate)
    || !fs.statSync(candidate).isFile()) {
    return null;
  }
  const realRoot = fs.realpathSync.native(root);
  const realCandidate = fs.realpathSync.native(candidate);
  return pathContains(realRoot, realCandidate) ? realCandidate : null;
}

function addFile(files, filePath) {
  if (filePath && !files.includes(filePath)) {
    files.push(filePath);
  }
}

function inferRole(context, intent) {
  const registered = context.module?.role ?? context.template?.role ?? null;
  if (registered) {
    return registered;
  }
  if (/后端|服务端|java|spring|接口实现/i.test(intent)) {
    return 'server';
  }
  if (/小程序|移动端|uni-?app|app/i.test(intent)) {
    return 'app';
  }
  if (/前端|网页|页面|vue|react|web/i.test(intent)) {
    return 'web';
  }
  return null;
}

function selectSkills(role, intent) {
  const intentNames = [];
  for (const route of INTENT_SKILLS) {
    if (route.pattern.test(intent)) {
      intentNames.push(route.name);
    }
  }
  const roleSkill = ROLE_SKILLS[role] ?? null;
  const implementationIntent = /实现|开发|修改|修复|重构|排障|编码|bug|联调|对接/i.test(intent);
  const names = implementationIntent && roleSkill
    ? [roleSkill, ...intentNames]
    : intentNames.length > 0
      ? intentNames
      : roleSkill
        ? [roleSkill]
        : [];
  const uniqueNames = [...new Set(names)];
  if (implementationIntent && roleSkill && !uniqueNames.includes(roleSkill)) {
    uniqueNames.unshift(roleSkill);
  }
  return uniqueNames.slice(0, 2).map((name) => ({
    name,
    path: path.join(SYSTEM_ROOT, '20-能力模块', name, 'SKILL.md')
  })).filter((item) => fs.existsSync(item.path));
}

function routedFiles(base, manifestPath, intent) {
  if (!base || !manifestPath || !fs.existsSync(manifestPath)) {
    return [];
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(manifest.routes)) {
    return [];
  }
  const normalizedIntent = intent.toLowerCase();
  const results = [];
  for (const route of manifest.routes) {
    const matched = Array.isArray(route?.keywords)
      && route.keywords.some((keyword) => (
        typeof keyword === 'string' && normalizedIntent.includes(keyword.toLowerCase())
      ));
    if (!matched || !Array.isArray(route.read)) {
      continue;
    }
    for (const relativePath of route.read) {
      addFile(results, existingFile(base, relativePath));
    }
  }
  return results;
}

function contextFiles(context, skills, intent) {
  const projectFacts = [];
  const templateFacts = [];
  const projectBase = context.projectPath ?? context.modulePath ?? null;
  const moduleBase = context.modulePath ?? null;

  addFile(projectFacts, existingFile(projectBase, context.project?.entrypoints?.agents));
  addFile(projectFacts, existingFile(moduleBase, 'AGENTS.md'));
  const moduleManifest = existingFile(moduleBase, '.ai/manifest.json');
  addFile(projectFacts, moduleManifest);
  for (const filePath of routedFiles(moduleBase, moduleManifest, intent).slice(0, 2)) {
    addFile(projectFacts, filePath);
  }
  addFile(projectFacts, existingFile(projectBase, context.project?.entrypoints?.docs));

  addFile(templateFacts, existingFile(
    context.templatePath,
    context.template?.entrypoints?.agents
  ));
  const templateManifest = existingFile(
    context.templatePath,
    context.template?.knowledge?.manifest
  );
  addFile(templateFacts, templateManifest);
  for (const filePath of routedFiles(context.templatePath, templateManifest, intent).slice(0, 2)) {
    addFile(templateFacts, filePath);
  }
  addFile(templateFacts, existingFile(
    context.templatePath,
    context.template?.entrypoints?.manifest
  ));

  if (context.gitRoot && path.resolve(context.gitRoot) === path.resolve(SYSTEM_ROOT)) {
    addFile(projectFacts, path.join(SYSTEM_ROOT, 'AGENTS.md'));
  }
  if (projectFacts.length === 0 && templateFacts.length === 0) {
    addFile(projectFacts, existingFile(context.gitRoot ?? context.cwd, 'AGENTS.md'));
  }
  const maximumFacts = Math.max(0, 10 - skills.length);
  const prioritizedFacts = [
    ...projectFacts.slice(0, 3),
    ...templateFacts.slice(0, 2),
    ...projectFacts.slice(3, 5),
    ...templateFacts.slice(2, 3),
    ...projectFacts.slice(5),
    ...templateFacts.slice(3)
  ];
  return prioritizedFacts.slice(0, maximumFacts)
    .concat(skills.map((skill) => skill.path));
}

function relevantExperience(context, intent, stateRoot) {
  const projectId = context.project?.id ?? null;
  if (!projectId || !/^[a-z0-9][a-z0-9-]*$/.test(projectId) || !intent) {
    return [];
  }
  const root = path.resolve(stateRoot ?? path.join(SYSTEM_ROOT, '80-运行记录'));
  const filePath = path.join(root, '项目候选', projectId + '.jsonl');
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const normalizedIntent = intent.toLowerCase();
  return fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
    .filter(Boolean)
    .slice(-100)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    })
    .filter((candidate) => candidate.status === 'candidate'
      && candidate.scope === 'project'
      && candidate.projectId === projectId
      && Array.isArray(candidate.keywords)
      && candidate.keywords.some((keyword) => (
        typeof keyword === 'string' && normalizedIntent.includes(keyword.toLowerCase())
      )))
    .slice(-2)
    .reverse()
    .map((candidate) => ({
      sourceTaskId: candidate.sourceTaskId,
      summary: candidate.summary,
      rootCause: candidate.rootCause,
      keywords: candidate.keywords,
      verification: candidate.verification ?? []
    }));
}

export function buildContext(options = {}) {
  const intent = String(options.intent ?? '').trim();
  let context = resolveContext({
    cwd: options.cwd,
    projectId: options.project,
    templateId: options.template,
    registry: options.registry
  });
  let role = inferRole(context, intent);
  context = selectProjectModule(context, role);
  role = inferRole(context, intent);
  const skills = selectSkills(role, intent);
  const filesToRead = contextFiles(context, skills, intent);
  const experienceCandidates = relevantExperience(context, intent, options.stateRoot);
  return {
    context: publicContext(context),
    intent,
    role,
    skills,
    experienceCandidates,
    filesToRead,
    next: [
      '按顺序读取 filesToRead 中存在的入口',
      '只读取目标代码、直接配置和相关验证',
      '项目事实与模板或经验冲突时，以项目事实为准',
      experienceCandidates.length > 0
        ? '项目候选只能作为排查提示，使用前必须由当前代码和验证重新确认'
        : null
    ].filter(Boolean)
  };
}
