import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildContext } from './context-builder.mjs';
import { selectAlphaLiteCheckPolicy } from './alpha-lite-check-policy.mjs';
import { authorityBaselineSnapshot, isAuthorityProtectionPath } from './authority-baseline.mjs';
import {
  assertDecisionGateAllowsCompletion,
  emptyDecisionGate,
  evaluateDecisionGate,
  resolveDecisionGate
} from './decision-gate.mjs';
import { assertKnowledgeDecisionGate, assertTaskId } from './knowledge-gate.mjs';
import {
  createOutcomeRecord,
  outcomeProjectionPath,
  reconcileOutcomeProjection
} from './outcome.mjs';
import { findGitRoot, runGit, SYSTEM_ROOT } from './registry.mjs';
import { assertExecutableV1Root } from './request-intake.mjs';
import {
  createRootTask,
  linkTaskRun,
  readRootTask,
  recordTaskRunOutcome,
  removeNewRootTask
} from './root-task.mjs';
import {
  acquireTaskRunLock,
  appendTaskRunEvent,
  readTaskRun,
  releaseTaskRunLock,
  removeNewTaskRun,
  taskRunFinishedEvent,
  taskRunEventDirectory,
  taskRunViewPath
} from './task-run-store.mjs';
import {
  acquireWorktreeLease,
  assertTaskWorktreeLease,
  inspectWorktreeLeaseHistory,
  inspectWorktreeLease,
  releaseTaskWorktreeLease,
  releaseWorktreeLease
} from './worktree-lease.mjs';

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'blocked', 'cancelled']);
const LEGACY_COMPATIBILITY_REASONS = new Set([
  'bootstrap',
  'historical-import',
  'state-repair',
  'test'
]);
const PROFILE_RANK = new Map([
  ['fast', 1],
  ['standard', 2],
  ['full', 3],
  ['release', 4]
]);

export function measurement(value = null, confidence = 'unavailable') {
  return {
    value: value ?? null,
    confidence: value === null || value === undefined ? 'unavailable' : confidence
  };
}

function hashFile(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function gitIndexEntry(gitRoot, filePath) {
  const relativePath = path.relative(gitRoot, filePath).replaceAll('\\', '/');
  if (!relativePath || relativePath === '..' || relativePath.startsWith('../')) {
    return null;
  }
  const result = spawnSync('git', ['-C', gitRoot, 'ls-files', '--stage', '--', relativePath], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 3000
  });
  if (result.error || result.status !== 0) {
    return null;
  }
  return result.stdout.trim() || null;
}

function captureAuthoritySnapshot(gitRoot) {
  const authority = authorityBaselineSnapshot(gitRoot);
  if (!authority?.protectionAnchor) {
    return authority;
  }
  return {
    ...authority,
    protectionAnchor: {
      ...authority.protectionAnchor,
      baseline: {
        ...authority.protectionAnchor.baseline,
        indexEntry: gitIndexEntry(gitRoot, authority.protectionAnchor.baseline.path)
      },
      registry: {
        ...authority.protectionAnchor.registry,
        indexEntry: gitIndexEntry(gitRoot, authority.protectionAnchor.registry.path)
      }
    }
  };
}

function listFiles(root) {
  if (!fs.existsSync(root)) {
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
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
}

function displayPath(filePath, roots) {
  for (const root of roots.filter(Boolean)) {
    const relativePath = path.relative(root, filePath);
    if (relativePath && !relativePath.startsWith('..') && !path.isAbsolute(relativePath)) {
      return relativePath.replaceAll('\\', '/');
    }
    if (relativePath === '') {
      return '.';
    }
  }
  return path.resolve(filePath);
}

function captureFiles(filePaths, roots) {
  return [...new Set(filePaths.map((filePath) => path.resolve(filePath)))]
    .filter((filePath) => fs.existsSync(filePath) && fs.statSync(filePath).isFile())
    .sort()
    .map((filePath) => ({
      path: displayPath(filePath, roots),
      sha256: hashFile(filePath),
      confidence: 'actual'
    }));
}

function readGitStatus(gitRoot) {
  const result = spawnSync('git', ['-C', gitRoot, 'status', '--porcelain=v1', '-z'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 3000
  });
  if (result.error || result.status !== 0) {
    return null;
  }
  return result.stdout.split('\0').filter(Boolean);
}

function changedPaths(status) {
  const results = [];
  for (let index = 0; index < status.length; index += 1) {
    const entry = status[index];
    if (!/^.. /.test(entry)) {
      continue;
    }
    const code = entry.slice(0, 2);
    results.push(entry.slice(3));
    if (code.includes('R') || code.includes('C')) {
      const source = status[index + 1];
      if (source && !/^.. /.test(source)) {
        results.push(source);
        index += 1;
      }
    }
  }
  return [...new Set(results)];
}

export function authorityBaselineChanged(options = {}) {
  const anchor = options.protectionAnchor ?? null;
  const contentChanged = anchor
    ? anchor.schemaVersion !== 1
      || !anchor.baseline
      || !anchor.registry
      || options.baselineSha256 !== anchor.baseline.sha256
      || [anchor.baseline, anchor.registry].some((snapshot) => (
        typeof snapshot.path !== 'string'
        || typeof snapshot.sha256 !== 'string'
        || !fs.existsSync(snapshot.path)
        || hashFile(snapshot.path) !== snapshot.sha256
        || (Object.hasOwn(snapshot, 'indexEntry')
          && gitIndexEntry(options.gitRoot, snapshot.path) !== snapshot.indexEntry)
      ))
    : Boolean(options.baselineSha256)
      && options.currentSha256 !== options.baselineSha256;
  const pathAnchor = anchor ?? options.pathAnchor ?? null;
  const gitChanged = anchor ? false : changedPaths(options.status ?? [])
    .some((filePath) => isAuthorityProtectionPath(filePath, options.gitRoot, pathAnchor));
  return contentChanged || gitChanged;
}

function captureGit(gitRoot) {
  if (!gitRoot) {
    return {
      root: null,
      branch: null,
      head: null,
      dirty: null,
      status: [],
      confidence: 'unavailable'
    };
  }
  const status = readGitStatus(gitRoot);
  return {
    root: gitRoot,
    branch: runGit(gitRoot, ['branch', '--show-current']),
    head: runGit(gitRoot, ['rev-parse', 'HEAD']),
    dirty: status === null ? null : status.length > 0,
    status: status ?? [],
    confidence: status === null ? 'unavailable' : 'actual'
  };
}

function evolutionArtifactHash(artifact) {
  const { artifactHash: ignored, ...unsigned } = artifact ?? {};
  return crypto.createHash('sha256')
    .update('evolution-artifact-v1\0' + JSON.stringify(unsigned))
    .digest('hex');
}

function evolutionActivation(stateRoot, proposalId, variant, context) {
  if (!proposalId) {
    return { proposalId: null, role: null, artifactHash: null };
  }
  const proposalPath = path.join(stateRoot, 'evolution', 'proposals', proposalId + '.json');
  if (!fs.existsSync(proposalPath)) {
    throw new Error('proposalId 不存在，不能启动演化 TaskRun: ' + proposalId);
  }
  const proposal = JSON.parse(fs.readFileSync(proposalPath, 'utf8'));
  if (proposal.schemaVersion !== 2 || proposal.proposalId !== proposalId) {
    throw new Error('演化 TaskRun 只能绑定带不可变 Git artifact 的 schemaVersion 2 提案');
  }
  const role = variant === 'baseline'
    ? 'baseline'
    : variant === proposal.candidate?.variant ? 'candidate' : null;
  if (!role || (role === 'candidate' && variant === 'baseline')) {
    throw new Error('TaskRun variant 必须是 baseline 或提案声明的 candidate variant');
  }
  const artifact = role === 'baseline' ? proposal.baseline?.artifact : proposal.candidate?.artifact;
  if (!artifact
    || artifact.kind !== 'git-target-artifact'
    || artifact.artifactHash !== evolutionArtifactHash(artifact)
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(artifact.commitSha ?? '')
    || !/^[a-f0-9]{64}$/.test(artifact.artifactHash ?? '')) {
    throw new Error('演化提案缺少可验证的 ' + role + ' Git artifact');
  }
  const candidateRoots = [context.context?.gitRoot, SYSTEM_ROOT]
    .filter(Boolean)
    .map((root) => findGitRoot(root))
    .filter(Boolean);
  const seen = new Set();
  let activationGitRoot = null;
  for (const root of candidateRoots) {
    const resolved = fs.realpathSync.native(root);
    const identity = resolved.toLowerCase();
    if (seen.has(identity)) {
      continue;
    }
    seen.add(identity);
    if (runGit(resolved, ['rev-parse', 'HEAD']) !== artifact.commitSha) {
      continue;
    }
    const matchesTargets = artifact.targetFiles.every((target) => (
      runGit(resolved, ['rev-parse', 'HEAD:' + target.path]) === target.blobHash
    ));
    if (matchesTargets) {
      activationGitRoot = resolved;
      break;
    }
  }
  if (!activationGitRoot) {
    throw new Error('演化 TaskRun 必须从提案 ' + role
      + ' artifact 的干净隔离工作树启动，variant 标签不能替代代码证据');
  }
  const routedFiles = new Set([
    ...(context.filesToRead ?? []),
    ...(context.skills ?? []).map((skill) => skill.absolutePath)
  ].filter(Boolean).map((filePath) => comparableGitPath(path.resolve(filePath))));
  const activatedTargetFiles = artifact.targetFiles.map((target) => {
    const absolutePath = path.resolve(activationGitRoot, ...target.path.split('/'));
    return {
      path: target.path,
      blobHash: target.blobHash,
      routed: routedFiles.has(comparableGitPath(absolutePath))
    };
  });
  return {
    proposalId,
    role,
    artifactHash: artifact.artifactHash,
    commitSha: artifact.commitSha,
    treeHash: artifact.treeHash,
    targetFingerprint: artifact.targetFingerprint,
    activationGitRoot,
    activatedTargetFiles,
    activationMode: activatedTargetFiles.every((target) => target.routed)
      ? 'instruction-routed'
      : 'artifact-only',
    confidence: 'actual'
  };
}

function authorityGateInput(task, input) {
  const targetFiles = input?.context?.targetFiles ?? [];
  const gitRoot = task.context?.context?.gitRoot ?? SYSTEM_ROOT;
  if (!targetFiles.some((filePath) => isAuthorityProtectionPath(filePath, gitRoot))) {
    return input;
  }
  const authority = task.context?.authorityBaseline;
  const signals = [...(input.signals ?? [])];
  const questions = [...(input.questions ?? [])];
  if (task.evolution?.proposalId) {
    signals.push({
      code: 'authority-baseline-evolution-target',
      kind: 'safety-blocker',
      source: 'policy',
      evidenceRef: '自动演化不得修改 V1.0 权威基线'
    });
  } else if (authority?.changeMode !== 'amendment') {
    signals.push({
      code: 'authority-baseline-change-not-amendment',
      kind: 'authorization-gap',
      source: 'policy',
      evidenceRef: '普通任务不得修改 V1.0 权威基线'
    });
  } else {
    signals.push({
      code: 'authority-baseline-amendment',
      kind: 'high-risk',
      source: 'policy',
      evidenceRef: authority.id + '@' + authority.version
    });
    questions.push({
      id: 'confirm-authority-baseline-amendment',
      question: '是否按当前范围和环境执行这次独立修宪？',
      recommendation: '确认影响分析、兼容、验证和回退均已覆盖后再批准',
      impact: '将修改已冻结的 V1.0 权威基线'
    });
  }
  const git = captureGit(gitRoot);
  return {
    ...input,
    context: {
      ...input.context,
      environment: {
        gitRoot: path.resolve(gitRoot),
        branch: git.branch,
        head: git.head,
        authorityId: authority?.id ?? null,
        authorityVersion: authority?.version ?? null
      }
    },
    signals,
    questions
  };
}

function runGitWithIndex(gitRoot, indexFile, args) {
  const result = spawnSync('git', ['-C', gitRoot, ...args], {
    encoding: 'buffer',
    env: { ...process.env, GIT_INDEX_FILE: indexFile },
    windowsHide: true,
    timeout: 10000
  });
  if (result.error || result.status !== 0) {
    const detail = result.stderr?.toString('utf8').trim()
      || result.error?.message
      || 'unknown';
    throw new Error('Git 工作树快照失败: ' + detail);
  }
  return result.stdout;
}

function captureIndexTree(gitRoot, comparisonTree) {
  const sourceIndex = runGit(gitRoot, ['rev-parse', '--git-path', 'index'], 10000);
  const sourcePath = sourceIndex && path.isAbsolute(sourceIndex)
    ? sourceIndex
    : sourceIndex
      ? path.resolve(gitRoot, sourceIndex)
      : null;
  const indexFile = path.join(os.tmpdir(), 'ai-rd-index-copy-' + crypto.randomUUID());
  try {
    if (!sourcePath || !fs.existsSync(sourcePath)) {
      throw new Error('Git 索引快照失败，未找到当前索引');
    }
    fs.copyFileSync(sourcePath, indexFile);
    const treeHash = runGitWithIndex(gitRoot, indexFile, ['write-tree'])
      .toString('utf8').trim();
    const changedFiles = runGitWithIndex(gitRoot, indexFile, [
      'diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z',
      comparisonTree, treeHash
    ]).toString('utf8').split('\0').filter(Boolean);
    return { treeHash, changedFiles };
  } finally {
    fs.rmSync(indexFile, { force: true });
    fs.rmSync(indexFile + '.lock', { force: true });
  }
}

function captureRepositoryTree(
  gitRoot,
  baseCommit,
  comparisonTree = baseCommit,
  comparisonIndexTree = baseCommit
) {
  if (!gitRoot || !baseCommit) {
    return null;
  }
  const indexFile = path.join(os.tmpdir(), 'ai-rd-index-' + crypto.randomUUID());
  try {
    runGitWithIndex(gitRoot, indexFile, ['read-tree', baseCommit]);
    runGitWithIndex(gitRoot, indexFile, ['add', '-A', '--', '.']);
    const treeHash = runGitWithIndex(gitRoot, indexFile, ['write-tree'])
      .toString('utf8').trim();
    const worktreeChangedFiles = runGitWithIndex(gitRoot, indexFile, [
      'diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z',
      comparisonTree, treeHash
    ]).toString('utf8').split('\0').filter(Boolean);
    const index = captureIndexTree(gitRoot, comparisonIndexTree);
    return {
      baseCommit,
      baselineTree: comparisonTree,
      baselineIndexTree: comparisonIndexTree,
      treeHash,
      indexTreeHash: index.treeHash,
      changedFiles: [...new Set([...worktreeChangedFiles, ...index.changedFiles])]
    };
  } finally {
    fs.rmSync(indexFile, { force: true });
    fs.rmSync(indexFile + '.lock', { force: true });
  }
}

function captureWorktreeTree(task) {
  const gitRoot = task.context?.context?.gitRoot;
  const baseCommit = task.baseline?.git?.head;
  const comparisonTree = task.baseline?.git?.worktreeTree ?? baseCommit;
  const comparisonIndexTree = task.baseline?.git?.indexTree ?? baseCommit;
  return captureRepositoryTree(gitRoot, baseCommit, comparisonTree, comparisonIndexTree);
}

function comparableGitPath(value) {
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function gateTargetPaths(task, gitRoot) {
  return (task.decisionGate.context.targetFiles ?? []).map((target) => {
    const absolute = path.isAbsolute(target)
      ? path.resolve(target)
      : path.resolve(gitRoot, target);
    const relative = path.relative(gitRoot, absolute).replaceAll('\\', '/');
    if (!relative || relative === '.' || relative.startsWith('../') || path.isAbsolute(relative)) {
      throw new Error('gate targetFiles 必须位于当前 Git 根内并指向明确路径: ' + target);
    }
    return comparableGitPath(relative);
  });
}

function assertChangedFilesAllowed(task, snapshot) {
  if (!snapshot) {
    return;
  }
  const targets = gateTargetPaths(task, task.context.context.gitRoot);
  const unexpected = snapshot.changedFiles.filter((filePath) => {
    const normalized = comparableGitPath(filePath);
    return !targets.some((target) => normalized === target || normalized.startsWith(target + '/'));
  });
  if (unexpected.length > 0) {
    throw new Error('实际修改超出 gate targetFiles: ' + unexpected.join(', '));
  }
}

function verificationSnapshot(task, before, after, checks, profile) {
  if (!before || !after) {
    return null;
  }
  if (before.treeHash !== after.treeHash || before.indexTreeHash !== after.indexTreeHash) {
    throw new Error('最终检查改变了被验证的 Git tree 或索引，必须重新评估门禁并重新检查');
  }
  const value = {
    schemaVersion: 1,
    source: 'internal-execution',
    baseCommit: before.baseCommit,
    baselineTree: before.baselineTree,
    gateDecisionContextHash: task.decisionGate.decisionContextHash,
    beforeChecksTree: before.treeHash,
    afterChecksTree: after.treeHash,
    beforeChecksIndexTree: before.indexTreeHash,
    afterChecksIndexTree: after.indexTreeHash,
    treeHash: after.treeHash,
    changedFiles: before.changedFiles,
    checkProfile: profile,
    checkSummaryHash: crypto.createHash('sha256')
      .update(JSON.stringify(checksForStorage(checks))).digest('hex'),
    verifiedAt: new Date().toISOString()
  };
  return {
    ...value,
    snapshotHash: crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
  };
}

function assertAuthorityBaselineCompletion(task, status) {
  if (status !== 'completed') {
    return;
  }
  const gitRoot = task.context?.context?.gitRoot;
  const git = captureGit(gitRoot);
  const baselineAuthority = task.baseline?.authority ?? task.context?.authorityBaseline ?? null;
  const baselineSha256 = baselineAuthority?.sha256
    ?? task.context?.authorityBaseline?.sha256
    ?? null;
  const protectionAnchor = baselineAuthority?.protectionAnchor ?? null;
  const pathAnchor = protectionAnchor ?? (baselineAuthority?.path ? {
    baseline: { path: baselineAuthority.path }
  } : null);
  const changed = authorityBaselineChanged({
    baselineSha256,
    currentSha256: baselineSha256 && baselineAuthority?.path && fs.existsSync(baselineAuthority.path)
      ? hashFile(baselineAuthority.path)
      : null,
    protectionAnchor,
    pathAnchor,
    status: git.status,
    gitRoot
  });
  if (!changed) {
    return;
  }
  if (task.evolution?.proposalId) {
    throw new Error('自动演化 TaskRun 不得修改 V1.0 权威基线');
  }
  const authority = task.context?.authorityBaseline;
  const gate = task.decisionGate;
  if (authority?.changeMode !== 'amendment'
    || gate?.decision !== 'confirm'
    || gate.resolution?.status !== 'approved') {
    throw new Error('普通任务不能修改 V1.0 权威基线');
  }
  if (!gate.context?.targetFiles?.some((filePath) => (
    isAuthorityProtectionPath(filePath, gitRoot, pathAnchor)
  ))) {
    throw new Error('修宪确认范围未包含 V1.0 权威保护锚点');
  }
  const environment = gate.context?.environment;
  if (path.resolve(environment?.gitRoot ?? '') !== path.resolve(gitRoot)
    || environment?.branch !== git.branch
    || environment?.head !== git.head) {
    throw new Error('修宪环境已变化，需要重新评估并确认');
  }
}

function taskPath(stateRoot, taskId) {
  return taskRunViewPath(stateRoot, taskId);
}

function taskLocation(filePath) {
  return {
    stateRoot: path.dirname(path.dirname(filePath)),
    taskId: path.basename(filePath, '.json')
  };
}

function withTaskRunMutationLock(options, callback) {
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  if (!options.taskId) {
    throw new Error('缺少 taskId');
  }
  const lock = acquireTaskRunLock({
    stateRoot,
    taskId: options.taskId,
    timeoutMs: options.taskRunLockTimeoutMs ?? options.finishLockTimeoutMs
  });
  try {
    return callback({ stateRoot, taskId: options.taskId, lock });
  } finally {
    releaseTaskRunLock(lock);
  }
}

function writeTask(filePath, task, eventType, lock) {
  const location = taskLocation(filePath);
  return appendTaskRunEvent({ ...location, task, eventType, lock });
}

function readTask(filePath, lock) {
  return readTaskRun({ ...taskLocation(filePath), lock }).task;
}

function assertTaskIsMutable(task) {
  if (TERMINAL_STATUSES.has(task.status)) {
    throw new Error('TaskRun 已完成，不能更新决策门禁');
  }
}

function derivedTaskType(context) {
  return context.role ?? context.skills[0]?.name ?? null;
}

function alphaLiteContextInput(rootTask) {
  const alphaLite = rootTask?.alphaLite;
  if (!alphaLite?.workflowTier) {
    return undefined;
  }
  const tier = alphaLite.workflowTier;
  return {
    writeTask: true,
    changeKind: alphaLite.changeKind ?? (tier === 'T1' ? 'localized-maintenance' : 'feature'),
    scopeClear: true,
    riskKnown: true,
    lowRisk: tier === 'T1',
    reversible: true,
    externalSideEffects: false,
    checksCanCover: true,
    estimatedFiles: tier === 'T1' ? 5 : null,
    estimatedDiffLines: tier === 'T1' ? 150 : null,
    highRiskSignals: tier === 'T3' ? ['full-verification-requested'] : []
  };
}

function alphaLiteTaskState(rootTask, recordedAt) {
  const baseline = rootTask?.alphaLite;
  if (!baseline?.workflowTier) {
    return null;
  }
  const classification = {
    tier: baseline.workflowTier,
    reasonCodes: baseline.reasonCodes,
    decisionContextHash: null,
    recordedAt
  };
  return {
    schemaVersion: 1,
    tier: baseline.workflowTier,
    workflowTier: baseline.workflowTier,
    initialWorkflowTier: baseline.workflowTier,
    policyId: baseline.policyId,
    changeKind: baseline.changeKind,
    checkProfile: baseline.checkProfile,
    classificationHistory: [classification]
  };
}

function alphaLiteUpgrade(task, gate) {
  const alphaLite = gate.alphaLite ?? task.alphaLite;
  if (!alphaLite || alphaLite.workflowTier === 'T3') {
    return false;
  }
  const upgradeKinds = new Set([
    'authorization-gap',
    'high-risk',
    'irreversible',
    'material-uncertainty',
    'missing-precondition',
    'safety-blocker'
  ]);
  const reasonCodes = gate.signals
    .filter((signal) => upgradeKinds.has(signal.kind))
    .map((signal) => signal.code);
  if (reasonCodes.length === 0) {
    return false;
  }
  const previousTier = alphaLite.workflowTier;
  gate.alphaLite = {
    ...alphaLite,
    tier: 'T3',
    workflowTier: 'T3',
    checkProfile: 'full',
    classificationHistory: [
      ...alphaLite.classificationHistory,
      {
        tier: 'T3',
        previousTier,
        reasonCodes: [...new Set(reasonCodes)].sort(),
        decisionContextHash: gate.decisionContextHash,
        recordedAt: gate.assessedAt
      }
    ]
  };
  return true;
}

function effectiveAlphaLite(task) {
  return task.decisionGate?.alphaLite ?? task.alphaLite ?? null;
}

function projectedAlphaLiteTask(task) {
  const alphaLite = effectiveAlphaLite(task);
  if (!alphaLite || alphaLite === task.alphaLite) {
    return task;
  }
  return {
    ...task,
    workflowTier: alphaLite.workflowTier,
    policyId: alphaLite.policyId,
    classification: {
      ...task.classification,
      tier: measurement(alphaLite.workflowTier, 'derived')
    },
    alphaLite
  };
}

function higherProfile(left, right) {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }
  if (!PROFILE_RANK.has(left) || !PROFILE_RANK.has(right)) {
    return left;
  }
  return PROFILE_RANK.get(left) >= PROFILE_RANK.get(right) ? left : right;
}

function alphaLiteFinalCheck(task, options, identity = {}) {
  const alphaLite = effectiveAlphaLite(task);
  if (!alphaLite?.workflowTier) {
    return { checkProfile: options.checkProfile, decision: null };
  }
  const changeKinds = ['documentation', 'localized-maintenance'].includes(
    alphaLite.changeKind
  )
    ? [alphaLite.changeKind === 'documentation' ? 'documentation' : 'runtime-code']
    : ['runtime-code'];
  const riskSignals = (task.decisionGate?.signals ?? [])
    .filter((signal) => ['high-risk', 'irreversible', 'authorization-gap', 'safety-blocker']
      .includes(signal.kind))
    .map((signal) => signal.code);
  const decision = selectAlphaLiteCheckPolicy({
    tier: alphaLite.workflowTier,
    phase: 'final',
    taskId: identity.taskId,
    snapshotHash: identity.snapshotHash,
    planHash: identity.planHash,
    previousCheck: identity.previousCheck,
    sharedPrerequisitesChanged: identity.sharedPrerequisitesChanged,
    changeKinds,
    riskSignals,
    unknownImpacts: (task.decisionGate.context?.targetFiles?.length ?? 0) === 0,
    sharedFiles: task.context?.authorityBaseline ? task.decisionGate.context?.targetFiles : false,
    releaseRequested: options.checkProfile === 'release'
      || alphaLite.checkProfile === 'release'
  });
  return {
    checkProfile: higherProfile(options.checkProfile, decision.effectiveProfile),
    decision
  };
}

function stableValue(value) {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, stableValue(value[key])])
    );
  }
  return value;
}

function alphaLiteSnapshotHash(snapshot) {
  if (!snapshot?.treeHash || !snapshot?.indexTreeHash) {
    return null;
  }
  return crypto.createHash('sha256').update(JSON.stringify({
    treeHash: snapshot.treeHash,
    indexTreeHash: snapshot.indexTreeHash
  })).digest('hex');
}

function alphaLitePlanHash(plan, options) {
  const value = {
    schemaVersion: 1,
    profile: plan.profile ?? null,
    requestedProfile: plan.requestedProfile ?? null,
    templateId: plan.templateId ?? null,
    role: plan.role ?? null,
    fallbackReason: plan.fallbackReason ?? null,
    checks: plan.checks,
    timeoutMs: Number(options.checkTimeout ?? 600000)
  };
  return crypto.createHash('sha256')
    .update(JSON.stringify(stableValue(value))).digest('hex');
}

function failureReasonMeasurement(value, status) {
  if (value === null || value === undefined || value === '') {
    return measurement();
  }
  const reason = String(value).trim();
  if (status === 'completed' || !reason || reason.length > 500 || /[\r\n]/.test(reason)
    || /(?:password|token|secret|api[_-]?key)\s*[:=]/i.test(reason)) {
    throw new Error('failure-reason 只能用于非 completed 状态的简短脱敏原因');
  }
  return measurement(reason, 'reported');
}

function countMeasurement(value, name) {
  if (value === null || value === undefined) {
    return measurement();
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(name + ' 必须是非负安全整数');
  }
  return measurement(value, 'reported');
}

function readCheckPlan(options, task) {
  const cwd = task.context.context.module?.path
    ?? task.context.context.gitRoot
    ?? task.context.context.cwd;
  const args = [path.join(SYSTEM_ROOT, '40-脚本', 'run-checks.mjs'), '--cwd', cwd];
  if (options.checkProfile) {
    args.push('--profile', options.checkProfile);
  }
  if (task.baseline?.git?.head) {
    args.push('--base-ref', task.baseline.git.head);
  }
  const result = spawnSync(process.execPath, args, {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    timeout: 15000
  });
  if (!result.stdout) {
    throw new Error('check planner did not return JSON: '
      + (result.stderr || result.error?.message || 'unknown'));
  }
  let plan;
  try {
    plan = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error('check planner output is invalid JSON: ' + error.message);
  }
  if (plan.mode !== 'plan' || !Array.isArray(plan.checks)) {
    throw new Error('check planner did not return a valid plan');
  }
  return plan;
}

function readChecks(options, task) {
  if (options.checksFile) {
    const result = JSON.parse(fs.readFileSync(path.resolve(options.checksFile), 'utf8'));
    if (result.mode !== 'execute' || !Array.isArray(result.results)) {
      throw new Error('checksFile 必须是 run-checks.mjs --execute 的 JSON 输出');
    }
    return { checks: result, provenance: 'external-file' };
  }
  if (!options.executeChecks) {
    return { checks: null, provenance: 'none' };
  }
  if (!options.checkProfile) {
    throw new Error('--execute-checks 必须显式提供 --check-profile fast|standard|full|release');
  }
  const cwd = task.context.context.module?.path
    ?? task.context.context.gitRoot
    ?? task.context.context.cwd;
  const args = [path.join(SYSTEM_ROOT, '40-脚本', 'run-checks.mjs'), '--cwd', cwd, '--execute'];
  if (options.checkProfile) {
    args.push('--profile', options.checkProfile);
  }
  if (task.baseline?.git?.head) {
    args.push('--base-ref', task.baseline.git.head);
  }
  if (options.checkTimeout) {
    args.push('--timeout', String(options.checkTimeout));
  }
  const result = spawnSync(process.execPath, args, {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    timeout: Number(options.checkTimeout ?? 600000) + 5000
  });
  if (!result.stdout) {
    throw new Error('验证编排没有返回 JSON: ' + (result.stderr || result.error?.message || 'unknown'));
  }
  try {
    return { checks: JSON.parse(result.stdout), provenance: 'internal-execution' };
  } catch (error) {
    throw new Error('验证编排输出无法解析: ' + error.message);
  }
}

function readObservability(stateRoot, turnId) {
  if (!turnId) {
    return null;
  }
  const filePath = path.join(stateRoot, 'task-observability', 'tasks', turnId + '.json');
  if (!fs.existsSync(filePath)) {
    return {
      turnId,
      path: filePath,
      available: false
    };
  }
  const task = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return {
    turnId,
    path: filePath,
    available: true,
    task
  };
}

function finishWithinReference(finishedAt, reference, toleranceMs = 2000) {
  const finished = Date.parse(finishedAt);
  const started = Date.parse(reference.startedAt);
  const completed = Date.parse(reference.completedAt);
  return Number.isFinite(finished)
    && Number.isFinite(started)
    && Number.isFinite(completed)
    && finished >= started - toleranceMs
    && finished <= completed + toleranceMs;
}

export function linkTaskObservability(options = {}) {
  const observedTask = options.observedTask;
  if (!observedTask?.turnId || !Array.isArray(observedTask.taskRunReferences)) {
    return { linked: [], skipped: [] };
  }
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const referencesByTask = new Map();
  for (const reference of observedTask.taskRunReferences) {
    if (reference?.action !== 'finish' || reference.confidence !== 'actual') {
      continue;
    }
    const references = referencesByTask.get(reference.taskId) ?? [];
    references.push(reference);
    referencesByTask.set(reference.taskId, references);
  }
  const sharedTurn = referencesByTask.size > 1;
  const linked = [];
  const skipped = [];

  for (const [taskId, references] of referencesByTask) {
    let lock = null;
    try {
      lock = acquireTaskRunLock({ stateRoot, taskId });
      const filePath = taskPath(stateRoot, taskId);
      if (!fs.existsSync(filePath)) {
        skipped.push({ taskId, reason: 'task-run-not-found' });
        continue;
      }
      const task = readTask(filePath, lock);
      if (!TERMINAL_STATUSES.has(task.status) || !task.finishedAt) {
        skipped.push({ taskId, reason: 'task-run-not-terminal' });
        continue;
      }
      if (!references.some((reference) => finishWithinReference(task.finishedAt, reference))) {
        skipped.push({ taskId, reason: 'finish-time-mismatch' });
        continue;
      }
      const existingTurnId = task.observability?.turnId ?? null;
      if (existingTurnId && existingTurnId !== observedTask.turnId) {
        skipped.push({ taskId, reason: 'different-turn-already-linked' });
        continue;
      }
      const durationMeasurement = existingTurnId === observedTask.turnId
        ? task.observability?.durationMs ?? measurement()
        : measurement();
      const tokenMeasurement = existingTurnId === observedTask.turnId
        ? task.observability?.providerTokens ?? measurement()
        : measurement();
      task.observability = {
        ...task.observability,
        turnId: observedTask.turnId,
        reportPath: options.reportPath ?? task.observability?.reportPath ?? null,
        durationMs: durationMeasurement,
        providerTokens: tokenMeasurement
      };
      const alreadyRecorded = task.evidence?.some((item) => {
        return item.type === 'observability' && item.taskId === observedTask.turnId;
      });
      if (!alreadyRecorded) {
        task.evidence ??= [];
        task.evidence.push({
          type: 'observability',
          taskId: observedTask.turnId,
          confidence: 'actual',
          scope: sharedTurn ? 'shared-turn' : 'turn-reference'
        });
      }
      writeTask(filePath, task, 'observability.linked', lock);
      linked.push({ taskId, scope: sharedTurn ? 'shared-turn' : 'turn-reference' });
    } catch (error) {
      skipped.push({ taskId, reason: error.message });
    } finally {
      if (lock) {
        releaseTaskRunLock(lock);
      }
    }
  }
  let outcomeProjection = null;
  let projectionError = null;
  if (linked.length > 0) {
    try {
      const projection = reconcileOutcomeProjection({ stateRoot });
      outcomeProjection = {
        projectionHash: projection.contentHash,
        complete: projection.complete,
        integrityComplete: projection.integrityComplete,
        coverage: projection.coverage
      };
    } catch (error) {
      projectionError = error.message;
    }
  }
  return { linked, skipped, outcomeProjection, projectionError };
}

function textDigest(value) {
  const text = typeof value === 'string' ? value : '';
  return {
    bytes: Buffer.byteLength(text, 'utf8'),
    sha256: text === '' ? null : crypto.createHash('sha256').update(text).digest('hex')
  };
}

function outputDigest(value, totalBytes, truncated) {
  const tail = textDigest(value);
  return {
    bytes: Number.isInteger(totalBytes) && totalBytes >= 0 ? totalBytes : tail.bytes,
    tailBytes: tail.bytes,
    sha256: tail.sha256,
    digestScope: truncated === true ? 'tail' : 'full',
    truncated: truncated === true
  };
}

export function checksForStorage(checks) {
  if (!checks) {
    return null;
  }
  return {
    mode: checks.mode ?? null,
    profile: checks.profile ?? null,
    templateId: checks.templateId ?? null,
    role: checks.role ?? null,
    plannedChecks: Number.isInteger(checks.plannedChecks) ? checks.plannedChecks : null,
    status: checks.status ?? null,
    reason: checks.reason ?? null,
    ok: checks.ok === true,
    results: Array.isArray(checks.results) ? checks.results.map((item) => ({
      name: item.name ?? null,
      status: item.status ?? null,
      durationMs: item.durationMs ?? null,
      stdout: outputDigest(item.stdout, item.stdoutBytes, item.stdoutTruncated),
      stderr: outputDigest(item.stderr, item.stderrBytes, item.stderrTruncated),
      error: textDigest(item.error)
    })) : []
  };
}

function failureKind(value) {
  const text = String(value ?? '');
  if (/check-profile|profile/i.test(text)) {
    return 'configuration-error';
  }
  if (/ENOBUFS|maxBuffer/i.test(text)) {
    return 'output-buffer';
  }
  if (/ETIMEDOUT|timed?\s*out/i.test(text)) {
    return 'timeout';
  }
  return text ? 'spawn-error' : 'exit-code';
}

function sanitizedTail(value) {
  return String(value ?? '')
    .slice(-4000)
    .replaceAll(/\u001b\[[0-9;]*m/g, '')
    .replaceAll(/(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/gi, '$1[REDACTED]')
    .replaceAll(/((?:password|passwd|token|secret|api[_-]?key|cookie)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replaceAll(/([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replaceAll(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*/gi, '[REDACTED PRIVATE KEY]');
}

function failedCheck(checks) {
  const item = checks?.results?.find((result) => result.status !== 0 || result.error);
  if (!item) {
    return null;
  }
  return {
    name: item.name ?? null,
    status: item.status ?? null,
    durationMs: item.durationMs ?? null,
    kind: item.error ? failureKind(item.error) : 'exit-code',
    stdoutTail: sanitizedTail(item.stdout),
    stderrTail: sanitizedTail(item.stderr)
  };
}

function failedCheckNames(checks) {
  return [...new Set((checks?.results ?? [])
    .filter((item) => item.status !== 0 || item.error)
    .map((item) => item.name)
    .filter((name) => typeof name === 'string' && name !== ''))];
}

function checkAttemptsPath(stateRoot, taskId) {
  return path.join(stateRoot, 'task-checks', taskId + '-attempts.jsonl');
}

function previousAlphaLiteFinalCheck(stateRoot, taskId, snapshotHash, planHash) {
  const filePath = checkAttemptsPath(stateRoot, taskId);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let record;
    try {
      record = JSON.parse(lines[index]);
    } catch {
      continue;
    }
    if (record.schemaVersion !== 2
      || record.taskId !== taskId
      || record.phase !== 'final'
      || record.provenance !== 'internal-execution'
      || record.confidence !== 'actual'
      || record.snapshotHash !== snapshotHash
      || record.planHash !== planHash
      || !['passed', 'failed'].includes(record.status)) {
      continue;
    }
    return {
      taskId: record.taskId,
      phase: record.phase,
      provenance: 'internal',
      confidence: record.confidence,
      snapshotHash: record.snapshotHash,
      planHash: record.planHash,
      status: record.status,
      failedCheckNames: Array.isArray(record.failedCheckNames)
        ? record.failedCheckNames
        : []
    };
  }
  return null;
}

function appendFailedCheckAttempt(stateRoot, task, details = {}) {
  const directory = path.join(stateRoot, 'task-checks');
  const filePath = checkAttemptsPath(stateRoot, task.taskId);
  fs.mkdirSync(directory, { recursive: true });
  const record = {
    schemaVersion: 2,
    taskId: task.taskId,
    recordedAt: new Date().toISOString(),
    outcome: details.outcome ?? 'failed',
    phase: details.phase ?? null,
    status: details.status ?? 'failed',
    provenance: details.provenance ?? 'none',
    confidence: details.confidence ?? 'unavailable',
    profile: details.profile ?? null,
    snapshotHash: details.snapshotHash ?? null,
    planHash: details.planHash ?? null,
    failedCheckNames: details.failedCheckNames ?? [],
    recommendedAction: details.recommendedAction ?? null,
    checkPolicy: details.checkPolicy ?? null,
    failure: details.failure ?? null,
    checks: checksForStorage(details.checks ?? null)
  };
  fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
  return filePath;
}

export function checkSummary(checks) {
  if (!checks || checks.status === 'unavailable' || checks.reason === 'no-checks-for-profile') {
    return {
      passed: null,
      total: null,
      confidence: 'unavailable'
    };
  }
  return {
    passed: checks.results.filter((item) => item.status === 0 && !item.error).length,
    total: Number.isInteger(checks.plannedChecks) ? checks.plannedChecks : checks.results.length,
    confidence: 'actual'
  };
}

function comparablePath(value) {
  let normalized = path.normalize(value).replaceAll('\\', '/');
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function taskStateLeaseGeneration(stateRoot, taskId, worktreeLease) {
  const eventFile = path.join(taskRunEventDirectory(stateRoot, taskId), '000001.json');
  if (!fs.existsSync(eventFile)) {
    return 'unknown';
  }
  try {
    const event = JSON.parse(fs.readFileSync(eventFile, 'utf8'));
    const { eventHash, ...unsignedEvent } = event;
    const task = event?.eventType === 'task.created' ? event.data?.task : null;
    const binding = task?.coordination?.worktreeLease;
    const validEvent = [1, 2].includes(event?.schemaVersion)
      && event?.sequence === 1
      && event?.taskId === taskId
      && event?.previousEventHash === null
      && /^[a-f0-9]{64}$/.test(eventHash ?? '')
      && crypto.createHash('sha256').update(JSON.stringify(unsignedEvent)).digest('hex') === eventHash;
    const validBinding = task?.schemaVersion >= 6
      && task?.taskId === taskId
      && typeof task?.rootTaskId === 'string'
      && task?.coordination?.schemaVersion === 1
      && task?.coordination?.mode === 'formal-worktree-lease'
      && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
        .test(binding?.leaseId ?? '')
      && /^[a-f0-9]{64}$/.test(binding?.ownerRecordHash ?? '')
      && comparablePath(binding?.stateRoot ?? '') === comparablePath(worktreeLease.lease.stateRoot)
      && /^[a-f0-9]{64}$/.test(binding?.worktree?.identityHash ?? '');
    if (!validEvent || !validBinding) {
      return 'unknown';
    }
    const own = task.rootTaskId === worktreeLease.lease.rootTaskId
      && binding?.leaseId === worktreeLease.lease.leaseId
      && binding?.ownerRecordHash === worktreeLease.lease.recordHash
      && binding?.worktree?.identityHash === worktreeLease.identity.identityHash;
    return own ? 'own' : 'other';
  } catch {
    return 'unknown';
  }
}

function startTaskLocked(options = {}) {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const taskId = options.taskId ?? 'task-' + new Date().toISOString().replace(/[-:.TZ]/g, '')
    + '-' + crypto.randomUUID().slice(0, 8);
  const filePath = taskPath(stateRoot, taskId);
  if (fs.existsSync(filePath) || fs.existsSync(taskRunEventDirectory(stateRoot, taskId))) {
    throw new Error('TaskRun 已存在: ' + taskId);
  }
  const legacyCompatibility = options.compatibilityReason ?? null;
  if (legacyCompatibility !== null
    && !LEGACY_COMPATIBILITY_REASONS.has(legacyCompatibility)) {
    throw new Error('legacy-start compatibility-reason 无效');
  }
  if (legacyCompatibility === null && !options.rootTaskId) {
    throw new Error('start 必须显式传入已完成请求决策和基线冻结的 --root-task-id');
  }
  let rootTask = null;
  if (legacyCompatibility === null) {
    rootTask = assertExecutableV1Root({
      stateRoot,
      rootTaskId: options.rootTaskId,
      serviceScopeRegistry: options.serviceScopeRegistry
    }).rootTask;
  } else if (options.rootTaskId) {
    rootTask = readRootTask({ stateRoot, rootTaskId: options.rootTaskId }).rootTask;
    if (rootTask.versions.metricContractVersion !== 'legacy/unavailable'
      || rootTask.versions.statisticalDefinitionVersion !== 'legacy/unavailable') {
      throw new Error('legacy-start 不能绕过正式 V1.0 RootTask 的启动约束');
    }
  }
  const context = buildContext({
    cwd,
    project: options.project,
    template: options.template,
    intent: options.intent ?? '',
    cross: options.cross,
    systemArea: options.systemArea,
    authorityChange: options.authorityChange,
    alphaLiteInput: alphaLiteContextInput(rootTask)
  });
  const worktreeLease = legacyCompatibility === null
    ? acquireWorktreeLease({
      cwd: context.context.gitRoot,
      taskId,
      rootTaskId: rootTask.rootTaskId,
      stateRoot
    })
    : null;
  let task = null;
  let createdRootTask = false;
  let createdRootTaskEventHash = null;
  let rootLinked = false;
  try {
    const git = captureGit(context.context.gitRoot);
    if (legacyCompatibility === null
      && (git.confidence !== 'actual' || !git.head || git.dirty !== false)) {
      throw new Error('正式 V1.0 TaskRun 必须在干净且可验证的 Git 工作树中启动');
    }
    const initialTree = captureRepositoryTree(git.root, git.head);
    git.worktreeTree = initialTree?.treeHash ?? null;
    git.indexTree = initialTree?.indexTreeHash ?? null;
    const taskType = options.taskType ?? derivedTaskType(context);
    const instructionFiles = [
      ...context.filesToRead,
      ...context.skills.map((skill) => skill.absolutePath),
      ...listFiles(path.join(SYSTEM_ROOT, '50-检查规则'))
    ];
    const now = new Date().toISOString();
    const alphaLite = alphaLiteTaskState(rootTask, now);
    const evolution = evolutionActivation(
      stateRoot,
      options.proposalId ?? null,
      options.variant ?? 'baseline',
      context
    );
    const baselineAuthority = captureAuthoritySnapshot(context.context.gitRoot);
    const baselineFiles = captureFiles(instructionFiles, [context.context.gitRoot, SYSTEM_ROOT]);
    createdRootTask = legacyCompatibility !== null && !options.rootTaskId;
    if (!rootTask) {
      const created = createRootTask({ stateRoot, summary: options.intent ?? '' });
      rootTask = created.rootTask;
      createdRootTaskEventHash = created.events[0].eventHash;
    }
    task = {
      schemaVersion: legacyCompatibility === null ? 6 : 5,
      taskId,
      rootTaskId: rootTask.rootTaskId,
      contractBinding: {
        ...rootTask.versions,
        confidence: 'actual'
      },
      compatibility: legacyCompatibility === null ? null : {
        mode: 'legacy',
        reason: legacyCompatibility,
        metricExcluded: true
      },
      ...(worktreeLease ? {
        coordination: {
          schemaVersion: 1,
          mode: 'formal-worktree-lease',
          worktreeLease: worktreeLease.binding
        }
      } : {}),
      status: 'running',
      variant: options.variant ?? 'baseline',
      startedAt: now,
      finishedAt: null,
      intentSummary: options.intent ?? '',
      workflowTier: alphaLite?.workflowTier ?? null,
      policyId: alphaLite?.policyId ?? null,
      classification: {
        taskType: measurement(taskType, options.taskType ? 'reported' : 'derived'),
        risk: measurement(options.risk ?? null, options.risk ? 'reported' : 'unavailable'),
        complexity: measurement(options.complexity ?? null, options.complexity ? 'reported' : 'unavailable'),
        tier: measurement(alphaLite?.workflowTier ?? null, alphaLite ? 'actual' : 'unavailable')
      },
      alphaLite,
      evolution: {
        ...evolution
      },
      decisionGate: emptyDecisionGate(),
      context,
      baseline: {
        git,
        authority: baselineAuthority,
        files: baselineFiles
      },
      execution: {
        finalGit: null,
        changedFiles: [],
        checks: null,
        checkProvenance: 'none',
        checkSummary: checkSummary(null),
        verificationSnapshot: null
      },
      observability: {
        turnId: null,
        reportPath: null,
        durationMs: measurement(),
        providerTokens: measurement()
      },
      outcome: {
        firstPass: measurement(),
        reworkCount: measurement(),
        userCorrections: measurement(),
        durationMs: measurement()
      },
      knowledge: {
        decision: null,
        scope: null,
        note: null,
        confidence: 'unavailable',
        evidence: []
      },
      evidence: [{
        type: 'root-task',
        rootTaskId: rootTask.rootTaskId,
        confidence: 'actual'
      }]
    };
    assertTaskWorktreeLease(task, { stateRoot });
    writeTask(filePath, task, 'task.created', options.taskRunLock);
    assertTaskWorktreeLease(task, { stateRoot });
    linkTaskRun({
      stateRoot,
      rootTaskId: rootTask.rootTaskId,
      taskId,
      taskRunLock: options.taskRunLock
    });
    rootLinked = true;
    return { task, filePath, stateRoot };
  } catch (error) {
    const cleanupErrors = [];
    let taskRollbackSucceeded = true;
    const taskStateExists = fs.existsSync(filePath)
      || fs.existsSync(taskRunEventDirectory(stateRoot, taskId));
    const taskStateGeneration = taskStateExists && worktreeLease
      ? taskStateLeaseGeneration(stateRoot, taskId, worktreeLease)
      : null;
    const ownTaskState = taskStateExists && (!worktreeLease || taskStateGeneration === 'own');
    if (taskStateExists) {
      let rootLinkKnown = false;
      if (rootTask) {
        try {
          rootLinked = readRootTask({ stateRoot, rootTaskId: rootTask.rootTaskId })
            .rootTask.taskRunIds.includes(taskId);
          rootLinkKnown = true;
        } catch (cleanupError) {
          cleanupErrors.push('RootTask 关联状态无法确认: ' + cleanupError.message);
        }
      }
      if (worktreeLease && taskStateGeneration === 'unknown') {
        taskRollbackSucceeded = false;
        cleanupErrors.push(
          'TaskRun 首事件的 owner 代际无法验证；保留工作树租约并要求独立 state-repair'
        );
      }
      try {
        if (ownTaskState && !rootLinked && rootLinkKnown) {
          if (worktreeLease) {
            taskRollbackSucceeded = false;
            cleanupErrors.push(
              '正式 TaskRun 首事件已持久化；为避免并发删除事件，保留租约并要求独立 state-repair'
            );
          } else {
            removeNewTaskRun({ stateRoot, taskId, lock: options.taskRunLock });
          }
        } else if (ownTaskState) {
          taskRollbackSucceeded = false;
        }
      } catch (cleanupError) {
        taskRollbackSucceeded = false;
        cleanupErrors.push(cleanupError.message);
      }
    }
    if (createdRootTask && rootTask && taskRollbackSucceeded) {
      try {
        removeNewRootTask({
          stateRoot,
          rootTaskId: rootTask.rootTaskId,
          taskId,
          expectedCreatedEventHash: createdRootTaskEventHash
        });
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError.message);
      }
    }
    const remainingTaskState = fs.existsSync(filePath)
      || fs.existsSync(taskRunEventDirectory(stateRoot, taskId));
    const remainingTaskGeneration = remainingTaskState && worktreeLease
      ? taskStateLeaseGeneration(stateRoot, taskId, worktreeLease)
      : null;
    const ownTaskStateRemains = worktreeLease
      ? remainingTaskState && remainingTaskGeneration !== 'other'
      : remainingTaskState;
    if (worktreeLease && !ownTaskStateRemains && !(rootLinked && ownTaskState)) {
      try {
        releaseWorktreeLease({
          identity: worktreeLease.identity,
          leaseId: worktreeLease.lease.leaseId,
          ownerRecordHash: worktreeLease.lease.recordHash,
          taskId,
          rootTaskId: worktreeLease.lease.rootTaskId,
          stateRoot: worktreeLease.lease.stateRoot,
          identityHash: worktreeLease.identity.identityHash,
          reason: 'start-rollback',
          evidenceReference: 'lifecycle:start-rollback',
          metadata: {
            errorCode: error.code ?? null,
            taskStateRemoved: true
          }
        });
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError.message);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new Error(error.message + '；创建回滚失败：' + cleanupErrors.join('；'), {
        cause: error
      });
    }
    throw error;
  }
}

export function startTask(options = {}) {
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const taskId = options.taskId ?? 'task-' + new Date().toISOString().replace(/[-:.TZ]/g, '')
    + '-' + crypto.randomUUID().slice(0, 8);
  return withTaskRunMutationLock({ ...options, stateRoot, taskId }, ({ lock }) => (
    startTaskLocked({ ...options, stateRoot, taskId, taskRunLock: lock })
  ));
}

export function gateTask(options = {}) {
  if (!options.taskId) {
    throw new Error('缺少 taskId');
  }
  return withTaskRunMutationLock(options, ({ stateRoot, lock }) => {
    const filePath = taskPath(stateRoot, options.taskId);
    const task = readTask(filePath, lock);
    assertTaskIsMutable(task);
    assertTaskWorktreeLease(task, { stateRoot });
    const previousGate = task.decisionGate;
    const decisionGate = evaluateDecisionGate(authorityGateInput(task, options.gate));
    if (previousGate?.decisionContextHash === decisionGate.decisionContextHash) {
      decisionGate.resolution = previousGate.resolution ?? null;
    }
    if (previousGate?.alphaLite) {
      decisionGate.alphaLite = previousGate.alphaLite;
    }
    task.schemaVersion = Math.max(Number(task.schemaVersion ?? 0), 3);
    task.decisionGate = decisionGate;
    alphaLiteUpgrade(task, decisionGate);
    writeTask(filePath, task, 'decision-gate.evaluated', lock);
    return { task: projectedAlphaLiteTask(task), filePath, stateRoot };
  });
}

export function confirmTask(options = {}) {
  if (!options.taskId) {
    throw new Error('缺少 taskId');
  }
  return withTaskRunMutationLock(options, ({ stateRoot, lock }) => {
    const filePath = taskPath(stateRoot, options.taskId);
    const task = readTask(filePath, lock);
    assertTaskIsMutable(task);
    assertTaskWorktreeLease(task, { stateRoot });
    task.decisionGate = resolveDecisionGate(task.decisionGate, {
      decision: options.decision,
      decisionContextHash: options.decisionContextHash,
      note: options.note
    });
    writeTask(filePath, task, 'decision-gate.resolved', lock);
    return { task: projectedAlphaLiteTask(task), filePath, stateRoot };
  });
}

function releaseTerminalTaskLease(task, stateRoot) {
  if (task.status === 'completed') {
    return null;
  }
  return releaseTaskWorktreeLease(task, {
    stateRoot,
    reason: 'task-terminal',
    evidenceReference: 'task-run:' + task.taskId + ':terminal',
    metadata: {
      status: task.status,
      finishedAt: task.finishedAt
    }
  });
}

function assertOutcomeProjectionContainsTask(task, stateRoot, taskRunLock, projection) {
  const finishedEvent = taskRunFinishedEvent(readTaskRun({
    stateRoot,
    taskId: task.taskId,
    lock: taskRunLock
  }));
  const projected = projection.records.find((record) => record.taskId === task.taskId);
  if (projected?.authority?.eventHash === finishedEvent.eventHash) {
    return projected;
  }
  const anomaly = projection.anomalies.find((item) => item.taskId === task.taskId);
  if (anomaly?.code === 'task-run-root-binding-missing-or-conflicting') {
    throw new Error('TaskRun 已终态，但 RootTask 缺少精确 task.finished 事件绑定；'
      + '系统不会自动采用 legacy-unavailable 结果，需要显式 state-repair');
  }
  if (anomaly && anomaly.retryable === false) {
    throw new Error('TaskRun 已终态，但 Outcome 权威源不可验证（'
      + anomaly.code + '/' + (anomaly.errorCode ?? 'unavailable') + '）；需要修复权威事件后重试');
  }
  throw new Error('TaskRun/RootTask 终态已提交，但 Outcome 权威投影尚未包含当前 TaskRun；请重试 finish');
}

function finishTaskLocked(options = {}) {
  if (!options.taskId) {
    throw new Error('缺少 taskId');
  }
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const filePath = taskPath(stateRoot, options.taskId);
  const task = readTask(filePath, options.taskRunLock);
  const status = options.status;
  if (!TERMINAL_STATUSES.has(status)) {
    throw new Error('finish status 值无效');
  }
  if (TERMINAL_STATUSES.has(task.status)) {
    if (task.status !== status) {
      throw new Error('TaskRun 已以不同状态完成: ' + task.status);
    }
    let leaseRelease = null;
    if (task.status === 'completed') {
      const root = task.rootTaskId
        ? readRootTask({ stateRoot, rootTaskId: task.rootTaskId }).rootTask
        : null;
      const delivery = root?.outcome.deliveries.find((item) => item.taskId === task.taskId);
      if (delivery) {
        leaseRelease = releaseTaskWorktreeLease(task, {
          stateRoot,
          reason: 'delivery-recorded',
          evidenceReference: 'root-task:delivery:' + task.taskId,
          metadata: { deliveryEventId: delivery.eventId }
        });
      } else {
        assertTaskWorktreeLease(task, { stateRoot });
      }
    }
    const rootOutcome = task.rootTaskId
      ? recordTaskRunOutcome({
        stateRoot,
        rootTaskId: task.rootTaskId,
        taskId: task.taskId,
        taskRunLock: options.taskRunLock
      })
      : null;
    leaseRelease ??= releaseTerminalTaskLease(task, stateRoot);
    const outcomeProjection = reconcileOutcomeProjection({
      stateRoot,
      lockTimeoutMs: options.outcomeLockTimeoutMs
    });
    assertOutcomeProjectionContainsTask(task, stateRoot, options.taskRunLock, outcomeProjection);
    return {
      task: projectedAlphaLiteTask(task),
      filePath,
      stateRoot,
      outcomeAppended: outcomeProjection.addedTaskIds.includes(task.taskId),
      outcomeProjected: true,
      outcomeProjectionHash: outcomeProjection.contentHash,
      outcomeProjectionComplete: outcomeProjection.complete,
      outcomeProjectionIntegrityComplete: outcomeProjection.integrityComplete,
      outcomeProjectionCoverage: outcomeProjection.coverage,
      outcomeProjectionAnomalies: outcomeProjection.anomalies,
      outcomeLegacyArchive: outcomeProjection.legacyArchive,
      outcomeUntrustedProjectionArchive: outcomeProjection.untrustedProjectionArchive,
      rootOutcomeRecorded: rootOutcome ? !rootOutcome.idempotent : false,
      leaseRelease,
      idempotent: true
    };
  }
  assertTaskWorktreeLease(task, { stateRoot });
  assertDecisionGateAllowsCompletion(task, status);
  assertAuthorityBaselineCompletion(task, status);
  if (status === 'completed' && options.checksFile) {
    throw new Error('completed TaskRun 不能使用外部 checks-file，必须由生命周期内部执行检查');
  }
  const formalV1 = task.contractBinding?.metricContractVersion === 'V1.0'
    && task.contractBinding?.statisticalDefinitionVersion === 'V1.0';
  if (status === 'completed' && formalV1 && !options.executeChecks) {
    throw new Error('正式 V1.0 completed TaskRun 必须由生命周期内部执行检查，请传入 --execute-checks 和 --check-profile');
  }
  if (status === 'completed' && options.executeChecks && !options.checkProfile) {
    const reportPath = appendFailedCheckAttempt(stateRoot, task, {
      provenance: 'none',
      profile: null,
      failure: {
        name: 'check-orchestration',
        status: null,
        durationMs: null,
        kind: 'configuration-error'
      }
    });
    throw new Error('--execute-checks 必须显式提供 --check-profile fast|standard|full|release'
      + '；失败记录: ' + reportPath);
  }
  let alphaLiteCheck = alphaLiteFinalCheck(task, options);
  const checkOptions = { ...options, checkProfile: alphaLiteCheck.checkProfile };
  const humanInterventionCount = countMeasurement(
    options.humanInterventionCount,
    'human-interventions'
  );
  const failureReason = failureReasonMeasurement(options.failureReason, status);

  const beforeChecks = status === 'completed' ? captureWorktreeTree(task) : null;
  if (status === 'completed') {
    assertChangedFilesAllowed(task, beforeChecks);
  }
  let alphaLiteCheckIdentity = null;
  if (status === 'completed' && alphaLiteCheck.decision && checkOptions.executeChecks) {
    let checkPlan;
    try {
      checkPlan = readCheckPlan(checkOptions, task);
    } catch (error) {
      const reportPath = appendFailedCheckAttempt(stateRoot, task, {
        phase: 'final',
        provenance: 'none',
        profile: checkOptions.checkProfile ?? null,
        failure: {
          name: 'check-plan',
          status: null,
          durationMs: null,
          kind: failureKind(error.message)
        }
      });
      throw new Error(error.message + '; failed check record: ' + reportPath);
    }
    const snapshotHash = alphaLiteSnapshotHash(beforeChecks);
    const planHash = alphaLitePlanHash(checkPlan, checkOptions);
    const previousCheck = previousAlphaLiteFinalCheck(
      stateRoot,
      task.taskId,
      snapshotHash,
      planHash
    );
    alphaLiteCheckIdentity = {
      taskId: task.taskId,
      snapshotHash,
      planHash,
      previousCheck,
      sharedPrerequisitesChanged: false
    };
    alphaLiteCheck = alphaLiteFinalCheck(task, checkOptions, alphaLiteCheckIdentity);
    if (alphaLiteCheck.checkProfile !== checkOptions.checkProfile) {
      throw new Error('Alpha-Lite final check profile changed after the plan was frozen');
    }
    if (alphaLiteCheck.decision.rerunFailedOnly) {
      const names = previousCheck.failedCheckNames;
      const reportPath = appendFailedCheckAttempt(stateRoot, task, {
        outcome: 'skipped',
        phase: 'final',
        status: 'failed',
        provenance: 'internal-decision',
        confidence: 'actual',
        profile: checkOptions.checkProfile,
        snapshotHash,
        planHash,
        failedCheckNames: names,
        recommendedAction: 'rerun-failed-only',
        checkPolicy: alphaLiteCheck.decision,
        failure: {
          name: names.join(', '),
          status: null,
          durationMs: null,
          kind: 'duplicate-final'
        }
      });
      throw new Error('Alpha-Lite duplicate final blocked; rerun-failed-only: '
        + names.join(', ') + '; decision record: ' + reportPath);
    }
    if (alphaLiteCheck.decision.duplicateFinal) {
      throw new Error('Alpha-Lite duplicate final blocked; the identical internal final already exists');
    }
  }
  let checkExecution;
  try {
    checkExecution = readChecks(checkOptions, task);
  } catch (error) {
    const reportPath = appendFailedCheckAttempt(stateRoot, task, {
      provenance: checkOptions.executeChecks && checkOptions.checkProfile
        ? 'internal-execution'
        : 'none',
      profile: checkOptions.checkProfile ?? null,
      failure: {
        name: 'check-orchestration',
        status: null,
        durationMs: null,
        kind: failureKind(error.message)
      }
    });
    throw new Error(error.message + '；失败记录: ' + reportPath);
  }
  const checks = checkExecution.checks;
  const checkProvenance = checkExecution.provenance;
  const checksSummary = checkSummary(checks);
  if (status === 'completed' && checks && checks.ok !== true) {
    const failure = failedCheck(checks) ?? {
      name: 'check-plan',
      status: null,
      durationMs: null,
      kind: checks.reason ?? 'unavailable'
    };
    const reportPath = appendFailedCheckAttempt(stateRoot, task, {
      phase: 'final',
      status: 'failed',
      provenance: checkProvenance,
      confidence: checkProvenance === 'internal-execution' ? 'actual' : 'unavailable',
      profile: checks.profile ?? checkOptions.checkProfile ?? null,
      snapshotHash: alphaLiteCheckIdentity?.snapshotHash ?? null,
      planHash: alphaLiteCheckIdentity?.planHash ?? null,
      failedCheckNames: failedCheckNames(checks),
      checkPolicy: alphaLiteCheck.decision,
      failure,
      checks
    });
    throw new Error('验证未通过: ' + (failure.name ?? 'unknown')
      + ' (' + failure.kind + ')；失败记录: ' + reportPath);
  }
  const afterChecks = status === 'completed' && checkProvenance === 'internal-execution'
    ? captureWorktreeTree(task)
    : null;
  const verifiedSnapshot = status === 'completed'
    && checkProvenance === 'internal-execution'
    && checks?.ok === true
    ? verificationSnapshot(task, beforeChecks, afterChecks, checks, checks.profile)
    : null;
  const finishedAt = new Date().toISOString();
  const observability = readObservability(stateRoot, options.turnId);
  const observedDuration = observability?.available ? observability.task.timing?.taskWallMs ?? null : null;
  const lifecycleDuration = Math.max(0, Date.parse(finishedAt) - Date.parse(task.startedAt));
  const providerTokens = observability?.available
    ? observability.task.tokens?.providerUsage?.total_tokens ?? null
    : null;
  const duration = observedDuration === null
    ? measurement(lifecycleDuration, 'derived')
    : measurement(observedDuration, 'actual');
  const finalGit = captureGit(task.context.context.gitRoot);
  const changedFiles = beforeChecks?.changedFiles ?? changedPaths(finalGit.status);
  const firstPass = measurement(options.firstPass ?? null, options.firstPass === null || options.firstPass === undefined ? 'unavailable' : 'reported');
  const reworkCount = measurement(options.reworkCount ?? null, options.reworkCount === null || options.reworkCount === undefined ? 'unavailable' : 'reported');
  const userCorrections = measurement(options.userCorrections ?? null, options.userCorrections === null || options.userCorrections === undefined ? 'unavailable' : 'reported');
  const knowledgeDecision = options.knowledgeDecision ?? null;
  assertKnowledgeDecisionGate({
    task,
    status,
    decision: knowledgeDecision,
    scope: options.knowledgeScope ?? null,
    stateRoot,
    checks,
    checkSummary: checksSummary,
    checkProvenance,
    evidence: options.knowledgeEvidence ?? []
  });
  createOutcomeRecord({
    taskId: task.taskId,
    variant: task.variant,
    status,
    firstPass: firstPass.value,
    reworkCount: reworkCount.value,
    checksPassed: checksSummary.passed,
    checksTotal: checksSummary.total,
    durationMs: duration.value,
    knowledgeFiles: null,
    templateExpected: task.context.context.template ? true : null,
    templateMatched: task.context.context.template ? true : null,
    userCorrections: userCorrections.value,
    knowledgeDecision,
    knowledgeScope: options.knowledgeScope ?? null,
    knowledgeNote: options.knowledgeNote ?? null,
    knowledgeEvidence: options.knowledgeEvidence ?? [],
    taskType: task.classification.taskType.value,
    projectId: task.context.context.project?.id ?? null,
    moduleId: task.context.context.module?.id ?? null,
    templateId: task.context.context.template?.id ?? null,
    risk: task.classification.risk.value,
    complexity: task.classification.complexity.value,
    metricSource: 'reported',
    checkSource: checksSummary.confidence,
    durationSource: duration.confidence,
    knowledgeSource: knowledgeDecision === null ? 'unavailable' : 'reported',
    taskRunPath: filePath,
    observabilityTaskId: observability?.available ? options.turnId : null,
    proposalId: task.evolution?.proposalId ?? null
  });
  const outcomesPath = outcomeProjectionPath(stateRoot);
  if (options.outcomes && path.resolve(options.outcomes) !== outcomesPath) {
    throw new Error('finish 的 Outcome 投影路径固定在当前 stateRoot，不能使用自定义 --outcomes');
  }

  task.status = status;
  task.schemaVersion = Math.max(Number(task.schemaVersion ?? 0), 5);
  task.finishedAt = finishedAt;
  task.execution = {
    finalGit,
    changedFiles,
    checks: checksForStorage(checks),
    checkProvenance,
    checkSummary: checksSummary,
    verificationSnapshot: verifiedSnapshot,
    alphaLiteCheckPolicy: alphaLiteCheck.decision
  };
  task.observability = {
    turnId: options.turnId ?? null,
    reportPath: observability?.available ? observability.path : null,
    durationMs: observability?.available ? measurement(observedDuration, 'actual') : measurement(),
    providerTokens: measurement(providerTokens, providerTokens === null ? 'unavailable' : 'actual')
  };
  task.outcome = {
    firstPass,
    reworkCount,
    userCorrections,
    humanInterventionCount,
    failureReason,
    durationMs: duration
  };
  task.knowledge = {
    decision: knowledgeDecision,
    scope: options.knowledgeScope ?? null,
    note: options.knowledgeNote ?? null,
    confidence: knowledgeDecision === null ? 'unavailable' : 'reported',
    evidence: options.knowledgeEvidence ?? []
  };
  if (checks) {
    task.evidence.push({ type: 'checks', confidence: checksSummary.confidence });
  }
  if (observability?.available) {
    task.evidence.push({ type: 'observability', taskId: options.turnId, confidence: 'actual' });
  }
  writeTask(filePath, task, 'task.finished', options.taskRunLock);
  const rootOutcome = task.rootTaskId
    ? recordTaskRunOutcome({
      stateRoot,
      rootTaskId: task.rootTaskId,
      taskId: task.taskId,
      taskRunLock: options.taskRunLock
      })
    : null;
  const leaseRelease = releaseTerminalTaskLease(task, stateRoot);
  const outcomeProjection = reconcileOutcomeProjection({
    stateRoot,
    lockTimeoutMs: options.outcomeLockTimeoutMs
  });
  assertOutcomeProjectionContainsTask(task, stateRoot, options.taskRunLock, outcomeProjection);
  return {
    task: projectedAlphaLiteTask(task),
    filePath,
    stateRoot,
    outcomeAppended: outcomeProjection.addedTaskIds.includes(task.taskId),
    outcomeProjected: true,
    outcomeProjectionHash: outcomeProjection.contentHash,
    outcomeProjectionComplete: outcomeProjection.complete,
    outcomeProjectionIntegrityComplete: outcomeProjection.integrityComplete,
    outcomeProjectionCoverage: outcomeProjection.coverage,
    outcomeProjectionAnomalies: outcomeProjection.anomalies,
    outcomeLegacyArchive: outcomeProjection.legacyArchive,
    outcomeUntrustedProjectionArchive: outcomeProjection.untrustedProjectionArchive,
    rootOutcomeRecorded: rootOutcome ? !rootOutcome.idempotent : false,
    leaseRelease,
    idempotent: false
  };
}

export function finishTask(options = {}) {
  if (!options.taskId) {
    throw new Error('缺少 taskId');
  }
  return withTaskRunMutationLock(options, ({ stateRoot, lock }) => (
    finishTaskLocked({ ...options, stateRoot, taskRunLock: lock })
  ));
}

export function showTask(options = {}) {
  if (!options.taskId) {
    throw new Error('缺少 taskId');
  }
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const filePath = taskPath(stateRoot, options.taskId);
  return { task: projectedAlphaLiteTask(readTask(filePath)), filePath, stateRoot };
}

function normalizeLeaseRecoveryEvidence(value) {
  if (!/^[a-z0-9][a-z0-9._:/#-]{0,255}$/i.test(value ?? '')) {
    throw new Error('工作树租约恢复 evidence-ref 格式无效');
  }
  return value;
}

function assertLeaseOwnerProcessStopped(owner) {
  if (owner.diagnosticOwner.hostname !== os.hostname()) {
    throw new Error('启动孤儿恢复只能核验本机 owner 进程，主机名不一致时失败关闭');
  }
  try {
    process.kill(owner.diagnosticOwner.pid, 0);
  } catch (error) {
    if (error?.code === 'ESRCH') {
      return;
    }
    throw new Error('无法证明工作树租约 owner 进程已经停止');
  }
  throw new Error('工作树租约 owner 进程仍在运行，不能执行启动孤儿恢复');
}

export function showWorktreeLease(options = {}) {
  const current = inspectWorktreeLease({ cwd: options.cwd });
  return {
    schemaVersion: 1,
    status: current.status,
    identity: current.identity,
    lease: current.lease,
    release: current.release,
    activeDirectory: current.paths.activeDirectory
  };
}

export function recoverWorktreeLease(options = {}) {
  if (options.confirmed !== true) {
    throw new Error('工作树租约恢复必须显式传入 --confirm-recovery true');
  }
  const evidenceReference = normalizeLeaseRecoveryEvidence(options.evidenceReference);
  const current = inspectWorktreeLease({ cwd: options.cwd });
  const expected = {
    leaseId: options.expectedLeaseId,
    ownerRecordHash: options.expectedRecordHash,
    taskId: options.taskId,
    rootTaskId: options.rootTaskId,
    stateRoot: current.lease?.stateRoot,
    identityHash: current.identity.identityHash
  };
  const completedRecovery = () => {
    const history = inspectWorktreeLeaseHistory({
      identity: current.identity,
      ...expected,
      stateRoot: undefined
    });
    if (!history) {
      return null;
    }
    if (history.release.metadata?.recoveryEvidenceReference !== evidenceReference) {
      throw new Error('没有与预期证据匹配的工作树租约恢复历史');
    }
    return {
      ...showWorktreeLease({ cwd: options.cwd }),
      recovery: {
        released: false,
        idempotent: true,
        reason: 'already-released',
        owner: history.owner,
        release: history.release,
        historyDirectory: history.historyDirectory,
        manualEvidenceRecorded: true,
        supersededByLifecycle: false
      }
    };
  };
  const historicalRecovery = completedRecovery();
  if (historicalRecovery) {
    return historicalRecovery;
  }
  if (current.status === 'available') {
    const racedRecovery = completedRecovery();
    if (racedRecovery) {
      return racedRecovery;
    }
    throw new Error('没有与预期证据匹配的工作树租约恢复历史');
  }
  if (current.status === 'releasing') {
    const owner = current.lease;
    if (owner.leaseId !== options.expectedLeaseId
      || owner.taskId !== options.taskId
      || owner.rootTaskId !== options.rootTaskId
      || owner.recordHash !== options.expectedRecordHash) {
      const racedRecovery = completedRecovery();
      if (racedRecovery) {
        return racedRecovery;
      }
      throw new Error('工作树租约恢复预期的 taskId、rootTaskId、leaseId 或 recordHash 不匹配');
    }
    throw new Error('工作树租约已经提交原生命周期释放记录；请重试原 finish/deliver，或由下一次正式 start 完成归档');
  }
  const owner = current.lease;
  if (owner.leaseId !== options.expectedLeaseId
    || owner.taskId !== options.taskId
    || owner.rootTaskId !== options.rootTaskId
    || owner.recordHash !== options.expectedRecordHash) {
    const racedRecovery = completedRecovery();
    if (racedRecovery) {
      return racedRecovery;
    }
    throw new Error('工作树租约恢复预期的 taskId、rootTaskId、leaseId 或 recordHash 不匹配');
  }
  const git = captureGit(current.identity.worktreeRoot);
  if (git.confidence !== 'actual' || !git.head || git.dirty !== false) {
    throw new Error('工作树租约恢复只允许在干净且可验证的 Git 工作树执行');
  }
  const root = readRootTask({ stateRoot: owner.stateRoot, rootTaskId: owner.rootTaskId }).rootTask;
  const linked = root.taskRunIds.includes(owner.taskId);
  const viewExists = fs.existsSync(taskRunViewPath(owner.stateRoot, owner.taskId));
  const eventsExist = fs.existsSync(taskRunEventDirectory(owner.stateRoot, owner.taskId));
  let disposition;
  let task = null;
  let deliveryEventId = null;
  let releaseReason;
  let releaseEvidenceReference;
  if (!viewExists && !eventsExist) {
    if (linked || options.ownerInactiveConfirmed !== true) {
      throw new Error('启动孤儿恢复要求 RootTask 未关联该 TaskRun，并显式确认 owner 已停止');
    }
    assertLeaseOwnerProcessStopped(owner);
    disposition = 'start-orphan-before-task-created';
    releaseReason = 'start-rollback';
    releaseEvidenceReference = 'lifecycle:start-rollback';
  } else {
    const stored = readTaskRun({ stateRoot: owner.stateRoot, taskId: owner.taskId });
    task = stored.task;
    assertTaskWorktreeLease(task, { stateRoot: owner.stateRoot });
    if (task.status === 'running') {
      const initialOnly = stored.events.length === 1
        && stored.events[0].eventType === 'task.created';
      if (initialOnly && !linked) {
        throw new Error('task.created 已持久化但 RootTask 未关联；普通恢复不得并发删除事件，请建立独立 state-repair 任务');
      }
      throw new Error('运行中的正式 TaskRun 不能恢复租约；请先正常取消');
    } else if (['failed', 'blocked', 'cancelled'].includes(task.status)) {
      const recorded = root.outcome.taskRuns.results.find((item) => (
        item.taskId === task.taskId
        && item.status === task.status
        && item.finishedAt === task.finishedAt
      ));
      if (!linked || !recorded) {
        throw new Error('非 completed 终态尚未完整记录到 RootTask，必须重试 finish');
      }
      disposition = 'terminal-outcome-recorded';
      releaseReason = 'task-terminal';
      releaseEvidenceReference = 'task-run:' + task.taskId + ':terminal';
    } else if (task.status === 'completed') {
      const delivery = root.outcome.deliveries.find((item) => item.taskId === task.taskId);
      if (!linked || !delivery) {
        throw new Error('completed TaskRun 尚未正式交付，必须重试 deliver');
      }
      disposition = 'completed-delivery-recorded';
      deliveryEventId = delivery.eventId;
      releaseReason = 'delivery-recorded';
      releaseEvidenceReference = 'root-task:delivery:' + task.taskId;
    } else {
      throw new Error('工作树租约 owner TaskRun 状态未知，恢复失败关闭');
    }
  }
  const recovery = releaseWorktreeLease({
    identity: current.identity,
    ...expected,
    reason: releaseReason,
    evidenceReference: releaseEvidenceReference,
    metadata: {
      disposition,
      recoveryEvidenceReference: evidenceReference,
      taskStatus: task?.status ?? null,
      deliveryEventId,
      gitHead: git.head,
      worktreeClean: true
    }
  });
  const manualEvidenceRecorded = recovery.release.metadata?.recoveryEvidenceReference
    === evidenceReference;
  return {
    ...showWorktreeLease({ cwd: options.cwd }),
    recovery: {
      ...recovery,
      manualEvidenceRecorded,
      supersededByLifecycle: !manualEvidenceRecorded
    }
  };
}
