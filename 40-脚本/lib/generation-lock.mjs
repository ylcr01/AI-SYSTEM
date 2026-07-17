import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LOCK_POLL_INTERVAL_MS = 25;
const LOCK_RETIRE_RETRY_TIMEOUT_MS = 2000;
const LOCK_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const LOCK_OWNER_FILE = 'owner.json';

function resolveStateRoot(value) {
  return path.resolve(value);
}

function waitForLock() {
  Atomics.wait(LOCK_WAIT_BUFFER, 0, 0, LOCK_POLL_INTERVAL_MS);
}

export function createGenerationLockManager(configuration = {}) {
  const label = configuration.label;
  const directoryName = configuration.directoryName;
  const lockKind = configuration.lockKind;
  const idKey = configuration.idKey;
  const idPattern = configuration.idPattern;
  const ownerSchemaVersion = configuration.ownerSchemaVersion ?? 1;
  const hashContext = configuration.hashContext;
  const defaultTimeoutMs = configuration.defaultTimeoutMs ?? 60000;
  const maximumTimeoutMs = configuration.maximumTimeoutMs ?? defaultTimeoutMs;
  const acceptLegacyOwner = configuration.acceptLegacyOwner ?? (() => false);
  const legacyAcquireError = configuration.legacyAcquireError ?? null;

  if (typeof label !== 'string' || label.length < 1
    || typeof directoryName !== 'string' || directoryName.length < 1
    || typeof lockKind !== 'string' || lockKind.length < 1
    || typeof idKey !== 'string' || idKey.length < 1
    || !(idPattern instanceof RegExp)
    || typeof hashContext !== 'string' || hashContext.length < 1) {
    throw new Error('代际锁配置无效');
  }

  function assertId(value) {
    if (!idPattern.test(value ?? '')) {
      throw new Error(idKey + ' 格式无效');
    }
    return value;
  }

  function lockRoot(stateRoot) {
    return path.join(resolveStateRoot(stateRoot), directoryName);
  }

  function lockPath(stateRoot, id) {
    return path.join(lockRoot(stateRoot), assertId(id) + '.lock');
  }

  function recordDirectory(stateRoot, id) {
    return path.join(lockRoot(stateRoot), '.records', assertId(id));
  }

  function pendingDirectory(stateRoot, id) {
    return path.join(recordDirectory(stateRoot, id), 'pending');
  }

  function historyDirectory(stateRoot, id) {
    return path.join(recordDirectory(stateRoot, id), 'history');
  }

  function recordHash(record) {
    const { recordHash: ignored, ...unsigned } = record;
    return crypto.createHash('sha256')
      .update(hashContext)
      .update(JSON.stringify(unsigned))
      .digest('hex');
  }

  function validateOwner(owner) {
    if (!owner || typeof owner !== 'object' || Array.isArray(owner)
      || !Number.isInteger(owner.pid)
      || owner.pid < 1
      || typeof owner.token !== 'string'
      || owner.token.length < 1
      || !Number.isFinite(Date.parse(owner.acquiredAt))) {
      return null;
    }
    if (acceptLegacyOwner(owner)) {
      return owner;
    }
    if (owner.schemaVersion !== ownerSchemaVersion
      || owner.lockKind !== lockKind
      || !idPattern.test(owner[idKey] ?? '')
      || typeof owner.stateRoot !== 'string'
      || !path.isAbsolute(owner.stateRoot)
      || typeof owner.hostname !== 'string'
      || owner.hostname.length < 1
      || !/^[a-f0-9]{64}$/.test(owner.recordHash ?? '')
      || recordHash(owner) !== owner.recordHash) {
      return null;
    }
    return owner;
  }

  function readLock(filePath) {
    try {
      const stat = fs.lstatSync(filePath);
      let content;
      let storage;
      if (stat.isDirectory()) {
        const entries = fs.readdirSync(filePath).sort();
        if (entries.length !== 1 || entries[0] !== LOCK_OWNER_FILE) {
          return { status: 'corrupt', owner: null, storage: 'directory' };
        }
        content = fs.readFileSync(path.join(filePath, LOCK_OWNER_FILE), 'utf8');
        storage = 'directory';
      } else if (stat.isFile()) {
        content = fs.readFileSync(filePath, 'utf8');
        storage = 'legacy-file';
      } else {
        return { status: 'corrupt', owner: null, storage: 'unsupported' };
      }
      const owner = validateOwner(JSON.parse(content));
      return owner
        ? { status: 'active', owner, storage }
        : { status: 'corrupt', owner: null, storage };
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { status: 'missing', owner: null, storage: null };
      }
      return { status: 'corrupt', owner: null, storage: null };
    }
  }

  function processIsAlive(owner) {
    if (typeof owner.hostname === 'string'
      && owner.hostname.toLowerCase() !== os.hostname().toLowerCase()) {
      return true;
    }
    try {
      process.kill(owner.pid, 0);
      return true;
    } catch (error) {
      if (error?.code === 'ESRCH') {
        return false;
      }
      return true;
    }
  }

  function generationKey(id, token) {
    return crypto.createHash('sha256').update(id + '\0' + token).digest('hex');
  }

  function historyPathFor(stateRoot, id, token) {
    return path.join(historyDirectory(stateRoot, id), generationKey(id, token));
  }

  function assertArchivedGeneration(historyPath, observed) {
    const archived = readLock(historyPath);
    if (archived.status !== 'active'
      || archived.owner.token !== observed.token
      || archived.owner.recordHash !== observed.recordHash) {
      throw new Error(label + ' 锁历史代际损坏: ' + historyPath);
    }
    return archived;
  }

  function assertOwnerBinding(owner, stateRoot, id) {
    if (owner.schemaVersion !== ownerSchemaVersion
      || owner[idKey] !== id
      || path.resolve(owner.stateRoot) !== resolveStateRoot(stateRoot)) {
      throw new Error(label + ' 锁 owner 与 active 路径绑定不一致');
    }
  }

  function retire({ stateRoot, id, filePath, observed }) {
    assertOwnerBinding(observed, stateRoot, id);
    const targetHistoryDirectory = historyDirectory(stateRoot, id);
    const historyPath = historyPathFor(stateRoot, id, observed.token);
    fs.mkdirSync(targetHistoryDirectory, { recursive: true, mode: 0o700 });
    let retryDeadline = null;
    while (true) {
      if (fs.existsSync(historyPath)) {
        assertArchivedGeneration(historyPath, observed);
        const current = readLock(filePath);
        if (current.status === 'active' && current.owner.token === observed.token) {
          throw new Error(label + ' 锁同一代际同时存在于 active 和 history');
        }
        return { retired: false, reason: 'already-retired', historyPath };
      }
      const current = readLock(filePath);
      if (current.status === 'missing') {
        return { retired: false, reason: 'missing', historyPath: null };
      }
      if (current.status === 'corrupt' && retryDeadline && Date.now() < retryDeadline) {
        waitForLock();
        continue;
      }
      if (current.status !== 'active') {
        throw new Error(label + ' 锁记录损坏，拒绝自动释放或回收: ' + filePath);
      }
      if (current.owner.token !== observed.token
        || current.owner.recordHash !== observed.recordHash) {
        return { retired: false, reason: 'owner-changed', historyPath: null };
      }
      try {
        fs.renameSync(filePath, historyPath);
        break;
      } catch (error) {
        if (fs.existsSync(historyPath)) {
          assertArchivedGeneration(historyPath, observed);
          return { retired: false, reason: 'already-retired', historyPath };
        }
        const after = readLock(filePath);
        if (after.status === 'missing') {
          return { retired: false, reason: 'missing', historyPath: null };
        }
        if (after.status === 'active' && after.owner.token !== observed.token) {
          return { retired: false, reason: 'owner-changed', historyPath: null };
        }
        if (error?.code === 'EPERM'
          && (after.status === 'corrupt'
            || (after.status === 'active'
              && after.owner.token === observed.token
              && after.owner.recordHash === observed.recordHash))) {
          retryDeadline ??= Date.now() + LOCK_RETIRE_RETRY_TIMEOUT_MS;
          if (Date.now() < retryDeadline) {
            waitForLock();
            continue;
          }
        }
        throw error;
      }
    }
    assertArchivedGeneration(historyPath, observed);
    return { retired: true, reason: null, historyPath };
  }

  function removeAbandoned(options) {
    if (acceptLegacyOwner(options.observed)) {
      throw new Error(legacyAcquireError ?? (
        '发现旧版 ' + label + ' 锁；普通取得路径拒绝并发迁移，请在静默窗口执行 state-repair'
      ));
    }
    assertOwnerBinding(options.observed, options.stateRoot, options.id);
    if (processIsAlive(options.observed)) {
      return false;
    }
    const retired = retire(options);
    return retired.retired || retired.reason === 'already-retired';
  }

  function createOwner(stateRoot, id, token) {
    const unsigned = {
      schemaVersion: ownerSchemaVersion,
      lockKind,
      stateRoot,
      [idKey]: id,
      pid: process.pid,
      hostname: os.hostname(),
      token,
      acquiredAt: new Date().toISOString()
    };
    return { ...unsigned, recordHash: recordHash(unsigned) };
  }

  function acquire(options = {}) {
    const stateRoot = resolveStateRoot(options.stateRoot);
    const id = assertId(options[idKey]);
    const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > maximumTimeoutMs) {
      throw new Error(label + ' 锁等待时间必须在 0 到 ' + maximumTimeoutMs + ' 毫秒之间');
    }
    const filePath = lockPath(stateRoot, id);
    const token = crypto.randomUUID();
    const deadline = Date.now() + timeoutMs;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const pendingRoot = pendingDirectory(stateRoot, id);
    fs.mkdirSync(pendingRoot, { recursive: true, mode: 0o700 });
    while (true) {
      const pending = path.join(pendingRoot, token);
      try {
        fs.mkdirSync(pending, { mode: 0o700 });
        const owner = createOwner(stateRoot, id, token);
        fs.writeFileSync(path.join(pending, LOCK_OWNER_FILE), JSON.stringify(owner, null, 2) + '\n', {
          encoding: 'utf8',
          flag: 'wx',
          mode: 0o600
        });
        if (fs.existsSync(filePath)) {
          const conflict = new Error(label + ' active 锁已存在');
          conflict.code = 'EEXIST';
          throw conflict;
        }
        fs.renameSync(pending, filePath);
        return { stateRoot, [idKey]: id, filePath, token, owner };
      } catch (error) {
        try {
          if (fs.existsSync(pending)) {
            fs.rmSync(pending, { recursive: true });
          }
        } catch (cleanupError) {
          throw new Error(label + ' 待定锁记录清理失败: ' + cleanupError.message);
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
        throw new Error(label + ' 锁记录损坏，拒绝自动取得: ' + filePath);
      }
      if (current.status === 'missing') {
        continue;
      }
      if (removeAbandoned({ stateRoot, id, filePath, observed: current.owner })) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(label + ' 正在由另一个进程变更，等待锁超时: ' + id);
      }
      waitForLock();
    }
  }

  function assert(lock, options = {}) {
    if (!lock?.stateRoot || !lock?.[idKey] || !lock?.filePath || !lock?.token) {
      throw new Error(label + ' 锁句柄无效');
    }
    const stateRoot = resolveStateRoot(options.stateRoot ?? lock.stateRoot);
    const id = assertId(options[idKey] ?? lock[idKey]);
    const filePath = lockPath(stateRoot, id);
    if (resolveStateRoot(lock.stateRoot) !== stateRoot
      || lock[idKey] !== id
      || path.resolve(lock.filePath) !== path.resolve(filePath)) {
      throw new Error(label + ' 锁句柄与目标不匹配');
    }
    const current = readLock(filePath);
    if (current.status !== 'active'
      || current.owner.token !== lock.token
      || current.owner[idKey] !== id
      || path.resolve(current.owner.stateRoot) !== stateRoot
      || current.owner.recordHash !== lock.owner?.recordHash) {
      throw new Error(label + ' 锁已不属于当前 owner');
    }
    return current.owner;
  }

  function release(lock) {
    if (!lock?.stateRoot || !lock?.[idKey] || !lock?.filePath || !lock?.token) {
      throw new Error(label + ' 锁句柄无效');
    }
    const stateRoot = resolveStateRoot(lock.stateRoot);
    const id = assertId(lock[idKey]);
    if (path.resolve(lock.filePath) !== path.resolve(lockPath(stateRoot, id))) {
      throw new Error(label + ' 锁句柄与目标不匹配');
    }
    const observed = validateOwner(lock.owner);
    if (!observed
      || acceptLegacyOwner(observed)
      || observed.schemaVersion !== ownerSchemaVersion
      || observed[idKey] !== id
      || path.resolve(observed.stateRoot) !== stateRoot
      || observed.token !== lock.token) {
      throw new Error(label + ' 锁句柄缺少有效 owner 代际');
    }
    const retired = retire({ stateRoot, id, filePath: lock.filePath, observed });
    if (retired.retired) {
      return { released: true, reason: null, historyPath: retired.historyPath };
    }
    return {
      released: false,
      reason: retired.reason === 'already-retired' ? 'already-released' : retired.reason,
      historyPath: retired.historyPath
    };
  }

  return {
    lockPath,
    acquire,
    assert,
    release
  };
}
