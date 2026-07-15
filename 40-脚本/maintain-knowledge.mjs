import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from './lib/args.mjs';
import { loadRegistry, SYSTEM_ROOT } from './lib/registry.mjs';

const args = parseArgs(process.argv.slice(2));

function listMarkdown(root) {
  if (!root || !fs.existsSync(root)) {
    return [];
  }
  const results = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'README.md') {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
}

function parseDocument(filePath, sourceType, sourceId, sourceRoot) {
  const content = fs.readFileSync(filePath, 'utf8');
  const title = content.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? path.basename(filePath, '.md');
  const scope = content.match(/^scope:\s*(project|template|universal)\s*$/m)?.[1] ?? null;
  const status = content.match(/^status:\s*(candidate|validated|promoted|archived)\s*$/m)?.[1] ?? null;
  const relativePath = path.relative(sourceRoot, filePath).replaceAll('\\', '/');
  return {
    id: sourceType + ':' + sourceId + ':' + relativePath,
    title,
    sourceType,
    sourceId,
    scope,
    status,
    path: sourceType === 'central' ? relativePath : sourceType + '/' + sourceId + '/' + relativePath
  };
}

function isInside(root, target) {
  const relativePath = path.relative(root, target);
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath));
}

function templateLessonsRoot(template, registry) {
  const templatePath = registry.localPaths[template.localPathKey];
  if (!templatePath) {
    return null;
  }
  const manifestPath = path.resolve(templatePath, template.knowledge.manifest);
  if (!isInside(path.resolve(templatePath), manifestPath) || !fs.existsSync(manifestPath)) {
    return null;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const configuredRoot = manifest.knowledge?.lessonsRoot;
  const fallbackRoot = path.join(template.knowledge.root, '30-经验');
  const lessonsRoot = path.resolve(templatePath, configuredRoot ?? fallbackRoot);
  if (!isInside(path.resolve(templatePath), lessonsRoot)) {
    throw new Error('模板经验目录越界: ' + template.id);
  }
  return lessonsRoot;
}

function collectIndex() {
  const registry = loadRegistry();
  const documents = [];
  for (const filePath of listMarkdown(path.join(SYSTEM_ROOT, '30-知识库', '10-通用知识'))) {
    documents.push(parseDocument(filePath, 'central', 'universal', SYSTEM_ROOT));
  }
  for (const filePath of listMarkdown(path.join(SYSTEM_ROOT, '30-知识库', '20-候选经验'))) {
    documents.push(parseDocument(filePath, 'central', 'candidate', SYSTEM_ROOT));
  }

  for (const template of registry.templates.templates.filter((item) => item.enabled)) {
    if (template.knowledge.mode !== 'in-repo') {
      continue;
    }
    const knowledgeRoot = templateLessonsRoot(template, registry);
    for (const filePath of listMarkdown(knowledgeRoot)) {
      documents.push(parseDocument(filePath, 'template', template.id, knowledgeRoot));
    }
  }

  for (const project of registry.projects.projects.filter((item) => item.enabled)) {
    for (const module of project.modules) {
      const modulePath = registry.localPaths[module.localPathKey];
      const knowledgeRoot = modulePath ? path.join(modulePath, '.ai', '30-经验') : null;
      for (const filePath of listMarkdown(knowledgeRoot)) {
        documents.push(parseDocument(filePath, 'project', module.id, knowledgeRoot));
      }
    }
  }

  const duplicateTitles = Object.entries(documents.reduce((map, document) => {
    const key = document.title.toLowerCase();
    map[key] = [...(map[key] ?? []), document.id];
    return map;
  }, {})).filter(([, ids]) => ids.length > 1).map(([title, ids]) => ({ title, ids }));

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    count: documents.length,
    documents,
    duplicateTitles
  };
}

try {
  if (!args.index) {
    console.log('用法: node ./40-脚本/maintain-knowledge.mjs --index');
  } else {
    const index = collectIndex();
    const output = path.join(SYSTEM_ROOT, '30-知识库', '30-知识索引', 'generated.json');
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(index, null, 2) + '\n', 'utf8');
    console.log('知识索引已生成: ' + output);
    console.log('文档: ' + index.count + '，重复标题: ' + index.duplicateTitles.length);
  }
} catch (error) {
  console.error('知识维护失败: ' + error.message);
  process.exitCode = 1;
}
