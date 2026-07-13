import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SYSTEM_ROOT } from '../40-脚本/lib/registry.mjs';
import { parseTranscript, renderTaskMarkdown } from '../40-脚本/lib/task-observability.mjs';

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
  const input = `const r = await tools.shell_command({command:"Get-Content -LiteralPath '${observedFile.replace(/\\/g, '\\\\')}'"}); text(r);`;
  const rows = [
    { timestamp: at(0), type: 'session_meta', payload: { id: 'thread-test', cwd: temporaryRoot, originator: 'Codex Desktop', cli_version: 'test' } },
    { timestamp: at(0), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-test', started_at: start, model_context_window: 200000, collaboration_mode_kind: 'default' } },
    { timestamp: at(1000), type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call-1', name: 'exec', input } },
    { timestamp: at(4000), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call-1', output: 'Exit code: 0\nOutput:\nsuper secret tool output' } },
    { timestamp: at(5000), type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call-2', name: 'exec', input } },
    { timestamp: at(8000), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call-2', output: 'Exit code: 0\nOutput:\nsuper secret tool output' } },
    { timestamp: at(9000), type: 'event_msg', payload: { type: 'agent_reasoning', text: 'super secret reasoning' } },
    { timestamp: at(10000), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 120 }, last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 120 }, model_context_window: 200000 } } },
    { timestamp: at(71000), type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-test', completed_at: start + 71000, duration_ms: 71000, time_to_first_token_ms: 3000, last_agent_message: 'super secret final' } }
  ];
  return {
    temporaryRoot,
    observedFile,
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
  assert.equal(task.timing.taskWallMs, 71000);
  assert.equal(task.timing.timeToFirstTokenMs, 3000);
  assert.equal(task.tokens.providerUsage.total_tokens, 120);
  assert.equal(task.tokens.confidence, 'actual');
  assert.equal(task.fileReads.length, 2);
  assert.ok(task.tokens.estimatedFileTokensRaw > task.tokens.estimatedFileTokensUnique);
  assert.equal(task.fileReads[1].duplicateOf, sample.observedFile);
  assert.equal(task.anomalies.some((anomaly) => anomaly.code === 'long_model_gap'), true);
  const serialized = JSON.stringify(task);
  assert.equal(serialized.includes('SECRET-FILE-CONTENT'), false);
  assert.equal(serialized.includes('super secret'), false);
  assert.equal(renderTaskMarkdown(task).includes('super secret'), false);
});

test('collector writes rebuildable task, event and report artifacts', () => {
  const sample = fixture();
  fs.writeFileSync(sample.transcriptPath, sample.content, 'utf8');
  const systemRoot = path.join(sample.temporaryRoot, 'system');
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
  assert.equal(fs.existsSync(path.join(systemRoot, '80-运行状态', 'task-observability', 'tasks', 'turn-test.json')), true);
  assert.equal(fs.existsSync(path.join(systemRoot, '80-运行状态', 'task-observability', 'events', '2026-07-13.jsonl')), true);
  assert.equal(fs.existsSync(path.join(systemRoot, '90-报告', 'task-observability', 'tasks', 'turn-test.md')), true);
  assert.equal(fs.existsSync(path.join(systemRoot, '90-报告', 'task-observability', 'latest.json')), true);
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
