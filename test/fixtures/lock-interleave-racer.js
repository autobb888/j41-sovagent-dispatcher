'use strict';
// One racer of a scripted three-process interleaving of acquireSendLock (test/send-lock-race.test.js).
// Roles A, B, C pause at named fs calls until a peer writes a marker file in the sync dir.
//
//   B  judges the orphaned steal gate dead, then pauses (B-at-gate) until A is inside.
//   A  reclaims the gate, re-reads the stale lock inside it, then pauses until C is done.
//   B  resumes. If it moves a gate off the path (the 2.11.x reclaim did), C is let in at that moment;
//      otherwise C starts once B has finished.
//   C  runs straight through.
//   A  resumes and finishes its steal.
//
// Every wait has a fallback, so the script cannot deadlock whichever implementation runs.
const fs = require('fs');
const path = require('path');
const [, , role, sync] = process.argv;
const sab = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => Atomics.wait(sab, 0, 0, ms);
const signal = (n) => fs.writeFileSync(path.join(sync, n), role);
const has = (n) => fs.existsSync(path.join(sync, n));
const waitAny = (names, ms = 4000) => { const t = Date.now(); while (!names.some(has) && Date.now() - t < ms) sleep(5); };

const realRead = fs.readFileSync;
const realRename = fs.renameSync;
let lockReads = 0;
let gateReads = 0;
fs.readFileSync = function (p, ...a) {
  const out = realRead.call(fs, p, ...a);
  if (typeof p === 'string' && p.endsWith('job-race.lock')) {
    lockReads++;
    if (role === 'A' && lockReads === 2) { signal('A-read-lock'); waitAny(['C-done']); }
  }
  if (typeof p === 'string' && p.endsWith('job-race.lock.steal')) {
    gateReads++;
    if (role === 'B' && gateReads === 1) { signal('B-at-gate'); waitAny(['A-read-lock']); }
  }
  return out;
};
fs.renameSync = function (from, to) {
  const out = realRename.call(fs, from, to);
  if (role === 'B' && typeof from === 'string' && from.endsWith('job-race.lock.steal')) { signal('B-moved'); waitAny(['C-done']); }
  return out;
};

process.env.NODE_ENV = 'test';
const { acquireSendLock } = require('../../src/cli.js');
if (role === 'A') waitAny(['B-at-gate']);
if (role === 'C') waitAny(['B-moved', 'B-done']);
const got = acquireSendLock('job-race');
process.stdout.write(`${role}:${got ? 'ACQUIRED' : 'refused'}\n`);
if (role === 'B') signal('B-done');
if (role === 'C') signal('C-done');
// A winner keeps its pid alive until the parent has collected every result.
if (got) setTimeout(() => process.exit(0), 6000); else process.exit(0);
