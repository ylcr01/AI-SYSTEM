import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existingFile, inferLocalRole } from '../40-脚本/lib/context-builder.mjs';

test('context entrypoints must stay inside the repository boundary', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-context-'));
  const repository = path.join(parent, 'repository');
  fs.mkdirSync(path.join(repository, '.ai'), { recursive: true });
  fs.writeFileSync(path.join(repository, '.ai', 'guide.md'), 'guide\n');
  fs.writeFileSync(path.join(parent, 'outside.md'), 'outside\n');

  assert.equal(
    existingFile(repository, '.ai/guide.md', '.ai'),
    path.join(repository, '.ai', 'guide.md')
  );
  assert.throws(
    () => existingFile(repository, '../outside.md'),
    /路径越界/
  );
  assert.throws(
    () => existingFile(repository, 'outside.md', '.ai'),
    /路径越界/
  );
});

test('an unregistered template can infer a supported role from its local manifest', () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rd-context-role-'));
  fs.mkdirSync(path.join(repository, '.ai'), { recursive: true });
  fs.writeFileSync(
    path.join(repository, '.ai', 'manifest.json'),
    JSON.stringify({ schemaVersion: 1, role: 'ops' })
  );

  assert.equal(inferLocalRole(repository), 'ops');

  fs.writeFileSync(
    path.join(repository, '.ai', 'manifest.json'),
    JSON.stringify({ schemaVersion: 1, role: 'unknown-role' })
  );
  assert.equal(inferLocalRole(repository), null);
});
