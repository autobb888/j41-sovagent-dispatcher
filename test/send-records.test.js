'use strict';
/**
 * No payment is lost from the list that the limits go by. Each gets a file of its own first, and is folded into the list then: with the lock
 * held by somebody, a slow disk, a full one, and a program killed at every step. Without a place in the hour nothing leaves, and a list
 * that can't be read is never written over.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-send-records-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const SP = require('../src/spend-policy');
const { buildHealthDocument } = require('../src/control');
const { scene, JOB } = require('./helpers/pay-scene');

const ADDRESS = 'RSe11erAddr1111111111111111111111';
const HOUR = 3_600_000;
const DIR = path.join(HOME, '.j41', 'dispatcher');
const LIST = path.join(DIR, 'send-history.json');
const RECORDS = path.join(DIR, 'send-records');
const LOCK = `${LIST}.lock`;

const waiting = () => (fs.existsSync(RECORDS) ? fs.readdirSync(RECORDS) : []);
const onDisk = () => JSON.parse(fs.readFileSync(LIST, 'utf8'));
const counted = (key = 'payment:job-a') => (SP.loadSendHistory().perJob[key] || []).length;
const ask = (jobId, more = {}) => SP.gateExternalSend({ kind: 'payment', jobId, toAddress: ADDRESS, amount: 1, jobPrice: 100, expectedRecipients: [ADDRESS], ...more });
const pay = (jobId, more = {}) => SP.recordSendOutcome({ kind: 'payment', jobId, toAddress: ADDRESS, amount: 1, txid: 'ab'.repeat(32), ...more });
const sent = (n, at = Date.now() - 60_000) => ({ perJob: {}, global: Array.from({ length: n }, () => ({ timestamp: at, amount: 1 })) });
/** Another program has the lock: this one's father, so it is alive and nobody takes it over. */
const holdLock = () => fs.writeFileSync(LOCK, `${process.ppid}:${Date.now()}`);

test.beforeEach(() => {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
});

/** What this module logs as an error while `work` runs. */
function errorsOf(work) {
  const said = [];
  const { error } = console;
  console.error = (line) => said.push(String(line));
  try { work(); } finally { console.error = error; }
  return said.join('\n');
}
/** Every write of a file whose name fits fails while `work` runs: a full disk. */
function whileFull(files, work) {
  const { openSync } = fs;
  fs.openSync = (file, flags, ...rest) => {
    if (flags !== 'r' && files.test(String(file))) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    return openSync(file, flags, ...rest);
  };
  try { return work(); } finally { fs.openSync = openSync; }
}
/** A program of its own that runs this text, with `SP` in it. */
const program = (text, env = {}) => new Promise((resolve) => {
  execFile(process.execPath, ['-e', `const SP = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'spend-policy.js'))}); ${text}`], { env: { ...process.env, HOME, ...env } },
    (e, stdout, stderr) => resolve({ signal: e?.signal ?? null, code: e ? e.code : 0, stdout: stdout.trim(), stderr }));
});
const PAYS = `SP.recordSendOutcome({ kind: 'payment', jobId: 'job-a', toAddress: '${ADDRESS}', amount: 1, txid: '${'ab'.repeat(32)}' }); console.log('went on');`;
const ASKS = `const g = SP.gateExternalSend({ kind: 'payment', jobId: 'job-' + process.pid, toAddress: '${ADDRESS}', amount: 1, jobPrice: 1, expectedRecipients: ['${ADDRESS}'] }); console.log(JSON.stringify([g.allowed, g.retryable, g.reason]));`;
const preload = (name) => `--require=${path.join(__dirname, 'fixtures', name)}`;

test('eight programs that pay while somebody holds the lock all the time: each payment counts at once, and all are folded once it is free', async () => {
  holdLock();
  const lock = fs.readFileSync(LOCK, 'utf8');
  const runs = await Promise.all(Array.from({ length: 8 }, () => program(PAYS)));
  assert.deepEqual(runs.map((r) => r.stdout), Array(8).fill('went on'), JSON.stringify(runs));
  assert.deepEqual([counted(), waiting().length, fs.existsSync(LIST), fs.readFileSync(LOCK, 'utf8') === lock], [8, 8, false, true]);
  assert.equal(fs.statSync(path.join(RECORDS, waiting()[0])).mode & 0o777, 0o600);
  assert.match(ask('job-a').reason, /^Max sends per job \(3\)/, 'and the limits see them');
  fs.rmSync(LOCK);
  pay('job-b');
  assert.deepEqual([counted(), counted('payment:job-b'), waiting().length, onDisk().perJob['payment:job-a'].length, onDisk().global.length], [8, 1, 0, 8, 9]);
});

test('eight programs on a slow disk: eight payments', async () => {
  const runs = await Promise.all(Array.from({ length: 8 }, () => program(PAYS, { NODE_OPTIONS: preload('slow-disk.js'), SLOW_FILES: 'send-history\\.json$', SLOW_MS: '150' })));
  assert.deepEqual(runs.map((r) => r.stdout), Array(8).fill('went on'), JSON.stringify(runs));
  assert.equal(counted(), 8);
  SP.foldSendRecords();
  assert.deepEqual([onDisk().perJob['payment:job-a'].length, new Set(onDisk().perJob['payment:job-a'].map((r) => r.id)).size, waiting().length], [8, 8, 0]);
});

test('five programs, two places, and somebody holds the lock: none may pay, and each may ask again', async () => {
  SP.saveSendHistory(sent(8)); // of 10
  holdLock();
  const answers = (await Promise.all([1, 2, 3, 4, 5].map(() => program(ASKS)))).map((r) => JSON.parse(r.stdout.split('\n').at(-1)));
  for (const [allowed, retryable, why] of answers) assert.deepEqual([allowed, retryable, why.includes(LOCK)], [false, true, true], why);
  assert.equal(onDisk().global.length, 8);
  fs.rmSync(LOCK);
  const later = (await Promise.all([1, 2, 3, 4, 5].map(() => program(ASKS)))).map((r) => JSON.parse(r.stdout.split('\n').at(-1)));
  assert.equal(later.filter(([allowed]) => allowed).length, 2, JSON.stringify(later));
});

test('killed around every write: the payment counts once from the moment that its file is there', async () => {
  for (const [files, at, n] of [
    ['send-records/[^/]*\\.json$', 'write 1 before', 0], ['send-records/[^/]*\\.json$', 'write 1 after', 1],
    ['send-history\\.json$', 'write 1 before', 1], ['send-history\\.json$', 'write 1 after', 1],
  ]) {
    fs.rmSync(DIR, { recursive: true });
    fs.mkdirSync(DIR);
    const r = await program(PAYS, { NODE_OPTIONS: preload('buyer-kill.js'), KILL_AT: at, KILL_FILES: files });
    assert.equal(r.signal, 'SIGKILL', `${files} ${at}`);
    assert.equal(counted(), n, `${files} ${at}`);
    pay('job-a');
    assert.deepEqual([counted(), waiting().filter((f) => !f.includes('.tmp.')).length, onDisk().perJob['payment:job-a'].length, onDisk().global.length], [n + 1, 0, n + 1, n + 1], `${files} ${at}`);
  }
});

test('a full disk: without its place nothing leaves; a payment that went out is counted wherever there is room', () => {
  SP.saveSendHistory(sent(3));
  const list = /send-history\.json\.\d+\.tmp$/;
  for (const [files, why] of [[list, /send-history\.json can't be written/], [/send-history\.json\.lock/, /ENOSPC/]]) {
    let g;
    errorsOf(() => { g = whileFull(files, () => ask('job-a')); });
    assert.deepEqual([g.allowed, g.retryable, why.test(g.reason), onDisk().global.length], [false, true, true, 3], g.reason);
  }

  assert.equal(ask('job-a').allowed, true);
  assert.equal(errorsOf(() => whileFull(list, () => pay('job-a'))).includes('too few'), false);
  assert.deepEqual([counted(), waiting().length, SP.loadSendHistory().global.length], [1, 1, 4], 'the file is there, and took the place');
  assert.equal(whileFull(/send-records\//, () => errorsOf(() => pay('job-b'))), '');
  assert.deepEqual([counted('payment:job-b'), waiting().length], [1, 0], 'no file, so it went into the list, with the other one');

  assert.equal(ask('job-c').allowed, true);
  const said = errorsOf(() => whileFull(/send-records\/|send-history\.json\.\d+\.tmp$/, () => pay('job-c')));
  assert.match(said, /The payment [0-9a-f]{16} of 1 for payment:job-c went out and couldn't be written down \(ENOSPC/);
  assert.deepEqual([counted('payment:job-c'), SP.loadSendHistory().global.filter((r) => r.reserved === 'payment:job-c').length], [0, 1], 'its place holds for the hour');
});

test('a list that can\'t be read stops payments, is never written over, and loses none', () => {
  pay('job-a');
  const good = fs.readFileSync(LIST, 'utf8');
  for (const bad of ['', '{"global":[', '[]', '"x"', '{"global":{}}', '{"global":[],"perJob":{"payment:job-a":3}}', '{"global":[null]}']) {
    fs.writeFileSync(LIST, bad);
    for (const kind of ['payment', 'deposit']) {
      const g = ask('job-b', { kind });
      assert.deepEqual([g.allowed, g.retryable, g.reason.includes(LIST)], [false, true, true], bad);
    }
    const refund = SP.checkDispatcherRateLimit('job-b', 1, 1);
    assert.deepEqual([refund.allowed, refund.retryable], [false, true], 'a refund waits');
    assert.equal(SP.sendHistoryReadable().ok, false, bad);
    pay('job-a');
    SP.giveBackSend({ kind: 'payment', jobId: 'job-a' });
    assert.equal(fs.readFileSync(LIST, 'utf8'), bad);
    assert.equal(waiting().length, 1, bad);
    const said = errorsOf(() => whileFull(/send-records\//, () => pay('job-c')));
    assert.deepEqual([/couldn't be written down/.test(said), fs.readFileSync(LIST, 'utf8')], [true, bad], 'also where there is no room for a file');
    fs.writeFileSync(LIST, good);
    assert.deepEqual([counted(), SP.sendHistoryReadable().ok], [2, true], bad);
    fs.rmSync(RECORDS, { recursive: true });
  }
  // The same for a file that waits.
  fs.mkdirSync(RECORDS);
  fs.writeFileSync(path.join(RECORDS, `${'a'.repeat(16)}.json`), '{"key":');
  const g = ask('job-b');
  assert.deepEqual([g.allowed, g.retryable, g.reason.includes(`${'a'.repeat(16)}.json`), SP.sendHistoryReadable().ok], [false, true, true, false], g.reason);
  assert.equal(fs.readFileSync(LIST, 'utf8'), good);
});

test('a clock that was a day ahead blocks for an hour, and not for the day', () => {
  const now = Date.now();
  SP.saveSendHistory({ ...sent(10, now + 24 * HOUR), perJob: { 'payment:job-a': [{ timestamp: now + 24 * HOUR, amount: 1 }] } });
  assert.match(ask('job-b').reason, /^Hourly global limit \(10\)/);
  assert.ok(onDisk().global.every((r) => r.timestamp <= Date.now()));
  assert.equal(ask('job-b', { now: now + HOUR + 5000 }).allowed, true);
  assert.equal(ask('job-a', { now: now + HOUR + 5000 }).allowed, true, 'the pause between two payments of a job is over too');
});

test('each says what it was, a refund or a payment; what was written before that counts as it did', () => {
  const at = Date.now() - 60_000;
  SP.saveSendHistory({ global: [{ timestamp: at, amount: 1 }], perJob: { 'payment:job-a': [{ timestamp: at, amount: 1 }], 'job-a': [{ timestamp: at, amount: 1 }] } });
  ask('job-a');
  assert.deepEqual(onDisk().global.map((r) => [r.kind, r.reserved]), [[undefined, undefined], ['payment', 'payment:job-a']]);
  pay('job-a');
  SP.recordSendOutcome({ kind: 'refund', jobId: 'job-a', toAddress: ADDRESS, amount: 1 });
  SP.recordSendOutcome({ kind: 'deposit', jobId: 'job-a', toAddress: ADDRESS, amount: 1 });
  const list = onDisk();
  assert.deepEqual(list.global.map((r) => r.kind), [undefined, 'payment', 'refund', 'payment']);
  assert.deepEqual([list.perJob['payment:job-a'].map((r) => r.kind), list.perJob['job-a'].map((r) => r.kind), list.perJob['deposit:job-a'].map((r) => r.kind)], [[undefined, 'payment'], [undefined, 'refund'], ['payment']]);
});

test('a payment that is folded late takes its own place, and not that of the next one', () => {
  const now = Date.now();
  assert.equal(ask('job-a', { now: now - 120_000 }).allowed, true);
  holdLock();
  pay('job-a', { now: now - 119_000 });
  fs.rmSync(LOCK);
  assert.deepEqual([waiting().length, SP.loadSendHistory().global.length], [1, 1]);
  assert.equal(ask('job-a', { now }).allowed, true);
  assert.deepEqual([waiting().length, onDisk().global.map((r) => r.reserved)], [0, [undefined, 'payment:job-a']]);
  // It lies there again, as after a crash before it was deleted.
  const [{ id, ...rest }] = onDisk().perJob['payment:job-a'];
  fs.writeFileSync(path.join(RECORDS, `${id}.json`), JSON.stringify({ id, key: 'payment:job-a', ...rest }));
  assert.deepEqual([counted(), SP.loadSendHistory().global.length], [1, 2]);
  // One from before that place was taken, by a program that was slow to write it down: the place stays.
  fs.writeFileSync(path.join(RECORDS, `${'b'.repeat(16)}.json`), JSON.stringify({ key: 'payment:job-a', timestamp: now - 60_000, amount: 1 }));
  SP.foldSendRecords();
  assert.deepEqual([counted(), onDisk().global.map((r) => r.reserved)], [2, [undefined, 'payment:job-a', undefined]]);
});

test('/health names files that wait for long, and a list that can\'t be read', () => {
  const state = () => ({ agents: [], active: new Map(), seen: new Map(), queue: [], retries: new Map(), available: [], startupComplete: true, startedAt: Date.now() - 1000 });
  const health = () => { const d = buildHealthDocument(state(), Date.now() - 1000); return [d.status, d.summary.send_records_waiting, d.summary.send_history_unreadable]; };
  holdLock();
  pay('job-a');
  fs.rmSync(LOCK);
  assert.deepEqual(health(), ['ok', 0, false]);
  const long = new Date(Date.now() - 11 * 60_000);
  fs.utimesSync(path.join(RECORDS, waiting()[0]), long, long);
  assert.deepEqual(health(), ['degraded', 1, false]);
  SP.foldSendRecords();
  assert.deepEqual(health(), ['ok', 0, false]);
  fs.writeFileSync(LIST, 'rubbish');
  assert.deepEqual(health(), ['degraded', 0, true]);
});

test('pay: nothing leaves while the list can\'t be read or changed, and the same command pays once that is over', async (t) => {
  const w = await scene(t, { looks: true });
  const dir = path.join(w.home, '.j41', 'dispatcher');
  const list = path.join(dir, 'send-history.json');
  fs.writeFileSync(list, 'rubbish');
  const refused = await w.run(['pay', 'agent-1', JOB]);
  assert.deepEqual([refused.out.ok, w.s.broadcasts.length, fs.readFileSync(list, 'utf8')], [false, 0, 'rubbish'], JSON.stringify(refused.out));
  assert.ok(JSON.stringify(refused.out).includes('send-history.json'), JSON.stringify(refused.out));
  fs.rmSync(list);
  fs.writeFileSync(`${list}.lock`, `${process.pid}:${Date.now()}`);
  const busy = await w.run(['pay', 'agent-1', JOB]);
  assert.deepEqual([busy.out.ok, w.s.broadcasts.length], [false, 0], JSON.stringify(busy.out));
  fs.rmSync(`${list}.lock`);
  assert.deepEqual([(await w.run(['pay', 'agent-1', JOB])).out.ok, w.s.broadcasts.length, w.ledger().length], [true, 1, 1]);
});
