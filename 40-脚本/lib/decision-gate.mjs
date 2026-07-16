import crypto from 'node:crypto';

const BLOCKING_SIGNAL_KINDS = new Set([
  'authorization-gap',
  'missing-precondition',
  'safety-blocker'
]);
const CONFIRM_SIGNAL_KINDS = new Set([
  'high-risk',
  'irreversible',
  'material-uncertainty'
]);
const SIGNAL_KINDS = new Set([
  ...BLOCKING_SIGNAL_KINDS,
  ...CONFIRM_SIGNAL_KINDS,
  'bounded-assumption',
  'information'
]);
const SIGNAL_SOURCES = new Set([
  'user',
  'project',
  'template',
  'skill',
  'policy',
  'inference'
]);
const RESOLUTIONS = new Set(['approve', 'reject']);

function assertSafeText(value, name, maxLength = 2000) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(name + ' 必须是非空字符串');
  }
  if (value.length > maxLength) {
    throw new Error(name + ' 过长');
  }
  const forbidden = [
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
    /authorization\s*[:=]\s*bearer\s+\S+/i,
    /cookie\s*[:=]\s*\S+/i,
    /(?:password|passwd|token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/i,
    /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i
  ];
  if (forbidden.some((pattern) => pattern.test(value))) {
    throw new Error(name + ' 含有疑似凭据或私钥正文');
  }
  return value.trim();
}

function optionalText(value, name, maxLength = 2000) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  return assertSafeText(value, name, maxLength);
}

function textArray(value, name, maxItems = 50) {
  if (value === null || value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new Error(name + ' 必须是最多 ' + maxItems + ' 项的字符串数组');
  }
  return value.map((item, index) => assertSafeText(item, name + '[' + index + ']'));
}

function normalizeContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('context 必须是对象');
  }
  return {
    goal: assertSafeText(value.goal, 'context.goal'),
    scope: textArray(value.scope, 'context.scope', 100),
    behaviorChanges: textArray(value.behaviorChanges, 'context.behaviorChanges', 100),
    targetFiles: textArray(value.targetFiles, 'context.targetFiles', 100),
    environment: normalizeEnvironment(value.environment)
  };
}

function normalizeEnvironment(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('context.environment 必须是对象');
  }
  return {
    gitRoot: assertSafeText(value.gitRoot, 'context.environment.gitRoot'),
    branch: optionalText(value.branch, 'context.environment.branch', 500),
    head: optionalText(value.head, 'context.environment.head', 500),
    authorityId: optionalText(value.authorityId, 'context.environment.authorityId', 500),
    authorityVersion: optionalText(value.authorityVersion, 'context.environment.authorityVersion', 500)
  };
}

function normalizeSignals(value) {
  if (value === null || value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > 50) {
    throw new Error('signals 必须是最多 50 项的数组');
  }
  return value.map((signal, index) => {
    if (!signal || typeof signal !== 'object' || Array.isArray(signal)) {
      throw new Error('signals[' + index + '] 必须是对象');
    }
    const kind = assertSafeText(signal.kind, 'signals[' + index + '].kind', 100);
    const source = assertSafeText(signal.source, 'signals[' + index + '].source', 100);
    if (!SIGNAL_KINDS.has(kind)) {
      throw new Error('signals[' + index + '].kind 值无效');
    }
    if (!SIGNAL_SOURCES.has(source)) {
      throw new Error('signals[' + index + '].source 值无效');
    }
    return {
      code: assertSafeText(signal.code, 'signals[' + index + '].code', 200),
      kind,
      source,
      evidenceRef: optionalText(signal.evidenceRef, 'signals[' + index + '].evidenceRef')
    };
  });
}

function normalizeQuestions(value) {
  if (value === null || value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > 20) {
    throw new Error('questions 必须是最多 20 项的数组');
  }
  return value.map((question, index) => {
    if (!question || typeof question !== 'object' || Array.isArray(question)) {
      throw new Error('questions[' + index + '] 必须是对象');
    }
    return {
      id: assertSafeText(question.id, 'questions[' + index + '].id', 200),
      question: assertSafeText(question.question, 'questions[' + index + '].question'),
      recommendation: optionalText(question.recommendation, 'questions[' + index + '].recommendation'),
      impact: optionalText(question.impact, 'questions[' + index + '].impact')
    };
  });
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

function contextHash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(stableValue(value))).digest('hex');
}

export function emptyDecisionGate() {
  return {
    schemaVersion: 1,
    decision: null,
    reasonCodes: [],
    context: null,
    signals: [],
    assumptions: [],
    questions: [],
    decisionContextHash: null,
    assessedAt: null,
    resolution: null
  };
}

export function evaluateDecisionGate(input, assessedAt = new Date().toISOString()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('gate 输入必须是对象');
  }
  const normalized = {
    context: normalizeContext(input.context),
    signals: normalizeSignals(input.signals),
    assumptions: textArray(input.assumptions, 'assumptions'),
    questions: normalizeQuestions(input.questions)
  };
  const kinds = new Set(normalized.signals.map((signal) => signal.kind));
  const decision = [...kinds].some((kind) => BLOCKING_SIGNAL_KINDS.has(kind))
    ? 'blocked'
    : [...kinds].some((kind) => CONFIRM_SIGNAL_KINDS.has(kind))
      ? 'confirm'
      : 'proceed';
  if (decision === 'confirm' && normalized.questions.length === 0) {
    throw new Error('confirm 决策至少需要一个待确认问题');
  }
  if (kinds.has('bounded-assumption') && normalized.assumptions.length === 0) {
    throw new Error('bounded-assumption 信号至少需要一项假设');
  }
  return {
    schemaVersion: 1,
    decision,
    reasonCodes: [...new Set(normalized.signals.map((signal) => signal.kind))],
    context: normalized.context,
    signals: normalized.signals,
    assumptions: normalized.assumptions,
    questions: normalized.questions,
    decisionContextHash: contextHash(normalized),
    assessedAt,
    resolution: null
  };
}

export function resolveDecisionGate(gate, options = {}, resolvedAt = new Date().toISOString()) {
  if (!gate?.decisionContextHash || gate.decision !== 'confirm') {
    throw new Error('当前任务没有可确认的 confirm 决策');
  }
  if (options.decisionContextHash !== gate.decisionContextHash) {
    throw new Error('确认上下文已变更，需要重新评估');
  }
  if (!RESOLUTIONS.has(options.decision)) {
    throw new Error('confirm decision 只能是 approve 或 reject');
  }
  return {
    ...gate,
    resolution: {
      status: options.decision === 'approve' ? 'approved' : 'rejected',
      decisionContextHash: gate.decisionContextHash,
      note: optionalText(options.note, 'confirm note'),
      resolvedAt
    }
  };
}

export function assertDecisionGateAllowsCompletion(task, status) {
  if (status !== 'completed' || Number(task.schemaVersion ?? 0) < 3) {
    return;
  }
  const gate = task.decisionGate;
  if (!gate?.decision) {
    throw new Error('TaskRun 尚未完成变更决策门禁');
  }
  if (gate.decision === 'blocked') {
    throw new Error('TaskRun 处于 blocked 决策，不能标记为 completed');
  }
  if (gate.decision === 'confirm') {
    const resolution = gate.resolution;
    if (resolution?.status !== 'approved'
      || resolution.decisionContextHash !== gate.decisionContextHash) {
      throw new Error('TaskRun 的 confirm 决策尚未获得有效确认');
    }
  }
}
