import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const TASK_ID_PATTERN = /^task-[a-z0-9][a-z0-9._-]{0,127}$/i;
const ROOT_TASK_ID_PATTERN = /^root-[a-z0-9][a-z0-9._-]{0,127}$/i;
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const RELEASE_REASONS = new Set([
  'start-rollback',
  'task-terminal',
  'delivery-recorded'
]);
const FORBIDDEN_GIT_ENVIRONMENT = [
  'GIT_COMMON_DIR',
  'GIT_DIR',
  'GIT_INDEX_FILE',
  'GIT_WORK_TREE'
];
const WINDOWS_DRIVE_CACHE = new Map();

function failure(code, message, details = null) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  return error;
}

function exactKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index]);
}

function stableValue(value) {
  if (Array.isArray(value)) {
    return value.map(stableValue);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

function hash(context, value) {
  return crypto.createHash('sha256')
    .update(context + '\0' + JSON.stringify(stableValue(value)))
    .digest('hex');
}

function comparablePath(value) {
  let normalized = path.normalize(value).replaceAll('\\', '/');
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function canonicalDirectory(value, label) {
  const resolved = path.resolve(value);
  let canonical;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch (error) {
    throw failure('AI_RD_WORKTREE_LEASE_GIT_CONTEXT_UNAVAILABLE',
      label + ' 无法解析真实路径: ' + error.message);
  }
  if (!fs.statSync(canonical).isDirectory()) {
    throw failure('AI_RD_WORKTREE_LEASE_GIT_CONTEXT_UNAVAILABLE', label + ' 不是目录');
  }
  return canonical;
}

function gitContext(cwd) {
  const configured = FORBIDDEN_GIT_ENVIRONMENT.filter((name) => process.env[name]);
  if (configured.length > 0) {
    throw failure('AI_RD_WORKTREE_LEASE_GIT_ENV_UNSUPPORTED',
      '正式工作树租约不接受 Git 路径重定向环境变量: ' + configured.join(', '));
  }
  const result = spawnSync('git', [
    '-C', cwd,
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--absolute-git-dir',
    '--git-common-dir',
    '--is-inside-work-tree',
    '--is-bare-repository'
  ], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000
  });
  if (result.error || result.status !== 0) {
    const detail = result.stderr?.trim() || result.error?.message || 'unknown';
    throw failure('AI_RD_WORKTREE_LEASE_GIT_CONTEXT_UNAVAILABLE',
      '无法解析 Git worktree 身份: ' + detail);
  }
  const lines = result.stdout.split(/\r?\n/).filter((line) => line !== '');
  if (lines.length !== 5 || lines[3] !== 'true' || lines[4] !== 'false') {
    throw failure('AI_RD_WORKTREE_LEASE_GIT_CONTEXT_UNAVAILABLE',
      '目标必须是非 bare Git 工作树');
  }
  return {
    worktreeRoot: canonicalDirectory(lines[0], 'Git worktree root'),
    gitDir: canonicalDirectory(lines[1], 'Git worktree git-dir'),
    gitCommonDir: canonicalDirectory(lines[2], 'Git common dir')
  };
}

function isUncPath(value) {
  const normalized = value.replaceAll('/', '\\');
  return normalized.startsWith('\\\\') || normalized.toLowerCase().startsWith('\\\\?\\unc\\');
}

function verifyWindowsDrive(directory) {
  if (isUncPath(directory)) {
    throw failure('AI_RD_WORKTREE_LEASE_UNSUPPORTED_FILESYSTEM',
      '正式工作树租约不支持 UNC 或网络路径: ' + directory);
  }
  const root = path.parse(directory).root;
  if (!/^[a-z]:\\$/i.test(root)) {
    throw failure('AI_RD_WORKTREE_LEASE_UNSUPPORTED_FILESYSTEM',
      '无法验证工作树所在 Windows 卷类型: ' + directory);
  }
  const cacheKey = root.toLowerCase();
  if (WINDOWS_DRIVE_CACHE.has(cacheKey)) {
    return WINDOWS_DRIVE_CACHE.get(cacheKey);
  }
  const escaped = root.replaceAll("'", "''");
  const result = spawnSync('powershell.exe', [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "[int][IO.DriveInfo]::new('" + escaped + "').DriveType"
  ], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000
  });
  const driveType = Number(result.stdout?.trim());
  if (result.error || result.status !== 0 || ![2, 3, 6].includes(driveType)) {
    throw failure('AI_RD_WORKTREE_LEASE_UNSUPPORTED_FILESYSTEM',
      '正式工作树租约只支持已验证的本机可写卷: ' + root);
  }
  const verified = { root, driveType };
  WINDOWS_DRIVE_CACHE.set(cacheKey, verified);
  return verified;
}

function verifyFilesystem(paths) {
  if (process.platform === 'win32') {
    const directoriesByRoot = new Map();
    for (const directory of paths) {
      if (isUncPath(directory)) {
        throw failure('AI_RD_WORKTREE_LEASE_UNSUPPORTED_FILESYSTEM',
          '正式工作树租约不支持 UNC 或网络路径: ' + directory);
      }
      directoriesByRoot.set(path.parse(directory).root.toLowerCase(), directory);
    }
    const byRoot = new Map();
    for (const directory of directoriesByRoot.values()) {
      const verified = verifyWindowsDrive(directory);
      byRoot.set(verified.root.toLowerCase(), verified);
    }
    return {
      scope: 'single-host-local-filesystem',
      verification: 'windows-drive-info',
      volumes: [...byRoot.values()]
    };
  }
  if (paths.some((value) => value.startsWith('//'))) {
    throw failure('AI_RD_WORKTREE_LEASE_UNSUPPORTED_FILESYSTEM',
      '正式工作树租约不支持网络路径');
  }
  return {
    scope: 'single-host-local-filesystem',
    verification: 'path-contract-only',
    volumes: []
  };
}

export function resolveWorktreeIdentity(cwd, options = {}) {
  const context = gitContext(path.resolve(cwd ?? process.cwd()));
  const rootKey = comparablePath(context.worktreeRoot);
  const gitDirKey = comparablePath(context.gitDir);
  const commonDirKey = comparablePath(context.gitCommonDir);
  const worktreeId = crypto.createHash('sha256')
    .update('ai-rd-os-worktree-v1\0' + gitDirKey)
    .digest('hex');
  const repositoryId = crypto.createHash('sha256')
    .update('ai-rd-os-repository-v1\0' + commonDirKey)
    .digest('hex');
  return {
    schemaVersion: 1,
    worktreeRoot: context.worktreeRoot,
    gitDir: context.gitDir,
    gitCommonDir: context.gitCommonDir,
    worktreeId,
    repositoryId,
    identityHash: crypto.createHash('sha256')
      .update('ai-rd-os-worktree-identity-v1\0' + rootKey + '\0' + gitDirKey + '\0' + commonDirKey)
      .digest('hex'),
    filesystem: options.verifyFilesystem === false
      ? null
      : verifyFilesystem([context.worktreeRoot, context.gitDir, context.gitCommonDir])
  };
}

export function worktreeLeasePaths(identity) {
  const baseDirectory = path.join(identity.gitDir, 'ai-rd-os', 'worktree-write-lease');
  return {
    baseDirectory,
    activeDirectory: path.join(baseDirectory, 'active'),
    ownerFile: path.join(baseDirectory, 'active', 'owner.json'),
    pendingDirectory: path.join(baseDirectory, 'pending'),
    historyDirectory: path.join(baseDirectory, 'history'),
    releaseRecordsDirectory: path.join(baseDirectory, 'release-records')
  };
}

function releaseRecordPath(paths, leaseId) {
  return path.join(paths.releaseRecordsDirectory, leaseId + '.json');
}

function ensureLeaseBase(identity) {
  const paths = worktreeLeasePaths(identity);
  fs.mkdirSync(paths.baseDirectory, { recursive: true, mode: 0o700 });
  const canonical = fs.realpathSync.native(paths.baseDirectory);
  const relative = path.relative(identity.gitDir, canonical);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw failure('AI_RD_WORKTREE_LEASE_IDENTITY_MISMATCH',
      '工作树租约目录不在当前 git-dir 内');
  }
  const stat = fs.lstatSync(paths.baseDirectory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw failure('AI_RD_WORKTREE_LEASE_CORRUPT', '工作树租约目录类型无效');
  }
  return paths;
}

function ownerHash(record) {
  const { recordHash, ...unsigned } = record;
  return hash('ai-rd-os-worktree-write-lease-v1', unsigned);
}

function releaseHash(record) {
  const { recordHash, ...unsigned } = record;
  return hash('ai-rd-os-worktree-write-lease-release-v1', unsigned);
}

function assertIdentityRecord(worktree, identity) {
  if (!exactKeys(worktree, [
    'schemaVersion',
    'worktreeRoot',
    'gitDir',
    'gitCommonDir',
    'worktreeId',
    'repositoryId',
    'identityHash'
  ])
    || worktree.schemaVersion !== 1
    || !SHA256_PATTERN.test(worktree.worktreeId ?? '')
    || !SHA256_PATTERN.test(worktree.repositoryId ?? '')
    || !SHA256_PATTERN.test(worktree.identityHash ?? '')
    || comparablePath(worktree.worktreeRoot ?? '') !== comparablePath(identity.worktreeRoot)
    || comparablePath(worktree.gitDir ?? '') !== comparablePath(identity.gitDir)
    || comparablePath(worktree.gitCommonDir ?? '') !== comparablePath(identity.gitCommonDir)
    || worktree.worktreeId !== identity.worktreeId
    || worktree.repositoryId !== identity.repositoryId
    || worktree.identityHash !== identity.identityHash) {
    throw failure('AI_RD_WORKTREE_LEASE_IDENTITY_MISMATCH',
      '工作树租约身份与当前 Git worktree 不一致');
  }
}

function validateOwner(record, identity) {
  if (!exactKeys(record, [
    'schemaVersion',
    'leaseKind',
    'leaseId',
    'taskId',
    'rootTaskId',
    'stateRoot',
    'acquiredAt',
    'diagnosticOwner',
    'filesystem',
    'worktree',
    'recordHash'
  ])
    || record.schemaVersion !== 1
    || record.leaseKind !== 'formal-task-run-writer'
    || !UUID_PATTERN.test(record.leaseId ?? '')
    || !TASK_ID_PATTERN.test(record.taskId ?? '')
    || !ROOT_TASK_ID_PATTERN.test(record.rootTaskId ?? '')
    || !path.isAbsolute(record.stateRoot ?? '')
    || !Number.isFinite(Date.parse(record.acquiredAt))
    || !exactKeys(record.diagnosticOwner, ['hostname', 'pid'])
    || typeof record.diagnosticOwner.hostname !== 'string'
    || record.diagnosticOwner.hostname.length < 1
    || !Number.isInteger(record.diagnosticOwner.pid)
    || record.diagnosticOwner.pid < 1
    || !record.filesystem
    || record.filesystem.scope !== 'single-host-local-filesystem'
    || !SHA256_PATTERN.test(record.recordHash ?? '')
    || ownerHash(record) !== record.recordHash) {
    throw failure('AI_RD_WORKTREE_LEASE_CORRUPT', '工作树租约 owner 记录损坏或 schema 无效');
  }
  assertIdentityRecord(record.worktree, identity);
  return record;
}

function validateRelease(record, owner) {
  if (!exactKeys(record, [
    'schemaVersion',
    'eventType',
    'leaseId',
    'ownerRecordHash',
    'taskId',
    'rootTaskId',
    'reason',
    'evidenceReference',
    'releasedAt',
    'releasedBy',
    'metadata',
    'recordHash'
  ])
    || record.schemaVersion !== 1
    || record.eventType !== 'worktree-lease.released'
    || record.leaseId !== owner.leaseId
    || record.ownerRecordHash !== owner.recordHash
    || record.taskId !== owner.taskId
    || record.rootTaskId !== owner.rootTaskId
    || !RELEASE_REASONS.has(record.reason)
    || typeof record.evidenceReference !== 'string'
    || record.evidenceReference.length < 1
    || record.evidenceReference.length > 500
    || !Number.isFinite(Date.parse(record.releasedAt))
    || !exactKeys(record.releasedBy, ['hostname', 'pid'])
    || typeof record.releasedBy.hostname !== 'string'
    || record.releasedBy.hostname.length < 1
    || !Number.isInteger(record.releasedBy.pid)
    || record.releasedBy.pid < 1
    || !record.metadata
    || typeof record.metadata !== 'object'
    || Array.isArray(record.metadata)
    || !SHA256_PATTERN.test(record.recordHash ?? '')
    || releaseHash(record) !== record.recordHash) {
    throw failure('AI_RD_WORKTREE_LEASE_CORRUPT', '工作树租约 release 记录损坏或 schema 无效');
  }
  return record;
}

function readJsonFile(filePath, label) {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 2 || stat.size > 64 * 1024) {
    throw failure('AI_RD_WORKTREE_LEASE_CORRUPT', label + ' 文件类型或大小无效');
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    throw failure('AI_RD_WORKTREE_LEASE_CORRUPT', label + ' 不是有效 JSON');
  }
}

function inspectIdentity(identity) {
  const paths = worktreeLeasePaths(identity);
  if (!fs.existsSync(paths.activeDirectory)) {
    return { status: 'available', identity, lease: null, release: null, paths };
  }
  try {
    const stat = fs.lstatSync(paths.activeDirectory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw failure('AI_RD_WORKTREE_LEASE_CORRUPT', '工作树租约 active 条目类型无效');
    }
    const entries = fs.readdirSync(paths.activeDirectory).sort();
    if (entries.length !== 1 || entries[0] !== 'owner.json') {
      throw failure('AI_RD_WORKTREE_LEASE_CORRUPT', '工作树租约 active 目录内容无效');
    }
    const lease = validateOwner(readJsonFile(paths.ownerFile, 'owner'), identity);
    const releaseFile = releaseRecordPath(paths, lease.leaseId);
    const release = fs.existsSync(releaseFile)
      ? validateRelease(readJsonFile(releaseFile, 'release'), lease)
      : null;
    return {
      status: release ? 'releasing' : 'held',
      identity,
      lease,
      release,
      paths
    };
  } catch (error) {
    if (error?.code?.startsWith('AI_RD_WORKTREE_LEASE_')) {
      throw error;
    }
    if (error?.code === 'ENOENT' && !fs.existsSync(paths.activeDirectory)) {
      return { status: 'available', identity, lease: null, release: null, paths };
    }
    throw failure('AI_RD_WORKTREE_LEASE_CORRUPT',
      '工作树租约 active 记录无法读取: ' + error.message);
  }
}

export function inspectWorktreeLease(options = {}) {
  const identity = options.identity ?? resolveWorktreeIdentity(options.cwd, {
    verifyFilesystem: options.verifyFilesystem ?? false
  });
  return inspectIdentity(identity);
}

function ownerRecord(options, identity, leaseId) {
  const stateRoot = canonicalDirectory(options.stateRoot, 'TaskRun state root');
  const unsigned = {
    schemaVersion: 1,
    leaseKind: 'formal-task-run-writer',
    leaseId,
    taskId: options.taskId,
    rootTaskId: options.rootTaskId,
    stateRoot,
    acquiredAt: new Date().toISOString(),
    diagnosticOwner: {
      hostname: os.hostname(),
      pid: process.pid
    },
    filesystem: identity.filesystem,
    worktree: {
      schemaVersion: 1,
      worktreeRoot: identity.worktreeRoot,
      gitDir: identity.gitDir,
      gitCommonDir: identity.gitCommonDir,
      worktreeId: identity.worktreeId,
      repositoryId: identity.repositoryId,
      identityHash: identity.identityHash
    }
  };
  return { ...unsigned, recordHash: hash('ai-rd-os-worktree-write-lease-v1', unsigned) };
}

export function acquireWorktreeLease(options = {}) {
  if (!TASK_ID_PATTERN.test(options.taskId ?? '')
    || !ROOT_TASK_ID_PATTERN.test(options.rootTaskId ?? '')
    || !options.stateRoot) {
    throw failure('AI_RD_WORKTREE_LEASE_INVALID_ARGUMENT',
      '取得工作树租约需要有效的 taskId、rootTaskId 和 stateRoot');
  }
  const stateRoot = canonicalDirectory(options.stateRoot, 'TaskRun state root');
  const unresolvedIdentity = resolveWorktreeIdentity(options.cwd, { verifyFilesystem: false });
  const identity = {
    ...unresolvedIdentity,
    filesystem: verifyFilesystem([
      unresolvedIdentity.worktreeRoot,
      unresolvedIdentity.gitDir,
      unresolvedIdentity.gitCommonDir,
      stateRoot
    ])
  };
  const paths = ensureLeaseBase(identity);
  fs.mkdirSync(paths.pendingDirectory, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const leaseId = crypto.randomUUID();
    const pending = path.join(paths.pendingDirectory, leaseId);
    let lease;
    try {
      fs.mkdirSync(pending, { mode: 0o700 });
      lease = ownerRecord({ ...options, stateRoot }, identity, leaseId);
      fs.writeFileSync(path.join(pending, 'owner.json'), JSON.stringify(lease, null, 2) + '\n', {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600
      });
      if (fs.existsSync(paths.activeDirectory)) {
        const conflict = new Error('工作树租约 active 已存在');
        conflict.code = 'EEXIST';
        throw conflict;
      }
      fs.renameSync(pending, paths.activeDirectory);
      return {
        identity,
        lease,
        paths,
        binding: {
          schemaVersion: 1,
          leaseId: lease.leaseId,
          ownerRecordHash: lease.recordHash,
          stateRoot: lease.stateRoot,
          acquiredAt: lease.acquiredAt,
          worktree: lease.worktree,
          filesystem: lease.filesystem
        }
      };
    } catch (error) {
      try {
        if (fs.existsSync(pending)) {
          fs.rmSync(pending, { recursive: true });
        }
      } catch (cleanupError) {
        throw failure('AI_RD_WORKTREE_LEASE_IO_FAILED',
          '工作树租约待定记录清理失败: ' + cleanupError.message);
      }
      if (!fs.existsSync(paths.activeDirectory)) {
        if (error?.code === 'EEXIST'
          || error?.code === 'ENOTEMPTY'
          || error?.code === 'EPERM') {
          continue;
        }
        throw failure('AI_RD_WORKTREE_LEASE_IO_FAILED',
          '无法原子取得工作树租约: ' + error.message);
      }
      const current = inspectIdentity(identity);
      if (current.status === 'available') {
        continue;
      }
      if (current.status === 'releasing') {
        releaseWorktreeLease({
          identity,
          leaseId: current.lease.leaseId,
          ownerRecordHash: current.lease.recordHash,
          taskId: current.lease.taskId,
          rootTaskId: current.lease.rootTaskId,
          stateRoot: current.lease.stateRoot,
          identityHash: current.lease.worktree.identityHash,
          reason: current.release.reason,
          evidenceReference: current.release.evidenceReference,
          metadata: current.release.metadata
        });
        continue;
      }
      throw failure('AI_RD_WORKTREE_LEASE_CONFLICT',
        'Git 工作树已由正式 TaskRun 持有: ' + current.lease.taskId,
        {
          taskId: current.lease.taskId,
          rootTaskId: current.lease.rootTaskId,
          leaseId: current.lease.leaseId,
          acquiredAt: current.lease.acquiredAt
        });
    }
  }
  throw failure('AI_RD_WORKTREE_LEASE_CONFLICT',
    '工作树租约状态连续变化，未能在受控重试内取得');
}

function expectedOwner(options, current) {
  return current.leaseId === options.leaseId
    && current.recordHash === options.ownerRecordHash
    && current.taskId === options.taskId
    && current.rootTaskId === options.rootTaskId
    && (options.stateRoot
      ? comparablePath(current.stateRoot) === comparablePath(options.stateRoot)
      : options.allowExistingRelease === true)
    && current.worktree.identityHash === options.identityHash;
}

function assertExpectedOwnerArguments(options) {
  if (!UUID_PATTERN.test(options.leaseId ?? '')
    || !SHA256_PATTERN.test(options.ownerRecordHash ?? '')
    || !TASK_ID_PATTERN.test(options.taskId ?? '')
    || !ROOT_TASK_ID_PATTERN.test(options.rootTaskId ?? '')
    || (!path.isAbsolute(options.stateRoot ?? '') && options.allowExistingRelease !== true)
    || !SHA256_PATTERN.test(options.identityHash ?? '')) {
    throw failure('AI_RD_WORKTREE_LEASE_INVALID_ARGUMENT',
      '工作树租约 owner 比较参数无效');
  }
}

export function assertWorktreeLease(options = {}) {
  assertExpectedOwnerArguments(options);
  const identity = options.identity ?? resolveWorktreeIdentity(options.cwd, { verifyFilesystem: false });
  const inspection = inspectIdentity(identity);
  if (inspection.status === 'available') {
    throw failure('AI_RD_WORKTREE_LEASE_MISSING', '正式 TaskRun 的工作树租约不存在');
  }
  if (inspection.status === 'releasing') {
    throw failure('AI_RD_WORKTREE_LEASE_CONFLICT', '正式 TaskRun 的工作树租约正在释放');
  }
  if (!expectedOwner(options, inspection.lease)) {
    throw failure('AI_RD_WORKTREE_LEASE_NOT_OWNER',
      '当前 TaskRun 不是 Git 工作树租约 owner');
  }
  return { identity, lease: inspection.lease, paths: inspection.paths };
}

function historyRecord(paths, leaseId) {
  const directory = path.join(paths.historyDirectory, leaseId);
  if (!fs.existsSync(directory)) {
    return null;
  }
  const ownerFile = path.join(directory, 'owner.json');
  const releaseFile = releaseRecordPath(paths, leaseId);
  if (!fs.existsSync(ownerFile) || !fs.existsSync(releaseFile)) {
    throw failure('AI_RD_WORKTREE_LEASE_CORRUPT',
      '工作树租约 history 记录不完整: ' + leaseId);
  }
  return {
    directory,
    owner: readJsonFile(ownerFile, 'history owner'),
    release: readJsonFile(releaseFile, 'history release')
  };
}

export function inspectWorktreeLeaseHistory(options = {}) {
  const expected = { ...options, allowExistingRelease: true };
  assertExpectedOwnerArguments(expected);
  const identity = options.identity ?? resolveWorktreeIdentity(options.cwd, { verifyFilesystem: false });
  const paths = worktreeLeasePaths(identity);
  const history = historyRecord(paths, options.leaseId);
  if (!history) {
    return null;
  }
  const owner = validateOwner(history.owner, identity);
  const release = validateRelease(history.release, owner);
  if (!expectedOwner(expected, owner)) {
    throw failure('AI_RD_WORKTREE_LEASE_NOT_OWNER',
      '历史工作树租约不属于预期 TaskRun 代际');
  }
  return {
    identity,
    owner,
    release,
    historyDirectory: history.directory
  };
}

function makeReleaseRecord(options, owner) {
  if (!RELEASE_REASONS.has(options.reason)
    || typeof options.evidenceReference !== 'string'
    || options.evidenceReference.length < 1
    || options.evidenceReference.length > 500) {
    throw failure('AI_RD_WORKTREE_LEASE_INVALID_ARGUMENT',
      '释放工作树租约需要有效的 reason 和 evidenceReference');
  }
  const unsigned = {
    schemaVersion: 1,
    eventType: 'worktree-lease.released',
    leaseId: owner.leaseId,
    ownerRecordHash: owner.recordHash,
    taskId: owner.taskId,
    rootTaskId: owner.rootTaskId,
    reason: options.reason,
    evidenceReference: options.evidenceReference,
    releasedAt: new Date().toISOString(),
    releasedBy: {
      hostname: os.hostname(),
      pid: process.pid
    },
    metadata: options.metadata ?? {}
  };
  return { ...unsigned, recordHash: hash('ai-rd-os-worktree-write-lease-release-v1', unsigned) };
}

export function releaseWorktreeLease(options = {}) {
  assertExpectedOwnerArguments(options);
  const identity = options.identity ?? resolveWorktreeIdentity(options.cwd, { verifyFilesystem: false });
  const paths = worktreeLeasePaths(identity);
  const returnHistory = (history, allowDifferentEvidence = false) => {
    const owner = validateOwner(history.owner, identity);
    const release = validateRelease(history.release, owner);
    if (!expectedOwner(options, owner)) {
      throw failure('AI_RD_WORKTREE_LEASE_NOT_OWNER',
        '历史工作树租约不属于当前 TaskRun');
    }
    if (!allowDifferentEvidence
      && (release.reason !== options.reason
        || release.evidenceReference !== options.evidenceReference)) {
      throw failure('AI_RD_WORKTREE_LEASE_CONFLICT',
        '工作树租约已经以不同原因归档，不能重写释放证据');
    }
    return {
      released: false,
      idempotent: true,
      reason: 'already-released',
      owner,
      release,
      historyDirectory: history.directory
    };
  };
  const existingHistory = historyRecord(paths, options.leaseId);
  if (existingHistory) {
    return returnHistory(existingHistory, options.allowExistingRelease === true);
  }
  if (!fs.existsSync(paths.activeDirectory)) {
    throw failure('AI_RD_WORKTREE_LEASE_MISSING',
      '没有找到预期的 active 或 history 工作树租约');
  }
  if (!path.isAbsolute(options.stateRoot ?? '')) {
    throw failure('AI_RD_WORKTREE_LEASE_INVALID_ARGUMENT',
      'active 工作树租约释放必须绑定实际 stateRoot');
  }
  const inspection = inspectIdentity(identity);
  if (inspection.status === 'available') {
    const history = historyRecord(paths, options.leaseId);
    if (history) {
      return returnHistory(history, options.allowExistingRelease === true);
    }
    throw failure('AI_RD_WORKTREE_LEASE_MISSING',
      '没有找到预期的 active 或 history 工作树租约');
  }
  if (!expectedOwner(options, inspection.lease)) {
    const history = historyRecord(paths, options.leaseId);
    if (history) {
      return returnHistory(history, options.allowExistingRelease === true);
    }
    throw failure('AI_RD_WORKTREE_LEASE_NOT_OWNER',
      '当前 TaskRun 不能释放其他 owner 的工作树租约');
  }
  let release = inspection.release ?? makeReleaseRecord(options, inspection.lease);
  if (inspection.release) {
    if (release.reason !== options.reason
      || release.evidenceReference !== options.evidenceReference) {
      throw failure('AI_RD_WORKTREE_LEASE_CONFLICT',
        '工作树租约已经以不同原因进入释放阶段');
    }
  } else {
    fs.mkdirSync(paths.releaseRecordsDirectory, { recursive: true, mode: 0o700 });
    const releaseFile = releaseRecordPath(paths, inspection.lease.leaseId);
    try {
      fs.writeFileSync(releaseFile, JSON.stringify(release, null, 2) + '\n', {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600
      });
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw failure('AI_RD_WORKTREE_LEASE_IO_FAILED',
          '工作树租约释放记录写入失败: ' + error.message);
      }
      release = validateRelease(readJsonFile(releaseFile, 'release'), inspection.lease);
      if (release.reason !== options.reason
        || release.evidenceReference !== options.evidenceReference) {
        throw failure('AI_RD_WORKTREE_LEASE_CONFLICT',
          '工作树租约已经以不同原因进入释放阶段');
      }
    }
  }
  fs.mkdirSync(paths.historyDirectory, { recursive: true, mode: 0o700 });
  const historyDirectory = path.join(paths.historyDirectory, inspection.lease.leaseId);
  if (fs.existsSync(historyDirectory)) {
    const committed = returnHistory(historyRecord(paths, inspection.lease.leaseId));
    if (committed.release.recordHash !== release.recordHash) {
      throw failure('AI_RD_WORKTREE_LEASE_CORRUPT',
        '工作树租约 history 与待归档代际不一致');
    }
    return committed;
  }
  try {
    fs.renameSync(paths.activeDirectory, historyDirectory);
  } catch (error) {
    const history = historyRecord(paths, inspection.lease.leaseId);
    if (history) {
      const committed = returnHistory(history);
      if (committed.release.recordHash !== release.recordHash) {
        throw failure('AI_RD_WORKTREE_LEASE_CORRUPT',
          '并发归档的工作树租约代际不一致');
      }
      return committed;
    }
    throw failure('AI_RD_WORKTREE_LEASE_IO_FAILED',
      '工作树租约原子归档失败: ' + error.message);
  }
  return {
    released: true,
    idempotent: false,
    reason: null,
    owner: inspection.lease,
    release,
    historyDirectory
  };
}

function formalV1(task) {
  return task?.contractBinding?.metricContractVersion === 'V1.0'
    && task?.contractBinding?.statisticalDefinitionVersion === 'V1.0';
}

export function taskWorktreeLeaseRequirement(task) {
  const schemaVersion = Number(task?.schemaVersion);
  if (Number.isInteger(schemaVersion) && schemaVersion >= 6) {
    return { required: true, grandfathered: false };
  }
  if (formalV1(task) && schemaVersion <= 5) {
    return { required: false, grandfathered: true };
  }
  return { required: false, grandfathered: false };
}

function taskLeaseOptions(task, options = {}) {
  const requirement = taskWorktreeLeaseRequirement(task);
  if (!requirement.required) {
    return { requirement, options: null };
  }
  if (!options.stateRoot) {
    throw failure('AI_RD_WORKTREE_LEASE_INVALID_ARGUMENT',
      '正式 schema 6 TaskRun 的租约校验需要实际 stateRoot');
  }
  const stateRoot = canonicalDirectory(options.stateRoot, 'TaskRun state root');
  const coordination = task.coordination;
  const binding = coordination?.worktreeLease;
  if (!exactKeys(coordination, ['schemaVersion', 'mode', 'worktreeLease'])
    || coordination.schemaVersion !== 1
    || coordination.mode !== 'formal-worktree-lease'
    || !exactKeys(binding, [
      'schemaVersion',
      'leaseId',
      'ownerRecordHash',
      'stateRoot',
      'acquiredAt',
      'worktree',
      'filesystem'
    ])
    || binding.schemaVersion !== 1
    || !UUID_PATTERN.test(binding.leaseId ?? '')
    || !SHA256_PATTERN.test(binding.ownerRecordHash ?? '')
    || !path.isAbsolute(binding.stateRoot ?? '')
    || comparablePath(binding.stateRoot) !== comparablePath(stateRoot)
    || !Number.isFinite(Date.parse(binding.acquiredAt))
    || !binding.worktree
    || !SHA256_PATTERN.test(binding.worktree.identityHash ?? '')) {
    throw failure('AI_RD_WORKTREE_LEASE_CORRUPT',
      '正式 schema 6 TaskRun 缺少有效的 worktree lease binding');
  }
  return {
    requirement,
    options: {
      cwd: task.context?.context?.gitRoot,
      leaseId: binding.leaseId,
      ownerRecordHash: binding.ownerRecordHash,
      taskId: task.taskId,
      rootTaskId: task.rootTaskId,
      stateRoot,
      identityHash: binding.worktree.identityHash
    }
  };
}

export function assertTaskWorktreeLease(task, options = {}) {
  const resolved = taskLeaseOptions(task, options);
  if (!resolved.requirement.required) {
    return resolved.requirement;
  }
  return {
    ...assertWorktreeLease(resolved.options),
    required: true,
    grandfathered: false
  };
}

export function releaseTaskWorktreeLease(task, options = {}) {
  const resolved = taskLeaseOptions(task, options);
  if (!resolved.requirement.required) {
    return { ...resolved.requirement, released: false, reason: 'not-required' };
  }
  try {
    return releaseWorktreeLease({
      ...resolved.options,
      reason: options.reason,
      evidenceReference: options.evidenceReference,
      metadata: options.metadata,
      allowExistingRelease: options.allowExistingRelease
    });
  } catch (error) {
    throw error;
  }
}
