import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const collector = path.join(scriptDirectory, 'collect-task-observability.mjs');

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

try {
  const raw = await readStdin();
  const payload = JSON.parse(raw);
  const transcript = payload.transcript_path;
  const turnId = payload.turn_id;
  if (typeof transcript === 'string' && transcript && fs.existsSync(transcript)) {
    const childArgs = [collector, '--transcript', transcript];
    if (typeof turnId === 'string' && turnId) {
      childArgs.push('--turn-id', turnId);
    }
    const child = spawn(process.execPath, childArgs, {
      cwd: scriptDirectory,
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();
  }
} catch {
  // Observability must fail open and never block the Codex turn.
}

process.stdout.write(JSON.stringify({ continue: true }));
