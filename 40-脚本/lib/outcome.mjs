import fs from 'node:fs';
import path from 'node:path';

const STATUSES = new Set(['completed', 'failed', 'blocked', 'cancelled']);
const KNOWLEDGE_DECISIONS = new Set(['none', 'pending', 'candidate', 'validated', 'promoted']);
const KNOWLEDGE_SCOPES = new Set(['project', 'template', 'universal']);

function assertOptionalNumber(value, name) {
  if (value === null || value === undefined) {
    return null;
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(name + ' 必须是非负数字或 unavailable');
  }
  return value;
}

function confidence(value, source = 'reported') {
  return value === null || value === undefined ? 'unavailable' : source;
}

export function createOutcomeRecord(input) {
  if (!input.taskId) {
    throw new Error('缺少 taskId');
  }
  if (!STATUSES.has(input.status)) {
    throw new Error('status 值无效');
  }
  const checksPassed = assertOptionalNumber(input.checksPassed, 'checksPassed');
  const checksTotal = assertOptionalNumber(input.checksTotal, 'checksTotal');
  if ((checksPassed === null) !== (checksTotal === null)) {
    throw new Error('checksPassed 和 checksTotal 必须同时提供或同时 unavailable');
  }
  if (checksPassed !== null && checksPassed > checksTotal) {
    throw new Error('checksPassed 不能大于 checksTotal');
  }
  const knowledgeDecision = input.knowledgeDecision ?? null;
  if (knowledgeDecision !== null && !KNOWLEDGE_DECISIONS.has(knowledgeDecision)) {
    throw new Error('knowledgeDecision 值无效');
  }
  const knowledgeScope = input.knowledgeScope ?? null;
  if (knowledgeScope !== null && !KNOWLEDGE_SCOPES.has(knowledgeScope)) {
    throw new Error('knowledgeScope 值无效');
  }
  const knowledgeNote = input.knowledgeNote ?? null;
  if (knowledgeDecision === 'pending' && !knowledgeNote) {
    throw new Error('pending 需要 knowledge-note 说明待确认内容');
  }
  if (['candidate', 'validated', 'promoted'].includes(knowledgeDecision)) {
    if (!knowledgeScope) {
      throw new Error(knowledgeDecision + ' 需要 knowledgeScope');
    }
    if (input.status !== 'completed' || checksTotal === null || checksTotal === 0 || checksPassed !== checksTotal) {
      throw new Error(knowledgeDecision + ' 需要任务完成且至少一项相关检查全部通过');
    }
  }
  if (['validated', 'promoted'].includes(knowledgeDecision) && !knowledgeNote) {
    throw new Error(knowledgeDecision + ' 需要 knowledgeNote 记录作用域证据');
  }
  const firstPass = input.firstPass ?? null;
  const reworkCount = assertOptionalNumber(input.reworkCount, 'reworkCount');
  const durationMs = assertOptionalNumber(input.durationMs, 'durationMs');
  const knowledgeFiles = assertOptionalNumber(input.knowledgeFiles, 'knowledgeFiles');
  const templateExpected = input.templateExpected ?? null;
  const templateMatched = input.templateMatched ?? null;
  const userCorrections = assertOptionalNumber(input.userCorrections, 'userCorrections');
  const metricSource = input.metricSource ?? 'reported';

  return {
    schemaVersion: 2,
    taskId: String(input.taskId),
    recordedAt: input.recordedAt ?? new Date().toISOString(),
    variant: String(input.variant ?? 'baseline'),
    cohort: {
      taskType: input.taskType ?? null,
      projectId: input.projectId ?? null,
      moduleId: input.moduleId ?? null,
      templateId: input.templateId ?? null,
      risk: input.risk ?? null,
      complexity: input.complexity ?? null
    },
    status: input.status,
    firstPass,
    reworkCount,
    checksPassed,
    checksTotal,
    durationMs,
    knowledgeFiles,
    templateExpected,
    templateMatched,
    userCorrections,
    confidence: {
      firstPass: confidence(firstPass, metricSource),
      reworkCount: confidence(reworkCount, metricSource),
      checks: confidence(checksTotal, input.checkSource ?? metricSource),
      durationMs: confidence(durationMs, input.durationSource ?? metricSource),
      knowledgeFiles: confidence(knowledgeFiles, metricSource),
      templateExpected: confidence(templateExpected, metricSource),
      templateMatched: confidence(templateMatched, metricSource),
      userCorrections: confidence(userCorrections, metricSource),
      knowledgeDecision: confidence(knowledgeDecision, input.knowledgeSource ?? metricSource)
    },
    knowledge: {
      decision: knowledgeDecision,
      scope: knowledgeScope,
      note: knowledgeNote,
      evidence: input.knowledgeEvidence ?? []
    },
    evidence: {
      taskRunPath: input.taskRunPath ?? null,
      observabilityTaskId: input.observabilityTaskId ?? null
    },
    evolution: {
      proposalId: input.proposalId ?? null
    }
  };
}

export function appendOutcome(output, record) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  let existing = null;
  if (fs.existsSync(output)) {
    existing = fs.readFileSync(output, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((item) => item.taskId === record.taskId) ?? null;
  }
  if (existing) {
    return { record: existing, appended: false };
  }
  fs.appendFileSync(output, JSON.stringify(record) + '\n', 'utf8');
  return { record, appended: true };
}
