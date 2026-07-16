import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SYSTEM_ROOT } from './registry.mjs';

export const AUTHORITY_BASELINE = Object.freeze({
  id: 'ai-software-engineering-os-v1-authoritative-baseline',
  documentIdentity: 'AI 软件工程操作系统唯一权威目标与原则基线',
  version: 'V1.0',
  status: 'confirmed-frozen',
  relativePath: '70-文档/10-架构/40-AI软件工程操作系统V1.0权威基线.md'
});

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

export function authorityBaselineSnapshot(gitRoot = SYSTEM_ROOT) {
  if (!gitRoot || canonicalPath(gitRoot) !== canonicalPath(SYSTEM_ROOT)) {
    return null;
  }
  const filePath = authorityBaselinePath();
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error('权威基线不存在: ' + filePath);
  }
  return {
    id: AUTHORITY_BASELINE.id,
    documentIdentity: AUTHORITY_BASELINE.documentIdentity,
    version: AUTHORITY_BASELINE.version,
    status: AUTHORITY_BASELINE.status,
    path: filePath,
    relativePath: AUTHORITY_BASELINE.relativePath,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'),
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
  if (targets.some((target) => isAuthorityBaselinePath(target.absolutePath ?? target))) {
    throw new Error('自动演化不得把 V1.0 权威基线作为 target');
  }
}
