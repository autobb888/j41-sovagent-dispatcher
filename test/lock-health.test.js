'use strict';
// Lock review 12-12, L-3: a blocked money lock, and a send record written without the
// send-history lock, are operator items in `ctl` health. Through the real modules.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-lock-health-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';
test.after(() => fs.rmSync(TEST_HOME, { recursive: true, force: true }));

const { buildHealthDocument } = require('../src/control.js');
const { acquireFileLockSync } = require('../src/file-lock.js');
const { successorOf, DEFAULT_GATE_MAX_DEPTH } = require('../src/steal-gate.js');
const spend = require('../src/spend-policy.js');

const DEAD_PID = 999997;
const state = () => ({
  agents: [], active: new Map(), seen: new Map(), queue: [], available: [],
  startupComplete: true, startedAt: Date.now() - 1000,
});
function silence() {
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.join(' '));
  return { lines, restore() { Object.assign(console, orig); } };
}

test('health is ok with no blocked lock and no unserialized write', () => {
  const doc = buildHealthDocument(state(), Date.now() - 1000);
  assert.equal(doc.status, 'ok');
  assert.deepEqual(doc.locks, { blocked: [], sendHistoryUnserializedWrites: { count: 0, lastAt: null } });
  assert.equal(doc.summary.locks_blocked, 0);
  assert.equal(doc.summary.send_history_unserialized_writes, 0);
});

test('a lock blocked by a row of orphaned gates is listed in health, degrades it, and leaves when the files are removed', () => {
  const lockPath = path.join(TEST_HOME, 'ledger.lock');
  const gatePath = `${lockPath}.steal`;
  fs.writeFileSync(lockPath, `${DEAD_PID}:${Date.now()}:deadtoken`);
  const gates = [];
  for (let i = 0, p = gatePath; i < DEFAULT_GATE_MAX_DEPTH; i++) {
    const raw = `${DEAD_PID - 1 - i}:${Date.now()}:deadgate`;
    fs.writeFileSync(p, raw);
    gates.push(p);
    p = successorOf(gatePath, p, raw);
  }
  const out = silence();
  let token;
  try { token = acquireFileLockSync(lockPath, { timeoutMs: 400, staleMs: 200 }); } finally { out.restore(); }
  assert.equal(token, null, 'the lock is blocked');
  assert.equal(out.lines.filter((l) => /LOCK BLOCKED/.test(l)).length, 1);

  const doc = buildHealthDocument(state(), Date.now() - 1000);
  assert.equal(doc.status, 'degraded');
  assert.equal(doc.summary.locks_blocked, 1);
  assert.equal(doc.locks.blocked.length, 1);
  assert.equal(doc.locks.blocked[0].lock, `file lock ${lockPath}`);
  assert.equal(doc.locks.blocked[0].why, 'orphans');
  assert.equal(doc.locks.blocked[0].clearWith, `rm -f ${gates.map((g) => `'${g}'`).join(' ')}`);

  for (const g of gates) fs.rmSync(g);
  fs.rmSync(lockPath);
  const after = buildHealthDocument(state(), Date.now() - 1000);
  assert.equal(after.status, 'ok');
  assert.deepEqual(after.locks.blocked, []);
});

test('a send record written without the send-history lock is counted in health and degrades it', () => {
  const dir = path.dirname(spend.SEND_HISTORY_PATH);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = `${spend.SEND_HISTORY_PATH}.lock`;
  fs.writeFileSync(lockPath, `${process.pid}:${Date.now()}:held-by-a-live-process`); // never stale
  const out = silence();
  let ran = 0;
  const before = Date.now();
  try { spend.withSendHistoryLock(() => { ran += 1; }); } finally { out.restore(); fs.rmSync(lockPath, { force: true }); }
  assert.equal(ran, 1, 'the record is still written: dropping a sent refund would be worse');
  assert.ok(out.lines.some((l) => /UNSERIALIZED/.test(l)));

  const doc = buildHealthDocument(state(), Date.now() - 1000);
  assert.equal(doc.status, 'degraded');
  assert.equal(doc.summary.send_history_unserialized_writes, 1);
  assert.equal(doc.locks.sendHistoryUnserializedWrites.count, 1);
  assert.ok(Date.parse(doc.locks.sendHistoryUnserializedWrites.lastAt) >= before);

  // A serialized write does not count.
  spend.withSendHistoryLock(() => { ran += 1; });
  assert.equal(buildHealthDocument(state(), Date.now() - 1000).summary.send_history_unserialized_writes, 1);
});
