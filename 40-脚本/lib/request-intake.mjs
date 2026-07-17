import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './atomic-file.mjs';
import {
  LEGACY_CONTRACT_VERSION,
  assertRootTaskId,
  createRootTask,
  readRootTask,
  removeNewRootTask
} from './root-task.mjs';
import {
  acquireRootTaskLock,
  assertRootTaskLock,
  releaseRootTaskLock
} from './root-task-lock.mjs';
import {
  acquireRequestIntakeLock,
  assertRequestIntakeLock,
  releaseRequestIntakeLock
} from './request-intake-lock.mjs';
import { SYSTEM_ROOT } from './registry.mjs';
import { readServiceScopes } from './service-scope.mjs';

const REQUEST_ID_PATTERN = /^request-[a-z0-9][a-z0-9._-]{0,127}$/i;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const REFERENCE_PATTERN = /^[a-z0-9][a-z0-9._:/#-]{0,255}$/i;
const SCOPE_VERSION_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const DECISIONS = new Set(['accepted', 'rejected']);
const SCOPE_DECISIONS = new Set(['in-scope', 'out-of-scope', 'requires-review']);
const TRANSACTION_EVENT_TYPES = new Set([
  'request-receipt.initiated',
  'request-receipt.committed',
  'request-receipt.aborted'
]);
const TRANSACTION_ABORT_REASONS = new Set([
  'no-authority-published',
  'synchronous-failure',
  'synchronous-rollback'
]);
const ROOT_GENERATION_PROTOCOL = 'transaction-terminal-v1';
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

function requestEventRoot(stateRoot) {
  return path.join(resolveStateRoot(stateRoot), 'request-events');
}

function requestEventDirectory(stateRoot, requestId) {
  return path.join(
    requestEventRoot(stateRoot),
    assertPattern(requestId, REQUEST_ID_PATTERN, 'requestId')
  );
}

function requestEventPath(stateRoot, requestId, sequence) {
  return path.join(
    requestEventDirectory(stateRoot, requestId),
    String(sequence).padStart(6, '0') + '.json'
  );
}

function transactionRoot(stateRoot) {
  return path.join(resolveStateRoot(stateRoot), 'request-transactions');
}

function transactionDirectory(stateRoot, requestId) {
  return path.join(
    transactionRoot(stateRoot),
    assertPattern(requestId, REQUEST_ID_PATTERN, 'requestId')
  );
}

function transactionEventPath(stateRoot, requestId, sequence) {
  return path.join(
    transactionDirectory(stateRoot, requestId),
    String(sequence).padStart(6, '0') + '.json'
  );
}

function activeTransactionDirectory(stateRoot) {
  return path.join(resolveStateRoot(stateRoot), 'request-transaction-active');
}

function activeTransactionPath(stateRoot, requestId) {
  return path.join(
    activeTransactionDirectory(stateRoot),
    assertPattern(requestId, REQUEST_ID_PATTERN, 'requestId') + '.json'
  );
}

function legacyRootBindingPath(stateRoot, requestId) {
  return path.join(
    resolveStateRoot(stateRoot),
    'request-root-bindings',
    assertPattern(requestId, REQUEST_ID_PATTERN, 'requestId') + '.json'
  );
}

function legacyRootBindingPendingDirectory(stateRoot, requestId) {
  return path.join(
    resolveStateRoot(stateRoot),
    'request-root-binding-pending',
    assertPattern(requestId, REQUEST_ID_PATTERN, 'requestId')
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
  const rootGenerationProtocol = data?.rootGenerationProtocol;
  if (rootGenerationProtocol !== undefined
    && rootGenerationProtocol !== ROOT_GENERATION_PROTOCOL) {
    throw new Error('请求 RootTask 代际协议无效');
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
    serviceScopeContractHash,
    ...(rootGenerationProtocol === undefined ? {} : { rootGenerationProtocol })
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

function validateRequestRecord(record, requestId) {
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

function readRecordFromFile(filePath, requestId) {
  if (!fs.existsSync(filePath)) {
    throw new Error('未找到请求入池记录: ' + requestId);
  }
  return validateRequestRecord(JSON.parse(fs.readFileSync(filePath, 'utf8')), requestId);
}

function readEventRecordFromDirectory(directory, requestId) {
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
    throw new Error('未找到请求入池事件: ' + requestId);
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile() || !/^\d{6}\.json$/.test(entry.name))) {
    throw new Error('请求入池事件目录包含无法识别的条目: ' + requestId);
  }
  const files = entries.map((entry) => entry.name).sort();
  if (files.length < 1 || files.some((fileName, index) => (
    fileName !== String(index + 1).padStart(6, '0') + '.json'
  ))) {
    throw new Error('请求入池事件序号不连续: ' + requestId);
  }
  const events = files.map((fileName) => (
    JSON.parse(fs.readFileSync(path.join(directory, fileName), 'utf8'))
  ));
  return validateRequestRecord({ schemaVersion: 1, events }, requestId);
}

function readEventRecord(stateRoot, requestId) {
  return readEventRecordFromDirectory(requestEventDirectory(stateRoot, requestId), requestId);
}

function readRecord(stateRoot, requestId) {
  const directory = requestEventDirectory(stateRoot, requestId);
  return fs.existsSync(directory)
    ? readEventRecordFromDirectory(directory, requestId)
    : readRecordFromFile(requestPath(stateRoot, requestId), requestId);
}

function recordExists(stateRoot, requestId) {
  return fs.existsSync(requestEventDirectory(stateRoot, requestId))
    || fs.existsSync(requestPath(stateRoot, requestId));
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

function newRequestEvent(requestId, sequence, eventType, data, previousEventHash = null, occurredAt = null) {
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

function cleanupRequestViewPending(stateRoot, requestId, lock) {
  assertRequestIntakeLock(lock, { stateRoot });
  const directory = path.join(
    resolveStateRoot(stateRoot),
    'request-view-pending',
    requestId
  );
  if (!fs.existsSync(directory)) {
    return;
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile() || !/^[a-f0-9-]+\.tmp$/i.test(entry.name))) {
    throw new Error('Request view pending 包含无法识别的条目: ' + requestId);
  }
  entries.forEach((entry) => fs.rmSync(path.join(directory, entry.name)));
  try {
    fs.rmdirSync(directory);
  } catch {
    // 非权威 view pending 父级清理失败不改变 Request 事件。
  }
}

function writeRequestView(stateRoot, requestId, record, lock) {
  assertRequestIntakeLock(lock, { stateRoot });
  atomicWriteFile(
    requestPath(stateRoot, requestId),
    JSON.stringify(record, null, 2) + '\n',
    path.join(resolveStateRoot(stateRoot), 'request-view-pending', requestId)
  );
  cleanupRequestViewPending(stateRoot, requestId, lock);
}

function migrateLegacyRecord(stateRoot, requestId, lock) {
  assertRequestIntakeLock(lock, { stateRoot });
  const directory = requestEventDirectory(stateRoot, requestId);
  if (fs.existsSync(directory)) {
    return readEventRecord(stateRoot, requestId);
  }
  const record = readRecordFromFile(requestPath(stateRoot, requestId), requestId);
  const pendingRoot = path.join(
    resolveStateRoot(stateRoot),
    'request-event-pending',
    requestId
  );
  const pending = path.join(pendingRoot, 'migration-' + crypto.randomUUID());
  fs.mkdirSync(pending, { recursive: true });
  try {
    record.events.forEach((event, index) => {
      fs.writeFileSync(
        path.join(pending, String(index + 1).padStart(6, '0') + '.json'),
        JSON.stringify(event, null, 2) + '\n',
        { encoding: 'utf8', flag: 'wx' }
      );
    });
    readEventRecordFromDirectory(pending, requestId);
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    fs.renameSync(pending, directory);
  } catch (error) {
    try {
      fs.rmSync(pending, { recursive: true, force: true });
    } catch {
      // 非权威迁移暂存不会替代 legacy 记录，保留原始错误。
    }
    throw error;
  }
  const migrated = readEventRecord(stateRoot, requestId);
  cleanupRequestEventPending(stateRoot, requestId, lock);
  return migrated;
}

function ensureEventAuthority(stateRoot, requestId, lock) {
  return fs.existsSync(requestEventDirectory(stateRoot, requestId))
    ? readEventRecord(stateRoot, requestId)
    : migrateLegacyRecord(stateRoot, requestId, lock);
}

function publishFirstRequestEvent(stateRoot, requestId, event, candidate) {
  const directory = requestEventDirectory(stateRoot, requestId);
  if (fs.existsSync(directory)) {
    if (!fs.statSync(directory).isDirectory() || fs.readdirSync(directory).length !== 0) {
      throw new Error('Request 首事件最终目录已经包含权威或未知内容: ' + requestId);
    }
    fs.rmdirSync(directory);
  }
  const pendingRoot = path.join(
    resolveStateRoot(stateRoot),
    'request-event-pending',
    requestId
  );
  const pending = path.join(pendingRoot, 'first-' + crypto.randomUUID());
  fs.mkdirSync(pending, { recursive: true });
  try {
    fs.writeFileSync(
      path.join(pending, '000001.json'),
      JSON.stringify(event, null, 2) + '\n',
      { encoding: 'utf8', flag: 'wx' }
    );
    readEventRecordFromDirectory(pending, requestId);
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    fs.renameSync(pending, directory);
  } catch (error) {
    if (fs.existsSync(directory)) {
      const published = readEventRecord(stateRoot, requestId);
      if (published.events[0].eventHash === event.eventHash) {
        return candidate;
      }
    }
    try {
      fs.rmSync(pending, { recursive: true, force: true });
    } catch {
      // 非权威首事件 staging 不改变最终 Request 事件。
    }
    throw error;
  }
  return candidate;
}

function publishRequestEvent(stateRoot, event, expectedPreviousEventHash, lock) {
  assertRequestIntakeLock(lock, { stateRoot });
  const requestId = assertPattern(event?.requestId, REQUEST_ID_PATTERN, 'requestId');
  const directory = requestEventDirectory(stateRoot, requestId);
  if (!fs.existsSync(directory) && fs.existsSync(requestPath(stateRoot, requestId))) {
    throw new Error('legacy Request 必须先迁移再追加事件: ' + requestId);
  }
  const existing = eventRecordIfExists(stateRoot, requestId);
  const events = existing?.events ?? [];
  if ((events.at(-1)?.eventHash ?? null) !== expectedPreviousEventHash) {
    throw new Error('Request 事件链头已经变化，拒绝陈旧快照追加');
  }
  const candidate = validateRequestRecord({ schemaVersion: 1, events: [...events, event] }, requestId);
  if (events.length === 0) {
    return publishFirstRequestEvent(stateRoot, requestId, event, candidate);
  }
  atomicWriteFile(
    requestEventPath(stateRoot, requestId, event.sequence),
    JSON.stringify(event, null, 2) + '\n',
    path.join(resolveStateRoot(stateRoot), 'request-event-pending', requestId),
    { replace: false }
  );
  return candidate;
}

function requestIdsFromViews(stateRoot) {
  const directory = requestDirectory(stateRoot);
  if (!fs.existsSync(directory)) {
    return [];
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile()
    || !/^request-[a-z0-9][a-z0-9._-]{0,127}\.json$/i.test(entry.name))) {
    throw new Error('请求入池目录包含无法识别的条目');
  }
  return entries.map((entry) => entry.name.slice(0, -5));
}

function requestIdsFromEvents(stateRoot) {
  const directory = requestEventRoot(stateRoot);
  if (!fs.existsSync(directory)) {
    return [];
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isDirectory() || !REQUEST_ID_PATTERN.test(entry.name))) {
    throw new Error('请求事件根目录包含无法识别的条目');
  }
  return entries.map((entry) => entry.name);
}

function migrateLegacyViews(stateRoot, lock) {
  assertRequestIntakeLock(lock, { stateRoot });
  return requestIdsFromViews(stateRoot).filter((requestId) => (
    !fs.existsSync(requestEventDirectory(stateRoot, requestId))
  )).map((requestId) => {
    migrateLegacyRecord(stateRoot, requestId, lock);
    return requestId;
  });
}

export function listRequests(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const requestIds = [...new Set([
    ...requestIdsFromViews(stateRoot),
    ...requestIdsFromEvents(stateRoot)
  ])];
  const requests = requestIds.map((requestId) => requestView(readRecord(stateRoot, requestId)))
    .sort((left, right) => (
      left.receivedAt.localeCompare(right.receivedAt)
      || left.requestId.localeCompare(right.requestId)
    ));
  return { requests, directory: requestDirectory(stateRoot) };
}

export function readRequest(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const requestId = assertPattern(options.requestId, REQUEST_ID_PATTERN, 'requestId');
  const filePath = requestPath(stateRoot, requestId);
  return { request: requestView(readRecord(stateRoot, requestId)), filePath, stateRoot };
}

function normalizedRootBinding(data) {
  const versions = data?.versions;
  const metricContractVersion = versions?.metricContractVersion;
  const statisticalDefinitionVersion = versions?.statisticalDefinitionVersion;
  const serviceScopeVersion = versions?.serviceScopeVersion;
  const legacyBinding = metricContractVersion === LEGACY_CONTRACT_VERSION
    && statisticalDefinitionVersion === LEGACY_CONTRACT_VERSION;
  const v1Binding = metricContractVersion === 'V1.0'
    && statisticalDefinitionVersion === 'V1.0';
  if ((!legacyBinding && !v1Binding)
    || (serviceScopeVersion !== LEGACY_CONTRACT_VERSION
      && !SCOPE_VERSION_PATTERN.test(serviceScopeVersion ?? ''))) {
    throw new Error('Request 事务 RootTask 版本绑定无效');
  }
  const rootCreatedEventHash = data?.rootCreatedEventHash ?? null;
  if (rootCreatedEventHash !== null && !HASH_PATTERN.test(rootCreatedEventHash)) {
    throw new Error('Request 事务 RootTask 创建代际无效');
  }
  return {
    rootTaskId: assertRootTaskId(data?.rootTaskId),
    summary: safeText(data?.summary, 'Request 事务 RootTask 摘要'),
    sourceReference: assertPattern(data?.sourceReference, REFERENCE_PATTERN, 'Request 事务 RootTask 来源'),
    contentHash: assertPattern(data?.contentHash, HASH_PATTERN, 'Request 事务 RootTask 内容哈希'),
    versions: {
      metricContractVersion,
      statisticalDefinitionVersion,
      serviceScopeVersion
    },
    rootCreatedEventHash
  };
}

function normalizedTransactionInitiated(data, requestId) {
  if (!['create', 'reuse'].includes(data?.rootOperation)) {
    throw new Error('Request 创建事务 RootTask 操作无效');
  }
  const requestRecord = validateRequestRecord({
    schemaVersion: 1,
    events: [data?.requestEvent]
  }, requestId);
  const requestEvent = requestRecord.events[0];
  const received = requestEvent.data;
  const rootBinding = normalizedRootBinding(data?.rootBinding);
  const canonicalRequestId = data?.canonicalRequestId;
  if (rootBinding.rootTaskId !== received.rootTaskId
    || rootBinding.contentHash !== received.contentHash) {
    throw new Error('Request 创建事务与 RootTask 身份绑定不一致');
  }
  if (data.rootOperation === 'create') {
    if (received.deduplication.status !== 'unique'
      || canonicalRequestId !== null
      || rootBinding.summary !== received.summary
      || rootBinding.sourceReference !== 'request:' + requestId
      || rootBinding.versions.serviceScopeVersion !== received.serviceScopeVersion
      || rootBinding.rootCreatedEventHash !== null) {
      throw new Error('Request unique 创建事务内容无效');
    }
  } else if (received.deduplication.status !== 'duplicate'
    || !REQUEST_ID_PATTERN.test(canonicalRequestId ?? '')
    || canonicalRequestId !== received.deduplication.duplicateOf
    || rootBinding.rootCreatedEventHash === null) {
    throw new Error('Request duplicate 复用事务内容无效');
  }
  return {
    rootOperation: data.rootOperation,
    canonicalRequestId,
    requestEvent,
    rootBinding
  };
}

function normalizedTransactionTerminal(data, eventType, initiated) {
  const reasonCode = data?.reasonCode ?? null;
  const rootCreatedEventHash = data?.rootCreatedEventHash ?? null;
  if (data?.requestEventHash !== initiated.requestEvent.eventHash
    || data?.rootTaskId !== initiated.rootBinding.rootTaskId
    || (eventType === 'request-receipt.committed' && reasonCode !== null)
    || (eventType === 'request-receipt.committed'
      && (!HASH_PATTERN.test(rootCreatedEventHash ?? '')
        || (initiated.rootOperation === 'reuse'
          && rootCreatedEventHash !== initiated.rootBinding.rootCreatedEventHash)))
    || (eventType === 'request-receipt.aborted'
      && (!TRANSACTION_ABORT_REASONS.has(reasonCode) || rootCreatedEventHash !== null))) {
    throw new Error('Request 创建事务终态无效');
  }
  return {
    requestEventHash: data.requestEventHash,
    rootTaskId: data.rootTaskId,
    rootCreatedEventHash,
    reasonCode
  };
}

function validateTransactionRecord(record, requestId) {
  if (record?.schemaVersion !== 1
    || !Array.isArray(record.events)
    || record.events.length < 1
    || record.events.length > 2) {
    throw new Error('Request 创建事务结构无效: ' + requestId);
  }
  let previousEventHash = null;
  let initiated = null;
  record.events.forEach((event, index) => {
    const { eventHash: storedHash, ...unsignedEvent } = event ?? {};
    const expectedType = index === 0 ? 'request-receipt.initiated' : event.eventType;
    if (event?.schemaVersion !== 1
      || event.requestId !== requestId
      || event.sequence !== index + 1
      || event.eventType !== expectedType
      || !TRANSACTION_EVENT_TYPES.has(event.eventType)
      || (index === 1 && event.eventType === 'request-receipt.initiated')
      || !Number.isFinite(Date.parse(event.occurredAt))
      || event.previousEventHash !== previousEventHash
      || !HASH_PATTERN.test(storedHash ?? '')
      || eventHash(unsignedEvent) !== storedHash) {
      throw new Error('Request 创建事务事件链校验失败: ' + requestId);
    }
    const normalized = index === 0
      ? normalizedTransactionInitiated(event.data, requestId)
      : normalizedTransactionTerminal(event.data, event.eventType, initiated);
    if (JSON.stringify(normalized) !== JSON.stringify(event.data)) {
      throw new Error('Request 创建事务事件内容未规范化: ' + requestId);
    }
    if (index === 0) {
      initiated = normalized;
    }
    previousEventHash = storedHash;
  });
  return record;
}

function readTransactionRecord(stateRoot, requestId) {
  const directory = transactionDirectory(stateRoot, requestId);
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
    throw new Error('未找到 Request 创建事务: ' + requestId);
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile() || !/^\d{6}\.json$/.test(entry.name))) {
    throw new Error('Request 创建事务目录包含无法识别的条目: ' + requestId);
  }
  const files = entries.map((entry) => entry.name).sort();
  if (files.length < 1 || files.length > 2 || files.some((fileName, index) => (
    fileName !== String(index + 1).padStart(6, '0') + '.json'
  ))) {
    throw new Error('Request 创建事务事件序号不连续: ' + requestId);
  }
  return validateTransactionRecord({
    schemaVersion: 1,
    events: files.map((fileName) => (
      JSON.parse(fs.readFileSync(path.join(directory, fileName), 'utf8'))
    ))
  }, requestId);
}

function newTransactionEvent(requestId, sequence, eventType, data, previousEventHash = null) {
  const unsignedEvent = {
    schemaVersion: 1,
    eventId: 'request-transaction-event-'
      + new Date().toISOString().replace(/[-:.TZ]/g, '')
      + '-' + crypto.randomUUID().slice(0, 8),
    requestId,
    sequence,
    eventType,
    occurredAt: new Date().toISOString(),
    previousEventHash,
    data
  };
  return { ...unsignedEvent, eventHash: eventHash(unsignedEvent) };
}

function readActiveTransaction(filePath, requestId) {
  if (!fs.existsSync(filePath)) {
    throw new Error('未找到 Request 主动事务记录: ' + requestId);
  }
  const event = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return validateTransactionRecord({ schemaVersion: 1, events: [event] }, requestId).events[0];
}

function publishInitiatedTransaction(stateRoot, requestId, data, lock) {
  assertRequestIntakeLock(lock, { stateRoot });
  const directory = transactionDirectory(stateRoot, requestId);
  const activePath = activeTransactionPath(stateRoot, requestId);
  if (fs.existsSync(directory) || fs.existsSync(activePath)) {
    throw new Error('Request id 已存在创建事务历史，不能重置: ' + requestId);
  }
  const event = newTransactionEvent(
    requestId,
    1,
    'request-receipt.initiated',
    normalizedTransactionInitiated(data, requestId)
  );
  validateTransactionRecord({ schemaVersion: 1, events: [event] }, requestId);
  atomicWriteFile(
    activePath,
    JSON.stringify(event, null, 2) + '\n',
    path.join(resolveStateRoot(stateRoot), 'request-transaction-active-pending'),
    { replace: false }
  );
  atomicWriteFile(
    transactionEventPath(stateRoot, requestId, 1),
    JSON.stringify(event, null, 2) + '\n',
    path.join(resolveStateRoot(stateRoot), 'request-transaction-pending', requestId),
    { replace: false }
  );
  return event;
}

function ensureTransactionAuthority(stateRoot, requestId, activeEvent, lock) {
  assertRequestIntakeLock(lock, { stateRoot });
  const directory = transactionDirectory(stateRoot, requestId);
  if (fs.existsSync(directory) && !fs.statSync(directory).isDirectory()) {
    throw new Error('Request 创建事务权威路径不是目录: ' + requestId);
  }
  if (!fs.existsSync(directory) || fs.readdirSync(directory).length === 0) {
    atomicWriteFile(
      transactionEventPath(stateRoot, requestId, 1),
      JSON.stringify(activeEvent, null, 2) + '\n',
      path.join(resolveStateRoot(stateRoot), 'request-transaction-pending', requestId),
      { replace: false }
    );
  }
  cleanupTransactionPending(stateRoot, requestId, lock);
  const record = readTransactionRecord(stateRoot, requestId);
  if (record.events[0].eventHash !== activeEvent.eventHash) {
    throw new Error('Request 主动事务记录与权威事务不一致: ' + requestId);
  }
  return record;
}

function cleanupTransactionPending(stateRoot, requestId, lock) {
  assertRequestIntakeLock(lock, { stateRoot });
  const directory = path.join(
    resolveStateRoot(stateRoot),
    'request-transaction-pending',
    requestId
  );
  if (!fs.existsSync(directory)) {
    return;
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile() || !/^[a-f0-9-]+\.tmp$/i.test(entry.name))) {
    throw new Error('Request 创建事务 pending 包含无法识别的条目: ' + requestId);
  }
  entries.forEach((entry) => fs.rmSync(path.join(directory, entry.name)));
  try {
    fs.rmdirSync(directory);
  } catch {
    // 非权威 pending 父级清理失败不改变事务事件。
  }
}

function cleanupActiveTransaction(stateRoot, requestId, expectedEventHash, lock) {
  assertRequestIntakeLock(lock, { stateRoot });
  const filePath = activeTransactionPath(stateRoot, requestId);
  if (!fs.existsSync(filePath)) {
    return false;
  }
  const activeEvent = readActiveTransaction(filePath, requestId);
  if (activeEvent.eventHash !== expectedEventHash) {
    throw new Error('Request 主动事务代际已经变化，拒绝清理: ' + requestId);
  }
  fs.rmSync(filePath);
  return true;
}

function appendTransactionTerminal(
  stateRoot,
  requestId,
  eventType,
  reasonCode,
  rootCreatedEventHash,
  lock
) {
  assertRequestIntakeLock(lock, { stateRoot });
  const record = readTransactionRecord(stateRoot, requestId);
  const initiated = normalizedTransactionInitiated(record.events[0].data, requestId);
  const data = normalizedTransactionTerminal({
    requestEventHash: initiated.requestEvent.eventHash,
    rootTaskId: initiated.rootBinding.rootTaskId,
    rootCreatedEventHash,
    reasonCode
  }, eventType, initiated);
  if (record.events[1]) {
    if (record.events[1].eventType !== eventType
      || JSON.stringify(record.events[1].data) !== JSON.stringify(data)) {
      throw new Error('Request 创建事务终态已经记录，不能重置: ' + requestId);
    }
    cleanupActiveTransaction(stateRoot, requestId, record.events[0].eventHash, lock);
    return record;
  }
  const event = newTransactionEvent(
    requestId,
    2,
    eventType,
    data,
    record.events[0].eventHash
  );
  const candidate = validateTransactionRecord({
    schemaVersion: 1,
    events: [...record.events, event]
  }, requestId);
  atomicWriteFile(
    transactionEventPath(stateRoot, requestId, 2),
    JSON.stringify(event, null, 2) + '\n',
    path.join(resolveStateRoot(stateRoot), 'request-transaction-pending', requestId),
    { replace: false }
  );
  cleanupActiveTransaction(stateRoot, requestId, record.events[0].eventHash, lock);
  return candidate;
}

function listActiveTransactionIds(stateRoot) {
  const directory = activeTransactionDirectory(stateRoot);
  if (!fs.existsSync(directory)) {
    return [];
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile()
    || !/^request-[a-z0-9][a-z0-9._-]{0,127}\.json$/i.test(entry.name))) {
    throw new Error('Request 主动事务目录包含无法识别的条目');
  }
  return entries.map((entry) => entry.name.slice(0, -5)).sort();
}

function cleanupActiveTransactionPending(stateRoot, lock) {
  assertRequestIntakeLock(lock, { stateRoot });
  const directory = path.join(
    resolveStateRoot(stateRoot),
    'request-transaction-active-pending'
  );
  if (!fs.existsSync(directory)) {
    return;
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile() || !/^[a-f0-9-]+\.tmp$/i.test(entry.name))) {
    throw new Error('Request 主动事务 pending 包含无法识别的条目');
  }
  entries.forEach((entry) => fs.rmSync(path.join(directory, entry.name)));
  try {
    fs.rmdirSync(directory);
  } catch {
    // 全局 Request 锁保证没有合规并发写入者；父级清理失败不改变事务权威状态。
  }
}

function cleanupRootTaskEventPending(stateRoot, rootTaskId, lock) {
  assertRootTaskLock(lock, { stateRoot, rootTaskId });
  const pending = path.join(resolveStateRoot(stateRoot), 'root-task-event-pending', rootTaskId);
  if (fs.existsSync(pending)) {
    const entries = fs.readdirSync(pending, { withFileTypes: true });
    if (entries.some((entry) => !entry.isFile() || !/^[a-f0-9-]+\.tmp$/i.test(entry.name))) {
      throw new Error('RootTask 事件 pending 包含无法识别的条目: ' + rootTaskId);
    }
    entries.forEach((entry) => fs.rmSync(path.join(pending, entry.name)));
    try {
      fs.rmdirSync(pending);
    } catch {
      // 非权威 pending 父级清理失败不改变 RootTask 权威状态。
    }
  }
}

function cleanupEmptyRootTaskPublication(stateRoot, rootTaskId, lock) {
  assertRootTaskLock(lock, { stateRoot, rootTaskId });
  const directory = path.join(resolveStateRoot(stateRoot), 'root-tasks', rootTaskId);
  if (!fs.existsSync(directory)) {
    return;
  }
  if (!fs.statSync(directory).isDirectory() || fs.readdirSync(directory).length !== 0) {
    throw new Error('RootTask 恢复清理只允许空的权威目录');
  }
  cleanupRootTaskEventPending(stateRoot, rootTaskId, lock);
  fs.rmdirSync(directory);
}

function rootTaskIfExists(stateRoot, rootTaskId, lock = null) {
  const directory = path.join(resolveStateRoot(stateRoot), 'root-tasks', rootTaskId);
  if (!fs.existsSync(directory)) {
    return null;
  }
  if (!fs.statSync(directory).isDirectory()) {
    throw new Error('RootTask 权威路径不是目录: ' + rootTaskId);
  }
  if (fs.readdirSync(directory).length === 0) {
    if (!lock) {
      throw new Error('RootTask 权威目录为空，缺少恢复锁: ' + rootTaskId);
    }
    cleanupEmptyRootTaskPublication(stateRoot, rootTaskId, lock);
    return null;
  }
  if (lock) {
    cleanupRootTaskEventPending(stateRoot, rootTaskId, lock);
  }
  return readRootTask({ stateRoot, rootTaskId });
}

function assertRootBinding(current, expected) {
  const rootTask = current?.rootTask;
  const actual = rootTask ? {
    rootTaskId: rootTask.rootTaskId,
    summary: rootTask.summary,
    sourceReference: rootTask.sourceReference,
    contentHash: rootTask.contentHash,
    versions: {
      metricContractVersion: rootTask.versions.metricContractVersion,
      statisticalDefinitionVersion: rootTask.versions.statisticalDefinitionVersion,
      serviceScopeVersion: rootTask.versions.serviceScopeVersion
    }
  } : null;
  const {
    rootCreatedEventHash: expectedCreatedEventHash,
    ...expectedIdentity
  } = expected;
  const createdEvent = current?.events?.[0];
  if (JSON.stringify(actual) !== JSON.stringify(expectedIdentity)
    || !createdEvent
    || createdEvent.eventType !== 'root.created'
    || !HASH_PATTERN.test(createdEvent.eventHash ?? '')
    || (expectedCreatedEventHash !== null
      && createdEvent.eventHash !== expectedCreatedEventHash)) {
    throw new Error('Request 创建事务与现有 RootTask 身份或版本不一致');
  }
  return createdEvent.eventHash;
}

function assertCanonicalRootBinding(
  canonical,
  current,
  rootTaskId,
  expectedCreatedEventHash
) {
  const rootTask = current?.rootTask;
  const createdEventHash = current?.events?.[0]?.eventHash ?? null;
  if (!canonical
    || canonical.deduplication.status !== 'unique'
    || canonical.rootTaskId !== rootTaskId
    || !rootTask
    || rootTask.rootTaskId !== rootTaskId
    || rootTask.summary !== canonical.summary
    || rootTask.sourceReference !== 'request:' + canonical.requestId
    || rootTask.contentHash !== canonical.contentHash
    || rootTask.versions.serviceScopeVersion !== canonical.serviceScopeVersion
    || !HASH_PATTERN.test(createdEventHash)
    || (expectedCreatedEventHash !== null
      && createdEventHash !== expectedCreatedEventHash)) {
    throw new Error('Request duplicate 的 canonical Request 与 RootTask 身份不一致');
  }
  return createdEventHash;
}

function legacyRootBindingHash(record) {
  const { eventHash: ignored, ...unsigned } = record;
  return eventHash(unsigned);
}

function validateLegacyRootBinding(record, requestId) {
  if (record?.schemaVersion !== 1
    || record.eventType !== 'request-root.legacy-adopted'
    || record.requestId !== requestId
    || !HASH_PATTERN.test(record.requestReceivedEventHash ?? '')
    || !/^root-[a-z0-9][a-z0-9._-]{0,127}$/i.test(record.rootTaskId ?? '')
    || !HASH_PATTERN.test(record.rootCreatedEventHash ?? '')
    || !Number.isFinite(Date.parse(record.occurredAt))
    || !HASH_PATTERN.test(record.eventHash ?? '')
    || legacyRootBindingHash(record) !== record.eventHash) {
    throw new Error('legacy Request 的 RootTask 代际采纳记录无效: ' + requestId);
  }
  return record;
}

function cleanupLegacyRootBindingPending(stateRoot, requestId, lock) {
  assertRequestIntakeLock(lock, { stateRoot });
  const directory = legacyRootBindingPendingDirectory(stateRoot, requestId);
  if (!fs.existsSync(directory)) {
    return;
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile() || !/^[a-f0-9-]+\.tmp$/i.test(entry.name))) {
    throw new Error('legacy Request RootTask 代际 pending 包含未知条目: ' + requestId);
  }
  entries.forEach((entry) => fs.rmSync(path.join(directory, entry.name)));
  try {
    fs.rmdirSync(directory);
  } catch {
    // 非权威 pending 父级清理失败不改变代际采纳记录。
  }
}

function ensureLegacyRootBinding(
  stateRoot,
  canonicalRecord,
  currentRoot,
  requestLock,
  rootLock
) {
  assertRequestIntakeLock(requestLock, { stateRoot });
  const canonical = requestView(canonicalRecord);
  assertRootTaskLock(rootLock, { stateRoot, rootTaskId: canonical.rootTaskId });
  const currentCreatedEventHash = assertCanonicalRootBinding(
    canonical,
    currentRoot,
    canonical.rootTaskId,
    null
  );
  const filePath = legacyRootBindingPath(stateRoot, canonical.requestId);
  cleanupLegacyRootBindingPending(stateRoot, canonical.requestId, requestLock);
  if (fs.existsSync(filePath)) {
    const existing = validateLegacyRootBinding(
      JSON.parse(fs.readFileSync(filePath, 'utf8')),
      canonical.requestId
    );
    if (existing.requestReceivedEventHash !== canonicalRecord.events[0].eventHash
      || existing.rootTaskId !== canonical.rootTaskId
      || existing.rootCreatedEventHash !== currentCreatedEventHash) {
      throw new Error('legacy Request 的 RootTask 代际已经变化');
    }
    return existing.rootCreatedEventHash;
  }
  const unsigned = {
    schemaVersion: 1,
    eventId: 'request-root-binding-'
      + new Date().toISOString().replace(/[-:.TZ]/g, '')
      + '-' + crypto.randomUUID().slice(0, 8),
    eventType: 'request-root.legacy-adopted',
    requestId: canonical.requestId,
    requestReceivedEventHash: canonicalRecord.events[0].eventHash,
    rootTaskId: canonical.rootTaskId,
    rootCreatedEventHash: currentCreatedEventHash,
    occurredAt: new Date().toISOString()
  };
  const record = validateLegacyRootBinding(
    { ...unsigned, eventHash: eventHash(unsigned) },
    canonical.requestId
  );
  atomicWriteFile(
    filePath,
    JSON.stringify(record, null, 2) + '\n',
    legacyRootBindingPendingDirectory(stateRoot, canonical.requestId),
    { replace: false }
  );
  cleanupLegacyRootBindingPending(stateRoot, canonical.requestId, requestLock);
  return record.rootCreatedEventHash;
}

function canonicalRootCreatedEventHash(
  stateRoot,
  canonical,
  currentRoot,
  requestLock,
  rootLock
) {
  if (!canonical) {
    throw new Error('Request duplicate 的 canonical Request 缺失');
  }
  const canonicalRecord = readRecord(stateRoot, canonical.requestId);
  const directory = transactionDirectory(stateRoot, canonical.requestId);
  let expectedCreatedEventHash;
  if (fs.existsSync(directory)) {
    const transaction = readTransactionRecord(stateRoot, canonical.requestId);
    const initiated = normalizedTransactionInitiated(
      transaction.events[0].data,
      canonical.requestId
    );
    const terminal = transaction.events[1];
    if (initiated.rootOperation !== 'create'
      || initiated.requestEvent.eventHash !== canonicalRecord.events[0].eventHash
      || terminal?.eventType !== 'request-receipt.committed') {
      throw new Error('canonical Request 缺少已提交的 RootTask 创建代际');
    }
    expectedCreatedEventHash = terminal.data.rootCreatedEventHash;
  } else {
    if (canonicalRecord.events[0].data.rootGenerationProtocol === ROOT_GENERATION_PROTOCOL) {
      throw new Error('canonical Request 的 RootTask 创建代际事务缺失');
    }
    expectedCreatedEventHash = ensureLegacyRootBinding(
      stateRoot,
      canonicalRecord,
      currentRoot,
      requestLock,
      rootLock
    );
  }
  assertCanonicalRootBinding(
    canonical,
    currentRoot,
    canonical.rootTaskId,
    expectedCreatedEventHash
  );
  return expectedCreatedEventHash;
}

function eventRecordIfExists(stateRoot, requestId) {
  const directory = requestEventDirectory(stateRoot, requestId);
  if (!fs.existsSync(directory)) {
    return null;
  }
  if (!fs.statSync(directory).isDirectory()) {
    throw new Error('Request 事件权威路径不是目录: ' + requestId);
  }
  return fs.readdirSync(directory).length === 0
    ? null
    : readEventRecord(stateRoot, requestId);
}

function cleanupRequestEventPending(stateRoot, requestId, lock) {
  assertRequestIntakeLock(lock, { stateRoot });
  const directory = path.join(
    resolveStateRoot(stateRoot),
    'request-event-pending',
    requestId
  );
  if (!fs.existsSync(directory)) {
    return;
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => (
    (!entry.isFile() || !/^[a-f0-9-]+\.tmp$/i.test(entry.name))
    && (!entry.isDirectory() || !/^(?:first|migration)-[a-f0-9-]+$/i.test(entry.name))
  ))) {
    throw new Error('Request 事件 pending 包含无法识别的条目: ' + requestId);
  }
  entries.forEach((entry) => {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      readEventRecordFromDirectory(target, requestId);
    }
    fs.rmSync(target, { recursive: entry.isDirectory() });
  });
  try {
    fs.rmdirSync(directory);
  } catch {
    // 并发只允许一个 Request 写入者；父级清理失败不改变权威事件。
  }
}

function reconcileTransaction(stateRoot, requestId, lock) {
  const activePath = activeTransactionPath(stateRoot, requestId);
  const activeEvent = readActiveTransaction(activePath, requestId);
  const transaction = ensureTransactionAuthority(stateRoot, requestId, activeEvent, lock);
  const initiated = normalizedTransactionInitiated(transaction.events[0].data, requestId);
  const requestEvent = initiated.requestEvent;
  let requestRecord = eventRecordIfExists(stateRoot, requestId);
  if (!requestRecord && fs.existsSync(requestPath(stateRoot, requestId))) {
    throw new Error('Request 创建事务存在非权威兼容视图但缺少事件链: ' + requestId);
  }
  const rootTaskId = initiated.rootBinding.rootTaskId;
  if (transaction.events[1]) {
    const terminal = transaction.events[1];
    if (terminal.eventType === 'request-receipt.aborted') {
      if (requestRecord) {
        throw new Error('Request 创建事务已 aborted 但 Request 权威事件存在');
      }
      cleanupActiveTransaction(stateRoot, requestId, transaction.events[0].eventHash, lock);
    } else {
      if (!requestRecord
        || requestRecord.events[0].eventHash !== requestEvent.eventHash) {
        throw new Error('Request 创建事务已 committed 但 Request 权威事件缺失或不匹配');
      }
      const committedRootLock = acquireRootTaskLock({ stateRoot, rootTaskId });
      try {
        const committedRoot = rootTaskIfExists(stateRoot, rootTaskId, committedRootLock);
        if (initiated.rootOperation === 'reuse') {
          const canonical = recordExists(stateRoot, initiated.canonicalRequestId)
            ? readRequest({ stateRoot, requestId: initiated.canonicalRequestId }).request
            : null;
          const canonicalCreatedEventHash = canonicalRootCreatedEventHash(
            stateRoot,
            canonical,
            committedRoot,
            lock,
            committedRootLock
          );
          if (canonicalCreatedEventHash !== initiated.rootBinding.rootCreatedEventHash) {
            throw new Error('Request duplicate 事务与 canonical RootTask 代际不一致');
          }
        }
        const committedCreatedEventHash = assertRootBinding(
          committedRoot,
          initiated.rootBinding
        );
        if (committedCreatedEventHash !== terminal.data.rootCreatedEventHash) {
          throw new Error('Request committed 终态与 RootTask 创建代际不一致');
        }
        writeRequestView(stateRoot, requestId, requestRecord, lock);
        cleanupActiveTransaction(stateRoot, requestId, transaction.events[0].eventHash, lock);
      } finally {
        releaseRootTaskLock(committedRootLock);
      }
    }
    return {
      requestId,
      status: 'cleaned',
      terminalEventType: terminal.eventType
    };
  }
  const rootLock = acquireRootTaskLock({ stateRoot, rootTaskId });
  try {
    const root = rootTaskIfExists(stateRoot, rootTaskId, rootLock);
    if (initiated.rootOperation === 'create') {
      if (!root && !requestRecord) {
        appendTransactionTerminal(
          stateRoot,
          requestId,
          'request-receipt.aborted',
          'no-authority-published',
          null,
          lock
        );
        return { requestId, status: 'aborted', terminalEventType: 'request-receipt.aborted' };
      }
      if (!root && requestRecord) {
        throw new Error('Request 已发布但对应 RootTask 缺失，拒绝自动恢复: ' + requestId);
      }
      if (root && !requestRecord
        && (root.events.length !== 1 || root.events[0].eventType !== 'root.created')) {
        throw new Error('Request 尚未发布但 RootTask 已发生额外变更，拒绝自动收养');
      }
    } else {
      const canonical = recordExists(stateRoot, initiated.canonicalRequestId)
        ? readRequest({ stateRoot, requestId: initiated.canonicalRequestId }).request
        : null;
      const canonicalCreatedEventHash = canonicalRootCreatedEventHash(
        stateRoot,
        canonical,
        root,
        lock,
        rootLock
      );
      if (canonicalCreatedEventHash !== initiated.rootBinding.rootCreatedEventHash) {
        throw new Error('Request duplicate 事务与 canonical RootTask 代际不一致');
      }
    }
    const rootCreatedEventHash = assertRootBinding(root, initiated.rootBinding);
    if (requestRecord) {
      if (requestRecord.events[0].eventHash !== requestEvent.eventHash) {
        throw new Error('Request 创建事务与已发布 Request 事件不一致: ' + requestId);
      }
    } else {
      requestRecord = publishRequestEvent(stateRoot, requestEvent, null, lock);
    }
    cleanupRequestEventPending(stateRoot, requestId, lock);
    writeRequestView(stateRoot, requestId, requestRecord, lock);
    appendTransactionTerminal(
      stateRoot,
      requestId,
      'request-receipt.committed',
      null,
      rootCreatedEventHash,
      lock
    );
    return { requestId, status: 'recovered', terminalEventType: 'request-receipt.committed' };
  } finally {
    releaseRootTaskLock(rootLock);
  }
}

function recoverPendingTransactions(stateRoot, lock) {
  assertRequestIntakeLock(lock, { stateRoot });
  cleanupActiveTransactionPending(stateRoot, lock);
  return listActiveTransactionIds(stateRoot).map((requestId) => (
    reconcileTransaction(stateRoot, requestId, lock)
  ));
}

function withRequestMutationLock(options, callback) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  if (options.requestIntakeLock) {
    assertRequestIntakeLock(options.requestIntakeLock, { stateRoot });
    return callback(options.requestIntakeLock);
  }
  const lock = acquireRequestIntakeLock({
    stateRoot,
    timeoutMs: options.requestIntakeLockTimeoutMs
  });
  try {
    return callback(lock);
  } finally {
    releaseRequestIntakeLock(lock);
  }
}

export function recoverRequestIntake(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  return withRequestMutationLock({ ...options, stateRoot }, (lock) => {
    const transactions = recoverPendingTransactions(stateRoot, lock);
    return {
      stateRoot,
      scanned: transactions.length,
      recovered: transactions.filter((item) => item.status === 'recovered').length,
      aborted: transactions.filter((item) => item.status === 'aborted').length,
      cleaned: transactions.filter((item) => item.status === 'cleaned').length,
      transactions
    };
  });
}

function rootBindingFromRootTask(current) {
  const rootTask = current.rootTask;
  return normalizedRootBinding({
    rootTaskId: rootTask.rootTaskId,
    summary: rootTask.summary,
    sourceReference: rootTask.sourceReference,
    contentHash: rootTask.contentHash,
    versions: {
      metricContractVersion: rootTask.versions.metricContractVersion,
      statisticalDefinitionVersion: rootTask.versions.statisticalDefinitionVersion,
      serviceScopeVersion: rootTask.versions.serviceScopeVersion
    },
    rootCreatedEventHash: current.events[0].eventHash
  });
}

export function receiveRequest(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const summary = safeText(options.summary, '请求目标摘要');
  const sourceReference = assertPattern(options.sourceReference, REFERENCE_PATTERN, '请求来源引用');
  const contentHash = assertPattern(options.contentHash, HASH_PATTERN, '请求内容哈希').toLowerCase();
  const requestedRequestId = options.requestId === null || options.requestId === undefined
    ? null
    : assertPattern(options.requestId, REQUEST_ID_PATTERN, 'requestId');
  return withRequestMutationLock({ ...options, stateRoot }, (lock) => {
    const receivedAt = new Date().toISOString();
    const requestId = requestedRequestId ?? assertPattern(
      'request-' + receivedAt.replace(/[-:.TZ]/g, '') + '-' + crypto.randomUUID().slice(0, 8),
      REQUEST_ID_PATTERN,
      'requestId'
    );
    recoverPendingTransactions(stateRoot, lock);
    migrateLegacyViews(stateRoot, lock);
    if (recordExists(stateRoot, requestId)) {
      const current = readRequest({ stateRoot, requestId });
      if (current.request.summary === summary
        && current.request.sourceReference === sourceReference
        && current.request.contentHash === contentHash) {
        return { ...current, idempotent: true };
      }
      throw new Error('requestId 已绑定其他请求内容，不能重置: ' + requestId);
    }
    if (fs.existsSync(transactionDirectory(stateRoot, requestId))) {
      throw new Error('requestId 已存在创建事务历史；终止后的 id 必须更换: ' + requestId);
    }
    const exactMatches = listRequests({ stateRoot }).requests.filter((request) => (
      request.sourceReference === sourceReference
      && request.contentHash === contentHash
      && request.deduplication.status === 'unique'
    ));
    if (exactMatches.length > 1) {
      throw new Error('发现多个 exact unique Request，拒绝继续扩大去重歧义');
    }
    const existing = exactMatches[0] ?? null;
    const governance = readServiceScopes({ registryFile: options.serviceScopeRegistry });
    const scope = governance.serviceScope;
    const metricContractVersion = governance.metricContract.activeVersion
      ?? LEGACY_CONTRACT_VERSION;
    const statisticalDefinitionVersion = governance.metricContract.statisticalDefinitionVersion
      ?? LEGACY_CONTRACT_VERSION;
    const serviceScopeVersion = scope.activeVersion ?? LEGACY_CONTRACT_VERSION;
    const activeScope = scope.activeVersion
      ? scope.versions.find((item) => item.contract.version === scope.activeVersion)
      : null;
    const rootTaskId = existing?.rootTaskId ?? assertRootTaskId(options.rootTaskId ?? (
      'root-' + receivedAt.replace(/[-:.TZ]/g, '') + '-' + crypto.randomUUID().slice(0, 8)
    ));
    const data = normalizedReceived({
      summary,
      sourceReference,
      contentHash,
      rootTaskId,
      deduplication: {
        status: existing ? 'duplicate' : 'unique',
        duplicateOf: existing?.requestId ?? null
      },
      serviceScopeVersion,
      serviceScopeContractHash: activeScope?.contractHash ?? null,
      rootGenerationProtocol: ROOT_GENERATION_PROTOCOL
    });
    const requestEvent = newRequestEvent(
      requestId,
      1,
      'request.received',
      data,
      null,
      receivedAt
    );
    const rootOperation = existing ? 'reuse' : 'create';
    const rootBinding = existing
      ? rootBindingFromRootTask(readRootTask({ stateRoot, rootTaskId }))
      : normalizedRootBinding({
          rootTaskId,
          summary,
          sourceReference: 'request:' + requestId,
          contentHash,
          versions: {
            metricContractVersion,
            statisticalDefinitionVersion,
            serviceScopeVersion
          }
        });
    publishInitiatedTransaction(stateRoot, requestId, {
      rootOperation,
      canonicalRequestId: existing?.requestId ?? null,
      requestEvent,
      rootBinding
    }, lock);
    let createdRoot = null;
    let rootLock = null;
    let rootAuthorityExistedBefore = false;
    let rootCreatedEventHash = null;
    try {
      rootLock = acquireRootTaskLock({ stateRoot, rootTaskId });
      if (!existing) {
        const beforeCreate = rootTaskIfExists(stateRoot, rootTaskId, rootLock);
        if (beforeCreate) {
          rootAuthorityExistedBefore = true;
          throw new Error('RootTask 已存在: ' + rootTaskId);
        }
        createdRoot = createRootTask({
          stateRoot,
          rootTaskId,
          summary,
          sourceReference: 'request:' + requestId,
          contentHash,
          metricContractVersion,
          statisticalDefinitionVersion,
          serviceScopeVersion,
          serviceScopeRegistry: options.serviceScopeRegistry,
          rootTaskLock: rootLock
        });
        rootCreatedEventHash = assertRootBinding(createdRoot, rootBinding);
      } else {
        const canonicalRoot = rootTaskIfExists(stateRoot, rootTaskId, rootLock);
        const canonicalCreatedEventHash = canonicalRootCreatedEventHash(
          stateRoot,
          existing,
          canonicalRoot,
          lock,
          rootLock
        );
        if (canonicalCreatedEventHash !== rootBinding.rootCreatedEventHash) {
          throw new Error('Request duplicate 事务与 canonical RootTask 代际不一致');
        }
        rootCreatedEventHash = assertRootBinding(canonicalRoot, rootBinding);
      }
      const record = publishRequestEvent(stateRoot, requestEvent, null, lock);
      writeRequestView(stateRoot, requestId, record, lock);
      appendTransactionTerminal(
        stateRoot,
        requestId,
        'request-receipt.committed',
        null,
        rootCreatedEventHash,
        lock
      );
    } catch (error) {
      const published = eventRecordIfExists(stateRoot, requestId);
      if (published?.events[0]?.eventHash === requestEvent.eventHash) {
        throw error;
      }
      if (!existing && !createdRoot && !rootAuthorityExistedBefore) {
        if (!rootLock) {
          throw new Error(
            'Request 创建失败且未取得 RootTask 恢复锁，保留主动事务: ' + error.message
          );
        }
        let observedRoot = null;
        try {
          observedRoot = rootTaskIfExists(stateRoot, rootTaskId, rootLock);
          if (observedRoot) {
            assertRootBinding(observedRoot, rootBinding);
            if (observedRoot.events.length !== 1
              || observedRoot.events[0].eventType !== 'root.created') {
              throw new Error('新 RootTask 在 Request 发布前已经发生额外变更');
            }
          }
        } catch (inspectionError) {
          throw new Error(
            'Request 创建失败后无法确认 RootTask 发布状态，保留主动事务: '
            + error.message + '; inspect: ' + inspectionError.message
          );
        }
        if (observedRoot) {
          throw error;
        }
      }
      if (createdRoot) {
        try {
          removeNewRootTask({
            stateRoot,
            rootTaskId,
            expectedCreatedEventHash: createdRoot.events[0].eventHash,
            rootTaskLock: rootLock
          });
          appendTransactionTerminal(
            stateRoot,
            requestId,
            'request-receipt.aborted',
            'synchronous-rollback',
            null,
            lock
          );
        } catch (rollbackError) {
          throw new Error(
            'Request 创建失败且 RootTask 回滚未完成: '
            + error.message + '; rollback: ' + rollbackError.message
          );
        }
      } else {
        appendTransactionTerminal(
          stateRoot,
          requestId,
          'request-receipt.aborted',
          'synchronous-failure',
          null,
          lock
        );
      }
      throw error;
    } finally {
      if (rootLock) {
        releaseRootTaskLock(rootLock);
      }
    }
    return { ...readRequest({ stateRoot, requestId }), idempotent: false };
  });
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
  const stateRoot = resolveStateRoot(options.stateRoot);
  const requestId = assertPattern(options.requestId, REQUEST_ID_PATTERN, 'requestId');
  return withRequestMutationLock({ ...options, stateRoot }, (lock) => {
    recoverPendingTransactions(stateRoot, lock);
    const record = ensureEventAuthority(stateRoot, requestId, lock);
    const current = {
      request: requestView(record),
      filePath: requestPath(stateRoot, requestId),
      stateRoot
    };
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
      writeRequestView(stateRoot, requestId, record, lock);
      return { ...readRequest({ stateRoot, requestId }), idempotent: true };
    }
    const event = newRequestEvent(
      requestId,
      2,
      'request.decided',
      data,
      record.events[0].eventHash
    );
    const candidate = publishRequestEvent(
      stateRoot,
      event,
      record.events[0].eventHash,
      lock
    );
    writeRequestView(stateRoot, requestId, candidate, lock);
    return { ...readRequest({ stateRoot, requestId }), idempotent: false };
  });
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
