import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from './lib/args.mjs';
import { SYSTEM_ROOT } from './lib/registry.mjs';
import {
  aggregateTasks,
  parseTranscript,
  renderAggregateMarkdown,
  renderTaskMarkdown
} from './lib/task-observability.mjs';
import { linkTaskObservability } from './lib/task-run.mjs';

const args = parseArgs(process.argv.slice(2));

function optionalValue(name) {
  const value = args[name];
  return value === undefined || value === true || value === '' ? null : String(value);
}

function numberValue(name, fallback) {
  const value = args[name];
  if (value === undefined) {
    return fallback;
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error('--' + name + ' 必须是非负数字');
  }
  return number;
}

function safeWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = filePath + '.tmp-' + process.pid;
  fs.writeFileSync(temporary, content, 'utf8');
  fs.renameSync(temporary, filePath);
}

function loadTasks(tasksDirectory) {
  if (!fs.existsSync(tasksDirectory)) {
    return [];
  }
  return fs.readdirSync(tasksDirectory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(tasksDirectory, entry.name), 'utf8'));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function dateOf(task) {
  return (task.startedAt ?? new Date().toISOString()).slice(0, 10);
}

function appendEvents(filePath, task, previous) {
  const previousIds = new Set((previous?.events ?? []).map((event) => event.eventId));
  const newEvents = task.events.filter((event) => !previousIds.has(event.eventId));
  const fingerprint = crypto.createHash('sha256')
    .update(task.events.map((event) => event.eventId).join('|'))
    .digest('hex');
  if (newEvents.length === 0) {
    return { fingerprint, appended: 0 };
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(
    filePath,
    newEvents.map((event) => JSON.stringify(event)).join('\n') + '\n',
    'utf8'
  );
  return { fingerprint, appended: newEvents.length };
}

async function readTranscriptWithRetry(transcriptPath, turnId, retries, delayMs) {
  let parsed = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const content = fs.readFileSync(transcriptPath, 'utf8');
    parsed = parseTranscript(content, { transcriptPath, turnId });
    const task = parsed.tasks[0];
    if (!turnId || !task || task.completeTrace || attempt === retries) {
      return parsed;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs * (attempt + 1)));
  }
  return parsed;
}

try {
  const started = performance.now();
  const transcript = optionalValue('transcript');
  if (!transcript) {
    throw new Error('缺少参数 --transcript');
  }
  const transcriptPath = path.resolve(transcript);
  if (!fs.existsSync(transcriptPath)) {
    throw new Error('转录文件不存在: ' + transcriptPath);
  }
  const turnId = optionalValue('turn-id');
  const retries = numberValue('retries', turnId ? 3 : 0);
  const delayMs = numberValue('delay-ms', turnId ? 500 : 0);
  const systemRoot = path.resolve(optionalValue('system-root') ?? SYSTEM_ROOT);
  const runtimeRoot = path.join(systemRoot, '80-运行状态');
  const stateRoot = path.join(runtimeRoot, 'task-observability');
  const reportRoot = path.join(systemRoot, '90-报告', 'task-observability');
  const tasksDirectory = path.join(stateRoot, 'tasks');
  const parsed = await readTranscriptWithRetry(transcriptPath, turnId, retries, delayMs);
  if (parsed.tasks.length === 0) {
    throw new Error(turnId ? '转录中未找到 turn-id: ' + turnId : '转录中没有任务');
  }

  let appendedEvents = 0;
  const taskRunLinks = [];
  for (const task of parsed.tasks) {
    task.source = {
      format: parsed.session.sourceFormat,
      transcriptPath: parsed.session.transcriptPath,
      transcriptSha256: parsed.session.transcriptSha256,
      invalidRows: parsed.session.invalidRows,
      collectorSchemaVersion: 1,
      eventDeduplication: 'deterministic eventId; repeated batches may be deduplicated by eventId'
    };
    const taskPath = path.join(tasksDirectory, task.turnId + '.json');
    let previous = null;
    try {
      previous = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
    } catch {
      // The summary is new or rebuildable after a partial write.
    }
    const eventPath = path.join(stateRoot, 'events', dateOf(task) + '.jsonl');
    const eventWrite = appendEvents(eventPath, task, previous);
    task.collectionFingerprint = eventWrite.fingerprint;
    task.timing.observerOverheadMs = Number((performance.now() - started).toFixed(2));
    const reportPath = path.join(reportRoot, 'tasks', task.turnId + '.md');
    safeWrite(taskPath, JSON.stringify(task, null, 2) + '\n');
    safeWrite(reportPath, renderTaskMarkdown(task));
    try {
      taskRunLinks.push(linkTaskObservability({
        stateRoot: runtimeRoot,
        observedTask: task,
        reportPath: taskPath
      }));
    } catch (error) {
      taskRunLinks.push({
        linked: [],
        skipped: [{ taskId: null, reason: error.message }]
      });
    }
    appendedEvents += eventWrite.appended;
  }

  const allTasks = loadTasks(tasksDirectory);
  const aggregate = aggregateTasks(allTasks);
  const aggregateMarkdown = renderAggregateMarkdown(aggregate, allTasks);
  safeWrite(path.join(reportRoot, 'latest.json'), JSON.stringify(aggregate, null, 2) + '\n');
  safeWrite(path.join(reportRoot, 'latest.md'), aggregateMarkdown);
  const today = new Date().toISOString().slice(0, 10);
  safeWrite(path.join(reportRoot, today + '.json'), JSON.stringify(aggregate, null, 2) + '\n');
  safeWrite(path.join(reportRoot, today + '.md'), aggregateMarkdown);

  console.log(JSON.stringify({
    ok: true,
    transcript: transcriptPath,
    collectedTasks: parsed.tasks.map((task) => task.turnId),
    linkedTaskRuns: taskRunLinks.flatMap((result) => result.linked),
    skippedTaskRunLinks: taskRunLinks.flatMap((result) => result.skipped),
    appendedEvents,
    stateRoot,
    reportRoot,
    observerOverheadMs: Number((performance.now() - started).toFixed(2))
  }, null, 2));
} catch (error) {
  console.error('任务观测采集失败: ' + error.message);
  process.exitCode = 1;
}
