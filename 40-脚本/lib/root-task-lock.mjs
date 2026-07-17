import { createGenerationLockManager } from './generation-lock.mjs';

const ROOT_TASK_ID_PATTERN = /^root-[a-z0-9][a-z0-9._-]{0,127}$/i;

const manager = createGenerationLockManager({
  label: 'RootTask',
  directoryName: 'root-task-locks',
  lockKind: 'root-task-mutation',
  idKey: 'rootTaskId',
  idPattern: ROOT_TASK_ID_PATTERN,
  ownerSchemaVersion: 1,
  hashContext: 'ai-rd-os-root-task-lock-owner-v1\0',
  defaultTimeoutMs: 60000,
  maximumTimeoutMs: 60000
});

export function rootTaskLockPath(stateRoot, rootTaskId) {
  return manager.lockPath(stateRoot, rootTaskId);
}

export function acquireRootTaskLock(options = {}) {
  return manager.acquire(options);
}

export function assertRootTaskLock(lock, options = {}) {
  return manager.assert(lock, options);
}

export function releaseRootTaskLock(lock) {
  return manager.release(lock);
}
