const TIERS = new Set(['T0', 'T0R', 'T1', 'T2', 'T3']);
const PHASES = new Set(['iteration', 'final']);
const PROFILES = new Set([null, 'fast', 'standard', 'full', 'release']);
const PROFILE_RANK = new Map([[null, 0], ['fast', 1], ['standard', 2], ['full', 3], ['release', 4]]);
const CONFIDENCE_LEVELS = new Set(['actual', 'derived', 'unavailable']);
const FAST_CHANGE_KINDS = new Set(['documentation', 'static-metadata']);
const HIGH_RISK_SIGNALS = new Set([
  'authentication',
  'authorization',
  'permission',
  'security',
  'secret',
  'privacy',
  'sensitive-data',
  'database-migration',
  'data-migration',
  'destructive-operation',
  'public-api',
  'compatibility',
  'shared-infrastructure',
  'dependency',
  'build-configuration',
  'ci-infrastructure',
  'cross-repository-contract',
  'production-side-effect',
  'external-side-effect',
  'authority-baseline',
  'automatic-execution-rule'
]);

function assertBoolean(value, name) {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new Error(name + ' 必须是 boolean');
  }
  return value === true;
}

function normalizeStringArray(value, name) {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(name + ' 必须是数组');
  }
  return value.map((item) => {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new Error(name + ' 只能包含非空字符串');
    }
    return item.trim();
  });
}

function normalizeRiskSignals(value) {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error('riskSignals 必须是数组');
  }
  return value.map((item) => {
    const code = typeof item === 'string' ? item : item?.code;
    if (typeof code !== 'string' || code.trim() === '') {
      throw new Error('riskSignals 只能包含非空字符串或带 code 的对象');
    }
    return code.trim();
  });
}

function hasSharedFiles(value) {
  if (value === undefined || value === false) {
    return false;
  }
  if (value === true) {
    return true;
  }
  return normalizeStringArray(value, 'sharedFiles').length > 0;
}

function defaultProfile(tier, changeKinds, releaseRequested) {
  if (releaseRequested) {
    return 'release';
  }
  if (tier === 'T0' || tier === 'T0R') {
    return null;
  }
  if (tier === 'T1') {
    return changeKinds.length > 0 && changeKinds.every((kind) => FAST_CHANGE_KINDS.has(kind))
      ? 'fast'
      : 'standard';
  }
  return tier === 'T2' ? 'standard' : 'full';
}

function sortedUnique(values) {
  return [...new Set(values)].sort();
}

function sameActualInternalCheck(input, previousCheck) {
  return previousCheck !== null
    && typeof previousCheck === 'object'
    && previousCheck.provenance === 'internal'
    && previousCheck.confidence === 'actual'
    && typeof input.taskId === 'string'
    && input.taskId !== ''
    && previousCheck.taskId === input.taskId
    && typeof input.snapshotHash === 'string'
    && input.snapshotHash !== ''
    && previousCheck.snapshotHash === input.snapshotHash
    && typeof input.planHash === 'string'
    && input.planHash !== ''
    && previousCheck.planHash === input.planHash;
}

export function selectAlphaLiteCheckPolicy(input = {}) {
  if (!TIERS.has(input.tier)) {
    throw new Error('tier 必须是 T0、T0R、T1、T2 或 T3');
  }
  if (!PHASES.has(input.phase)) {
    throw new Error('phase 必须是 iteration 或 final');
  }

  const changeKinds = normalizeStringArray(input.changeKinds, 'changeKinds');
  const riskSignals = normalizeRiskSignals(input.riskSignals);
  const releaseRequested = assertBoolean(input.releaseRequested, 'releaseRequested');
  const unknownImpacts = assertBoolean(input.unknownImpacts, 'unknownImpacts');
  const requiredChecksMissing = assertBoolean(input.requiredChecksMissing, 'requiredChecksMissing');
  const sharedPrerequisitesChanged = assertBoolean(
    input.sharedPrerequisitesChanged,
    'sharedPrerequisitesChanged'
  );
  const requestedProfile = defaultProfile(input.tier, changeKinds, releaseRequested);
  const nonDowngradableReasonCodes = [];

  for (const signal of riskSignals) {
    nonDowngradableReasonCodes.push(
      HIGH_RISK_SIGNALS.has(signal) ? signal : 'unrecognized-risk-signal'
    );
  }
  if (unknownImpacts) {
    nonDowngradableReasonCodes.push('unknown-impacts');
  }
  if (hasSharedFiles(input.sharedFiles)) {
    nonDowngradableReasonCodes.push('shared-files');
  }
  if (requiredChecksMissing) {
    nonDowngradableReasonCodes.push('required-checks-missing');
  }
  if (input.tier === 'T3') {
    nonDowngradableReasonCodes.push('tier-t3');
  }
  if (releaseRequested) {
    nonDowngradableReasonCodes.push('release-requested');
  }

  const normalizedNonDowngradableReasons = sortedUnique(nonDowngradableReasonCodes);
  const requiresFull = normalizedNonDowngradableReasons.some((code) => {
    return code !== 'tier-t3' && code !== 'release-requested';
  });
  const effectiveProfile = releaseRequested
    ? 'release'
    : requiresFull && !['full', 'release'].includes(requestedProfile)
      ? 'full'
      : requestedProfile;
  const escalationReasonCodes = effectiveProfile !== requestedProfile
    ? normalizedNonDowngradableReasons.filter((code) => code !== 'tier-t3' && code !== 'release-requested')
    : [];

  const previousCheck = input.previousCheck ?? null;
  const sameCheck = sameActualInternalCheck(input, previousCheck);
  const duplicateFinal = input.phase === 'final'
    && sameCheck
    && previousCheck.phase === 'final';
  const rerunFailedOnly = sameCheck
    && previousCheck.status === 'failed'
    && Array.isArray(previousCheck.failedCheckNames)
    && previousCheck.failedCheckNames.length > 0
    && !sharedPrerequisitesChanged;

  const decision = {
    schemaVersion: 1,
    phase: input.phase,
    requestedProfile,
    effectiveProfile,
    duplicateFinal,
    rerunFailedOnly,
    escalationReasonCodes,
    nonDowngradableReasonCodes: normalizedNonDowngradableReasons,
    confidence: duplicateFinal ? 'actual' : effectiveProfile === null ? 'unavailable' : 'derived'
  };
  return assertAlphaLiteCheckPolicy(decision);
}

export function assertAlphaLiteCheckPolicy(decision) {
  if (decision === null || typeof decision !== 'object' || Array.isArray(decision)) {
    throw new Error('Alpha-Lite 检查策略决策必须是对象');
  }
  if (decision.schemaVersion !== 1) {
    throw new Error('Alpha-Lite 检查策略 schemaVersion 必须是 1');
  }
  if (!PHASES.has(decision.phase)) {
    throw new Error('Alpha-Lite 检查策略 phase 无效');
  }
  if (!PROFILES.has(decision.requestedProfile) || !PROFILES.has(decision.effectiveProfile)) {
    throw new Error('Alpha-Lite 检查策略 profile 无效');
  }
  if (PROFILE_RANK.get(decision.effectiveProfile) < PROFILE_RANK.get(decision.requestedProfile)) {
    throw new Error('Alpha-Lite 检查策略不得降低请求 profile');
  }
  if (typeof decision.duplicateFinal !== 'boolean' || typeof decision.rerunFailedOnly !== 'boolean') {
    throw new Error('Alpha-Lite 检查策略重复执行字段必须是 boolean');
  }
  for (const name of ['escalationReasonCodes', 'nonDowngradableReasonCodes']) {
    const values = normalizeStringArray(decision[name], name);
    if (values.join('\n') !== sortedUnique(values).join('\n')) {
      throw new Error(name + ' 必须稳定排序且去重');
    }
  }
  if (!CONFIDENCE_LEVELS.has(decision.confidence)) {
    throw new Error('Alpha-Lite 检查策略 confidence 无效');
  }
  if (decision.duplicateFinal && decision.confidence !== 'actual') {
    throw new Error('duplicateFinal 只能来自 actual 证据');
  }
  if (decision.duplicateFinal && decision.phase !== 'final') {
    throw new Error('duplicateFinal 只能用于 final 阶段');
  }
  return decision;
}
