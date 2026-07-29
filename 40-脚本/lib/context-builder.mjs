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
  { name: 'operate-environments', pattern: /环境|部署|发布|运行服务|日志|运维|容器|网关|反向代理|docker|nginx|deploy|runtime/i },
  { name: 'curate-knowledge', pattern: /经验|知识|提炼|晋升|归档|去重|knowledge/i }
];

function pathContains(parentPath, childPath) {
  const relative = path.relative(parentPath, childPath);
  return relative === ''
    || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function realDirectory(value) {
  const resolved = path.resolve(value);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error('目标路径不可访问，不能建立上下文: ' + resolved);
  }
  return fs.realpathSync.native(resolved);
}

function resolvedTargetPath(context) {
  return context.modulePath
    ?? context.projectPath
    ?? context.templatePath
    ?? context.gitRoot
    ?? context.cwd;
}

function assertExecutionTarget(context, requestedCwd) {
  const requestedPath = realDirectory(requestedCwd ?? context.cwd);
  const targetPath = realDirectory(resolvedTargetPath(context));
  const identityPath = realDirectory(
    context.projectPath ?? context.templatePath ?? context.gitRoot ?? context.cwd
  );
  if (!pathContains(identityPath, requestedPath)) {
    throw new Error('目标路径与上下文解析结果不一致: 请求 ' + requestedPath
      + '，解析身份范围 ' + identityPath);
  }
  return { requestedPath, targetPath, identityPath };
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

function routedFiles(base, manifestPath, intent, { specificFirst = false } = {}) {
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
  const matchedRoutes = manifest.routes.map((route, index) => {
    if (!Array.isArray(route?.keywords) || !Array.isArray(route.read)) {
      return null;
    }
    const matchedKeywordLengths = route.keywords
      .filter((keyword) => typeof keyword === 'string' && keyword.trim())
      .map((keyword) => keyword.trim())
      .filter((keyword) => normalizedIntent.includes(keyword.toLowerCase()))
      .map((keyword) => keyword.length);
    if (matchedKeywordLengths.length === 0) {
      return null;
    }
    return {
      route,
      index,
      longestKeyword: Math.max(...matchedKeywordLengths),
      matchedKeywords: matchedKeywordLengths.length,
      totalKeywordLength: matchedKeywordLengths.reduce((sum, length) => sum + length, 0)
    };
  }).filter(Boolean);
  if (specificFirst) {
    matchedRoutes.sort((left, right) => (
      right.longestKeyword - left.longestKeyword
      || right.matchedKeywords - left.matchedKeywords
      || right.totalKeywordLength - left.totalKeywordLength
      || left.index - right.index
    ));
  }
  const results = [];
  for (const { route } of matchedRoutes) {
    for (const relativePath of route.read) {
      addFile(results, existingFile(base, relativePath));
    }
  }
  return results;
}

function skillSampleFiles(skills, intent) {
  const results = [];
  for (const skill of skills) {
    const sampleRoot = path.join(path.dirname(skill.path), '样板');
    const manifestPath = path.join(sampleRoot, '索引.json');
    for (const filePath of routedFiles(sampleRoot, manifestPath, intent).slice(0, 2)) {
      addFile(results, filePath);
    }
  }
  return results.slice(0, 2);
}

function universalKnowledgeFiles(intent) {
  const knowledgeRoot = path.join(SYSTEM_ROOT, '30-知识库');
  return routedFiles(
    knowledgeRoot,
    path.join(knowledgeRoot, '索引.json'),
    intent,
    { specificFirst: true }
  ).slice(0, 1);
}

function contextFiles(context, skills, intent) {
  const projectFacts = [];
  const templateFacts = [];
  const projectBase = context.projectPath ?? context.modulePath ?? null;
  const moduleBase = context.modulePath ?? null;

  addFile(projectFacts, existingFile(projectBase, context.project?.entrypoints?.agents));
  const projectManifest = existingFile(projectBase, '.ai/manifest.json');
  addFile(projectFacts, projectManifest);
  addFile(projectFacts, existingFile(moduleBase, 'AGENTS.md'));
  const moduleManifest = existingFile(moduleBase, '.ai/manifest.json');
  addFile(projectFacts, moduleManifest);
  for (const filePath of routedFiles(moduleBase, moduleManifest, intent).slice(0, 2)) {
    addFile(projectFacts, filePath);
  }
  for (const filePath of routedFiles(projectBase, projectManifest, intent).slice(0, 2)) {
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
  const sampleFiles = skillSampleFiles(skills, intent);
  const universalFiles = universalKnowledgeFiles(intent);
  const maximumFacts = Math.max(0, 10 - skills.length);
  const prioritizedFacts = [
    ...projectFacts.slice(0, 3),
    ...templateFacts.slice(0, 2),
    ...projectFacts.slice(3, 5),
    ...templateFacts.slice(2, 3),
    ...projectFacts.slice(5),
    ...templateFacts.slice(3)
  ];
  const files = prioritizedFacts.slice(0, maximumFacts)
    .concat(skills.map((skill) => skill.path));
  for (const filePath of [...sampleFiles, ...universalFiles]) {
    if (files.length >= 10) {
      break;
    }
    addFile(files, filePath);
  }
  return files;
}

function relevantExperiences(context, intent) {
  const projectId = context.project?.id ?? null;
  if (!projectId || !/^[a-z0-9][a-z0-9-]*$/.test(projectId) || !intent) {
    return [];
  }
  const projectRoot = context.projectPath ?? null;
  const experienceRoot = projectRoot ? path.join(projectRoot, '.ai', '30-经验') : null;
  const roots = experienceRoot
    ? [
      experienceRoot,
      path.join(experienceRoot, '10-候选'),
      path.join(experienceRoot, '20-已验证')
    ].filter((root) => fs.existsSync(root) && fs.statSync(root).isDirectory())
    : [];
  if (roots.length === 0) {
    return [];
  }
  const normalizedIntent = intent.toLowerCase();
  return roots.flatMap((root) => fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => ({
      name: entry.name,
      filePath: existingFile(root, entry.name, root)
    })))
    .filter((item) => item.filePath)
    .sort((left, right) => left.name.localeCompare(right.name))
    .slice(-100)
    .flatMap((item) => {
      try {
        return [JSON.parse(fs.readFileSync(item.filePath, 'utf8'))];
      } catch {
        return [];
      }
    })
    .filter((experience) => experience.scope === 'project'
      && experience.projectId === projectId
      && Array.isArray(experience.triggers?.keywords ?? experience.keywords)
      && (experience.triggers?.keywords ?? experience.keywords).some((keyword) => (
        typeof keyword === 'string' && normalizedIntent.includes(keyword.toLowerCase())
      )))
    .slice(-2)
    .reverse()
    .map((experience) => {
      const legacyVerification = Array.isArray(experience.verification)
        ? experience.verification
        : [];
      return {
        sourceTaskId: experience.evidence?.sourceTaskId ?? experience.sourceTaskId,
        title: experience.title ?? experience.summary,
        trigger: experience.triggers?.description ?? null,
        rootCause: experience.rootCause,
        actions: experience.actions ?? null,
        verification: experience.verification ?? { checks: legacyVerification },
        boundaries: experience.boundaries ?? null,
        keywords: experience.triggers?.keywords ?? experience.keywords
      };
    });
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
  const executionTarget = assertExecutionTarget(context, options.cwd);
  const skills = selectSkills(role, intent);
  const filesToRead = contextFiles(context, skills, intent);
  const experiences = relevantExperiences(context, intent);
  const universalExperienceRoot = path.join(SYSTEM_ROOT, '30-知识库', '10-通用经验');
  const hasUniversalExperience = filesToRead.some((filePath) => (
    pathContains(universalExperienceRoot, filePath)
  ));
  return {
    context: publicContext(context),
    executionTarget,
    intent,
    role,
    skills,
    experiences,
    filesToRead,
    next: [
      '按顺序读取 filesToRead 中存在的入口',
      '只读取目标代码、直接配置和相关验证',
      '项目事实与整项目底座或经验冲突时，以项目事实为准',
      experiences.length > 0 || hasUniversalExperience
        ? '经验用于辅助判断，使用前必须核对当前代码、业务边界并重新验证；存在冲突时先向用户确认'
        : null
    ].filter(Boolean)
  };
}
