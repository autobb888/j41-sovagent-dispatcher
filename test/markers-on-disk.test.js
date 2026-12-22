'use strict';
// Final review lane B, M1: a payment's note and a refund marker are on disk before money moves:
// the content is fsynced before it is renamed or linked into place, and the directory after.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-durable-'));
process.env.NODE_ENV = 'test';

/** Record open/fsync/rename/link in order, by path, while fn runs. */
function trace(fn) {
  const ev = [];
  const fdPath = new Map();
  const orig = { openSync: fs.openSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync, linkSync: fs.linkSync, closeSync: fs.closeSync };
  fs.openSync = function (p, ...rest) { const fd = orig.openSync.call(fs, p, ...rest); fdPath.set(fd, String(p)); return fd; };
  fs.fsyncSync = function (fd) { ev.push(['fsync', fdPath.get(fd)]); return orig.fsyncSync.call(fs, fd); };
  fs.renameSync = function (a, b) { ev.push(['rename', String(a), String(b)]); return orig.renameSync.call(fs, a, b); };
  fs.linkSync = function (a, b) { ev.push(['link', String(a), String(b)]); return orig.linkSync.call(fs, a, b); };
  let out;
  try { out = fn(); } finally { if (!(out instanceof Promise)) Object.assign(fs, orig); }
  return { out: out instanceof Promise ? out.finally(() => Object.assign(fs, orig)) : out, ev };
}

function assertDurable(ev, finalPath, how) {
  const at = ev.findIndex((e) => e[0] === how && e[2] === finalPath);
  assert.ok(at > -1, `${how} into ${finalPath} not seen: ${JSON.stringify(ev)}`);
  const src = ev[at][1];
  assert.ok(ev.slice(0, at).some((e) => e[0] === 'fsync' && e[1] === src), `the content (${src}) is fsynced before the ${how}`);
  assert.ok(ev.slice(at + 1).some((e) => e[0] === 'fsync' && e[1] === path.dirname(finalPath)), 'the directory is fsynced after it');
}

test('a payment that 2.38.0 had on file is in our note, on the disk itself, before its entry goes', async () => {
  const { settleTold } = require('../src/hire-payment');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-taken-over-'));
  const old = path.join(base, 'agents', 'buyer-1', 'unrecorded-payments.json');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, JSON.stringify({ 'job-1': { txid: 'ab'.repeat(32), amount: 1, at: Date.now() } }));
  const { out, ev } = trace(() => settleTold({ dir: path.join(base, 'payments'), jobId: 'job-1', buyer: 'buyer-1' }));
  assert.equal(await out, null);
  const note = path.join(base, 'payments', 'job-1.json');
  assertDurable(ev, note, 'rename');
  assertDurable(ev, old, 'rename');
  const at = (file, how) => ev.findIndex((e) => e[0] === how && e.at(-1) === file);
  assert.ok(ev.findIndex((e, i) => i > at(note, 'rename') && e[0] === 'fsync' && e[1] === path.dirname(note)) < at(old, 'rename'));
});

test('M1: the refund marker (both writers) is on disk before the send', () => {
  const cli = require('../src/cli.js');
  const a = trace(() => cli.createRefundInflight('job-a', { amount: 1 }));
  assert.equal(a.out, true);
  assertDurable(a.ev, cli.refundInflightPath('job-a'), 'link');
  const b = trace(() => cli.markRefundInflight('job-b', { amount: 1 }));
  assertDurable(b.ev, cli.refundInflightPath('job-b'), 'rename');
});

test('M1: ordinary lock files do not pay for an fsync', () => {
  const sg = require('../src/steal-gate');
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-durable-lock-')), 'x.lock');
  const { ev } = trace(() => sg.publishExclusive(p, 'token'));
  assert.equal(ev.filter((e) => e[0] === 'fsync').length, 0);
});
