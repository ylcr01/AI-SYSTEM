import fs from 'node:fs';
import path from 'node:path';
import { existingFile } from './lib/context-builder.mjs';
import { validateManifestChecks, validateManifestRoutes } from './lib/check-plan.mjs';
import { loadRegistry, probeRegistry, SYSTEM_ROOT, validateRegistry } from './lib/registry.mjs';

const errors = [];
const warnings = [];

function error(location, message) {
  errors.push({ location, message });
}

function warning(location, message) {
  warnings.push({ location, message });
}

function pathContains(parentPath, childPath) {
  const relative = path.relative(parentPath, childPath);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function safeDirectory(base, relativePath, allowedRoot) {
  if (!relativePath || path.isAbsolute(relativePath)) {
    return null;
  }
  const root = path.resolve(base);
  const boundary = path.resolve(root, allowedRoot);
  const candidate = path.resolve(root, relativePath);
  if (!pathContains(root, boundary) || !pathContains(boundary, candidate)) {
    return null;
  }
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
    return null;
  }
  const realRoot = fs.realpathSync(root);
  const realBoundary = fs.realpathSync(boundary);
  const realCandidate = fs.realpathSync(candidate);
  return pathContains(realRoot, realBoundary) && pathContains(realBoundary, realCandidate)
    ? candidate
    : null;
}

function walk(root, options = {}) {
  const results = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.git') {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    return null;
  }
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^([a-z_]+):\s*(.*)$/);
    if (field) {
      fields[field[1]] = field[2].replace(/^"|"$/g, '');
    }
  }
  return fields;
}

function checkSkills() {
  const skillsRoot = path.join(SYSTEM_ROOT, '20-能力模块');
  if (!fs.existsSync(skillsRoot)) {
    error('20-能力模块', '缺少能力模块目录');
    return 0;
  }
  const directories = fs.readdirSync(skillsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  for (const directory of directories) {
    const skillRoot = path.join(skillsRoot, directory.name);
    const skillFile = path.join(skillRoot, 'SKILL.md');
    const openaiFile = path.join(skillRoot, 'agents', 'openai.yaml');
    if (!fs.existsSync(skillFile)) {
      error('20-能力模块/' + directory.name, '缺少 SKILL.md');
      continue;
    }
    const content = fs.readFileSync(skillFile, 'utf8');
    const frontmatter = parseFrontmatter(content);
    if (!frontmatter) {
      error('20-能力模块/' + directory.name, '缺少 YAML frontmatter');
      continue;
    }
    const keys = Object.keys(frontmatter).sort();
    if (keys.join(',') !== 'description,name') {
      error('20-能力模块/' + directory.name, 'frontmatter 只能包含 name 和 description');
    }
    if (frontmatter.name !== directory.name) {
      error('20-能力模块/' + directory.name, 'name 必须与目录一致');
    }
    if (!frontmatter.description || frontmatter.description.includes('TODO')) {
      error('20-能力模块/' + directory.name, 'description 不完整');
    }
    if (content.split(/\r?\n/).length > 500) {
      error('20-能力模块/' + directory.name, 'SKILL.md 超过 500 行');
    }
    if (content.includes('TODO')) {
      error('20-能力模块/' + directory.name, '仍包含 TODO');
    }
    if (!fs.existsSync(openaiFile)) {
      error('20-能力模块/' + directory.name, '缺少 agents/openai.yaml');
    } else {
      const openai = fs.readFileSync(openaiFile, 'utf8');
      if (!openai.includes('$' + directory.name)) {
        error('20-能力模块/' + directory.name, 'default_prompt 未显式引用 Skill');
      }
    }
  }
  return directories.length;
}

function checkRequiredFiles() {
  const required = [
    'AGENTS.md',
    'README.md',
    'package.json',
    '10-注册表/templates.json',
    '10-注册表/projects.json',
    '10-注册表/schemas/templates.schema.json',
    '10-注册表/schemas/projects.schema.json',
    '40-脚本/validate-registry.mjs',
    '40-脚本/manage-registry.mjs',
    '40-脚本/resolve-context.mjs',
    '40-脚本/build-context.mjs',
    '40-脚本/task-lifecycle.mjs',
    '40-脚本/manage-evolution.mjs',
    '40-脚本/run-checks.mjs',
    '40-脚本/lib/check-plan.mjs',
    '40-脚本/lib/decision-gate.mjs',
    '40-脚本/lib/knowledge-gate.mjs',
    '40-脚本/maintain-knowledge.mjs',
    '40-脚本/record-outcome.mjs',
    '40-脚本/evaluate-system.mjs',
    '40-脚本/lib/task-observability.mjs',
    '40-脚本/collect-task-observability.mjs',
    '40-脚本/task-observer-hook.mjs',
    '40-脚本/install-task-observer.mjs',
    '50-检查规则/55-服务端模板基线检查.md',
    '50-检查规则/75-移动端模板基线检查.md',
    '50-检查规则/80-运维模板安全检查.md',
    '70-文档/10-架构/00-外部代码注册表驱动架构.md',
    '70-文档/10-架构/30-多角色模板分层架构.md',
    '70-文档/20-流程/06-任务观测使用说明.md',
    '70-文档/20-流程/13-自适应演化闭环.md',
    '70-文档/20-流程/14-变更决策与确认门禁.md',
    '70-文档/40-实施/00-实施基线与验收计划.md'
  ];
  for (const relativePath of required) {
    if (!fs.existsSync(path.join(SYSTEM_ROOT, relativePath))) {
      error(relativePath, '缺少必需文件');
    }
  }
}

function checkRepositoryWeight() {
  const forbiddenRoots = ['templates', 'projects', 'node_modules'];
  for (const name of forbiddenRoots) {
    if (fs.existsSync(path.join(SYSTEM_ROOT, name))) {
      error(name, '中央系统禁止包含该重型目录');
    }
  }
  for (const filePath of walk(SYSTEM_ROOT)) {
    const size = fs.statSync(filePath).size;
    if (size > 1024 * 1024) {
      warning(path.relative(SYSTEM_ROOT, filePath), '单文件超过 1 MiB');
    }
  }
}

function checkIgnoreRules() {
  const gitignore = fs.readFileSync(path.join(SYSTEM_ROOT, '.gitignore'), 'utf8');
  for (const required of [
    '10-注册表/local.paths.json',
    '80-运行状态/*',
    '90-报告/*',
    '30-知识库/30-知识索引/generated.json'
  ]) {
    if (!gitignore.includes(required)) {
      error('.gitignore', '缺少忽略规则 ' + required);
    }
  }
}

function checkDynamicStatusStatements() {
  const files = [
    'README.md',
    '70-文档/10-架构/00-外部代码注册表驱动架构.md',
    '70-文档/10-架构/20-闭环流程与成熟度说明.md'
  ];
  const forbidden = [
    '当前没有登记真实业务项目',
    '真实项目：0',
    '真实业务项目登记数仍为 0'
  ];
  for (const relativePath of files) {
    const content = fs.readFileSync(path.join(SYSTEM_ROOT, relativePath), 'utf8');
    for (const statement of forbidden) {
      if (content.includes(statement)) {
        error(relativePath, '动态注册表状态不能固化在文档中: ' + statement);
      }
    }
  }
}

function checkKnowledgeManifests(registry) {
  for (const template of registry.templates.templates.filter((item) => item.enabled)) {
    if (template.knowledge.mode !== 'in-repo') {
      continue;
    }
    const templateRoot = registry.localPaths[template.localPathKey];
    const relativePath = template.knowledge.manifest;
    if (!templateRoot || !relativePath) {
      continue;
    }
    let manifestPath;
    try {
      manifestPath = existingFile(templateRoot, relativePath, template.knowledge.root);
    } catch (caught) {
      error('template:' + template.id, '知识 manifest 路径无效: ' + caught.message);
      continue;
    }
    if (!manifestPath) {
      error('template:' + template.id, '缺少知识 manifest: ' + relativePath);
      continue;
    }
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (caught) {
      error('template:' + template.id, '知识 manifest 解析失败: ' + caught.message);
      continue;
    }
    if (manifest.schemaVersion !== 1) {
      error('template:' + template.id, '知识 manifest 版本无效');
    }
    if (manifest.templateId !== template.id || manifest.role !== template.role) {
      error('template:' + template.id, '知识 manifest 身份与注册表不一致');
    }
    for (const root of Object.values(manifest.knowledge ?? {})) {
      if (typeof root !== 'string' || !root.startsWith('.ai/')) {
        error('template:' + template.id, '知识目录必须位于 .ai/');
      } else if (!safeDirectory(templateRoot, root, template.knowledge.root)) {
        error('template:' + template.id, '知识目录不存在: ' + root);
      }
    }
    for (const issue of validateManifestChecks(manifest, {
      role: template.role,
      required: true,
      checkRoot: templateRoot
    })) {
      error('template:' + template.id, '知识 manifest ' + issue.location + ': ' + issue.message);
    }
    for (const issue of validateManifestRoutes(manifest, { required: true })) {
      error('template:' + template.id, '知识 manifest ' + issue.location + ': ' + issue.message);
    }
    for (const route of Array.isArray(manifest.routes) ? manifest.routes : []) {
      if (!Array.isArray(route?.read)) {
        continue;
      }
      for (const relativePath of route.read) {
        if (typeof relativePath !== 'string' || !relativePath.trim()) {
          continue;
        }
        let routeFile;
        try {
          routeFile = existingFile(templateRoot, relativePath, template.knowledge.root);
        } catch (caught) {
          error('template:' + template.id, '知识路由路径无效: ' + caught.message);
          continue;
        }
        if (!routeFile) {
          error('template:' + template.id, '知识路由文件不存在: ' + relativePath);
        }
      }
    }
  }
}

try {
  checkRequiredFiles();
  checkIgnoreRules();
  checkDynamicStatusStatements();
  checkRepositoryWeight();
  const skillCount = checkSkills();
  const registry = loadRegistry();
  const validation = validateRegistry(registry);
  errors.push(...validation.errors);
  warnings.push(...validation.warnings);
  checkKnowledgeManifests(registry);
  const probes = probeRegistry(registry);
  for (const probe of probes) {
    for (const message of probe.errors) {
      error(probe.type + ':' + probe.id, message);
    }
    for (const message of probe.warnings) {
      warning(probe.type + ':' + probe.id, message);
    }
  }

  const result = {
    ok: errors.length === 0,
    skills: skillCount,
    templates: registry.templates.templates.length,
    projects: registry.projects.projects.length,
    externalProbes: probes.length,
    errors,
    warnings
  };
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    process.exitCode = 1;
  }
} catch (caught) {
  console.error('系统检查失败: ' + caught.message);
  process.exitCode = 1;
}
