'use strict';
// Final review lane B, M6: a sync lock held by a process of another pid namespace for over a
// minute (it died inside a microsecond section) fails fast with a clear-by-hand message, instead
// of spinning 5 s on the event loop on every call.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-stuck-lock-'));
const sg = require('../src/steal-gate');
const { acquireFileLockSync } = require('../src/file-lock');

const OTHER_NS = sg.PID_NS === '4026531836' ? '4026531837' : '4026531836';
const foreignToken = (ageMs) => `4242:${Date.now() - ageMs}:b0123456789abcdef:s${OTHER_NS}:abcdef`;
const lockIn = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-stuck-lock-')), name);

test('M6: a foreign holder older than a minute fails the sync acquire at once, naming the file', () => {
  const p = lockIn('x.lock');
  const held = foreignToken(5 * 60_000);
  fs.writeFileSync(p, held);
  const t0 = Date.now();
  assert.throws(() => acquireFileLockSync(p, { timeoutMs: 5000, staleMs: 2000 }), (e) => e.message.includes(`delete ${p}`) && /another pid namespace/.test(e.message));
  assert.ok(Date.now() - t0 < 1000, 'no 5 s spin');
  assert.equal(fs.readFileSync(p, 'utf8'), held, 'the lock is left as it was');
});

test('M6: a young foreign holder is still waited for (it may be inside its section)', () => {
  const p = lockIn('y.lock');
  fs.writeFileSync(p, foreignToken(1000));
  assert.equal(acquireFileLockSync(p, { timeoutMs: 300, staleMs: 100 }), null);
});

test('M6: the send-history lock does not wait 5 s for a stuck foreign holder, and does nothing without it', () => {
  const sp = require('../src/spend-policy');
  fs.mkdirSync(path.dirname(sp.SEND_HISTORY_PATH), { recursive: true });
  fs.writeFileSync(`${sp.SEND_HISTORY_PATH}.lock`, foreignToken(5 * 60_000));
  const t0 = Date.now();
  let ran = false;
  const got = sp.withSendHistoryLock(() => { ran = true; });
  assert.deepEqual([ran, got.ok], [false, false]);
  assert.ok(Date.now() - t0 < 1000, 'no 5 s wait');
  assert.match(got.reason, /another pid namespace.*delete .*send-history\.json\.lock and try again/);
});
