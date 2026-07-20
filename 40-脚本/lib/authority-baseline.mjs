import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SYSTEM_ROOT } from './registry.mjs';

export const AUTHORITY_BASELINE_REGISTRY = Object.freeze({
  'V1.0': Object.freeze({
    id: 'ai-software-engineering-os-v1-authoritative-baseline',
    documentIdentity: 'AI 软件工程操作系统唯一权威目标与原则基线',
    version: 'V1.0',
    status: 'confirmed-frozen',
    relativePath: '70-文档/10-架构/40-AI软件工程操作系统V1.0权威基线.md'
  }),
  'V1.1': Object.freeze({
    id: 'ai-rd-os-v1.1-lightweight-baseline',
    documentIdentity: 'AI 研发操作系统 V1.1 轻量权威基线',
    version: 'V1.1',
    status: 'active',
    relativePath: '70-文档/10-架构/50-AI研发操作系统V1.1轻量权威基线.md'
  })
});
export const AUTHORITY_BASELINE = AUTHORITY_BASELINE_REGISTRY['V1.1'];

const SYSTEM_AREAS = new Set([
  'architecture',
  'lifecycle',
  'metrics',
  'evolution',
  'governance'
]);
const AUTHORITY_CHANGE_MODES = new Set(['read-only', 'amendment']);

function canonicalPath(value) {
  const resolved = path.resolve(value);
  const canonical = fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved;
  return canonical.replaceAll('\\', '/').toLowerCase();
}

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function isKnownAuthorityBaselineVersion(version) {
  return Object.hasOwn(AUTHORITY_BASELINE_REGISTRY, version);
}

export function authorityRegistryPath() {
  return fileURLToPath(import.meta.url);
}

export function authorityBaselinePath() {
  return path.resolve(SYSTEM_ROOT, AUTHORITY_BASELINE.relativePath);
}

export function isAuthorityBaselinePath(value, base = SYSTEM_ROOT) {
  if (!value || typeof value !== 'string') {
    return false;
  }
  return canonicalPath(path.isAbsolute(value) ? value : path.resolve(base, value))
    === canonicalPath(authorityBaselinePath());
}

export function isAuthorityProtectionPath(value, base = SYSTEM_ROOT, anchor = null) {
  if (!value || typeof value !== 'string') {
    return false;
  }
  const protectedPaths = anchor
    ? [anchor.baseline?.path, anchor.registry?.path]
    : [authorityBaselinePath(), authorityRegistryPath()];
  const candidate = canonicalPath(path.isAbsolute(value) ? value : path.resolve(base, value));
  return protectedPaths.some((filePath) => typeof filePath === 'string'
    && candidate === canonicalPath(filePath));
}

export function authorityBaselineSnapshot(gitRoot = SYSTEM_ROOT) {
  if (!gitRoot || canonicalPath(gitRoot) !== canonicalPath(SYSTEM_ROOT)) {
    return null;
  }
  const filePath = authorityBaselinePath();
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error('权威基线不存在: ' + filePath);
  }
  const registryPath = authorityRegistryPath();
  const sha = sha256(filePath);
  return {
    id: AUTHORITY_BASELINE.id,
    documentIdentity: AUTHORITY_BASELINE.documentIdentity,
    version: AUTHORITY_BASELINE.version,
    status: AUTHORITY_BASELINE.status,
    path: filePath,
    relativePath: AUTHORITY_BASELINE.relativePath,
    sha256: sha,
    protectionAnchor: {
      schemaVersion: 1,
      baseline: { path: filePath, sha256: sha },
      registry: { path: registryPath, sha256: sha256(registryPath) }
    },
    confidence: 'actual'
  };
}

export function resolveAuthorityBaseline(options = {}) {
  const systemArea = options.systemArea ?? null;
  const changeMode = options.authorityChange ?? 'read-only';
  if (systemArea === null) {
    if (options.authorityChange) {
      throw new Error('--authority-change 必须与 --system-area 一起使用');
    }
    return null;
  }
  if (!SYSTEM_AREAS.has(systemArea)) {
    throw new Error('--system-area 值无效');
  }
  if (!AUTHORITY_CHANGE_MODES.has(changeMode)) {
    throw new Error('--authority-change 值无效');
  }
  if (!options.gitRoot || canonicalPath(options.gitRoot) !== canonicalPath(SYSTEM_ROOT)) {
    throw new Error('--system-area 只适用于 AI 研发操作系统自身任务');
  }
  const snapshot = authorityBaselineSnapshot();
  return {
    ...snapshot,
    systemArea,
    changeMode
  };
}

export function assertEvolutionTargetsAllowed(targets) {
  if (targets.some((target) => isAuthorityProtectionPath(target.absolutePath ?? target))) {
    throw new Error('自动演化不得把当前权威基线作为目标，也不得修改权威注册');
  }
}
