import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AUTHORITY_BASELINE,
  isKnownAuthorityBaselineVersion
} from './authority-baseline.mjs';
import { assertTaskId } from './knowledge-gate.mjs';
import { SYSTEM_ROOT } from './registry.mjs';
import { readTaskRun } from './task-run-store.mjs';

export const LEGACY_CONTRACT_VERSION = 'legacy/unavailable';

const ROOT_SUMMARY_HASH_CONTEXT = 'root-task-summary-v1\0';
const ROOT_TASK_ID_PATTERN = /^root-[a-z0-9][a-z0-9._-]{0,127}$/i;
const CONTENT_HASH_PATTERN = /^[a-f0-9]{64}$/i;
const SOURCE_REFERENCE_PATTERN = /^[a-z0-9][a-z0-9._:/#-]{0,255}$/i;
const EVENT_TYPES = new Set(['root.created', 'task-run.linked']);
const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /authorization\s*[:=]\s*bearer\s+\S+/i,
  /cookie\s*[:=]\s*\S+/i,
  /(?:password|passwd|token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/i,
  /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i
];

export function assertRootTaskId(rootTaskId) {
  if (!ROOT_TASK_ID_PATTERN.test(rootTaskId ?? '')) {
    throw new Error('rootTaskId 格式无效');
  }
  return rootTaskId;
}

function resolveStateRoot(value) {
  return path.resolve(value ?? path.join(SYSTEM_ROOT, '80-运行状态'));
}

function eventDirectory(stateRoot, rootTaskId) {
  return path.join(resolveStateRoot(stateRoot), 'root-tasks', assertRootTaskId(rootTaskId));
}

function normalizeSummary(value) {
  if (typeof value !== 'string') {
    throw new Error('RootTask 目标摘要必须是字符串');
  }
  const summary = value.trim().replaceAll(/\s+/g, ' ');
  if (!summary || summary.length > 500) {
    throw new Error('RootTask 目标摘要必须为 1 至 500 个字符');
  }
  if (SECRET_PATTERNS.some((pattern) => pattern.test(summary))) {
    throw new Error('RootTask 目标摘要含疑似凭据或私钥正文');
  }
  return summary;
}

function normalizeSourceReference(value) {
  if (!SOURCE_REFERENCE_PATTERN.test(value ?? '')) {
    throw new Error('RootTask 来源引用格式无效');
  }
  return value;
}

function normalizeContentHash(value) {
  if (!CONTENT_HASH_PATTERN.test(value ?? '')) {
    throw new Error('RootTask 内容哈希必须是 SHA-256 十六进制值');
  }
  return value.toLowerCase();
}

function summaryContentHash(summary) {
  return crypto.createHash('sha256').update(ROOT_SUMMARY_HASH_CONTEXT + summary).digest('hex');
}

function eventHash(event) {
  return crypto.createHash('sha256').update(JSON.stringify(event)).digest('hex');
}

function readEvents(stateRoot, rootTaskId) {
  const directory = eventDirectory(stateRoot, rootTaskId);
  if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
    throw new Error('未找到 RootTask: ' + rootTaskId);
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile() || !/^\d{6}\.json$/.test(entry.name))) {
    throw new Error('RootTask 事件目录包含无法识别的条目');
  }
  const files = entries.map((entry) => entry.name).sort();
  if (files.length < 1) {
    throw new Error('RootTask 缺少创建事件');
  }
  let previousEventHash = null;
  return files.map((fileName, index) => {
    const expectedFileName = String(index + 1).padStart(6, '0') + '.json';
    if (fileName !== expectedFileName) {
      throw new Error('RootTask 事件序号不连续');
    }
    const event = JSON.parse(fs.readFileSync(path.join(directory, fileName), 'utf8'));
    const { eventHash: storedHash, ...unsignedEvent } = event;
    if (event.schemaVersion !== 1
      || event.rootTaskId !== rootTaskId
      || event.sequence !== index + 1
      || !EVENT_TYPES.has(event.eventType)
      || !Number.isFinite(Date.parse(event.occurredAt))
      || event.previousEventHash !== previousEventHash
      || !CONTENT_HASH_PATTERN.test(storedHash ?? '')
      || eventHash(unsignedEvent) !== storedHash) {
      throw new Error('RootTask 事件链校验失败: ' + fileName);
    }
    previousEventHash = storedHash;
    return event;
  });
}

function appendEvent(stateRoot, rootTaskId, eventType, data) {
  const directory = eventDirectory(stateRoot, rootTaskId);
  const events = fs.existsSync(directory) ? readEvents(stateRoot, rootTaskId) : [];
  const sequence = events.length + 1;
  const unsignedEvent = {
    schemaVersion: 1,
    eventId: 'root-event-' + new Date().toISOString().replace(/[-:.TZ]/g, '')
      + '-' + crypto.randomUUID().slice(0, 8),
    rootTaskId,
    sequence,
    eventType,
    occurredAt: new Date().toISOString(),
    previousEventHash: events.at(-1)?.eventHash ?? null,
    data
  };
  const event = { ...unsignedEvent, eventHash: eventHash(unsignedEvent) };
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, String(sequence).padStart(6, '0') + '.json'),
    JSON.stringify(event, null, 2) + '\n',
    { encoding: 'utf8', flag: 'wx' }
  );
  return event;
}

function rootTaskFromEvents(events) {
  const created = events[0];
  if (created.eventType !== 'root.created') {
    throw new Error('RootTask 首个事件必须是 root.created');
  }
  const versions = created.data?.versions;
  const summary = normalizeSummary(created.data?.summary);
  const sourceReference = normalizeSourceReference(created.data?.sourceReference);
  const contentHash = normalizeContentHash(created.data?.contentHash);
  if (summary !== created.data.summary
    || !isKnownAuthorityBaselineVersion(versions?.constitutionVersion)
    || versions?.metricContractVersion !== LEGACY_CONTRACT_VERSION
    || versions?.statisticalDefinitionVersion !== LEGACY_CONTRACT_VERSION
    || versions?.serviceScopeVersion !== LEGACY_CONTRACT_VERSION) {
    throw new Error('RootTask 创建事件版本或安全字段无效');
  }
  const taskRunIds = [];
  for (const event of events.slice(1)) {
    if (event.eventType !== 'task-run.linked') {
      throw new Error('RootTask TaskRun 关联事件无效');
    }
    const taskId = assertTaskId(event.data?.taskId);
    if (taskRunIds.includes(taskId)) {
      throw new Error('RootTask TaskRun 关联事件重复');
    }
    taskRunIds.push(taskId);
  }
  return {
    schemaVersion: 1,
    rootTaskId: created.rootTaskId,
    createdAt: created.occurredAt,
    summary,
    sourceReference,
    contentHash,
    versions,
    metricSample: false,
    taskRunIds,
    eventCount: events.length,
    lastEventHash: events.at(-1).eventHash
  };
}

export function readRootTask(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  const events = readEvents(stateRoot, rootTaskId);
  return {
    rootTask: rootTaskFromEvents(events),
    events,
    stateRoot,
    directory: eventDirectory(stateRoot, rootTaskId)
  };
}

export function createRootTask(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId ?? (
    'root-' + new Date().toISOString().replace(/[-:.TZ]/g, '')
      + '-' + crypto.randomUUID().slice(0, 8)
  ));
  const directory = eventDirectory(stateRoot, rootTaskId);
  if (fs.existsSync(directory)) {
    throw new Error('RootTask 已存在: ' + rootTaskId);
  }
  const metricContractVersion = options.metricContractVersion ?? LEGACY_CONTRACT_VERSION;
  const serviceScopeVersion = options.serviceScopeVersion ?? LEGACY_CONTRACT_VERSION;
  const statisticalDefinitionVersion = options.statisticalDefinitionVersion
    ?? LEGACY_CONTRACT_VERSION;
  if (metricContractVersion !== LEGACY_CONTRACT_VERSION
    || serviceScopeVersion !== LEGACY_CONTRACT_VERSION
    || statisticalDefinitionVersion !== LEGACY_CONTRACT_VERSION) {
    throw new Error('RootTask V1.0 正式样本尚未激活，只允许 legacy/unavailable 版本绑定');
  }
  const summary = normalizeSummary(options.summary);
  appendEvent(stateRoot, rootTaskId, 'root.created', {
    summary,
    sourceReference: normalizeSourceReference(
      options.sourceReference ?? 'task-lifecycle:' + rootTaskId
    ),
    contentHash: normalizeContentHash(options.contentHash ?? summaryContentHash(summary)),
    versions: {
      constitutionVersion: AUTHORITY_BASELINE.version,
      metricContractVersion,
      statisticalDefinitionVersion,
      serviceScopeVersion
    }
  });
  return readRootTask({ stateRoot, rootTaskId });
}

export function removeNewRootTask(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  const taskId = options.taskId ? assertTaskId(options.taskId) : null;
  const events = readEvents(stateRoot, rootTaskId);
  const linkedTaskId = events[1]?.eventType === 'task-run.linked'
    ? events[1].data?.taskId
    : null;
  if (events.length < 1
    || events.length > 2
    || events[0].eventType !== 'root.created'
    || (events.length === 2 && (!taskId || linkedTaskId !== taskId))) {
    throw new Error('只能回滚本次新建且没有其他关联的 RootTask');
  }
  const directory = eventDirectory(stateRoot, rootTaskId);
  for (const event of events.slice().reverse()) {
    fs.rmSync(path.join(directory, String(event.sequence).padStart(6, '0') + '.json'));
  }
  fs.rmdirSync(directory);
}

export function linkTaskRun(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const rootTaskId = assertRootTaskId(options.rootTaskId);
  const taskId = assertTaskId(options.taskId);
  const current = readRootTask({ stateRoot, rootTaskId });
  if (current.rootTask.taskRunIds.includes(taskId)) {
    return { ...current, idempotent: true };
  }
  let task;
  try {
    task = readTaskRun({ stateRoot, taskId }).task;
  } catch {
    throw new Error('RootTask 不能关联不存在或无效的 TaskRun: ' + taskId);
  }
  if (task.taskId !== taskId || task.rootTaskId !== rootTaskId) {
    throw new Error('RootTask 与 TaskRun 关联身份不一致');
  }
  appendEvent(stateRoot, rootTaskId, 'task-run.linked', { taskId });
  return { ...readRootTask({ stateRoot, rootTaskId }), idempotent: false };
}
