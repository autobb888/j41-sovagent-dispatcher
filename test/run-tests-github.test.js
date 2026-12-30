'use strict';
// On GitHub nobody can read a run's log without signing in, only its notes. So there each red test writes a note of its own.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const RED = `const test = require('node:test');
test('goes well', () => {});
test('a red one: 50% off, twice', () => { throw new Error('first line\\nsecond line'); });
test('outer', async (t) => { await t.test('inner', () => { throw new Error('deep'); }); });
`;

function run(github, ...options) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-github-'));
  const file = path.join(folder, 'red.test.js');
  fs.writeFileSync(file, RED);
  const { NODE_TEST_CONTEXT: _inside, GITHUB_ACTIONS: _here, ...env } = process.env;
  try {
    const r = spawnSync(process.execPath, ['scripts/run-tests.js', ...options, file], { cwd: root, env: github ? { ...env, GITHUB_ACTIONS: 'true' } : env, encoding: 'utf8', timeout: 60_000 });
    return { status: r.status, text: r.stdout, notes: r.stdout.split('\n').filter((l) => l.startsWith('::')), file };
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

test('on GitHub each red test is one note with its file, its line and what it said, and the run is still red', () => {
  const r = run(true);
  assert.equal(r.status, 1);
  assert.equal(r.notes.length, 2, r.text);
  assert.match(r.notes[0], /^::error file=[^,]*red\.test\.js,line=3,title=a red one%3A 50%25 off%2C twice::.*first line%0Asecond line/);
  assert.match(r.notes[1], /title=inner::.*deep/);
  assert.match(r.text, /goes well/, 'the usual output stays');
});

test('at home, and with a reporter of your own, there are no notes', () => {
  assert.deepEqual(run(false).notes, []);
  assert.deepEqual(run(true, '--test-reporter=tap').notes, []);
});
