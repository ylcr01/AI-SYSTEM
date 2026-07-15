import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const DEFAULT_OUTPUT_TAIL_BYTES = 4000;

function readTail(filePath, tailBytes) {
  const size = fs.statSync(filePath).size;
  const length = Math.min(size, tailBytes);
  const buffer = Buffer.alloc(length);
  if (length > 0) {
    const descriptor = fs.openSync(filePath, 'r');
    try {
      fs.readSync(descriptor, buffer, 0, length, size - length);
    } finally {
      fs.closeSync(descriptor);
    }
  }
  return {
    bytes: size,
    text: buffer.toString('utf8'),
    truncated: size > length
  };
}

export function runCommandWithTail(command, args = [], options = {}) {
  const captureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-check-output-'));
  const stdoutPath = path.join(captureRoot, 'stdout.log');
  const stderrPath = path.join(captureRoot, 'stderr.log');
  const tailBytes = Number.isInteger(options.tailBytes) && options.tailBytes > 0
    ? options.tailBytes
    : DEFAULT_OUTPUT_TAIL_BYTES;
  const spawnOptions = { ...options };
  delete spawnOptions.encoding;
  delete spawnOptions.stdio;
  delete spawnOptions.tailBytes;

  let stdoutDescriptor;
  let stderrDescriptor;
  try {
    stdoutDescriptor = fs.openSync(stdoutPath, 'w');
    stderrDescriptor = fs.openSync(stderrPath, 'w');
    let result;
    try {
      result = spawnSync(command, args, {
        ...spawnOptions,
        stdio: ['ignore', stdoutDescriptor, stderrDescriptor]
      });
    } finally {
      fs.closeSync(stdoutDescriptor);
      fs.closeSync(stderrDescriptor);
      stdoutDescriptor = undefined;
      stderrDescriptor = undefined;
    }

    const stdout = readTail(stdoutPath, tailBytes);
    const stderr = readTail(stderrPath, tailBytes);
    return {
      ...result,
      stderr: stderr.text,
      stderrBytes: stderr.bytes,
      stderrTruncated: stderr.truncated,
      stdout: stdout.text,
      stdoutBytes: stdout.bytes,
      stdoutTruncated: stdout.truncated
    };
  } finally {
    if (stdoutDescriptor !== undefined) {
      fs.closeSync(stdoutDescriptor);
    }
    if (stderrDescriptor !== undefined) {
      fs.closeSync(stderrDescriptor);
    }
    fs.rmSync(captureRoot, {
      force: true,
      maxRetries: 3,
      recursive: true,
      retryDelay: 50
    });
  }
}
