import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './lib/args.mjs';
import { buildContext } from './lib/context-builder.mjs';
import {
  acceptTask,
  cancelTask,
  createTaskRecord,
  listActiveTasks,
  moveTaskStage,
  recordDelivery,
  showTask,
  taskReport,
  usageReport
} from './lib/task-record.mjs';

const args = parseArgs(process.argv.slice(2));
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SYSTEM_ROOT = path.resolve(SCRIPT_DIR, '..');
const NAMING_RULES_PATH = path.join(SYSTEM_ROOT, '50-检查规则', 'naming-rules.json');
const actionAliases = new Map([
  ['prepare', '准备'],
  ['stage', '阶段'],
  ['deliver', '交付'],
  ['accept', '验收'],
  ['show', '查看'],
  ['list', '列表'],
  ['report', '汇总'],
  ['usage', '减重'],
  ['reduce', '减重'],
  ['cancel', '取消']
]);
const action = actionAliases.get(args._[0]) ?? args._[0] ?? '帮助';

function required(name) {
  const value = args[name];
  if (value === undefined || value === true || String(value).trim() === '') {
    throw new Error('缺少 --' + name);
  }
  return String(value);
}

function profile(value) {
  const aliases = {
    light: 'fast',
    normal: 'standard',
    complete: 'full',
    '轻量': 'fast',
    '标准': 'standard',
    '完整': 'full'
  };
  const normalized = aliases[String(value ?? '轻量')] ?? String(value ?? 'fast');
  if (!['fast', 'standard', 'full'].includes(normalized)) {
    throw new Error('检查档位只能是轻量、标准或完整');
  }
  return normalized;
}

function gitOutput(gitRoot, commandArgs) {
  if (!gitRoot) {
    return null;
  }
  const result = spawnSync('git', ['-C', gitRoot, ...commandArgs], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
    maxBuffer: 4 * 1024 * 1024
  });
  return result.status === 0 && !result.error ? result.stdout : null;
}

function fileHash(gitRoot, relativePath) {
  const output = gitOutput(gitRoot, ['hash-object', '--', relativePath]);
  return output?.trim() || null;
}

function statusFiles(gitRoot) {
  const output = gitOutput(gitRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (output === null) {
    return [];
  }
  const fields = output.split('\0');
  const files = [];
  for (let index = 0; index < fields.length; index += 1) {
    const record = fields[index];
    if (!record || record.length < 4) {
      continue;
    }
    const status = record.slice(0, 2);
    const relativePath = record.slice(3);
    files.push({ path: relativePath, status, hash: fileHash(gitRoot, relativePath) });
    if (/[RC]/.test(status)) {
      const originalPath = fields[index + 1];
      if (status.includes('R') && originalPath) {
        files.push({ path: originalPath, status: 'D ', hash: fileHash(gitRoot, originalPath) });
      }
      index += 1;
    }
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

function baselineSnapshot(gitRoot) {
  if (!gitRoot) {
    return null;
  }
  return {
    gitRoot,
    head: gitOutput(gitRoot, ['rev-parse', 'HEAD'])?.trim() || null,
    files: statusFiles(gitRoot)
  };
}

function normalizedRelativePath(value) {
  return String(value ?? '').replaceAll('\\', '/').replace(/^\.\/+/, '');
}

function addedStatus(status) {
  return status === '??' || /[ARC]/.test(status);
}

function committedAddedPaths(gitRoot, baselineHead, currentHead) {
  if (!baselineHead || !currentHead || baselineHead === currentHead) {
    return [];
  }
  const output = gitOutput(gitRoot, [
    'diff', '--name-status', '-z', '--find-renames', baselineHead, currentHead, '--'
  ]);
  if (output === null) {
    return [];
  }
  const fields = output.split('\0');
  const added = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!status) {
      continue;
    }
    if (/^[RC]/.test(status)) {
      index += 1;
      const targetPath = fields[index++];
      if (targetPath) {
        added.push(targetPath);
      }
      continue;
    }
    const targetPath = fields[index++];
    if (status === 'A' && targetPath) {
      added.push(targetPath);
    }
  }
  return added;
}

function addParentDirectories(target, relativePath) {
  const segments = normalizedRelativePath(relativePath).split('/').filter(Boolean);
  for (let index = 1; index < segments.length; index += 1) {
    target.add(segments.slice(0, index).join('/'));
  }
}

function baselineDirectories(task) {
  const directories = new Set();
  const gitRoot = task.baseline?.gitRoot ?? task.context.gitRoot;
  const baselineHead = task.baseline?.head ?? task.context.head;
  if (gitRoot && baselineHead) {
    const tracked = gitOutput(gitRoot, [
      'ls-tree', '-r', '--name-only', '-z', baselineHead, '--'
    ]);
    for (const filePath of tracked?.split('\0').filter(Boolean) ?? []) {
      addParentDirectories(directories, filePath);
    }
  }
  for (const file of task.baseline?.files ?? []) {
    addParentDirectories(directories, file.path);
  }
  return directories;
}

function incrementalAddedPaths(task) {
  const gitRoot = task.baseline?.gitRoot ?? task.context.gitRoot;
  if (!gitRoot) {
    return [];
  }
  const baselinePaths = new Set(
    (task.baseline?.files ?? []).map((item) => normalizedRelativePath(item.path))
  );
  const addedFiles = new Set();
  for (const file of statusFiles(gitRoot)) {
    const relativePath = normalizedRelativePath(file.path);
    if (addedStatus(file.status) && !baselinePaths.has(relativePath)) {
      addedFiles.add(relativePath);
    }
  }

  const baselineHead = task.baseline?.head ?? task.context.head;
  const currentHead = gitOutput(gitRoot, ['rev-parse', 'HEAD'])?.trim() || null;
  for (const filePath of committedAddedPaths(gitRoot, baselineHead, currentHead)) {
    const relativePath = normalizedRelativePath(filePath);
    if (!baselinePaths.has(relativePath)) {
      addedFiles.add(relativePath);
    }
  }

  const existingBaselineDirectories = baselineDirectories(task);
  const paths = new Map();
  for (const relativePath of addedFiles) {
    const absolutePath = path.resolve(gitRoot, relativePath);
    if (!fs.existsSync(absolutePath)) {
      continue;
    }
    paths.set(relativePath, fs.statSync(absolutePath).isDirectory() ? 'directory' : 'file');
    const segments = relativePath.split('/').filter(Boolean);
    for (let index = 1; index < segments.length; index += 1) {
      const directory = segments.slice(0, index).join('/');
      if (!existingBaselineDirectories.has(directory)) {
        paths.set(directory, 'directory');
      }
    }
  }
  return [...paths.entries()]
    .map(([relativePath, kind]) => ({ path: relativePath, kind }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

function matchesManagedPath(relativePath, patterns) {
  return patterns.some((pattern) => {
    if (pattern.endsWith('/**')) {
      const root = pattern.slice(0, -3);
      return relativePath === root || relativePath.startsWith(root + '/');
    }
    return relativePath === pattern;
  });
}

function loadNamingRules() {
  return JSON.parse(fs.readFileSync(NAMING_RULES_PATH, 'utf8'));
}

function validateOrderedChinese(name, rules) {
  const stem = path.parse(name).name;
  const pattern = new RegExp(rules.patterns.orderedChinese, 'u');
  if (!pattern.test(stem)) {
    return '需要使用两位数字加中文主题，例如 30-工程命名约定.md';
  }
  if (rules.hardRules.requireHanForOrderedChinese
    && !/\p{Script=Han}/u.test(stem.slice(3))) {
    return '数字前缀后的主题至少需要包含一个汉字';
  }
  return null;
}

function orderedLocation(relativePath, kind, workspaceRoot, rules) {
  const parent = path.posix.dirname(relativePath) === '.'
    ? ''
    : path.posix.dirname(relativePath);
  const name = path.posix.basename(relativePath);
  if (workspaceRoot
    && kind === 'directory'
    && parent === ''
    && rules.orderedLocations.workspaceRootDirectories
    && !name.startsWith('.')) {
    return true;
  }
  if (kind !== 'file' || path.posix.extname(name) !== '.md') {
    return false;
  }
  return rules.orderedLocations.markdownParents.includes(parent)
    || rules.orderedLocations.markdownParentSuffixes.some((suffix) => parent.endsWith(suffix));
}

function validateIncrementalPath(item, workspaceRoot, rules) {
  const name = path.posix.basename(item.path);
  if (rules.hardRules.forbidWhitespace && /\s/u.test(name)) {
    return '名称不得包含空白字符';
  }
  if (rules.hardRules.forbidUnderscore && name.includes('_')) {
    return '名称不得包含下划线';
  }
  if (rules.fixedNames.includes(name)) {
    return null;
  }
  if (new RegExp(rules.patterns.hiddenMachine, 'u').test(name)) {
    return null;
  }
  const tokens = name.toLowerCase().split(/[.-]/u);
  const forbiddenToken = rules.hardRules.forbiddenTokens.find((token) => tokens.includes(token));
  if (forbiddenToken) {
    return '名称不得使用临时状态词 ' + forbiddenToken;
  }
  if (item.kind === 'file' && name.includes(rules.hardRules.localMarker + '.')) {
    return '本机私有文件必须由 Git 忽略，不能进入任务交付';
  }
  if (orderedLocation(item.path, item.kind, workspaceRoot, rules)) {
    return validateOrderedChinese(name, rules);
  }
  if (name.endsWith('.ps1')) {
    return new RegExp(rules.patterns.powershell, 'u').test(name)
      ? null
      : 'PowerShell 脚本需要使用 Verb-Noun.ps1';
  }
  if (/\p{Script=Han}/u.test(name)) {
    return null;
  }
  return new RegExp(rules.patterns.machine, 'u').test(name)
    ? null
    : '机器名称需要使用小写 ASCII、短横线和点号';
}

function validateIncrementalNaming(task) {
  const startedAt = Date.now();
  const gitRoot = task.baseline?.gitRoot ?? task.context.gitRoot;
  const rules = loadNamingRules();
  const controlCenter = gitRoot
    ? path.relative(path.resolve(SYSTEM_ROOT), path.resolve(gitRoot)) === ''
    : false;
  const workspaceRoot = controlCenter || (gitRoot
    ? rules.scope.workspaceRootPatterns.some((pattern) => (
      new RegExp(pattern, 'u').test(path.basename(path.resolve(gitRoot)))
    ))
    : false);
  const paths = incrementalAddedPaths(task).filter((item) => (
    workspaceRoot || matchesManagedPath(item.path, rules.scope.projectManagedPaths)
  ));
  const errors = paths.map((item) => ({
    path: item.path,
    message: validateIncrementalPath(item, workspaceRoot, rules)
  })).filter((item) => item.message);
  if (errors.length > 0) {
    throw new Error('新增或重命名路径不符合命名约定: '
      + errors.slice(0, 5).map((item) => item.path + '（' + item.message + '）').join('、'));
  }
  return {
    name: 'incremental-naming',
    status: 0,
    durationMs: Date.now() - startedAt,
    error: null,
    checkedPaths: paths.map((item) => item.path)
  };
}

function fingerprint(files) {
  const normalized = [...files]
    .map((item) => ({ path: item.path, hash: item.hash ?? null }))
    .sort((left, right) => left.path.localeCompare(right.path));
  return {
    fingerprint: crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex'),
    files: normalized
  };
}

function taskEvidence(task) {
  const gitRoot = task.baseline?.gitRoot ?? task.context.gitRoot;
  if (!gitRoot) {
    return null;
  }
  const baselineFiles = new Map((task.baseline?.files ?? []).map((item) => [item.path, item]));
  const currentFiles = new Map(statusFiles(gitRoot).map((item) => [item.path, item]));
  const changed = new Set([...baselineFiles.keys(), ...currentFiles.keys()].filter((filePath) => {
    const before = baselineFiles.get(filePath) ?? null;
    const after = currentFiles.get(filePath) ?? null;
    return JSON.stringify(before) !== JSON.stringify(after);
  }));
  const baselineHead = task.baseline?.head ?? task.context.head;
  const currentHead = gitOutput(gitRoot, ['rev-parse', 'HEAD'])?.trim() || null;
  if (baselineHead && currentHead && baselineHead !== currentHead) {
    const committed = gitOutput(gitRoot, ['diff', '--name-only', '-z', baselineHead, currentHead, '--']);
    for (const filePath of committed?.split('\0').filter(Boolean) ?? []) {
      changed.add(filePath);
    }
  }
  return fingerprint([...changed].map((filePath) => ({
    path: filePath,
    hash: fileHash(gitRoot, filePath)
  })));
}

function currentEvidenceFingerprint(task, files) {
  const gitRoot = task.baseline?.gitRoot ?? task.context.gitRoot;
  if (!gitRoot || !Array.isArray(files)) {
    return null;
  }
  return fingerprint(files.map((item) => ({
    path: item.path,
    hash: fileHash(gitRoot, item.path)
  }))).fingerprint;
}

function comparablePath(value) {
  let current = path.resolve(value);
  const suffix = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    suffix.unshift(path.basename(current));
    current = parent;
  }
  try {
    current = fs.realpathSync.native(current);
  } catch {
    // 无法解析时继续使用已经规范化的绝对路径。
  }
  return path.join(current, ...suffix);
}

function pathWithin(parentPath, childPath) {
  const relative = path.relative(comparablePath(parentPath), comparablePath(childPath));
  return relative === ''
    || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function resolveAuthorizedScope(cwd, value, gitRoot) {
  const scope = path.resolve(cwd, String(value ?? cwd));
  if (gitRoot && !pathWithin(gitRoot, scope)) {
    throw new Error('授权路径必须位于当前项目仓库内');
  }
  return scope;
}

function assertEvidenceWithinScope(task, evidence) {
  const gitRoot = task.baseline?.gitRoot ?? task.context.gitRoot;
  if (!gitRoot || !evidence) {
    return;
  }
  const scope = path.isAbsolute(task.authorizedScope ?? '')
    ? task.authorizedScope
    : task.cwd;
  const outside = evidence.files.filter((item) => (
    !pathWithin(scope, path.resolve(gitRoot, item.path))
  ));
  if (outside.length > 0) {
    throw new Error('发现授权路径外的任务改动，不能交付: '
      + outside.slice(0, 5).map((item) => item.path).join('、'));
  }
}

function commaList(value) {
  return String(value ?? '').split(/[,，]/).map((item) => item.trim()).filter(Boolean);
}

function compactChecks(result) {
  return (result?.results ?? []).map((item) => ({
    name: item.name,
    status: item.status,
    durationMs: item.durationMs,
    error: item.error ?? null
  }));
}

function runChecks(task, requestedProfile) {
  const startedAt = new Date();
  if (args['skip-checks']) {
    return {
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 0,
      status: 'skipped',
      profile: requestedProfile,
      results: []
    };
  }
  const commandArgs = [
    path.join(SCRIPT_DIR, 'run-checks.mjs'),
    '--cwd', task.cwd,
    '--profile', requestedProfile,
    '--execute'
  ];
  const execution = spawnSync(process.execPath, commandArgs, {
    cwd: task.cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: Number(args.timeout ?? 600000),
    maxBuffer: 4 * 1024 * 1024
  });
  const finishedAt = new Date();
  let output = null;
  try {
    output = JSON.parse(execution.stdout);
  } catch {
    // 非 JSON 输出会作为验证不可用处理，不猜测成功。
  }
  return {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    status: output?.ok === true && execution.status === 0 ? 'passed' : 'failed',
    profile: requestedProfile,
    results: compactChecks(output),
    changedFiles: Array.isArray(output?.changedFiles) ? output.changedFiles : [],
    failure: execution.error?.message ?? execution.stderr?.trim() ?? null
  };
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

function statusText(value) {
  return {
    passed: '通过',
    failed: '失败',
    skipped: '未执行',
    unavailable: '不可用'
  }[value] ?? value;
}

function profileText(value) {
  return { fast: '轻量', standard: '标准', full: '完整', release: '发布' }[value] ?? value;
}

function chineseTimings(timings) {
  if (!timings) {
    return null;
  }
  return {
    '项目与底座定位': timings.contextLookup,
    '需求理解': timings.requirementUnderstanding,
    '加载能力': timings.capabilityLoading,
    '编码': timings.coding,
    '验证': timings.verification,
    '等待验收': timings.waitingForAcceptance,
    '总计': timings.total
  };
}

function compactTask(result) {
  const task = result.task;
  const output = {
    '任务编号': task.taskId,
    '状态': task.status,
    '项目': task.context.projectId,
    '模块': task.context.moduleId,
    '整项目底座': task.context.templateId,
    '能力': task.context.skills.map((item) => item.name),
    '验收要求': task.acceptanceCriteria ?? null,
    '授权路径': task.authorizedScope ?? null,
    '需读取': task.context.filesToRead,
    '加载项目经验数量': task.context.experiences?.length
      ?? task.context.experienceCandidates?.length
      ?? 0,
    '当前阶段': task.currentStage?.name ?? null,
    '交付次数': task.deliveryCount,
    '返工次数': task.reworkCount,
    '一次通过': task.firstPass,
    '阶段耗时毫秒': chineseTimings(task.timingsMs),
    '记录文件': result.filePath
  };
  if (Object.hasOwn(result, 'experienceFile')) {
    output['项目经验写入'] = result.experienceFile;
  }
  return output;
}

function compactDelivery(result) {
  return {
    ...compactTask(result),
    '验证状态': statusText(result.delivery.checkStatus),
    '验证档位': profileText(result.delivery.checkProfile),
    '验证耗时毫秒': result.delivery.checkDurationMs,
    '修改文件数量': result.delivery.changedFiles.length,
    '交付证据指纹': result.delivery.evidence?.fingerprint ?? null,
    '残留风险': result.delivery.residualRisk
  };
}

function chineseReport(report) {
  const stageNames = {
    contextLookup: '项目与底座定位',
    requirementUnderstanding: '需求理解',
    capabilityLoading: '加载能力',
    coding: '编码',
    verification: '验证',
    waitingForAcceptance: '等待验收'
  };
  return {
    '生成时间': report.generatedAt,
    '任务总数': report.taskCount,
    '进行中': report.activeCount,
    '已验收': report.acceptedCount,
    '已取消': report.cancelledCount,
    '一次通过数量': report.firstPassCount,
    '一次通过率': report.firstPassRate,
    '发生返工的任务': report.reworkTaskCount,
    '执行自动验证的任务': report.verificationExecutedCount,
    '平均总耗时毫秒': report.averageTotalMs,
    '中位总耗时毫秒': report.medianTotalMs,
    '阶段平均耗时毫秒': Object.fromEntries(Object.entries(report.averageStageMs)
      .map(([name, value]) => [stageNames[name] ?? name, value])),
    '当前最慢阶段': report.bottleneck
      ? {
        '阶段': stageNames[report.bottleneck.stage] ?? report.bottleneck.stage,
        '平均耗时毫秒': report.bottleneck.averageMs
      }
      : null
  };
}

function chineseUsage(report) {
  const allSkills = fs.readdirSync(path.join(SCRIPT_DIR, '..', '20-能力模块'), {
    withFileTypes: true
  }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const usedSkills = new Set(report.skillUsage.map((item) => item.name));
  return {
    '生成时间': report.generatedAt,
    '已验收样本数': report.acceptedTaskCount,
    '能力使用次数': report.skillUsage,
    '从未被样本选择的能力': allSkills.filter((name) => !usedSkills.has(name)),
    '检查执行与失败次数': report.checkUsage,
    '产生项目经验的任务数': report.experienceCount,
    '加载项目经验的次数': report.loadedExperienceCount,
    '资料选择次数': report.fileUsage,
    '说明': report.acceptedTaskCount === 0
      ? '当前没有已验收样本，不能据此删除任何能力、资料或检查。'
      : '本结果只提供减重证据，不自动删除或提升任何内容。'
  };
}

function help() {
  console.log(`轻量任务入口：
  node ./40-脚本/task.mjs 准备 --cwd <项目路径> --intent <任务摘要> [--profile 轻量|标准|完整]
  node ./40-脚本/task.mjs 阶段 --task-id <编号> --name 需求理解|加载能力|编码
  node ./40-脚本/task.mjs 交付 --task-id <编号> [--profile 轻量|标准|完整] [--note <说明>] [--risk <风险>]
  node ./40-脚本/task.mjs 验收 --task-id <编号> --decision 通过|退回 [--note <说明>]
  node ./40-脚本/task.mjs 查看 --task-id <编号>
  node ./40-脚本/task.mjs 列表
  node ./40-脚本/task.mjs 汇总
  node ./40-脚本/task.mjs 减重
  node ./40-脚本/task.mjs 取消 --task-id <编号> [--note <原因>]

准备时可追加 --acceptance <验收要求> 和 --scope <授权路径>；授权路径必须位于项目仓库内。
形成项目经验时，交付命令必须同时提供 --knowledge-experience、--knowledge-trigger、--knowledge-root-cause、--knowledge-action、--knowledge-verification、--knowledge-boundary 和 --knowledge-keywords；用户验收后经验写入对应项目仓库。

说明：阶段计时是任务边界时间，不声称能测量模型内部思考。未标记的阶段保持未记录。`);
}

try {
  if (action === '准备') {
    const startedAt = new Date();
    const cwd = path.resolve(args.cwd ?? process.cwd());
    const intent = required('intent');
    const contextStartedAt = Date.now();
    const context = buildContext({
      cwd,
      project: args.project,
      template: args.template,
      intent
    });
    const taskCwd = context.executionTarget.targetPath;
    const authorizedScope = resolveAuthorizedScope(
      taskCwd,
      args.scope ?? taskCwd,
      context.context.gitRoot
    );
    print(compactTask(createTaskRecord({
      stateRoot: args['state-root'],
      summary: intent,
      acceptanceCriteria: args.acceptance ?? intent,
      authorizedScope,
      cwd: taskCwd,
      checkProfile: profile(args.profile),
      context,
      baseline: baselineSnapshot(context.context.gitRoot),
      contextLookupMs: Date.now() - contextStartedAt,
      startedAt,
      preparedAt: new Date()
    })));
  } else if (action === '阶段') {
    print(compactTask(moveTaskStage({
      stateRoot: args['state-root'],
      taskId: required('task-id'),
      name: required('name')
    })));
  } else if (action === '交付') {
    if (args['skip-checks'] && !args.risk) {
      throw new Error('跳过自动验证时必须通过 --risk 说明原因和残留风险');
    }
    const current = showTask({
      stateRoot: args['state-root'],
      taskId: required('task-id')
    }).task;
    const requestedProfile = profile(args.profile ?? current.checkProfile);
    const namingCheck = validateIncrementalNaming(current);
    const check = runChecks(current, requestedProfile);
    check.results.unshift(namingCheck);
    const evidence = taskEvidence(current);
    assertEvidenceWithinScope(current, evidence);
    const result = recordDelivery({
      stateRoot: args['state-root'],
      taskId: current.taskId,
      check,
      changedFiles: evidence ? evidence.files.map((item) => item.path) : check.changedFiles,
      evidence,
      note: args.note,
      residualRisk: args.risk,
      knowledgeExperience: args['knowledge-experience'],
      knowledgeTrigger: args['knowledge-trigger'],
      knowledgeRootCause: args['knowledge-root-cause'],
      knowledgeAction: args['knowledge-action'],
      knowledgeVerification: args['knowledge-verification'],
      knowledgeBoundary: args['knowledge-boundary'],
      knowledgeKeywords: commaList(args['knowledge-keywords'])
    });
    print(compactDelivery(result));
    if (check.status === 'failed') {
      process.exitCode = 1;
    }
  } else if (action === '验收') {
    const decision = required('decision');
    const current = showTask({
      stateRoot: args['state-root'],
      taskId: required('task-id')
    }).task;
    const latestEvidence = current.deliveries.at(-1)?.evidence;
    print(compactTask(acceptTask({
      stateRoot: args['state-root'],
      taskId: current.taskId,
      decision: decision === '通过' ? 'passed' : decision === '退回' ? 'rejected' : decision,
      note: args.note,
      evidenceFingerprint: latestEvidence
        ? currentEvidenceFingerprint(current, latestEvidence.files)
        : null
    })));
  } else if (action === '查看') {
    print(compactTask(showTask({
      stateRoot: args['state-root'],
      taskId: required('task-id')
    })));
  } else if (action === '列表') {
    const result = listActiveTasks({ stateRoot: args['state-root'] });
    print({
      '进行中数量': result.tasks.length,
      '任务': result.tasks.map((task) => ({
        '任务编号': task.taskId,
        '状态': task.status,
        '摘要': task.summary,
        '当前阶段': task.currentStage?.name ?? null,
        '开始时间': task.startedAt
      }))
    });
  } else if (action === '汇总') {
    print(chineseReport(taskReport({ stateRoot: args['state-root'] })));
  } else if (action === '减重') {
    print(chineseUsage(usageReport({ stateRoot: args['state-root'] })));
  } else if (action === '取消') {
    print(compactTask(cancelTask({
      stateRoot: args['state-root'],
      taskId: required('task-id'),
      note: args.note
    })));
  } else {
    help();
  }
} catch (error) {
  console.error('轻量任务失败: ' + error.message);
  process.exitCode = 1;
}
