const CONTEXT_KINDS = new Map([
  ['root-agents', { rank: 400, reasonCode: 'root-agents-required' }],
  ['project-rule', { rank: 700, reasonCode: 'project-local-rule' }],
  ['project-fact', { rank: 800, reasonCode: 'direct-project-fact', requiresRelevance: true }],
  ['direct-code', { rank: 900, reasonCode: 'direct-code-fact' }],
  ['direct-config', { rank: 900, reasonCode: 'direct-config-fact' }],
  ['direct-test', { rank: 900, reasonCode: 'direct-test-fact' }],
  ['template-rule', { rank: 200, reasonCode: 'relevant-template-rule', requiresRelevance: true }],
  ['template-fact', { rank: 300, reasonCode: 'relevant-template-fact', requiresRelevance: true }],
  ['skill', { rank: 600, reasonCode: 'matched-skill' }],
  ['online-document', { cold: true }],
  ['knowledge', { cold: true }],
  ['governance-history', { cold: true }],
  ['registered-project', { cold: true }],
  ['registered-template', { cold: true }]
]);

const KNOWLEDGE_OPERATIONS = new Set([
  'curate',
  'promote',
  'archive',
  'deduplicate',
  'index-maintenance'
]);
const CONFIDENCE_LEVELS = new Set(['actual', 'derived', 'unavailable']);
const MODES = new Set(['alpha', 'normal']);
const EVOLUTION_ACTIONS = new Set(['collect', 'evaluate', 'promote', 'reject', 'rollback']);
const EVIDENCE_CLASSES = new Set(['formal-effect', 'mechanical-test', 'unavailable']);
const FINGERPRINT_FIELDS = ['target', 'cwd', 'gitHead', 'scopeHash', 'ruleIdentityHash'];

function normalizedCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object') {
    throw new TypeError('上下文候选必须是对象');
  }
  const kind = String(candidate.kind ?? '').trim();
  const reference = String(candidate.reference ?? '').trim();
  if (!kind || !reference) {
    throw new TypeError('上下文候选必须包含 kind 和 reference');
  }
  if (kind === 'skill' && !String(candidate.skillId ?? '').trim()) {
    throw new TypeError('Skill 候选必须包含 skillId');
  }
  const updatedAt = Date.parse(candidate.updatedAt ?? '');
  const skillId = kind === 'skill' ? String(candidate.skillId).trim() : null;
  const defaultIdentity = skillId ? 'skill:' + skillId : reference;
  return {
    kind,
    reference,
    identity: String(candidate.identity ?? '').trim() || defaultIdentity,
    matched: candidate.matched === true,
    relevant: candidate.relevant === true,
    skillId,
    skillCategory: String(candidate.skillCategory ?? ''),
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0
  };
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareCandidates(left, right) {
  const rankDifference = right.policy.rank - left.policy.rank;
  if (rankDifference !== 0) {
    return rankDifference;
  }
  const freshnessDifference = right.updatedAt - left.updatedAt;
  if (freshnessDifference !== 0) {
    return freshnessDifference;
  }
  return compareText(left.kind, right.kind) || compareText(left.reference, right.reference);
}

function compareRows(left, right) {
  return compareText(left.kind, right.kind)
    || compareText(left.reference, right.reference)
    || compareText(left.reasonCode, right.reasonCode);
}

function uniqueRows(rows) {
  const seen = new Set();
  return rows.filter((row) => {
    const key = row.kind + '\0' + row.reference + '\0' + row.reasonCode;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  }).sort(compareRows);
}

function refreshRequired(current, previous) {
  if (!previous || typeof previous !== 'object') {
    return true;
  }
  return FINGERPRINT_FIELDS.some((field) => {
    return String(current?.[field] ?? '') !== String(previous[field] ?? '');
  });
}

export function selectAlphaLiteContext(input = {}) {
  const knowledgeOperation = String(input.knowledgeOperation ?? 'none');
  const candidates = Array.isArray(input.candidates)
    ? input.candidates.map(normalizedCandidate)
    : [];
  const eligible = [];
  const excluded = [];

  for (const candidate of candidates) {
    const policy = CONTEXT_KINDS.get(candidate.kind);
    if (!policy) {
      excluded.push({ ...candidate, reasonCode: 'unsupported-context-kind' });
      continue;
    }
    if (policy.cold) {
      excluded.push({ ...candidate, reasonCode: 'cold-path-not-loaded' });
      continue;
    }
    if (policy.requiresRelevance && !candidate.relevant) {
      excluded.push({ ...candidate, reasonCode: 'not-directly-relevant' });
      continue;
    }
    if (candidate.kind === 'skill' && !candidate.matched) {
      excluded.push({ ...candidate, reasonCode: 'skill-not-matched' });
      continue;
    }
    if (candidate.kind === 'skill'
      && candidate.skillCategory === 'knowledge-governance'
      && !KNOWLEDGE_OPERATIONS.has(knowledgeOperation)) {
      excluded.push({ ...candidate, reasonCode: 'knowledge-governance-not-execution' });
      continue;
    }
    eligible.push({ ...candidate, policy });
  }

  const winners = new Map();
  for (const candidate of eligible.sort(compareCandidates)) {
    const existing = winners.get(candidate.identity);
    if (!existing) {
      winners.set(candidate.identity, candidate);
      continue;
    }
    const reasonCode = existing.policy.rank > candidate.policy.rank
      ? 'superseded-by-more-specific'
      : existing.updatedAt > candidate.updatedAt
        ? 'superseded-by-newer'
        : 'duplicate-context';
    excluded.push({ ...candidate, reasonCode });
  }

  const selected = [...winners.values()];
  const include = uniqueRows(selected.map((candidate) => ({
    kind: candidate.kind,
    reference: candidate.reference,
    reasonCode: candidate.kind === 'skill'
      && candidate.skillCategory === 'knowledge-governance'
      ? 'knowledge-governance-operation'
      : candidate.policy.reasonCode
  })));
  const exclude = uniqueRows(excluded.map((candidate) => ({
    kind: candidate.kind,
    reference: candidate.reference,
    reasonCode: candidate.reasonCode
  })));
  const selectedSkills = [...new Set(selected
    .filter((candidate) => candidate.kind === 'skill')
    .map((candidate) => candidate.skillId))].sort();
  const explicitConfidence = String(input.confidence ?? '');

  return {
    schemaVersion: 1,
    include,
    exclude,
    selectedSkills,
    requiresRefresh: refreshRequired(input.currentFingerprint, input.previousFingerprint),
    confidence: CONFIDENCE_LEVELS.has(explicitConfidence)
      ? explicitConfidence
      : candidates.length > 0 ? 'derived' : 'unavailable'
  };
}

function assertChoice(value, allowed, label) {
  if (!allowed.has(value)) {
    throw new TypeError(label + ' 无效: ' + value);
  }
}

export function decideAlphaLiteEvolutionAction(input = {}) {
  const mode = String(input.mode ?? 'alpha');
  const action = String(input.action ?? 'collect');
  const evidenceClass = String(input.evidenceClass ?? 'unavailable');
  assertChoice(mode, MODES, 'mode');
  assertChoice(action, EVOLUTION_ACTIONS, 'action');
  assertChoice(evidenceClass, EVIDENCE_CLASSES, 'evidenceClass');

  const reasonCodes = [];
  let allowed = true;
  if (evidenceClass === 'mechanical-test') {
    reasonCodes.push('mechanical-test-isolated');
    if (input.mechanicalFixture !== true && action !== 'reject') {
      allowed = false;
      reasonCodes.push('mechanical-fixture-required');
    } else if (input.mechanicalFixture !== true) {
      reasonCodes.push('mechanical-rejection-preserved');
    }
  } else if (evidenceClass === 'unavailable') {
    reasonCodes.push('evidence-unavailable');
  }

  if (action === 'collect') {
    reasonCodes.push('candidate-collection-allowed');
  } else if (action === 'evaluate') {
    reasonCodes.push('descriptive-evaluation-only');
  } else if (action === 'promote') {
    if (mode === 'alpha' && evidenceClass !== 'mechanical-test') {
      allowed = false;
      reasonCodes.push('alpha-formal-promotion-frozen', 'independent-unfreeze-required');
    } else if (mode === 'alpha') {
      reasonCodes.push('mechanical-fixture-promotion-only');
    } else if (input.promotionAuthorized !== true) {
      allowed = false;
      reasonCodes.push('existing-promotion-authority-required');
    } else {
      reasonCodes.push('existing-promotion-authority-preserved');
    }
  } else if (action === 'reject') {
    reasonCodes.push('reject-mechanism-preserved');
  } else if (input.targetWasPromoted !== true) {
    allowed = false;
    reasonCodes.push('rollback-requires-promoted-target');
  } else {
    reasonCodes.push('rollback-mechanism-preserved');
  }

  return {
    schemaVersion: 1,
    mode,
    action,
    allowed,
    reasonCodes: [...new Set(reasonCodes)],
    evidenceClass,
    requiresUserConfirmation: evidenceClass !== 'mechanical-test'
      && (action === 'promote' || (action === 'rollback' && allowed))
  };
}
