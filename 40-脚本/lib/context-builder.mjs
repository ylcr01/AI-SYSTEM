import fs from 'node:fs';
import path from 'node:path';
import { resolveAuthorityBaseline } from './authority-baseline.mjs';
import { validateManifestRoutes } from './check-plan.mjs';
import { publicContext, resolveContext, SYSTEM_ROOT, VALID_ROLES } from './registry.mjs';
import { inferRoleFromContext, selectSkills } from './routing.mjs';

function pathContains(parentPath, childPath) {
  const relative = path.relative(parentPath, childPath);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

export function existingFile(base, relativePath, allowedRoot = null) {
  if (!base || !relativePath) {
    return null;
  }
  if (typeof relativePath !== 'string' || (allowedRoot !== null && typeof allowedRoot !== 'string')) {
    throw new Error('仓库入口路径必须是字符串');
  }
  if (path.isAbsolute(relativePath)) {
    throw new Error('仓库入口必须使用相对路径: ' + relativePath);
  }
  const root = path.resolve(base);
  const boundary = allowedRoot ? path.resolve(root, allowedRoot) : root;
  const candidate = path.resolve(root, relativePath);
  if (!pathContains(root, boundary) || !pathContains(boundary, candidate)) {
    throw new Error('仓库入口路径越界: ' + relativePath);
  }
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    return null;
  }
  const realRoot = fs.realpathSync(root);
  const realBoundary = fs.existsSync(boundary) ? fs.realpathSync(boundary) : boundary;
  const realCandidate = fs.realpathSync(candidate);
  if (!pathContains(realRoot, realBoundary) || !pathContains(realBoundary, realCandidate)) {
    throw new Error('仓库入口符号链接越界: ' + relativePath);
  }
  return candidate;
}

function routedKnowledgeFiles(base, manifestRelativePath, knowledgeRoot, intent) {
  const manifestPath = existingFile(base, manifestRelativePath, knowledgeRoot);
  if (!manifestPath) {
    return [];
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const routeIssues = validateManifestRoutes(manifest);
  if (routeIssues.length > 0) {
    throw new Error('manifest 路由配置无效: ' + routeIssues.map((issue) => {
      return issue.location + ' ' + issue.message;
    }).join('；'));
  }
  const normalizedIntent = String(intent ?? '').toLowerCase();
  const selected = [manifestPath];
  for (const route of manifest.routes ?? []) {
    const matched = (route.keywords ?? []).some((keyword) => {
      return normalizedIntent.includes(String(keyword).toLowerCase());
    });
    if (!matched) {
      continue;
    }
    for (const relativePath of route.read ?? []) {
      const filePath = existingFile(base, relativePath, knowledgeRoot);
      if (filePath) {
        selected.push(filePath);
      }
    }
  }
  return selected;
}

export function inferLocalRole(base) {
  const manifestPath = existingFile(base, '.ai/manifest.json', '.ai');
  if (!manifestPath) {
    return null;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  return VALID_ROLES.has(manifest.role) ? manifest.role : null;
}

export function buildContext(options = {}) {
  const context = resolveContext({
    cwd: options.cwd,
    projectId: options.project,
    templateId: options.template
  });
  const role = inferRoleFromContext(context) ?? inferLocalRole(context.modulePath ?? context.gitRoot);
  const skills = selectSkills({
    intent: String(options.intent ?? ''),
    role,
    crossRepository: Boolean(options.cross)
  });
  const authorityBaseline = resolveAuthorityBaseline({
    gitRoot: context.gitRoot,
    systemArea: options.systemArea,
    authorityChange: options.authorityChange
  });
  const filesToRead = [
    existingFile(context.projectPath, context.project?.entrypoints?.agents),
    existingFile(context.modulePath ?? context.gitRoot, 'AGENTS.md'),
    existingFile(context.templatePath, context.template?.entrypoints?.agents),
    authorityBaseline?.path,
    ...routedKnowledgeFiles(
      context.modulePath ?? context.gitRoot,
      '.ai/manifest.json',
      '.ai',
      options.intent
    ),
    ...routedKnowledgeFiles(
      context.templatePath,
      context.template?.knowledge?.manifest,
      context.template?.knowledge?.root,
      options.intent
    )
  ].filter(Boolean);

  return {
    context: publicContext(context),
    intent: options.intent ?? '',
    role,
    authorityBaseline,
    skills: skills.map((skill) => ({
      ...skill,
      absolutePath: path.join(SYSTEM_ROOT, skill.path)
    })),
    filesToRead: [...new Set(filesToRead)],
    next: [
      '读取 filesToRead 中存在的入口',
      '检查目标代码、直接调用方、配置和测试',
      '只读取 20-能力模块 中本次实际需要的 Skill',
      '制定最小修改和验证方案'
    ]
  };
}
