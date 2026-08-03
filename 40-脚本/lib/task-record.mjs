import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './atomic-file.mjs';
import { SYSTEM_ROOT } from './registry.mjs';

const TASK_ID_PATTERN = /^task-[0-9]{17}-[a-f0-9]{8}$/;
const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const STAGE_NAMES = new Set(['需求理解', '加载能力', '编码']);
const TERMINAL_STATUSES = new Set(['已验收', '已取消']);

function iso(value = new Date()) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function durationMs(start, finish) {
  return Math.max(0, new Date(finish).getTime() - new Date(start).getTime());
}

function requiredText(value, name, maximum = 4000) {
  const result = String(value ?? '').trim();
  if (!result) {
    throw new Error('缺少' + name);
  }
  if (result.length > maximum || /[\0\r\n]/.test(result)) {
    throw new Error(name + '过长或包含换行');
  }
  return result;
}

function optionalText(value, maximum = 4000) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  return requiredText(value, '文本', maximum);
}

function statePaths(stateRoot) {
  const root = path.resolve(stateRoot ?? path.join(SYSTEM_ROOT, '80-运行记录'));
  return {
    root,
    active: path.join(root, '进行中'),
    pending: path.join(root, '.pending'),
    history: path.join(root, '历史.jsonl')
  };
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
    // 无法解析时继续使用规范化后的绝对路径。
  }
  return path.join(current, ...suffix);
}

function pathContains(parentPath, childPath) {
  const relative = path.relative(comparablePath(parentPath), comparablePath(childPath));
  return relative === ''
    || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function taskPath(paths, taskId) {
  if (!TASK_ID_PATTERN.test(taskId ?? '')) {
    throw new Error('任务编号无效');
  }
  return path.join(paths.active, taskId + '.json');
}

function writeTask(paths, task) {
  atomicWriteFile(
    taskPath(paths, task.taskId),
    JSON.stringify(task, null, 2) + '\n',
    paths.pending
  );
}

function readTask(paths, taskId) {
  const filePath = taskPath(paths, taskId);
  if (!fs.existsSync(filePath)) {
    throw new Error('未找到进行中的任务: ' + taskId);
  }
  const task = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (task.taskId !== taskId || TERMINAL_STATUSES.has(task.status)) {
    throw new Error('任务记录无效或已经结束');
  }
  return task;
}

function createTaskId(date = new Date()) {
  return 'task-' + date.toISOString().replace(/[-:.TZ]/g, '')
    + '-' + crypto.randomUUID().slice(0, 8);
}

function compactContext(result = {}) {
  const context = result.context ?? result;
  return {
    kind: context.kind ?? 'transient',
    gitRoot: context.gitRoot ?? null,
    branch: context.branch ?? null,
    head: context.head ?? null,
    projectId: context.project?.id ?? null,
    projectPath: typeof context.project?.path === 'string'
      ? path.resolve(context.project.path)
      : null,
    moduleId: context.module?.id ?? null,
    templateId: context.template?.id ?? null,
    role: context.module?.role ?? context.template?.role ?? result.role ?? null,
    filesToRead: Array.isArray(result.filesToRead) ? result.filesToRead : [],
    skills: Array.isArray(result.skills)
      ? result.skills.map((item) => ({ name: item.name, path: item.path }))
      : [],
    experiences: Array.isArray(result.experiences ?? result.experienceCandidates)
      ? (result.experiences ?? result.experienceCandidates).map((item) => ({
        sourceTaskId: item.sourceTaskId,
        title: item.title,
        trigger: item.trigger,
        rootCause: item.rootCause,
        actions: item.actions,
        verification: item.verification,
        boundaries: item.boundaries,
        keywords: item.keywords
      }))
      : []
  };
}

function compactBaseline(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }
  return {
    gitRoot: typeof value.gitRoot === 'string' ? value.gitRoot : null,
    head: typeof value.head === 'string' ? value.head : null,
    files: Array.isArray(value.files)
      ? value.files.map((item) => ({
        path: String(item.path),
        status: String(item.status ?? ''),
        hash: typeof item.hash === 'string' ? item.hash : null
      }))
      : []
  };
}

function compactEvidence(value) {
  if (!value || typeof value !== 'object' || typeof value.fingerprint !== 'string') {
    return null;
  }
  return {
    fingerprint: value.fingerprint,
    files: Array.isArray(value.files)
      ? value.files.map((item) => ({
        path: String(item.path),
        hash: typeof item.hash === 'string' ? item.hash : null
      }))
      : []
  };
}

function closeCurrentStage(task, finishedAt) {
  if (!task.currentStage) {
    return;
  }
  task.stages.push({
    name: task.currentStage.name,
    startedAt: task.currentStage.startedAt,
    finishedAt,
    durationMs: durationMs(task.currentStage.startedAt, finishedAt)
  });
  task.currentStage = null;
}

function summedStageMs(task, name) {
  return task.stages
    .filter((item) => item.name === name)
    .reduce((total, item) => total + item.durationMs, 0);
}

function updateTimings(task, at) {
  task.timingsMs = {
    contextLookup: task.contextLookupMs,
    requirementUnderstanding: summedStageMs(task, '需求理解'),
    capabilityLoading: summedStageMs(task, '加载能力'),
    coding: summedStageMs(task, '编码'),
    verification: task.deliveries.reduce((total, item) => total + item.checkDurationMs, 0),
    waitingForAcceptance: task.acceptanceWaitMs ?? 0,
    total: durationMs(task.startedAt, at)
  };
}

function historyRows(paths) {
  if (!fs.existsSync(paths.history)) {
    return [];
  }
  return fs.readFileSync(paths.history, 'utf8').split(/\r?\n/)
    .filter(Boolean)
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error('历史记录第 ' + (index + 1) + ' 行不是有效 JSON');
      }
    });
}

function writeProjectExperience(task) {
  if (!PROJECT_ID_PATTERN.test(task.knowledgeExperience.projectId)) {
    throw new Error('项目经验的项目编号无效');
  }
  const projectRoot = task.context.projectPath;
  if (!projectRoot || !fs.existsSync(projectRoot) || !fs.statSync(projectRoot).isDirectory()) {
    throw new Error('无法确定经验所属的项目仓库');
  }
  if (task.context.gitRoot && !pathContains(task.context.gitRoot, projectRoot)) {
    throw new Error('项目经验目录不在已确认的项目仓库内');
  }
  const experienceRoot = path.join(projectRoot, '.ai', '30-经验');
  if (!pathContains(projectRoot, experienceRoot)) {
    throw new Error('项目经验目录越出项目仓库');
  }
  const filePath = path.join(experienceRoot, task.taskId + '.json');
  const content = JSON.stringify(task.knowledgeExperience, null, 2) + '\n';
  if (fs.existsSync(filePath)) {
    if (fs.readFileSync(filePath, 'utf8') !== content) {
      throw new Error('同一来源任务已经存在内容不同的项目经验');
    }
    return filePath;
  }
  const pendingRoot = path.join(experienceRoot, '.pending');
  atomicWriteFile(filePath, content, pendingRoot, { replace: false });
  try {
    fs.rmdirSync(pendingRoot);
  } catch {
    // 并发写入或残留临时文件不影响已经发布的经验。
  }
  return filePath;
}

function archiveTask(paths, task) {
  const experienceFile = task.status === '已验收' && task.knowledgeExperience?.projectId
    ? writeProjectExperience(task)
    : null;
  fs.mkdirSync(paths.root, { recursive: true });
  fs.appendFileSync(paths.history, JSON.stringify(task) + '\n', 'utf8');
  fs.rmSync(taskPath(paths, task.taskId));
  return experienceFile;
}

function knowledgeExperience(task, delivery, options) {
  const title = optionalText(options.knowledgeExperience);
  if (!title) {
    return null;
  }
  if (delivery.checkStatus !== 'passed') {
    throw new Error('只有自动验证通过的交付才能形成项目经验');
  }
  if (!task.context.projectId) {
    throw new Error('项目经验必须先归属到已登记项目');
  }
  if (!task.context.projectPath) {
    throw new Error('项目经验必须能够写回对应项目仓库');
  }
  const keywords = Array.isArray(options.knowledgeKeywords)
    ? [...new Set(options.knowledgeKeywords.map((item) => String(item).trim()).filter(Boolean))]
    : [];
  if (keywords.length === 0) {
    throw new Error('项目经验至少需要一个检索关键词');
  }
  const verificationChecks = delivery.checks
    .filter((check) => check.status === 0 && !check.error)
    .map((check) => check.name);
  return {
    schemaVersion: 1,
    scope: 'project',
    projectId: task.context.projectId,
    moduleId: task.context.moduleId,
    templateId: task.context.templateId,
    title,
    triggers: {
      description: requiredText(options.knowledgeTrigger, '经验触发现象'),
      keywords: keywords.slice(0, 12)
    },
    rootCause: requiredText(options.knowledgeRootCause, '经验根因'),
    actions: requiredText(options.knowledgeAction, '经验处理方法'),
    verification: {
      requirements: requiredText(options.knowledgeVerification, '经验验证要求'),
      checks: verificationChecks
    },
    boundaries: requiredText(options.knowledgeBoundary, '经验适用边界'),
    evidence: {
      sourceTaskId: task.taskId,
      sourceDelivery: delivery.number,
      createdAt: delivery.deliveredAt,
      checks: verificationChecks
    }
  };
}

function average(values) {
  return values.length === 0
    ? null
    : Math.round(values.reduce((total, value) => total + value, 0) / values.length);
}

function median(values) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round((sorted[middle - 1] + sorted[middle]) / 2)
    : sorted[middle];
}

export function createTaskRecord(options = {}) {
  const paths = statePaths(options.stateRoot);
  const startedAt = iso(options.startedAt ?? new Date());
  const preparedAt = iso(options.preparedAt ?? new Date());
  const verificationBudgetMs = Number(options.verificationBudgetMs ?? 300000);
  if (!Number.isFinite(verificationBudgetMs) || verificationBudgetMs <= 0) {
    throw new Error('普通任务验证预算必须是大于零的毫秒数');
  }
  const riskLevel = String(options.riskLevel ?? 'normal');
  if (!['normal', 'high'].includes(riskLevel)) {
    throw new Error('任务风险等级只能是 normal 或 high');
  }
  const riskReason = optionalText(options.riskReason);
  if (riskLevel === 'high' && !riskReason) {
    throw new Error('高风险任务必须说明升级原因');
  }
  const continuousVerification = options.continuousVerification === true;
  const continuationNote = optionalText(options.continuationNote);
  if (continuousVerification && !continuationNote) {
    throw new Error('持续验证授权必须记录用户授权说明');
  }
  const task = {
    schemaVersion: 3,
    taskId: options.taskId ?? createTaskId(new Date(preparedAt)),
    status: '进行中',
    summary: requiredText(options.summary, '任务摘要'),
    acceptanceCriteria: optionalText(options.acceptanceCriteria),
    authorizedScope: optionalText(options.authorizedScope),
    cwd: path.resolve(options.cwd ?? process.cwd()),
    checkProfile: String(options.checkProfile ?? 'standard'),
    startedAt,
    preparedAt,
    deliveredAt: null,
    finishedAt: null,
    context: compactContext(options.context),
    baseline: compactBaseline(options.baseline),
    verificationPolicy: {
      budgetMs: Math.round(verificationBudgetMs),
      riskLevel,
      riskReason,
      continuous: continuousVerification,
      continuationNote
    },
    contextLookupMs: Math.max(0, Number(options.contextLookupMs ?? 0)),
    currentStage: { name: '需求理解', startedAt },
    stages: [],
    deliveries: [],
    deliveryCount: 0,
    userRejectCount: 0,
    reworkCount: 0,
    firstPass: null,
    acceptanceWaitMs: 0,
    residualRisk: null,
    knowledgeExperience: null,
    resultNote: null,
    timingsMs: null
  };
  writeTask(paths, task);
  return { task, filePath: taskPath(paths, task.taskId), stateRoot: paths.root };
}

export function moveTaskStage(options = {}) {
  const paths = statePaths(options.stateRoot);
  const task = readTask(paths, options.taskId);
  const name = requiredText(options.name, '阶段名称', 20);
  if (!STAGE_NAMES.has(name)) {
    throw new Error('阶段只能是：需求理解、加载能力、编码');
  }
  const changedAt = iso(options.at ?? new Date());
  if (task.currentStage?.name !== name) {
    closeCurrentStage(task, changedAt);
    task.currentStage = { name, startedAt: changedAt };
  }
  if (task.status === '等待验收' && name === '编码') {
    task.status = '需要修改';
  }
  updateTimings(task, changedAt);
  writeTask(paths, task);
  return { task, filePath: taskPath(paths, task.taskId), stateRoot: paths.root };
}

export function recordDelivery(options = {}) {
  const paths = statePaths(options.stateRoot);
  const task = readTask(paths, options.taskId);
  const check = options.check ?? {};
  const checkStartedAt = iso(check.startedAt ?? new Date());
  const checkFinishedAt = iso(check.finishedAt ?? new Date());
  const checkStatus = String(check.status ?? 'unavailable');
  if (!['passed', 'failed', 'skipped', 'unavailable'].includes(checkStatus)) {
    throw new Error('验证状态无效');
  }
  closeCurrentStage(task, checkStartedAt);
  const evidence = compactEvidence(options.evidence);
  const delivery = {
    number: task.deliveryCount + 1,
    deliveredAt: checkFinishedAt,
    checkProfile: String(check.profile ?? task.checkProfile),
    checkStatus,
    checkDurationMs: Math.max(
      0,
      Number(check.durationMs ?? durationMs(checkStartedAt, checkFinishedAt))
    ),
    checks: Array.isArray(check.results) ? check.results : [],
    changedFiles: evidence
      ? evidence.files.map((item) => item.path)
      : Array.isArray(options.changedFiles) ? options.changedFiles : [],
    evidence,
    verificationFingerprint: optionalText(options.verificationFingerprint),
    verificationBaseFingerprint: optionalText(options.verificationBaseFingerprint),
    verificationCycle: Number.isInteger(options.verificationCycle)
      ? options.verificationCycle
      : null,
    planFingerprint: optionalText(options.planFingerprint),
    planCacheable: options.planCacheable === true,
    checkReused: options.checkReused === true,
    reusedFromDelivery: Number.isInteger(options.reusedFromDelivery)
      ? options.reusedFromDelivery
      : null,
    inputChange: options.inputChange
      ? {
        type: requiredText(options.inputChange.type, '验证输入变化类型', 100),
        reason: requiredText(options.inputChange.reason, '验证输入变化原因', 500)
      }
      : null,
    diagnosticRetry: options.diagnosticRetry === true,
    retryReason: optionalText(options.retryReason),
    upgradeReasons: Array.isArray(options.upgradeReasons)
      ? options.upgradeReasons.map((item) => requiredText(item, '高风险触发原因', 500))
      : [],
    riskWarnings: Array.isArray(options.riskWarnings)
      ? options.riskWarnings.map((item) => requiredText(item, '风险提示', 500))
      : [],
    upgradeReason: optionalText(options.upgradeReason),
    evidenceSummary: optionalText(options.evidenceSummary),
    unverifiedItems: Array.isArray(options.unverifiedItems)
      ? options.unverifiedItems.map((item) => requiredText(item, '未验证项', 500))
      : [],
    failure: optionalText(check.failure),
    stopReason: optionalText(options.stopReason, 100),
    note: optionalText(options.note),
    residualRisk: optionalText(options.residualRisk),
    knowledgeExperience: null
  };
  delivery.knowledgeExperience = knowledgeExperience(task, delivery, options);
  task.deliveries.push(delivery);
  task.deliveryCount = delivery.number;
  task.deliveredAt = checkFinishedAt;
  task.resultNote = delivery.note;
  task.residualRisk = delivery.residualRisk;
  task.knowledgeExperience = delivery.knowledgeExperience;
  if (checkStatus === 'unavailable' && delivery.stopReason === 'budget') {
    task.status = '等待用户决定';
    task.currentStage = null;
  } else if (checkStatus === 'failed' || checkStatus === 'unavailable') {
    task.status = '需要修改';
    task.reworkCount += 1;
    task.currentStage = { name: '编码', startedAt: checkFinishedAt };
  } else {
    task.status = '等待验收';
    task.currentStage = null;
  }
  task.reworkCount = Math.max(task.reworkCount, task.deliveryCount - 1);
  updateTimings(task, checkFinishedAt);
  writeTask(paths, task);
  return { task, delivery, filePath: taskPath(paths, task.taskId), stateRoot: paths.root };
}

export function acceptTask(options = {}) {
  const paths = statePaths(options.stateRoot);
  const task = readTask(paths, options.taskId);
  const decision = String(options.decision ?? '');
  if (!['passed', 'rejected'].includes(decision)) {
    throw new Error('验收决定只能是通过或退回');
  }
  const decidedAt = iso(options.at ?? new Date());
  const latest = task.deliveries.at(-1);
  if (!latest || !['passed', 'skipped'].includes(latest.checkStatus)) {
    throw new Error('只有已经交付且未被验证判定失败的任务才能验收');
  }
  if (decision === 'passed'
    && latest.evidence?.fingerprint
    && options.evidenceFingerprint !== latest.evidence.fingerprint) {
    throw new Error('交付后的目标文件已经变化，必须重新验证和交付');
  }
  task.acceptanceWaitMs += durationMs(task.deliveredAt, decidedAt);
  task.acceptance = {
    decision,
    decidedAt,
    note: optionalText(options.note)
  };
  if (decision === 'rejected') {
    task.status = '需要修改';
    task.userRejectCount += 1;
    task.reworkCount += 1;
    task.currentStage = { name: '编码', startedAt: decidedAt };
    updateTimings(task, decidedAt);
    writeTask(paths, task);
    return { task, filePath: taskPath(paths, task.taskId), stateRoot: paths.root };
  }
  task.status = '已验收';
  task.finishedAt = decidedAt;
  task.firstPass = task.deliveryCount === 1 && task.userRejectCount === 0;
  updateTimings(task, decidedAt);
  const experienceFile = archiveTask(paths, task);
  return { task, filePath: null, experienceFile, stateRoot: paths.root };
}

export function cancelTask(options = {}) {
  const paths = statePaths(options.stateRoot);
  const task = readTask(paths, options.taskId);
  const cancelledAt = iso(options.at ?? new Date());
  closeCurrentStage(task, cancelledAt);
  task.status = '已取消';
  task.finishedAt = cancelledAt;
  task.resultNote = optionalText(options.note) ?? '用户取消';
  updateTimings(task, cancelledAt);
  archiveTask(paths, task);
  return { task, filePath: null, stateRoot: paths.root };
}

export function showTask(options = {}) {
  const paths = statePaths(options.stateRoot);
  return { task: readTask(paths, options.taskId), stateRoot: paths.root };
}

export function listActiveTasks(options = {}) {
  const paths = statePaths(options.stateRoot);
  if (!fs.existsSync(paths.active)) {
    return { tasks: [], stateRoot: paths.root };
  }
  const tasks = fs.readdirSync(paths.active)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(fs.readFileSync(path.join(paths.active, name), 'utf8')))
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  return { tasks, stateRoot: paths.root };
}

export function taskReport(options = {}) {
  const paths = statePaths(options.stateRoot);
  const history = historyRows(paths);
  const accepted = history.filter((task) => task.status === '已验收');
  const active = listActiveTasks({ stateRoot: paths.root }).tasks;
  const firstPass = accepted.filter((task) => task.firstPass === true).length;
  const stageKeys = [
    'contextLookup',
    'requirementUnderstanding',
    'capabilityLoading',
    'coding',
    'verification',
    'waitingForAcceptance'
  ];
  const averageStageMs = Object.fromEntries(stageKeys.map((key) => [
    key,
    average(accepted.map((task) => task.timingsMs?.[key]).filter(Number.isFinite))
  ]));
  const bottleneck = Object.entries(averageStageMs)
    .filter(([, value]) => Number.isFinite(value))
    .sort((left, right) => right[1] - left[1])[0] ?? null;
  return {
    generatedAt: new Date().toISOString(),
    taskCount: history.length + active.length,
    activeCount: active.length,
    acceptedCount: accepted.length,
    cancelledCount: history.filter((task) => task.status === '已取消').length,
    firstPassCount: firstPass,
    firstPassRate: accepted.length === 0 ? null : Number((firstPass / accepted.length).toFixed(4)),
    reworkTaskCount: accepted.filter((task) => task.reworkCount > 0).length,
    verificationExecutedCount: accepted.filter((task) => (
      task.deliveries.some((delivery) => delivery.checkStatus === 'passed')
    )).length,
    averageTotalMs: average(accepted.map((task) => task.timingsMs?.total).filter(Number.isFinite)),
    medianTotalMs: median(accepted.map((task) => task.timingsMs?.total).filter(Number.isFinite)),
    averageStageMs,
    bottleneck: bottleneck ? { stage: bottleneck[0], averageMs: bottleneck[1] } : null,
    stateRoot: paths.root
  };
}

function usageEntries(counts) {
  return [...counts.entries()]
    .map(([name, value]) => ({ name, ...value }))
    .sort((left, right) => right.selected - left.selected || left.name.localeCompare(right.name));
}

export function usageReport(options = {}) {
  const paths = statePaths(options.stateRoot);
  const accepted = historyRows(paths).filter((task) => task.status === '已验收');
  const skills = new Map();
  const files = new Map();
  const checks = new Map();
  let experienceCount = 0;
  let loadedExperienceCount = 0;

  for (const task of accepted) {
    for (const skill of task.context?.skills ?? []) {
      const current = skills.get(skill.name) ?? { selected: 0 };
      current.selected += 1;
      skills.set(skill.name, current);
    }
    for (const filePath of task.context?.filesToRead ?? []) {
      const current = files.get(filePath) ?? { selected: 0 };
      current.selected += 1;
      files.set(filePath, current);
    }
    loadedExperienceCount += task.context?.experiences?.length
      ?? task.context?.experienceCandidates?.length
      ?? 0;
    if (task.knowledgeExperience ?? task.knowledgeCandidate) {
      experienceCount += 1;
    }
    for (const delivery of task.deliveries ?? []) {
      if (delivery.checkReused) {
        continue;
      }
      for (const check of delivery.checks ?? []) {
        const current = checks.get(check.name) ?? { selected: 0, failed: 0 };
        current.selected += 1;
        if (check.status !== 0 || check.error) {
          current.failed += 1;
        }
        checks.set(check.name, current);
      }
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    acceptedTaskCount: accepted.length,
    skillUsage: usageEntries(skills),
    fileUsage: usageEntries(files),
    checkUsage: usageEntries(checks),
    experienceCount,
    loadedExperienceCount,
    stateRoot: paths.root
  };
}
