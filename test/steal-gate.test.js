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

test('M3: a dead pid in another namespace keeps its lock (fail closed), and says so with the files to delete', { skip: sg.PID_NS ? false : 'no /proc/self/ns/pid here' }, () => {
  fs.mkdirSync(LOCKS, { recursive: true });
  fs.writeFileSync(lockFile('job-ns'), `999999:${Date.now()}:b${OTHER_NONCE}:s1:aaaaaaaaaaaa`);
  const said = [];
  const log = console.log;
  console.log = (...a) => said.push(a.join(' '));
  try { assert.equal(acquireSendLock('job-ns'), false); } finally { console.log = log; }
  const text = said.join('\n');
  assert.match(text, /another pid namespace \(1\)/, 'fix round 2, M3: names the namespace case');
  assert.ok(text.includes(lockFile('job-ns')), text);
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

test('minor: steal-gate exports no unused replaceIfUnchanged', () => {
  assert.equal(sg.replaceIfUnchanged, undefined);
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

// ── Fix round 2, M3: a Docker restart is a new pid namespace ──
// Every container start gets a new pid namespace, so a crashed daemon's lock, gate or "running"
// marker (written in the old container's namespace) read as alive forever. The daemon now records
// each boot (namespace + nonce + pid + time) in ~/.j41/dispatcher/daemon-boots.json. A namespace
// that an EARLIER daemon boot ran in as PID 1, and that is neither ours nor the latest boot's, is
// gone (PID 1 of a namespace exiting ends every process in it); its tokens are dead. Any other
// namespace (a host CLI, another container) stays fail-closed.

const BOOTS = path.join(TEST_HOME, '.j41', 'dispatcher', 'daemon-boots.json');
const OLD_NS = '4026599001';
const NEWER_NS = '4026599002';
const writeBoots = (boots) => { fs.mkdirSync(path.dirname(BOOTS), { recursive: true }); fs.writeFileSync(BOOTS, JSON.stringify({ boots })); };
const boot = (ns, pid = 1, bootTime = 1) => ({ ns, nonce: OTHER_NONCE, pid, bootTime });
const NS_SKIP = { skip: sg.PID_NS ? false : 'no /proc/self/ns/pid here' };

test('M3 r2: a token from an earlier daemon boot\'s namespace (a container that exited) is dead', NS_SKIP, () => {
  // Fix round 3, N-R2-2: written by that boot's daemon (its pid and nonce), before the next boot.
  writeBoots([boot(OLD_NS, 1, 1000), boot(NEWER_NS, 1, 2000)]);
  try {
    assert.equal(sg.ownerAlive({ pid: 1, nonce: OTHER_NONCE, ns: OLD_NS, ts: 1500 }), false);
  } finally { fs.rmSync(BOOTS, { force: true }); }
});

test('M3 r2: an unknown namespace (a host CLI, another container) stays alive', NS_SKIP, () => {
  writeBoots([boot(OLD_NS, 1, 1), boot(NEWER_NS, 1, 2)]);
  try {
    assert.equal(sg.ownerAlive({ pid: 999999, nonce: OTHER_NONCE, ns: '4026599999' }), true);
  } finally { fs.rmSync(BOOTS, { force: true }); }
  assert.equal(sg.ownerAlive({ pid: 999999, nonce: OTHER_NONCE, ns: OLD_NS }), true, 'no boots file: nothing is known, fail closed');
});

test('M3 r2: the latest boot\'s namespace stays alive (it may be the running daemon)', NS_SKIP, () => {
  writeBoots([boot(OLD_NS, 1, 1), boot(NEWER_NS, 1, 2)]);
  try {
    assert.equal(sg.ownerAlive({ pid: 1, nonce: OTHER_NONCE, ns: NEWER_NS }), true);
  } finally { fs.rmSync(BOOTS, { force: true }); }
});

test('M3 r2: a namespace an earlier boot shares with the latest one (a reused id) stays alive', NS_SKIP, () => {
  // Round 3: even a token that would read as the earlier boot's daemon's own (its pid and nonce,
  // older than the next boot): the running daemon's namespace is never judged by an earlier boot.
  writeBoots([boot(OLD_NS, 1, 1000), boot(NEWER_NS, 1, 2000), { ...boot(OLD_NS, 1, 3000), nonce: 'cccccccccccccccc' }]);
  try {
    assert.equal(sg.ownerAlive({ pid: 1, nonce: OTHER_NONCE, ns: OLD_NS, ts: 1500 }), true);
  } finally { fs.rmSync(BOOTS, { force: true }); }
});

test('M3 r2: an earlier boot that was not PID 1 (a daemon on the host, whose namespace lives on) is not judged by namespace', NS_SKIP, () => {
  // Round 3: even a token written before that boot's last heartbeat and before the next boot.
  writeBoots([{ ...boot(OLD_NS, 4242, 1000), lastSeen: 1800 }, boot(NEWER_NS, 1, 2000)]);
  try {
    assert.equal(sg.ownerAlive({ pid: 999999, nonce: 'dddddddddddddddd', ns: OLD_NS, ts: 1500 }), true);
  } finally { fs.rmSync(BOOTS, { force: true }); }
});

test('M3 r2: an unreadable boots file judges nothing dead', NS_SKIP, () => {
  fs.mkdirSync(path.dirname(BOOTS), { recursive: true });
  fs.writeFileSync(BOOTS, '{ torn');
  try {
    assert.equal(sg.ownerAlive({ pid: 1, nonce: OTHER_NONCE, ns: OLD_NS }), true);
  } finally { fs.rmSync(BOOTS, { force: true }); }
});

test('M3 r2: a send lock left in an earlier daemon boot\'s namespace is taken over', NS_SKIP, () => {
  const t = Date.now();
  writeBoots([boot(OLD_NS, 1, t - 5000), boot(NEWER_NS, 1, t)]);
  fs.mkdirSync(LOCKS, { recursive: true });
  fs.writeFileSync(lockFile('job-oldns'), `1:${t - 1000}:b${OTHER_NONCE}:s${OLD_NS}:aaaaaaaaaaaa`);
  try {
    assert.equal(acquireSendLock('job-oldns'), true);
    releaseSendLock('job-oldns');
  } finally { fs.rmSync(BOOTS, { force: true }); }
});

test('M3 r2: recordDaemonBoot appends this boot and keeps the last 16; an unreadable file starts afresh', () => {
  try {
    writeBoots(Array.from({ length: 20 }, (_, i) => boot(String(4026500000 + i), 1, i)));
    const kept = sg.recordDaemonBoot({ now: 1000 });
    assert.equal(kept.length, 16);
    const last = kept[kept.length - 1];
    assert.deepEqual(last, { ns: sg.PID_NS, nonce: sg.BOOT_NONCE, pid: process.pid, bootTime: 1000 });
    assert.deepEqual(JSON.parse(fs.readFileSync(BOOTS, 'utf8')).boots, kept, 'written');
    assert.equal(kept[0].ns, String(4026500000 + 5), 'the oldest went');
    fs.writeFileSync(BOOTS, '{ torn');
    const warn = console.warn;
    const said = [];
    console.warn = (...a) => said.push(a.join(' '));
    let fresh;
    try { fresh = sg.recordDaemonBoot({ now: 2000 }); } finally { console.warn = warn; }
    assert.deepEqual(fresh, [{ ns: sg.PID_NS, nonce: sg.BOOT_NONCE, pid: process.pid, bootTime: 2000 }]);
    assert.ok(said.some((l) => /daemon-boots\.json/.test(l)), said.join('\n'));
  } finally {
    fs.rmSync(BOOTS, { force: true });
    sg._resetDaemonBoot();
  }
});

test('M3 r2: a legacy "<pid>:<ms>" token naming pid 1 from before this boot is dead to the daemon only', () => {
  sg._resetDaemonBoot();
  const legacy = { pid: 1, ts: 500, nonce: null, ns: null };
  assert.equal(sg.ownerAlive(legacy), true, 'not the daemon: as before (pid 1 exists)');
  try {
    sg.recordDaemonBoot({ now: 1000 });
    assert.equal(sg.ownerAlive(legacy), false, 'the daemon: a pre-upgrade daemon running as PID 1 is gone');
    assert.equal(sg.ownerAlive({ ...legacy, ts: 1500 }), true, 'written after this boot: not a predecessor');
    assert.equal(sg.ownerAlive({ ...legacy, ts: null }), true, 'no time: cannot tell');
    assert.equal(sg.ownerAlive({ pid: process.pid, ts: 500, nonce: null, ns: null }), true, 'a legacy token naming another pid is judged as before');
    assert.equal(sg.ownerAlive({ pid: 1, ts: 500, nonce: OTHER_NONCE, ns: sg.PID_NS }), process.pid === 1 ? false : true, 'a token with a nonce is not legacy');
  } finally {
    fs.rmSync(BOOTS, { force: true });
    sg._resetDaemonBoot();
  }
});

test('M3 r2: `start` records its boot right after the pid file, before the crash recovery and the boot refund drain', () => {
  const CLI = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const pidFile = CLI.indexOf('fs.writeFileSync(PID_FILE, String(process.pid));');
  const rec = CLI.indexOf("require('./steal-gate').recordDaemonBoot();");
  assert.ok(pidFile > 0 && rec > pidFile, 'after the pid file');
  assert.ok(rec < CLI.indexOf('await bootRefundDrain(state);'), 'before the boot drain takes refund locks');
  assert.ok(rec < CLI.indexOf('await handleCrashRecovery(state);'), 'before crash recovery');
});

// ── Fix round 3, N-R2-2: Linux reuses pid-namespace inode numbers ──
// A later container (`docker compose run`, `docker run -v ~/.j41...`) can be born in an earlier
// boot's freed namespace inode, and its live tokens read as that dead boot's. A token counts as dead
// under the earlier-boot rule only when it is OLDER than the bootTime of the boot that followed the
// matching earlier boot, and it was written by that boot's daemon itself (its pid and nonce) or no
// later than that boot's last heartbeat (lastSeen): either way it was written while the namespace
// was still that daemon's, and so by a process that ended with it.

const NX = 'aaaaaaaaaaaaaaaa';
const NW = 'bbbbbbbbbbbbbbbb';
const bootN = (ns, bootTime, nonce = NX, extra = {}) => ({ ns, nonce, pid: 1, bootTime, ...extra });

test('N-R2-2: the reviewer\'s case: a token written now in an earlier boot\'s (reused) namespace is alive', NS_SKIP, () => {
  writeBoots([bootN(OLD_NS, 1000), bootN(NEWER_NS, 2000, NW)]);
  try {
    const now = Date.now();
    assert.equal(sg.ownerAlive({ pid: 1, nonce: OTHER_NONCE, ns: OLD_NS, ts: now }), true, 'a new container in the reused inode');
    assert.equal(sg.ownerAlive({ pid: 1, nonce: NX, ns: OLD_NS, ts: now }), true, 'newer than the next boot: never judged by the old boot');
  } finally { fs.rmSync(BOOTS, { force: true }); }
});

test('N-R2-2: the daemon\'s own token is dead only if older than the next boot, and only with a time', NS_SKIP, () => {
  writeBoots([bootN(OLD_NS, 1000), bootN(NEWER_NS, 2000, NW)]);
  try {
    assert.equal(sg.ownerAlive({ pid: 1, nonce: NX, ns: OLD_NS, ts: 1500 }), false);
    assert.equal(sg.ownerAlive({ pid: 1, nonce: NX, ns: OLD_NS, ts: 2500 }), true);
    assert.equal(sg.ownerAlive({ pid: 1, nonce: NX, ns: OLD_NS, ts: null }), true, 'no time: cannot tell');
    assert.equal(sg.ownerAlive({ pid: 7, nonce: NX, ns: OLD_NS, ts: 1500 }), true, 'another pid with that nonce is not the daemon');
    assert.equal(sg.ownerAlive({ pid: 1, nonce: OTHER_NONCE, ns: OLD_NS, ts: 1500 }), true, 'pid 1 with another nonce: another container\'s init, born into the freed number');
  } finally { fs.rmSync(BOOTS, { force: true }); }
});

test('N-R2-2: another process of the dead boot\'s namespace is dead only if written no later than that boot\'s last heartbeat', NS_SKIP, () => {
  try {
    writeBoots([bootN(OLD_NS, 1000, NX, { lastSeen: 1800 }), bootN(NEWER_NS, 2000, NW)]);
    assert.equal(sg.ownerAlive({ pid: 77, nonce: OTHER_NONCE, ns: OLD_NS, ts: 1500 }), false, 'a `docker exec` CLI of that container');
    assert.equal(sg.ownerAlive({ pid: 77, nonce: OTHER_NONCE, ns: OLD_NS, ts: 1900 }), true, 'after the last heartbeat: maybe a reused namespace');
    writeBoots([bootN(OLD_NS, 1000), bootN(NEWER_NS, 2000, NW)]);
    assert.equal(sg.ownerAlive({ pid: 77, nonce: OTHER_NONCE, ns: OLD_NS, ts: 1500 }), true, 'no heartbeat recorded: cannot tell');
  } finally { fs.rmSync(BOOTS, { force: true }); }
});

test('N-R2-2: with a namespace two earlier boots shared, each boot is judged by the boot after it', NS_SKIP, () => {
  writeBoots([bootN(OLD_NS, 1000, NX, { lastSeen: 1500 }), bootN(NEWER_NS, 2000, NW), bootN(OLD_NS, 3000, 'cccccccccccccccc', { lastSeen: 3800 }), bootN('4026599003', 4000, 'dddddddddddddddd')]);
  try {
    assert.equal(sg.ownerAlive({ pid: 1, nonce: 'cccccccccccccccc', ns: OLD_NS, ts: 3500 }), false, 'the second boot\'s daemon');
    assert.equal(sg.ownerAlive({ pid: 9, nonce: OTHER_NONCE, ns: OLD_NS, ts: 2500 }), false, 'before the second boot took the inode: its holder was gone');
    assert.equal(sg.ownerAlive({ pid: 9, nonce: OTHER_NONCE, ns: OLD_NS, ts: 3900 }), true, 'after the second boot\'s last heartbeat');
  } finally { fs.rmSync(BOOTS, { force: true }); }
});

test('N-R2-2: a daemon\'s own token is judged by the boot right after it, not by the latest one', NS_SKIP, () => {
  writeBoots([bootN(OLD_NS, 1000), bootN(NEWER_NS, 2000, NW), bootN('4026599003', 3000, 'cccccccccccccccc')]);
  try {
    assert.equal(sg.ownerAlive({ pid: 1, nonce: NX, ns: OLD_NS, ts: 1500 }), false);
    assert.equal(sg.ownerAlive({ pid: 1, nonce: NX, ns: OLD_NS, ts: 2500 }), true, 'newer than its successor boot: not that daemon\'s');
  } finally { fs.rmSync(BOOTS, { force: true }); }
});

test('N-R2-2: touchDaemonBoot sets lastSeen on this process\'s boot only, and writes nothing without one', () => {
  try {
    sg._resetDaemonBoot();
    writeBoots([bootN(OLD_NS, 1000)]);
    assert.equal(sg.touchDaemonBoot({ now: 5000 }), false, 'this process has no boot on file');
    assert.deepEqual(JSON.parse(fs.readFileSync(BOOTS, 'utf8')).boots, [bootN(OLD_NS, 1000)]);
    sg.recordDaemonBoot({ now: 6000 });
    assert.equal(sg.touchDaemonBoot({ now: 7000 }), true);
    const boots = JSON.parse(fs.readFileSync(BOOTS, 'utf8')).boots;
    assert.equal(boots[0].lastSeen, undefined, 'another boot is left alone');
    assert.equal(boots[1].lastSeen, 7000);
    assert.equal(boots[1].nonce, sg.BOOT_NONCE);
  } finally {
    fs.rmSync(BOOTS, { force: true });
    sg._resetDaemonBoot();
  }
});

test('N-R2-2: `start` beats its boot\'s heartbeat on an unref\'d timer, after recording the boot', () => {
  const CLI = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const rec = CLI.indexOf("require('./steal-gate').recordDaemonBoot();");
  const beat = CLI.indexOf("require('./steal-gate').touchDaemonBoot()");
  assert.ok(rec > 0 && beat > rec, 'the heartbeat follows the boot record');
  const around = CLI.slice(beat - 300, beat + 300);
  assert.match(around, /setInterval\(/);
  assert.match(around, /\.unref\(\)/);
});
