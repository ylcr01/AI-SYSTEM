import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';
import { parseTranscript, renderTaskMarkdown } from '../40-脚本/lib/task-observability.mjs';
import { linkTaskObservability } from '../40-脚本/lib/task-run.mjs';

function run(script, args = [], options = {}) {
  return spawnSync(process.execPath, [path.join(SYSTEM_ROOT, '40-脚本', script), ...args], {
    cwd: SYSTEM_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
    ...options
  });
}

function fixture() {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-observability-'));
  const observedFile = path.join(temporaryRoot, 'observed.md');
  fs.writeFileSync(observedFile, 'SECRET-FILE-CONTENT\nsecond line', 'utf8');
  const start = Date.parse('2026-07-13T08:00:00.000Z');
  const at = (offset) => new Date(start + offset).toISOString();
  const taskRunId = 'task-20260713080000000-observe';
  const input = `const r = await tools.shell_command({command:"Get-Content -LiteralPath '${observedFile.replace(/\\/g, '\\\\')}'"}); text(r);`;
  const finishInput = `const r = await tools.shell_command({command:"node ./40-脚本/task-lifecycle.mjs finish --task-id ${taskRunId} --status completed"}); text(r);`;
  const rows = [
    { timestamp: at(0), type: 'session_meta', payload: { id: 'thread-test', cwd: temporaryRoot, originator: 'Codex Desktop', cli_version: 'test' } },
    { timestamp: at(0), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-test', started_at: start, model_context_window: 200000, collaboration_mode_kind: 'default' } },
    { timestamp: at(1000), type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call-1', name: 'exec', input } },
    { timestamp: at(4000), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call-1', output: 'Exit code: 0\nOutput:\nsuper secret tool output' } },
    { timestamp: at(5000), type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call-2', name: 'exec', input } },
    { timestamp: at(8000), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call-2', output: 'Exit code: 0\nOutput:\nsuper secret tool output' } },
    { timestamp: at(9000), type: 'event_msg', payload: { type: 'agent_reasoning', text: 'super secret reasoning' } },
    { timestamp: at(10000), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 120 }, last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 120 }, model_context_window: 200000 } } },
    { timestamp: at(11000), type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call-finish', name: 'exec', input: finishInput } },
    { timestamp: at(12000), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call-finish', output: 'Script running with cell ID 138\nWall time 10.0 seconds\nOutput:\n' } },
    { timestamp: at(13000), type: 'response_item', payload: { type: 'function_call', call_id: 'call-wait', name: 'wait', arguments: JSON.stringify({ cell_id: '138', yield_time_ms: 10000 }) } },
    { timestamp: at(14000), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-wait', output: [
      { type: 'input_text', text: 'Script completed\nWall time: 0.3 seconds' },
      { type: 'input_text', text: `Exit code: 0\nOutput:\n${JSON.stringify({ task: { taskId: taskRunId } })}` }
    ] } },
    { timestamp: at(75000), type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-test', completed_at: start + 75000, duration_ms: 75000, time_to_first_token_ms: 3000, last_agent_message: 'super secret final' } }
  ];
  return {
    temporaryRoot,
    observedFile,
    taskRunId,
    taskRunFinishedAt: at(11500),
    transcriptPath: path.join(temporaryRoot, 'rollout.jsonl'),
    content: rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
  };
}

test('transcript parser keeps actual usage separate from estimates and removes plaintext', () => {
  const sample = fixture();
  const parsed = parseTranscript(sample.content, { transcriptPath: sample.transcriptPath });
  assert.equal(parsed.tasks.length, 1);
  const task = parsed.tasks[0];
  assert.equal(task.status, 'completed');
  assert.equal(task.timing.taskWallMs, 75000);
  assert.equal(task.timing.timeToFirstTokenMs, 3000);
  assert.equal(task.tokens.providerUsage.total_tokens, 120);
  assert.equal(task.tokens.confidence, 'actual');
  assert.equal(task.fileReads.length, 2);
  assert.ok(task.tokens.estimatedFileTokensRaw > task.tokens.estimatedFileTokensUnique);
  assert.equal(task.fileReads[1].duplicateOf, sample.observedFile);
  assert.equal(task.anomalies.some((anomaly) => anomaly.code === 'long_model_gap'), true);
  assert.deepEqual(task.taskRunReferences.map((item) => item.taskId), [sample.taskRunId]);
  const serialized = JSON.stringify(task);
  assert.equal(serialized.includes('SECRET-FILE-CONTENT'), false);
  assert.equal(serialized.includes('super secret'), false);
  assert.equal(renderTaskMarkdown(task).includes('super secret'), false);
});

test('transcript parser ignores a lifecycle output with a different task id', () => {
  const sample = fixture();
  const rows = sample.content.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const output = rows.find((row) => row.payload?.call_id === 'call-wait'
    && row.payload?.type === 'function_call_output');
  output.payload.output = output.payload.output.map((item) => ({
    ...item,
    text: item.text.replace(sample.taskRunId, 'task-different-output')
  }));
  const mismatched = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
  const parsed = parseTranscript(mismatched, { transcriptPath: sample.transcriptPath });
  assert.deepEqual(parsed.tasks[0].taskRunReferences, []);
});

test('collector writes rebuildable task, event and report artifacts', () => {
  const sample = fixture();
  fs.writeFileSync(sample.transcriptPath, sample.content, 'utf8');
  const systemRoot = path.join(sample.temporaryRoot, 'system');
  const taskRunsDirectory = path.join(systemRoot, '80-运行状态', 'task-runs');
  fs.mkdirSync(taskRunsDirectory, { recursive: true });
  fs.writeFileSync(path.join(taskRunsDirectory, sample.taskRunId + '.json'), JSON.stringify({
    taskId: sample.taskRunId,
    status: 'completed',
    startedAt: '2026-07-13T08:00:00.000Z',
    finishedAt: sample.taskRunFinishedAt,
    observability: {
      turnId: null,
      reportPath: null,
      durationMs: { value: null, confidence: 'unavailable' },
      providerTokens: { value: null, confidence: 'unavailable' }
    },
    evidence: []
  }, null, 2) + '\n', 'utf8');
  const result = run('collect-task-observability.mjs', [
    '--transcript',
    sample.transcriptPath,
    '--system-root',
    systemRoot,
    '--retries',
    '0'
  ]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.collectedTasks[0], 'turn-test');
  assert.deepEqual(output.linkedTaskRuns, [
    { taskId: sample.taskRunId, scope: 'turn-reference' }
  ]);
  assert.equal(fs.existsSync(path.join(systemRoot, '80-运行状态', 'task-observability', 'tasks', 'turn-test.json')), true);
  assert.equal(fs.existsSync(path.join(systemRoot, '80-运行状态', 'task-observability', 'events', '2026-07-13.jsonl')), true);
  assert.equal(fs.existsSync(path.join(systemRoot, '90-报告', 'task-observability', 'tasks', 'turn-test.md')), true);
  assert.equal(fs.existsSync(path.join(systemRoot, '90-报告', 'task-observability', 'latest.json')), true);
  const linkedTask = JSON.parse(fs.readFileSync(
    path.join(taskRunsDirectory, sample.taskRunId + '.json'),
    'utf8'
  ));
  assert.equal(linkedTask.observability.turnId, 'turn-test');
  assert.equal(linkedTask.observability.durationMs.value, null);
  assert.equal(linkedTask.observability.providerTokens.value, null);
  assert.equal(linkedTask.evidence[0].scope, 'turn-reference');

  const repeated = run('collect-task-observability.mjs', [
    '--transcript',
    sample.transcriptPath,
    '--system-root',
    systemRoot,
    '--retries',
    '0'
  ]);
  assert.equal(repeated.status, 0, repeated.stderr);
  const repeatedTask = JSON.parse(fs.readFileSync(
    path.join(taskRunsDirectory, sample.taskRunId + '.json'),
    'utf8'
  ));
  assert.equal(repeatedTask.evidence.length, 1);
});

test('shared turn links explicit task runs without attributing shared metrics', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-task-link-'));
  const stateRoot = path.join(temporaryRoot, '80-运行状态');
  const taskRunsDirectory = path.join(stateRoot, 'task-runs');
  fs.mkdirSync(taskRunsDirectory, { recursive: true });
  const references = [
    {
      taskId: 'task-shared-one',
      action: 'finish',
      startedAt: '2026-07-13T08:00:10.000Z',
      completedAt: '2026-07-13T08:00:12.000Z',
      confidence: 'actual'
    },
    {
      taskId: 'task-shared-two',
      action: 'finish',
      startedAt: '2026-07-13T08:00:20.000Z',
      completedAt: '2026-07-13T08:00:22.000Z',
      confidence: 'actual'
    }
  ];
  for (const [index, reference] of references.entries()) {
    fs.writeFileSync(path.join(taskRunsDirectory, reference.taskId + '.json'), JSON.stringify({
      taskId: reference.taskId,
      status: 'completed',
      finishedAt: new Date(Date.parse(reference.startedAt) + 1000).toISOString(),
      observability: index === 0
        ? { turnId: 'other-turn' }
        : { turnId: null },
      evidence: []
    }, null, 2) + '\n', 'utf8');
  }
  const result = linkTaskObservability({
    stateRoot,
    reportPath: path.join(temporaryRoot, 'turn-shared.json'),
    observedTask: {
      turnId: 'turn-shared',
      completeTrace: true,
      taskRunReferences: references,
      timing: { taskWallMs: 30000 },
      tokens: { providerUsage: { total_tokens: 500 } }
    }
  });
  assert.deepEqual(result.linked, [
    { taskId: 'task-shared-two', scope: 'shared-turn' }
  ]);
  assert.equal(result.skipped[0].reason, 'different-turn-already-linked');
  const first = JSON.parse(fs.readFileSync(path.join(taskRunsDirectory, 'task-shared-one.json'), 'utf8'));
  const second = JSON.parse(fs.readFileSync(path.join(taskRunsDirectory, 'task-shared-two.json'), 'utf8'));
  assert.equal(first.observability.turnId, 'other-turn');
  assert.equal(second.observability.turnId, 'turn-shared');
  assert.equal(second.observability.durationMs.value, null);
  assert.equal(second.observability.providerTokens.value, null);
  assert.equal(second.evidence[0].scope, 'shared-turn');
});

test('hook installer preserves existing hooks and supports idempotent uninstall', () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-codex-home-'));
  const hooksPath = path.join(codexHome, 'hooks.json');
  fs.writeFileSync(hooksPath, JSON.stringify({
    hooks: {
      Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'existing-hook' }] }]
    }
  }, null, 2));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = run('install-task-observer.mjs', ['--codex-home', codexHome]);
    assert.equal(result.status, 0, result.stderr);
  }
  const installed = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  const commands = installed.hooks.Stop.flatMap((group) => group.hooks).map((hook) => hook.command);
  assert.equal(commands.includes('existing-hook'), true);
  assert.equal(commands.filter((command) => command.includes('task-observer-hook.mjs')).length, 1);

  const uninstall = run('install-task-observer.mjs', ['--codex-home', codexHome, '--uninstall']);
  assert.equal(uninstall.status, 0, uninstall.stderr);
  const remaining = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.deepEqual(remaining.hooks.Stop, [
    { matcher: '', hooks: [{ type: 'command', command: 'existing-hook' }] }
  ]);
});
