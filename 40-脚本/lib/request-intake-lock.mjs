import path from 'node:path';
import { createGenerationLockManager } from './generation-lock.mjs';
import { SYSTEM_ROOT } from './registry.mjs';

const REQUEST_INTAKE_ID = 'global';

const manager = createGenerationLockManager({
  label: 'Request 入池变更',
  directoryName: 'request-intake-locks',
  lockKind: 'request-intake-mutation',
  idKey: 'requestIntakeId',
  idPattern: /^global$/,
  ownerSchemaVersion: 1,
  hashContext: 'request-intake-lock-owner-v1\0',
  defaultTimeoutMs: 60000,
  maximumTimeoutMs: 60000
});

function resolveStateRoot(value) {
  return path.resolve(value ?? path.join(SYSTEM_ROOT, '80-运行状态'));
}

export function requestIntakeLockPath(options = {}) {
  return manager.lockPath(resolveStateRoot(options.stateRoot), REQUEST_INTAKE_ID);
}

export function acquireRequestIntakeLock(options = {}) {
  return manager.acquire({
    stateRoot: resolveStateRoot(options.stateRoot),
    requestIntakeId: REQUEST_INTAKE_ID,
    timeoutMs: options.timeoutMs
  });
}

export function assertRequestIntakeLock(lock, options = {}) {
  return manager.assert(lock, {
    stateRoot: resolveStateRoot(options.stateRoot ?? lock?.stateRoot),
    requestIntakeId: REQUEST_INTAKE_ID
  });
}

export function releaseRequestIntakeLock(lock) {
  return manager.release(lock);
}
