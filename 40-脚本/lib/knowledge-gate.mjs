import fs from 'node:fs';
import path from 'node:path';
import { loadRegistry } from './registry.mjs';

const STRONG_DECISIONS = new Set(['candidate', 'validated', 'promoted']);
const PRIOR_DECISIONS = new Set(['candidate', 'validated', 'promoted']);
const TASK_ID_PATTERN = /^task-[a-z0-9][a-z0-9._-]{0,127}$/i;
const PROPOSAL_ID_PATTERN = /^evo-[a-z0-9][a-z0-9._-]{0,127}$/i;

function pathContains(parentPath, childPath) {
  const relative = path.relative(parentPath, childPath);
  return relative === ''
    || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function readStateJson(stateRoot, relativeParts, label) {
  if (typeof stateRoot !== 'string' || !fs.existsSync(stateRoot)
    || !fs.statSync(stateRoot).isDirectory()) {
    throw new Error('stateRoot 不是可访问目录');
  }
  const root = path.resolve(stateRoot);
  const filePath = path.resolve(root, ...relativeParts);
  if (!pathContains(root, filePath) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()
    || !pathContains(fs.realpathSync(root), fs.realpathSync(filePath))) {
    throw new Error(label + '不存在或越过 stateRoot: ' + filePath);
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(label + '无法解析: ' + error.message);
  }
}

function canonicalDirectory(directoryPath, label) {
  if (typeof directoryPath !== 'string' || !directoryPath
    || !fs.existsSync(directoryPath) || !fs.statSync(directoryPath).isDirectory()) {
    throw new Error(label + '不是可访问目录');
  }
  const realPath = fs.realpathSync(directoryPath).replaceAll('\\', '/');
  return process.platform === 'win32' ? realPath.toLowerCase() : realPath;
}

function errorIsEmpty(value) {
  return value === null
    || value === undefined
    || value === ''
    || (typeof value === 'object' && value.bytes === 0 && value.sha256 === null);
}

function assertAllGreen(checks, summary, provenance, label) {
  if (provenance !== 'internal-execution') {
    throw new Error(label + '必须由 TaskRun 内部实际执行检查，不能使用外部 checks-file');
  }
  if (!summary || summary.confidence !== 'actual'
    || !Number.isInteger(summary.total) || summary.total < 1
    || summary.passed !== summary.total) {
    throw new Error(label + '必须包含 actual 且全部通过的非空检查摘要');
  }
  if (!checks || checks.mode !== 'execute' || checks.status !== 'passed' || checks.ok !== true
    || !Array.isArray(checks.results) || checks.results.length !== summary.total
    || checks.results.some((result) => result.status !== 0 || !errorIsEmpty(result.error))) {
    throw new Error(label + '的内部检查明细不完整或并非全部通过');
  }
}

function registeredIdentity(task, scope, registry) {
  const context = task.context?.context;
  if (!context || context.kind === 'transient') {
    throw new Error(scope + ' 知识决策需要注册表中已核验的项目或模板身份');
  }
  const entry = scope === 'project' ? context.project : context.template;
  if (!entry || typeof entry.id !== 'string' || !entry.id
    || typeof entry.path !== 'string' || !entry.path) {
    throw new Error(scope + ' 知识决策缺少注册表身份或登记根目录');
  }
  const records = scope === 'project' ? registry.projects?.projects : registry.templates?.templates;
  const registered = Array.isArray(records)
    ? records.find((item) => item.id === entry.id && item.enabled)
    : null;
  const registeredPath = registered ? registry.localPaths?.[registered.localPathKey] : null;
  if (!registered || !registeredPath) {
    throw new Error(scope + ' 知识决策身份当前未在注册表中启用或缺少本机路径');
  }
  const contextRoot = canonicalDirectory(entry.path, scope + ' TaskRun 登记根目录');
  const registryRoot = canonicalDirectory(registeredPath, scope + ' 当前注册表根目录');
  if (contextRoot !== registryRoot) {
    throw new Error(scope + ' TaskRun 身份与当前注册表根目录不一致');
  }
  return {
    scope,
    id: entry.id,
    root: registryRoot
  };
}

function taskIdentity(task, scope, registry) {
  const identity = registeredIdentity(task, scope, registry);
  const taskType = task.classification?.taskType?.value ?? null;
  if (typeof taskType !== 'string' || !taskType) {
    throw new Error(scope + ' 知识决策缺少可比较的 taskType cohort');
  }
  return { ...identity, taskType };
}

function assertSameCohort(current, prior, scope, taskId, registry) {
  const priorIdentity = taskIdentity(prior, scope, registry);
  if (priorIdentity.id !== current.id
    || priorIdentity.root !== current.root
    || priorIdentity.taskType !== current.taskType) {
    throw new Error('TaskRun 不属于相同 ' + scope + '/taskType cohort: ' + taskId);
  }
}

function referencedTaskIds(evidence) {
  const taskIds = [];
  for (const item of Array.isArray(evidence) ? evidence : []) {
    if (item?.kind !== 'task-run') {
      continue;
    }
    if (!TASK_ID_PATTERN.test(item.taskId ?? '')) {
      throw new Error('knowledge evidence 中的 task-run taskId 无效');
    }
    taskIds.push(item.taskId);
  }
  return [...new Set(taskIds)];
}

function assertPriorEvidence({ task, scope, stateRoot, evidence, registry }) {
  const currentIdentity = taskIdentity(task, scope, registry);
  const taskIds = referencedTaskIds(evidence);
  if (taskIds.includes(task.taskId)) {
    throw new Error('validated/promoted 的 task-run 证据必须引用当前任务之前的独立 TaskRun');
  }
  if (taskIds.length < 1) {
    throw new Error('validated/promoted 至少需要一个先前 TaskRun；连同当前任务共至少两个 taskId');
  }
  for (const taskId of taskIds) {
    const prior = readStateJson(
      stateRoot,
      ['task-runs', taskId + '.json'],
      'TaskRun 证据 ' + taskId
    );
    if (prior.taskId !== taskId || prior.status !== 'completed') {
      throw new Error('TaskRun 证据身份不一致或未完成: ' + taskId);
    }
    if (!PRIOR_DECISIONS.has(prior.knowledge?.decision) || prior.knowledge?.scope !== scope) {
      throw new Error('TaskRun 证据未形成同作用域候选或更高等级知识: ' + taskId);
    }
    assertSameCohort(currentIdentity, prior, scope, taskId, registry);
    assertAllGreen(
      prior.execution?.checks,
      prior.execution?.checkSummary,
      prior.execution?.checkProvenance,
      'TaskRun 证据 ' + taskId
    );
  }
  return taskIds;
}

function assertPromotedProposal({ task, scope, stateRoot, identity }) {
  const proposalId = task.evolution?.proposalId ?? null;
  if (!PROPOSAL_ID_PATTERN.test(proposalId ?? '')) {
    throw new Error('promoted 必须关联在 TaskRun start 时记录的有效 proposalId');
  }
  const proposal = readStateJson(
    stateRoot,
    ['evolution', 'proposals', proposalId + '.json'],
    '演化提案 ' + proposalId
  );
  if (proposal.proposalId !== proposalId || proposal.status !== 'promoted'
    || proposal.decision?.verdict !== 'promote') {
    throw new Error('promoted 需要同 stateRoot 中真实且已晋升的演化提案');
  }
  if (proposal.target?.scope !== scope) {
    throw new Error('演化提案作用域与 knowledge scope 不一致');
  }
  if (!proposal.candidate?.variant || proposal.candidate.variant !== task.variant) {
    throw new Error('TaskRun variant 必须与已晋升提案的 candidate variant 一致');
  }
  if (!proposal.activation || typeof proposal.activation.promotionCommit !== 'string'
    || !/^[a-f0-9]{40,64}$/i.test(proposal.activation.promotionCommit)) {
    throw new Error('已晋升提案缺少真实 promotion commit');
  }
  const activationRoot = canonicalDirectory(
    proposal.activation.repositoryRoot,
    '演化提案 activation.repositoryRoot'
  );
  if (activationRoot !== identity.root) {
    throw new Error('演化提案晋升仓库与注册表作用域根目录不一致');
  }
  const activationChecks = proposal.activation.checks;
  if (!activationChecks || activationChecks.processStatus !== 0
    || activationChecks.ok !== true
    || !Array.isArray(activationChecks.results) || activationChecks.results.length < 1
    || activationChecks.results.some((result) => result.status !== 0 || !errorIsEmpty(result.error))) {
    throw new Error('已晋升提案缺少全部通过的 activation checks');
  }
}

export function assertKnowledgeDecisionGate(options = {}) {
  const decision = options.decision ?? null;
  if (!STRONG_DECISIONS.has(decision)) {
    return { gated: false, priorTaskIds: [] };
  }
  if (options.status !== 'completed') {
    throw new Error(decision + ' 只允许用于 completed TaskRun');
  }
  const scope = options.scope ?? null;
  if (scope === 'universal') {
    throw new Error('universal 强知识决策的跨模板证据规则尚未定义，已失败关闭');
  }
  if (!['project', 'template'].includes(scope)) {
    throw new Error(decision + ' 需要 project 或 template knowledge scope');
  }
  const registry = options.registry ?? loadRegistry();
  const identity = taskIdentity(options.task, scope, registry);
  assertAllGreen(
    options.checks,
    options.checkSummary,
    options.checkProvenance,
    '当前 TaskRun'
  );
  const priorTaskIds = decision === 'candidate'
    ? []
    : assertPriorEvidence({
      task: options.task,
      scope,
      stateRoot: options.stateRoot,
      evidence: options.evidence,
      registry
    });
  if (decision === 'promoted') {
    assertPromotedProposal({
      task: options.task,
      scope,
      stateRoot: options.stateRoot,
      identity
    });
  }
  return { gated: true, priorTaskIds };
}

export function assertTaskId(taskId) {
  if (!TASK_ID_PATTERN.test(taskId ?? '')) {
    throw new Error('taskId 格式无效');
  }
  return taskId;
}
