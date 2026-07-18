import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { atomicWriteFile } from './atomic-file.mjs';
import { createGenerationLockManager } from './generation-lock.mjs';

const TASK_ID_PATTERN = /^task-[a-z0-9][a-z0-9._-]{0,127}$/i;
const EVENT_TYPES = new Set([
  'task.created',
  'task.imported',
  'decision-gate.evaluated',
  'decision-gate.resolved',
  'task.finished',
  'observability.linked'
]);
const INITIAL_EVENT_TYPES = new Set(['task.created', 'task.imported']);
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'blocked', 'cancelled']);
const EVENT_PATCH_KEYS = new Map([
  ['decision-gate.evaluated', new Set(['schemaVersion', 'decisionGate'])],
  ['decision-gate.resolved', new Set(['schemaVersion', 'decisionGate'])],
  ['task.finished', new Set([
    'schemaVersion',
    'status',
    'finishedAt',
    'execution',
    'observability',
    'outcome',
    'knowledge',
    'evidence'
  ])],
  ['observability.linked', new Set(['observability', 'evidence'])]
]);
const MINIMUM_CREATED_SCHEMA_VERSION = 4;

function resolveStateRoot(value) {
  return path.resolve(value);
}

function assertTaskId(taskId) {
  if (!TASK_ID_PATTERN.test(taskId ?? '')) {
    throw new Error('taskId 格式无效');
  }
  return taskId;
}

export function taskRunViewPath(stateRoot, taskId) {
  return path.join(resolveStateRoot(stateRoot), 'task-runs', assertTaskId(taskId) + '.json');
}

export function taskRunEventDirectory(stateRoot, taskId) {
  return path.join(resolveStateRoot(stateRoot), 'task-run-events', assertTaskId(taskId));
}

const taskRunLockManager = createGenerationLockManager({
  label: 'TaskRun',
  directoryName: 'task-run-locks',
  lockKind: 'task-run-mutation',
  idKey: 'taskId',
  idPattern: TASK_ID_PATTERN,
  ownerSchemaVersion: 2,
  hashContext: 'ai-rd-os-task-run-lock-owner-v2\0',
  defaultTimeoutMs: 60000,
  maximumTimeoutMs: 60000,
  acceptLegacyOwner: (owner) => owner.schemaVersion === 1,
  legacyAcquireError: '发现旧版 TaskRun 文件锁；普通取得路径拒绝并发迁移，请在静默窗口执行 state-repair'
});

export function taskRunLockPath(stateRoot, taskId) {
  return taskRunLockManager.lockPath(stateRoot, taskId);
}

export function acquireTaskRunLock(options = {}) {
  return taskRunLockManager.acquire(options);
}

export function assertTaskRunLock(lock, options = {}) {
  return taskRunLockManager.assert(lock, options);
}

export function releaseTaskRunLock(lock) {
  return taskRunLockManager.release(lock);
}

function eventHash(event) {
  return crypto.createHash('sha256').update(JSON.stringify(event)).digest('hex');
}

function taskSchemaVersion(task, fallback = null) {
  const value = Number(task?.schemaVersion);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function normalizeLegacyTask(task, taskId) {
  if (!task || typeof task !== 'object' || Array.isArray(task) || task.taskId !== taskId) {
    throw new Error('旧 TaskRun 视图身份无效');
  }
  return {
    ...task,
    schemaVersion: taskSchemaVersion(task, 1)
  };
}

function assertTaskForEvent(task, taskId, eventType, previousTask = null, options = {}) {
  if (!task || typeof task !== 'object' || Array.isArray(task) || task.taskId !== taskId) {
    throw new Error('TaskRun 事件任务身份无效');
  }
  const schemaVersion = taskSchemaVersion(task);
  if (schemaVersion === null) {
    throw new Error('TaskRun schemaVersion 无效');
  }
  if (eventType === 'task.created' && schemaVersion < MINIMUM_CREATED_SCHEMA_VERSION) {
    throw new Error('新 TaskRun schemaVersion 低于当前最低版本');
  }
  const previousSchemaVersion = taskSchemaVersion(previousTask);
  if (previousSchemaVersion !== null && schemaVersion < previousSchemaVersion) {
    throw new Error('TaskRun schemaVersion 不能降级');
  }
  if (eventType === 'task.finished' && !TERMINAL_STATUSES.has(task.status)) {
    throw new Error('task.finished 必须产生终态 TaskRun');
  }
  if (eventType === 'observability.linked' && !TERMINAL_STATUSES.has(task.status)) {
    throw new Error('observability.linked 只能更新终态 TaskRun');
  }
  const strictTransition = options.strictTransition !== false;
  if (strictTransition && eventType === 'task.created' && task.status !== 'running') {
    throw new Error('task.created 必须产生 running TaskRun');
  }
  if (strictTransition && previousTask && TERMINAL_STATUSES.has(previousTask.status)
    && eventType !== 'observability.linked') {
    throw new Error('终态 TaskRun 不能追加非观测事件');
  }
  if (strictTransition && previousTask && EVENT_PATCH_KEYS.has(eventType)) {
    const removedKeys = Object.keys(previousTask).filter((key) => (
      !Object.prototype.hasOwnProperty.call(task, key)
    ));
    if (removedKeys.length > 0) {
      throw new Error(eventType + ' 不能删除 TaskRun 字段: ' + removedKeys.join(', '));
    }
    const allowed = EVENT_PATCH_KEYS.get(eventType);
    const changedKeys = Object.keys(task).filter((key) => (
      JSON.stringify(previousTask[key]) !== JSON.stringify(task[key])
    ));
    const unexpected = changedKeys.filter((key) => !allowed.has(key));
    if (unexpected.length > 0) {
      throw new Error(eventType + ' 修改了不属于该事件的字段: ' + unexpected.join(', '));
    }
  }
  return task;
}

function readRawView(filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error('未找到 TaskRun: ' + filePath);
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeView(filePath, task) {
  atomicWriteFile(
    filePath,
    JSON.stringify(task, null, 2) + '\n',
    path.join(path.dirname(filePath), '.pending')
  );
}

function shallowPatch(previousTask, nextTask) {
  return Object.fromEntries(Object.keys(nextTask).filter((key) => (
    JSON.stringify(previousTask[key]) !== JSON.stringify(nextTask[key])
  )).map((key) => [key, nextTask[key]]));
}

function readEvents(stateRoot, taskId) {
  const directory = taskRunEventDirectory(stateRoot, taskId);
  if (!fs.existsSync(directory)) {
    return [];
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile() || !/^\d{6}\.json$/.test(entry.name))) {
    throw new Error('TaskRun 事件目录包含无法识别的条目');
  }
  const files = entries.map((entry) => entry.name).sort();
  let previousEventHash = null;
  let task = null;
  const eventIds = new Set();
  return files.map((fileName, index) => {
    if (fileName !== String(index + 1).padStart(6, '0') + '.json') {
      throw new Error('TaskRun 事件序号不连续');
    }
    const event = JSON.parse(fs.readFileSync(path.join(directory, fileName), 'utf8'));
    const { eventHash: storedHash, ...unsignedEvent } = event;
    if (![1, 2].includes(event.schemaVersion)
      || event.taskId !== taskId
      || event.sequence !== index + 1
      || !EVENT_TYPES.has(event.eventType)
      || typeof event.eventId !== 'string'
      || event.eventId.trim() === ''
      || eventIds.has(event.eventId)
      || !Number.isFinite(Date.parse(event.occurredAt))
      || event.previousEventHash !== previousEventHash
      || !/^[a-f0-9]{64}$/.test(storedHash ?? '')
      || eventHash(unsignedEvent) !== storedHash) {
      throw new Error('TaskRun 事件链校验失败: ' + fileName);
    }
    eventIds.add(event.eventId);
    const previousTask = task;
    if (index === 0) {
      if (!INITIAL_EVENT_TYPES.has(event.eventType) || !event.data?.task) {
        throw new Error('TaskRun 首事件无效');
      }
      task = event.data.task;
    } else {
      if (INITIAL_EVENT_TYPES.has(event.eventType)
        || !event.data?.patch
        || typeof event.data.patch !== 'object'
        || Array.isArray(event.data.patch)) {
        throw new Error('TaskRun 增量事件无效: ' + fileName);
      }
      task = { ...task, ...event.data.patch };
    }
    assertTaskForEvent(task, taskId, event.eventType, previousTask, {
      strictTransition: event.schemaVersion >= 2
    });
    if (event.taskSchemaVersion !== task.schemaVersion
      || event.previousSchemaVersion !== (previousTask?.schemaVersion ?? null)) {
      throw new Error('TaskRun 事件 schemaVersion 不一致: ' + fileName);
    }
    previousEventHash = storedHash;
    return event;
  });
}

function rebuildTask(events) {
  let task = null;
  for (const event of events) {
    task = event.data.task ?? { ...task, ...event.data.patch };
  }
  return task;
}

function appendEvent(stateRoot, taskId, eventType, task, previousTask, events) {
  const sequence = events.length + 1;
  const data = sequence === 1
    ? { task }
    : { patch: shallowPatch(previousTask, task) };
  const unsignedEvent = {
    schemaVersion: 2,
    eventId: 'task-event-' + new Date().toISOString().replace(/[-:.TZ]/g, '')
      + '-' + crypto.randomUUID().slice(0, 8),
    taskId,
    sequence,
    eventType,
    taskSchemaVersion: task.schemaVersion,
    previousSchemaVersion: previousTask?.schemaVersion ?? null,
    occurredAt: new Date().toISOString(),
    previousEventHash: events.at(-1)?.eventHash ?? null,
    data
  };
  const event = { ...unsignedEvent, eventHash: eventHash(unsignedEvent) };
  const directory = taskRunEventDirectory(stateRoot, taskId);
  atomicWriteFile(
    path.join(directory, String(sequence).padStart(6, '0') + '.json'),
    JSON.stringify(event, null, 2) + '\n',
    path.join(resolveStateRoot(stateRoot), 'task-run-events', '.pending', taskId),
    { replace: false }
  );
  return event;
}

function withTaskRunStoreLock(options, stateRoot, taskId, callback) {
  if (options.lock) {
    assertTaskRunLock(options.lock, { stateRoot, taskId });
    return callback(options.lock);
  }
  const lock = acquireTaskRunLock({
    stateRoot,
    taskId,
    timeoutMs: options.lockTimeoutMs
  });
  try {
    return callback(lock);
  } finally {
    releaseTaskRunLock(lock);
  }
}

function readTaskRunSnapshot(stateRoot, taskId) {
  const filePath = taskRunViewPath(stateRoot, taskId);
  const events = readEvents(stateRoot, taskId);
  if (events.length === 0) {
    return {
      task: readRawView(filePath),
      filePath,
      stateRoot,
      events: [],
      legacy: true,
      repairNeeded: false
    };
  }
  const task = rebuildTask(events);
  const serialized = JSON.stringify(task, null, 2) + '\n';
  return {
    task,
    filePath,
    stateRoot,
    events,
    legacy: false,
    repairNeeded: !fs.existsSync(filePath) || fs.readFileSync(filePath, 'utf8') !== serialized
  };
}

function publicTaskRunSnapshot(snapshot) {
  const { repairNeeded, ...result } = snapshot;
  return result;
}

export function readTaskRun(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const taskId = assertTaskId(options.taskId);
  const snapshot = readTaskRunSnapshot(stateRoot, taskId);
  if (!snapshot.repairNeeded) {
    return publicTaskRunSnapshot(snapshot);
  }
  return withTaskRunStoreLock(options, stateRoot, taskId, () => {
    const current = readTaskRunSnapshot(stateRoot, taskId);
    if (current.repairNeeded) {
      writeView(current.filePath, current.task);
    }
    return publicTaskRunSnapshot(current);
  });
}

export function listTaskRunAuthorityIds(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const root = path.join(stateRoot, 'task-run-events');
  if (!fs.existsSync(root)) {
    return [];
  }
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const invalid = entries.filter((entry) => (
    entry.name !== '.pending'
    && (!entry.isDirectory() || !TASK_ID_PATTERN.test(entry.name))
  ));
  if (invalid.length > 0) {
    throw new Error('TaskRun 权威事件根目录包含无法识别的条目: '
      + invalid.map((entry) => entry.name).join(', '));
  }
  const pending = entries.find((entry) => entry.name === '.pending');
  if (pending && !pending.isDirectory()) {
    throw new Error('TaskRun pending 路径不是目录');
  }
  return entries
    .filter((entry) => entry.isDirectory() && TASK_ID_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

export function readTaskRunAuthority(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const taskId = assertTaskId(options.taskId);
  const snapshot = readTaskRunSnapshot(stateRoot, taskId);
  return {
    ...publicTaskRunSnapshot(snapshot),
    viewRepairNeeded: snapshot.repairNeeded
  };
}

export function taskRunFinishedAuthority(snapshot) {
  const taskId = assertTaskId(snapshot?.task?.taskId);
  if (snapshot.legacy || !Array.isArray(snapshot.events) || snapshot.events.length === 0) {
    throw new Error('TaskRun 缺少可验证的 task.finished 权威事件: ' + taskId);
  }
  const finished = snapshot.events.filter((event) => event.eventType === 'task.finished');
  if (finished.length !== 1 || finished[0].schemaVersion !== 2) {
    throw new Error('TaskRun task.finished 权威事件数量必须为 1: ' + taskId);
  }
  const event = finished[0];
  let task = null;
  for (const current of snapshot.events) {
    task = current.data.task ?? { ...task, ...current.data.patch };
    if (current.eventHash === event.eventHash) {
      break;
    }
  }
  if (!TERMINAL_STATUSES.has(task?.status)
    || !task.finishedAt
    || task.status !== snapshot.task.status
    || task.finishedAt !== snapshot.task.finishedAt) {
    throw new Error('TaskRun task.finished 事件与当前权威终态不一致: ' + taskId);
  }
  return { event, task };
}

export function taskRunFinishedEvent(snapshot) {
  return taskRunFinishedAuthority(snapshot).event;
}

function appendTaskRunEventLocked(options, stateRoot, taskId) {
  const filePath = taskRunViewPath(stateRoot, taskId);
  if (!EVENT_TYPES.has(options.eventType) || options.eventType === 'task.imported') {
    throw new Error('TaskRun eventType 无效');
  }
  let events = readEvents(stateRoot, taskId);
  const expectedHeadProvided = Object.prototype.hasOwnProperty.call(
    options,
    'expectedPreviousEventHash'
  );
  if (!options.lock && options.eventType !== 'task.created' && !expectedHeadProvided) {
    throw new Error('底层 TaskRun 事件追加必须提供 expectedPreviousEventHash 或持有匹配锁');
  }
  if (expectedHeadProvided) {
    const expectedHead = options.expectedPreviousEventHash;
    if (expectedHead !== null && !/^[a-f0-9]{64}$/.test(expectedHead ?? '')) {
      throw new Error('expectedPreviousEventHash 格式无效');
    }
    const currentHead = events.at(-1)?.eventHash ?? null;
    if (expectedHead !== currentHead) {
      throw new Error('TaskRun 事件链头已经变化，拒绝陈旧快照追加');
    }
  }
  if (events.length > 0 && INITIAL_EVENT_TYPES.has(options.eventType)) {
    throw new Error('TaskRun 创建事件不能重复');
  }
  if (events.length === 0 && options.eventType === 'task.created' && fs.existsSync(filePath)) {
    throw new Error('TaskRun 已存在: ' + taskId);
  }
  let previousTask = events.length > 0 ? rebuildTask(events) : null;
  if (events.length === 0 && options.eventType !== 'task.created') {
    previousTask = normalizeLegacyTask(readRawView(filePath), taskId);
    assertTaskForEvent(previousTask, taskId, 'task.imported');
    appendEvent(stateRoot, taskId, 'task.imported', previousTask, null, []);
    events = readEvents(stateRoot, taskId);
  }
  const task = previousTask && taskSchemaVersion(options.task) === null
    ? { ...options.task, schemaVersion: previousTask.schemaVersion }
    : options.task;
  assertTaskForEvent(task, taskId, options.eventType, previousTask);
  if (previousTask && JSON.stringify(previousTask) === JSON.stringify(task)) {
    writeView(filePath, task);
    return { task, filePath, stateRoot, events, idempotent: true };
  }
  const event = appendEvent(stateRoot, taskId, options.eventType, task, previousTask, events);
  writeView(filePath, task);
  return { task, filePath, stateRoot, event, events: [...events, event], idempotent: false };
}

export function appendTaskRunEvent(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const taskId = assertTaskId(options.task?.taskId);
  return withTaskRunStoreLock(options, stateRoot, taskId, () => (
    appendTaskRunEventLocked(options, stateRoot, taskId)
  ));
}

function removeNewTaskRunLocked(stateRoot, taskId) {
  const events = readEvents(stateRoot, taskId);
  if (events.length !== 1 || events[0].eventType !== 'task.created') {
    throw new Error('只能回滚尚未关联的全新 TaskRun');
  }
  const directory = taskRunEventDirectory(stateRoot, taskId);
  fs.rmSync(taskRunViewPath(stateRoot, taskId), { force: true });
  fs.rmSync(path.join(directory, '000001.json'));
  fs.rmdirSync(directory);
}

export function removeNewTaskRun(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const taskId = assertTaskId(options.taskId);
  return withTaskRunStoreLock(options, stateRoot, taskId, () => (
    removeNewTaskRunLocked(stateRoot, taskId)
  ));
}
