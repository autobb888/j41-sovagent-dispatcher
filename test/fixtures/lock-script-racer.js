'use strict';
// Scripted interleavings of acquireSendLock (test/send-lock-race.test.js). One process per role;
// roles pause at named fs calls until a peer (or the parent) writes a marker file in the sync dir.
// Every wait has a fallback, so no script can deadlock whichever implementation runs.
//
// usage: node lock-script-racer.js <script> <role> <syncDir> [cliPath]
//
// script "gate-left" (the reviewer's probe, round 1):
//   R  enters the root gate, pauses inside until Y has READ the gate's bytes, then takes the lock,
//      leaves the gate and exits at once (with R_RELEASE=1 it releases the lock first).
//   Y  reads R's live gate bytes, pauses until R has exited, so R then looks dead.
//   Z  starts after R exited: the root gate is free, so Z goes in and takes the lock.
//   Y  must not get in through a successor while Z is in the root gate.
//
// script "deep": as gate-left, with an orphan in between.
//   R  is inside the root gate; X and Y both read R's bytes; R takes the lock and exits.
//   X  judges R dead, creates the successor gate, and dies there (an orphan) before checking.
//   Y  judges R dead, finds X's orphan, goes one further; Z is in the root gate meanwhile.
//   Checking only the gate just before ours (X's orphan, unchanged) would let Y in.
//
// script "enoent": the lock is released while a contender is inside the gate.
//   A  judges the dead holder's lock stale; the parent then removes it (as if a peer stole it and
//      released). Inside the gate A reads ENOENT and pauses until B has taken the lock.
//   B  takes the free lock the plain way. A must not delete it.
const fs = require('fs');
const path = require('path');
const [, , script, role, sync, cliArg] = process.argv;
const cliPath = cliArg || path.join(__dirname, '..', '..', 'src', 'cli.js');
const sab = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => Atomics.wait(sab, 0, 0, ms);
const signal = (n) => fs.writeFileSync(path.join(sync, n), role);
const has = (n) => fs.existsSync(path.join(sync, n));
const waitAny = (names, ms = 20000) => { const t = Date.now(); while (!names.some(has) && Date.now() - t < ms) sleep(5); };
const waitAll = (names, ms = 20000) => { const t = Date.now(); while (!names.every(has) && Date.now() - t < ms) sleep(5); };

const realRead = fs.readFileSync;
const realLink = fs.linkSync;
let lockReads = 0;
let rootGateReads = 0;
fs.readFileSync = function (p, ...a) {
  let out; let thrown = null;
  try { out = realRead.call(fs, p, ...a); } catch (e) { thrown = e; }
  if (typeof p === 'string' && p.endsWith('job-race.lock')) {
    lockReads++;
    if (script === 'gate-left') {
      if (role === 'R' && lockReads === 2) { signal('R-inside'); waitAny(['Y-read-gate']); }
      if (role === 'Y' && lockReads === 2) { signal('Y-inside'); waitAny(['Z-done']); }
    }
    if (script === 'deep') {
      if (role === 'R' && lockReads === 2) { signal('R-inside'); waitAll(['X-read-gate', 'Y-read-gate']); }
      if (role === 'Y' && lockReads === 2) { signal('Y-inside'); waitAny(['Z-done']); }
    }
    if (script === 'enoent' && role === 'A') {
      if (lockReads === 1) { signal('A-judged'); waitAny(['lock-removed']); }
      if (lockReads === 2) { signal('A-inside'); waitAny(['B-done']); }
    }
  }
  if (typeof p === 'string' && p.endsWith('job-race.lock.steal')) {
    rootGateReads++;
    if (rootGateReads === 1) {
      if (script === 'gate-left' && role === 'Y') { signal('Y-read-gate'); waitAny(['R-exited']); }
      if (script === 'deep' && role === 'X') { signal('X-read-gate'); waitAny(['R-exited']); }
      if (script === 'deep' && role === 'Y') { signal('Y-read-gate'); waitAny(['X-exited']); }
    }
  }
  if (thrown) throw thrown;
  return out;
};
fs.linkSync = function (from, to) {
  const out = realLink.call(fs, from, to);
  // X dies inside the successor gate it just created, before any check after it.
  if (script === 'deep' && role === 'X' && /job-race\.lock\.steal\.[0-9a-f]{16}$/.test(String(to))) process.exit(0);
  return out;
};

process.env.NODE_ENV = 'test';
const cli = require(cliPath);
if (script === 'gate-left' && role === 'Y') waitAny(['R-inside']);
if (script === 'gate-left' && role === 'Z') waitAny(['Y-inside', 'Y-done']);
if (script === 'deep' && role === 'X') waitAny(['R-inside']);
if (script === 'deep' && role === 'Y') waitAny(['X-read-gate']);
if (script === 'deep' && role === 'Z') waitAny(['Y-inside', 'Y-done']);
if (script === 'enoent' && role === 'B') waitAny(['A-inside']);
const got = cli.acquireSendLock('job-race');
process.stdout.write(`${role}:${got ? 'ACQUIRED' : 'refused'}\n`);
if (role === 'R') {
  if (process.env.R_RELEASE === '1') cli.releaseSendLock('job-race');
  process.exit(0);
}
signal(`${role}-done`);
// A winner keeps its pid alive until the parent has collected every result.
if (got) setTimeout(() => process.exit(0), 6000); else process.exit(0);
