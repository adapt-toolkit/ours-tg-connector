// The publish workflow's MUFL compile steps must run a present compile script regardless of its permission
// bits: a checked-out 0644 script is compiled, never silently skipped.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflow = readFileSync(join(root, '.github/workflows/publish.yml'), 'utf8');
const steps = workflow.split('\n').filter(line => line.includes('compile-mufl.sh'))
  .map(line => line.replace(/^\s*run:\s*/, '').trim());
assert.equal(steps.length, 3, 'test, stable and nightly jobs each have one compile step');

for (const [index, command] of steps.entries()) {
  for (const mode of [0o644, 0o664]) {
    const dir = mkdtempSync(join(tmpdir(), 'tg-workflow-compile-'));
    try {
      mkdirSync(join(dir, 'scripts'), { mode: 0o775 });
      chmodSync(join(dir, 'scripts'), 0o775);
      writeFileSync(join(dir, 'scripts/compile-mufl.sh'), '#!/usr/bin/env bash\necho compiled > compiled.marker\n');
      chmodSync(join(dir, 'scripts/compile-mufl.sh'), mode);
      const run = spawnSync('bash', ['-ec', command], { cwd: dir, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.ok(existsSync(join(dir, 'compiled.marker')), `step ${index} compiled a ${mode.toString(8)} script`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  // Without a compile script (a repo with no MUFL sources) the step is a no-op.
  const empty = mkdtempSync(join(tmpdir(), 'tg-workflow-compile-'));
  try {
    const run = spawnSync('bash', ['-ec', command], { cwd: empty, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  } finally { rmSync(empty, { recursive: true, force: true }); }
}
console.log('workflow-compile: ok');
