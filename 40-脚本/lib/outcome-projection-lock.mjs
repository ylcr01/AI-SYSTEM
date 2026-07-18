import path from 'node:path';
import { createGenerationLockManager } from './generation-lock.mjs';
import { SYSTEM_ROOT } from './registry.mjs';

const OUTCOME_PROJECTION_ID = 'global';

const manager = createGenerationLockManager({
  label: 'Outcome 投影变更',
  directoryName: 'outcome-projection-locks',
  lockKind: 'outcome-projection-mutation',
  idKey: 'outcomeProjectionId',
  idPattern: /^global$/,
  ownerSchemaVersion: 1,
  hashContext: 'outcome-projection-lock-owner-v1\0',
  defaultTimeoutMs: 60000,
  maximumTimeoutMs: 60000
});

function resolveStateRoot(value) {
  return path.resolve(value ?? path.join(SYSTEM_ROOT, '80-运行状态'));
}

export function outcomeProjectionLockPath(options = {}) {
  return manager.lockPath(resolveStateRoot(options.stateRoot), OUTCOME_PROJECTION_ID);
}

export function acquireOutcomeProjectionLock(options = {}) {
  return manager.acquire({
    stateRoot: resolveStateRoot(options.stateRoot),
    outcomeProjectionId: OUTCOME_PROJECTION_ID,
    timeoutMs: options.timeoutMs
  });
}

export function assertOutcomeProjectionLock(lock, options = {}) {
  return manager.assert(lock, {
    stateRoot: resolveStateRoot(options.stateRoot ?? lock?.stateRoot),
    outcomeProjectionId: OUTCOME_PROJECTION_ID
  });
}

export function releaseOutcomeProjectionLock(lock) {
  return manager.release(lock);
}
