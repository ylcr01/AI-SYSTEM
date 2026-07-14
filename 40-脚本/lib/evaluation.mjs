import fs from 'node:fs';

function ratio(numerator, denominator) {
  return denominator === 0 ? null : Number((numerator / denominator).toFixed(4));
}

function average(values) {
  const available = values.filter((value) => Number.isFinite(value));
  return available.length === 0
    ? null
    : Number((available.reduce((sum, value) => sum + value, 0) / available.length).toFixed(2));
}

export function aggregateRecords(records) {
  const completed = records.filter((record) => record.status === 'completed');
  const firstPass = records.filter((record) => typeof record.firstPass === 'boolean');
  const templateExpected = records.filter((record) => record.templateExpected);
  const checked = records.filter((record) => {
    return Number.isFinite(record.checksPassed) && Number.isFinite(record.checksTotal);
  });
  const checksPassed = checked.reduce((sum, record) => sum + record.checksPassed, 0);
  const checksTotal = checked.reduce((sum, record) => sum + record.checksTotal, 0);
  return {
    tasks: records.length,
    taskIds: records.map((record) => record.taskId),
    completionRate: ratio(completed.length, records.length),
    firstPassRate: ratio(firstPass.filter((record) => record.firstPass).length, firstPass.length),
    verificationPassRate: ratio(checksPassed, checksTotal),
    templateMatchRate: ratio(
      templateExpected.filter((record) => record.templateMatched).length,
      templateExpected.length
    ),
    averageRework: average(records.map((record) => record.reworkCount)),
    averageUserCorrections: average(records.map((record) => record.userCorrections)),
    averageDurationMs: average(records.map((record) => record.durationMs)),
    averageKnowledgeFiles: average(records.map((record) => record.knowledgeFiles)),
    availability: {
      firstPass: firstPass.length,
      checks: checked.length,
      rework: records.filter((record) => Number.isFinite(record.reworkCount)).length,
      userCorrections: records.filter((record) => Number.isFinite(record.userCorrections)).length,
      durationMs: records.filter((record) => Number.isFinite(record.durationMs)).length,
      knowledgeFiles: records.filter((record) => Number.isFinite(record.knowledgeFiles)).length
    }
  };
}

export function summarizeKnowledge(records) {
  const decisions = records.reduce((result, record) => {
    const decision = record.knowledge?.decision ?? 'unavailable';
    result[decision] = (result[decision] ?? 0) + 1;
    return result;
  }, {});
  const pending = records.filter((record) => record.knowledge?.decision === 'pending').map((record) => ({
    taskId: record.taskId,
    recordedAt: record.recordedAt,
    scope: record.knowledge.scope,
    note: record.knowledge.note
  }));
  return { decisions, pending };
}

export function readOutcomeRecords(input) {
  if (!fs.existsSync(input)) {
    return [];
  }
  return fs.readFileSync(input, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        throw new Error('第 ' + (index + 1) + ' 行不是有效 JSON: ' + error.message);
      }
    });
}

export function cohortIdentity(record) {
  const cohort = record.cohort ?? {};
  const identity = {
    taskType: cohort.taskType ?? null,
    projectId: cohort.projectId ?? null,
    moduleId: cohort.moduleId ?? null,
    templateId: cohort.templateId ?? null,
    risk: cohort.risk ?? null,
    complexity: cohort.complexity ?? null
  };
  return {
    ...identity,
    complete: Boolean(identity.taskType && identity.risk && identity.complexity)
  };
}

export function groupByCohort(records) {
  const groups = new Map();
  for (const record of records) {
    const identity = cohortIdentity(record);
    const key = JSON.stringify(identity);
    const group = groups.get(key) ?? { identity, records: [] };
    group.records.push(record);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => {
    const variants = group.records.reduce((result, record) => {
      const variant = record.variant ?? 'baseline';
      result[variant] = [...(result[variant] ?? []), record];
      return result;
    }, {});
    return {
      identity: group.identity,
      taskIds: group.records.map((record) => record.taskId),
      variants: Object.fromEntries(
        Object.entries(variants).map(([variant, values]) => [variant, aggregateRecords(values)])
      ),
      recordsByVariant: variants
    };
  });
}

export function summarizeOutcomes(records) {
  const groups = records.reduce((result, record) => {
    const variant = record.variant ?? 'baseline';
    result[variant] = [...(result[variant] ?? []), record];
    return result;
  }, {});
  return {
    records: records.length,
    variants: Object.fromEntries(
      Object.entries(groups).map(([variant, values]) => [variant, aggregateRecords(values)])
    ),
    cohorts: groupByCohort(records).map((cohort) => ({
      identity: cohort.identity,
      taskIds: cohort.taskIds,
      variants: cohort.variants
    })),
    knowledge: summarizeKnowledge(records)
  };
}
