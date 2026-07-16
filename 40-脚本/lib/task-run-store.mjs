import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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
const MINIMUM_CREATED_SCHEMA_VERSION = 4;
const DEFAULT_LOCK_TIMEOUT_MS = 60000;
const LOCK_POLL_INTERVAL_MS = 25;
const LOCK_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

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

export function taskRunLockPath(stateRoot, taskId) {
  return path.join(resolveStateRoot(stateRoot), 'task-run-locks', assertTaskId(taskId) + '.lock');
}

function waitForLock() {
  Atomics.wait(LOCK_WAIT_BUFFER, 0, 0, LOCK_POLL_INTERVAL_MS);
}

function readLock(filePath) {
  try {
    const lock = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (lock?.schemaVersion !== 1
      || !Number.isInteger(lock.pid)
      || lock.pid < 1
      || typeof lock.token !== 'string'
      || lock.token.length < 1
      || !Number.isFinite(Date.parse(lock.acquiredAt))) {
      return null;
    }
    return lock;
  } catch {
    return null;
  }
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') {
      return false;
    }
    return true;
  }
}

function removeAbandonedLock(filePath, observed) {
  if (!observed || processIsAlive(observed.pid)) {
    return false;
  }
  const current = readLock(filePath);
  if (!current || current.token !== observed.token) {
    return false;
  }
  try {
    fs.rmSync(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return true;
    }
    return false;
  }
}

export function acquireTaskRunLock(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const taskId = assertTaskId(options.taskId);
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > DEFAULT_LOCK_TIMEOUT_MS) {
    throw new Error('TaskRun 锁等待时间必须在 0 到 60000 毫秒之间');
  }
  const filePath = taskRunLockPath(stateRoot, taskId);
  const token = crypto.randomUUID();
  const deadline = Date.now() + timeoutMs;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  while (true) {
    try {
      fs.writeFileSync(filePath, JSON.stringify({
        schemaVersion: 1,
        taskId,
        pid: process.pid,
        token,
        acquiredAt: new Date().toISOString()
      }) + '\n', { encoding: 'utf8', flag: 'wx' });
      return { stateRoot, taskId, filePath, token };
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw error;
      }
    }
    const observed = readLock(filePath);
    if (removeAbandonedLock(filePath, observed)) {
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error('TaskRun 正在由另一个进程收尾，等待锁超时: ' + taskId);
    }
    waitForLock();
  }
}

export function releaseTaskRunLock(lock) {
  if (!lock?.filePath || !lock.token) {
    throw new Error('TaskRun 锁句柄无效');
  }
  const current = readLock(lock.filePath);
  if (!current) {
    return { released: false, reason: 'missing' };
  }
  if (current.token !== lock.token) {
    return { released: false, reason: 'owner-changed' };
  }
  fs.rmSync(lock.filePath);
  return { released: true, reason: null };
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

function assertTaskForEvent(task, taskId, eventType, previousTask = null) {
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
  return task;
}

function readRawView(filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error('未找到 TaskRun: ' + filePath);
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeView(filePath, task) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(task, null, 2) + '\n', 'utf8');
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
  return files.map((fileName, index) => {
    if (fileName !== String(index + 1).padStart(6, '0') + '.json') {
      throw new Error('TaskRun 事件序号不连续');
    }
    const event = JSON.parse(fs.readFileSync(path.join(directory, fileName), 'utf8'));
    const { eventHash: storedHash, ...unsignedEvent } = event;
    if (event.schemaVersion !== 1
      || event.taskId !== taskId
      || event.sequence !== index + 1
      || !EVENT_TYPES.has(event.eventType)
      || !Number.isFinite(Date.parse(event.occurredAt))
      || event.previousEventHash !== previousEventHash
      || !/^[a-f0-9]{64}$/.test(storedHash ?? '')
      || eventHash(unsignedEvent) !== storedHash) {
      throw new Error('TaskRun 事件链校验失败: ' + fileName);
    }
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
    assertTaskForEvent(task, taskId, event.eventType, previousTask);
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
    schemaVersion: 1,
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
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, String(sequence).padStart(6, '0') + '.json'),
    JSON.stringify(event, null, 2) + '\n',
    { encoding: 'utf8', flag: 'wx' }
  );
  return event;
}

export function readTaskRun(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const taskId = assertTaskId(options.taskId);
  const filePath = taskRunViewPath(stateRoot, taskId);
  const events = readEvents(stateRoot, taskId);
  if (events.length === 0) {
    return { task: readRawView(filePath), filePath, stateRoot, events: [], legacy: true };
  }
  const task = rebuildTask(events);
  const serialized = JSON.stringify(task, null, 2) + '\n';
  if (!fs.existsSync(filePath) || fs.readFileSync(filePath, 'utf8') !== serialized) {
    writeView(filePath, task);
  }
  return { task, filePath, stateRoot, events, legacy: false };
}

export function appendTaskRunEvent(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const taskId = assertTaskId(options.task?.taskId);
  const filePath = taskRunViewPath(stateRoot, taskId);
  if (!EVENT_TYPES.has(options.eventType) || options.eventType === 'task.imported') {
    throw new Error('TaskRun eventType 无效');
  }
  let events = readEvents(stateRoot, taskId);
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

export function removeNewTaskRun(options = {}) {
  const stateRoot = resolveStateRoot(options.stateRoot);
  const taskId = assertTaskId(options.taskId);
  const events = readEvents(stateRoot, taskId);
  if (events.length !== 1 || events[0].eventType !== 'task.created') {
    throw new Error('只能回滚尚未关联的全新 TaskRun');
  }
  const directory = taskRunEventDirectory(stateRoot, taskId);
  fs.rmSync(taskRunViewPath(stateRoot, taskId), { force: true });
  fs.rmSync(path.join(directory, '000001.json'));
  fs.rmdirSync(directory);
}
