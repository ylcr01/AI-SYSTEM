import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runCommandWithTail } from '../40-脚本/lib/check-executor.mjs';

function createLargeOutputFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-large-output-'));
  const filePath = path.join(root, 'large-output.mjs');
  fs.writeFileSync(filePath, `
import fs from 'node:fs';
const size = Number(process.argv[2]);
fs.writeSync(1, Buffer.alloc(size, 65));
fs.writeSync(1, Buffer.from('STDOUT-END'));
fs.writeSync(2, Buffer.alloc(size, 66));
fs.writeSync(2, Buffer.from('STDERR-END'));
if (process.argv[3] === 'fail') process.exitCode = 7;
`);
  return { root, filePath };
}

test('large stdout and stderr bypass the child-process memory buffer', () => {
  const fixture = createLargeOutputFixture();
  try {
    const size = 4 * 1024 * 1024;
    const result = runCommandWithTail(process.execPath, [fixture.filePath, String(size)], {
      tailBytes: 4096,
      timeout: 10000,
      windowsHide: true
    });
    assert.equal(result.status, 0, result.error?.message);
    assert.equal(result.stdoutBytes, size + Buffer.byteLength('STDOUT-END'));
    assert.equal(result.stderrBytes, size + Buffer.byteLength('STDERR-END'));
    assert.equal(result.stdoutTruncated, true);
    assert.equal(result.stderrTruncated, true);
    assert.ok(Buffer.byteLength(result.stdout) <= 4096);
    assert.ok(Buffer.byteLength(result.stderr) <= 4096);
    assert.equal(result.stdout.endsWith('STDOUT-END'), true);
    assert.equal(result.stderr.endsWith('STDERR-END'), true);
  } finally {
    fs.rmSync(fixture.root, { force: true, recursive: true });
  }
});

test('large-output failures preserve the exit code and bounded tails', () => {
  const fixture = createLargeOutputFixture();
  try {
    const result = runCommandWithTail(process.execPath, [fixture.filePath, String(2 * 1024 * 1024), 'fail'], {
      tailBytes: 2048,
      timeout: 10000,
      windowsHide: true
    });
    assert.equal(result.status, 7);
    assert.equal(result.error, undefined);
    assert.equal(result.stdoutTruncated, true);
    assert.equal(result.stderrTruncated, true);
    assert.ok(Buffer.byteLength(result.stdout) <= 2048);
    assert.ok(Buffer.byteLength(result.stderr) <= 2048);
    assert.equal(result.stdout.endsWith('STDOUT-END'), true);
    assert.equal(result.stderr.endsWith('STDERR-END'), true);
  } finally {
    fs.rmSync(fixture.root, { force: true, recursive: true });
  }
});
