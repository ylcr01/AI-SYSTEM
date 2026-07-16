import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { aggregateRecords, groupByCohort, readOutcomeRecords } from './evaluation.mjs';
import { assertEvolutionTargetsAllowed } from './authority-baseline.mjs';
import { findGitRoot, runGit, SYSTEM_ROOT } from './registry.mjs';
import { readTaskRun } from './task-run-store.mjs';

const TARGET_TYPES = new Set(['workflow', 'skill', 'policy', 'check', 'knowledge', 'template']);
const SCOPES = new Set(['project', 'template', 'system']);
const RISKS = new Set(['low', 'medium', 'high']);
const EVIDENCE_STATUSES = new Set(['completed', 'failed', 'blocked']);
const HIGHER_IS_BETTER = new Set([
  'completionRate',
  'firstPassRate',
  'verificationPassRate',
  'templateMatchRate'
]);
const LOWER_IS_BETTER = new Set([
  'averageRework',
  'averageUserCorrections',
  'averageDurationMs',
  'averageKnowledgeFiles'
]);

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function hashFile(filePath) {
  return hash(fs.readFileSync(filePath));
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function readJson(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error('文件不存在: ' + filePath);
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function reportRoot(stateRoot, explicitRoot) {
  if (explicitRoot) {
    return path.resolve(explicitRoot);
  }
  const defaultStateRoot = path.join(SYSTEM_ROOT, '80-运行状态');
  return path.resolve(stateRoot).toLowerCase() === path.resolve(defaultStateRoot).toLowerCase()
    ? path.join(SYSTEM_ROOT, '90-报告', 'evolution')
    : path.join(stateRoot, 'evolution-reports');
}

function renderProposalMarkdown(proposal, experiment = null) {
  const expectedMetrics = proposal.expectedMetrics ?? [];
  const evidenceItems = proposal.evidence ?? [];
  const targetFiles = proposal.target?.files ?? [];
  const lines = [
    '# 自适应演化提案 ' + proposal.proposalId,
    '',
    '- 状态：`' + proposal.status + '`',
    '- 风险：`' + (proposal.risk ?? 'unavailable') + '`',
    '- 目标：`' + (proposal.target?.type ?? 'unavailable') + '/' + (proposal.target?.scope ?? 'unavailable') + '`',
    '- 创建时间：' + (proposal.createdAt ?? 'unavailable'),
    '- 更新时间：' + (proposal.updatedAt ?? 'unavailable'),
    '- 状态说明：' + (proposal.statusReason ?? 'unavailable'),
    '',
    '## 问题与假设',
    '',
    '- 问题：' + (proposal.problem ?? 'unavailable'),
    '- 假设：' + (proposal.hypothesis ?? 'unavailable'),
    '- 预期指标：' + (expectedMetrics.length > 0 ? expectedMetrics.join(', ') : 'unavailable'),
    '',
    '## 证据任务',
    ''
  ];
  if (evidenceItems.length === 0) {
    lines.push('- 无');
  } else {
    for (const evidence of evidenceItems) {
      lines.push('- `' + evidence.taskId + '`：' + evidence.status + '，variant=' + evidence.variant);
    }
  }
  lines.push('', '## 目标文件', '');
  for (const target of targetFiles) {
    lines.push('- `' + target.path + '`：`' + target.sha256 + '`');
  }
  lines.push('', '## 评测与决策', '');
  if (!proposal.decision) {
    lines.push('- 结论：unavailable');
  } else {
    lines.push('- 结论：`' + proposal.decision.verdict + '`');
    lines.push('- 原因：' + proposal.decision.reason);
    lines.push('- 关联 taskId：' + (proposal.decision.taskIds?.map((taskId) => '`' + taskId + '`').join(', ') || '无'));
  }
  if (experiment) {
    lines.push('- 实验：`' + experiment.experimentId + '`');
    lines.push('- 样本门槛：每个 variant ' + experiment.minimumSamples + ' 个');
    lines.push('- 可比 cohort：' + experiment.comparisons.length);
    lines.push('- 证据不足 cohort：' + experiment.insufficient.length);
  }
  lines.push('', '## 晋升与回滚', '');
  if (!proposal.activation) {
    lines.push('- 尚未晋升。');
  } else {
    lines.push('- 晋升提交：`' + proposal.activation.promotionCommit + '`');
    lines.push('- 回滚提交：' + (proposal.activation.rollbackCommit ? '`' + proposal.activation.rollbackCommit + '`' : '无'));
    lines.push('- 晋升检查：' + (proposal.activation.checks?.ok === true ? '通过' : '未通过'));
    if (proposal.activation.rollbackChecks) {
      lines.push('- 回滚检查：' + (proposal.activation.rollbackChecks.ok === true ? '通过' : '未通过'));
    }
  }
  lines.push('', '## 边界', '', '- 本报告只证明记录的结构、任务证据和检查结果，不自动证明长期工程效果。', '');
  return lines.join('\n');
}

function writeEvolutionReport(stateRoot, proposal, experiment, explicitRoot) {
  const root = reportRoot(stateRoot, explicitRoot);
  fs.mkdirSync(root, { recursive: true });
  const content = renderProposalMarkdown(proposal, experiment);
  const filePath = path.join(root, proposal.proposalId + '.md');
  fs.writeFileSync(filePath, content, 'utf8');
  fs.writeFileSync(path.join(root, 'latest.md'), content, 'utf8');
  return filePath;
}

function proposalPath(stateRoot, proposalId) {
  return path.join(stateRoot, 'evolution', 'proposals', proposalId + '.json');
}

function displayPath(filePath, cwd) {
  for (const root of [cwd, SYSTEM_ROOT]) {
    const relativePath = path.relative(root, filePath);
    if (!relativePath.startsWith('..') && !path.isAbsolute(relativePath)) {
      return relativePath.replaceAll('\\', '/') || '.';
    }
  }
  return filePath;
}

function splitValues(value) {
  if (!value) {
    return [];
  }
  return String(value).split(',').map((item) => item.trim()).filter(Boolean);
}

function requiredEvidence(scope) {
  if (scope === 'project') {
    return 1;
  }
  if (scope === 'template') {
    return 2;
  }
  return 3;
}

function loadEvidence(stateRoot, taskIds) {
  return taskIds.map((taskId) => {
    const filePath = path.join(stateRoot, 'task-runs', taskId + '.json');
    const task = readTaskRun({ stateRoot, taskId }).task;
    if (task.taskId !== taskId) {
      throw new Error('TaskRun 身份不一致: ' + taskId);
    }
    if (!EVIDENCE_STATUSES.has(task.status)) {
      throw new Error('TaskRun 尚不能作为演化证据: ' + taskId + ' (' + task.status + ')');
    }
    return {
      taskId,
      taskRunPath: filePath,
      status: task.status,
      variant: task.variant ?? 'baseline',
      taskType: task.classification?.taskType?.value ?? null,
      projectId: task.context?.context?.project?.id ?? null,
      moduleId: task.context?.context?.module?.id ?? null,
      templateId: task.context?.context?.template?.id ?? null,
      risk: task.classification?.risk?.value ?? null,
      complexity: task.classification?.complexity?.value ?? null,
      checks: task.execution?.checkSummary ?? null,
      finishedAt: task.finishedAt ?? null
    };
  });
}

function captureTargets(cwd, values) {
  return values.map((value) => path.resolve(cwd, value)).map((filePath) => {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw new Error('演化目标文件不存在: ' + filePath);
    }
    return {
      path: displayPath(filePath, cwd),
      absolutePath: filePath,
      sha256: hashFile(filePath),
      confidence: 'actual'
    };
  });
}

export function createProposal(options = {}) {
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const cwd = path.resolve(options.cwd ?? SYSTEM_ROOT);
  if (!TARGET_TYPES.has(options.targetType)) {
    throw new Error('targetType 值无效');
  }
  if (!SCOPES.has(options.scope)) {
    throw new Error('scope 值无效');
  }
  if (!RISKS.has(options.risk)) {
    throw new Error('risk 值无效');
  }
  if (!options.problem || !options.hypothesis) {
    throw new Error('problem 和 hypothesis 不能为空');
  }
  if (!options.rollbackPlan) {
    throw new Error('rollbackPlan 不能为空');
  }
  const targetFiles = splitValues(options.targetFiles);
  if (targetFiles.length === 0) {
    throw new Error('至少需要一个 target file');
  }
  const targets = captureTargets(cwd, targetFiles);
  assertEvolutionTargetsAllowed(targets);
  const taskIds = [...new Set(splitValues(options.evidenceTaskIds))];
  const evidence = loadEvidence(stateRoot, taskIds);
  const minimumEvidence = requiredEvidence(options.scope);
  const ready = evidence.length >= minimumEvidence;
  const proposalId = options.proposalId ?? 'evo-' + new Date().toISOString().replace(/[-:.TZ]/g, '')
    + '-' + crypto.randomUUID().slice(0, 8);
  const filePath = proposalPath(stateRoot, proposalId);
  if (fs.existsSync(filePath)) {
    throw new Error('演化提案已存在: ' + proposalId);
  }
  const baseFingerprint = hash(JSON.stringify(targets.map((target) => ({
    path: target.path,
    sha256: target.sha256
  }))));
  const proposal = {
    schemaVersion: 1,
    proposalId,
    createdAt: new Date().toISOString(),
    updatedAt: null,
    status: ready ? 'ready' : 'draft',
    statusReason: ready
      ? '已达到 ' + options.scope + ' 作用域的最低提案证据门槛'
      : '证据不足：需要 ' + minimumEvidence + ' 个，当前 ' + evidence.length + ' 个',
    target: {
      type: options.targetType,
      scope: options.scope,
      files: targets
    },
    problem: options.problem,
    hypothesis: options.hypothesis,
    evidence,
    baseline: {
      fingerprint: baseFingerprint,
      confidence: 'actual'
    },
    candidate: {
      ref: options.candidateRef ?? null,
      variant: options.candidateVariant ?? null
    },
    expectedMetrics: splitValues(options.expectedMetrics),
    risk: options.risk,
    evaluationPlan: options.evaluationPlan ?? null,
    rollbackPlan: options.rollbackPlan,
    decision: null,
    history: [
      {
        at: new Date().toISOString(),
        action: 'created',
        status: ready ? 'ready' : 'draft'
      }
    ]
  };
  writeJson(filePath, proposal);
  const reportPath = writeEvolutionReport(stateRoot, proposal, null, options.reportRoot);
  return { proposal, filePath, reportPath, stateRoot };
}

export function showProposal(options = {}) {
  if (!options.proposalId) {
    throw new Error('缺少 proposalId');
  }
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const filePath = proposalPath(stateRoot, options.proposalId);
  return { proposal: readJson(filePath), filePath, stateRoot };
}

export function listProposals(options = {}) {
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const root = path.join(stateRoot, 'evolution', 'proposals');
  const proposals = fs.existsSync(root)
    ? fs.readdirSync(root).filter((name) => name.endsWith('.json')).sort().map((name) => {
      return readJson(path.join(root, name));
    })
    : [];
  return {
    stateRoot,
    proposals: proposals.map((proposal) => ({
      proposalId: proposal.proposalId,
      status: proposal.status,
      target: proposal.target,
      risk: proposal.risk,
      createdAt: proposal.createdAt
    }))
  };
}

function compareMetric(metric, baseline, candidate) {
  const baselineValue = baseline[metric];
  const candidateValue = candidate[metric];
  if (!Number.isFinite(baselineValue) || !Number.isFinite(candidateValue)) {
    return {
      metric,
      baseline: baselineValue ?? null,
      candidate: candidateValue ?? null,
      result: 'unavailable'
    };
  }
  if (!HIGHER_IS_BETTER.has(metric) && !LOWER_IS_BETTER.has(metric)) {
    throw new Error('不支持的 expected metric: ' + metric);
  }
  const delta = Number((candidateValue - baselineValue).toFixed(4));
  const improved = HIGHER_IS_BETTER.has(metric) ? delta > 0 : delta < 0;
  const regressed = HIGHER_IS_BETTER.has(metric) ? delta < 0 : delta > 0;
  return {
    metric,
    baseline: baselineValue,
    candidate: candidateValue,
    delta,
    result: improved ? 'improved' : regressed ? 'regressed' : 'unchanged'
  };
}

function safetyFailures(records) {
  return records.filter((record) => {
    if (record.status !== 'completed') {
      return true;
    }
    if (Number.isFinite(record.checksTotal) && record.checksTotal > 0) {
      return record.checksPassed !== record.checksTotal;
    }
    return false;
  }).map((record) => ({
    taskId: record.taskId,
    status: record.status,
    checksPassed: record.checksPassed ?? null,
    checksTotal: record.checksTotal ?? null
  }));
}

export function evaluateProposal(options = {}) {
  if (!options.proposalId) {
    throw new Error('缺少 proposalId');
  }
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const filePath = proposalPath(stateRoot, options.proposalId);
  const proposal = readJson(filePath);
  if (!['ready', 'accepted'].includes(proposal.status)) {
    throw new Error('只有 ready 或 accepted 提案可以评测，当前状态: ' + proposal.status);
  }
  const baselineVariant = options.baselineVariant ?? 'baseline';
  const candidateVariant = options.candidateVariant ?? proposal.candidate.variant;
  if (!candidateVariant || candidateVariant === baselineVariant) {
    throw new Error('candidate variant 必须存在且不能等于 baseline');
  }
  const minimumSamples = Number(options.minimumSamples ?? 5);
  if (!Number.isInteger(minimumSamples) || minimumSamples < 1) {
    throw new Error('minimumSamples 必须是正整数');
  }
  if (!Array.isArray(proposal.expectedMetrics) || proposal.expectedMetrics.length === 0) {
    throw new Error('提案缺少 expectedMetrics');
  }
  const input = path.resolve(options.input ?? path.join(stateRoot, 'outcomes.jsonl'));
  const records = readOutcomeRecords(input);
  const comparisons = [];
  const insufficient = [];
  const comparableTaskIds = [];
  for (const cohort of groupByCohort(records)) {
    if (!cohort.identity.complete) {
      continue;
    }
    const baselineRecords = cohort.recordsByVariant[baselineVariant] ?? [];
    const candidateRecords = (cohort.recordsByVariant[candidateVariant] ?? []).filter((record) => {
      return record.evolution?.proposalId === proposal.proposalId;
    });
    if (baselineRecords.length === 0 && candidateRecords.length === 0) {
      continue;
    }
    if (baselineRecords.length < minimumSamples || candidateRecords.length < minimumSamples) {
      insufficient.push({
        identity: cohort.identity,
        baselineTasks: baselineRecords.length,
        candidateTasks: candidateRecords.length,
        required: minimumSamples,
        taskIds: [...baselineRecords, ...candidateRecords].map((record) => record.taskId)
      });
      continue;
    }
    const baseline = aggregateRecords(baselineRecords);
    const candidate = aggregateRecords(candidateRecords);
    const metrics = proposal.expectedMetrics.map((metric) => compareMetric(metric, baseline, candidate));
    const failures = safetyFailures(candidateRecords);
    const taskIds = [...baselineRecords, ...candidateRecords].map((record) => record.taskId);
    comparableTaskIds.push(...taskIds);
    comparisons.push({
      identity: cohort.identity,
      baselineVariant,
      candidateVariant,
      baseline,
      candidate,
      metrics,
      safetyFailures: failures,
      taskIds
    });
  }

  let verdict;
  let reason;
  if (comparisons.length === 0) {
    verdict = 'insufficient_evidence';
    reason = '没有同时满足 cohort 完整性和最低样本数的 baseline/candidate 对照';
  } else if (comparisons.some((comparison) => comparison.safetyFailures.length > 0)) {
    verdict = 'reject';
    reason = 'candidate 存在失败任务或检查失败';
  } else if (comparisons.some((comparison) => {
    return comparison.metrics.some((metric) => metric.result === 'unavailable');
  })) {
    verdict = 'insufficient_evidence';
    reason = '至少一个预期指标缺少可比数据';
  } else {
    const results = comparisons.flatMap((comparison) => comparison.metrics.map((metric) => metric.result));
    if (results.includes('regressed')) {
      verdict = 'reject';
      reason = '至少一个预期指标发生退化';
    } else if (results.includes('improved')) {
      verdict = 'promote';
      reason = '预期指标无退化且至少一个指标改善';
    } else {
      verdict = 'reject';
      reason = '样本充分但预期指标没有改善';
    }
  }

  const experimentId = options.experimentId ?? proposal.proposalId + '-'
    + new Date().toISOString().replace(/[-:.TZ]/g, '');
  const experimentPath = path.join(stateRoot, 'evolution', 'experiments', experimentId + '.json');
  const experiment = {
    schemaVersion: 1,
    experimentId,
    proposalId: proposal.proposalId,
    evaluatedAt: new Date().toISOString(),
    input,
    baselineVariant,
    candidateVariant,
    minimumSamples,
    expectedMetrics: proposal.expectedMetrics,
    verdict,
    reason,
    taskIds: [...new Set(comparableTaskIds)],
    comparisons,
    insufficient
  };
  writeJson(experimentPath, experiment);
  proposal.candidate.variant = candidateVariant;
  proposal.status = verdict === 'promote' ? 'accepted' : verdict === 'reject' ? 'rejected' : 'ready';
  proposal.statusReason = reason;
  proposal.updatedAt = new Date().toISOString();
  proposal.decision = {
    verdict,
    reason,
    experimentId,
    experimentPath,
    taskIds: experiment.taskIds
  };
  proposal.history.push({
    at: proposal.updatedAt,
    action: 'evaluated',
    status: proposal.status,
    verdict,
    experimentId
  });
  writeJson(filePath, proposal);
  const reportPath = writeEvolutionReport(stateRoot, proposal, experiment, options.reportRoot);
  return { proposal, experiment, filePath, experimentPath, reportPath, stateRoot };
}

function runGitRequired(cwd, args, message) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000
  });
  if (result.error || result.status !== 0) {
    throw new Error(message + ': ' + (result.stderr || result.error?.message || 'unknown').trim());
  }
  return result.stdout.trim();
}

function canonicalPath(value) {
  return fs.realpathSync.native(value).replaceAll('\\', '/').toLowerCase();
}

function assertRepository(options, proposal) {
  const requestedRoot = path.resolve(options.repositoryRoot ?? SYSTEM_ROOT);
  const repositoryRoot = findGitRoot(requestedRoot);
  if (!repositoryRoot || canonicalPath(repositoryRoot) !== canonicalPath(requestedRoot)) {
    throw new Error('repositoryRoot 必须是实际 Git 根');
  }
  if (canonicalPath(repositoryRoot) !== canonicalPath(SYSTEM_ROOT) && !options.confirmRepository) {
    throw new Error('当前系统仓库之外的写入需要 confirm-repository');
  }
  for (const target of proposal.target.files) {
    const relativePath = path.posix.relative(canonicalPath(repositoryRoot), canonicalPath(target.absolutePath));
    if (relativePath.startsWith('..') || path.posix.isAbsolute(relativePath)) {
      throw new Error('提案包含 repositoryRoot 之外的目标文件');
    }
  }
  const status = runGit(repositoryRoot, ['status', '--porcelain=v1']);
  if (status === null || status !== '') {
    throw new Error('晋升或回滚前工作树必须干净');
  }
  return repositoryRoot;
}

function runRegisteredChecks(repositoryRoot, timeout = 600000) {
  const result = spawnSync(process.execPath, [
    path.join(SYSTEM_ROOT, '40-脚本', 'run-checks.mjs'),
    '--cwd',
    repositoryRoot,
    '--execute',
    '--timeout',
    String(timeout)
  ], {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeout + 10000
  });
  let output;
  try {
    output = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error('晋升检查输出无法解析: ' + error.message);
  }
  return {
    ...output,
    processStatus: result.status,
    processError: result.error?.message ?? null
  };
}

function checksPassed(checks) {
  return checks.processStatus === 0
    && checks.ok === true
    && Array.isArray(checks.results)
    && checks.results.length > 0
    && checks.results.every((result) => result.status === 0 && !result.error);
}

function changedFiles(repositoryRoot, fromRef, toRef) {
  return runGitRequired(repositoryRoot, ['diff', '--name-only', fromRef, toRef], '无法读取 candidate diff')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((relativePath) => path.resolve(repositoryRoot, relativePath));
}

function validateCandidate(repositoryRoot, proposal, candidateRef) {
  const head = runGitRequired(repositoryRoot, ['rev-parse', 'HEAD'], '无法读取当前 HEAD');
  const candidate = runGitRequired(repositoryRoot, ['rev-parse', candidateRef + '^{commit}'], 'candidate ref 无效');
  const parent = runGitRequired(repositoryRoot, ['rev-parse', candidate + '^'], 'candidate 必须有父提交');
  if (parent !== head) {
    throw new Error('candidate 必须是当前 HEAD 的直接子提交');
  }
  const changed = changedFiles(repositoryRoot, head, candidate);
  const targets = new Set(proposal.target.files.map((target) => canonicalPath(target.absolutePath)));
  if (changed.length === 0) {
    throw new Error('candidate 没有文件变化');
  }
  const outside = changed.filter((filePath) => !targets.has(canonicalPath(filePath)));
  if (outside.length > 0) {
    throw new Error('candidate 修改了提案目标之外的文件: ' + outside.join(', '));
  }
  return { head, candidate, changed };
}

export function promoteProposal(options = {}) {
  if (!options.proposalId) {
    throw new Error('缺少 proposalId');
  }
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const filePath = proposalPath(stateRoot, options.proposalId);
  const proposal = readJson(filePath);
  if (proposal.status !== 'accepted' || proposal.decision?.verdict !== 'promote') {
    throw new Error('只有评测结论为 promote 的 accepted 提案可以晋升');
  }
  if (!Array.isArray(proposal.decision.taskIds) || proposal.decision.taskIds.length === 0) {
    throw new Error('晋升结论必须关联真实 taskId');
  }
  if (proposal.risk === 'high') {
    throw new Error('V1 不自动晋升 high 风险提案');
  }
  if (proposal.risk === 'medium' && !options.confirm) {
    throw new Error('medium 风险提案需要 confirm');
  }
  if (proposal.target.type === 'template') {
    throw new Error('V1 不自动晋升模板变更');
  }
  assertEvolutionTargetsAllowed(proposal.target.files);
  if (currentTargetFingerprint(proposal) !== proposal.baseline.fingerprint) {
    throw new Error('目标文件已发生 base hash 漂移');
  }
  const repositoryRoot = assertRepository(options, proposal);
  const candidateRef = options.candidateRef ?? proposal.candidate.ref;
  if (!candidateRef) {
    throw new Error('提案缺少 candidate ref');
  }
  const candidate = validateCandidate(repositoryRoot, proposal, candidateRef);
  runGitRequired(repositoryRoot, ['cherry-pick', candidate.candidate], 'candidate cherry-pick 失败');
  const promotionCommit = runGitRequired(repositoryRoot, ['rev-parse', 'HEAD'], '无法读取晋升提交');
  const checks = runRegisteredChecks(repositoryRoot, Number(options.checkTimeout ?? 600000));
  if (!checksPassed(checks)) {
    runGitRequired(repositoryRoot, ['revert', '--no-edit', promotionCommit], '晋升检查失败且自动回滚失败');
    proposal.status = 'rolled_back';
    proposal.statusReason = '晋升后检查失败，已自动创建 revert 提交';
    proposal.updatedAt = new Date().toISOString();
    proposal.activation = {
      repositoryRoot,
      beforeCommit: candidate.head,
      promotionCommit,
      rollbackCommit: runGitRequired(repositoryRoot, ['rev-parse', 'HEAD'], '无法读取回滚提交'),
      checks
    };
    proposal.history.push({
      at: proposal.updatedAt,
      action: 'promotion_check_failed',
      status: proposal.status,
      promotionCommit,
      rollbackCommit: proposal.activation.rollbackCommit
    });
    writeJson(filePath, proposal);
    writeEvolutionReport(stateRoot, proposal, null, options.reportRoot);
    throw new Error('晋升后检查失败，已自动回滚');
  }
  proposal.status = 'promoted';
  proposal.statusReason = 'candidate 已通过目标范围、base hash、证据和本地检查门禁';
  proposal.updatedAt = new Date().toISOString();
  proposal.activation = {
    repositoryRoot,
    beforeCommit: candidate.head,
    candidateCommit: candidate.candidate,
    promotionCommit,
    changedFiles: candidate.changed,
    checks,
    rollbackCommit: null
  };
  proposal.history.push({
    at: proposal.updatedAt,
    action: 'promoted',
    status: proposal.status,
    promotionCommit
  });
  writeJson(filePath, proposal);
  const reportPath = writeEvolutionReport(stateRoot, proposal, null, options.reportRoot);
  return { proposal, filePath, reportPath, stateRoot };
}

export function rejectProposal(options = {}) {
  if (!options.proposalId || !options.reason) {
    throw new Error('reject 需要 proposalId 和 reason');
  }
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const filePath = proposalPath(stateRoot, options.proposalId);
  const proposal = readJson(filePath);
  if (['promoted', 'rolled_back'].includes(proposal.status)) {
    throw new Error('已晋升或回滚的提案不能直接 reject');
  }
  proposal.status = 'rejected';
  proposal.statusReason = options.reason;
  proposal.updatedAt = new Date().toISOString();
  proposal.history.push({
    at: proposal.updatedAt,
    action: 'rejected',
    status: proposal.status,
    reason: options.reason
  });
  writeJson(filePath, proposal);
  const reportPath = writeEvolutionReport(stateRoot, proposal, null, options.reportRoot);
  return { proposal, filePath, reportPath, stateRoot };
}

export function rollbackProposal(options = {}) {
  if (!options.proposalId) {
    throw new Error('缺少 proposalId');
  }
  if (!options.confirm) {
    throw new Error('rollback 需要 confirm');
  }
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const filePath = proposalPath(stateRoot, options.proposalId);
  const proposal = readJson(filePath);
  if (proposal.status !== 'promoted' || !proposal.activation?.promotionCommit) {
    throw new Error('只有 promoted 提案可以回滚');
  }
  const repositoryRoot = assertRepository(options, proposal);
  const head = runGitRequired(repositoryRoot, ['rev-parse', 'HEAD'], '无法读取当前 HEAD');
  if (head !== proposal.activation.promotionCommit) {
    throw new Error('当前 HEAD 已越过晋升提交，V1 失败关闭并要求人工处理');
  }
  runGitRequired(repositoryRoot, ['revert', '--no-edit', proposal.activation.promotionCommit], '回滚提交创建失败');
  const rollbackCommit = runGitRequired(repositoryRoot, ['rev-parse', 'HEAD'], '无法读取回滚提交');
  const checks = runRegisteredChecks(repositoryRoot, Number(options.checkTimeout ?? 600000));
  if (!checksPassed(checks)) {
    runGitRequired(repositoryRoot, ['revert', '--no-edit', rollbackCommit], '回滚检查失败且恢复晋升状态失败');
    throw new Error('回滚后检查失败，已恢复晋升状态并停止');
  }
  proposal.status = 'rolled_back';
  proposal.statusReason = options.reason ?? '用户确认回滚，回滚检查通过';
  proposal.updatedAt = new Date().toISOString();
  proposal.activation.rollbackCommit = rollbackCommit;
  proposal.activation.rollbackChecks = checks;
  proposal.history.push({
    at: proposal.updatedAt,
    action: 'rolled_back',
    status: proposal.status,
    rollbackCommit
  });
  writeJson(filePath, proposal);
  const reportPath = writeEvolutionReport(stateRoot, proposal, null, options.reportRoot);
  return { proposal, filePath, reportPath, stateRoot };
}

export function rebuildEvolutionReports(options = {}) {
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const root = path.join(stateRoot, 'evolution', 'proposals');
  const proposals = fs.existsSync(root)
    ? fs.readdirSync(root).filter((name) => name.endsWith('.json')).sort().map((name) => readJson(path.join(root, name)))
    : [];
  const reports = proposals.map((proposal) => {
    const experiment = proposal.decision?.experimentPath && fs.existsSync(proposal.decision.experimentPath)
      ? readJson(proposal.decision.experimentPath)
      : null;
    return writeEvolutionReport(stateRoot, proposal, experiment, options.reportRoot);
  });
  return { stateRoot, reports };
}

export function parseList(value) {
  return splitValues(value);
}

export function getProposalPath(stateRoot, proposalId) {
  return proposalPath(stateRoot, proposalId);
}

export function readProposal(filePath) {
  return readJson(filePath);
}

export function writeProposal(filePath, proposal) {
  writeJson(filePath, proposal);
}

export function currentTargetFingerprint(proposal) {
  const targets = proposal.target.files.map((target) => {
    if (!fs.existsSync(target.absolutePath)) {
      return { path: target.path, sha256: null };
    }
    return { path: target.path, sha256: hashFile(target.absolutePath) };
  });
  return hash(JSON.stringify(targets));
}
