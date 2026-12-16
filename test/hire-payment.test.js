'use strict';
// One job, one payment: the note is on disk before the money moves, and a payment that may have gone out is never sent again.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { payJobOnce, resumeJobPayment, adoptPayment, openPayments, attemptsOf, markTold } = require('../src/hire-payment');

const JOB = '0b0f8c1e-2f5a-4c1d-9a51-6f5f0c1d2e3f';
const TXID = 'ab'.repeat(32);
const OUTPUTS = [{ address: 'RSeller', amount: 0.05 }, { address: 'RFee', amount: 0.0025 }];
const TX2 = 'ef'.repeat(32);
const OLD = () => Date.now() - 11 * 60_000;
/** A note of a send that a crash cut off. */
const cutOff = (dir, at = OLD(), extra = {}) => fs.writeFileSync(path.join(dir, `${JOB}.json`),
  JSON.stringify({ v: 1, jobId: JOB, buyer: 'b', outputs: OUTPUTS, amount: 0.05, state: 'sending', txid: null, at, ...extra }));
const notesIn = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'j41-pay-'));
const unclear = (txid) => Object.assign(new Error('Broadcast outcome unknown: socket hang up'), { broadcastAmbiguous: true, ...(txid ? { txid } : {}) });
const notFound = () => Object.assign(new Error('not found'), { code: 'TX_NOT_FOUND', statusCode: 404 });

/** A wallet whose stamp is a plain value, with everything that was done written down. */
function rig(dir, over = {}) {
  const log = [];
  const stamps = { now: over.stamp || null };
  return {
    log, stamps,
    args: {
      dir, jobId: JOB, buyer: 'buyer-1', lockMs: 100, outputs: OUTPUTS, amount: 0.05,
      stamps: { load: () => stamps.now, save: (r) => { stamps.now = r; }, clear: () => { stamps.now = null; } },
      send: async () => { log.push('send'); return TXID; },
      report: async (txid) => { log.push(`report ${txid}`); },
      recordSend: (txid) => { log.push(`ledger ${txid}`); },
      lookup: async (txid) => { log.push(`lookup ${txid}`); return { txid, confirmations: 1 }; },
      ...over.args,
    },
  };
}

test('a payment is sent once, written to the ledger and reported; asking again reports the same one and sends nothing', async () => {
  const dir = tmp();
  const a = rig(dir);
  assert.deepEqual(await payJobOnce(a.args), { ok: true, txid: TXID, resumed: false });
  assert.deepEqual(a.log, ['send', `ledger ${TXID}`, `report ${TXID}`]);
  assert.equal(a.stamps.now.txid, TXID);
  assert.equal(a.stamps.now.kind, 'hire-pay');
  const b = rig(dir);
  assert.deepEqual(await payJobOnce(b.args), { ok: true, txid: TXID, resumed: true });
  assert.ok(!b.log.includes('send'));
  assert.ok(b.log.includes(`report ${TXID}`));
});

test('the note and the wallet stamp are on disk before the money moves', async () => {
  const dir = tmp();
  const a = rig(dir);
  a.args.send = async () => {
    const files = notesIn(dir);
    assert.deepEqual(files, [`${JOB}.json`]);
    const note = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
    assert.equal(note.state, 'sending');
    assert.equal(note.txid, null);
    assert.deepEqual(note.outputs, OUTPUTS);
    assert.equal(fs.statSync(path.join(dir, files[0])).mode & 0o777, 0o600);
    assert.equal(a.stamps.now.txid, null);
    assert.equal(a.stamps.now.jobId, JOB);
    return TXID;
  };
  assert.equal((await payJobOnce(a.args)).ok, true);
});

test('a process that dies while sending: the next one refuses to send, and says which job', async () => {
  const dir = tmp();
  const child = spawnSync(process.execPath, ['-e', `
    const { payJobOnce } = require(${JSON.stringify(path.join(__dirname, '../src/hire-payment'))});
    payJobOnce({ dir: ${JSON.stringify(dir)}, jobId: ${JSON.stringify(JOB)}, buyer: 'b', outputs: ${JSON.stringify(OUTPUTS)}, amount: 0.05,
      stamps: { load: () => null, save() {}, clear() {} }, send: async () => process.exit(9), report: async () => {} });`]);
  assert.equal(child.status, 9, String(child.stderr));
  const a = rig(dir);
  const r = await payJobOnce(a.args);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'PAY_UNKNOWN');
  assert.match(r.message, /may have gone out/);
  assert.match(r.message, /--pay-again/);
  assert.ok(r.message.includes(JOB));
  assert.deepEqual(a.log, []);
});

test('two processes pay the same job at the same time: one sends', async () => {
  const dir = tmp();
  let release;
  const gate = new Promise((r) => { release = r; });
  const a = rig(dir, { args: {} });
  a.args.send = async () => { a.log.push('send'); await gate; return TXID; };
  const first = payJobOnce(a.args);
  const b = rig(dir);
  const second = await payJobOnce(b.args);
  assert.equal(second.code, 'PAY_BUSY');
  assert.ok(!b.log.includes('send'));
  release();
  assert.equal((await first).ok, true);
});

test('a broadcast with an unclear answer: looked up the next time; seen = reported, unknown to the network = the owner decides', async () => {
  const dir = tmp();
  const a = rig(dir, { args: { send: async () => { throw unclear(TXID); } } });
  const r = await payJobOnce(a.args);
  assert.equal(r.code, 'PAY_UNKNOWN');
  assert.equal(r.txid, TXID);
  assert.deepEqual(a.log, [`ledger ${TXID}`]);
  assert.equal(a.stamps.now.txid, TXID, 'the wallet waits for it');

  const gone = rig(dir, { args: { lookup: async () => { throw notFound(); } } });
  const g = await payJobOnce(gone.args);
  assert.equal(g.code, 'PAY_UNKNOWN');
  assert.deepEqual(gone.log, []);
  const down = rig(dir, { args: { lookup: async () => { throw new Error('502'); } } });
  assert.equal((await payJobOnce(down.args)).code, 'PAY_UNKNOWN', 'no answer is not "gone"');

  const seen = rig(dir);
  assert.deepEqual(await payJobOnce(seen.args), { ok: true, txid: TXID, resumed: true });
  assert.deepEqual(seen.log, [`lookup ${TXID}`, `report ${TXID}`]);
});

test('an unclear answer with no transaction id, or an answer that is no id, is never sent again', async () => {
  for (const send of [async () => { throw unclear(null); }, async () => '{"weird":true}']) {
    const dir = tmp();
    const a = rig(dir, { args: { send } });
    const r = await payJobOnce(a.args);
    assert.equal(r.code, 'PAY_UNKNOWN');
    assert.deepEqual(a.log, ['ledger null']);
    const b = rig(dir);
    assert.equal((await payJobOnce(b.args)).code, 'PAY_UNKNOWN');
    assert.deepEqual(b.log, []);
  }
});

test('a send that failed before the broadcast leaves nothing behind: the old wallet stamp is back and the job can be paid', async () => {
  const dir = tmp();
  const before = { txid: 'cd'.repeat(32), at: 1, kind: 'sweep' };
  const a = rig(dir, { stamp: before, args: { send: async () => { throw new Error('No UTXOs available'); } } });
  await assert.rejects(payJobOnce(a.args), /No UTXOs available/);
  assert.deepEqual(notesIn(dir), []);
  assert.deepEqual(a.stamps.now, before);
  const none = rig(dir, { args: { send: async () => { throw new Error('No UTXOs available'); } } });
  await assert.rejects(payJobOnce(none.args));
  assert.equal(none.stamps.now, null);
  assert.equal((await payJobOnce(rig(dir).args)).ok, true);
});

test('sent, but Junction41 did not take the report: said so with the id, and the next call only reports', async () => {
  const dir = tmp();
  const a = rig(dir, { args: { report: async () => { throw new Error('503'); } } });
  const r = await payJobOnce(a.args);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'PAY_NOT_REPORTED');
  assert.equal(r.txid, TXID);
  assert.match(r.message, /sends nothing/);
  const b = rig(dir);
  assert.deepEqual(await resumeJobPayment(b.args), { ok: true, txid: TXID, resumed: true });
  assert.ok(!b.log.includes('send'));
});

test('a sent payment the network no longer knows is not reported as paid: the owner can send a new one', async () => {
  const dir = tmp();
  await payJobOnce(rig(dir).args);
  const gone = rig(dir, { args: { lookup: async () => { throw notFound(); } } });
  const r = await payJobOnce(gone.args);
  assert.equal(r.code, 'PAY_UNKNOWN');
  assert.match(r.message, /network does not know/i);
  for (const lookup of [async () => ({}), async () => { throw new Error('502'); }]) {
    const known = rig(dir, { args: { again: true, lookup } });
    assert.equal((await payJobOnce(known.args)).txid, TXID, 'known to the network, or no answer: --pay-again sends nothing');
    assert.ok(!known.log.includes('send'));
  }
  cutOff(dir, OLD(), { state: 'sent', txid: TXID });
  const again = rig(dir, { args: { again: true, lookup: async () => { throw notFound(); }, send: async () => TX2 } });
  assert.deepEqual(await payJobOnce(again.args), { ok: true, txid: TX2, resumed: false });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `${JOB}.before-1`), 'utf8')).txid, TXID, 'the first note is kept');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `${JOB}.json`), 'utf8')).txid, TX2);
});

test('--pay-again waits while the first attempt may still be running', async () => {
  const dir = tmp();
  cutOff(dir, Date.now() - 60_000);
  const early = rig(dir, { args: { again: true } });
  assert.equal((await payJobOnce(early.args)).code, 'PAY_UNKNOWN');
  assert.deepEqual(early.log, []);
  cutOff(dir);
  assert.equal((await payJobOnce(rig(dir, { args: { again: true } }).args)).ok, true);
});

test('a note that cannot be read stops the payment; a job id that is no id never becomes a path', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, `${JOB}.json`), '{"v":1,"txid":');
  const a = rig(dir);
  assert.equal((await payJobOnce(a.args)).code, 'PAY_UNKNOWN');
  assert.deepEqual(a.log, []);
  for (const jobId of ['../x', '', 'a/b', '.', null]) await assert.rejects(payJobOnce(rig(dir, { args: { jobId } }).args), /job id/i);
});

test('a note that cannot be written: nothing is sent', async () => {
  const dir = tmp();
  fs.chmodSync(dir, 0o500);
  const a = rig(dir);
  await assert.rejects(payJobOnce(a.args));
  assert.deepEqual(a.log, []);
  assert.equal(a.stamps.now, null);
});

test('with the money sent, a full disk does not hide it: the id is returned and reported', async () => {
  const dir = tmp();
  const a = rig(dir);
  a.args.send = async () => { fs.rmSync(dir, { recursive: true }); fs.writeFileSync(dir, ''); return TXID; };
  assert.deepEqual(await payJobOnce(a.args), { ok: true, txid: TXID, resumed: false });
  assert.ok(a.log.includes(`report ${TXID}`));
});

test('C1: a --pay-again that fails before its broadcast puts the first note back: a plain pay still sends nothing', async () => {
  const dir = tmp();
  cutOff(dir, OLD(), { state: 'unclear', txid: TXID });
  const before = fs.readFileSync(path.join(dir, `${JOB}.json`), 'utf8');
  const gone = async () => { throw notFound(); };
  const a = rig(dir, { args: { again: true, lookup: gone, send: async () => { throw new Error('No UTXOs available'); } } });
  await assert.rejects(payJobOnce(a.args), /No UTXOs/);
  assert.equal(fs.readFileSync(path.join(dir, `${JOB}.json`), 'utf8'), before);
  assert.deepEqual(notesIn(dir), [`${JOB}.json`]);
  const b = rig(dir, { args: { lookup: gone } });
  assert.equal((await payJobOnce(b.args)).code, 'PAY_UNKNOWN');
  assert.ok(!b.log.includes('send'));
});

test('a crash in the middle of --pay-again never leaves the job without a note', async () => {
  const dir = tmp();
  cutOff(dir);
  const child = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const { payJobOnce } = require(${JSON.stringify(path.join(__dirname, '../src/hire-payment'))});
    let n = 0;
    for (const f of ['linkSync', 'renameSync', 'rmSync', 'unlinkSync']) {
      const real = fs[f];
      fs[f] = (...a) => { const r = real(...a); if (String(a.join(' ')).includes(${JSON.stringify(JOB)}) && !String(a.join(' ')).includes('.lock') && !fs.existsSync(${JSON.stringify(path.join(dir, `${JOB}.json`))})) n += 1; return r; };
    }
    payJobOnce({ dir: ${JSON.stringify(dir)}, jobId: ${JSON.stringify(JOB)}, buyer: 'b', outputs: [], amount: 1, again: true,
      stamps: { load: () => null, save() {}, clear() {} }, send: async () => process.exit(n ? 1 : 9), report: async () => {} });`]);
  assert.equal(child.status, 9, `no moment without a note ${child.stderr}`);
  assert.equal((await payJobOnce(rig(dir).args)).code, 'PAY_UNKNOWN');
});

test('C2: two --pay-again runs at once: one sends', async () => {
  const dir = tmp();
  cutOff(dir);
  const sends = [];
  const run = (name, txid) => payJobOnce(rig(dir, { args: { again: true, lockMs: 30, send: async () => { sends.push(name); await new Promise((r) => setTimeout(r, 120)); return txid; } } }).args);
  const [a, b] = await Promise.all([run('A', TXID), run('B', TX2)]);
  assert.equal(sends.length, 1);
  assert.deepEqual([a, b].map((r) => r.ok).sort(), [false, true]);
  assert.equal([a, b].find((r) => !r.ok).code, 'PAY_BUSY');
});

test('I3: a transaction Junction41 already knows is the payment: ours is reported, a foreign one is named, neither is sent', async () => {
  const dir = tmp();
  cutOff(dir, Date.now());
  const a = rig(dir, { args: { platformTxid: TXID, again: true } });
  assert.deepEqual(await payJobOnce(a.args), { ok: true, txid: TXID, resumed: true });
  assert.ok(!a.log.includes('send'));
  const b = rig(tmp(), { args: { platformTxid: TX2, again: true } });
  const r = await payJobOnce(b.args);
  assert.equal(r.code, 'PAY_ALREADY_SENT');
  assert.equal(r.txid, TX2);
  assert.deepEqual(b.log, []);
  // A new payment of ours after the dead one: the platform names the one it has.
  const dir2 = tmp();
  cutOff(dir2, OLD(), { state: 'sent', txid: TXID });
  const c = rig(dir2, { args: { platformTxid: TX2 } });
  assert.equal((await payJobOnce(c.args)).txid, TX2);
});

test('I4: a note that could not be written whole is taken away; one that a crash left unreadable can be retired after ten minutes', async () => {
  const dir = tmp();
  const a = rig(dir);
  a.args.outputs = [{ address: 'R', amount: 1n }]; // JSON cannot write it: the write fails after the file is there
  await assert.rejects(payJobOnce(a.args));
  assert.deepEqual(notesIn(dir), []);
  assert.ok(!a.log.includes('send'));
  const file = path.join(dir, `${JOB}.json`);
  fs.writeFileSync(file, '');
  assert.equal((await payJobOnce(rig(dir, { args: { again: true } }).args)).code, 'PAY_UNKNOWN');
  fs.utimesSync(file, OLD() / 1000, OLD() / 1000);
  assert.equal((await payJobOnce(rig(dir).args)).code, 'PAY_UNKNOWN');
  assert.equal((await payJobOnce(rig(dir, { args: { again: true } }).args)).ok, true);
});

test('I5: --pay-again is not held by the stamp of the payment it replaces, but by any other', async () => {
  const dir = tmp();
  cutOff(dir);
  const own = { txid: null, at: Date.now() - 12 * 60_000, kind: 'hire-pay', jobId: JOB };
  assert.equal((await payJobOnce(rig(dir, { stamp: own, args: { again: true } }).args)).ok, true);
  for (const stamp of [{ txid: TX2, at: Date.now(), kind: 'sweep' }, { txid: null, at: Date.now(), jobId: 'another' }]) {
    const d = tmp();
    const a = rig(d, { stamp });
    assert.equal((await payJobOnce(a.args)).code, 'PAY_PENDING');
    assert.deepEqual(a.log, []);
    assert.deepEqual(notesIn(d), []);
    assert.deepEqual(a.stamps.now, stamp);
    assert.equal((await payJobOnce(rig(d, { stamp, args: { force: true } }).args)).ok, true);
  }
});

test('--pay-again waits for another payment of this wallet, and leaves the earlier note as it was', async () => {
  const dir = tmp();
  cutOff(dir);
  const before = fs.readFileSync(path.join(dir, `${JOB}.json`), 'utf8');
  const a = rig(dir, { stamp: { txid: TX2, at: Date.now(), kind: 'sweep' }, args: { again: true } });
  assert.equal((await payJobOnce(a.args)).code, 'PAY_PENDING');
  assert.deepEqual(a.log, []);
  assert.equal(fs.readFileSync(path.join(dir, `${JOB}.json`), 'utf8'), before);
  assert.equal(attemptsOf(dir, JOB), 1);
});

test('I8: two jobs on one wallet at once: the second waits for the first; a failed send never touches another payment\'s stamp', async () => {
  const dir = tmp();
  const lockPath = path.join(dir, 'wallet.lock');
  const shared = { now: null };
  const stamps = { load: () => shared.now, save: (r) => { shared.now = r; }, clear: () => { shared.now = null; }, lockPath };
  let release;
  const gate = new Promise((r) => { release = r; });
  const first = payJobOnce(rig(dir, { args: { stamps, send: async () => { await gate; return TXID; } } }).args);
  await new Promise((r) => setTimeout(r, 20));
  const b = rig(dir, { args: { stamps, jobId: 'other-job', lockMs: 50 } });
  assert.equal((await payJobOnce(b.args)).code, 'PAY_BUSY');
  release();
  assert.equal((await first).ok, true);
  const theirs = { txid: TX2, at: Date.now(), kind: 'sweep' };
  const c = rig(dir, { args: { stamps, jobId: 'third-job', force: true, send: async () => { shared.now = theirs; throw new Error('No UTXOs'); } } });
  await assert.rejects(payJobOnce(c.args));
  assert.deepEqual(shared.now, theirs);
});

test('resuming writes the transaction to the wallet stamp that was waiting for it', async () => {
  const dir = tmp();
  cutOff(dir, Date.now(), { state: 'unclear', txid: TXID });
  const a = rig(dir, { stamp: { txid: null, at: 5, kind: 'hire-pay', jobId: JOB } });
  assert.equal((await resumeJobPayment(a.args)).ok, true);
  assert.deepEqual(a.stamps.now, { txid: TXID, at: 5, kind: 'hire-pay', jobId: JOB });
});

test('a transaction whose block was dropped is not a payment', async () => {
  const dir = tmp();
  cutOff(dir, OLD(), { state: 'sent', txid: TXID });
  const a = rig(dir, { args: { lookup: async () => ({ txid: TXID, confirmations: 0, orphaned: true }) } });
  const r = await payJobOnce(a.args);
  assert.equal(r.code, 'PAY_UNKNOWN');
  assert.equal(r.mayPayAgain, true);
});

test('the owner names the transaction they found: it is looked up, kept and reported', async () => {
  const dir = tmp();
  cutOff(dir);
  const bad = rig(dir, { args: { lookup: async () => { throw notFound(); } } });
  assert.equal((await adoptPayment({ ...bad.args, txid: TX2 })).code, 'PAY_UNKNOWN');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `${JOB}.json`), 'utf8')).txid, null);
  const a = rig(dir);
  assert.deepEqual(await adoptPayment({ ...a.args, txid: TX2 }), { ok: true, txid: TX2, resumed: true });
  assert.deepEqual(a.log, [`lookup ${TX2}`, `report ${TX2}`]);
  const b = rig(dir);
  const r = await adoptPayment({ ...b.args, txid: TXID });
  assert.equal(r.txid, TX2, 'one that is known to have gone out is not replaced');
  await assert.rejects(adoptPayment({ ...b.args, txid: 'zz' }), /transaction id/i);
});

test('the words fit the moment: right after an unclear broadcast it does not say that nothing was sent', async () => {
  const dir = tmp();
  const first = await payJobOnce(rig(dir, { args: { send: async () => { throw unclear(TXID); } } }).args);
  assert.doesNotMatch(first.message, /Nothing was sent/);
  const second = await payJobOnce(rig(dir, { args: { lookup: async () => { throw notFound(); } } }).args);
  assert.match(second.message, /Nothing was sent now/);
  const refused = await payJobOnce(rig(tmp(), { args: { report: async () => { throw Object.assign(new Error('This job takes no payment'), { statusCode: 409, code: 'JOB_NOT_PAYABLE' }); } } }).args);
  assert.equal(refused.code, 'PAY_NOT_REPORTED');
  assert.match(refused.message, /refused/);
  assert.match(refused.message, /support/);
});

const refusal = (code, message, statusCode = 400) => Object.assign(new Error(message), { code, statusCode });

test('a wrong --txid changes nothing: the right one still works, and a job that was never paid can still be paid', async () => {
  for (const code of ['SENDER_MISMATCH', 'TXID_ALREADY_USED', 'TX_PREDATES_JOB']) {
    const wrong = async () => { throw refusal(code, 'That transaction is not for this job', 409); };
    const dir = tmp();
    cutOff(dir);
    const before = fs.readFileSync(path.join(dir, `${JOB}.json`), 'utf8');
    const a = await adoptPayment({ ...rig(dir, { args: { report: wrong } }).args, txid: TX2 });
    assert.equal(a.code, 'PAY_NOT_REPORTED');
    assert.match(a.message, /is not for this job/);
    assert.equal(fs.readFileSync(path.join(dir, `${JOB}.json`), 'utf8'), before);
    assert.equal((await adoptPayment({ ...rig(dir).args, txid: TXID })).ok, true);
    const never = tmp();
    assert.equal((await adoptPayment({ ...rig(never, { args: { report: wrong } }).args, txid: TX2 })).ok, false);
    assert.deepEqual(notesIn(never), []);
    assert.equal((await payJobOnce(rig(never).args)).ok, true);
  }
});

test('a --txid that cannot be looked up yet is kept too: a plain pay sends nothing until --pay-again, and the right id still works', async () => {
  for (const fails of [() => { throw notFound(); }, () => { throw refusal('HTTP_503', 'node is away', 503); }]) {
    const dir = tmp();
    const away = { lookup: async () => fails() };
    const a = await adoptPayment({ ...rig(dir, { args: away }).args, txid: TX2 });
    assert.deepEqual([a.code, a.txid], ['PAY_UNKNOWN', TX2]);
    const b = rig(dir, { args: { ...away, again: true } });
    assert.deepEqual([(await payJobOnce(b.args)).code, b.log.includes('send')], ['PAY_UNKNOWN', false]);
    assert.deepEqual(await adoptPayment({ ...rig(dir).args, txid: TXID }), { ok: true, txid: TXID, resumed: true });
  }
});

test('a --txid that Junction41 does not take yet is kept: a plain pay reports it again, and sends nothing', async () => {
  for (const [code, status] of [['HTTP_503', 503], ['UNCONFIRMED_CAP_EXCEEDED', 409], ['PAYMENT_NEEDS_CONFIRMATION', 409], ['UNAUTHORIZED', 401], ['INVALID_PAYMENT', 400]]) {
    const dir = tmp();
    const notYet = { report: async () => { throw refusal(code, 'try again once it is mined', status); } };
    const a = await adoptPayment({ ...rig(dir, { args: notYet }).args, txid: TX2 });
    assert.deepEqual([a.code, a.txid], ['PAY_NOT_REPORTED', TX2]);
    const b = rig(dir, { args: { ...notYet, again: true } });
    const r = await payJobOnce(b.args);
    assert.deepEqual([r.code, r.txid, r.mayPayAgain], ['PAY_UNKNOWN', TX2, false], 'not even --pay-again in the first ten minutes');
    assert.match(r.message, /once it is mined/);
    const c = rig(dir);
    assert.deepEqual(await payJobOnce(c.args), { ok: true, txid: TX2, resumed: true });
    assert.ok(![...b.log, ...c.log].includes('send'));
  }
});

test('a --txid that was no payment of this job does not block it for good, and is not called a transaction of this machine', async () => {
  const dir = tmp();
  const no = { report: async () => { throw refusal('INVALID_PAYMENT', 'no output to the seller'); } };
  await adoptPayment({ ...rig(dir, { args: no }).args, txid: TX2 });
  assert.deepEqual(await adoptPayment({ ...rig(dir).args, txid: TXID }), { ok: true, txid: TXID, resumed: true });
  const twice = tmp();
  await adoptPayment({ ...rig(twice, { args: no }).args, txid: TX2 });
  const busyNow = { report: async () => { throw refusal('HTTP_503', 'try again', 503); } };
  const second = await adoptPayment({ ...rig(twice, { args: busyNow }).args, txid: TXID });
  assert.match(second.message, /If the id is right, do not pay again/);
  assert.deepEqual(await payJobOnce(rig(twice).args), { ok: true, txid: TXID, resumed: true }, 'the id named last counts');
  const late = tmp();
  cutOff(late, OLD(), { state: 'named', txid: TX2 });
  const b = rig(late, { args: { ...no, again: true } });
  b.args.report = async (id) => { if (id === TX2) throw refusal('INVALID_PAYMENT', 'no output to the seller'); };
  assert.deepEqual(await payJobOnce(b.args), { ok: true, txid: TXID, resumed: false });
});

test('a payment that was reported and is gone from the network: --txid can still name the one that did go out', async () => {
  const dir = tmp();
  cutOff(dir, OLD(), { state: 'sent', txid: TXID });
  const a = rig(dir, { args: { lookup: async (id) => { if (id === TXID) throw notFound(); return { txid: id }; } } });
  const r = await adoptPayment({ ...a.args, txid: TX2 });
  assert.deepEqual(r, { ok: true, txid: TX2, resumed: true });
  assert.deepEqual(a.log, [`report ${TX2}`]);
});

test('Junction41 has one payment and this machine sent another: the second one is named, not forgotten', async () => {
  for (const live of [true, false]) {
    const dir = tmp();
    cutOff(dir, OLD(), { state: 'sent', txid: TXID });
    const a = rig(dir, { args: { platformTxid: TX2, lookup: async (id) => { if (!live) throw notFound(); return { txid: id }; } } });
    const r = await resumeJobPayment(a.args);
    assert.deepEqual([r.ok, r.txid, r.otherTxid || null], [true, TX2, live ? TXID : null]);
    const note = JSON.parse(fs.readFileSync(path.join(dir, `${JOB}.json`), 'utf8'));
    assert.deepEqual([note.txid, note.otherTxid || null], [TX2, live ? TXID : null]);
  }
});

test('--pay-again waits ten minutes for a known transaction too', async () => {
  const dir = tmp();
  cutOff(dir, Date.now() - 60_000, { state: 'unclear', txid: TXID });
  const gone = async () => { throw notFound(); };
  const a = rig(dir, { args: { again: true, lookup: gone } });
  const r = await payJobOnce(a.args);
  assert.deepEqual([r.code, r.mayPayAgain], ['PAY_UNKNOWN', false]);
  assert.ok(!a.log.includes('send'));
});

test('the platform is asked once more right before the send', async () => {
  const dir = tmp();
  const a = rig(dir, { args: { askPlatform: async () => TX2 } });
  const r = await payJobOnce(a.args);
  assert.deepEqual([r.code, r.txid], ['PAY_ALREADY_SENT', TX2]);
  const b = rig(dir, { args: { askPlatform: async () => { throw new Error('offline'); } } });
  await assert.rejects(payJobOnce(b.args), /offline/);
  assert.deepEqual([...a.log, ...b.log, ...notesIn(dir)], []);
});

test('a lock that stays names its file; a check that could not be made is not a refusal', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, `${JOB}.json.lock`), `${process.pid}:${Date.now()}:x`);
  const r = await payJobOnce(rig(dir).args);
  assert.equal(r.code, 'PAY_BUSY');
  assert.ok(r.message.includes(path.join(dir, `${JOB}.json.lock`)));
  const later = rig(tmp(), { args: { report: async () => { throw refusal('TX_VERIFICATION_FAILED', 'Try again later.'); } } });
  assert.doesNotMatch((await payJobOnce(later.args)).message, /refused|support/);
});

test('a wallet held by a payment of unknown end says how to finish that one', async () => {
  const dir = tmp();
  const a = rig(dir, { args: { send: async () => { throw unclear(); }, hint: { what: 'extension e1 of job j1', report: 'extend b j1 --amount 2' } } });
  await payJobOnce(a.args);
  const b = rig(dir, { stamp: a.stamps.now, args: { jobId: 'other-job' } });
  const r = await payJobOnce(b.args);
  assert.equal(r.code, 'PAY_PENDING');
  assert.match(r.message, /extension e1 of job j1.*extend b j1 --amount 2/);
});

test('a finished payment stays open until somebody was told', async () => {
  const dir = tmp();
  await payJobOnce(rig(dir).args);
  assert.deepEqual(openPayments(dir).map((n) => [n.id, n.txid, n.reportedAt > 0]), [[JOB, TXID, true]]);
  markTold(dir, JOB);
  assert.deepEqual(openPayments(dir), []);
});

test('open payments of a folder, and how often a job was tried', async () => {
  const dir = tmp();
  assert.deepEqual(openPayments(path.join(dir, 'none')), []);
  assert.equal(attemptsOf(dir, JOB), 0);
  cutOff(dir);
  assert.deepEqual(openPayments(dir).map((n) => [n.id, n.amount]), [[JOB, 0.05]]);
  assert.equal(attemptsOf(dir, JOB), 1);
  await payJobOnce(rig(dir, { args: { again: true } }).args);
  assert.equal(attemptsOf(dir, JOB), 2);
});

test('resume with no note does nothing', async () => {
  const a = rig(tmp());
  assert.equal(await resumeJobPayment(a.args), null);
  assert.deepEqual(a.log, []);
});

const CLI = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
const section = (from, to) => { const s = CLI.indexOf(from); return CLI.slice(s, CLI.indexOf(to, s)); };
test('hire --pay, pay and the operator script all pay through payJobOnce; pay finishes an old payment before it asks for a new one', () => {
  const hire = section(".command('hire <buyer-agent-id> <seller>')", ".command('buyers')");
  const pay = section(".command('pay <buyer-agent-id> <job-id>')", ".command('complete <buyer-agent-id> <job-id>')");
  const script = fs.readFileSync(path.join(__dirname, '../scripts/pay-jobs.js'), 'utf8');
  for (const src of [hire, pay, script]) {
    assert.match(src, /payJobOnce\(/);
    assert.equal(src.match(/sendMultiPayment\(/g).length, 1);
    assert.match(src, /send: \(\) => agent\.sendMultiPayment\(outputs\)/);
  }
  assert.ok(pay.indexOf('resumeJobPayment(') > pay.indexOf('buyerOwnsJob('));
  assert.ok(pay.indexOf('resumeJobPayment(') < pay.indexOf('planHirePayment('));
  assert.match(pay, /--pay-again/);
});
