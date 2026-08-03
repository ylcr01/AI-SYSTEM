import fs from 'node:fs';
import path from 'node:path';
import { loadRegistry, SYSTEM_ROOT, validateRegistry } from './lib/registry.mjs';

const REQUIRED_FILES = [
  '.ai/checks.json',
  'AGENTS.md',
  'README.md',
  'package.json',
  '10-注册表/projects.json',
  '10-注册表/templates.json',
  '20-能力模块/README.md',
  '30-知识库/README.md',
  '30-知识库/索引.json',
  '40-脚本/build-context.mjs',
  '40-脚本/task.mjs',
  '40-脚本/run-checks.mjs',
  '40-脚本/manage-registry.mjs',
  '40-脚本/rename-directory.mjs',
  '50-检查规则/10-通用检查.md',
  '50-检查规则/20-高风险检查.md',
  '50-检查规则/naming-rules.json',
  '70-文档/20-当前架构与目录.md',
  '70-文档/30-工程命名约定.md',
  '70-文档/40-项目模板接入.md',
  '70-文档/50-经验提炼与减重.md',
  '70-文档/60-维护与清理.md',
  '80-运行记录/README.md',
  '80-运行记录/进行中/.gitkeep'
];

const REQUIRED_SKILLS = [
  'clarify-requirements',
  'curate-knowledge',
  'design-ui',
  'develop-app',
  'develop-server',
  'develop-web',
  'integrate-systems',
  'operate-environments'
];

const REQUIRED_KNOWLEDGE_DIRECTORIES = [
  '30-知识库/10-通用经验'
];

const REQUIRED_RUNTIME_DIRECTORIES = [
  '80-运行记录/进行中'
];

const REQUIRED_SAMPLE_SKILLS = [
  'design-ui',
  'develop-app',
  'develop-server',
  'develop-web',
  'operate-environments'
];

const REMOVED_PATHS = [
  '10-注册表/schemas',
  '30-知识库/10-通用知识',
  '30-知识库/20-候选经验',
  '30-知识库/30-知识索引',
  '30-知识库/10-项目经验',
  '30-知识库/20-模板经验',
  '30-知识库/30-通用经验',
  '30-知识库/10-通用候选',
  '30-知识库/20-通用已验证',
  '40-脚本/task-lifecycle.mjs',
  '70-文档/10-系统目标与边界.md',
  '70-文档/30-日常任务使用.md',
  '70-文档/70-轻量化执行方案.md',
  '80-运行记录/项目候选',
  '80-运行状态',
  '90-报告'
];

const errors = [];
const warnings = [];

function addError(location, message) {
  errors.push({ location, message });
}

function readJson(relativePath) {
  const filePath = path.join(SYSTEM_ROOT, relativePath);
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    addError(relativePath, '无法读取 JSON: ' + error.message);
    return null;
  }
}

function validateRoutedIndex(relativeIndex, contentRoot, label) {
  const index = readJson(relativeIndex);
  const indexedFiles = new Set();
  if (index?.schemaVersion !== 1 || !Array.isArray(index?.routes)) {
    addError(relativeIndex, label + '索引结构无效');
    return indexedFiles;
  }
  for (const [routeIndex, route] of index.routes.entries()) {
    if (!Array.isArray(route?.keywords) || route.keywords.length === 0
      || !route.keywords.every((item) => typeof item === 'string' && item.trim())
      || !Array.isArray(route?.read) || route.read.length === 0
      || !route.read.every((item) => typeof item === 'string' && item.trim())) {
      addError(relativeIndex, 'routes[' + routeIndex + '] 必须包含关键词和读取文件');
      continue;
    }
    for (const relativePath of route.read) {
      const contentPath = path.resolve(contentRoot, relativePath);
      const withinRoot = path.relative(contentRoot, contentPath);
      if (path.isAbsolute(withinRoot)
        || withinRoot === '..'
        || withinRoot.startsWith('..' + path.sep)
        || !fs.existsSync(contentPath)
        || !fs.statSync(contentPath).isFile()) {
        addError(relativeIndex, label + '文件不存在或越出所属目录: ' + relativePath);
      } else {
        indexedFiles.add(path.relative(contentRoot, contentPath).replaceAll(path.sep, '/'));
      }
    }
  }
  return indexedFiles;
}

function validateNamingRules() {
  const relativePath = '50-检查规则/naming-rules.json';
  const rules = readJson(relativePath);
  if (!rules) {
    return null;
  }
  if (rules.schemaVersion !== 1) {
    addError(relativePath, 'schemaVersion 必须是 1');
  }
  if (rules.enforcement?.mode !== 'incremental'
    || rules.enforcement?.existingPaths !== 'exempt'
    || rules.enforcement?.mutation !== 'report-only') {
    addError(relativePath, '必须保持增量检查、存量豁免和只报告不改名');
  }
  if (rules.scope?.controlCenter !== 'all-new-paths'
    || rules.scope?.aiWorkspace !== 'all-new-paths'
    || !Array.isArray(rules.scope?.workspaceRootPatterns)
    || rules.scope.workspaceRootPatterns.length === 0
    || rules.scope?.sourceCode !== 'project-rules'
    || !Array.isArray(rules.scope?.projectManagedPaths)
    || rules.scope.projectManagedPaths.length === 0) {
    addError(relativePath, '适用范围结构无效');
  }
  for (const [index, pattern] of (rules.scope?.workspaceRootPatterns ?? []).entries()) {
    try {
      new RegExp(pattern, 'u');
    } catch (error) {
      addError(relativePath, 'workspaceRootPatterns[' + index + '] 不是有效正则: ' + error.message);
    }
  }
  if (!Array.isArray(rules.fixedNames) || rules.fixedNames.length === 0) {
    addError(relativePath, '至少需要一个生态固定名称');
  }
  for (const key of ['machine', 'hiddenMachine', 'powershell', 'orderedChinese']) {
    if (typeof rules.patterns?.[key] !== 'string') {
      addError(relativePath, '缺少 patterns.' + key);
      continue;
    }
    try {
      new RegExp(rules.patterns[key], 'u');
    } catch (error) {
      addError(relativePath, 'patterns.' + key + ' 不是有效正则: ' + error.message);
    }
  }
  if (rules.hardRules?.forbidWhitespace !== true
    || rules.hardRules?.forbidUnderscore !== true
    || rules.hardRules?.requireHanForOrderedChinese !== true
    || rules.hardRules?.localMarker !== '.local'
    || !Array.isArray(rules.hardRules?.forbiddenTokens)
    || rules.hardRules.forbiddenTokens.length === 0) {
    addError(relativePath, '硬规则结构无效');
  }
  if (rules.orderedLocations?.workspaceRootDirectories !== true
    || !Array.isArray(rules.orderedLocations?.markdownParents)
    || !Array.isArray(rules.orderedLocations?.markdownParentSuffixes)) {
    addError(relativePath, '人工排序位置结构无效');
  }
  return rules;
}

function frontMatter(relativePath) {
  const content = fs.readFileSync(path.join(SYSTEM_ROOT, relativePath), 'utf8');
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    addError(relativePath, '缺少知识范围和来源元数据');
    return {};
  }
  return Object.fromEntries(match[1].split(/\r?\n/).map((line) => {
    const separator = line.indexOf(':');
    return separator === -1
      ? [line.trim(), '']
      : [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
  }).filter(([key]) => key));
}

function validateKnowledgeDocuments(indexedFiles) {
  const knowledgeRoot = path.join(SYSTEM_ROOT, '30-知识库');
  const documents = REQUIRED_KNOWLEDGE_DIRECTORIES.flatMap((relativeDirectory) => {
    const directoryPath = path.join(SYSTEM_ROOT, relativeDirectory);
    if (!fs.existsSync(directoryPath)) {
      return [];
    }
    return fs.readdirSync(directoryPath, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'README.md')
      .map((entry) => path.join(directoryPath, entry.name));
  });

  for (const filePath of documents) {
    const relativePath = path.relative(knowledgeRoot, filePath).replaceAll(path.sep, '/');
    const systemRelativePath = path.relative(SYSTEM_ROOT, filePath).replaceAll(path.sep, '/');
    if (!indexedFiles.has(relativePath)) {
      addError('30-知识库/索引.json', '知识文件未被索引: ' + relativePath);
    }

    const metadata = frontMatter(systemRelativePath);
    if (metadata.scope !== 'universal') {
      addError(systemRelativePath, 'scope 必须是 universal');
    }
    if (metadata.status) {
      addError(systemRelativePath, '单一经验不应声明 candidate 或 validated 状态');
    }
    if (!metadata.source && !metadata.evidence && !metadata.evidence_scope) {
      addError(systemRelativePath, '经验必须声明实际来源或证据范围');
    }
  }

  return documents.length;
}

for (const relativePath of REQUIRED_FILES) {
  if (!fs.existsSync(path.join(SYSTEM_ROOT, relativePath))) {
    addError(relativePath, '缺少轻量内核文件');
  }
}

for (const relativePath of REQUIRED_KNOWLEDGE_DIRECTORIES) {
  const directoryPath = path.join(SYSTEM_ROOT, relativePath);
  if (!fs.existsSync(directoryPath) || !fs.statSync(directoryPath).isDirectory()) {
    addError(relativePath, '缺少知识库层级');
  } else if (!fs.existsSync(path.join(directoryPath, 'README.md'))) {
    addError(relativePath, '缺少可提交的知识库层级占位');
  }
}

const indexedKnowledgeFiles = validateRoutedIndex(
  '30-知识库/索引.json',
  path.join(SYSTEM_ROOT, '30-知识库'),
  '通用经验'
);
const knowledgeDocuments = validateKnowledgeDocuments(indexedKnowledgeFiles);

for (const relativePath of REQUIRED_RUNTIME_DIRECTORIES) {
  const directoryPath = path.join(SYSTEM_ROOT, relativePath);
  if (!fs.existsSync(directoryPath) || !fs.statSync(directoryPath).isDirectory()) {
    addError(relativePath, '缺少运行记录层级');
  }
}

for (const relativePath of REMOVED_PATHS) {
  if (fs.existsSync(path.join(SYSTEM_ROOT, relativePath))) {
    addError(relativePath, '旧实现仍然存在');
  }
}

const hostAgentsPath = path.join(SYSTEM_ROOT, '.agents');
if (fs.existsSync(hostAgentsPath)
  && fs.readdirSync(hostAgentsPath, { withFileTypes: true }).length > 0) {
  addError('.agents', '宿主目录不是空目录，需确认是否产生了新的运行依赖');
}

const manifest = readJson('.ai/checks.json');
if (!Array.isArray(manifest?.checks) || manifest.checks.length === 0) {
  addError('.ai/checks.json', '至少需要一个检查');
} else {
  for (const [index, check] of manifest.checks.entries()) {
    if (typeof check?.name !== 'string'
      || typeof check?.command !== 'string'
      || !Array.isArray(check.args)
      || !Array.isArray(check.profiles)
      || (check.cacheable !== undefined && typeof check.cacheable !== 'boolean')) {
      addError('.ai/checks.json', 'checks[' + index + '] 结构无效');
    }
    if (check?.cacheable === true && check?.sideEffect !== 'none') {
      addError('.ai/checks.json', 'checks[' + index + '] 只有无副作用检查才能声明 cacheable');
    }
    if (check?.command === 'node'
      && Array.isArray(check.args)
      && check.args.length === 1
      && check.args[0] === '--test') {
      addError('.ai/checks.json', '禁止从仓库根目录递归发现全部测试');
    }
  }
}

const namingRules = validateNamingRules();

const packageJson = readJson('package.json');
if (packageJson?.scripts?.test?.trim() === 'node --test') {
  addError('package.json', '测试命令必须显式列出测试文件');
}

let registry = null;
try {
  registry = loadRegistry();
  const validation = validateRegistry(registry);
  errors.push(...validation.errors);
  warnings.push(...validation.warnings);
} catch (error) {
  addError('10-注册表', error.message);
}

const skillsRoot = path.join(SYSTEM_ROOT, '20-能力模块');
const skills = fs.existsSync(skillsRoot)
  ? fs.readdirSync(skillsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => fs.existsSync(path.join(skillsRoot, entry.name, 'SKILL.md')))
  : [];
if (skills.length === 0) {
  addError('20-能力模块', '至少需要一个能力模块');
}
for (const skillName of REQUIRED_SKILLS) {
  if (!fs.existsSync(path.join(skillsRoot, skillName, 'SKILL.md'))) {
    addError('20-能力模块/' + skillName, '缺少核心能力入口');
  }
}

for (const skillName of REQUIRED_SAMPLE_SKILLS) {
  const relativeIndex = '20-能力模块/' + skillName + '/样板/索引.json';
  const sampleRoot = path.join(skillsRoot, skillName, '样板');
  validateRoutedIndex(relativeIndex, sampleRoot, '实现样板');
}

const result = {
  ok: errors.length === 0,
  scripts: fs.readdirSync(path.join(SYSTEM_ROOT, '40-脚本'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs')).length,
  libraries: fs.readdirSync(path.join(SYSTEM_ROOT, '40-脚本', 'lib'))
    .filter((name) => name.endsWith('.mjs')).length,
  tests: fs.readdirSync(path.join(SYSTEM_ROOT, '60-测试'))
    .filter((name) => name.endsWith('.test.mjs')).length,
  knowledgeLayers: REQUIRED_KNOWLEDGE_DIRECTORIES.length,
  knowledgeDocuments,
  indexedKnowledgeDocuments: indexedKnowledgeFiles.size,
  runtimeLayers: REQUIRED_RUNTIME_DIRECTORIES.length,
  sampleLibraries: REQUIRED_SAMPLE_SKILLS.length,
  skills: skills.length,
  requiredSkills: REQUIRED_SKILLS.length,
  namingPolicy: namingRules?.enforcement?.mode ?? null,
  templates: registry?.templates?.templates?.length ?? 0,
  projects: registry?.projects?.projects?.length ?? 0,
  errors,
  warnings
};

console.log(JSON.stringify(result, null, 2));
if (!result.ok) {
  process.exitCode = 1;
}
