import fs from 'node:fs';
import path from 'node:path';

const POLICY_SCHEMA_VERSION = 1;
const POLICY_ID = 'alpha-lite-v1';
const POLICY_MODE = 'alpha';
const BUDGET_TIERS = ['T1', 'T2', 'T3'];
const TIERS = new Set(['T0', 'T0R', ...BUDGET_TIERS]);
const WRITE_TIERS = new Set(BUDGET_TIERS);
const CHANGE_KINDS = new Set([
  'documentation',
  'localized-maintenance',
  'bug-fix',
  'feature',
  'infrastructure'
]);
const T1_CHANGE_KINDS = new Set(['documentation', 'localized-maintenance']);
const HIGH_RISK_SIGNALS = new Set([
  'auth-or-authorization',
  'build-infrastructure',
  'compatibility',
  'concurrent-write-unisolated',
  'cross-repository',
  'data-migration',
  'dependency-change',
  'destructive-git',
  'external-system-write',
  'full-verification-requested',
  'irreversible-action',
  'major-risk-uncovered',
  'privacy',
  'production-environment',
  'public-api',
  'release-requested',
  'security-policy',
  'sensitive-data'
]);
const REQUIRED_WRITE_FACTS = [
  'changeKind',
  'scopeClear',
  'riskKnown',
  'reversible',
  'externalSideEffects',
  'checksCanCover'
];

function assertObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(name + ' 必须是对象');
  }
  return value;
}

function assertBoolean(value, name) {
  if (typeof value !== 'boolean') {
    throw new Error(name + ' 必须是布尔值');
  }
  return value;
}

function optionalBoolean(value, name) {
  if (value === undefined || value === null) {
    return null;
  }
  return assertBoolean(value, name);
}

function optionalNonNegativeInteger(value, name) {
  if (value === undefined || value === null) {
    return null;
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(name + ' 必须是非负整数');
  }
  return value;
}

function stableReasonCodes(value) {
  return [...new Set(value)].sort();
}

function normalizePolicy(value) {
  const policy = assertObject(value, 'Alpha-Lite 策略');
  if (policy.schemaVersion !== POLICY_SCHEMA_VERSION) {
    throw new Error('Alpha-Lite 策略 schemaVersion 必须为 1');
  }
  if (policy.policyId !== POLICY_ID) {
    throw new Error('Alpha-Lite 策略 policyId 无效');
  }
  if (policy.mode !== POLICY_MODE) {
    throw new Error('Alpha-Lite 策略 mode 无效');
  }

  const budgets = assertObject(policy.budgetsMs, 'Alpha-Lite 策略 budgetsMs');
  const budgetTiers = Object.keys(budgets).sort();
  if (JSON.stringify(budgetTiers) !== JSON.stringify([...BUDGET_TIERS].sort())) {
    throw new Error('Alpha-Lite 策略 budgetsMs 包含未知或缺失档位');
  }
  const budgetsMs = Object.fromEntries(BUDGET_TIERS.map((tier) => {
    const budgetMs = budgets[tier];
    if (!Number.isInteger(budgetMs) || budgetMs <= 0) {
      throw new Error('Alpha-Lite 策略 ' + tier + ' 预算必须是正整数');
    }
    return [tier, budgetMs];
  }));

  const authority = assertObject(policy.budgetAuthority, 'Alpha-Lite 策略 budgetAuthority');
  if (authority.source !== 'user-agreed') {
    throw new Error('Alpha-Lite 策略 budgetAuthority.source 无效');
  }
  if (authority.evidenceReference !== 'user:alpha-lite-plan-approved-2026-07-19') {
    throw new Error('Alpha-Lite 策略 budgetAuthority.evidenceReference 无效');
  }

  return {
    schemaVersion: POLICY_SCHEMA_VERSION,
    policyId: POLICY_ID,
    mode: POLICY_MODE,
    budgetsMs,
    budgetAuthority: {
      source: authority.source,
      evidenceReference: authority.evidenceReference
    }
  };
}

function normalizeHighRiskSignals(value) {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error('highRiskSignals 必须是数组');
  }
  return stableReasonCodes(value.map((signal, index) => {
    if (typeof signal !== 'string' || !HIGH_RISK_SIGNALS.has(signal)) {
      throw new Error('highRiskSignals[' + index + '] 值无效');
    }
    return signal;
  }));
}

function normalizeInput(value) {
  const input = assertObject(value, 'Alpha-Lite 分类输入');
  const writeTask = assertBoolean(input.writeTask, 'writeTask');
  const changeKind = input.changeKind ?? null;
  if (changeKind !== null && !CHANGE_KINDS.has(changeKind)) {
    throw new Error('changeKind 值无效');
  }
  return {
    writeTask,
    repositoryFactsRequired: optionalBoolean(
      input.repositoryFactsRequired,
      'repositoryFactsRequired'
    ),
    changeKind,
    scopeClear: optionalBoolean(input.scopeClear, 'scopeClear'),
    riskKnown: optionalBoolean(input.riskKnown, 'riskKnown'),
    lowRisk: optionalBoolean(input.lowRisk, 'lowRisk'),
    reversible: optionalBoolean(input.reversible, 'reversible'),
    externalSideEffects: optionalBoolean(input.externalSideEffects, 'externalSideEffects'),
    checksCanCover: optionalBoolean(input.checksCanCover, 'checksCanCover'),
    estimatedFiles: optionalNonNegativeInteger(input.estimatedFiles, 'estimatedFiles'),
    estimatedDiffLines: optionalNonNegativeInteger(
      input.estimatedDiffLines,
      'estimatedDiffLines'
    ),
    highRiskSignals: normalizeHighRiskSignals(input.highRiskSignals)
  };
}

function resultForTier(tier, policy, options = {}) {
  const writeTask = WRITE_TIERS.has(tier);
  return {
    schemaVersion: 1,
    tier,
    writeTask,
    checkProfile: options.checkProfile ?? (
      tier === 'T1'
        ? 'fast'
        : tier === 'T2'
          ? 'standard'
          : tier === 'T3'
            ? 'full'
            : null
    ),
    budgetMs: alphaLiteBudgetForTier(tier, policy),
    budgetSource: writeTask ? policy.budgetAuthority.source : null,
    budgetEvidenceReference: writeTask
      ? policy.budgetAuthority.evidenceReference
      : null,
    requiresConfirmation: options.requiresConfirmation ?? false,
    reasonCodes: stableReasonCodes(options.reasonCodes ?? []),
    confidence: options.confidence ?? 'derived'
  };
}

function missingWriteFacts(input) {
  const missing = REQUIRED_WRITE_FACTS
    .filter((name) => input[name] === null)
    .map((name) => 'missing-' + name.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase()));
  if (T1_CHANGE_KINDS.has(input.changeKind)) {
    if (input.lowRisk === null) {
      missing.push('missing-low-risk');
    }
    if (input.estimatedFiles === null) {
      missing.push('missing-estimated-files');
    }
    if (input.estimatedDiffLines === null) {
      missing.push('missing-estimated-diff-lines');
    }
  }
  return missing;
}

export function loadAlphaLitePolicy(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new Error('Alpha-Lite 策略文件路径必须是非空字符串');
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.resolve(filePath), 'utf8'));
  } catch (error) {
    throw new Error('Alpha-Lite 策略配置加载失败: ' + error.message);
  }
  return normalizePolicy(parsed);
}

export function alphaLiteBudgetForTier(tier, policy) {
  if (typeof tier !== 'string' || !TIERS.has(tier)) {
    throw new Error('未知 Alpha-Lite 档位: ' + String(tier));
  }
  const normalizedPolicy = normalizePolicy(policy);
  return WRITE_TIERS.has(tier) ? normalizedPolicy.budgetsMs[tier] : null;
}

export function classifyAlphaLiteTask(value, policy) {
  const normalizedPolicy = normalizePolicy(policy);
  const input = normalizeInput(value);

  if (!input.writeTask) {
    if (input.repositoryFactsRequired === false) {
      return resultForTier('T0', normalizedPolicy, { reasonCodes: ['general-answer'] });
    }
    return resultForTier('T0R', normalizedPolicy, {
      reasonCodes: [input.repositoryFactsRequired === true
        ? 'repository-read'
        : 'repository-dependency-unknown'],
      confidence: input.repositoryFactsRequired === true ? 'derived' : 'unavailable'
    });
  }

  const highRiskSignals = [...input.highRiskSignals];
  if (input.reversible === false) {
    highRiskSignals.push('irreversible-action');
  }
  if (input.externalSideEffects === true) {
    highRiskSignals.push('external-system-write');
  }
  if (input.checksCanCover === false) {
    highRiskSignals.push('major-risk-uncovered');
  }
  if (highRiskSignals.length > 0) {
    const reasonCodes = stableReasonCodes(highRiskSignals);
    return resultForTier('T3', normalizedPolicy, {
      checkProfile: reasonCodes.includes('release-requested') ? 'release' : 'full',
      requiresConfirmation: true,
      reasonCodes
    });
  }

  const missingFacts = missingWriteFacts(input);
  if (missingFacts.length > 0 || input.scopeClear === false || input.riskKnown === false) {
    return resultForTier('T3', normalizedPolicy, {
      requiresConfirmation: true,
      reasonCodes: [
        'insufficient-write-facts',
        ...missingFacts,
        ...(input.scopeClear === false ? ['scope-unclear'] : []),
        ...(input.riskKnown === false ? ['risk-unknown'] : [])
      ],
      confidence: 'unavailable'
    });
  }

  if (T1_CHANGE_KINDS.has(input.changeKind)
    && input.lowRisk === true
    && input.estimatedFiles <= 5
    && input.estimatedDiffLines <= 150) {
    return resultForTier('T1', normalizedPolicy, { reasonCodes: ['bounded-local-change'] });
  }

  const reasonCodes = ['standard-write-task'];
  if (input.estimatedFiles !== null && input.estimatedFiles > 5) {
    reasonCodes.push('t1-file-limit-exceeded');
  }
  if (input.estimatedDiffLines !== null && input.estimatedDiffLines > 150) {
    reasonCodes.push('t1-diff-limit-exceeded');
  }
  return resultForTier('T2', normalizedPolicy, { reasonCodes });
}
