import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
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
const DEFAULT_LOCK_TIMEOUT_MS = 60000;
const LOCK_POLL_INTERVAL_MS = 25;
const LOCK_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const LOCK_OWNER_FILE = 'owner.json';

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

function taskRunLockRecordDirectory(stateRoot, taskId) {
  return path.join(
    resolveStateRoot(stateRoot),
    'task-run-locks',
    '.records',
    assertTaskId(taskId)
  );
}

function taskRunLockPendingDirectory(stateRoot, taskId) {
  return path.join(taskRunLockRecordDirectory(stateRoot, taskId), 'pending');
}

function taskRunLockHistoryDirectory(stateRoot, taskId) {
  return path.join(taskRunLockRecordDirectory(stateRoot, taskId), 'history');
}

function waitForLock() {
  Atomics.wait(LOCK_WAIT_BUFFER, 0, 0, LOCK_POLL_INTERVAL_MS);
}

function lockRecordHash(record) {
  const { recordHash, ...unsigned } = record;
  return crypto.createHash('sha256')
    .update('ai-rd-os-task-run-lock-owner-v2\0')
    .update(JSON.stringify(unsigned))
    .digest('hex');
}

function validateLockRecord(lock) {
  if (!lock || typeof lock !== 'object' || Array.isArray(lock)
    || !Number.isInteger(lock.pid)
    || lock.pid < 1
    || typeof lock.token !== 'string'
    || lock.token.length < 1
    || !Number.isFinite(Date.parse(lock.acquiredAt))) {
    return null;
  }
  if (lock.schemaVersion === 1) {
    return lock;
  }
  if (lock.schemaVersion !== 2
    || lock.lockKind !== 'task-run-mutation'
    || !TASK_ID_PATTERN.test(lock.taskId ?? '')
    || typeof lock.stateRoot !== 'string'
    || !path.isAbsolute(lock.stateRoot)
    || typeof lock.hostname !== 'string'
    || lock.hostname.length < 1
    || !/^[a-f0-9]{64}$/.test(lock.recordHash ?? '')
    || lockRecordHash(lock) !== lock.recordHash) {
    return null;
  }
  return lock;
}

function readLock(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    let content;
    let storage;
    if (stat.isDirectory()) {
      const entries = fs.readdirSync(filePath).sort();
      if (entries.length !== 1 || entries[0] !== LOCK_OWNER_FILE) {
        return { status: 'corrupt', lock: null, storage: 'directory' };
      }
      content = fs.readFileSync(path.join(filePath, LOCK_OWNER_FILE), 'utf8');
      storage = 'directory';
    } else if (stat.isFile()) {
      content = fs.readFileSync(filePath, 'utf8');
      storage = 'legacy-file';
    } else {
      return { status: 'corrupt', lock: null, storage: 'unsupported' };
    }
    const lock = validateLockRecord(JSON.parse(content));
    return lock
      ? { status: 'active', lock, storage }
      : { status: 'corrupt', lock: null, storage };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { status: 'missing', lock: null, storage: null };
    }
    return { status: 'corrupt', lock: null, storage: null };
  }
}

function processIsAlive(lock) {
  if (lock.schemaVersion >= 2
    && lock.hostname.toLowerCase() !== os.hostname().toLowerCase()) {
    return true;
  }
  try {
    process.kill(lock.pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') {
      return false;
    }
    return true;
  }
}

function lockGenerationKey(taskId, token) {
  return crypto.createHash('sha256').update(taskId + '\0' + token).digest('hex');
}

function historyPathFor(stateRoot, taskId, token) {
  return path.join(
    taskRunLockHistoryDirectory(stateRoot, taskId),
    lockGenerationKey(taskId, token)
  );
}

function assertArchivedGeneration(historyPath, observed) {
  const archived = readLock(historyPath);
  if (archived.status !== 'active'
    || archived.lock.token !== observed.token
    || archived.lock.recordHash !== observed.recordHash) {
    throw new Error('TaskRun 锁历史代际损坏: ' + historyPath);
  }
  return archived;
}

function retireTaskRunLock({ stateRoot, taskId, filePath, observed }) {
  if (observed.schemaVersion !== 2
    || observed.taskId !== taskId
    || path.resolve(observed.stateRoot) !== resolveStateRoot(stateRoot)) {
    throw new Error('TaskRun 锁 owner 与 active 路径绑定不一致');
  }
  const historyDirectory = taskRunLockHistoryDirectory(stateRoot, taskId);
  const historyPath = historyPathFor(stateRoot, taskId, observed.token);
  fs.mkdirSync(historyDirectory, { recursive: true, mode: 0o700 });
  if (fs.existsSync(historyPath)) {
    assertArchivedGeneration(historyPath, observed);
    const current = readLock(filePath);
    if (current.status === 'active' && current.lock.token === observed.token) {
      throw new Error('TaskRun 锁同一代际同时存在于 active 和 history');
    }
    return { retired: false, reason: 'already-retired', historyPath };
  }
  const current = readLock(filePath);
  if (current.status === 'missing') {
    return { retired: false, reason: 'missing', historyPath: null };
  }
  if (current.status !== 'active') {
    throw new Error('TaskRun 锁记录损坏，拒绝自动释放或回收: ' + filePath);
  }
  if (current.lock.token !== observed.token
    || current.lock.recordHash !== observed.recordHash) {
    return { retired: false, reason: 'owner-changed', historyPath: null };
  }
  try {
    fs.renameSync(filePath, historyPath);
  } catch (error) {
    if (fs.existsSync(historyPath)) {
      assertArchivedGeneration(historyPath, observed);
      return { retired: false, reason: 'already-retired', historyPath };
    }
    const after = readLock(filePath);
    if (after.status === 'missing') {
      return { retired: false, reason: 'missing', historyPath: null };
    }
    if (after.status === 'active' && after.lock.token !== observed.token) {
      return { retired: false, reason: 'owner-changed', historyPath: null };
    }
    throw error;
  }
  assertArchivedGeneration(historyPath, observed);
  return { retired: true, reason: null, historyPath };
}

function removeAbandonedLock(options) {
  if (options.observed.schemaVersion < 2) {
    throw new Error('发现旧版 TaskRun 文件锁；普通取得路径拒绝并发迁移，请在静默窗口执行 state-repair');
  }
  if (options.observed.taskId !== options.taskId
    || path.resolve(options.observed.stateRoot) !== resolveStateRoot(options.stateRoot)) {
    throw new Error('TaskRun 锁 owner 与 active 路径绑定不一致');
  }
  if (processIsAlive(options.observed)) {
    return false;
  }
  const retired = retireTaskRunLock(options);
  return retired.retired || retired.reason === 'already-retired';
}

function createLockRecord(stateRoot, taskId, token) {
  const unsigned = {
    schemaVersion: 2,
    lockKind: 'task-run-mutation',
    stateRoot,
    taskId,
    pid: process.pid,
    hostname: os.hostname(),
    token,
    acquiredAt: new Date().toISOString()
  };
  return { ...unsigned, recordHash: lockRecordHash(unsigned) };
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
  const pendingRoot = taskRunLockPendingDirectory(stateRoot, taskId);
  fs.mkdirSync(pendingRoot, { recursive: true, mode: 0o700 });
  while (true) {
    const pending = path.join(pendingRoot, token);
    try {
      fs.mkdirSync(pending, { mode: 0o700 });
      const owner = createLockRecord(stateRoot, taskId, token);
      fs.writeFileSync(path.join(pending, LOCK_OWNER_FILE), JSON.stringify(owner, null, 2) + '\n', {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600
      });
      if (fs.existsSync(filePath)) {
        const conflict = new Error('TaskRun active 锁已存在');
        conflict.code = 'EEXIST';
        throw conflict;
      }
      fs.renameSync(pending, filePath);
      return { stateRoot, taskId, filePath, token, owner };
    } catch (error) {
      try {
        if (fs.existsSync(pending)) {
          fs.rmSync(pending, { recursive: true });
        }
      } catch (cleanupError) {
        throw new Error('TaskRun 待定锁记录清理失败: ' + cleanupError.message);
      }
      const activeExists = fs.existsSync(filePath);
      const contentionError = ['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error?.code);
      if (!contentionError || (!activeExists && error?.code === 'EPERM')) {
        throw error;
      }
      if (!activeExists) {
        continue;
      }
    }
    const current = readLock(filePath);
    if (current.status === 'corrupt') {
      throw new Error('TaskRun 锁记录损坏，拒绝自动取得: ' + filePath);
    }
    if (current.status === 'missing') {
      continue;
    }
    if (removeAbandonedLock({ stateRoot, taskId, filePath, observed: current.lock })) {
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error('TaskRun 正在由另一个进程变更，等待锁超时: ' + taskId);
    }
    waitForLock();
  }
}

export function assertTaskRunLock(lock, options = {}) {
  if (!lock?.stateRoot || !lock?.taskId || !lock?.filePath || !lock?.token) {
    throw new Error('TaskRun 锁句柄无效');
  }
  const stateRoot = resolveStateRoot(options.stateRoot ?? lock.stateRoot);
  const taskId = assertTaskId(options.taskId ?? lock.taskId);
  const filePath = taskRunLockPath(stateRoot, taskId);
  if (resolveStateRoot(lock.stateRoot) !== stateRoot
    || lock.taskId !== taskId
    || path.resolve(lock.filePath) !== path.resolve(filePath)) {
    throw new Error('TaskRun 锁句柄与目标不匹配');
  }
  const current = readLock(filePath);
  if (current.status !== 'active'
    || current.lock.token !== lock.token
    || current.lock.taskId !== taskId
    || path.resolve(current.lock.stateRoot) !== stateRoot
    || current.lock.recordHash !== lock.owner?.recordHash) {
    throw new Error('TaskRun 锁已不属于当前 owner');
  }
  return current.lock;
}

export function releaseTaskRunLock(lock) {
  if (!lock?.stateRoot || !lock?.taskId || !lock?.filePath || !lock?.token) {
    throw new Error('TaskRun 锁句柄无效');
  }
  const stateRoot = resolveStateRoot(lock.stateRoot);
  const taskId = assertTaskId(lock.taskId);
  if (path.resolve(lock.filePath) !== path.resolve(taskRunLockPath(stateRoot, taskId))) {
    throw new Error('TaskRun 锁句柄与目标不匹配');
  }
  const observed = validateLockRecord(lock.owner);
  if (!observed
    || observed.schemaVersion !== 2
    || observed.taskId !== taskId
    || path.resolve(observed.stateRoot) !== stateRoot
    || observed.token !== lock.token) {
    throw new Error('TaskRun 锁句柄缺少有效 owner 代际');
  }
  const retired = retireTaskRunLock({
    stateRoot,
    taskId,
    filePath: lock.filePath,
    observed
  });
  if (retired.retired) {
    return { released: true, reason: null, historyPath: retired.historyPath };
  }
  return {
    released: false,
    reason: retired.reason === 'already-retired' ? 'already-released' : retired.reason,
    historyPath: retired.historyPath
  };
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

function atomicWrite(filePath, content, pendingDirectory, options = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.mkdirSync(pendingDirectory, { recursive: true });
  const pending = path.join(pendingDirectory, crypto.randomUUID() + '.tmp');
  try {
    fs.writeFileSync(pending, content, { encoding: 'utf8', flag: 'wx' });
    if (options.replace === false) {
      fs.linkSync(pending, filePath);
      try {
        fs.rmSync(pending);
      } catch {
        // 发布后的 pending 只是同一完整 inode 的非权威残留，不改变追加结果。
      }
    } else {
      fs.renameSync(pending, filePath);
    }
  } catch (error) {
    try {
      fs.rmSync(pending, { force: true });
    } catch {
      // 保留原始写入错误；唯一 pending 文件不会成为权威状态。
    }
    throw error;
  }
}

function writeView(filePath, task) {
  atomicWrite(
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
  atomicWrite(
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
