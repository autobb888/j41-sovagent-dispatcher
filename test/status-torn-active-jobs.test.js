'use strict';
// Hire-duration Task 2, fix round 2 (N3): `status` on the local runtime read active-jobs.json
// through loadActiveJobs, which (fix round 1, M2) throws on a torn file, so `status` crashed with a
// stack trace and showed nothing. It warns, naming the file, and shows the rest of the status.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');

function statusIn(activeJobs, runtime = 'local') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-status-torn-'));
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ runtime }));
  if (activeJobs != null) fs.writeFileSync(path.join(dir, 'active-jobs.json'), activeJobs);
  const env = { ...process.env, HOME: home, J41_API_URL: 'http://127.0.0.1:1', J41_ALLOW_INSECURE: '1' };
  delete env.NODE_ENV;
  const r = spawnSync(process.execPath, [CLI, 'status'], { env, encoding: 'utf8', timeout: 60_000 });
  fs.rmSync(home, { recursive: true, force: true });
  return { code: r.status, out: r.stdout, err: r.stderr, file: path.join(dir, 'active-jobs.json') };
}

test('N3: status (local runtime) with a torn active-jobs.json warns, naming the file, and shows the rest', () => {
  const r = statusIn('{"job-1": {"pid"');
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.err, /at .*cli\.js:\d+/, 'no stack trace');
  assert.ok((r.err + r.out).includes(r.file), `names the file:\n${r.err}${r.out}`);
  assert.match(r.err + r.out, /could not be read/i);
  assert.match(r.out, /Dispatcher Status/);
  assert.match(r.out, /Agents:/);
  assert.match(r.out, /Active jobs: unknown/, 'not "0": the count is not known');
  assert.match(r.out, /Queue: 0 pending/);
});

test('N3 control: a readable active-jobs.json shows its running jobs and no warning', () => {
  const r = statusIn(JSON.stringify({ 'job-live': { pid: process.pid, startedAt: Date.now() } }));
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Active jobs: 1\//);
  assert.match(r.out, /job-live: Running \(PID/);
  assert.doesNotMatch(r.err + r.out, /could not be read/i);
});
