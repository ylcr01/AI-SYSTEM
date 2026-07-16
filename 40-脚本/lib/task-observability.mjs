import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const TOKEN_FIELDS = [
  'input_tokens',
  'cached_input_tokens',
  'output_tokens',
  'reasoning_output_tokens',
  'total_tokens'
];

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function asText(value) {
  if (typeof value === 'string') {
    return value;
  }
  if (value === undefined || value === null) {
    return '';
  }
  if (Array.isArray(value)) {
    return value.map(asText).filter(Boolean).join('\n');
  }
  if (typeof value === 'object' && typeof value.text === 'string') {
    return value.text;
  }
  return JSON.stringify(value);
}

function timestampOf(row) {
  return row.timestamp
    ?? row.payload?.started_at
    ?? row.payload?.completed_at
    ?? null;
}

function normalizeTimestamp(value, fallback = null) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const milliseconds = value < 100000000000 ? value * 1000 : value;
    return new Date(milliseconds).toISOString();
  }
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  return fallback;
}

function millisecondsBetween(start, end) {
  if (!start || !end) {
    return null;
  }
  const value = Date.parse(end) - Date.parse(start);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function contentStats(value) {
  const text = asText(value);
  return {
    bytes: Buffer.byteLength(text, 'utf8'),
    sha256: hash(text),
    estimatedTokens: Math.ceil(Buffer.byteLength(text, 'utf8') / 4),
    estimationMethod: 'utf8_bytes_div_4_v1'
  };
}

function emptyUsage() {
  return Object.fromEntries(TOKEN_FIELDS.map((field) => [field, 0]));
}

function normalizedUsage(value) {
  const usage = emptyUsage();
  for (const field of TOKEN_FIELDS) {
    const number = Number(value?.[field]);
    usage[field] = Number.isFinite(number) && number >= 0 ? number : 0;
  }
  return usage;
}

function usageDelta(start, end) {
  if (!end) {
    return null;
  }
  const baseline = normalizedUsage(start);
  const final = normalizedUsage(end);
  return Object.fromEntries(TOKEN_FIELDS.map((field) => [
    field,
    Math.max(0, final[field] - baseline[field])
  ]));
}

function unique(values) {
  return [...new Set(values)];
}

function extractToolOperations(input) {
  return unique([...input.matchAll(/(?<![\w.])tools\.([A-Za-z0-9_$]+)\s*\(/g)].map((match) => match[1]));
}

function isReadLikeTool(input, operations) {
  if (operations.some((name) => ['read_mcp_resource', 'view_image', 'open', 'find'].includes(name))) {
    return true;
  }
  return /\b(?:Get-Content|Select-String|readFile(?:Sync)?|read_mcp_resource|view_image|rg\b|type\s+|more\s+)\b/i.test(input);
}

function isValidationTool(input) {
  return /(?:node\s+--test|npm\s+(?:run\s+)?(?:test|check|lint|build)|pnpm\s+(?:test|lint|build)|mvnw?|gradlew?|pytest|typecheck|check-system\.mjs)/i.test(input);
}

function extractExistingPaths(input, cwd) {
  const decoded = input.replace(/\\\\/g, '\\').replace(/\\\//g, '/');
  const candidates = [];
  const windowsPattern = /[A-Za-z]:\\(?:[^\\\/:*?"<>|\r\n]+\\)*[^\\\/:*?"<>|\r\n]+/g;
  const relativePattern = /(?:\.{1,2}[\\/])?(?:[\p{L}\p{N}_.-]+[\\/])+[\p{L}\p{N}_. ()-]+\.[A-Za-z0-9]{1,12}/gu;
  const specialPattern = /(?:AGENTS|SKILL|README)\.md/g;
  candidates.push(...(decoded.match(windowsPattern) ?? []));
  candidates.push(...(decoded.match(relativePattern) ?? []));
  candidates.push(...(decoded.match(specialPattern) ?? []));
  candidates.push(...[...decoded.matchAll(/'([^'\r\n]+)'/g)].map((match) => match[1]));
  candidates.push(...[...decoded.matchAll(/"([^"\r\n]+)"/g)].map((match) => match[1]));

  const resolved = [];
  for (const candidate of unique(candidates)) {
    const cleaned = candidate
      .replace(/\\[nrtt]$/g, '')
      .replace(/[),;:.]+$/g, '')
      .trim();
    if (!cleaned || /^https?:/i.test(cleaned)) {
      continue;
    }
    const absolute = path.isAbsolute(cleaned) ? path.normalize(cleaned) : path.resolve(cwd, cleaned);
    try {
      if (fs.statSync(absolute).isFile()) {
        resolved.push(absolute);
      }
    } catch {
      // A deleted, moved or synthetic path cannot be safely identified after the turn.
    }
  }
  return unique(resolved);
}

function inspectFile(filePath) {
  const stats = fs.statSync(filePath);
  const result = {
    path: filePath,
    bytes: stats.size,
    lines: null,
    sha256: null,
    estimatedTokens: Math.ceil(stats.size / 4),
    estimationMethod: 'utf8_bytes_div_4_v1',
    snapshot: 'post_turn',
    confidence: 'derived'
  };
  if (stats.size <= 2 * 1024 * 1024) {
    const content = fs.readFileSync(filePath);
    result.sha256 = hash(content);
    result.lines = content.length === 0
      ? 0
      : content.toString('utf8').split(/\r?\n/).length;
  }
  return result;
}

function classifyFile(filePath) {
  const name = path.basename(filePath).toLowerCase();
  if (name === 'skill.md') {
    return 'skill';
  }
  if (name === 'agents.md' || filePath.includes(`${path.sep}20-能力模块${path.sep}`)) {
    return 'context_entry';
  }
  if (/^https?:/i.test(filePath)) {
    return 'external_doc';
  }
  return 'project_fact';
}

function eventId(threadId, turnId, type, occurredAt, payload) {
  return 'evt-' + hash([
    threadId,
    turnId,
    type,
    occurredAt,
    hash(JSON.stringify(payload))
  ].join('|')).slice(0, 24);
}

function addEvent(task, type, source, confidence, occurredAt, payload = {}) {
  const sequence = task.events.length + 1;
  task.events.push({
    schemaVersion: 1,
    eventId: eventId(task.threadId, task.turnId, type, occurredAt, payload),
    taskId: task.turnId,
    threadId: task.threadId,
    turnId: task.turnId,
    sequence,
    type,
    source,
    confidence,
    occurredAt,
    monotonicOffsetMs: millisecondsBetween(task.startedAt, occurredAt),
    payload
  });
}

function taskRunFinishReference(input) {
  const lifecycle = input.match(/task-lifecycle\.mjs[\s\S]{0,2000}?\bfinish\b[\s\S]{0,1000}?--task-id(?:=|\s+)[\\'"`]*([A-Za-z0-9._-]+)/i);
  if (!lifecycle || !/^task-[A-Za-z0-9._-]+$/.test(lifecycle[1])) {
    return null;
  }
  return {
    action: 'finish',
    taskId: lifecycle[1]
  };
}

function outputConfirmsTaskRun(output, reference) {
  if (!reference || reference.action !== 'finish') {
    return false;
  }
  const taskId = reference.taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`["']taskId["']\\s*:\\s*["']${taskId}["']`).test(output);
}

function yieldedCellId(output) {
  return output.match(/Script running with cell ID\s+([A-Za-z0-9._-]+)/i)?.[1] ?? null;
}

function waitedCellId(input) {
  return input.match(/["']?cell_id["']?\s*:\s*["']?([A-Za-z0-9._-]+)/i)?.[1] ?? null;
}

function createTask(payload, occurredAt, session, baselineUsage) {
  const turnId = payload.turn_id;
  return {
    schemaVersion: 1,
    taskId: turnId,
    threadId: session.threadId,
    turnId,
    status: 'incomplete',
    completeTrace: false,
    startedAt: normalizeTimestamp(payload.started_at, occurredAt),
    endedAt: null,
    lastObservedAt: occurredAt,
    identity: {
      cwd: session.cwd,
      originator: session.originator,
      codexVersion: session.codexVersion
    },
    configuration: {
      model: null,
      modelContextWindow: payload.model_context_window ?? null,
      collaborationMode: payload.collaboration_mode_kind ?? null
    },
    timing: {
      taskWallMs: null,
      timeToFirstTokenMs: null,
      firstEventLatencyMs: null,
      modelOrServiceWaitMs: 0,
      maxModelOrServiceGapMs: 0,
      toolRunMs: 0,
      fileReadMs: 0,
      validationMs: 0,
      contextResolutionMs: 0,
      observerOverheadMs: null
    },
    tokens: {
      confidence: 'unavailable',
      providerUsage: null,
      providerBaseline: normalizedUsage(baselineUsage),
      providerFinal: null,
      estimatedFileTokensRaw: 0,
      estimatedFileTokensUnique: 0,
      estimatedToolOutputTokens: 0,
      attribution: 'Provider usage is actual; file and tool-output estimates are not billing usage.'
    },
    context: [],
    tools: [],
    fileReads: [],
    anomalies: [],
    limitations: [],
    taskRunReferences: [],
    events: [],
    _eventTimes: [],
    _providerFinal: null
  };
}

function closeOpenTask(task, endedAt) {
  if (!task || task.endedAt) {
    return;
  }
  task.endedAt = task.lastObservedAt ?? endedAt;
  task.status = 'incomplete';
  task.completeTrace = false;
}

function toolStatus(output) {
  const exitCodeMatch = output.match(/Exit code:\s*(-?\d+)/i);
  const exitCode = exitCodeMatch ? Number(exitCodeMatch[1]) : null;
  if (exitCode !== null) {
    return { status: exitCode === 0 ? 'completed' : 'failed', exitCode };
  }
  if (/timed?\s*out|timeout/i.test(output)) {
    return { status: 'timed_out', exitCode: null };
  }
  return { status: 'completed', exitCode: null };
}

function pairToolOutput(task, payload, occurredAt) {
  const call = [...task.tools].reverse().find((tool) => tool.callId === payload.call_id && !tool.completedAt);
  if (!call) {
    return;
  }
  const output = asText(payload.output);
  const outputStats = contentStats(output);
  const outcome = toolStatus(output);
  call.completedAt = occurredAt;
  call.durationMs = millisecondsBetween(call.startedAt, occurredAt);
  call.status = outcome.status;
  call.exitCode = outcome.exitCode;
  call.output = outputStats;
  call._yieldedCellId = yieldedCellId(output);
  if (call.status === 'completed' && outputConfirmsTaskRun(output, call._taskRunReference)) {
    task.taskRunReferences.push({
      taskId: call._taskRunReference.taskId,
      action: call._taskRunReference.action,
      callId: call.callId,
      startedAt: call._taskRunStartedAt ?? call.startedAt,
      completedAt: call.completedAt,
      confidence: 'actual'
    });
  }
  addEvent(task, 'tool/completed', 'codex', 'actual', occurredAt, {
    callId: call.callId,
    name: call.name,
    operations: call.operations,
    status: call.status,
    exitCode: call.exitCode,
    durationMs: call.durationMs,
    output: outputStats
  });
}

function addToolCall(task, payload, occurredAt, inputField) {
  const input = asText(payload[inputField]);
  const operations = extractToolOperations(input);
  const directTaskRunReference = taskRunFinishReference(input);
  const cellId = payload.name === 'wait' ? waitedCellId(input) : null;
  const pendingCall = cellId
    ? [...task.tools].reverse().find((tool) => tool._yieldedCellId === cellId && tool._taskRunReference)
    : null;
  const call = {
    callId: payload.call_id ?? payload.id,
    name: payload.name ?? 'unknown',
    operations,
    startedAt: occurredAt,
    completedAt: null,
    durationMs: null,
    status: 'incomplete',
    exitCode: null,
    input: contentStats(input),
    output: null,
    isRead: isReadLikeTool(input, operations),
    isValidation: isValidationTool(input),
    isContextResolution: /build-context\.mjs/i.test(input),
    _taskRunReference: directTaskRunReference ?? pendingCall?._taskRunReference ?? null,
    _taskRunStartedAt: directTaskRunReference ? occurredAt : pendingCall?._taskRunStartedAt ?? null,
    _yieldedCellId: null,
    _inputText: input
  };
  task.tools.push(call);
  addEvent(task, 'tool/started', 'codex', 'actual', occurredAt, {
    callId: call.callId,
    name: call.name,
    operations,
    input: call.input
  });
}

function analyzeFileReads(task) {
  const reads = [];
  for (const tool of task.tools.filter((value) => value.isRead)) {
    for (const filePath of extractExistingPaths(tool._inputText, task.identity.cwd)) {
      try {
        reads.push({
          ...inspectFile(filePath),
          sourceType: classifyFile(filePath),
          reason: 'path_observed_in_read_capable_tool_input',
          toolCallId: tool.callId,
          readAt: tool.startedAt,
          toolDurationMs: tool.durationMs,
          duplicateOf: null
        });
      } catch {
        // Post-turn file inspection is best effort and must not fail collection.
      }
    }
  }
  const firstByHash = new Map();
  for (const read of reads) {
    if (read.sha256 && firstByHash.has(read.sha256)) {
      read.duplicateOf = firstByHash.get(read.sha256);
    } else if (read.sha256) {
      firstByHash.set(read.sha256, read.path);
    }
  }
  task.fileReads = reads;
  task.tokens.estimatedFileTokensRaw = reads.reduce((sum, read) => sum + read.estimatedTokens, 0);
  task.tokens.estimatedFileTokensUnique = reads
    .filter((read) => !read.duplicateOf)
    .reduce((sum, read) => sum + read.estimatedTokens, 0);
  for (const read of reads) {
    addEvent(task, 'file/read/derived', 'collector', 'derived', read.readAt, {
      path: read.path,
      sourceType: read.sourceType,
      reason: read.reason,
      bytes: read.bytes,
      lines: read.lines,
      sha256: read.sha256,
      estimatedTokens: read.estimatedTokens,
      estimationMethod: read.estimationMethod,
      snapshot: read.snapshot,
      duplicateOf: read.duplicateOf,
      toolCallId: read.toolCallId
    });
  }
}

function analyzeTiming(task) {
  const end = task.endedAt ?? task.lastObservedAt;
  task.timing.taskWallMs ??= millisecondsBetween(task.startedAt, end);
  task.timing.toolRunMs = task.tools.reduce((sum, tool) => sum + (tool.durationMs ?? 0), 0);
  task.timing.fileReadMs = task.tools
    .filter((tool) => tool.isRead)
    .reduce((sum, tool) => sum + (tool.durationMs ?? 0), 0);
  task.timing.validationMs = task.tools
    .filter((tool) => tool.isValidation)
    .reduce((sum, tool) => sum + (tool.durationMs ?? 0), 0);
  task.timing.contextResolutionMs = task.tools
    .filter((tool) => tool.isContextResolution)
    .reduce((sum, tool) => sum + (tool.durationMs ?? 0), 0);

  const points = unique([task.startedAt, ...task._eventTimes, end].filter(Boolean))
    .sort((left, right) => Date.parse(left) - Date.parse(right));
  let idle = 0;
  let maxGap = 0;
  for (let index = 1; index < points.length; index += 1) {
    const start = points[index - 1];
    const finish = points[index];
    const duration = millisecondsBetween(start, finish) ?? 0;
    const coveredByTool = task.tools.some((tool) => (
      tool.completedAt
      && Date.parse(tool.startedAt) <= Date.parse(start)
      && Date.parse(tool.completedAt) >= Date.parse(finish)
    ));
    if (!coveredByTool) {
      idle += duration;
      maxGap = Math.max(maxGap, duration);
    }
  }
  task.timing.modelOrServiceWaitMs = idle;
  task.timing.maxModelOrServiceGapMs = maxGap;
  if (maxGap >= 300000) {
    task.anomalies.push({
      code: 'suspected_stalled_turn',
      severity: 'anomaly',
      evidence: { maxModelOrServiceGapMs: maxGap }
    });
  } else if (maxGap >= 60000) {
    task.anomalies.push({
      code: 'long_model_gap',
      severity: 'warning',
      evidence: { maxModelOrServiceGapMs: maxGap }
    });
  }
  if (task.timing.contextResolutionMs > 10000) {
    task.anomalies.push({
      code: 'slow_context_resolution',
      severity: 'anomaly',
      evidence: { contextResolutionMs: task.timing.contextResolutionMs }
    });
  } else if (task.timing.contextResolutionMs > 5000) {
    task.anomalies.push({
      code: 'slow_context_resolution',
      severity: 'warning',
      evidence: { contextResolutionMs: task.timing.contextResolutionMs }
    });
  }
}

function finalizeTask(task) {
  task.tokens.providerFinal = task._providerFinal ? normalizedUsage(task._providerFinal) : null;
  task.tokens.providerUsage = usageDelta(task.tokens.providerBaseline, task._providerFinal);
  task.tokens.confidence = task.tokens.providerUsage ? 'actual' : 'unavailable';
  task.tokens.estimatedToolOutputTokens = task.tools.reduce(
    (sum, tool) => sum + (tool.output?.estimatedTokens ?? 0),
    0
  );
  if (!task.tokens.providerUsage) {
    task.anomalies.push({ code: 'usage_unavailable', severity: 'warning', evidence: {} });
  }
  if (!task.completeTrace) {
    task.anomalies.push({ code: 'incomplete_trace', severity: 'warning', evidence: {} });
  }
  analyzeFileReads(task);
  analyzeTiming(task);
  task.limitations.push(
    'Codex rollout JSONL is observed local data, not a promised stable public schema.',
    'File reads are derived from read-capable tool inputs and may be incomplete.',
    'File bytes, lines and hashes are post-turn snapshots, not guaranteed read-time values.',
    'Model-or-service wait is an event-boundary inference and does not expose hidden reasoning steps.'
  );
  for (const tool of task.tools) {
    delete tool._inputText;
    delete tool._taskRunReference;
    delete tool._taskRunStartedAt;
    delete tool._yieldedCellId;
  }
  delete task._eventTimes;
  delete task._providerFinal;
  return task;
}

export function parseTranscript(content, options = {}) {
  const rows = content.split(/\r?\n/).filter(Boolean).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  });
  const invalidRows = rows.filter((row) => row === null).length;
  const validRows = rows.filter(Boolean);
  const meta = validRows.find((row) => row.type === 'session_meta')?.payload ?? {};
  const session = {
    threadId: meta.id ?? meta.session_id ?? options.threadId ?? 'unknown',
    cwd: meta.cwd ?? options.cwd ?? process.cwd(),
    originator: meta.originator ?? 'unknown',
    codexVersion: meta.cli_version ?? null,
    transcriptPath: options.transcriptPath ?? null,
    transcriptSha256: hash(content),
    sourceFormat: 'codex-rollout-jsonl-observed-v1',
    invalidRows
  };
  const tasks = [];
  let currentTask = null;
  let cumulativeUsage = emptyUsage();

  for (const row of validRows) {
    const payload = row.payload ?? {};
    const occurredAt = timestampOf(row);
    if (row.type === 'event_msg' && payload.type === 'task_started') {
      closeOpenTask(currentTask, occurredAt);
      currentTask = createTask(payload, occurredAt, session, cumulativeUsage);
      tasks.push(currentTask);
      addEvent(currentTask, 'task/started', 'codex', 'actual', currentTask.startedAt, {
        modelContextWindow: currentTask.configuration.modelContextWindow,
        collaborationMode: currentTask.configuration.collaborationMode
      });
      continue;
    }

    if (row.type === 'event_msg' && payload.type === 'token_count' && payload.info?.total_token_usage) {
      cumulativeUsage = normalizedUsage(payload.info.total_token_usage);
      if (currentTask) {
        currentTask._providerFinal = cumulativeUsage;
        currentTask.lastObservedAt = occurredAt ?? currentTask.lastObservedAt;
        currentTask._eventTimes.push(occurredAt);
        addEvent(currentTask, 'token/usage/updated', 'codex', 'actual', occurredAt, {
          cumulative: cumulativeUsage,
          last: normalizedUsage(payload.info.last_token_usage),
          modelContextWindow: payload.info.model_context_window ?? null
        });
      }
      continue;
    }

    if (!currentTask) {
      continue;
    }
    currentTask.lastObservedAt = occurredAt ?? currentTask.lastObservedAt;
    if (occurredAt) {
      currentTask._eventTimes.push(occurredAt);
    }

    if (row.type === 'turn_context') {
      currentTask.configuration.model = payload.model ?? currentTask.configuration.model;
      const stats = contentStats(payload);
      currentTask.context.push({ type: 'turn_context', confidence: 'estimated', ...stats });
      addEvent(currentTask, 'context/observed', 'codex', 'estimated', occurredAt, {
        type: 'turn_context',
        ...stats
      });
    } else if (row.type === 'response_item' && payload.type === 'message') {
      const stats = contentStats(payload.content);
      currentTask.context.push({
        type: 'message',
        role: payload.role ?? 'unknown',
        confidence: 'estimated',
        ...stats
      });
      addEvent(currentTask, 'message/observed', 'codex', 'estimated', occurredAt, {
        role: payload.role ?? 'unknown',
        ...stats
      });
    } else if (row.type === 'response_item' && payload.type === 'custom_tool_call') {
      addToolCall(currentTask, payload, occurredAt, 'input');
    } else if (row.type === 'response_item' && payload.type === 'custom_tool_call_output') {
      pairToolOutput(currentTask, payload, occurredAt);
    } else if (row.type === 'response_item' && payload.type === 'function_call') {
      addToolCall(currentTask, payload, occurredAt, 'arguments');
    } else if (row.type === 'response_item' && payload.type === 'function_call_output') {
      pairToolOutput(currentTask, payload, occurredAt);
    } else if (row.type === 'event_msg' && ['agent_reasoning', 'agent_message'].includes(payload.type)) {
      const stats = contentStats(payload.text ?? payload.message ?? payload);
      if (currentTask.timing.firstEventLatencyMs === null) {
        currentTask.timing.firstEventLatencyMs = millisecondsBetween(currentTask.startedAt, occurredAt);
      }
      addEvent(currentTask, 'model/activity', 'codex', 'actual', occurredAt, {
        activity: payload.type,
        ...stats
      });
    } else if (row.type === 'compacted' || (row.type === 'event_msg' && payload.type === 'context_compacted')) {
      addEvent(currentTask, 'context/compacted', 'codex', 'actual', occurredAt, {});
    }

    if (row.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(payload.type)) {
      currentTask.endedAt = normalizeTimestamp(payload.completed_at, occurredAt);
      currentTask.timing.taskWallMs = payload.duration_ms
        ?? millisecondsBetween(currentTask.startedAt, currentTask.endedAt);
      currentTask.timing.timeToFirstTokenMs = payload.time_to_first_token_ms ?? null;
      currentTask.status = payload.type === 'task_complete' ? 'completed' : 'interrupted';
      currentTask.completeTrace = true;
      addEvent(currentTask, 'task/' + currentTask.status, 'codex', 'actual', currentTask.endedAt, {
        durationMs: currentTask.timing.taskWallMs,
        timeToFirstTokenMs: currentTask.timing.timeToFirstTokenMs
      });
      currentTask = null;
    }
  }
  closeOpenTask(currentTask, validRows.at(-1) ? timestampOf(validRows.at(-1)) : null);

  const finalized = tasks.map(finalizeTask);
  const requested = options.turnId
    ? finalized.filter((task) => task.turnId === options.turnId)
    : finalized;
  return { session, tasks: requested };
}

function markdownCell(value) {
  return String(value ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function formatMs(value) {
  if (!Number.isFinite(value)) {
    return '—';
  }
  if (value < 1000) {
    return `${value} ms`;
  }
  return `${(value / 1000).toFixed(2)} s`;
}

export function renderTaskMarkdown(task) {
  const usage = task.tokens.providerUsage;
  const operations = task.tools.map((tool) => tool.operations.length > 0
    ? tool.operations.join(', ')
    : tool.name);
  const lines = [
    `# Codex 任务观测报告：${task.turnId}`,
    '',
    `- 状态：${task.status}${task.completeTrace ? '' : '（轨迹不完整）'}`,
    `- 工作目录：${task.identity.cwd}`,
    `- 开始：${task.startedAt}`,
    `- 结束：${task.endedAt ?? task.lastObservedAt}`,
    `- 总耗时：${formatMs(task.timing.taskWallMs)}`,
    `- Codex：${task.identity.originator} ${task.identity.codexVersion ?? ''}`.trimEnd(),
    '',
    '## 耗时',
    '',
    '| 指标 | 数值 | 口径 |',
    '| --- | ---: | --- |',
    `| 首个模型事件 | ${formatMs(task.timing.firstEventLatencyMs)} | 本地事件边界 |`,
    `| 首 Token | ${formatMs(task.timing.timeToFirstTokenMs)} | Codex actual |`,
    `| 模型或服务等待 | ${formatMs(task.timing.modelOrServiceWaitMs)} | 无工具覆盖的事件间隔，derived |`,
    `| 最大无工具事件间隔 | ${formatMs(task.timing.maxModelOrServiceGapMs)} | derived |`,
    `| 工具累计执行 | ${formatMs(task.timing.toolRunMs)} | 工具调用到返回，可能包含并行重叠 |`,
    `| 文件读取工具 | ${formatMs(task.timing.fileReadMs)} | read-capable 工具累计 |`,
    `| 验证工具 | ${formatMs(task.timing.validationMs)} | 命令特征识别，derived |`,
    `| 上下文解析 | ${formatMs(task.timing.contextResolutionMs)} | build-context 调用，derived |`,
    '',
    '## Token',
    '',
    '| 指标 | Token | 可信度 |',
    '| --- | ---: | --- |',
    `| Provider 输入 | ${usage?.input_tokens ?? 'unavailable'} | ${task.tokens.confidence} |`,
    `| Provider 缓存输入 | ${usage?.cached_input_tokens ?? 'unavailable'} | ${task.tokens.confidence} |`,
    `| Provider 输出 | ${usage?.output_tokens ?? 'unavailable'} | ${task.tokens.confidence} |`,
    `| Provider 推理输出 | ${usage?.reasoning_output_tokens ?? 'unavailable'} | ${task.tokens.confidence} |`,
    `| Provider 总量 | ${usage?.total_tokens ?? 'unavailable'} | ${task.tokens.confidence} |`,
    `| 文件读取估算（raw） | ${task.tokens.estimatedFileTokensRaw} | estimated |`,
    `| 文件读取估算（unique） | ${task.tokens.estimatedFileTokensUnique} | estimated |`,
    `| 工具输出估算 | ${task.tokens.estimatedToolOutputTokens} | estimated |`,
    '',
    '> Provider usage 与本地估算严格分开；本地估算不能视为计费 Token。',
    '',
    '## 工具调用',
    '',
    '| 开始 | 工具/操作 | 状态 | 耗时 | 输入字节 | 输出字节 |',
    '| --- | --- | --- | ---: | ---: | ---: |',
    ...task.tools.map((tool, index) => `| ${markdownCell(tool.startedAt)} | ${markdownCell(operations[index])} | ${tool.status} | ${formatMs(tool.durationMs)} | ${tool.input.bytes} | ${tool.output?.bytes ?? '—'} |`),
    '',
    '## 文件读取（推导）',
    '',
    '| 路径 | 来源 | 字节 | 行数 | 估算 Token | 重复 |',
    '| --- | --- | ---: | ---: | ---: | --- |',
    ...task.fileReads.map((read) => `| ${markdownCell(read.path)} | ${read.sourceType} | ${read.bytes} | ${read.lines ?? '—'} | ${read.estimatedTokens} | ${read.duplicateOf ? '是' : '否'} |`),
    '',
    '## 异常与诊断',
    '',
    ...(task.anomalies.length > 0
      ? task.anomalies.map((anomaly) => `- ${anomaly.severity}: \`${anomaly.code}\`，证据 ${JSON.stringify(anomaly.evidence)}`)
      : ['- 未触发当前阈值规则。']),
    '',
    '## 数据边界',
    '',
    ...task.limitations.map((limitation) => `- ${limitation}`),
    ''
  ];
  return lines.join('\n');
}

function percentile(values, percentage) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil((percentage / 100) * sorted.length) - 1];
}

export function aggregateTasks(tasks) {
  const durations = tasks.map((task) => task.timing.taskWallMs).filter(Number.isFinite);
  const tokens = tasks.map((task) => task.tokens.providerUsage?.total_tokens).filter(Number.isFinite);
  const statuses = tasks.reduce((result, task) => {
    result[task.status] = (result[task.status] ?? 0) + 1;
    return result;
  }, {});
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    tasks: tasks.length,
    statuses,
    durationMs: {
      p50: percentile(durations, 50),
      p90: percentile(durations, 90),
      p95: percentile(durations, 95)
    },
    providerTotalTokens: {
      p50: percentile(tokens, 50),
      p90: percentile(tokens, 90),
      p95: percentile(tokens, 95)
    },
    anomalies: tasks.reduce((sum, task) => sum + task.anomalies.length, 0)
  };
}

export function renderAggregateMarkdown(aggregate, tasks) {
  return [
    '# Codex 任务观测汇总',
    '',
    `生成时间：${aggregate.generatedAt}`,
    '',
    `- 任务数：${aggregate.tasks}`,
    `- 状态：${JSON.stringify(aggregate.statuses)}`,
    `- 异常标记：${aggregate.anomalies}`,
    '',
    '| 指标 | P50 | P90 | P95 |',
    '| --- | ---: | ---: | ---: |',
    `| 总耗时 | ${formatMs(aggregate.durationMs.p50)} | ${formatMs(aggregate.durationMs.p90)} | ${formatMs(aggregate.durationMs.p95)} |`,
    `| Provider 总 Token | ${aggregate.providerTotalTokens.p50 ?? '—'} | ${aggregate.providerTotalTokens.p90 ?? '—'} | ${aggregate.providerTotalTokens.p95 ?? '—'} |`,
    '',
    '## 最近任务',
    '',
    '| 开始 | 工作目录 | 状态 | 耗时 | Provider Token | 最大无工具间隔 |',
    '| --- | --- | --- | ---: | ---: | ---: |',
    ...[...tasks]
      .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt))
      .slice(0, 30)
      .map((task) => `| ${task.startedAt} | ${markdownCell(task.identity.cwd)} | ${task.status} | ${formatMs(task.timing.taskWallMs)} | ${task.tokens.providerUsage?.total_tokens ?? '—'} | ${formatMs(task.timing.maxModelOrServiceGapMs)} |`),
    ''
  ].join('\n');
}
