import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './lib/args.mjs';
import {
  alphaLiteBudgetForTier,
  loadAlphaLitePolicy
} from './lib/alpha-lite-policy.mjs';
import {
  adjustTimeBudget,
  createRootTask,
  freezeExecutableBaseline,
  readRootTask,
  recordAcceptance,
  recordDelivery,
  recordExclusion,
  recordPostDeliveryChange,
  recordResidualRisk,
  recordScopeChange
} from './lib/root-task.mjs';
import {
  decideRequest,
  listRequests,
  readRequest,
  receiveRequest
} from './lib/request-intake.mjs';
import {
  activateMetricContractV1,
  activateServiceScope,
  publishServiceScope,
  readServiceScopes
} from './lib/service-scope.mjs';
import { buildMetricReport } from './lib/metric-report.mjs';
import {
  confirmTask,
  finishTask,
  gateTask,
  recoverWorktreeLease,
  showTask,
  showWorktreeLease,
  startTask
} from './lib/task-run.mjs';

const args = parseArgs(process.argv.slice(2));
const command = args._[0];
const ALPHA_LITE_POLICY_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '10-注册表',
  'alpha-lite-policy.json'
);

function optionalString(name) {
  const value = args[name];
  if (value === undefined || value === true || value === '') {
    return null;
  }
  return String(value);
}

function optionalBoolean(name) {
  const value = optionalString(name);
  if (value === null) {
    return null;
  }
  if (!['true', 'false'].includes(value)) {
    throw new Error('--' + name + ' 只能是 true 或 false');
  }
  return value === 'true';
}

function optionalNumber(name) {
  const value = optionalString(name);
  if (value === null) {
    return null;
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error('--' + name + ' 必须是非负数字');
  }
  return number;
}

function required(name) {
  const value = optionalString(name);
  if (value === null) {
    throw new Error('缺少参数 --' + name);
  }
  return value;
}

function alphaLiteBaselineOptions() {
  const workflowTier = optionalString('workflow-tier');
  if (workflowTier === null) {
    return null;
  }
  const acceptanceCriteriaSource = required('acceptance-criteria-source');
  const policy = loadAlphaLitePolicy(ALPHA_LITE_POLICY_PATH);
  const budgetMs = alphaLiteBudgetForTier(workflowTier, policy);
  const explicitBudget = optionalNumber('budget-ms');
  const explicitSource = optionalString('budget-source');
  const explicitEvidence = optionalString('evidence-ref');
  if ((explicitBudget !== null && explicitBudget !== budgetMs)
    || (explicitSource !== null && explicitSource !== policy.budgetAuthority.source)
    || (explicitEvidence !== null
      && explicitEvidence !== policy.budgetAuthority.evidenceReference)) {
    throw new Error('Alpha-Lite 预算参数与当前预授权策略不一致');
  }
  return {
    budgetMs,
    budgetSource: policy.budgetAuthority.source,
    evidenceReference: policy.budgetAuthority.evidenceReference,
    alphaLite: {
      schemaVersion: 1,
      workflowTier,
      policyId: policy.policyId,
      acceptanceCriteriaSource,
      changeKind: optionalString('change-kind'),
      checkProfile: workflowTier === 'T1'
        ? 'fast'
        : workflowTier === 'T2' ? 'standard' : 'full',
      reasonCodes: (optionalString('classification-reasons') ?? 'preauthorized-policy-tier')
        .split(',').map((item) => item.trim()).filter(Boolean)
    }
  };
}

const FORBIDDEN_EVIDENCE_KEYS = new Set([
  'accesstoken',
  'apikey',
  'authorization',
  'clientsecret',
  'connectionstring',
  'cookie',
  'password',
  'passwd',
  'privatekey',
  'rawlog',
  'refreshtoken',
  'secret',
  'secretkey',
  'stderr',
  'stdout',
  'token'
]);

function assertSafeEvidenceValue(value, key = '') {
  const normalizedKey = key.replaceAll(/[^a-z0-9]/gi, '').toLowerCase();
  if (FORBIDDEN_EVIDENCE_KEYS.has(normalizedKey)) {
    throw new Error('knowledge evidence 禁止保存原始凭据或日志字段: ' + key);
  }
  if (typeof value === 'string') {
    const forbidden = [
      /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
      /authorization\s*[:=]\s*bearer\s+\S+/i,
      /cookie\s*[:=]\s*\S+/i,
      /(?:password|passwd|token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/i,
      /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i
    ];
    if (forbidden.some((pattern) => pattern.test(value))) {
      throw new Error('knowledge evidence 含有疑似凭据或私钥正文');
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertSafeEvidenceValue(item);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value)) {
      assertSafeEvidenceValue(childValue, childKey);
    }
  }
}

function optionalJsonArrayFile(name) {
  const value = optionalString(name);
  if (value === null) {
    return [];
  }
  const filePath = path.resolve(value);
  const stat = fs.statSync(filePath);
  if (stat.size > 64 * 1024) {
    throw new Error('--' + name + ' 文件不能超过 64 KiB');
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!Array.isArray(parsed)) {
    throw new Error('--' + name + ' 必须包含 JSON 数组');
  }
  if (parsed.length > 100 || parsed.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw new Error('--' + name + ' 最多包含 100 个 JSON 对象');
  }
  assertSafeEvidenceValue(parsed);
  return parsed;
}

function requiredJsonObjectFile(name) {
  const value = required(name);
  const filePath = path.resolve(value);
  const stat = fs.statSync(filePath);
  if (stat.size > 64 * 1024) {
    throw new Error('--' + name + ' 文件不能超过 64 KiB');
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--' + name + ' 必须包含 JSON 对象');
  }
  return parsed;
}

function printHelp() {
  console.log(`用法:
  node ./40-脚本/task-lifecycle.mjs start --root-task-id <id> --cwd <path> --intent <summary> [--scope-registry <path>] [--system-area <area>] [--authority-change read-only|amendment] [--proposal-id <evo-id>]
  node ./40-脚本/task-lifecycle.mjs legacy-start --compatibility-reason bootstrap|historical-import|state-repair|test --cwd <path> --intent <summary>
  node ./40-脚本/task-lifecycle.mjs lease-show --cwd <path>
  node ./40-脚本/task-lifecycle.mjs lease-recover --cwd <path> --task-id <id> --root-task-id <id> --expected-lease-id <uuid> --expected-record-hash <sha256> --evidence-ref <ref> --confirm-recovery true [--owner-inactive-confirmed true]
  node ./40-脚本/task-lifecycle.mjs root-create --intent <summary> --source-ref <ref> --content-hash <sha256>
  node ./40-脚本/task-lifecycle.mjs root-show --root-task-id <id>
  node ./40-脚本/task-lifecycle.mjs baseline-freeze --root-task-id <id> --scope-hash <sha256> --acceptance-hash <sha256> --budget-ms <integer> --budget-source user-agreed|cohort-baseline --evidence-ref <ref>
  node ./40-脚本/task-lifecycle.mjs baseline-freeze --root-task-id <id> --scope-hash <sha256> --acceptance-hash <sha256> --workflow-tier T1|T2|T3 --acceptance-criteria-source user_defined|ai_extracted|human_confirmed [--change-kind <kind>]
  node ./40-脚本/task-lifecycle.mjs scope-change --root-task-id <id> --scope-hash <sha256> --change-kind non-material|material --evidence-ref <ref> [--successor-root-task-id <id>]
  node ./40-脚本/task-lifecycle.mjs budget-adjust --root-task-id <id> --budget-ms <integer> --confirmation-ref <ref>
  node ./40-脚本/task-lifecycle.mjs risk-record --root-task-id <id> --risk-hash <sha256> --risk-status none|within-preauthorized|user-accepted|unresolved --evidence-ref <ref> [--acceptance-ref <ref>]
  node ./40-脚本/task-lifecycle.mjs post-delivery-change --root-task-id <id> --classification substantive-rework|new-scope|independent-external-failure --reason-code <code> --evidence-ref <ref>
  node ./40-脚本/task-lifecycle.mjs exclude --root-task-id <id> --reason-code user-withdrawal|duplicate-misclick|independent-external-blocker --evidence-ref <ref> --confirmation-ref <ref> --unrelated-to-system-outcome true
  node ./40-脚本/task-lifecycle.mjs deliver --task-id <id> --evidence-ref <ref>
  node ./40-脚本/task-lifecycle.mjs accept --root-task-id <id> --decision passed|rejected --evidence-ref <ref> [--criteria-hash <sha256> --criteria-decision passed|failed --criteria-evidence-ref <ref> --task-scope-version <integer> --residual-risk-event-id <id> --no-unauthorized-side-effects true|false --no-business-ambiguity true|false]
  node ./40-脚本/task-lifecycle.mjs scope-publish --scope-file <json> [--scope-registry <path>]
  node ./40-脚本/task-lifecycle.mjs scope-activate --scope-version <version> --task-id <id> --decision-context-hash <hash> [--scope-registry <path>]
  node ./40-脚本/task-lifecycle.mjs metrics-activate --task-id <id> --decision-context-hash <hash> [--scope-registry <path>]
  node ./40-脚本/task-lifecycle.mjs metrics-report [--state-root <path>] [--scope-registry <path>] [--received-from <iso>] [--received-before <iso>]
  node ./40-脚本/task-lifecycle.mjs scope-show [--scope-registry <path>]
  node ./40-脚本/task-lifecycle.mjs request-receive --intent <summary> --source-ref <ref> --content-hash <sha256>
  node ./40-脚本/task-lifecycle.mjs request-decide --request-id <id> --decision accepted|rejected --scope-decision in-scope|out-of-scope|requires-review --evidence-ref <ref>
  node ./40-脚本/task-lifecycle.mjs request-show --request-id <id>
  node ./40-脚本/task-lifecycle.mjs request-list
  node ./40-脚本/task-lifecycle.mjs gate --task-id <id> --gate-file <json>
  node ./40-脚本/task-lifecycle.mjs confirm --task-id <id> --decision-context-hash <hash> --decision approve|reject
  node ./40-脚本/task-lifecycle.mjs finish --task-id <id> --status <status> [--execute-checks --check-profile fast|standard|full|release]
  node ./40-脚本/task-lifecycle.mjs show --task-id <id>

变更决策门禁:
  gate 根据通用信号生成 proceed|confirm|blocked 决策。
  confirm 只能确认当前 decisionContextHash，上下文变化后原确认失效。

RootTask 过渡约束:
  root-create 默认建立 legacy/unavailable 记录；显式 V1.0 必须成对绑定已受控激活的指标契约和统计口径。
  request-receive 自动绑定接收时有效的服务范围与指标版本，既有 RootTask 不回填。
  正式 start 只启动已经 accepted/in-scope 且冻结有效基线的 V1.0 RootTask。
  legacy-start 只用于启动迁移、修复和测试，不得作为普通任务入口，也不进入正式 V1.0 指标。

finish 参数:
  --execute-checks  # 正式 V1.0 completed 必须使用，并同时显式提供 --check-profile
  --check-profile fast|standard|full|release
  --checks-file <run-checks-json>  # 仅用于 none/pending 或失败任务记录
  --turn-id <observability-turn-id>
  --first-pass true|false
  --rework <count>
  --user-corrections <count>
  --human-interventions <count>
  --failure-reason <short-redacted-reason>
  --knowledge-decision none|pending|candidate|validated|promoted
  --knowledge-scope project|template|universal
  --knowledge-evidence-file <json-array>
  --knowledge-note <note>

强知识决策门禁:
  candidate/validated/promoted 必须使用 --execute-checks，且 project/template 身份已登记。
  validated/promoted 的 evidence 数组至少包含一个 {"kind":"task-run","taskId":"task-..."} 先前任务。
  promoted 还要求 start 时绑定已真实晋升的 proposalId；universal 证据规则未定义，当前失败关闭。`);
}

try {
  let result;
  if (command === 'scope-publish') {
    result = publishServiceScope({
      registryFile: optionalString('scope-registry'),
      contract: requiredJsonObjectFile('scope-file')
    });
  } else if (command === 'scope-activate') {
    result = activateServiceScope({
      registryFile: optionalString('scope-registry'),
      version: required('scope-version'),
      stateRoot: optionalString('state-root'),
      taskId: required('task-id'),
      decisionContextHash: required('decision-context-hash')
    });
  } else if (command === 'metrics-activate') {
    result = activateMetricContractV1({
      registryFile: optionalString('scope-registry'),
      stateRoot: optionalString('state-root'),
      taskId: required('task-id'),
      decisionContextHash: required('decision-context-hash')
    });
  } else if (command === 'metrics-report') {
    result = buildMetricReport({
      stateRoot: optionalString('state-root'),
      serviceScopeRegistry: optionalString('scope-registry'),
      receivedFrom: optionalString('received-from'),
      receivedBefore: optionalString('received-before')
    });
  } else if (command === 'scope-show') {
    result = readServiceScopes({ registryFile: optionalString('scope-registry') });
  } else if (command === 'request-receive') {
    result = receiveRequest({
      stateRoot: optionalString('state-root'),
      serviceScopeRegistry: optionalString('scope-registry'),
      requestId: optionalString('request-id'),
      rootTaskId: optionalString('root-task-id'),
      summary: required('intent'),
      sourceReference: required('source-ref'),
      contentHash: required('content-hash')
    });
  } else if (command === 'request-decide') {
    result = decideRequest({
      stateRoot: optionalString('state-root'),
      serviceScopeRegistry: optionalString('scope-registry'),
      requestId: required('request-id'),
      decision: required('decision'),
      scopeDecision: required('scope-decision'),
      scopeRuleId: optionalString('scope-rule-id'),
      evidenceReference: required('evidence-ref')
    });
  } else if (command === 'request-show') {
    result = readRequest({
      stateRoot: optionalString('state-root'),
      requestId: required('request-id')
    });
  } else if (command === 'request-list') {
    result = listRequests({ stateRoot: optionalString('state-root') });
  } else if (command === 'root-create') {
    result = createRootTask({
      stateRoot: optionalString('state-root'),
      rootTaskId: optionalString('root-task-id'),
      summary: required('intent'),
      sourceReference: required('source-ref'),
      contentHash: required('content-hash'),
      metricContractVersion: optionalString('metric-contract-version'),
      statisticalDefinitionVersion: optionalString('statistical-definition-version'),
      serviceScopeVersion: optionalString('service-scope-version'),
      serviceScopeRegistry: optionalString('scope-registry')
    });
  } else if (command === 'root-show') {
    result = readRootTask({
      stateRoot: optionalString('state-root'),
      rootTaskId: required('root-task-id')
    });
  } else if (command === 'baseline-freeze') {
    const alphaLite = alphaLiteBaselineOptions();
    result = freezeExecutableBaseline({
      stateRoot: optionalString('state-root'),
      rootTaskId: required('root-task-id'),
      scopeHash: required('scope-hash'),
      acceptanceCriteriaHash: required('acceptance-hash'),
      budgetMs: alphaLite?.budgetMs ?? optionalNumber('budget-ms'),
      budgetSource: alphaLite?.budgetSource ?? required('budget-source'),
      evidenceReference: alphaLite?.evidenceReference ?? required('evidence-ref'),
      alphaLite: alphaLite?.alphaLite ?? null
    });
  } else if (command === 'scope-change') {
    result = recordScopeChange({
      stateRoot: optionalString('state-root'),
      rootTaskId: required('root-task-id'),
      scopeHash: required('scope-hash'),
      changeKind: required('change-kind'),
      successorRootTaskId: optionalString('successor-root-task-id'),
      evidenceReference: required('evidence-ref')
    });
  } else if (command === 'budget-adjust') {
    result = adjustTimeBudget({
      stateRoot: optionalString('state-root'),
      rootTaskId: required('root-task-id'),
      budgetMs: optionalNumber('budget-ms'),
      confirmationReference: required('confirmation-ref')
    });
  } else if (command === 'risk-record') {
    result = recordResidualRisk({
      stateRoot: optionalString('state-root'),
      rootTaskId: required('root-task-id'),
      riskHash: required('risk-hash'),
      status: required('risk-status'),
      evidenceReference: required('evidence-ref'),
      acceptanceReference: optionalString('acceptance-ref')
    });
  } else if (command === 'post-delivery-change') {
    result = recordPostDeliveryChange({
      stateRoot: optionalString('state-root'),
      rootTaskId: required('root-task-id'),
      classification: required('classification'),
      reasonCode: required('reason-code'),
      evidenceReference: required('evidence-ref')
    });
  } else if (command === 'exclude') {
    result = recordExclusion({
      stateRoot: optionalString('state-root'),
      rootTaskId: required('root-task-id'),
      reasonCode: required('reason-code'),
      evidenceReference: required('evidence-ref'),
      confirmationReference: required('confirmation-ref'),
      unrelatedToSystemOutcome: optionalBoolean('unrelated-to-system-outcome')
    });
  } else if (command === 'deliver') {
    result = recordDelivery({
      stateRoot: optionalString('state-root'),
      taskId: required('task-id'),
      evidenceReference: required('evidence-ref')
    });
  } else if (command === 'accept') {
    result = recordAcceptance({
      stateRoot: optionalString('state-root'),
      rootTaskId: required('root-task-id'),
      decision: required('decision'),
      evidenceReference: required('evidence-ref'),
      criteriaHash: optionalString('criteria-hash'),
      criteriaDecision: optionalString('criteria-decision'),
      criteriaEvidenceReference: optionalString('criteria-evidence-ref'),
      scopeVersion: optionalNumber('task-scope-version'),
      residualRiskEventId: optionalString('residual-risk-event-id'),
      noUnauthorizedSideEffects: optionalBoolean('no-unauthorized-side-effects'),
      noBusinessAmbiguity: optionalBoolean('no-business-ambiguity')
    });
  } else if (command === 'lease-show') {
    result = showWorktreeLease({ cwd: required('cwd') });
  } else if (command === 'lease-recover') {
    result = recoverWorktreeLease({
      cwd: required('cwd'),
      taskId: required('task-id'),
      rootTaskId: required('root-task-id'),
      expectedLeaseId: required('expected-lease-id'),
      expectedRecordHash: required('expected-record-hash'),
      evidenceReference: required('evidence-ref'),
      confirmed: optionalBoolean('confirm-recovery'),
      ownerInactiveConfirmed: optionalBoolean('owner-inactive-confirmed')
    });
  } else if (command === 'start' || command === 'legacy-start') {
    result = startTask({
      cwd: args.cwd,
      intent: optionalString('intent') ?? '',
      project: optionalString('project'),
      template: optionalString('template'),
      cross: Boolean(args.cross),
      taskId: optionalString('task-id'),
      rootTaskId: optionalString('root-task-id'),
      serviceScopeRegistry: optionalString('scope-registry'),
      compatibilityReason: command === 'legacy-start'
        ? required('compatibility-reason')
        : null,
      taskType: optionalString('task-type'),
      variant: optionalString('variant') ?? 'baseline',
      risk: optionalString('risk'),
      complexity: optionalString('complexity'),
      proposalId: optionalString('proposal-id'),
      systemArea: optionalString('system-area'),
      authorityChange: optionalString('authority-change'),
      stateRoot: optionalString('state-root')
    });
  } else if (command === 'gate') {
    result = gateTask({
      taskId: required('task-id'),
      stateRoot: optionalString('state-root'),
      gate: requiredJsonObjectFile('gate-file')
    });
  } else if (command === 'confirm') {
    result = confirmTask({
      taskId: required('task-id'),
      stateRoot: optionalString('state-root'),
      decisionContextHash: required('decision-context-hash'),
      decision: required('decision'),
      note: optionalString('note')
    });
  } else if (command === 'finish') {
    result = finishTask({
      taskId: required('task-id'),
      status: required('status'),
      stateRoot: optionalString('state-root'),
      outcomes: optionalString('outcomes'),
      executeChecks: Boolean(args['execute-checks']),
      checkProfile: optionalString('check-profile'),
      checksFile: optionalString('checks-file'),
      checkTimeout: optionalNumber('check-timeout'),
      turnId: optionalString('turn-id'),
      firstPass: optionalBoolean('first-pass'),
      reworkCount: optionalNumber('rework'),
      userCorrections: optionalNumber('user-corrections'),
      humanInterventionCount: optionalNumber('human-interventions'),
      failureReason: optionalString('failure-reason'),
      knowledgeDecision: optionalString('knowledge-decision'),
      knowledgeScope: optionalString('knowledge-scope'),
      knowledgeEvidence: optionalJsonArrayFile('knowledge-evidence-file'),
      knowledgeNote: optionalString('knowledge-note')
    });
  } else if (command === 'show') {
    result = showTask({
      taskId: required('task-id'),
      stateRoot: optionalString('state-root')
    });
  } else {
    printHelp();
    process.exitCode = command ? 1 : 0;
  }
  if (result) {
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error('任务生命周期失败: ' + error.message);
  process.exitCode = 1;
}
