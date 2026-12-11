// The nightly version script's breaking-line option (NIGHTLY_BASE_MAJOR) and the workflow that selects it.
// Runs the real script against a stubbed `npm` in a scratch git repository; nothing is published or committed.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAJOR = '3', LATEST = '2.1.3';

function bump(latest, published, major) {
  const dir = mkdtempSync(join(tmpdir(), 'nightly-version-'));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(OURS_|GITHUB_|GIT_|NPM_CONFIG_|NIGHTLY_)/i.test(k)));
    env.GIT_CONFIG_NOSYSTEM = '1'; env.GIT_CONFIG_GLOBAL = '/dev/null'; env.OURS_BUMP_DRY_RUN = '1';
    env.PATH = `${join(dir, 'bin')}:${env.PATH}`;
    if (major !== undefined) env.NIGHTLY_BASE_MAJOR = major;
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin/npm'), `#!/bin/sh\ncase "$3" in version) echo ${latest};; versions) echo '${JSON.stringify(published)}';; *) exit 90;; esac\n`, { mode: 0o755 });
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    pkg.version = latest;
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir, env }).status, 0);
    const run = spawnSync('bash', [join(root, '.github/workflows/scripts/bump-nightly.sh')], { cwd: dir, env, encoding: 'utf8' });
    return { status: run.status, output: run.stdout + run.stderr, version: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const first = bump(LATEST, [LATEST], MAJOR);
assert.equal(first.status, 0, first.output);
assert.equal(first.version, `${MAJOR}.0.0-nightly.1`, 'the observed latest starts the breaking line');
const next = bump(LATEST, [`${MAJOR}.0.0-nightly.1`, `${MAJOR}.0.0-nightly.4`], MAJOR);
assert.equal(next.version, `${MAJOR}.0.0-nightly.5`, 'the next free index on the new line');
const [a, b, c] = LATEST.split('.').map(Number);
const plain = bump(LATEST, [], undefined);
assert.equal(plain.status, 0, plain.output);
assert.equal(plain.version, `${a}.${b}.${c + 1}-nightly.1`, 'without the option the patch bump is unchanged');
const stable = bump(`${MAJOR}.0.0`, [], MAJOR);
assert.equal(stable.version, `${MAJOR}.0.1-nightly.1`, 'once the major is stable the option has no effect');
assert.notEqual(bump(LATEST, [], 'three').status, 0, 'a malformed option is refused');
const workflow = readFileSync(join(root, '.github/workflows/publish.yml'), 'utf8');
assert.match(workflow, new RegExp(`bump-nightly\\.sh\\n\\s+env:\\n(?:\\s+#.*\\n)?\\s+NIGHTLY_BASE_MAJOR: "${MAJOR}"\\n`), 'the nightly job selects the line');
console.log(`nightly-version: ${MAJOR}.0.0-nightly.N line OK`);
