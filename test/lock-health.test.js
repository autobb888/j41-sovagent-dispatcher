'use strict';
// Lock review 12-12, L-3: a blocked money lock is an operator item in `ctl` health. Through the real modules. Payments that
// aren't in the list yet are in send-records.test.js.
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

test('health is ok with no blocked lock and no payment that waits for the list', () => {
  const doc = buildHealthDocument(state(), Date.now() - 1000);
  assert.equal(doc.status, 'ok');
  assert.deepEqual([doc.locks, doc.sendRecords], [{ blocked: [], sendHistoryUnserializedWrites: { count: 0, lastAt: null } }, { waiting: 0, unreadable: null }]);
  assert.equal(doc.summary.locks_blocked, 0);
  assert.deepEqual([doc.summary.send_records_waiting, doc.summary.send_history_unreadable], [0, false]);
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
