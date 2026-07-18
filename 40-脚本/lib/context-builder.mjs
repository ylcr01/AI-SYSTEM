import fs from 'node:fs';
import path from 'node:path';
import {
  classifyAlphaLiteTask,
  loadAlphaLitePolicy
} from './alpha-lite-policy.mjs';
import { selectAlphaLiteContext } from './alpha-lite-governance.mjs';
import { resolveAuthorityBaseline } from './authority-baseline.mjs';
import { validateManifestRoutes } from './check-plan.mjs';
import { publicContext, resolveContext, SYSTEM_ROOT, VALID_ROLES } from './registry.mjs';
import { inferRoleFromContext, selectSkills } from './routing.mjs';

const ALPHA_LITE_POLICY_PATH = path.join(SYSTEM_ROOT, '10-注册表', 'alpha-lite-policy.json');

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
  const projectAgents = existingFile(context.projectPath, context.project?.entrypoints?.agents);
  const moduleAgents = existingFile(context.modulePath ?? context.gitRoot, 'AGENTS.md');
  const templateAgents = existingFile(context.templatePath, context.template?.entrypoints?.agents);
  const projectKnowledge = routedKnowledgeFiles(
    context.modulePath ?? context.gitRoot,
    '.ai/manifest.json',
    '.ai',
    options.intent
  );
  const templateKnowledge = routedKnowledgeFiles(
    context.templatePath,
    context.template?.knowledge?.manifest,
    context.template?.knowledge?.root,
    options.intent
  );
  const contextCandidates = [
    projectAgents && { kind: 'project-rule', reference: projectAgents },
    moduleAgents && {
      kind: path.resolve(moduleAgents) === path.resolve(context.gitRoot, 'AGENTS.md')
        ? 'root-agents'
        : 'project-rule',
      reference: moduleAgents
    },
    templateAgents && { kind: 'template-rule', reference: templateAgents, relevant: true },
    authorityBaseline?.path && { kind: 'project-rule', reference: authorityBaseline.path },
    ...projectKnowledge.map((reference) => ({
      kind: 'project-fact',
      reference,
      relevant: true
    })),
    ...templateKnowledge.map((reference) => ({
      kind: 'template-fact',
      reference,
      relevant: true
    })),
    ...skills.map((skill) => ({
      kind: 'skill',
      reference: path.join(SYSTEM_ROOT, skill.path),
      skillId: skill.name,
      skillCategory: skill.name === 'knowledge' ? 'knowledge-governance' : '',
      matched: true
    }))
  ].filter(Boolean);
  const contextSelection = selectAlphaLiteContext({
    candidates: contextCandidates,
    knowledgeOperation: options.knowledgeOperation ?? 'none',
    currentFingerprint: options.currentFingerprint,
    previousFingerprint: options.previousFingerprint,
    confidence: 'actual'
  });
  const selectedSkillIds = new Set(contextSelection.selectedSkills);
  const selectedSkills = skills.filter((skill) => selectedSkillIds.has(skill.name));
  const filesToRead = contextSelection.include
    .filter((item) => item.kind !== 'skill')
    .map((item) => item.reference)
    .filter((filePath) => fs.existsSync(filePath));
  const alphaLitePolicy = loadAlphaLitePolicy(ALPHA_LITE_POLICY_PATH);
  const classification = classifyAlphaLiteTask(options.alphaLiteInput ?? {
    writeTask: false,
    repositoryFactsRequired: true
  }, alphaLitePolicy);

  return {
    context: publicContext(context),
    intent: options.intent ?? '',
    role,
    authorityBaseline,
    skills: selectedSkills.map((skill) => ({
      ...skill,
      absolutePath: path.join(SYSTEM_ROOT, skill.path)
    })),
    filesToRead: [...new Set(filesToRead)],
    alphaLite: {
      policyId: alphaLitePolicy.policyId,
      mode: alphaLitePolicy.mode,
      classification,
      contextSelection
    },
    next: [
      '读取 filesToRead 中存在的入口',
      '检查目标代码、直接调用方、配置和测试',
      '只读取 20-能力模块 中本次实际需要的 Skill',
      '制定最小修改和验证方案'
    ]
  };
}
