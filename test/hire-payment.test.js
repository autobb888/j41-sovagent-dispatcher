'use strict';
// One job, one payment: the note is on disk before the money moves, and a payment that may have gone out is never sent again.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { payJobOnce, resumeJobPayment, adoptPayment, settlePayment, settleTold, openPayments, attemptsOf, markTold, besides } = require('../src/hire-payment');
const { ownNode } = require('../src/seller-address');
const { coin, rawTx } = require('./helpers/raw-tx');

const JOB = '0b0f8c1e-2f5a-4c1d-9a51-6f5f0c1d2e3f';
const TXID = 'ab'.repeat(32);
const OUTPUTS = [{ address: 'RSeller', amount: 0.05 }, { address: 'RFee', amount: 0.0025 }];
const TX2 = 'ef'.repeat(32);
const OLD = () => Date.now() - 121 * 60_000;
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
  const rigged = {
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
  // Our own Verus node knows what Junction41 knows, unless a test says otherwise. It is no line in the log.
  rigged.args.node ??= {
    height: async () => 1000,
    lookup: async (txid) => { const { length } = log; try { return await rigged.args.lookup(txid); } finally { log.length = length; } },
  };
  return rigged;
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

test('a job\'s number in capital letters finds the payment that was sent for it, and sends no second one', async () => {
  const dir = tmp();
  const lost = rig(dir, { args: { report: async () => { throw new Error('timeout'); } } });
  await payJobOnce(lost.args);
  for (const jobId of [JOB.toUpperCase(), JOB]) {
    const next = rig(dir, { args: { jobId } });
    assert.equal((await resumeJobPayment(next.args)).txid, TXID);
    assert.equal((await payJobOnce(next.args)).txid, TXID);
    assert.ok(!next.log.includes('send'), jobId);
  }
  assert.deepEqual(notesIn(dir), [`${JOB}.json`]);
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

test('a payment whose coins wait for a block leaves nothing behind either, and says that the same command goes on later', async () => {
  const dir = tmp();
  const waits = Object.assign(new Error('Your coins are waiting for the next block. Try again in a minute or two. Nothing was sent.'), { code: 'COINS_WAIT_FOR_BLOCK' });
  const a = rig(dir, { args: { send: async () => { throw waits; } } });
  assert.deepEqual(await payJobOnce(a.args), { ok: false, code: 'PAY_PENDING', txid: null, retryable: true, message: waits.message });
  assert.deepEqual([notesIn(dir), a.stamps.now], [[], null]);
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
  cutOff(dir, Date.now() - 119 * 60_000);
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

test('with the money sent, a full disk does not hide it: the payment is reported, and the answer says what could not be written', async () => {
  const dir = tmp();
  const a = rig(dir);
  a.args.send = async () => { fs.rmSync(dir, { recursive: true }); fs.writeFileSync(dir, ''); return TXID; };
  const { message, ...r } = await payJobOnce(a.args);
  assert.deepEqual(r, { ok: false, code: 'PAY_LOCAL_WRITE_FAILED', txid: TXID, resumed: false, recorded: true, mayPayAgain: false });
  assert.ok(message.includes(TXID) && /Junction41 has it on record\. But this machine could not write down: its payment note\. Do not pay again/.test(message), message);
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
    payJobOnce({ dir: ${JSON.stringify(dir)}, jobId: ${JSON.stringify(JOB)}, buyer: 'b', outputs: ${JSON.stringify(OUTPUTS)}, amount: 1, again: true,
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

test('I4: a note that could not be written whole is taken away; one that a crash left unreadable can be retired after two hours', async () => {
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

test('the seller accepts while the payment is reported: it is reported again, and one that stays refused is said in whole sentences', async () => {
  const changed = refusal('PAYMENT_NOT_RECORDED', 'The job changed while this payment was being recorded; your transaction was not recorded. Read the job and report it again.', 409);
  const told = [];
  const dir = tmp();
  const a = await payJobOnce(rig(dir, { args: { report: async (txid) => { told.push(txid); if (told.length === 1) throw changed; } } }).args);
  assert.deepEqual([a.ok, a.txid, told], [true, TXID, [TXID, TXID]]);
  assert.equal(noteOf(dir).state, 'sent');
  const b = await payJobOnce(rig(tmp(), { args: { report: async () => { throw changed; } } }).args);
  assert.deepEqual([b.ok, b.code, b.mayPayAgain], [false, 'PAY_NOT_REPORTED', false]);
  assert.match(b.message, /did not take the report: .*report it again\. Do not pay again\. Run: /);
});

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
    assert.deepEqual([r.code, r.txid, r.mayPayAgain], ['PAY_UNKNOWN', TX2, false], 'not even --pay-again in the first two hours');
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

test('--pay-again waits two hours for a known transaction too, when an older program left its note', async () => {
  const dir = tmp();
  cutOff(dir, Date.now() - 119 * 60_000, { state: 'unclear', txid: TXID });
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

const CLI = require('./helpers/cli-source').cliSource();
const section = (from, to) => { const s = CLI.indexOf(from); return CLI.slice(s, CLI.indexOf(to, s)); };
test('hire --pay, pay and the operator script all pay through payJobOnce; pay finishes an old payment before it asks for a new one', () => {
  const hire = section(".command('hire <buyer-agent-id> <seller>')", ".command('buyers')");
  const pay = section(".command('pay <buyer-agent-id> <job-id>')", ".command('complete <buyer-agent-id> <job-id>')").replace(/async function payDataOrder[\s\S]*?\n}\n/, ''); // an order of data: test/dataset-sale-pay.test.js
  const script = fs.readFileSync(path.join(__dirname, '../scripts/pay-jobs.js'), 'utf8');
  for (const src of [hire, pay, script]) {
    assert.match(src, /payJobOnce\(/);
    assert.equal(src.match(/sendMultiPayment\(/g).length, 1);
    assert.match(src, src === script ? /send: \(outputs, onBuilt, more\) => agent\.sendMultiPayment\(outputs, \{ onBuilt, \.\.\.more \}\)/ : /send: \(onBuilt, more\) => \{\s*assertPaysJobAddress\(outputs, job\);.*\n\s*return agent\.sendMultiPayment\(outputs, \{ onBuilt, \.\.\.more \}\);\s*\}/);
  }
  assert.ok(pay.indexOf('resumeJobPayment(') > pay.indexOf('buyerOwnsJob('));
  assert.ok(pay.indexOf('resumeJobPayment(') < pay.indexOf('planHirePayment('));
  assert.match(pay, /--pay-again/);
});

// ── A payment whose transaction is in the note ──────────────────────────────

const LAST = 5000; // the last block that can take it
const RAW = rawTx({ ins: [coin(1)], last: LAST }).rawhex;
/** A rig whose wallet hands over the transaction before it sends it, with a network that answers from `net`. */
function wallet(dir, over = {}) {
  const net = { knows: new Set(), height: LAST - 55, takes: true, ...over.net }; // `own`: what our own node says, where that is something else
  const r = rig(dir, over);
  const same = r.args.node;
  const named = (fn) => async (...a) => { const got = await fn(...a); return got; };
  Object.assign(r, { net });
  Object.assign(r.args, {
    send: async (onBuilt) => {
      await onBuilt(over.tx || TXID, { rawhex: over.raw || RAW, expiryHeight: over.last === undefined ? LAST : over.last });
      r.log.push('send');
      if (over.cut) throw over.cut;
      net.knows.add(over.tx || TXID);
      return over.tx || TXID;
    },
    resend: named(async (raw) => {
      r.log.push('send again');
      assert.equal(raw, RAW);
      if (!net.takes) throw refusal('TX_REJECTED', `missing inputs of ${raw}`);
      net.knows.add(TXID);
    }),
    node: {
      height: async () => { const height = net.own?.height === undefined ? net.height : net.own.height; if (height === null) throw new Error('502'); return height; },
      lookup: async (txid) => {
        if (net.own?.silent) throw new Error('method not found');
        if (net.own?.knows) return { confirmations: 1 };
        if (net.own?.knows === false) throw notFound();
        return same.lookup(txid);
      },
    },
    lookup: async (txid) => {
      r.log.push('look up');
      if (net.silent) throw new Error('502');
      if (net.orphaned) return { txid, confirmations: 0, orphaned: true };
      if (!net.knows.has(txid)) throw notFound();
      return { txid, confirmations: net.confirmations ?? 1 };
    },
    ...over.args,
  });
  return r;
}
const noteOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, `${JOB}.json`), 'utf8'));
/** The note of a program that was gone before it knew whether its transaction got out. */
const named = (dir, extra = {}) => cutOff(dir, Date.now(), { txid: TXID, rawhex: RAW, expiryHeight: LAST, ...extra });
/** One more run. `net` is what the network does now. */
const again = async (dir, net, args = {}) => {
  const a = wallet(dir, { net: { takes: false, ...net }, args });
  const r = await payJobOnce(a.args);
  assert.ok(!JSON.stringify(r).includes(RAW), 'the signed payment is in no answer');
  return { r, log: a.log, sent: a.log.includes('send'), a };
};

test('the transaction is in the note, readable for its owner alone, before it leaves', async () => {
  const dir = tmp();
  const a = wallet(dir);
  const { send } = a.args;
  a.args.send = async (onBuilt) => send(async (...built) => {
    assert.deepEqual([noteOf(dir).state, noteOf(dir).rawhex, a.stamps.now], ['building', undefined, null]);
    await onBuilt(...built);
    const note = noteOf(dir);
    assert.deepEqual([note.state, note.txid, note.rawhex, note.expiryHeight], ['sending', TXID, RAW, LAST]);
    assert.equal(fs.statSync(path.join(dir, `${JOB}.json`)).mode & 0o777, 0o600);
    assert.equal(a.stamps.now.txid, TXID);
    assert.deepEqual(a.log, []);
  });
  assert.deepEqual(await payJobOnce(a.args), { ok: true, txid: TXID, resumed: false });
  assert.deepEqual([noteOf(dir).state, noteOf(dir).rawhex], ['sent', RAW]);
});

test('a disk that takes no note of the transaction: nothing is sent, and the job can be paid later', async () => {
  for (const broken of ['note', 'stamp']) {
    const dir = tmp();
    const a = wallet(dir);
    const { send } = a.args;
    a.args.send = async (onBuilt) => send(async (...built) => {
      if (broken === 'note') fs.chmodSync(dir, 0o500);
      else a.args.stamps.save = () => { throw new Error('ENOSPC'); };
      try { await onBuilt(...built); } finally { fs.chmodSync(dir, 0o700); }
    });
    await assert.rejects(payJobOnce(a.args), /EACCES|ENOSPC/);
    assert.deepEqual([a.log, notesIn(dir)], [[], []]);
    assert.equal((await payJobOnce(wallet(dir).args)).ok, true);
  }
});

test('the order of a payment: the note is flushed, gets its name, its folder is flushed, and only then the money leaves', async () => {
  const dir = tmp();
  const a = wallet(dir);
  const steps = [];
  const open = new Map();
  const real = { open: fs.openSync, fsync: fs.fsyncSync, link: fs.linkSync, rename: fs.renameSync };
  fs.openSync = (file, ...more) => { const fd = real.open(file, ...more); open.set(fd, String(file)); return fd; };
  fs.fsyncSync = (fd) => { real.fsync(fd); const at = open.get(fd); steps.push(at === dir ? 'flush the folder' : /\.tmp$/.test(at) ? 'flush the note' : `flush ${at}`); };
  fs.linkSync = (from, to) => { real.link(from, to); if (to.endsWith(`${JOB}.json`)) steps.push('name'); };
  fs.renameSync = (from, to) => { real.rename(from, to); if (to.endsWith(`${JOB}.json`)) steps.push('name'); };
  const { send } = a.args;
  a.args.send = (onBuilt) => send(async (...built) => { await onBuilt(...built); steps.push('send'); });
  try { assert.equal((await payJobOnce(a.args)).ok, true); } finally { Object.assign(fs, { openSync: real.open, fsyncSync: real.fsync, linkSync: real.link, renameSync: real.rename }); }
  const write = ['flush the note', 'name', 'flush the folder'];
  assert.deepEqual(steps.slice(0, 7), [...write, ...write, 'send']);
});

test('a note or its folder cannot be flushed: nothing is sent, and what was there before the payment is there again', async () => {
  for (const earlier of [null, { state: 'unclear', txid: TXID }]) {
    for (const at of [1, 2, 3, 4]) { // the note before the transaction is built, and the one with it: each the file, then its folder
      const dir = tmp();
      if (earlier) cutOff(dir, OLD(), earlier);
      const before = earlier && fs.readFileSync(path.join(dir, `${JOB}.json`), 'utf8');
      const a = wallet(dir, { args: { again: true, lookup: async () => { throw notFound(); } }, tx: TX2 });
      const { fsyncSync } = fs;
      let n = 0;
      fs.fsyncSync = (fd) => { if ((n += 1) === at) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return fsyncSync(fd); };
      try { await assert.rejects(payJobOnce(a.args), /EIO/); } finally { fs.fsyncSync = fsyncSync; }
      assert.deepEqual([a.log.includes('send'), fs.readdirSync(dir)], [false, earlier ? [`${JOB}.json`] : []], `${at}`);
      if (earlier) assert.equal(fs.readFileSync(path.join(dir, `${JOB}.json`), 'utf8'), before);
    }
  }
});

test('cut off before the transaction was made: nothing can have gone out, so the next run pays', async () => {
  const dir = tmp();
  cutOff(dir, Date.now(), { state: 'building' });
  assert.equal(await resumeJobPayment(wallet(dir).args), null);
  assert.deepEqual([openPayments(dir), attemptsOf(dir, JOB)], [[], 0]);
  assert.deepEqual(await payJobOnce(wallet(dir).args), { ok: true, txid: TXID, resumed: false });
  const held = tmp();
  cutOff(held, Date.now(), { state: 'building' });
  const b = wallet(held, { stamp: { txid: TX2, at: Date.now(), kind: 'sweep' } });
  assert.equal((await payJobOnce(b.args)).code, 'PAY_PENDING');
  const paid = wallet(held, { args: { platformTxid: TX2 } });
  assert.equal((await payJobOnce(paid.args)).code, 'PAY_ALREADY_SENT', 'it was paid elsewhere, and not by this machine');
});

test('cut off while it was sent: the next run sends the very same transaction again and reports it', async () => {
  const dir = tmp();
  named(dir);
  const a = wallet(dir);
  assert.deepEqual(await payJobOnce(a.args), { ok: true, txid: TXID, resumed: true });
  assert.deepEqual(a.log, ['look up', 'send again', `ledger ${TXID}`, `report ${TXID}`]);
  const b = wallet(dir, { net: { knows: new Set([TXID]) } });
  assert.deepEqual(await resumeJobPayment(b.args), { ok: true, txid: TXID, resumed: true });
  assert.deepEqual(b.log, ['look up', `report ${TXID}`], 'one the network knows is not sent, or written into the ledger, again');
});

test('no answer, or a refusal: the note stays as it is, and no new payment is sent or offered', async () => {
  const dir = tmp();
  named(dir);
  for (const net of [{}, { silent: true }, { height: null }, { height: LAST }, { height: LAST + 9 }]) {
    const { r, sent } = await again(dir, net, { again: true });
    assert.deepEqual([r.code, r.txid, r.mayPayAgain, sent], ['PAY_UNKNOWN', TXID, false, false], JSON.stringify(net));
    assert.match(r.message, /may have gone out/);
    assert.match(r.message, /from block 5010 on/);
    assert.doesNotMatch(r.message, /wallet's transactions|--pay-again/);
    assert.deepEqual([noteOf(dir).rawhex, noteOf(dir).gone], [RAW, undefined]);
  }
  assert.match((await again(dir, { height: LAST - 50 })).r.message, /in about 60 minutes/);
  assert.match((await again(dir, { height: LAST + 9 })).r.message, /in about a minute/);
});

test('a new payment is possible only 10 blocks after its last one, when the network has said three times, each at another height, that it does not know the first', async () => {
  const dir = tmp();
  named(dir);
  const at = async (height, net = {}) => (await again(dir, { height, ...net })).r.mayPayAgain;
  assert.equal(await at(LAST + 9), false);
  assert.equal(await at(LAST + 10), false);
  assert.equal(noteOf(dir).gone.times, 1);
  assert.equal(await at(LAST + 10), false, 'the same height again does not count');
  assert.equal(await at(LAST + 10), false);
  assert.deepEqual([await at(LAST + 9), noteOf(dir).gone], [false, undefined], 'one from before that starts the count again: a height was wrong');
  assert.deepEqual([await at(LAST + 10), noteOf(dir).gone.times], [false, 1]);
  assert.equal(await at(LAST + 11, { orphaned: true }), false, 'a block that was dropped counts as not known');
  assert.deepEqual([await at(LAST + 11), noteOf(dir).gone.times], [false, 2], 'asked twice in one block, the count stays');
  const { r, sent } = await again(dir, { height: LAST + 12 });
  assert.deepEqual([r.code, r.mayPayAgain, sent], ['PAY_EXPIRED', true, false], 'a plain pay sends nothing new');
  assert.match(r.message, /did not go through.*never.*--pay-again/);
  const b = wallet(dir, { net: { height: LAST + 13, takes: false }, tx: TX2, raw: rawTx({ ins: [coin(1)], last: LAST, more: 1 }).rawhex, args: { again: true } });
  b.args.lookup = async () => { throw notFound(); };
  assert.deepEqual(await payJobOnce(b.args), { ok: true, txid: TX2, resumed: false });
  assert.equal(noteOf(dir).txid, TX2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `${JOB}.before-1`), 'utf8')).txid, TXID);
});

test('Junction41 calls a payment dead: only our own Verus node decides that, and without its answer none is paid again', async () => {
  const own = [
    ['the chain isn\'t so far', { height: LAST - 50 }, /from block 5010 on, in about/],
    ['the node doesn\'t answer', { height: null }, /from block 5010 on\. Only the Verus node that this computer asks can say that it never will, and it did not answer\. .*rpc_url under \[chain\]/],
    ['the node looks up no transactions', { silent: true }, /Only the Verus node that this computer asks can say that it never will/],
  ];
  for (const [what, says, words] of own) {
    const dir = tmp();
    named(dir);
    for (let n = 10; n < 16; n += 1) {
      const { r, sent } = await again(dir, { height: LAST + n, own: says }, { again: true });
      assert.deepEqual([r.code, r.mayPayAgain, sent, noteOf(dir).rawhex], ['PAY_UNKNOWN', false, false, RAW], what);
      assert.match(r.message, words, what);
      assert.doesNotMatch(r.message, /--pay-again/);
    }
  }
  // Our node knows it: then it is the payment, whatever Junction41 says.
  const dir = tmp();
  named(dir, { gone: { times: 2, height: LAST + 11 } });
  const { r, sent } = await again(dir, { height: LAST + 12, own: { knows: true } }, { again: true });
  assert.deepEqual([r.ok, r.txid, sent], [true, TXID, false]);
});

test('dead is what both say: neither a node of ours on a wrong branch nor a Junction41 that is away makes a second payment', async () => {
  for (const state of ['sent', 'sending']) {
    // Our node is past the last block and never saw it. Junction41 did.
    const wrong = tmp();
    named(wrong, { state });
    for (const n of [10, 11, 12, 13]) {
      const { r, sent } = await again(wrong, { height: LAST + n, knows: new Set([TXID]), own: { knows: false } }, { again: true });
      assert.deepEqual([r.ok, r.txid, sent, noteOf(wrong).gone], [true, TXID, false, undefined], state);
    }
    // It was known once more in between: the count starts again.
    const twice = tmp();
    named(twice, { state, gone: { times: 2, height: LAST + 11 } });
    await again(twice, { height: LAST + 12, knows: new Set([TXID]), own: { knows: false } });
    assert.equal(noteOf(twice).gone, undefined);
    // Junction41 is away.
    const alone = tmp();
    named(alone, { state });
    const away = { lookup: async () => { throw new Error('502'); }, report: async () => { throw new Error('502'); } };
    for (const n of state === 'sent' ? [13] : [9, 10, 11, 12, 13]) { // the report of one that left is tried for some seconds
      const { r, sent } = await again(alone, { height: LAST + n, own: { knows: false } }, { ...away, again: true });
      assert.deepEqual([r.ok, Boolean(r.mayPayAgain), sent, noteOf(alone).gone], [false, false, false, undefined], state);
      if (state === 'sending' && n > 9) assert.match(r.message, /\. Nothing new is paid while Junction41 does not answer\. Run this again in a few minutes: /);
    }
    // It is back: now both say so.
    const back = [];
    for (const n of [14, 15, 16]) back.push(Boolean((await again(alone, { height: LAST + n })).r.mayPayAgain));
    assert.deepEqual(back, [false, false, true], state);
  }
});

test('a payment whose block was replaced isn\'t seen, though the Verus node still gives it', async () => {
  // src/rpc/rawtransaction.cpp of Verus: the block that it was in, height -1, 0 confirmations. In the mempool it names no block.
  const node = (more) => ownNode(null, { describe: () => ({ state: 'configured' }), getHeight: async () => LAST + 10, getTransaction: async (txid) => ({ txid, vin: [], vout: [], ...more }) });
  const last = async (more, junction41) => {
    const dir = tmp();
    named(dir, { gone: { times: 2, height: LAST + 9 } });
    return (await again(dir, { height: LAST + 10 }, { node: node(more), lookup: async () => { if (junction41) return junction41; throw notFound(); } })).r;
  };
  const replaced = { blockhash: 'bb'.repeat(32), height: -1, confirmations: 0 };
  assert.deepEqual([(await last(replaced)).code, (await last(replaced, { txid: TXID, confirmations: 0, orphaned: true })).mayPayAgain], ['PAY_EXPIRED', true]);
  assert.equal((await last({ confirmations: 0 })).ok, true, 'it waits in the mempool');
  assert.equal((await last({ ...replaced, height: 4990, confirmations: 3 })).ok, true, 'it is in a block again');
  assert.equal((await last(replaced, { txid: TXID, confirmations: 2 })).ok, true, 'Junction41 has it in a block');
});

test('the last block of a new payment is by our own node: one that is far off, or that nobody can check, and nothing is sent', async () => {
  for (const [last, height] of [[LAST, LAST - 71], [1_000_000, 1000]]) {
    const dir = tmp();
    const a = wallet(dir, { last, net: { height: 999_980, own: { height } } });
    await assert.rejects(payJobOnce(a.args), (e) => e.passes === true && /Junction41 says that the chain is \d+ blocks or more ahead of the Verus node/.test(e.message));
    assert.deepEqual([a.log, notesIn(dir), a.stamps.now], [[], [], null]);
  }
  assert.equal((await payJobOnce(wallet(tmp(), { net: { own: { height: LAST - 70 } } }).args)).ok, true);
  for (const over of [{ net: { own: { height: null } } }, { net: { own: { height: '5000' } } }]) {
    const dir = tmp();
    const a = wallet(dir, over);
    const r = await payJobOnce(a.args);
    assert.deepEqual([r.code, r.retryable, a.log, notesIn(dir), a.stamps.now], ['PAY_NOT_CHECKED', true, [], [], null]);
    assert.match(r.message, /Nothing was paid\. Try again in a few minutes\..*rpc_url under \[chain\]/);
  }
  const ours = wallet(tmp(), { net: { own: { height: null } } });
  ours.args.node.lookAt = 'start it';
  assert.match((await payJobOnce(ours.args)).message, /If it stays like this, start it\.$/, 'our own node: seller-address.js says what helps there');
  const refused = wallet(tmp());
  refused.args.node = { ...refused.args.node, refused: 'use https', height: async () => { throw new Error('refused'); } };
  const r = await payJobOnce(refused.args);
  assert.deepEqual([r.code, r.retryable, r.message], ['PAY_NOT_CHECKED', false, 'How far the chain is couldn\'t be checked: use https. Nothing was paid.']);
  const none = wallet(tmp());
  delete none.args.node;
  assert.equal((await payJobOnce(none.args)).code, 'PAY_NOT_CHECKED', 'a caller that forgot it pays nothing');
});

test('ours stays in the note beside the payment that took its place until our own node says that it is dead', async () => {
  const other = { platformTxid: TX2 };
  for (const [last, says, stays] of [[LAST, { height: LAST - 50 }, true], [LAST, { silent: true }, true], [LAST, {}, false], [undefined, { silent: true }, true], [undefined, {}, false]]) {
    const dir = tmp();
    named(dir, { expiryHeight: last, at: OLD(), state: 'sent', rawhex: undefined });
    for (let n = 10; n < 15; n += 1) await again(dir, { height: LAST + n, own: { knows: false, ...says } }, other);
    assert.equal(noteOf(dir).ours?.txid, stays ? TXID : undefined, `${last} ${JSON.stringify(says)}`);
  }
});

test('an older program\'s payment that Junction41 doesn\'t know: a new one only once our own node doesn\'t know it either', async () => {
  const lost = async () => { throw notFound(); };
  const of = async (lookup) => {
    const dir = tmp();
    cutOff(dir, OLD(), { state: 'sent', txid: TXID });
    const a = rig(dir, { args: { again: true, lookup: lost, node: { height: async () => 1000, lookup }, send: async () => { a.log.push('send'); return TX2; } } });
    const r = await payJobOnce(a.args);
    return [r.ok, r.code, r.mayPayAgain, a.log.includes('send'), r.txid];
  };
  assert.deepEqual(await of(lost), [true, undefined, undefined, true, TX2]);
  assert.deepEqual(await of(async () => { throw new Error('502'); }), [false, 'PAY_UNKNOWN', false, false, TXID]);
  assert.deepEqual(await of(async () => ({ confirmations: 3 })), [true, undefined, undefined, false, TXID]);
});

test('one answer that it is known, or none at all, starts the count again', async () => {
  for (const [what, net] of [['no answer', { silent: true }], ['no height', { height: null }]]) {
    const dir = tmp();
    named(dir, { gone: { times: 2, height: LAST + 11 } });
    assert.equal((await again(dir, { height: LAST + 12, ...net }, { again: true })).sent, false, what);
    assert.equal(noteOf(dir).gone, undefined, what);
    for (const height of [13, 14]) assert.equal((await again(dir, { height: LAST + height })).r.mayPayAgain, false, what);
    assert.equal((await again(dir, { height: LAST + 15 })).r.mayPayAgain, true, what);
  }
  const dir = tmp();
  named(dir, { gone: { times: 2, height: LAST + 11 } });
  const down = { report: async () => { throw new Error('503'); } };
  assert.equal((await again(dir, { height: LAST + 12, knows: new Set([TXID]) }, down)).r.code, 'PAY_NOT_REPORTED');
  assert.deepEqual([noteOf(dir).gone, noteOf(dir).state], [undefined, 'sent'], 'it is known, also while the report fails');
});

test('a transaction without a last block is not sent: nobody could ever say that it is dead', async () => {
  for (const last of [null, undefined, '5000', NaN, 0, -40, 12.5]) {
    const dir = tmp();
    const a = wallet(dir);
    const { send } = a.args;
    a.args.send = (onBuilt) => send((txid, built) => onBuilt(txid, { ...built, expiryHeight: last }));
    await assert.rejects(payJobOnce(a.args), /did not say how far the chain is\. Try again in a few minutes/, String(last));
    assert.deepEqual([a.log, notesIn(dir), a.stamps.now], [[], [], null], String(last));
  }
});

test('one false height does not hold up a new payment for ever: the count starts at the next true one', async () => {
  const dir = tmp();
  named(dir);
  const at = async (height) => (await again(dir, { height })).r;
  await at(500_000);
  assert.deepEqual(noteOf(dir).gone, { times: 1, height: 500_000 });
  assert.deepEqual([(await at(LAST + 10)).mayPayAgain, noteOf(dir).gone], [false, { times: 1, height: LAST + 10 }]);
  assert.equal((await at(LAST + 11)).mayPayAgain, false);
  assert.equal((await at(LAST + 12)).code, 'PAY_EXPIRED');
});

test('one that is dead stays dead, also while nobody answers, and is not sent again', async () => {
  const dir = tmp();
  named(dir, { gone: { times: 2, height: LAST + 11 } });
  assert.equal((await again(dir, { height: LAST + 12 })).r.code, 'PAY_EXPIRED');
  for (const net of [{ silent: true }, { height: null }, { height: 3 }]) {
    const { r, log } = await again(dir, { takes: true, ...net });
    assert.deepEqual([r.code, r.mayPayAgain, log], ['PAY_EXPIRED', true, ['look up']]);
  }
  const seen = await again(dir, { height: LAST + 13, knows: new Set([TXID]) });
  assert.equal(seen.r.ok, true, 'and if it is there after all, it is the payment');
});

test('a true height between false ones starts the count again: two false answers aren\'t added to the first', async () => {
  const dir = tmp();
  named(dir);
  for (const height of [LAST + 500, LAST - 20, LAST + 501, LAST - 19, LAST + 502, LAST - 18]) {
    const { r, sent } = await again(dir, { height }, { again: true });
    assert.deepEqual([r.mayPayAgain, sent], [false, false], String(height - LAST));
  }
  assert.equal(noteOf(dir).gone, undefined, 'its last block is still to come');
});

test('an answer about the chain that is no height counts for nothing', async () => {
  const dir = tmp();
  named(dir, { gone: { times: 2, height: LAST + 11 } });
  const { r } = await again(dir, { height: '9999999' }, { again: true });
  assert.deepEqual([r.code, noteOf(dir).gone], ['PAY_UNKNOWN', undefined]);
  assert.match(r.message, /from block 5010 on\. Only the Verus node/);
});

test('one that did go out is reported, and not sent again, while nobody answers where it is', async () => {
  const dir = tmp();
  named(dir, { state: 'sent', gone: { times: 2, height: LAST + 11 } });
  const down = { report: async () => { throw new Error('503'); } };
  const { r, log } = await again(dir, { silent: true, takes: true }, down);
  assert.deepEqual([r.code, log, noteOf(dir).gone], ['PAY_NOT_REPORTED', ['look up'], undefined]);
});

test('the first sending ended unclear: the message says what to run, and that it cannot pay twice', async () => {
  const dir = tmp();
  const a = wallet(dir, { cut: Object.assign(new Error('The answer got lost.'), { broadcastAmbiguous: true, txid: TXID }) });
  const r = await payJobOnce(a.args);
  assert.deepEqual([r.code, r.txid, r.mayPayAgain], ['PAY_UNKNOWN', TXID, false]);
  assert.match(r.message, /The answer got lost\. Do not pay.*cannot pay twice/);
  assert.match(r.message, /from block 5010 on/);
  assert.doesNotMatch(r.message, /Nothing was sent|wallet's transactions|--pay-again/);
  assert.equal(noteOf(dir).state, 'unclear');
  const b = wallet(dir);
  assert.equal((await payJobOnce(b.args)).ok, true);
  assert.ok(!b.log.some((l) => l.startsWith('ledger')), 'the first run wrote it into the ledger');
  const c = wallet(tmp(), { cut: unclear(TXID) });
  const heights = [LAST - 55];
  c.args.node.height = async () => heights.shift() ?? null;
  assert.equal((await payJobOnce(c.args)).code, 'PAY_UNKNOWN', 'also when the chain gives no height');
});

test('the signed payment is in no error, also when an answer quotes it', async () => {
  const dir = tmp();
  const a = wallet(dir, { cut: refusal('TX_REJECTED', `bad-txns ${RAW}`) });
  await assert.rejects(payJobOnce(a.args), (e) => !e.message.includes(RAW) && /bad-txns/.test(e.message));
  assert.deepEqual([openPayments(dir), await resumeJobPayment(wallet(dir).args), a.stamps.now], [[], null, null], 'the first sending was refused: nothing went out, and the wallet is free');
  assert.deepEqual([noteOf(dir).rawhex, noteOf(dir).coins], [undefined, [coin(1)]], 'but the next one spends the same coin: whoever refused it has it');
  const b = wallet(dir, { cut: Object.assign(new Error(`lost ${RAW}`), { broadcastAmbiguous: true, txid: TXID }) });
  assert.ok(!JSON.stringify(await payJobOnce(b.args)).includes(RAW));
  named(dir);
  await again(dir, {}, { report: async () => { throw new Error(RAW); } });
  assert.ok(!JSON.stringify(await payJobOnce(wallet(dir, { args: { report: async () => { throw new Error(`no ${RAW}`); } } }).args)).includes(RAW));
});

test('what is not known to the network is sent again only while the job takes a payment, and has none from somewhere else', async () => {
  const dir = tmp();
  named(dir);
  const over = await again(dir, { takes: true }, { askPlatform: async () => { throw new Error('PAY_NOT_PAYABLE: Job status cancelled is not payable.'); } });
  assert.deepEqual([over.r.code, over.log], ['PAY_UNKNOWN', ['look up']]);
  assert.match(over.r.message, /Job status cancelled is not payable/);
  const other = await again(dir, { takes: true }, { askPlatform: async () => TX2 });
  assert.deepEqual([other.r.ok, other.r.txid, other.log], [true, TX2, ['look up', 'look up', `report ${TX2}`]]);
  assert.deepEqual([noteOf(dir).txid, noteOf(dir).rawhex], [TX2, undefined], 'ours is never sent again now');
  const known = tmp();
  named(known);
  const paid = await again(known, { knows: new Set([TXID]) }, { askPlatform: async () => { throw new Error('PAY_NOT_PAYABLE: no'); } });
  assert.equal(paid.r.ok, true, 'one that went out is reported, whatever the job is by now');
});

test('a payment of ours that another one took the place of is looked for with every run until it is dead', async () => {
  const beside = async (how) => {
    const dir = tmp();
    named(dir);
    const a = wallet(dir, { net: { knows: new Set([TX2]), takes: false }, args: how === 'platform' ? { platformTxid: TX2 } : {} });
    const r = how === 'named' ? await adoptPayment({ ...a.args, txid: TX2 }) : await payJobOnce(a.args);
    assert.deepEqual([r.ok, r.txid, r.otherTxid, r.openTxid], [true, TX2, undefined, TXID], how);
    assert.match(besides(r), new RegExp(`also sent transaction ${TXID}.*may still go through.*Run the same command again`));
    return dir;
  };
  const next = (dir, net) => again(dir, { knows: new Set([TX2]), ...net }, { platformTxid: TX2 });
  for (const how of ['platform', 'named']) {
    const mined = await beside(how);
    const { r, log } = await next(mined, { knows: new Set([TXID, TX2]) });
    assert.deepEqual([r.ok, r.txid, r.otherTxid, r.openTxid], [true, TX2, TXID, undefined], how);
    assert.match(besides(r), new RegExp(`also sent transaction ${TXID}.*show support the two ids`));
    assert.ok(!log.includes('send again') && !log.includes('send'));
    assert.equal((await next(mined, {})).r.otherTxid, TXID, 'said from now on');

    const dead = await beside(how);
    const opens = [];
    for (const net of [{ height: LAST + 9 }, { height: LAST + 10 }, { height: LAST + 10 }, { height: LAST + 11 }, { silent: true }, { height: LAST + 12 }, { height: LAST + 13 }, { height: LAST + 14 }]) opens.push((await next(dead, net)).r.openTxid);
    assert.deepEqual(opens, [...Array(7).fill(TXID), undefined], how);
    assert.deepEqual([noteOf(dead).ours, noteOf(dead).otherTxid], [undefined, undefined]);
    assert.equal(besides((await next(dead, {})).r), null);
  }
});

test('one of ours beside another payment stays ours, whatever Junction41 names next; an older program\'s is looked for two hours', async () => {
  const TX3 = '12'.repeat(32);
  const others = (dir, net, platformTxid) => again(dir, net, { platformTxid }).then(({ r }) => [r.txid, r.otherTxid, r.openTxid]);
  const open = tmp();
  named(open);
  assert.deepEqual(await others(open, {}, TX2), [TX2, undefined, TXID]);
  assert.deepEqual(await others(open, {}, TX3), [TX3, undefined, TXID]);
  assert.deepEqual(await others(open, { knows: new Set([TXID]) }, TX3), [TX3, TXID, undefined]);
  assert.deepEqual(await others(open, {}, TX2), [TX2, TXID, undefined], 'the one that Junction41 named before is not ours');

  for (const [at, net, openTxid] of [[Date.now(), {}, TXID], [OLD(), { silent: true }, TXID], [OLD(), {}, undefined]]) {
    const dir = tmp();
    cutOff(dir, at, { state: 'unclear', txid: TXID });
    assert.deepEqual(await others(dir, net, TX2), [TX2, undefined, openTxid]);
  }
});

test('the payment in place of ours is gone: no new one while ours may go through, and ours is the payment if it did', async () => {
  const begin = async () => {
    const dir = tmp();
    named(dir, { at: OLD() });
    const a = wallet(dir, { net: { knows: new Set([TX2]) } });
    assert.equal((await adoptPayment({ ...a.args, txid: TX2 })).txid, TX2);
    fs.writeFileSync(path.join(dir, `${JOB}.json`), JSON.stringify({ ...noteOf(dir), at: OLD() }));
    return dir;
  };
  const open = await begin();
  const { r, sent } = await again(open, { height: LAST }, { again: true });
  assert.deepEqual([r.code, r.mayPayAgain, sent], ['PAY_UNKNOWN', false, false]);
  assert.match(r.message, new RegExp(`${TX2}\\) any more, but another one of this machine, ${TXID}, may still go through`));
  assert.doesNotMatch(r.message, /--pay-again/);
  for (const n of [10, 11]) assert.equal((await again(open, { height: LAST + n }, { again: true })).sent, false);
  assert.equal((await again(open, { height: LAST + 12 }, { again: true })).sent, true, 'both are dead');

  const ours = await begin();
  const back = await again(ours, { knows: new Set([TXID]) }, { again: true });
  assert.deepEqual([back.r.ok, back.r.txid, back.r.otherTxid, back.sent, back.log.at(-1)], [true, TXID, undefined, false, `report ${TXID}`]);

  const both = await begin();
  assert.equal((await again(both, { knows: new Set([TXID, TX2]) }, { platformTxid: TX2 })).r.otherTxid, TXID);
  assert.deepEqual((await again(both, {})).r.ok, false, 'neither of them is there any more');
});

test('Junction41 says that the job is paid: one of ours beside that is still looked for, and the signed transaction is gone', async () => {
  const dir = tmp();
  assert.equal(await settlePayment(wallet(dir).args), null);
  named(dir);
  const look = (net, args) => settlePayment(wallet(dir, { net, args: { platformTxid: TX2, ...args } }).args);
  assert.equal((await look({})).openTxid, TXID);
  assert.deepEqual([noteOf(dir).txid, noteOf(dir).rawhex], [TX2, undefined]);
  assert.equal((await look({ knows: new Set([TXID]) })).otherTxid, TXID);

  const broken = tmp();
  fs.writeFileSync(path.join(broken, `${JOB}.json`), '{');
  assert.equal(await settlePayment(wallet(broken).args), null);
  assert.equal(fs.readFileSync(path.join(broken, `${JOB}.json`), 'utf8'), '{', 'a broken note says that something was begun');

  const same = tmp();
  named(same);
  const a = wallet(same, { args: { platformTxid: TXID } });
  assert.deepEqual(await settlePayment(a.args), { ok: true, txid: TXID, resumed: true });
  assert.deepEqual([a.log, noteOf(same).rawhex, noteOf(same).state], [[`ledger ${TXID}`], undefined, 'sent'], 'the run that was cut off could not write it into the ledger');
});

test('notes that somebody was told of: one of ours that did go out after all is told again', async () => {
  const dir = tmp();
  named(dir);
  const p = (net, args) => wallet(dir, { net: { knows: new Set([TX2]), ...net }, args }).args;
  const questions = async (args) => { let n = 0; await settleTold({ ...args, jobId: undefined, lookup: (id) => { n += 1; return args.lookup(id); } }); return n; };
  await payJobOnce(p({}, { platformTxid: TX2 }));
  assert.equal(await questions(p({})), 0, 'one that nobody was told of is finished as every other');
  markTold(dir, JOB);
  assert.equal(await questions(p({})), 1);
  assert.deepEqual(openPayments(dir), []);
  await settleTold({ ...p({ knows: new Set([TXID, TX2]) }), jobId: undefined });
  assert.deepEqual(openPayments(dir).map((n) => [n.id, n.txid, n.otherTxid]), [[JOB, TX2, TXID]]);
});

test('the signed transaction leaves the disk once it is in a block or dead, or two hours after Junction41 has it; so do half-written notes', async () => {
  const hasRaw = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile() && fs.readFileSync(path.join(dir, f), 'utf8').includes(RAW));
  const mined = tmp();
  named(mined);
  assert.equal((await again(mined, { knows: new Set([TXID]), confirmations: 0 })).r.ok, true);
  assert.deepEqual(hasRaw(mined), [`${JOB}.json`], 'one that waits for its block may still have to be sent again');
  await again(mined, { knows: new Set([TXID]) });
  assert.deepEqual(hasRaw(mined), []);
  const { r } = await again(mined, { height: LAST - 20 });
  assert.equal(r.code, 'PAY_UNKNOWN', 'its block was dropped');
  assert.match(r.message, /from block 5010 on/);
  assert.doesNotMatch(r.message, /sends this same transaction again/);

  const dead = tmp();
  named(dead, { gone: { times: 2, height: LAST + 11 } });
  await again(dead, { height: LAST + 12 });
  assert.deepEqual([hasRaw(dead), noteOf(dead).expiryHeight], [[], LAST]);

  // Others are tidied up whenever something is paid, in the folders of extensions too.
  const root = tmp();
  const folder = path.join(root, 'extensions-1');
  fs.mkdirSync(folder);
  const note = (extra) => JSON.stringify({ v: 1, jobId: 'x', state: 'sent', txid: TX2, rawhex: RAW, expiryHeight: LAST, at: OLD(), ...extra });
  for (const dir of [root, folder]) {
    fs.writeFileSync(path.join(dir, 'reported.json'), note({ reportedAt: OLD() }));
    fs.writeFileSync(path.join(dir, 'just-now.json'), note({ at: Date.now(), reportedAt: Date.now() }));
    fs.writeFileSync(path.join(dir, 'not-reported.json'), note({}));
    for (const [name, at] of [['half.json.123.tmp', OLD()], ['being-written.json.124.tmp', Date.now()]]) {
      fs.writeFileSync(path.join(dir, name), RAW);
      fs.utimesSync(path.join(dir, name), at / 1000, at / 1000);
    }
  }
  fs.writeFileSync(path.join(root, `${JOB}.json.99.tmp`), RAW); // of this very job, and nobody else writes here
  const half = wallet(root, { tx: 'cd'.repeat(32), raw: 'cc'.repeat(90) });
  assert.equal((await payJobOnce(half.args)).ok, true);
  const left = ['being-written.json.124.tmp', 'just-now.json', 'not-reported.json'];
  assert.deepEqual(hasRaw(root).sort(), [...left, ...left.map((f) => `extensions-1/${f}`)].sort());
  assert.deepEqual([JSON.parse(fs.readFileSync(path.join(folder, 'reported.json'), 'utf8')).txid, fs.existsSync(path.join(root, 'half.json.123.tmp'))], [TX2, false]);
  const from = wallet(folder, { tx: 'cd'.repeat(32), raw: 'cc'.repeat(90) });
  fs.writeFileSync(path.join(root, 'reported.json'), note({ reportedAt: OLD() }));
  assert.equal((await payJobOnce(from.args)).ok, true);
  assert.ok(!hasRaw(root).includes('reported.json'), 'also when an extension is paid');
});

test('tidying up is never in the way of a payment, nor of another program\'s', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'extensions-1'), 'not a folder');
  assert.equal((await payJobOnce(wallet(dir).args)).ok, true);

  // Between the look at a note and its lock, that job was paid anew.
  const busyDir = tmp();
  const file = path.join(busyDir, 'other.json');
  const note = (extra) => JSON.stringify({ v: 1, jobId: 'other', state: 'sent', txid: TX2, rawhex: RAW, expiryHeight: LAST, at: OLD(), ...extra });
  fs.writeFileSync(file, note({ reportedAt: OLD() }));
  const { readFileSync } = fs;
  fs.readFileSync = (f, ...more) => { const text = readFileSync(f, ...more); if (f === file) fs.writeFileSync(file, note({ state: 'sending', at: Date.now() })); return text; };
  try { assert.equal((await payJobOnce(wallet(busyDir).args)).ok, true); } finally { fs.readFileSync = readFileSync; }
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).rawhex, RAW);
});

test('a dead payment names the way out, also while the checks before a payment cannot be made', async () => {
  const outages = [
    Object.assign(new Error('fetch failed'), {}), Object.assign(new Error('bad gateway'), { statusCode: 502 }), Object.assign(new Error('session'), { statusCode: 401 }), Object.assign(new Error('too slow'), { statusCode: 408 }),
    Object.assign(new Error('slow down'), { statusCode: 429 }), Object.assign(new Error('The node gave no answer.'), { why: 'The node gave no answer.', passes: true }),
  ];
  const refusals = [new Error('PAY_NOT_PAYABLE: over. Order again.'), Object.assign(new Error('over. Order again.'), { why: 'over.' }), Object.assign(new Error('over'), { statusCode: 404 })];
  for (const [errors, wayOut] of [[outages, true], [refusals, false]]) {
    for (const e of errors) {
      const dir = tmp();
      named(dir, { gone: { times: 2, height: LAST + 11 } });
      const { r, log } = await again(dir, { height: LAST + 12, takes: true }, { askPlatform: async () => { throw e; } });
      assert.deepEqual([r.code, r.message.includes('--pay-again'), log], ['PAY_EXPIRED', wayOut, ['look up']], e.message);
      if (!wayOut) assert.match(r.message, /nor Junction41 knows it\. over\.$/);
    }
  }
});

test('a job that takes no payment any more: its old one is still looked for, until it can never go through', async () => {
  const dir = tmp();
  named(dir);
  const over = { askPlatform: async () => { throw new Error('PAY_NOT_PAYABLE: over'); } };
  for (const n of [10, 11]) assert.equal((await again(dir, { height: LAST + n }, over)).r.code, 'PAY_UNKNOWN');
  const { r } = await again(dir, { height: LAST + 12 }, over);
  assert.equal(r.code, 'PAY_EXPIRED');
  assert.doesNotMatch(r.message, /--pay-again/, 'there is nothing to pay any more');
});

test('sending the same payment again does not hold the wallet longer', async () => {
  const dir = tmp();
  named(dir);
  const stamp = { txid: TXID, at: Date.now() - 40 * 60_000, kind: 'hire-pay', jobId: JOB };
  for (const net of [{ takes: false }, { takes: true }]) {
    const a = wallet(dir, { stamp, net });
    await payJobOnce(a.args);
    assert.deepEqual(a.stamps.now, stamp);
  }
  const b = wallet(dir, { stamp, args: { jobId: 'other-job' } });
  assert.equal((await payJobOnce(b.args)).ok, true, 'the wallet is free after its half hour');
});

test('--txid beside a note with its transaction: the named one is taken, and ours is not sent again', async () => {
  for (const state of ['sending', 'sent']) {
    const dir = tmp();
    named(dir, { state });
    const a = wallet(dir, { net: { knows: new Set([TX2]) } });
    assert.deepEqual(await adoptPayment({ ...a.args, txid: TX2 }), { ok: true, txid: TX2, resumed: true, openTxid: TXID }, state);
    assert.ok(!a.log.includes('send again'));
    assert.deepEqual([noteOf(dir).rawhex, noteOf(dir).ours.txid], [undefined, TXID]);
  }
  const dir = tmp();
  named(dir, { state: 'sent' });
  const a = wallet(dir, { net: { knows: new Set([TXID, TX2]) } });
  assert.equal((await adoptPayment({ ...a.args, txid: TX2 })).txid, TXID, 'ours did go out');
  const theirs = tmp();
  named(theirs);
  const b = wallet(theirs, { net: { knows: new Set([TX2, 'cd'.repeat(32)]) }, args: { platformTxid: 'cd'.repeat(32) } });
  assert.equal((await adoptPayment({ ...b.args, txid: TX2 })).txid, 'cd'.repeat(32), 'Junction41 has one');
});

test('--txid after a run that never had a transaction is kept like after none', async () => {
  const dir = tmp();
  cutOff(dir, Date.now(), { state: 'building' });
  const a = wallet(dir, { net: { silent: true } });
  assert.equal((await adoptPayment({ ...a.args, txid: TX2 })).code, 'PAY_UNKNOWN');
  const b = wallet(dir, { net: { silent: true } });
  assert.deepEqual([(await payJobOnce(b.args)).txid, b.log.includes('send')], [TX2, false]);
});

test('a note that is there but cannot be opened is not a missing one, nor is a folder', { skip: process.getuid() === 0 }, async () => {
  const dir = tmp();
  named(dir);
  fs.chmodSync(path.join(dir, `${JOB}.json`), 0);
  const { r, sent } = await again(dir, { takes: true });
  assert.deepEqual([r.code, sent], ['PAY_UNKNOWN', false]);
  fs.chmodSync(dir, 0);
  try {
    assert.throws(() => openPayments(dir), /EACCES/);
    await assert.rejects(async () => resumeJobPayment(wallet(dir).args), /EACCES/);
  } finally { fs.chmodSync(dir, 0o700); }
});

test('Junction41 found the payment that was cut off: it is reported, and goes into the spend ledger once', async () => {
  const dir = tmp();
  named(dir);
  for (const ledger of [[`ledger ${TXID}`], []]) {
    const a = wallet(dir, { args: { platformTxid: TXID } });
    assert.equal((await payJobOnce(a.args)).ok, true);
    assert.deepEqual(a.log.filter((l) => l.startsWith('ledger')), ledger);
  }
});

// ── What 2.38.0 left beside a note of ours: somebody went back to it for a while ──

/** A folder for our notes, with 2.38.0's file beside it. */
function beside(entry) {
  const base = tmp();
  const dir = path.join(base, 'payments');
  const old = path.join(base, 'pay-jobs', 'unrecorded-payments.json');
  fs.mkdirSync(dir);
  fs.mkdirSync(path.dirname(old));
  fs.writeFileSync(old, JSON.stringify({ [JOB]: entry }));
  const mine = (note) => fs.writeFileSync(path.join(dir, `${JOB}.json`), JSON.stringify({ v: 1, jobId: JOB, buyer: 'b', outputs: OUTPUTS, amount: 0.05, state: 'sending', at: Date.now(), ...note }));
  return { dir, mine, left: () => Object.keys(JSON.parse(fs.readFileSync(old, 'utf8'))), note: () => JSON.parse(fs.readFileSync(path.join(dir, `${JOB}.json`), 'utf8')) };
}
const TRACKED = { txid: TXID, rawhex: RAW, expiryHeight: LAST };

test('2.38.0 paid while ours was cut off: its payment is reported, and ours is never sent beside it, also with --pay-again', async () => {
  const w = beside({ txid: TX2, amount: 0.05, at: OLD() });
  w.mine(TRACKED);
  const none = wallet(w.dir, { net: { height: LAST + 100 } });
  const sent = [];
  none.args.resend = async (raw) => { sent.push(raw); };
  for (const again of [false, true, true, true, true]) {
    none.net.height += 1;
    assert.equal((await payJobOnce({ ...none.args, again })).ok, false);
  }
  assert.deepEqual([sent, none.log.includes('send'), w.left()], [[], false, []]);
  none.net.knows.add(TX2);
  const r = await payJobOnce(none.args);
  assert.deepEqual([r.ok, r.txid], [true, TX2]);
  assert.ok(!JSON.stringify(w.note()).includes(RAW), 'the signed one is gone');
});

test('ours is on record, and 2.38.0 paid too: the owner hears of both', async () => {
  const w = beside({ txid: TX2, amount: 0.05, at: Date.now() });
  w.mine({ state: 'sent', txid: TXID, reportedAt: Date.now() });
  const a = wallet(w.dir, {});
  a.net.knows.add(TXID).add(TX2);
  const r = await resumeJobPayment(a.args);
  assert.deepEqual([r.ok, r.txid, r.otherTxid, w.left()], [true, TXID, TX2, []]);
});

test('2.38.0 was cut off beside a note of ours: nothing for two hours, and ours isn\'t sent again after that', async () => {
  const early = beside({ txid: null, inflight: true, startedAt: Date.now() });
  early.mine(TRACKED);
  const a = wallet(early.dir, {});
  const sent = [];
  a.args.resend = async (raw) => { sent.push(raw); };
  const r = await payJobOnce({ ...a.args, again: true });
  assert.deepEqual([r.ok, r.code, r.mayPayAgain, early.left()], [false, 'PAY_UNKNOWN', false, [JOB]]);
  const late = beside({ txid: null, inflight: true, startedAt: OLD() });
  late.mine(TRACKED);
  const b = wallet(late.dir, {});
  b.args.resend = a.args.resend;
  assert.equal((await payJobOnce(b.args)).ok, false);
  assert.deepEqual([late.left(), attemptsOf(late.dir, JOB), sent, a.log.includes('send'), b.log.includes('send')], [[], 2, [], false, false]);
});

test('the same payment in both is one; a note of ours that can\'t be read, or that names two others, stops everything', async () => {
  const same = beside({ txid: TXID, at: Date.now() });
  same.mine(TRACKED);
  const a = wallet(same.dir, {});
  a.net.knows.add(TXID);
  const r = await resumeJobPayment(a.args);
  assert.deepEqual([r.ok, r.txid, r.otherTxid, r.openTxid, same.left()], [true, TXID, undefined, undefined, []]);
  for (const note of [{ v: 2 }, { txid: TXID, state: 'sent', ours: { txid: '01'.repeat(32), at: Date.now() } }]) {
    const w = beside({ txid: TX2, at: OLD() });
    w.mine(note);
    const b = wallet(w.dir, {});
    assert.deepEqual([(await payJobOnce({ ...b.args, again: true })).code, w.left(), b.log], ['PAY_OLD_NOTES', [JOB], []]);
  }
});

test('the line for the spend limits that could not be written is written by the next run', async () => {
  const dir = tmp();
  const a = wallet(dir, {});
  a.args.recordSend = () => { throw new Error('no space'); };
  a.args.unsent = () => { a.log.push('given back'); };
  const r = await payJobOnce(a.args);
  assert.ok(!a.log.includes('given back'), 'it left, so it keeps its place in the hour, although the line is missing');
  assert.deepEqual([r.ok, r.code, r.recorded, r.txid], [false, 'PAY_LOCAL_WRITE_FAILED', true, TXID]);
  assert.match(r.message, /the line for the spend limits/);
  const b = wallet(dir, { net: { knows: new Set([TXID]) } });
  assert.equal((await payJobOnce(b.args)).ok, true);
  assert.equal((await payJobOnce(b.args)).ok, true);
  assert.deepEqual(b.log.filter((l) => l.startsWith('ledger')), [`ledger ${TXID}`], 'once');
});

test('a session that Junction41 doesn\'t take is no refusal of the payment: the next run reports it', async () => {
  const dir = tmp();
  let status = 403;
  const a = wallet(dir, { args: { report: async () => { if (status) throw Object.assign(new Error('Not your job'), { statusCode: status, code: 'FORBIDDEN' }); } } });
  const r = await payJobOnce(a.args);
  assert.deepEqual([r.ok, r.code], [false, 'PAY_NOT_REPORTED']);
  assert.doesNotMatch(r.message, /refused/);
  status = 0;
  assert.equal((await payJobOnce(a.args)).ok, true);
});
