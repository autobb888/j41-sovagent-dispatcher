'use strict';
// One job, one payment: the note is on disk before the money moves, and a payment that may have gone out is never sent again.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { payJobOnce, resumeJobPayment } = require('../src/hire-payment');

const JOB = '0b0f8c1e-2f5a-4c1d-9a51-6f5f0c1d2e3f';
const TXID = 'ab'.repeat(32);
const OUTPUTS = [{ address: 'RSeller', amount: 0.05 }, { address: 'RFee', amount: 0.0025 }];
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
      dir, jobId: JOB, buyer: 'buyer-1', outputs: OUTPUTS, amount: 0.05,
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
    const files = fs.readdirSync(dir);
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
  assert.equal(second.code, 'PAY_UNKNOWN');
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
  assert.deepEqual(fs.readdirSync(dir), []);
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
  const TX2 = 'ef'.repeat(32);
  for (const lookup of [async () => ({}), async () => { throw new Error('502'); }]) {
    const known = rig(dir, { args: { again: true, lookup } });
    assert.equal((await payJobOnce(known.args)).txid, TXID, 'known to the network, or no answer: --pay-again sends nothing');
    assert.ok(!known.log.includes('send'));
  }
  const again = rig(dir, { args: { again: true, lookup: async () => { throw notFound(); }, send: async () => TX2 } });
  assert.deepEqual(await payJobOnce(again.args), { ok: true, txid: TX2, resumed: false });
  const files = fs.readdirSync(dir).sort();
  assert.equal(files.length, 2, 'the first note is kept');
  assert.ok(files.some((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).txid === TXID));
});

test('--pay-again waits while the first attempt may still be running', async () => {
  const dir = tmp();
  const file = path.join(dir, `${JOB}.json`);
  const note = { v: 1, jobId: JOB, buyer: 'b', outputs: OUTPUTS, amount: 0.05, state: 'sending', txid: null, at: Date.now() - 60_000 };
  fs.writeFileSync(file, JSON.stringify(note));
  const early = rig(dir, { args: { again: true } });
  assert.equal((await payJobOnce(early.args)).code, 'PAY_UNKNOWN');
  assert.deepEqual(early.log, []);
  fs.writeFileSync(file, JSON.stringify({ ...note, at: Date.now() - 11 * 60_000 }));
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
