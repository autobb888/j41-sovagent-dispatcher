'use strict';
/**
 * Fix round 1, M3 + I2: owner tokens (pid + boot nonce + pid namespace) and the exclusive
 * primitives in src/steal-gate.js, and what acquireSendLock makes of them.
 *
 * Docker runs the dispatcher as PID 1. After a crash and restart the new daemon is PID 1 again,
 * so a lock or gate naming pid 1 looked alive forever (kill(1, 0) is ourselves) and wedged that
 * refund. The nonce tells a previous run from this one.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-steal-gate-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const sg = require('../src/steal-gate');
const { acquireSendLock, releaseSendLock } = require('../src/cli.js');
const LOCKS = path.join(TEST_HOME, '.j41', 'dispatcher', 'refund-locks');
const lockFile = (id) => path.join(LOCKS, `${id}.lock`);
const OTHER_NONCE = sg.BOOT_NONCE === '0123456789abcdef' ? 'fedcba9876543210' : '0123456789abcdef';
const nsField = `s${sg.PID_NS || '-'}`;

test('parseOwner reads a token and a legacy "<pid>:<ms>"', () => {
  const t = sg.parseOwner(sg.ownerToken(1234));
  assert.equal(t.pid, process.pid);
  assert.equal(t.ts, 1234);
  assert.equal(t.nonce, sg.BOOT_NONCE);
  assert.equal(t.ns, sg.PID_NS);
  assert.deepEqual(sg.parseOwner('4242:99'), { pid: 4242, ts: 99, nonce: null, ns: null });
  // A legacy file-lock token's 16-hex random third field is NOT a nonce (no "b" prefix).
  assert.equal(sg.parseOwner('4242:99:0123456789abcdef').nonce, null);
});

test('M3: our pid with another nonce is a previous run (dead); with ours, alive; with none (legacy), alive', () => {
  assert.equal(sg.ownerAlive({ pid: process.pid, nonce: sg.BOOT_NONCE, ns: sg.PID_NS }), true);
  assert.equal(sg.ownerAlive({ pid: process.pid, nonce: OTHER_NONCE, ns: sg.PID_NS }), false);
  assert.equal(sg.ownerAlive({ pid: process.pid, nonce: null, ns: null }), true);
  assert.equal(sg.ownerAlive({ pid: 999999, nonce: null, ns: null }), false);
  assert.equal(sg.ownerAlive({ pid: null }), null);
});

test('M3: a token from another pid namespace is never judged dead (its pids are not ours to test)', { skip: sg.PID_NS ? false : 'no /proc/self/ns/pid here' }, () => {
  assert.equal(sg.ownerAlive({ pid: 999999, nonce: OTHER_NONCE, ns: '1' }), true);
  assert.equal(sg.ownerAlive({ pid: process.pid, nonce: OTHER_NONCE, ns: '1' }), true);
});

test('M3: a send lock left by a previous run with our pid (Docker PID 1 restart) is taken over', () => {
  fs.mkdirSync(LOCKS, { recursive: true });
  fs.writeFileSync(lockFile('job-pid1'), `${process.pid}:${Date.now()}:b${OTHER_NONCE}:${nsField}:aaaaaaaaaaaa`);
  assert.equal(acquireSendLock('job-pid1'), true);
  assert.ok(sg.ownedByMe(fs.readFileSync(lockFile('job-pid1'), 'utf8')));
  releaseSendLock('job-pid1');
  assert.equal(fs.existsSync(lockFile('job-pid1')), false);
});

test('M3: our own live lock (same pid, same nonce) is never taken, even by ourselves', () => {
  assert.equal(acquireSendLock('job-self'), true);
  assert.equal(acquireSendLock('job-self'), false);
  releaseSendLock('job-self');
});

test('M3: a dead pid in another namespace keeps its lock (fail closed)', { skip: sg.PID_NS ? false : 'no /proc/self/ns/pid here' }, () => {
  fs.mkdirSync(LOCKS, { recursive: true });
  fs.writeFileSync(lockFile('job-ns'), `999999:${Date.now()}:b${OTHER_NONCE}:s1:aaaaaaaaaaaa`);
  assert.equal(acquireSendLock('job-ns'), false);
  fs.rmSync(lockFile('job-ns'));
});

test('a gate left by a previous run with our pid is an orphan: the next steal goes past it', () => {
  fs.mkdirSync(LOCKS, { recursive: true });
  fs.writeFileSync(lockFile('job-gate1'), `999999:${Date.now()}`);
  const orphan = `${process.pid}:${Date.now()}:b${OTHER_NONCE}:${nsField}:bbbbbbbbbbbb`;
  fs.writeFileSync(`${lockFile('job-gate1')}.steal`, orphan);
  assert.equal(acquireSendLock('job-gate1'), true);
  assert.equal(fs.readFileSync(`${lockFile('job-gate1')}.steal`, 'utf8'), orphan, 'the orphan is left untouched');
  releaseSendLock('job-gate1');
});

test('releaseSendLock removes only a lock this process holds', () => {
  fs.mkdirSync(LOCKS, { recursive: true });
  const other = `${process.pid}:${Date.now()}:b${OTHER_NONCE}:${nsField}:cccccccccccc`;
  fs.writeFileSync(lockFile('job-rel'), other);
  const warn = console.warn;
  console.warn = () => {};
  try { releaseSendLock('job-rel'); } finally { console.warn = warn; }
  assert.equal(fs.readFileSync(lockFile('job-rel'), 'utf8'), other);
  fs.rmSync(lockFile('job-rel'));
});

test('publishExclusive: exclusive with link, and still exclusive where hard links are refused', () => {
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'pub-'));
  const f = path.join(dir, 'x');
  assert.equal(sg.publishExclusive(f, 'one'), true);
  assert.equal(sg.publishExclusive(f, 'two'), false);
  assert.equal(fs.readFileSync(f, 'utf8'), 'one');
  const realLink = fs.linkSync;
  fs.linkSync = () => { throw Object.assign(new Error('nope'), { code: 'EPERM' }); };
  try {
    const g = path.join(dir, 'y');
    assert.equal(sg.publishExclusive(g, 'three'), true);
    assert.equal(sg.publishExclusive(g, 'four'), false);
    assert.equal(fs.readFileSync(g, 'utf8'), 'three');
  } finally { fs.linkSync = realLink; }
  assert.deepEqual(fs.readdirSync(dir).sort(), ['x', 'y'], 'no temp files left');
});

test('replaceIfUnchanged replaces only the bytes it was given, and never an absent file', () => {
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'rep-'));
  const f = path.join(dir, 'e');
  fs.writeFileSync(f, 'old');
  assert.equal(sg.replaceIfUnchanged(f, 'other', 'new'), false);
  assert.equal(fs.readFileSync(f, 'utf8'), 'old');
  assert.equal(sg.replaceIfUnchanged(f, 'old', 'new'), true);
  assert.equal(fs.readFileSync(f, 'utf8'), 'new');
  assert.equal(sg.replaceIfUnchanged(path.join(dir, 'none'), '', 'x'), false);
  assert.equal(fs.existsSync(path.join(dir, 'none')), false);
});

test('M9: the send-history lock never deletes a gate whose owner is alive, however old the gate is', () => {
  const { withSendHistoryLock, SEND_HISTORY_PATH } = require('../src/spend-policy.js');
  const lockPath = `${SEND_HISTORY_PATH}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadLock = `999999:${Date.now()}`;
  fs.writeFileSync(lockPath, deadLock); // a dead holder's lock
  const liveGate = `${process.pid}.slowpeer0000`;      // a peer inside the gate, slow (pre-token format)
  fs.writeFileSync(`${lockPath}.steal`, liveGate);
  const old = (Date.now() - 60_000) / 1000;
  fs.utimesSync(`${lockPath}.steal`, old, old);
  const err = console.error;
  console.error = () => {};
  let ran = false;
  try { withSendHistoryLock(() => { ran = true; }); } finally { console.error = err; }
  assert.ok(ran);
  assert.equal(fs.readFileSync(`${lockPath}.steal`, 'utf8'), liveGate, 'the live peer\'s gate is still there');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), deadLock, 'the stale lock was not taken over past a live gate');
  fs.rmSync(`${lockPath}.steal`);
  fs.rmSync(lockPath);
});

test('file-lock: an orphaned gate is gone past, never moved or deleted (same rule as the send lock)', () => {
  const { acquireFileLockSync, releaseFileLock } = require('../src/file-lock.js');
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'fl-'));
  const lockPath = path.join(dir, 'meter.lock');
  fs.writeFileSync(lockPath, `999999:${Date.now()}:0123456789abcdef`);
  const orphan = `999998:${Date.now()}:999998.deadbeefcafe`;
  fs.writeFileSync(`${lockPath}.steal`, orphan);
  const token = acquireFileLockSync(lockPath, { timeoutMs: 3000, staleMs: 1000 });
  assert.ok(token, 'the dead holder\'s lock is taken over');
  assert.equal(fs.readFileSync(`${lockPath}.steal`, 'utf8'), orphan, 'the orphan gate is untouched');
  assert.equal(releaseFileLock(lockPath, token), true);
});

test('leaveStealGate removes only a gate that still holds its own token', () => {
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'leave-'));
  const root = path.join(dir, 'x.lock.steal');
  const gate = sg.enterStealGate(root);
  assert.ok(gate);
  const peer = `${process.pid}:${Date.now()}:b${OTHER_NONCE}:${nsField}:dddddddddddd`;
  fs.writeFileSync(root, peer); // replaced meanwhile (an older dispatcher reclaiming by rename)
  sg.leaveStealGate(gate);
  assert.equal(fs.readFileSync(root, 'utf8'), peer, 'another process\'s gate is left in place');
  const own = sg.enterStealGate(path.join(dir, 'y.lock.steal'));
  sg.leaveStealGate(own);
  assert.equal(fs.existsSync(own.path), false);
});

test('takeOverStaleLock reports success only when the lock reads back as ours', () => {
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'readback-'));
  const lockPath = path.join(dir, 'z.lock');
  fs.writeFileSync(lockPath, '999999:1');
  const peer = '999998:2:b0123456789abcdef:s-:eeeeeeeeeeee';
  const realRename = fs.renameSync;
  // A writer that does not use the gate (an older dispatcher) replaces the lock right after our rename.
  fs.renameSync = (from, to) => { realRename.call(fs, from, to); if (to === lockPath) fs.writeFileSync(lockPath, peer); };
  let got;
  try { got = sg.takeOverStaleLock(lockPath, sg.ownerToken(), () => true); } finally { fs.renameSync = realRename; }
  assert.equal(got, false);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), peer);
  // And with nobody interfering it is ours.
  fs.writeFileSync(lockPath, '999999:1');
  const t = sg.ownerToken();
  assert.equal(sg.takeOverStaleLock(lockPath, t, () => true), true);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), t);
});
