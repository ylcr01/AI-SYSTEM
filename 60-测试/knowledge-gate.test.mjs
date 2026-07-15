import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertKnowledgeDecisionGate, assertTaskId } from '../40-脚本/lib/knowledge-gate.mjs';

function fixture() {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-knowledge-gate-'));
  const projectRoot = path.join(stateRoot, 'project');
  const templateRoot = path.join(stateRoot, 'template');
  fs.mkdirSync(projectRoot);
  fs.mkdirSync(templateRoot);
  const registry = {
    localPaths: {
      'project.fixture': projectRoot,
      'template.fixture': templateRoot
    },
    projects: {
      projects: [{
        id: 'project-fixture',
        enabled: true,
        localPathKey: 'project.fixture'
      }]
    },
    templates: {
      templates: [{
        id: 'template-fixture',
        enabled: true,
        localPathKey: 'template.fixture'
      }]
    }
  };
  const checks = {
    mode: 'execute',
    status: 'passed',
    ok: true,
    results: [{ name: 'test', status: 0, error: null }]
  };
  const summary = { passed: 1, total: 1, confidence: 'actual' };
  const task = {
    taskId: 'task-current',
    status: 'running',
    variant: 'candidate-a',
    classification: { taskType: { value: 'server' } },
    evolution: { proposalId: null },
    context: {
      context: {
        kind: 'project-module',
        project: { id: 'project-fixture', path: projectRoot },
        template: { id: 'template-fixture', path: templateRoot }
      }
    }
  };
  return { stateRoot, projectRoot, templateRoot, registry, checks, summary, task };
}

function options(value, overrides = {}) {
  return {
    task: value.task,
    status: 'completed',
    decision: 'candidate',
    scope: 'project',
    stateRoot: value.stateRoot,
    checks: value.checks,
    checkSummary: value.summary,
    checkProvenance: 'internal-execution',
    evidence: [],
    registry: value.registry,
    ...overrides
  };
}

function writePrior(value, taskId = 'task-prior', overrides = {}) {
  const prior = {
    ...value.task,
    taskId,
    status: 'completed',
    execution: {
      checks: value.checks,
      checkProvenance: 'internal-execution',
      checkSummary: value.summary
    },
    knowledge: { decision: 'candidate', scope: 'project' },
    ...overrides
  };
  const taskRoot = path.join(value.stateRoot, 'task-runs');
  fs.mkdirSync(taskRoot, { recursive: true });
  fs.writeFileSync(path.join(taskRoot, taskId + '.json'), JSON.stringify(prior));
  return prior;
}

test('candidate requires a registered identity and internally executed all-green checks', () => {
  const value = fixture();
  assert.doesNotThrow(() => assertKnowledgeDecisionGate(options(value)));
  assert.throws(
    () => assertKnowledgeDecisionGate(options(value, { checkProvenance: 'external-file' })),
    /不能使用外部 checks-file/
  );
  assert.throws(
    () => assertKnowledgeDecisionGate(options(value, {
      task: {
        ...value.task,
        context: { context: { kind: 'transient' } }
      }
    })),
    /已核验的项目或模板身份/
  );
  assert.throws(
    () => assertKnowledgeDecisionGate(options(value, { scope: 'universal' })),
    /失败关闭/
  );
});

test('validated requires a prior completed TaskRun in the same registered cohort', () => {
  const value = fixture();
  assert.throws(
    () => assertKnowledgeDecisionGate(options(value, { decision: 'validated' })),
    /至少需要一个先前 TaskRun/
  );
  writePrior(value);
  const evidence = [{ kind: 'task-run', taskId: 'task-prior' }];
  assert.doesNotThrow(() => assertKnowledgeDecisionGate(options(value, {
    decision: 'validated',
    evidence
  })));

  writePrior(value, 'task-wrong-cohort', {
    classification: { taskType: { value: 'web' } }
  });
  assert.throws(() => assertKnowledgeDecisionGate(options(value, {
    decision: 'validated',
    evidence: [{ kind: 'task-run', taskId: 'task-wrong-cohort' }]
  })), /相同 project\/taskType cohort/);

  writePrior(value, 'task-external', {
    execution: {
      checks: value.checks,
      checkProvenance: 'external-file',
      checkSummary: value.summary
    }
  });
  assert.throws(() => assertKnowledgeDecisionGate(options(value, {
    decision: 'validated',
    evidence: [{ kind: 'task-run', taskId: 'task-external' }]
  })), /不能使用外部 checks-file/);
});

test('promoted requires a matching promoted proposal, activation checks, and registered root', () => {
  const value = fixture();
  writePrior(value);
  const proposalId = 'evo-promoted-fixture';
  const proposal = {
    proposalId,
    status: 'promoted',
    target: { scope: 'project' },
    candidate: { variant: 'candidate-a' },
    decision: { verdict: 'promote' },
    activation: {
      repositoryRoot: value.projectRoot,
      promotionCommit: 'a'.repeat(40),
      checks: {
        processStatus: 0,
        ok: true,
        results: [{ status: 0, error: null }]
      }
    }
  };
  const proposalRoot = path.join(value.stateRoot, 'evolution', 'proposals');
  fs.mkdirSync(proposalRoot, { recursive: true });
  fs.writeFileSync(path.join(proposalRoot, proposalId + '.json'), JSON.stringify(proposal));
  value.task.evolution.proposalId = proposalId;
  const promotedOptions = options(value, {
    decision: 'promoted',
    evidence: [{ kind: 'task-run', taskId: 'task-prior' }]
  });
  assert.doesNotThrow(() => assertKnowledgeDecisionGate(promotedOptions));

  proposal.activation.repositoryRoot = value.templateRoot;
  fs.writeFileSync(path.join(proposalRoot, proposalId + '.json'), JSON.stringify(proposal));
  assert.throws(
    () => assertKnowledgeDecisionGate(promotedOptions),
    /晋升仓库与注册表作用域根目录不一致/
  );
});

test('TaskRun identifiers cannot escape the state root', () => {
  assert.equal(assertTaskId('task-safe_1.0'), 'task-safe_1.0');
  assert.throws(() => assertTaskId('../task-escape'), /格式无效/);
});
