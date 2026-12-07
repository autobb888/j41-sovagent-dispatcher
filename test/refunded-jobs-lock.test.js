'use strict';
// Final review lane B, M2: refunded-jobs.json is written under its lock with a strict read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-refunded-lock-'));
process.env.HOME = HOME;
process.env.NODE_ENV = 'test';
const RACER = path.join(__dirname, 'fixtures', 'refunded-racer.js');

function run(startAt, prefix, count) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [RACER, String(startAt), prefix, String(count)], { env: { ...process.env, HOME }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.on('close', () => resolve(Number(out)));
  });
}

test('M2: two processes marking different refunds lose no id', async () => {
  const { REFUNDED_JOBS_PATH } = require('../src/cli.js');
  const startAt = Date.now() + 1500;
  const [a, b] = await Promise.all([run(startAt, 'a', 40), run(startAt, 'b', 40)]);
  assert.equal(a + b, 80);
  const ids = JSON.parse(fs.readFileSync(REFUNDED_JOBS_PATH, 'utf8'));
  assert.equal(new Set(ids).size, 80, `every id kept (got ${ids.length})`);
});

test('M2: an unreadable refunded-jobs.json is not overwritten, and the mark fails', () => {
  const { markJobRefunded } = require('../src/cli.js');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-refunded-bad-')), 'refunded-jobs.json');
  fs.writeFileSync(file, '["job-old-1", "job-old-2"'); // torn
  const orig = console.error; console.error = () => {};
  let ok;
  try { ok = markJobRefunded('job-new', file); } finally { console.error = orig; }
  assert.equal(ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), '["job-old-1", "job-old-2"', 'history kept as it was');
});
