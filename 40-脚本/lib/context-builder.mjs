import fs from 'node:fs';
import path from 'node:path';
import { publicContext, resolveContext, SYSTEM_ROOT } from './registry.mjs';
import { inferRoleFromContext, selectSkills } from './routing.mjs';

function existingFile(base, relativePath) {
  if (!base || !relativePath) {
    return null;
  }
  const candidate = path.join(base, relativePath);
  return fs.existsSync(candidate) ? candidate : null;
}

function routedKnowledgeFiles(base, manifestRelativePath, intent) {
  const manifestPath = existingFile(base, manifestRelativePath);
  if (!manifestPath) {
    return [];
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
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
      const filePath = existingFile(base, relativePath);
      if (filePath) {
        selected.push(filePath);
      }
    }
  }
  return selected;
}

export function buildContext(options = {}) {
  const context = resolveContext({
    cwd: options.cwd,
    projectId: options.project,
    templateId: options.template
  });
  const role = inferRoleFromContext(context);
  const skills = selectSkills({
    intent: String(options.intent ?? ''),
    role,
    crossRepository: Boolean(options.cross)
  });
  const filesToRead = [
    existingFile(context.projectPath, context.project?.entrypoints?.agents),
    existingFile(context.modulePath ?? context.gitRoot, 'AGENTS.md'),
    existingFile(context.templatePath, context.template?.entrypoints?.agents),
    ...routedKnowledgeFiles(context.modulePath ?? context.gitRoot, '.ai/manifest.json', options.intent),
    ...routedKnowledgeFiles(
      context.templatePath,
      context.template?.knowledge?.manifest,
      options.intent
    )
  ].filter(Boolean);

  return {
    context: publicContext(context),
    intent: options.intent ?? '',
    role,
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
