import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildContext } from './context-builder.mjs';
import { appendOutcome, createOutcomeRecord } from './outcome.mjs';
import { runGit, SYSTEM_ROOT } from './registry.mjs';

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'blocked', 'cancelled']);

export function measurement(value = null, confidence = 'unavailable') {
  return {
    value: value ?? null,
    confidence: value === null || value === undefined ? 'unavailable' : confidence
  };
}

function hashFile(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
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

function taskPath(stateRoot, taskId) {
  return path.join(stateRoot, 'task-runs', taskId + '.json');
}

function writeTask(filePath, task) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(task, null, 2) + '\n', 'utf8');
}

function readTask(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error('未找到 TaskRun: ' + filePath);
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function derivedTaskType(context) {
  return context.role ?? context.skills[0]?.name ?? null;
}

function readChecks(options, task) {
  if (options.checksFile) {
    const result = JSON.parse(fs.readFileSync(path.resolve(options.checksFile), 'utf8'));
    if (result.mode !== 'execute' || !Array.isArray(result.results)) {
      throw new Error('checksFile 必须是 run-checks.mjs --execute 的 JSON 输出');
    }
    return result;
  }
  if (!options.executeChecks) {
    return null;
  }
  const cwd = task.context.context.module?.path
    ?? task.context.context.gitRoot
    ?? task.context.context.cwd;
  const args = [path.join(SYSTEM_ROOT, '40-脚本', 'run-checks.mjs'), '--cwd', cwd, '--execute'];
  if (options.checkTimeout) {
    args.push('--timeout', String(options.checkTimeout));
  }
  const result = spawnSync(process.execPath, args, {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: Number(options.checkTimeout ?? 600000) + 5000
  });
  if (!result.stdout) {
    throw new Error('验证编排没有返回 JSON: ' + (result.stderr || result.error?.message || 'unknown'));
  }
  try {
    return JSON.parse(result.stdout);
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

function checkSummary(checks) {
  if (!checks) {
    return {
      passed: null,
      total: null,
      confidence: 'unavailable'
    };
  }
  return {
    passed: checks.results.filter((item) => item.status === 0 && !item.error).length,
    total: checks.results.length,
    confidence: 'actual'
  };
}

export function startTask(options = {}) {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const context = buildContext({
    cwd,
    project: options.project,
    template: options.template,
    intent: options.intent ?? '',
    cross: options.cross
  });
  const git = captureGit(context.context.gitRoot);
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const taskId = options.taskId ?? 'task-' + new Date().toISOString().replace(/[-:.TZ]/g, '')
    + '-' + crypto.randomUUID().slice(0, 8);
  const filePath = taskPath(stateRoot, taskId);
  if (fs.existsSync(filePath)) {
    throw new Error('TaskRun 已存在: ' + taskId);
  }
  const taskType = options.taskType ?? derivedTaskType(context);
  const instructionFiles = [
    ...context.filesToRead,
    ...context.skills.map((skill) => skill.absolutePath),
    ...listFiles(path.join(SYSTEM_ROOT, '50-检查规则'))
  ];
  const now = new Date().toISOString();
  const task = {
    schemaVersion: 2,
    taskId,
    status: 'running',
    variant: options.variant ?? 'baseline',
    startedAt: now,
    finishedAt: null,
    intentSummary: options.intent ?? '',
    classification: {
      taskType: measurement(taskType, options.taskType ? 'reported' : 'derived'),
      risk: measurement(options.risk ?? null, options.risk ? 'reported' : 'unavailable'),
      complexity: measurement(options.complexity ?? null, options.complexity ? 'reported' : 'unavailable')
    },
    evolution: {
      proposalId: options.proposalId ?? null
    },
    context,
    baseline: {
      git,
      files: captureFiles(instructionFiles, [context.context.gitRoot, SYSTEM_ROOT])
    },
    execution: {
      finalGit: null,
      changedFiles: [],
      checks: null,
      checkSummary: checkSummary(null)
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
    evidence: []
  };
  writeTask(filePath, task);
  return { task, filePath, stateRoot };
}

export function finishTask(options = {}) {
  if (!options.taskId) {
    throw new Error('缺少 taskId');
  }
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const filePath = taskPath(stateRoot, options.taskId);
  const task = readTask(filePath);
  const status = options.status;
  if (!TERMINAL_STATUSES.has(status)) {
    throw new Error('finish status 值无效');
  }
  if (TERMINAL_STATUSES.has(task.status)) {
    if (task.status !== status) {
      throw new Error('TaskRun 已以不同状态完成: ' + task.status);
    }
    return { task, filePath, stateRoot, idempotent: true };
  }

  const finishedAt = new Date().toISOString();
  const checks = readChecks(options, task);
  const checksSummary = checkSummary(checks);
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
  const changedFiles = changedPaths(finalGit.status);
  const firstPass = measurement(options.firstPass ?? null, options.firstPass === null || options.firstPass === undefined ? 'unavailable' : 'reported');
  const reworkCount = measurement(options.reworkCount ?? null, options.reworkCount === null || options.reworkCount === undefined ? 'unavailable' : 'reported');
  const userCorrections = measurement(options.userCorrections ?? null, options.userCorrections === null || options.userCorrections === undefined ? 'unavailable' : 'reported');
  const knowledgeDecision = options.knowledgeDecision ?? null;
  const outcome = createOutcomeRecord({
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
  const outcomesPath = path.resolve(options.outcomes ?? path.join(stateRoot, 'outcomes.jsonl'));
  const appended = appendOutcome(outcomesPath, outcome);

  task.status = status;
  task.finishedAt = finishedAt;
  task.execution = {
    finalGit,
    changedFiles,
    checks,
    checkSummary: checksSummary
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
    durationMs: duration
  };
  task.knowledge = {
    decision: knowledgeDecision,
    scope: options.knowledgeScope ?? null,
    note: options.knowledgeNote ?? null,
    confidence: knowledgeDecision === null ? 'unavailable' : 'reported',
    evidence: options.knowledgeEvidence ?? []
  };
  task.evidence.push({
    type: 'outcome',
    path: outcomesPath,
    confidence: 'actual'
  });
  if (checks) {
    task.evidence.push({ type: 'checks', confidence: 'actual' });
  }
  if (observability?.available) {
    task.evidence.push({ type: 'observability', taskId: options.turnId, confidence: 'actual' });
  }
  writeTask(filePath, task);
  return { task, filePath, stateRoot, outcomeAppended: appended.appended, idempotent: false };
}

export function showTask(options = {}) {
  if (!options.taskId) {
    throw new Error('缺少 taskId');
  }
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  const filePath = taskPath(stateRoot, options.taskId);
  return { task: readTask(filePath), filePath, stateRoot };
}
