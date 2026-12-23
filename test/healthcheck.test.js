'use strict';
/**
 * 2.40.1, finding 9: every worker container showed as unhealthy. The check ran through a shell, which can't start a program
 * under the stock seccomp profile ("Cannot fork"); and what it ran could never fail, so it said nothing about the worker.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alive-'));
const FILE = path.join(dir, 'alive');

/** The command of a Dockerfile's HEALTHCHECK, in exec form, or null. */
function healthcheck(name) {
  const text = fs.readFileSync(path.join(ROOT, name), 'utf8').replace(/\\\n/g, ' ');
  const cmd = /^HEALTHCHECK\b.*?\bCMD\s+(.*)$/m.exec(text)[1];
  try { return JSON.parse(cmd); } catch { return null; }
}

test('both images check without a shell', () => {
  for (const name of ['Dockerfile.job-agent', 'Dockerfile.dispatcher']) {
    const cmd = healthcheck(name);
    assert.ok(Array.isArray(cmd), `${name}: exec form`);
    assert.equal(cmd[0], 'node');
  }
});

const check = () => {
  const args = healthcheck('Dockerfile.job-agent').slice(1).map((a) => a.replace(/^\/app\//, './'));
  return spawnSync(process.execPath, args, { cwd: path.join(ROOT, 'src'), env: { ...process.env, J41_ALIVE_FILE: FILE }, timeout: 20_000 }).status;
};

test('the check of the job image fails without a worker, and for one that no longer turns', () => {
  fs.rmSync(FILE, { force: true });
  assert.equal(check(), 1, 'no worker');
  fs.writeFileSync(FILE, '');
  assert.equal(check(), 0);
  const old = new Date(Date.now() - 2 * 60_000);
  fs.utimesSync(FILE, old, old);
  assert.equal(check(), 1, 'nothing for two minutes');
});

test('a worker shows that it turns, and one that is stuck stops showing it', async () => {
  fs.rmSync(FILE, { force: true });
  const script = `require(${JSON.stringify(path.join(ROOT, 'src', 'alive.js'))}).showAlive(${JSON.stringify(FILE)}, 50);
    setTimeout(() => { console.log('stuck'); const end = Date.now() + 1500; while (Date.now() < end); }, 400);`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  const born = await new Promise((r) => { child.stdout.once('data', () => r(fs.statSync(FILE).mtimeMs)); });
  await new Promise((r) => { setTimeout(r, 700); });
  assert.ok(fs.statSync(FILE).mtimeMs - born < 200, 'not touched while it is stuck');
  assert.equal(await new Promise((r) => { child.once('close', r); }), 0, 'and showing it keeps no worker from ending');
});

test('the real worker does it where the image says so, and nowhere else', () => {
  assert.match(fs.readFileSync(path.join(ROOT, 'Dockerfile.job-agent'), 'utf8'), /^ENV J41_ALIVE_FILE=\/tmp\//m);
  const start = (env) => spawnSync(process.execPath, [path.join(ROOT, 'src', 'job-agent.js')], { env: { PATH: process.env.PATH, HOME: dir, ...env }, encoding: 'utf8', timeout: 30_000 });
  fs.rmSync(FILE, { force: true });
  start({});
  assert.equal(fs.existsSync(FILE), false);
  start({ J41_ALIVE_FILE: FILE });
  assert.equal(fs.existsSync(FILE), true);
});
