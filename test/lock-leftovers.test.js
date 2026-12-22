'use strict';
/**
 * What a killed process leaves beside a lock, and what an operator is told about a lock nobody here
 * can judge (review of 2.38.0: M1, M4, M5).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-leftovers-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';
const dir = path.join(TEST_HOME, '.j41', 'dispatcher');
const locks = path.join(dir, 'refund-locks');
fs.mkdirSync(locks, { recursive: true });

const cli = require('../src/cli.js');
const sg = require('../src/steal-gate');
const { removeLockLeftovers } = require('../src/lock-leftovers');
const { runDoctor } = require('../src/doctor');

const DEAD = 2 ** 22 + 1; // above the kernel's largest pid
const ns = sg.PID_NS ? `:s${sg.PID_NS}` : '';
const deadToken = (n) => `${DEAD}:0123456789ab:${1000 + n}${ns}`;
const LOCK = path.join(locks, 'job-1.lock');
/** `n` gates in a row whose owners died inside, as eight crashes leave them; returns their paths. */
function orphanGates(n, root = `${LOCK}.steal`) {
  const files = [];
  for (let i = 0, p = root; i < n; i++) {
    fs.writeFileSync(p, deadToken(i));
    files.push(p);
    p = sg.successorOf(root, p, deadToken(i));
  }
  return files;
}
const old = (f) => fs.utimesSync(f, new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
function hush(fn) {
  const real = { log: console.log, error: console.error, warn: console.warn };
  const said = [];
  for (const k of Object.keys(real)) console[k] = (...a) => said.push(a.join(' '));
  return Promise.resolve().then(fn).finally(() => Object.assign(console, real)).then(() => said.join('\n'));
}

test('M1: eight orphaned gates close a dead lock for good; the clean-up opens it again', async () => {
  fs.writeFileSync(LOCK, deadToken(99));
  const gates = orphanGates(8);
  await hush(() => assert.equal(cli.acquireSendLock('job-1'), false, 'blocked'));
  const r = removeLockLeftovers(dir);
  assert.equal(r.removed, 8);
  assert.deepEqual(gates.filter((f) => fs.existsSync(f)), []);
  assert.equal(cli.acquireSendLock('job-1'), true);
  cli.releaseSendLock('job-1');
  assert.deepEqual(fs.readdirSync(locks), [], 'nothing of its own is left');
});

test('M1: a gate or a lock file of a living process is never touched', () => {
  const gates = orphanGates(2);
  const live = sg.successorOf(`${LOCK}.steal`, gates[1], deadToken(1));
  fs.writeFileSync(live, `${process.ppid}:0123456789ab:${Date.now()}${ns}`);
  fs.writeFileSync(LOCK, `${process.ppid}:0123456789ab:${Date.now()}${ns}`);
  assert.equal(removeLockLeftovers(dir).removed, 0, 'somebody is inside: the whole row stays');
  assert.ok([...gates, live, LOCK].every((f) => fs.existsSync(f)));
  for (const f of [...gates, live, LOCK]) fs.unlinkSync(f);
});

test('M1: half-written files of dead processes go; young ones, live ones and other files stay', () => {
  const agents = path.join(dir, 'agents', 'agent-1');
  fs.mkdirSync(agents, { recursive: true });
  const f = (name) => { const p = path.join(agents, name); fs.writeFileSync(p, 'x'); return p; };
  const gone = f(`x.lock.tmp.${DEAD}.0123456789ab`);
  const live = f(`x.lock.tmp.${process.ppid}.0123456789ab`);
  const mine = f('keys.json.tmp.backup');
  [gone, live, mine].forEach(old);
  const young = f(`y.lock.tmp.${DEAD}.0123456789ab`);
  assert.equal(removeLockLeftovers(dir).removed, 1);
  assert.deepEqual([gone, live, mine, young].map((p) => fs.existsSync(p)), [false, true, true, true]);
  fs.rmSync(path.join(dir, 'agents'), { recursive: true });
});

test('M1: `doctor` cleans up when no dispatcher runs, and leaves everything when one does', async () => {
  const row = async () => (await runDoctor({ homedir: TEST_HOME, execSync: () => { throw new Error('no docker'); }, fetch: async () => { throw new Error('offline'); } })).checks.find((c) => c.id === 'locks');
  const gates = orphanGates(3);
  const sock = path.join(dir, 'control.sock');
  const server = net.createServer((c) => c.resume().end()).listen(sock);
  await new Promise((res) => server.once('listening', res));
  assert.equal((await row()).status, 'skip');
  assert.equal(gates.filter((f) => fs.existsSync(f)).length, 3);
  await new Promise((res) => server.close(res));
  const r = await row();
  assert.equal(r.status, 'pass');
  assert.match(r.detail, /3 /);
  assert.equal(gates.filter((f) => fs.existsSync(f)).length, 0);
});

test('M4: a send lock `1:<ms>` of an old dispatcher in a container says what to stop and which file to delete', async () => {
  fs.writeFileSync(LOCK, `1:${Date.now() - 3600e3}`);
  const said = await hush(() => assert.equal(cli.acquireSendLock('job-1'), false));
  assert.match(said, /stop every dispatcher and CLI using this ~\/\.j41/);
  assert.ok(said.includes(LOCK), said);
  fs.unlinkSync(LOCK);
  fs.writeFileSync(LOCK, `${process.ppid}:${Date.now()}`);
  const other = await hush(() => assert.equal(cli.acquireSendLock('job-1'), false));
  assert.doesNotMatch(other, /delete by hand/, 'a live process of this machine is simply waited for');
  fs.unlinkSync(LOCK);
});

test('M5: `refunds approve` while another process sends says to wait, not to unblock', async () => {
  const LEDGER = path.join(dir, 'pending-refunds.json');
  const buyer = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
  fs.writeFileSync(LEDGER, JSON.stringify({ 'job-1': { status: 'pending_approval', agentInfoId: 'agent-1', buyerAddress: buyer, orphan: { currency: 'VRSC', jobAmount: 1 }, refundAmount: 1, refundPercent: 100 } }));
  const marker = cli.refundInflightPath('job-1');
  const write = (pid) => fs.writeFileSync(marker, JSON.stringify({ jobId: 'job-1', amount: 1, currency: 'VRSC', buyerAddress: buyer, at: Date.now(), pid, nonce: '0123456789ab', ns: sg.PID_NS || undefined, running: true }));
  const state = { agents: [{ id: 'agent-1', identity: 'seller@', iAddress: 'iSELF', address: 'RSELF', wif: 'x' }], agentSessions: new Map(), emitEvent() {} };
  write(process.ppid);
  const live = await hush(() => cli.refundsApprove(state, 'job-1', { yes: true }, LEDGER));
  assert.match(live, /still running/);
  assert.doesNotMatch(live, /unblock/i);
  write(DEAD);
  const dead = await hush(() => cli.refundsApprove(state, 'job-1', { yes: true }, LEDGER));
  assert.match(dead, /unblock/i, 'a send that died keeps the advice');
});
