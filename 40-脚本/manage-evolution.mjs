import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './lib/args.mjs';
import { loadAlphaLitePolicy } from './lib/alpha-lite-policy.mjs';
import { decideAlphaLiteEvolutionAction } from './lib/alpha-lite-governance.mjs';
import {
  createProposal,
  evaluateProposal,
  listProposals,
  promoteProposal,
  rebuildEvolutionReports,
  rejectProposal,
  rollbackProposal,
  showProposal
} from './lib/evolution.mjs';

const args = parseArgs(process.argv.slice(2));
const command = args._[0];
const alphaLitePolicy = loadAlphaLitePolicy(path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '10-注册表',
  'alpha-lite-policy.json'
));

function optionalString(name) {
  const value = args[name];
  if (value === undefined || value === true || value === '') {
    return null;
  }
  return String(value);
}

function required(name) {
  const value = optionalString(name);
  if (value === null) {
    throw new Error('缺少参数 --' + name);
  }
  return value;
}

function alphaLiteEvolutionDecision(action, options = {}) {
  const compatibilityReason = optionalString('compatibility-reason');
  const decision = decideAlphaLiteEvolutionAction({
    mode: alphaLitePolicy.mode,
    action,
    evidenceClass: compatibilityReason === 'test' ? 'mechanical-test' : 'formal-effect',
    mechanicalFixture: compatibilityReason === 'test',
    promotionAuthorized: options.promotionAuthorized === true,
    targetWasPromoted: options.targetWasPromoted === true
  });
  if (!decision.allowed && options.deferDenied !== true) {
    throw new Error('Alpha-Lite 演化策略拒绝该动作: ' + decision.reasonCodes.join(', '));
  }
  return decision;
}

function withGovernance(result, decision) {
  return { ...result, alphaLiteGovernance: decision };
}

function printHelp() {
  console.log(`用法:
  node ./40-脚本/manage-evolution.mjs propose --target-type <type> --scope <scope> --target-files <files> --problem <text> --hypothesis <text> --risk <risk> --rollback-plan <text>
  node ./40-脚本/manage-evolution.mjs evaluate --proposal-id <id> --candidate-variant <variant>
  node ./40-脚本/manage-evolution.mjs promote --proposal-id <id>
  node ./40-脚本/manage-evolution.mjs reject --proposal-id <id> --reason <text>
  node ./40-脚本/manage-evolution.mjs rollback --proposal-id <id> --confirm
  node ./40-脚本/manage-evolution.mjs report
  node ./40-脚本/manage-evolution.mjs list
  node ./40-脚本/manage-evolution.mjs show --proposal-id <id>

propose 可选参数:
  --evidence-task-ids <task-1,task-2>
  --expected-metrics <metric-1,metric-2>
  --candidate-ref <git-ref-or-patch>
  --candidate-variant <variant>
  --evaluation-plan <text>

机械回归专用：propose/evaluate/promote/rollback 必须同时显式传 --compatibility-reason test，
且 stateRoot 与 repository 必须位于同一系统临时 disposable fixture；该证据不会被当作正式效果 cohort。`);
}

try {
  let result;
  if (command === 'propose') {
    const governance = alphaLiteEvolutionDecision('collect');
    result = withGovernance(createProposal({
      stateRoot: optionalString('state-root'),
      cwd: optionalString('cwd'),
      proposalId: optionalString('proposal-id'),
      targetType: required('target-type'),
      scope: required('scope'),
      targetFiles: required('target-files'),
      problem: required('problem'),
      hypothesis: required('hypothesis'),
      evidenceTaskIds: optionalString('evidence-task-ids'),
      candidateRef: optionalString('candidate-ref'),
      candidateVariant: optionalString('candidate-variant'),
      expectedMetrics: optionalString('expected-metrics'),
      risk: required('risk'),
      evaluationPlan: optionalString('evaluation-plan'),
      rollbackPlan: required('rollback-plan'),
      compatibilityReason: optionalString('compatibility-reason'),
      reportRoot: optionalString('report-root')
    }), governance);
  } else if (command === 'list') {
    result = listProposals({ stateRoot: optionalString('state-root') });
  } else if (command === 'evaluate') {
    const governance = alphaLiteEvolutionDecision('evaluate');
    result = withGovernance(evaluateProposal({
      stateRoot: optionalString('state-root'),
      proposalId: required('proposal-id'),
      input: optionalString('input'),
      baselineVariant: optionalString('baseline-variant') ?? 'baseline',
      candidateVariant: required('candidate-variant'),
      minimumSamples: optionalString('min-samples'),
      compatibilityReason: optionalString('compatibility-reason'),
      experimentId: optionalString('experiment-id'),
      reportRoot: optionalString('report-root')
    }), governance);
  } else if (command === 'promote') {
    const proposal = showProposal({
      stateRoot: optionalString('state-root'),
      proposalId: required('proposal-id')
    }).proposal;
    const existingWillFailClosed = proposal.status !== 'accepted'
      || proposal.decision?.verdict !== 'promote'
      || proposal.risk === 'high'
      || (proposal.evidencePolicy?.evidenceClass === 'mechanical-test'
        && optionalString('compatibility-reason') !== 'test');
    const governance = alphaLiteEvolutionDecision('promote', {
      promotionAuthorized: Boolean(args.confirm && args['confirm-repository']),
      deferDenied: existingWillFailClosed
    });
    result = withGovernance(promoteProposal({
      stateRoot: optionalString('state-root'),
      proposalId: required('proposal-id'),
      candidateRef: optionalString('candidate-ref'),
      repositoryRoot: optionalString('repository-root'),
      confirmRepository: Boolean(args['confirm-repository']),
      confirm: Boolean(args.confirm),
      compatibilityReason: optionalString('compatibility-reason'),
      checkTimeout: optionalString('check-timeout'),
      reportRoot: optionalString('report-root')
    }), governance);
  } else if (command === 'reject') {
    const governance = alphaLiteEvolutionDecision('reject');
    result = withGovernance(rejectProposal({
      stateRoot: optionalString('state-root'),
      proposalId: required('proposal-id'),
      reason: required('reason'),
      reportRoot: optionalString('report-root')
    }), governance);
  } else if (command === 'rollback') {
    const proposal = showProposal({
      stateRoot: optionalString('state-root'),
      proposalId: required('proposal-id')
    }).proposal;
    const governance = alphaLiteEvolutionDecision('rollback', {
      targetWasPromoted: proposal.status === 'promoted'
    });
    result = withGovernance(rollbackProposal({
      stateRoot: optionalString('state-root'),
      proposalId: required('proposal-id'),
      repositoryRoot: optionalString('repository-root'),
      confirmRepository: Boolean(args['confirm-repository']),
      confirm: Boolean(args.confirm),
      compatibilityReason: optionalString('compatibility-reason'),
      reason: optionalString('reason'),
      checkTimeout: optionalString('check-timeout'),
      reportRoot: optionalString('report-root')
    }), governance);
  } else if (command === 'report') {
    result = rebuildEvolutionReports({
      stateRoot: optionalString('state-root'),
      reportRoot: optionalString('report-root')
    });
  } else if (command === 'show') {
    result = showProposal({
      stateRoot: optionalString('state-root'),
      proposalId: required('proposal-id')
    });
  } else {
    printHelp();
    process.exitCode = command ? 1 : 0;
  }
  if (result) {
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error('演化管理失败: ' + error.message);
  process.exitCode = 1;
}
