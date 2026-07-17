import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  LEGACY_CONTRACT_VERSION,
  assertRootTaskId,
  createRootTask,
  readRootTask,
  removeNewRootTask
} from './root-task.mjs';
import { SYSTEM_ROOT } from './registry.mjs';
import { readServiceScopes } from './service-scope.mjs';

const REQUEST_ID_PATTERN = /^request-[a-z0-9][a-z0-9._-]{0,127}$/i;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const REFERENCE_PATTERN = /^[a-z0-9][a-z0-9._:/#-]{0,255}$/i;
const SCOPE_VERSION_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const DECISIONS = new Set(['accepted', 'rejected']);
const SCOPE_DECISIONS = new Set(['in-scope', 'out-of-scope', 'requires-review']);
const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /authorization\s*[:=]\s*bearer\s+\S+/i,
  /cookie\s*[:=]\s*\S+/i,
  /(?:password|passwd|token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/i,
  /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i
];

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function safeText(value, name, maxLength = 500) {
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

function assertPattern(value, pattern, name) {
  if (!pattern.test(value ?? '')) {
    throw new Error(name + ' 格式无效');
  }
  return value;
}

function resolveStateRoot(value) {
  return path.resolve(value ?? path.join(SYSTEM_ROOT, '80-运行状态'));
}

function requestDirectory(stateRoot) {
  return path.join(resolveStateRoot(stateRoot), 'request-intake');
}

function requestPath(stateRoot, requestId) {
  return path.join(
    requestDirectory(stateRoot),
    assertPattern(requestId, REQUEST_ID_PATTERN, 'requestId') + '.json'
  );
}

function eventHash(event) {
  return digest(JSON.stringify(event));
}

function normalizedReceived(data) {
  const serviceScopeVersion = data?.serviceScopeVersion;
  if (serviceScopeVersion !== LEGACY_CONTRACT_VERSION
    && !SCOPE_VERSION_PATTERN.test(serviceScopeVersion ?? '')) {
    throw new Error('请求 serviceScopeVersion 无效');
  }
  const deduplication = data?.deduplication;
  if (!['unique', 'duplicate'].includes(deduplication?.status)
    || (deduplication.status === 'unique' && deduplication.duplicateOf !== null)
    || (deduplication.status === 'duplicate'
      && !REQUEST_ID_PATTERN.test(deduplication.duplicateOf ?? ''))) {
    throw new Error('请求去重结果无效');
  }
  const serviceScopeContractHash = data?.serviceScopeContractHash;
  if ((serviceScopeVersion === LEGACY_CONTRACT_VERSION && serviceScopeContractHash !== null)
    || (serviceScopeVersion !== LEGACY_CONTRACT_VERSION
      && !HASH_PATTERN.test(serviceScopeContractHash ?? ''))) {
    throw new Error('请求服务范围哈希无效');
  }
  return {
    summary: safeText(data?.summary, '请求目标摘要'),
    sourceReference: assertPattern(data?.sourceReference, REFERENCE_PATTERN, '请求来源引用'),
    contentHash: assertPattern(data?.contentHash, HASH_PATTERN, '请求内容哈希'),
    rootTaskId: assertRootTaskId(data?.rootTaskId),
    deduplication: {
      status: deduplication.status,
      duplicateOf: deduplication.duplicateOf
    },
    serviceScopeVersion,
    serviceScopeContractHash
  };
}

function normalizedDecision(data) {
  if (!DECISIONS.has(data?.decision) || !SCOPE_DECISIONS.has(data?.scopeDecision)) {
    throw new Error('请求处理或服务范围决策无效');
  }
  return {
    decision: data.decision,
    scopeDecision: data.scopeDecision,
    scopeRuleId: data.scopeRuleId === null
      ? null
      : assertPattern(data.scopeRuleId, SCOPE_VERSION_PATTERN, '服务范围规则 id'),
    evidenceReference: assertPattern(data?.evidenceReference, REFERENCE_PATTERN, '请求决策证据引用')
  };
}

function readRecord(filePath, requestId) {
  if (!fs.existsSync(filePath)) {
    throw new Error('未找到请求入池记录: ' + requestId);
  }
  const record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (record?.schemaVersion !== 1 || !Array.isArray(record.events) || record.events.length < 1) {
    throw new Error('请求入池记录结构无效');
  }
  let previousEventHash = null;
  record.events.forEach((event, index) => {
    const { eventHash: storedHash, ...unsignedEvent } = event ?? {};
    const expectedType = index === 0 ? 'request.received' : 'request.decided';
    if (event?.schemaVersion !== 1
      || event.requestId !== requestId
      || event.sequence !== index + 1
      || event.eventType !== expectedType
      || index > 1
      || !Number.isFinite(Date.parse(event.occurredAt))
      || event.previousEventHash !== previousEventHash
      || !HASH_PATTERN.test(storedHash ?? '')
      || eventHash(unsignedEvent) !== storedHash) {
      throw new Error('请求入池事件链校验失败: ' + requestId);
    }
    const normalized = index === 0
      ? normalizedReceived(event.data)
      : normalizedDecision(event.data);
    if (JSON.stringify(normalized) !== JSON.stringify(event.data)) {
      throw new Error('请求入池事件内容未规范化: ' + requestId);
    }
    previousEventHash = storedHash;
  });
  return record;
}

function requestView(record) {
  const received = record.events[0];
  const data = received.data;
  const decisionEvent = record.events[1] ?? null;
  const duplicateDecision = data.deduplication.status === 'duplicate'
    ? {
        decision: 'rejected',
        scopeDecision: null,
        scopeRuleId: null,
        evidenceReference: 'request:' + data.deduplication.duplicateOf,
        decidedAt: received.occurredAt,
        automatic: true,
        reason: 'exact-duplicate'
      }
    : null;
  return {
    schemaVersion: 1,
    requestId: received.requestId,
    receivedAt: received.occurredAt,
    ...data,
    status: data.deduplication.status === 'duplicate'
      ? 'duplicate'
      : decisionEvent?.data.decision ?? 'pending',
    decision: decisionEvent
      ? { ...decisionEvent.data, decidedAt: decisionEvent.occurredAt, automatic: false }
      : duplicateDecision,
    eventCount: record.events.length,
    lastEventHash: record.events.at(-1).eventHash
  };
}

function newEvent(requestId, sequence, eventType, data, previousEventHash = null, occurredAt = null) {
  const unsignedEvent = {
    schemaVersion: 1,
    eventId: 'request-event-' + new Date().toISOString().replace(/[-:.TZ]/g, '')
      + '-' + crypto.randomUUID().slice(0, 8),
    requestId,
    sequence,
    eventType,
    occurredAt: occurredAt ?? new Date().toISOString(),
    previousEventHash,
    data
  };
  return { ...unsignedEvent, eventHash: eventHash(unsignedEvent) };
}

function writeRecord(filePath, record, exclusive = false) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(record, null, 2) + '\n', {
    encoding: 'utf8',
    flag: exclusive ? 'wx' : 'w'
  });
}

export function listRequests(options = {}) {
  const directory = requestDirectory(options.stateRoot);
  if (!fs.existsSync(directory)) {
    return { requests: [], directory };
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile() || !/^request-[a-z0-9][a-z0-9._-]{0,127}\.json$/i.test(entry.name))) {
    throw new Error('请求入池目录包含无法识别的条目');
  }
  const requests = entries.map((entry) => {
    const requestId = entry.name.slice(0, -5);
    return requestView(readRecord(path.join(directory, entry.name), requestId));
  }).sort((left, right) => left.receivedAt.localeCompare(right.receivedAt));
  return { requests, directory };
}

export function readRequest(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const requestId = assertPattern(options.requestId, REQUEST_ID_PATTERN, 'requestId');
  const filePath = requestPath(stateRoot, requestId);
  return { request: requestView(readRecord(filePath, requestId)), filePath, stateRoot };
}

export function receiveRequest(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const summary = safeText(options.summary, '请求目标摘要');
  const sourceReference = assertPattern(options.sourceReference, REFERENCE_PATTERN, '请求来源引用');
  const contentHash = assertPattern(options.contentHash, HASH_PATTERN, '请求内容哈希').toLowerCase();
  const receivedAt = new Date().toISOString();
  const requestId = assertPattern(options.requestId ?? (
    'request-' + receivedAt.replace(/[-:.TZ]/g, '') + '-' + crypto.randomUUID().slice(0, 8)
  ), REQUEST_ID_PATTERN, 'requestId');
  const existing = listRequests({ stateRoot }).requests.find((request) => (
    request.sourceReference === sourceReference
    && request.contentHash === contentHash
    && request.deduplication.status === 'unique'
  ));
  const governance = readServiceScopes({ registryFile: options.serviceScopeRegistry });
  const scope = governance.serviceScope;
  const metricContractVersion = governance.metricContract.activeVersion
    ?? LEGACY_CONTRACT_VERSION;
  const statisticalDefinitionVersion = governance.metricContract.statisticalDefinitionVersion
    ?? LEGACY_CONTRACT_VERSION;
  const activeScope = scope.activeVersion
    ? scope.versions.find((item) => item.contract.version === scope.activeVersion)
    : null;
  let rootTaskId = existing?.rootTaskId ?? null;
  let createdRootTaskId = null;
  let createdRootTaskEventHash = null;
  if (!existing) {
    const created = createRootTask({
      stateRoot,
      rootTaskId: options.rootTaskId,
      summary,
      sourceReference: 'request:' + requestId,
      contentHash,
      metricContractVersion,
      statisticalDefinitionVersion,
      serviceScopeVersion: scope.activeVersion ?? LEGACY_CONTRACT_VERSION,
      serviceScopeRegistry: options.serviceScopeRegistry
    });
    rootTaskId = created.rootTask.rootTaskId;
    createdRootTaskId = rootTaskId;
    createdRootTaskEventHash = created.events[0].eventHash;
  }
  const data = normalizedReceived({
    summary,
    sourceReference,
    contentHash,
    rootTaskId,
    deduplication: {
      status: existing ? 'duplicate' : 'unique',
      duplicateOf: existing?.requestId ?? null
    },
    serviceScopeVersion: scope.activeVersion ?? LEGACY_CONTRACT_VERSION,
    serviceScopeContractHash: activeScope?.contractHash ?? null
  });
  const filePath = requestPath(stateRoot, requestId);
  try {
    writeRecord(filePath, {
      schemaVersion: 1,
      events: [newEvent(requestId, 1, 'request.received', data, null, receivedAt)]
    }, true);
  } catch (error) {
    if (createdRootTaskId) {
      removeNewRootTask({
        stateRoot,
        rootTaskId: createdRootTaskId,
        expectedCreatedEventHash: createdRootTaskEventHash
      });
    }
    throw error;
  }
  return readRequest({ stateRoot, requestId });
}

function validateScopeDecision(request, options) {
  const scopeDecision = options.scopeDecision;
  const scopeRuleId = options.scopeRuleId ?? null;
  if (request.serviceScopeVersion === LEGACY_CONTRACT_VERSION) {
    if (scopeDecision !== 'requires-review' || scopeRuleId !== null) {
      throw new Error('legacy/unavailable 请求只能记录 requires-review 且不能引用范围规则');
    }
    return;
  }
  const scope = readServiceScopes({ registryFile: options.serviceScopeRegistry }).serviceScope;
  const published = scope.versions.find((item) => (
    item.contract.version === request.serviceScopeVersion
    && item.contractHash === request.serviceScopeContractHash
  ));
  if (!published) {
    throw new Error('请求绑定的服务范围版本不可验证');
  }
  if (scopeDecision === 'requires-review') {
    if (scopeRuleId !== null) {
      throw new Error('requires-review 不能引用确定性范围规则');
    }
    return;
  }
  const rule = published.contract.rules.find((item) => item.id === scopeRuleId);
  if (!rule || rule.decision !== scopeDecision) {
    throw new Error('服务范围决策与规则证据不一致');
  }
}

export function decideRequest(options = {}) {
  const current = readRequest(options);
  const request = current.request;
  if (request.deduplication.status === 'duplicate') {
    throw new Error('重复请求已自动记录拒绝结果，不能再次决策');
  }
  const data = normalizedDecision({
    decision: options.decision,
    scopeDecision: options.scopeDecision,
    scopeRuleId: options.scopeRuleId ?? null,
    evidenceReference: options.evidenceReference
  });
  if (data.decision === 'accepted' && data.scopeDecision !== 'in-scope') {
    throw new Error('正式接受的请求必须明确判定为 in-scope');
  }
  validateScopeDecision(request, { ...options, ...data });
  if (request.decision) {
    const existing = {
      decision: request.decision.decision,
      scopeDecision: request.decision.scopeDecision,
      scopeRuleId: request.decision.scopeRuleId,
      evidenceReference: request.decision.evidenceReference
    };
    if (JSON.stringify(existing) !== JSON.stringify(data)) {
      throw new Error('请求接受或拒绝事件已经记录，不能重置');
    }
    return { ...current, idempotent: true };
  }
  const record = readRecord(current.filePath, request.requestId);
  const event = newEvent(
    request.requestId,
    2,
    'request.decided',
    data,
    record.events[0].eventHash
  );
  writeRecord(current.filePath, { schemaVersion: 1, events: [...record.events, event] });
  return { ...readRequest(options), idempotent: false };
}

export function assertExecutableV1Root(options = {}) {
  const current = readRootTask(options);
  const rootTask = current.rootTask;
  if (rootTask.versions.metricContractVersion !== 'V1.0'
    || rootTask.versions.statisticalDefinitionVersion !== 'V1.0') {
    throw new Error('start 只允许启动正式 V1.0 RootTask；历史任务使用 legacy-start');
  }
  const requestId = rootTask.sourceReference.startsWith('request:')
    ? rootTask.sourceReference.slice('request:'.length)
    : null;
  if (!REQUEST_ID_PATTERN.test(requestId ?? '')) {
    throw new Error('V1.0 RootTask 未绑定有效的请求入池记录');
  }
  const request = readRequest({ stateRoot: options.stateRoot, requestId }).request;
  if (request.deduplication.status !== 'unique'
    || request.rootTaskId !== rootTask.rootTaskId
    || request.contentHash !== rootTask.contentHash
    || request.serviceScopeVersion !== rootTask.versions.serviceScopeVersion) {
    throw new Error('V1.0 请求与 RootTask 的身份或版本绑定不一致');
  }
  if (request.decision?.decision !== 'accepted'
    || request.decision.scopeDecision !== 'in-scope') {
    throw new Error('V1.0 TaskRun 启动前请求必须已 accepted 且明确 in-scope');
  }
  validateScopeDecision(request, {
    serviceScopeRegistry: options.serviceScopeRegistry,
    scopeDecision: request.decision.scopeDecision,
    scopeRuleId: request.decision.scopeRuleId
  });
  const baseline = rootTask.executionBaseline;
  if (!baseline || baseline.scope.status !== 'active') {
    throw new Error('V1.0 TaskRun 启动前必须冻结有效的可执行基线和首次时间预算');
  }
  if (Date.parse(request.decision.decidedAt) > Date.parse(rootTask.executableBaselineAt)) {
    throw new Error('V1.0 可执行基线不能早于请求接受和范围决策');
  }
  if (rootTask.outcome.exclusion || rootTask.outcome.state === 'accepted') {
    throw new Error('已排除或已验收的 RootTask 不能再启动普通 TaskRun');
  }
  return { ...current, request };
}
