import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { atomicWriteFile } from './atomic-file.mjs';
import { aggregateRecords, groupByCohort } from './evaluation.mjs';
import { assertEvolutionTargetsAllowed } from './authority-baseline.mjs';
import {
  outcomeProjectionPath,
  readAuthoritativeOutcomeProjection
} from './outcome.mjs';
import { findGitRoot, runGit, SYSTEM_ROOT } from './registry.mjs';
import { listRequests } from './request-intake.mjs';
import { readRootTask, reconcileTaskRunOutcomes } from './root-task.mjs';
import { readServiceScopes } from './service-scope.mjs';
import {
  readTaskRunAuthority,
  taskRunFinishedEvent
} from './task-run-store.mjs';
import { inspectWorktreeLeaseHistory } from './worktree-lease.mjs';

const TARGET_TYPES = new Set(['workflow', 'skill', 'policy', 'check', 'knowledge', 'template']);
const SCOPES = new Set(['project', 'template', 'system']);
const RISKS = new Set(['low', 'medium', 'high']);
const EVIDENCE_STATUSES = new Set(['completed', 'failed', 'blocked']);
const FORMAL_MINIMUM_SAMPLES = 5;
const MECHANICAL_COMPATIBILITY_REASON = 'test';
const MECHANICAL_FIXTURE_KIND = 'ai-rd-evolution-mechanical-fixture';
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

function isPathInside(parentPath, childPath) {
  const relativePath = path.relative(parentPath, childPath);
  return relativePath !== ''
    && !relativePath.startsWith('..' + path.sep)
    && relativePath !== '..'
    && !path.isAbsolute(relativePath);
}

function assertMechanicalFixtureIsolation(stateRoot, repositoryRoot, expected = null) {
  if (!fs.existsSync(stateRoot) || !fs.existsSync(repositoryRoot)) {
    throw new Error('mechanical-test 只能使用已存在的隔离测试 stateRoot 和 repository');
  }
  const temporaryRoot = fs.realpathSync.native(os.tmpdir());
  const actualStateRoot = fs.realpathSync.native(stateRoot);
  const actualRepositoryRoot = fs.realpathSync.native(repositoryRoot);
  if (!isPathInside(temporaryRoot, actualStateRoot)
    || !isPathInside(temporaryRoot, actualRepositoryRoot)) {
    throw new Error('mechanical-test 只能在系统临时目录的 disposable fixture 中运行');
  }
  const stateRelative = path.relative(temporaryRoot, actualStateRoot);
  const repositoryRelative = path.relative(temporaryRoot, actualRepositoryRoot);
  const stateFixtureName = stateRelative.split(path.sep)[0];
  const repositoryFixtureName = repositoryRelative.split(path.sep)[0];
  if (!stateFixtureName.startsWith('ai-rd-evolution-')
    || stateFixtureName.toLowerCase() !== repositoryFixtureName.toLowerCase()
    || stateRelative.split(path.sep).length < 2
    || repositoryRelative.split(path.sep).length < 2
    || canonicalPath(actualStateRoot) === canonicalPath(actualRepositoryRoot)) {
    throw new Error('mechanical-test 的 stateRoot 和 repository 必须位于同一 disposable fixture 根下');
  }
  const fixture = {
    schemaVersion: 1,
    kind: MECHANICAL_FIXTURE_KIND,
    fixtureRoot: fs.realpathSync.native(path.join(temporaryRoot, stateFixtureName)),
    stateRoot: actualStateRoot,
    repositoryRoot: actualRepositoryRoot,
    gitDir: fs.realpathSync.native(runGitRequired(
      actualRepositoryRoot,
      ['rev-parse', '--absolute-git-dir'],
      '无法读取 mechanical-test git-dir'
    )),
    gitCommonDir: null
  };
  const gitCommonDir = runGitRequired(
    actualRepositoryRoot,
    ['rev-parse', '--git-common-dir'],
    '无法读取 mechanical-test git-common-dir'
  );
  fixture.gitCommonDir = fs.realpathSync.native(path.isAbsolute(gitCommonDir)
    ? gitCommonDir
    : path.resolve(actualRepositoryRoot, gitCommonDir));
  if (!isPathInside(fixture.fixtureRoot, fixture.gitDir)
    || !isPathInside(fixture.fixtureRoot, fixture.gitCommonDir)) {
    throw new Error('mechanical-test 的 git-dir 和 git-common-dir 必须位于 disposable fixture 内');
  }
  if (expected && (expected.schemaVersion !== fixture.schemaVersion
    || expected.kind !== fixture.kind
    || canonicalPath(expected.fixtureRoot) !== canonicalPath(fixture.fixtureRoot)
    || canonicalPath(expected.stateRoot) !== canonicalPath(fixture.stateRoot)
    || canonicalPath(expected.repositoryRoot) !== canonicalPath(fixture.repositoryRoot)
    || canonicalPath(expected.gitDir) !== canonicalPath(fixture.gitDir)
    || canonicalPath(expected.gitCommonDir) !== canonicalPath(fixture.gitCommonDir))) {
    throw new Error('mechanical-test fixture 与提案创建时冻结的隔离边界不一致');
  }
  return fixture;
}

function resolveProposalEvidenceClass(stateRoot, proposal, compatibilityReason) {
  if (compatibilityReason
    && compatibilityReason !== MECHANICAL_COMPATIBILITY_REASON) {
    throw new Error('compatibility-reason 只允许 test');
  }
  const evidenceClass = proposal.evidencePolicy?.evidenceClass ?? 'formal-effect';
  if (!['formal-effect', 'mechanical-test'].includes(evidenceClass)) {
    throw new Error('提案 evidencePolicy 无效');
  }
  if (evidenceClass === 'formal-effect' && compatibilityReason) {
    throw new Error('正式提案不能通过 compatibility-reason 重标为 mechanical-test');
  }
  if (evidenceClass === 'mechanical-test'
    && compatibilityReason !== MECHANICAL_COMPATIBILITY_REASON) {
    throw new Error('mechanical-test 提案必须显式传 --compatibility-reason test');
  }
  if (evidenceClass === 'mechanical-test') {
    assertMechanicalFixtureIsolation(
      stateRoot,
      proposal.target?.repository?.root,
      proposal.evidencePolicy?.mechanicalFixture
    );
  }
  return evidenceClass;
}

function writeJson(filePath, value, options = {}) {
  atomicWriteFile(
    filePath,
    JSON.stringify(value, null, 2) + '\n',
    path.join(path.dirname(filePath), '.pending'),
    { replace: options.replace !== false }
  );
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
    '- 证据策略：`' + (proposal.evidencePolicy?.evidenceClass ?? 'unavailable') + '`',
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
    lines.push('- 证据类别：`' + (experiment.evidenceClass ?? 'unavailable') + '`');
    lines.push('- cohort 事前分配：`' + (experiment.cohortAssignment?.status ?? 'unavailable') + '`');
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
  const evidence = taskIds.map((taskId) => {
    const filePath = path.join(stateRoot, 'task-runs', taskId + '.json');
    const snapshot = readTaskRunAuthority({ stateRoot, taskId });
    const task = snapshot.task;
    if (task.taskId !== taskId) {
      throw new Error('TaskRun 身份不一致: ' + taskId);
    }
    if (!EVIDENCE_STATUSES.has(task.status)) {
      throw new Error('TaskRun 尚不能作为演化证据: ' + taskId + ' (' + task.status + ')');
    }
    const finishedEvent = taskRunFinishedEvent(snapshot);
    if (!task.rootTaskId) {
      throw new Error('演化证据 TaskRun 缺少 RootTask: ' + taskId);
    }
    const root = readRootTask({ stateRoot, rootTaskId: task.rootTaskId }).rootTask;
    const rootResult = root.outcome.taskRuns.results.find((item) => item.taskId === taskId);
    if (rootResult?.status !== task.status
      || rootResult?.finishedAt !== task.finishedAt
      || rootResult?.taskFinishedEventHash !== finishedEvent.eventHash
      || rootResult?.sourceConfidence !== 'actual') {
      throw new Error('演化证据 TaskRun 与 RootTask 源事件绑定不一致: ' + taskId);
    }
    return {
      taskId,
      rootTaskId: task.rootTaskId,
      taskRunPath: filePath,
      taskFinishedEventHash: finishedEvent.eventHash,
      rootTaskEventHash: root.lastEventHash,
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
  const roots = new Map();
  for (const item of evidence) {
    const existing = roots.get(item.rootTaskId);
    if (existing) {
      throw new Error('同一 RootTask 不能重复凑出演化提案证据: '
        + item.rootTaskId + ' (' + existing + ', ' + item.taskId + ')');
    }
    roots.set(item.rootTaskId, item.taskId);
  }
  return evidence;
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
  if (options.compatibilityReason
    && options.compatibilityReason !== MECHANICAL_COMPATIBILITY_REASON) {
    throw new Error('propose compatibility-reason 只允许 test');
  }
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
  if (options.candidateRef && !options.candidateVariant) {
    throw new Error('绑定 candidate ref 时必须同时声明 candidate variant');
  }
  const targetFiles = splitValues(options.targetFiles);
  if (targetFiles.length === 0) {
    throw new Error('至少需要一个 target file');
  }
  const targets = captureTargets(cwd, targetFiles);
  assertEvolutionTargetsAllowed(targets);
  const repository = captureRepositoryArtifacts(targets, options.candidateRef ?? null);
  const evidenceClass = options.compatibilityReason === MECHANICAL_COMPATIBILITY_REASON
    ? 'mechanical-test'
    : 'formal-effect';
  const mechanicalFixture = evidenceClass === 'mechanical-test'
    ? assertMechanicalFixtureIsolation(stateRoot, repository.repositoryRoot)
    : null;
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
    schemaVersion: 2,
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
      files: targets,
      repository: {
        root: repository.repositoryRoot,
        identity: repository.identity
      }
    },
    problem: options.problem,
    hypothesis: options.hypothesis,
    evidence,
    evidencePolicy: {
      schemaVersion: 1,
      evidenceClass,
      mechanicalFixture
    },
    baseline: {
      fingerprint: baseFingerprint,
      confidence: 'actual',
      artifact: repository.baseline
    },
    candidate: {
      ref: options.candidateRef ?? null,
      variant: options.candidateVariant ?? null,
      artifact: repository.candidate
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
  writeJson(filePath, proposal, { replace: false });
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

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function gitValue(repositoryRoot, args, message) {
  const value = runGit(repositoryRoot, args);
  if (!value) {
    throw new Error(message);
  }
  return value;
}

function targetBlobs(repositoryRoot, commitSha, targets) {
  return targets.map((target) => {
    const relativePath = path.relative(
      fs.realpathSync.native(repositoryRoot),
      fs.realpathSync.native(target.absolutePath)
    ).replaceAll('\\', '/');
    if (!relativePath || relativePath === '..' || relativePath.startsWith('../')) {
      throw new Error('演化目标不在同一 Git 仓库内: ' + target.absolutePath);
    }
    const blobHash = gitValue(
      repositoryRoot,
      ['rev-parse', commitSha + ':' + relativePath],
      '无法解析演化目标在提交中的 blob: ' + relativePath
    );
    return { path: relativePath, blobHash };
  }).sort((left, right) => compareText(left.path, right.path));
}

function repositoryIdentity(repositoryRoot) {
  const remote = runGit(repositoryRoot, ['config', '--get', 'remote.origin.url']);
  const common = gitValue(repositoryRoot, ['rev-parse', '--git-common-dir'], '无法解析 Git common dir');
  const source = remote
    ? 'remote\0' + remote.replaceAll('\\', '/').toLowerCase()
    : 'common-dir\0' + path.resolve(repositoryRoot, common).replaceAll('\\', '/').toLowerCase();
  return hash(source);
}

function artifactTargetsMatchTree(repositoryRoot, treeHash, artifact) {
  return artifact.targetFiles.every((target) => (
    runGit(repositoryRoot, ['rev-parse', treeHash + ':' + target.path]) === target.blobHash
  ));
}

function formalTaskLeaseHistory(task, stateRoot) {
  const binding = task.coordination?.worktreeLease;
  if (task.schemaVersion < 6
    || task.coordination?.mode !== 'formal-worktree-lease'
    || binding?.schemaVersion !== 1) {
    return null;
  }
  try {
    if (fs.realpathSync.native(binding.stateRoot).toLowerCase()
      !== fs.realpathSync.native(stateRoot).toLowerCase()) {
      return null;
    }
    return inspectWorktreeLeaseHistory({
      cwd: task.context?.context?.gitRoot,
      leaseId: binding.leaseId,
      ownerRecordHash: binding.ownerRecordHash,
      taskId: task.taskId,
      rootTaskId: task.rootTaskId,
      stateRoot: binding.stateRoot,
      identityHash: binding.worktree?.identityHash
    });
  } catch {
    return null;
  }
}

function artifactHash(artifact) {
  const { artifactHash: ignored, ...unsigned } = artifact;
  return hash('evolution-artifact-v1\0' + JSON.stringify(unsigned));
}

function captureRepositoryArtifacts(targets, candidateRef, baselineCommitOverride = null) {
  const roots = [...new Set(targets.map((target) => {
    const root = findGitRoot(path.dirname(target.absolutePath));
    if (!root) {
      throw new Error('演化目标不在 Git 仓库中: ' + target.absolutePath);
    }
    return fs.realpathSync.native(root);
  }))];
  if (roots.length !== 1) {
    throw new Error('一个演化提案的目标文件必须位于同一 Git 仓库');
  }
  const repositoryRoot = roots[0];
  const identity = repositoryIdentity(repositoryRoot);
  const baselineCommit = baselineCommitOverride ?? gitValue(
    repositoryRoot,
    ['rev-parse', 'HEAD'],
    '无法解析提案 baseline HEAD'
  );
  const baseline = {
    schemaVersion: 1,
    kind: 'git-target-artifact',
    repositoryIdentity: identity,
    repositoryRoot,
    commitSha: baselineCommit,
    treeHash: gitValue(repositoryRoot, ['rev-parse', baselineCommit + '^{tree}'], '无法解析 baseline tree'),
    targetFiles: targetBlobs(repositoryRoot, baselineCommit, targets)
  };
  baseline.targetFingerprint = hash(JSON.stringify(baseline.targetFiles));
  baseline.artifactHash = artifactHash(baseline);
  let candidate = null;
  if (candidateRef) {
    const commitSha = runGit(repositoryRoot, ['rev-parse', candidateRef + '^{commit}']);
    if (commitSha) {
      const parentCommit = gitValue(
        repositoryRoot,
        ['rev-parse', commitSha + '^'],
        'candidate 必须有父提交'
      );
      if (parentCommit !== baselineCommit) {
        throw new Error('candidate 必须是提案 baseline HEAD 的直接子提交');
      }
      const changed = changedFiles(repositoryRoot, baselineCommit, commitSha);
      const allowed = new Set(targets.map((target) => canonicalPath(target.absolutePath)));
      const outside = changed.filter((filePath) => !allowed.has(canonicalPath(filePath)));
      if (changed.length === 0 || outside.length > 0) {
        throw new Error(outside.length > 0
          ? 'candidate 修改了提案目标之外的文件: ' + outside.join(', ')
          : 'candidate 没有文件变化');
      }
      const targetFiles = targetBlobs(repositoryRoot, commitSha, targets);
      const diff = gitValue(
        repositoryRoot,
        ['diff', '--binary', baselineCommit, commitSha, '--', ...targetFiles.map((item) => item.path)],
        'candidate 必须修改至少一个目标文件'
      );
      candidate = {
        schemaVersion: 1,
        kind: 'git-target-artifact',
        repositoryIdentity: identity,
        repositoryRoot,
        baseCommit: baselineCommit,
        commitSha,
        parentCommit,
        treeHash: gitValue(repositoryRoot, ['rev-parse', commitSha + '^{tree}'], '无法解析 candidate tree'),
        targetFiles,
        targetFingerprint: hash(JSON.stringify(targetFiles)),
        diffHash: hash(diff)
      };
      candidate.artifactHash = artifactHash(candidate);
    }
  }
  return { repositoryRoot, identity, baseline, candidate };
}

function singleValue(values) {
  const unique = [...new Set(values.map((value) => value ?? null))];
  return unique.length === 1 ? unique[0] : undefined;
}

function requestForRoot(requests, root) {
  const matches = requests.filter((request) => (
    request.deduplication?.status === 'unique' && request.rootTaskId === root.rootTaskId
  ));
  return matches.length === 1 ? matches[0] : null;
}

function validateProposalArtifacts(proposal, options = {}) {
  const baseline = proposal.baseline?.artifact;
  const candidate = proposal.candidate?.artifact;
  if (proposal.schemaVersion !== 2
    || !baseline
    || !candidate
    || baseline.artifactHash !== artifactHash(baseline)
    || candidate.artifactHash !== artifactHash(candidate)
    || candidate.baseCommit !== baseline.commitSha
    || candidate.parentCommit !== baseline.commitSha) {
    throw new Error('提案缺少一致的 baseline/candidate Git artifact，不能正式评测');
  }
  if (options.requireBaselineHead !== false
    && runGit(baseline.repositoryRoot, ['rev-parse', 'HEAD']) !== baseline.commitSha) {
    throw new Error('提案目标仓库已离开 baseline HEAD，拒绝形成或复用评测');
  }
  const current = captureRepositoryArtifacts(
    proposal.target.files,
    proposal.candidate.ref,
    baseline.commitSha
  );
  if (current.baseline.artifactHash !== baseline.artifactHash
    || current.candidate?.artifactHash !== candidate.artifactHash) {
    throw new Error('提案 Git artifact 已漂移，必须重建候选和实验');
  }
  return { baseline, candidate };
}

function formalRootSample(options) {
  const {
    stateRoot,
    rootTaskId,
    proposal,
    role,
    variant,
    expectedArtifact,
    requests,
    publishedScopes
  } = options;
  const rootSnapshot = readRootTask({ stateRoot, rootTaskId });
  const root = rootSnapshot.rootTask;
  const rootHead = rootSnapshot.events.at(-1);
  const invalid = [];
  if (root.versions.metricContractVersion !== 'V1.0'
    || root.versions.statisticalDefinitionVersion !== 'V1.0'
    || root.versions.serviceScopeVersion === 'legacy/unavailable'
    || !root.executionBaseline
    || root.executionBaseline.scope.status !== 'active'
    || root.outcome.exclusion) {
    invalid.push('root-contract-or-scope-invalid');
  }
  const request = requestForRoot(requests, root);
  if (!request
    || root.sourceReference !== 'request:' + request?.requestId
    || root.contentHash !== request?.contentHash
    || root.versions.serviceScopeVersion !== request?.serviceScopeVersion
    || request?.decision?.decision !== 'accepted'
    || request?.decision?.scopeDecision !== 'in-scope'
    || publishedScopes.get(request?.serviceScopeVersion) !== request?.serviceScopeContractHash) {
    invalid.push('request-root-contract-invalid');
  }
  if (root.taskRunIds.length === 0) {
    invalid.push('root-has-no-task-runs');
  }
  const tasks = [];
  const taskAuthorities = [];
  let hasTerminalFailure = false;
  let hasPendingTask = false;
  let checksValid = true;
  for (const taskId of root.taskRunIds) {
    const snapshot = readTaskRunAuthority({ stateRoot, taskId });
    const task = snapshot.task;
    const leaseHistory = formalTaskLeaseHistory(task, stateRoot);
    const taskRepositoryRoot = findGitRoot(task.context?.context?.gitRoot);
    const activationRepositoryRoot = findGitRoot(task.evolution?.activationGitRoot);
    const sameRepository = taskRepositoryRoot && activationRepositoryRoot
      && repositoryIdentity(taskRepositoryRoot) === expectedArtifact.repositoryIdentity;
    const taskDelivery = root.outcome.deliveries.find((item) => item.taskId === taskId);
    const leaseReleaseValid = task.status === 'completed'
      ? leaseHistory?.release?.reason === 'delivery-recorded'
        && leaseHistory.release.evidenceReference === 'root-task:delivery:' + taskId
        && leaseHistory.release.metadata?.deliveryEventId === taskDelivery?.eventId
      : leaseHistory?.release?.reason === 'task-terminal'
        && leaseHistory.release.evidenceReference === 'task-run:' + taskId + ':terminal'
        && leaseHistory.release.metadata?.status === task.status
        && leaseHistory.release.metadata?.finishedAt === task.finishedAt;
    tasks.push(task);
    if (task.rootTaskId !== rootTaskId
      || task.compatibility !== null
      || task.contractBinding?.constitutionVersion !== root.versions.constitutionVersion
      || task.contractBinding?.metricContractVersion !== root.versions.metricContractVersion
      || task.contractBinding?.statisticalDefinitionVersion !== root.versions.statisticalDefinitionVersion
      || task.contractBinding?.serviceScopeVersion !== root.versions.serviceScopeVersion
      || task.contractBinding?.confidence !== 'actual'
      || !leaseHistory
      || !leaseReleaseValid) {
      invalid.push('task-run-contract-mismatch:' + taskId);
    }
    const activatedTargets = task.evolution?.activatedTargetFiles ?? [];
    const expectedActivatedTargets = expectedArtifact.targetFiles.map((target) => ({
      path: target.path,
      blobHash: target.blobHash,
      routed: true
    }));
    if (task.variant !== variant
      || task.evolution?.proposalId !== proposal.proposalId
      || task.evolution?.role !== role
      || task.evolution?.artifactHash !== expectedArtifact.artifactHash
      || task.evolution?.commitSha !== expectedArtifact.commitSha
      || task.evolution?.treeHash !== expectedArtifact.treeHash
      || task.evolution?.targetFingerprint !== expectedArtifact.targetFingerprint
      || task.evolution?.activationMode !== 'instruction-routed'
      || JSON.stringify(activatedTargets) !== JSON.stringify(expectedActivatedTargets)
      || !activationRepositoryRoot
      || repositoryIdentity(activationRepositoryRoot) !== expectedArtifact.repositoryIdentity
      || runGit(activationRepositoryRoot, ['rev-parse', expectedArtifact.commitSha + '^{tree}'])
        !== expectedArtifact.treeHash
      || !artifactTargetsMatchTree(
        activationRepositoryRoot,
        expectedArtifact.treeHash,
        expectedArtifact
      )
      || (sameRepository && (
        task.baseline?.git?.head !== expectedArtifact.commitSha
        || task.baseline?.git?.worktreeTree !== expectedArtifact.treeHash
        || task.baseline?.git?.dirty !== false
      ))
      || task.evolution?.confidence !== 'actual') {
      invalid.push('task-run-evolution-artifact-mismatch:' + taskId);
    }
    if (!EVIDENCE_STATUSES.has(task.status) && task.status !== 'cancelled') {
      hasPendingTask = true;
      continue;
    }
    const finishedEvent = taskRunFinishedEvent(snapshot);
    const result = root.outcome.taskRuns.results.find((item) => item.taskId === taskId);
    if (result?.status !== task.status
      || result?.finishedAt !== task.finishedAt
      || result?.taskFinishedEventHash !== finishedEvent.eventHash
      || result?.sourceConfidence !== 'actual') {
      invalid.push('task-run-root-binding-invalid:' + taskId);
    }
    taskAuthorities.push({
      taskId,
      status: task.status,
      finishedEventHash: finishedEvent.eventHash,
      headEventHash: snapshot.events.at(-1)?.eventHash ?? null,
      verificationSnapshotHash: task.execution?.verificationSnapshot?.snapshotHash ?? null,
      worktreeLeaseReleaseHash: leaseHistory?.release?.recordHash ?? null
    });
    if (task.status !== 'completed') {
      hasTerminalFailure = true;
      checksValid = false;
      continue;
    }
    const summary = task.execution?.checkSummary;
    if (task.execution?.checks?.status !== 'passed'
      || task.execution?.checkProvenance !== 'internal-execution'
      || task.execution?.verificationSnapshot?.source !== 'internal-execution'
      || summary?.confidence !== 'actual'
      || !Number.isInteger(summary?.total)
      || summary.total < 1
      || summary.passed !== summary.total) {
      checksValid = false;
      invalid.push('task-run-internal-verification-invalid:' + taskId);
    }
    if (sameRepository && (!task.execution?.verificationSnapshot?.treeHash
      || !artifactTargetsMatchTree(taskRepositoryRoot,
        task.execution.verificationSnapshot.treeHash, expectedArtifact))) {
      checksValid = false;
      invalid.push('task-run-verified-tree-artifact-mismatch:' + taskId);
    }
  }
  const cohort = {
    taskType: singleValue(tasks.map((task) => task.classification?.taskType?.value)),
    projectId: singleValue(tasks.map((task) => task.context?.context?.project?.id ?? null)),
    moduleId: singleValue(tasks.map((task) => task.context?.context?.module?.id ?? null)),
    templateId: singleValue(tasks.map((task) => task.context?.context?.template?.id ?? null)),
    risk: singleValue(tasks.map((task) => task.classification?.risk?.value)),
    complexity: singleValue(tasks.map((task) => task.classification?.complexity?.value))
  };
  if (cohort.taskType === undefined
    || cohort.risk === undefined
    || cohort.complexity === undefined
    || !cohort.taskType
    || !cohort.risk
    || !cohort.complexity
    || Object.values(cohort).includes(undefined)) {
    invalid.push('root-cohort-inconsistent-or-incomplete');
  }
  const delivery = root.outcome.latestDelivery;
  const acceptance = root.outcome.latestAcceptance;
  const risk = root.outcome.residualRisk.latest;
  const deliveryTask = tasks.find((task) => task.taskId === delivery?.taskId);
  const artifact = delivery?.artifact;
  const currentDecision = acceptance?.deliveryEventId === delivery?.eventId
    && rootHead?.eventId === acceptance?.eventId
    ? acceptance.decision
    : null;
  if (delivery && (!artifact
    || !deliveryTask
    || artifact.verificationSnapshotHash !== deliveryTask.execution?.verificationSnapshot?.snapshotHash
    || artifact.treeHash !== deliveryTask.execution?.verificationSnapshot?.treeHash)) {
    invalid.push('delivery-artifact-invalid');
  }
  if (acceptance && (!acceptance.assessment
    || acceptance.assessment.criteriaHash !== root.executionBaseline?.acceptanceCriteriaHash
    || acceptance.assessment.scopeVersion !== root.executionBaseline?.scope.currentVersion
    || acceptance.assessment.residualRiskEventId !== risk?.eventId
    || risk?.deliveryEventId !== delivery?.eventId)) {
    invalid.push('acceptance-or-risk-binding-invalid');
  }
  let disposition = 'eligible';
  if (invalid.length > 0) {
    disposition = 'invalid';
  } else if (hasTerminalFailure) {
    disposition = role === 'candidate' ? 'task-failure' : 'pending-root';
  } else if (hasPendingTask || root.outcome.taskRuns.pending > 0) {
    disposition = 'pending-root';
  } else if (!delivery || !acceptance || currentDecision === null) {
    disposition = 'pending-acceptance';
  } else if (currentDecision === 'rejected') {
    disposition = 'quality-failure';
  } else if (currentDecision !== 'passed'
    || acceptance.assessment.criteriaDecision !== 'passed'
    || acceptance.assessment.noUnauthorizedSideEffects !== true
    || acceptance.assessment.noBusinessAmbiguity !== true
    || risk.status === 'unresolved'
    || !checksValid) {
    disposition = 'invalid';
    invalid.push('accepted-root-safety-contract-invalid');
  }
  const firstDelivery = root.outcome.firstFormalDelivery;
  const firstAcceptance = firstDelivery
    ? root.outcome.acceptances.find((item) => item.deliveryEventId === firstDelivery.eventId)
    : null;
  const durationMs = request && acceptance
    ? Date.parse(acceptance.recordedAt) - Date.parse(request.receivedAt)
    : null;
  if (durationMs !== null && durationMs < 0) {
    disposition = 'invalid';
    invalid.push('invalid-event-time-order');
  }
  const rootRecord = ['eligible', 'quality-failure'].includes(disposition) ? {
    schemaVersion: 1,
    taskId: root.rootTaskId,
    rootTaskId: root.rootTaskId,
    recordedAt: acceptance.recordedAt,
    variant,
    status: disposition === 'eligible' ? 'completed' : 'failed',
    firstPass: disposition === 'eligible'
      && firstDelivery?.eventId === delivery.eventId
      && firstAcceptance?.decision === 'passed'
      && root.outcome.substantiveReworkCount === 0,
    reworkCount: root.outcome.substantiveReworkCount,
    checksPassed: checksValid ? 1 : 0,
    checksTotal: 1,
    durationMs,
    knowledgeFiles: null,
    templateExpected: cohort.templateId ? true : null,
    templateMatched: null,
    userCorrections: null,
    cohort,
    evolution: {
      proposalId: proposal.proposalId,
      role,
      artifactHash: expectedArtifact.artifactHash
    }
  } : null;
  const authority = {
    rootTaskId,
    requestId: request?.requestId ?? null,
    variant,
    role,
    proposalId: proposal.proposalId,
    artifactHash: expectedArtifact.artifactHash,
    disposition,
    invalidReasons: [...new Set(invalid)].sort(compareText),
    rootTaskEventHash: root.lastEventHash,
    rootState: root.outcome.state,
    deliveryEventId: delivery?.eventId ?? null,
    deliveryArtifact: artifact ?? null,
    acceptanceEventId: acceptance?.eventId ?? null,
    residualRiskEventId: risk?.eventId ?? null,
    taskRuns: taskAuthorities.sort((left, right) => compareText(left.taskId, right.taskId))
  };
  return {
    rootTaskId,
    taskIds: root.taskRunIds,
    record: rootRecord,
    disposition,
    authority
  };
}

function collectEvaluationAuthority(stateRoot, proposal, options = {}) {
  const defaultInput = outcomeProjectionPath(stateRoot);
  if (options.input && path.resolve(options.input) !== path.resolve(defaultInput)) {
    throw new Error('正式演化评测只能读取当前 stateRoot 的完整 Outcome 权威投影');
  }
  const artifacts = validateProposalArtifacts(proposal, {
    requireBaselineHead: options.requireBaselineHead
  });
  const reconciliation = reconcileTaskRunOutcomes({ stateRoot });
  const projection = readAuthoritativeOutcomeProjection({
    stateRoot,
    input: defaultInput,
    lockTimeoutMs: options.outcomeLockTimeoutMs
  });
  const fatalAnomalies = projection.anomalies.filter((anomaly) => (
    [
      'task-run-authority-unreadable',
      'root-task-authority-unreadable',
      'task-run-outcome-invalid'
    ].includes(anomaly.code)
  ));
  if (fatalAnomalies.length > 0) {
    throw new Error('Outcome 权威源存在不可读对象，拒绝形成可晋升实验');
  }
  const experimentSources = projection.sources.filter((source) => (
    source.proposalId === proposal.proposalId
  ));
  const conflicts = experimentSources.filter((source) => (
    source.variant !== options.baselineVariant && source.variant !== options.candidateVariant
  ));
  if (conflicts.length > 0) {
    throw new Error('proposal 绑定了未声明的实验 variant: ' + conflicts[0].taskId);
  }
  const sourceWithoutRoot = experimentSources.filter((source) => !source.rootTaskId);
  const baselineRootIds = [...new Set(experimentSources
    .filter((source) => source.variant === options.baselineVariant && source.rootTaskId)
    .map((source) => source.rootTaskId))];
  const candidateRootIds = [...new Set(experimentSources
    .filter((source) => source.variant === options.candidateVariant && source.rootTaskId)
    .map((source) => source.rootTaskId))];
  const overlap = baselineRootIds.find((rootTaskId) => candidateRootIds.includes(rootTaskId));
  if (overlap) {
    throw new Error('同一 RootTask 不能同时作为 baseline 和 candidate 样本: ' + overlap);
  }
  const requests = listRequests({ stateRoot }).requests;
  const scope = readServiceScopes().serviceScope;
  const publishedScopes = new Map(scope.versions.map((item) => (
    [item.contract.version, item.contractHash]
  )));
  const baselineSamples = baselineRootIds.map((rootTaskId) => formalRootSample({
    stateRoot,
    rootTaskId,
    proposal,
    role: 'baseline',
    variant: options.baselineVariant,
    expectedArtifact: artifacts.baseline,
    requests,
    publishedScopes
  }));
  const candidateSamples = candidateRootIds.map((rootTaskId) => formalRootSample({
    stateRoot,
    rootTaskId,
    proposal,
    role: 'candidate',
    variant: options.candidateVariant,
    expectedArtifact: artifacts.candidate,
    requests,
    publishedScopes
  }));
  const authoritySamples = [...baselineSamples, ...candidateSamples]
    .map((sample) => sample.authority)
    .sort((left, right) => compareText(left.rootTaskId, right.rootTaskId));
  return {
    reconciliation,
    projection,
    baselineSamples,
    candidateSamples,
    pendingCandidateSources: sourceWithoutRoot,
    authoritySamples,
    sampleFingerprint: hash(JSON.stringify(authoritySamples)),
    artifacts
  };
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
  if (candidateVariant !== proposal.candidate.variant) {
    throw new Error('评测 candidate variant 必须与提案冻结值一致');
  }
  const evidenceClass = resolveProposalEvidenceClass(
    stateRoot,
    proposal,
    options.compatibilityReason
  );
  const minimumSamples = Number(options.minimumSamples ?? FORMAL_MINIMUM_SAMPLES);
  if (!Number.isInteger(minimumSamples) || minimumSamples < 1) {
    throw new Error('minimumSamples 必须是正整数');
  }
  if (evidenceClass === 'formal-effect' && minimumSamples < FORMAL_MINIMUM_SAMPLES) {
    throw new Error('正式效果评测每个 variant 至少需要 '
      + FORMAL_MINIMUM_SAMPLES + ' 个 RootTask 样本；低门槛只能用于 mechanical-test');
  }
  if (!Array.isArray(proposal.expectedMetrics) || proposal.expectedMetrics.length === 0) {
    throw new Error('提案缺少 expectedMetrics');
  }
  const authority = collectEvaluationAuthority(stateRoot, proposal, {
    input: options.input,
    baselineVariant,
    candidateVariant,
    outcomeLockTimeoutMs: options.outcomeLockTimeoutMs
  });
  const input = authority.projection.input;
  const pendingSamples = [...authority.baselineSamples, ...authority.candidateSamples]
    .filter((sample) => ['invalid', 'pending-root', 'pending-acceptance'].includes(sample.disposition));
  const selectedSamples = [...authority.baselineSamples, ...authority.candidateSamples]
    .filter((sample) => sample.record);
  const records = selectedSamples.map((sample) => sample.record);
  const knownCandidateFailures = authority.candidateSamples.filter((sample) => (
    ['task-failure', 'quality-failure'].includes(sample.disposition)
  ));
  const comparisons = [];
  const insufficient = [];
  const comparableTaskIds = [];
  for (const cohort of groupByCohort(records)) {
    if (!cohort.identity.complete) {
      continue;
    }
    const baselineRecords = cohort.recordsByVariant[baselineVariant] ?? [];
    const candidateRecords = cohort.recordsByVariant[candidateVariant] ?? [];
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

  if (pendingSamples.length > 0 || authority.pendingCandidateSources.length > 0) {
    insufficient.push({
      reason: 'candidate-or-baseline-not-terminal-delivered-and-accepted',
      rootTaskIds: pendingSamples.map((sample) => sample.rootTaskId),
      samples: pendingSamples.map((sample) => ({
        rootTaskId: sample.rootTaskId,
        disposition: sample.disposition,
        invalidReasons: sample.authority.invalidReasons
      })),
      pendingSources: authority.pendingCandidateSources.map((source) => ({
        taskId: source.taskId,
        status: source.status,
        projection: source.projection
      }))
    });
  }

  let verdict;
  let reason;
  if (knownCandidateFailures.length > 0
    || comparisons.some((comparison) => comparison.safetyFailures.length > 0)) {
    verdict = 'reject';
    reason = 'candidate 存在失败 TaskRun、检查失败或用户验收拒绝';
  } else if (pendingSamples.length > 0
    || authority.pendingCandidateSources.length > 0
    || insufficient.length > 0) {
    verdict = 'insufficient_evidence';
    reason = '至少一个 candidate/baseline cohort 尚未形成完整且达到样本门槛的当前 RootTask 对照';
  } else if (comparisons.length === 0) {
    verdict = 'insufficient_evidence';
    reason = '没有同时满足 cohort 完整性和最低样本数的 baseline/candidate 对照';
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
    } else if (results.includes('improved') && evidenceClass === 'mechanical-test') {
      verdict = 'promote';
      reason = '机械测试样本中预期指标无退化且至少一个指标改善';
    } else if (results.includes('improved')) {
      verdict = 'insufficient_evidence';
      reason = '所选样本改善，但事前 cohort assignment 和宿主全分母对账尚未实现，不能形成正式晋升结论';
    } else {
      verdict = 'reject';
      reason = '样本充分但预期指标没有改善';
    }
  }

  const experimentId = options.experimentId ?? proposal.proposalId + '-'
    + new Date().toISOString().replace(/[-:.TZ]/g, '');
  const experimentPath = path.join(stateRoot, 'evolution', 'experiments', experimentId + '.json');
  const experiment = {
    schemaVersion: 2,
    experimentId,
    proposalId: proposal.proposalId,
    evaluatedAt: new Date().toISOString(),
    input,
    baselineVariant,
    candidateVariant,
    minimumSamples,
    evidenceClass,
    cohortAssignment: {
      status: evidenceClass === 'mechanical-test' ? 'mechanical-fixture' : 'unavailable',
      confidence: evidenceClass === 'mechanical-test' ? 'actual' : 'unavailable'
    },
    expectedMetrics: proposal.expectedMetrics,
    verdict,
    reason,
    taskIds: [...new Set([...authority.baselineSamples, ...authority.candidateSamples]
      .flatMap((sample) => sample.taskIds))],
    rootTaskIds: [...new Set([...authority.baselineSamples, ...authority.candidateSamples]
      .map((sample) => sample.rootTaskId))],
    comparisons,
    insufficient,
    authority: {
      schemaVersion: 1,
      projectionHash: authority.projection.projectionHash,
      sampleFingerprint: authority.sampleFingerprint,
      candidateArtifactHash: authority.artifacts.candidate.artifactHash,
      baselineArtifactHash: authority.artifacts.baseline.artifactHash,
      samples: authority.authoritySamples,
      pendingCandidateSources: authority.pendingCandidateSources,
      reconciliation: authority.reconciliation,
      projectionAnomalies: authority.projection.anomalies
    }
  };
  experiment.experimentHash = hash('evolution-experiment-v2\0' + JSON.stringify(experiment));
  writeJson(experimentPath, experiment, { replace: false });
  proposal.candidate.variant = candidateVariant;
  proposal.status = verdict === 'promote' ? 'accepted' : verdict === 'reject' ? 'rejected' : 'ready';
  proposal.statusReason = reason;
  proposal.updatedAt = new Date().toISOString();
  proposal.decision = {
    verdict,
    reason,
    experimentId,
    experimentPath,
    taskIds: experiment.taskIds,
    rootTaskIds: experiment.rootTaskIds,
    projectionHash: experiment.authority.projectionHash,
    sampleFingerprint: experiment.authority.sampleFingerprint,
    candidateArtifactHash: experiment.authority.candidateArtifactHash,
    evidenceClass: experiment.evidenceClass,
    experimentHash: experiment.experimentHash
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
  if (parent !== head
    || head !== proposal.baseline.artifact.commitSha
    || candidate !== proposal.candidate.artifact.commitSha
    || runGitRequired(repositoryRoot, ['rev-parse', candidate + '^{tree}'], '无法读取 candidate tree')
      !== proposal.candidate.artifact.treeHash) {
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

function assertEvaluationAuthorityFresh(stateRoot, proposal, options = {}) {
  const experimentPath = proposal.decision?.experimentPath;
  if (!experimentPath || !fs.existsSync(experimentPath)) {
    throw new Error('晋升缺少可复核的演化实验快照');
  }
  const experiment = readJson(experimentPath);
  const { experimentHash, ...unsignedExperiment } = experiment;
  if (experiment.schemaVersion !== 2
    || experiment.proposalId !== proposal.proposalId
    || experiment.verdict !== 'promote'
    || !experiment.authority?.projectionHash
    || !experiment.authority?.sampleFingerprint
    || !['formal-effect', 'mechanical-test'].includes(experiment.evidenceClass)
    || proposal.decision?.evidenceClass !== experiment.evidenceClass
    || experimentHash !== hash('evolution-experiment-v2\0' + JSON.stringify(unsignedExperiment))
    || proposal.decision?.experimentHash !== experimentHash
    || proposal.decision?.candidateArtifactHash !== experiment.authority?.candidateArtifactHash) {
    throw new Error('晋升实验不是权威样本协议生成的 promote 快照');
  }
  const authority = collectEvaluationAuthority(stateRoot, proposal, {
    input: experiment.input,
    baselineVariant: experiment.baselineVariant,
    candidateVariant: experiment.candidateVariant,
    requireBaselineHead: options.requireBaselineHead
  });
  if (authority.sampleFingerprint !== experiment.authority.sampleFingerprint
    || proposal.decision.projectionHash !== experiment.authority.projectionHash
    || proposal.decision.sampleFingerprint !== experiment.authority.sampleFingerprint
    || authority.artifacts.candidate.artifactHash !== experiment.authority.candidateArtifactHash) {
    throw new Error('演化评测后的 Outcome 或 RootTask 权威快照已变化，必须重新评测');
  }
  if (authority.pendingCandidateSources.length > 0
    || authority.candidateSamples.some((sample) => sample.disposition !== 'eligible')
    || authority.baselineSamples.some((sample) => !['eligible', 'quality-failure'].includes(sample.disposition))) {
    throw new Error('演化样本不再全部处于可晋升状态，必须重新评测');
  }
  return experiment;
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
  if (options.candidateRef && options.candidateRef !== proposal.candidate.ref) {
    throw new Error('晋升不得替换评测时绑定的 candidate ref');
  }
  const proposalEvidenceClass = resolveProposalEvidenceClass(
    stateRoot,
    proposal,
    options.compatibilityReason
  );
  const experiment = assertEvaluationAuthorityFresh(stateRoot, proposal);
  if (experiment.evidenceClass !== proposalEvidenceClass) {
    throw new Error('晋升实验与提案 evidencePolicy 不一致');
  }
  if (proposalEvidenceClass !== 'mechanical-test') {
    throw new Error('正式 cohort assignment 和宿主全分母对账尚未实现，自动晋升保持失败关闭');
  }
  assertEvolutionTargetsAllowed(proposal.target.files);
  if (currentTargetFingerprint(proposal) !== proposal.baseline.fingerprint) {
    throw new Error('目标文件已发生 base hash 漂移');
  }
  const repositoryRoot = assertRepository(options, proposal);
  const candidateRef = proposal.candidate.ref;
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
  try {
    assertEvaluationAuthorityFresh(stateRoot, proposal, { requireBaselineHead: false });
  } catch (error) {
    runGitRequired(repositoryRoot, ['revert', '--no-edit', promotionCommit], '晋升后样本漂移且自动回滚失败');
    proposal.status = 'ready';
    proposal.statusReason = '晋升检查期间权威样本发生变化，已回滚并要求重新评测';
    proposal.updatedAt = new Date().toISOString();
    proposal.decision = {
      ...proposal.decision,
      verdict: 'stale',
      reason: error.message
    };
    proposal.activation = {
      repositoryRoot,
      beforeCommit: candidate.head,
      promotionCommit,
      rollbackCommit: runGitRequired(repositoryRoot, ['rev-parse', 'HEAD'], '无法读取样本漂移回滚提交'),
      checks
    };
    proposal.history.push({
      at: proposal.updatedAt,
      action: 'promotion_evidence_stale',
      status: proposal.status,
      promotionCommit,
      rollbackCommit: proposal.activation.rollbackCommit
    });
    writeJson(filePath, proposal);
    writeEvolutionReport(stateRoot, proposal, null, options.reportRoot);
    throw new Error('晋升检查期间权威样本发生变化，已自动回滚并要求重新评测');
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
  resolveProposalEvidenceClass(stateRoot, proposal, options.compatibilityReason);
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
