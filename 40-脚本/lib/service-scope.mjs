import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { authorityBaselineSnapshot } from './authority-baseline.mjs';
import { SYSTEM_ROOT } from './registry.mjs';
import { readTaskRun } from './task-run-store.mjs';

const EVENT_TYPES = new Set(['scope.published', 'scope.activated', 'metric.activated']);
const DEFAULT_DECISIONS = new Set(['requires-review', 'in-scope', 'out-of-scope']);
const RULE_DECISIONS = new Set(['in-scope', 'out-of-scope']);
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const TASK_ID_PATTERN = /^task-[a-z0-9][a-z0-9._-]{0,127}$/i;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const METRIC_CONTRACT_VERSION = 'V1.0';
const STATISTICAL_DEFINITION_VERSION = 'V1.0';
const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /authorization\s*[:=]\s*bearer\s+\S+/i,
  /cookie\s*[:=]\s*\S+/i,
  /(?:password|passwd|token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/i
];

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function safeText(value, name, maxLength) {
  if (typeof value !== 'string') {
    throw new Error(name + ' 必须是字符串');
  }
  const normalized = value.trim().replaceAll(/\s+/g, ' ');
  if (!normalized || normalized.length > maxLength) {
    throw new Error(name + ' 长度无效');
  }
  if (SECRET_PATTERNS.some((pattern) => pattern.test(normalized))) {
    throw new Error(name + ' 含疑似凭据或私钥正文');
  }
  return normalized;
}

function assertId(value, name) {
  if (!ID_PATTERN.test(value ?? '')) {
    throw new Error(name + ' 格式无效');
  }
  return value;
}

function normalizeContract(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1) {
    throw new Error('服务范围契约 schemaVersion 必须为 1');
  }
  if (!DEFAULT_DECISIONS.has(value.defaultDecision)) {
    throw new Error('服务范围 defaultDecision 无效');
  }
  if (!Array.isArray(value.rules) || value.rules.length < 1 || value.rules.length > 100) {
    throw new Error('服务范围 rules 必须包含 1 至 100 条规则');
  }
  const ruleIds = new Set();
  const rules = value.rules.map((rule, index) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      throw new Error('服务范围 rules[' + index + '] 无效');
    }
    const id = assertId(rule.id, '服务范围规则 id');
    if (ruleIds.has(id) || !RULE_DECISIONS.has(rule.decision)) {
      throw new Error('服务范围规则重复或 decision 无效: ' + id);
    }
    ruleIds.add(id);
    return {
      id,
      decision: rule.decision,
      description: safeText(rule.description, '服务范围规则说明', 1000)
    };
  });
  return {
    schemaVersion: 1,
    version: assertId(value.version, 'serviceScopeVersion'),
    summary: safeText(value.summary, '服务范围摘要', 500),
    defaultDecision: value.defaultDecision,
    rules
  };
}

function eventHash(event) {
  return digest(JSON.stringify(event));
}

function registryPath(value) {
  return path.resolve(value ?? path.join(SYSTEM_ROOT, '10-注册表', 'service-scopes.json'));
}

function samePath(left, right) {
  const normalize = (value) => process.platform === 'win32'
    ? path.resolve(value).toLowerCase()
    : path.resolve(value);
  return normalize(left) === normalize(right);
}

function activationApproval(options, filePath) {
  const stateRoot = path.resolve(options.stateRoot ?? path.join(SYSTEM_ROOT, '80-运行状态'));
  if (!TASK_ID_PATTERN.test(options.taskId ?? '')
    || !HASH_PATTERN.test(options.decisionContextHash ?? '')) {
    throw new Error('治理激活必须绑定已批准 TaskRun 和 decisionContextHash');
  }
  const task = readTaskRun({ stateRoot, taskId: options.taskId }).task;
  const gate = task.decisionGate;
  const gitRoot = task.context?.context?.gitRoot ?? SYSTEM_ROOT;
  const targetMatches = gate?.context?.targetFiles?.some((target) => (
    samePath(path.resolve(gitRoot, target), filePath)
  ));
  if (task.status !== 'running'
    || !['metrics', 'governance'].includes(task.context?.authorityBaseline?.systemArea)
    || gate?.decision !== 'confirm'
    || gate.resolution?.status !== 'approved'
    || gate.resolution.decisionContextHash !== options.decisionContextHash
    || gate.decisionContextHash !== options.decisionContextHash
    || !gate.signals?.some((signal) => signal.kind === 'high-risk')
    || !targetMatches) {
    throw new Error('治理激活缺少匹配目标文件的 metrics/governance 用户确认');
  }
  return {
    taskId: options.taskId,
    decisionContextHash: options.decisionContextHash
  };
}

function readRawRegistry(filePath) {
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: 1, events: [] };
  }
  const registry = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (registry?.schemaVersion !== 1 || !Array.isArray(registry.events)) {
    throw new Error('服务范围注册表结构无效');
  }
  return registry;
}

function buildState(filePath) {
  const registry = readRawRegistry(filePath);
  const versions = new Map();
  const activations = [];
  const metricActivations = [];
  let previousEventHash = null;
  registry.events.forEach((event, index) => {
    const { eventHash: storedHash, ...unsignedEvent } = event ?? {};
    if (event?.schemaVersion !== 1
      || event.sequence !== index + 1
      || !EVENT_TYPES.has(event.eventType)
      || !Number.isFinite(Date.parse(event.occurredAt))
      || event.previousEventHash !== previousEventHash
      || !HASH_PATTERN.test(storedHash ?? '')
      || eventHash(unsignedEvent) !== storedHash) {
      throw new Error('服务范围事件链校验失败: ' + (index + 1));
    }
    if (event.eventType === 'scope.published') {
      const contract = normalizeContract(event.data?.contract);
      const contractHash = digest(JSON.stringify(contract));
      if (JSON.stringify(contract) !== JSON.stringify(event.data.contract)
        || event.data?.contractHash !== contractHash
        || versions.has(contract.version)) {
        throw new Error('服务范围发布事件无效: ' + contract.version);
      }
      versions.set(contract.version, {
        contract,
        contractHash,
        publishedAt: event.occurredAt,
        eventId: event.eventId
      });
    } else if (event.eventType === 'scope.activated') {
      const version = versions.get(event.data?.version);
      if (!version
        || event.data?.contractHash !== version.contractHash
        || !TASK_ID_PATTERN.test(event.data?.approval?.taskId ?? '')
        || !HASH_PATTERN.test(event.data?.approval?.decisionContextHash ?? '')) {
        throw new Error('服务范围激活事件引用无效');
      }
      activations.push({
        version: event.data.version,
        contractHash: event.data.contractHash,
        activatedAt: event.occurredAt,
        eventId: event.eventId
      });
    } else {
      const activeScope = activations.at(-1);
      if (event.data?.metricContractVersion !== METRIC_CONTRACT_VERSION
        || event.data?.statisticalDefinitionVersion !== STATISTICAL_DEFINITION_VERSION
        || event.data?.serviceScopeVersion !== activeScope?.version
        || event.data?.serviceScopeContractHash !== activeScope?.contractHash
        || !HASH_PATTERN.test(event.data?.authorityBaselineHash ?? '')
        || !TASK_ID_PATTERN.test(event.data?.approval?.taskId ?? '')
        || !HASH_PATTERN.test(event.data?.approval?.decisionContextHash ?? '')
        || metricActivations.length > 0) {
        throw new Error('指标契约激活事件引用无效');
      }
      metricActivations.push({
        metricContractVersion: METRIC_CONTRACT_VERSION,
        statisticalDefinitionVersion: STATISTICAL_DEFINITION_VERSION,
        authorityBaselineHash: event.data.authorityBaselineHash,
        serviceScopeVersion: event.data.serviceScopeVersion,
        serviceScopeContractHash: event.data.serviceScopeContractHash,
        activatedAt: event.occurredAt,
        eventId: event.eventId
      });
    }
    previousEventHash = storedHash;
  });
  return { registry, versions, activations, metricActivations };
}

function view(filePath, state) {
  const activeVersion = state.activations.at(-1)?.version ?? null;
  const metricActivation = state.metricActivations.at(-1) ?? null;
  return {
    serviceScope: {
      schemaVersion: 1,
      activeVersion,
      activeContract: activeVersion ? state.versions.get(activeVersion).contract : null,
      versions: [...state.versions.values()],
      activations: state.activations,
      eventCount: state.registry.events.length,
      lastEventHash: state.registry.events.at(-1)?.eventHash ?? null
    },
    metricContract: {
      activeVersion: metricActivation?.metricContractVersion ?? null,
      statisticalDefinitionVersion: metricActivation?.statisticalDefinitionVersion ?? null,
      activation: metricActivation,
      activations: state.metricActivations
    },
    events: state.registry.events,
    registryFile: filePath
  };
}

function appendEvent(filePath, state, eventType, data) {
  const sequence = state.registry.events.length + 1;
  const unsignedEvent = {
    schemaVersion: 1,
    eventId: 'scope-event-' + new Date().toISOString().replace(/[-:.TZ]/g, '')
      + '-' + crypto.randomUUID().slice(0, 8),
    sequence,
    eventType,
    occurredAt: new Date().toISOString(),
    previousEventHash: state.registry.events.at(-1)?.eventHash ?? null,
    data
  };
  const event = { ...unsignedEvent, eventHash: eventHash(unsignedEvent) };
  const registry = { schemaVersion: 1, events: [...state.registry.events, event] };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(registry, null, 2) + '\n', 'utf8');
}

export function readServiceScopes(options = {}) {
  const filePath = registryPath(options.registryFile);
  return view(filePath, buildState(filePath));
}

export function publishServiceScope(options = {}) {
  const filePath = registryPath(options.registryFile);
  const state = buildState(filePath);
  const contract = normalizeContract(options.contract);
  const contractHash = digest(JSON.stringify(contract));
  const existing = state.versions.get(contract.version);
  if (existing) {
    if (existing.contractHash !== contractHash) {
      throw new Error('serviceScopeVersion 已发布且内容不同: ' + contract.version);
    }
    return { ...view(filePath, state), idempotent: true };
  }
  appendEvent(filePath, state, 'scope.published', { contract, contractHash });
  return { ...readServiceScopes({ registryFile: filePath }), idempotent: false };
}

export function activateServiceScope(options = {}) {
  const filePath = registryPath(options.registryFile);
  const state = buildState(filePath);
  const version = assertId(options.version, 'serviceScopeVersion');
  const published = state.versions.get(version);
  if (!published) {
    throw new Error('只能激活已经发布的 serviceScopeVersion: ' + version);
  }
  const approval = activationApproval(options, filePath);
  if (state.activations.at(-1)?.version === version) {
    return { ...view(filePath, state), idempotent: true };
  }
  appendEvent(filePath, state, 'scope.activated', {
    version,
    contractHash: published.contractHash,
    approval
  });
  return { ...readServiceScopes({ registryFile: filePath }), idempotent: false };
}

export function activateMetricContractV1(options = {}) {
  const filePath = registryPath(options.registryFile);
  const state = buildState(filePath);
  const activeScope = state.activations.at(-1);
  if (!activeScope) {
    throw new Error('指标契约 V1.0 激活前必须先激活 serviceScopeVersion');
  }
  const approval = activationApproval(options, filePath);
  if (state.metricActivations.at(-1)?.metricContractVersion === METRIC_CONTRACT_VERSION) {
    return { ...view(filePath, state), idempotent: true };
  }
  const authority = authorityBaselineSnapshot(SYSTEM_ROOT);
  appendEvent(filePath, state, 'metric.activated', {
    metricContractVersion: METRIC_CONTRACT_VERSION,
    statisticalDefinitionVersion: STATISTICAL_DEFINITION_VERSION,
    authorityBaselineHash: authority.sha256,
    serviceScopeVersion: activeScope.version,
    serviceScopeContractHash: activeScope.contractHash,
    approval
  });
  return { ...readServiceScopes({ registryFile: filePath }), idempotent: false };
}
