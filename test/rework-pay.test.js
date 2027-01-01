'use strict';
// Final review lane C, I7: a priced rework from the dispatcher.
//  - rework-accept shows the price (rework_cost + fee) and, under --json, runs the spend gate
//    before anything is accepted; it prints the platform's reworkInvoice.
//  - pay-rework pays the open reworkInvoice as every payment here is made (hire-payment.js), and
//    only the missing leg when one is already recorded.
//
// The CLI runs in its own process: rework-accept through test/fixtures/buyer-cli-driver.js (a scripted
// SDK), pay-rework against the fake Junction41 of test/helpers/pay-scene.js. What a kill in the middle of
// a payment leaves is in pay-cli.test.js, and what 2.38.0 left in pay-upgrade.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { TESTNET_FEE_ADDRESS } = require('../src/platform-fee');
const { scene, onItsWay, pays, lies, JOB: JOB_ID, BUYER, SELLER, THIEF, NAME } = require('./helpers/pay-scene');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/index.js');

const TX = 'ab'.repeat(32);
const TX2 = 'cd'.repeat(32);
const DRIVER = path.join(__dirname, 'fixtures', 'buyer-cli-driver.js');
const NODE = process.execPath;
const SELLER_R = 'RSe11erAddr1111111111111111111111';
const FEE_R = 'RFeeAddr111111111111111111111111111';
const KEYS = generateKeypair('verustest');

const INVOICE = { extensionId: 'rw-1', amount: 2, fee: 0.1, status: 'approved', legsRecorded: { agent: false, fee: false } };
const JOB = {
  id: 'job-1', status: 'rework', amount: 10, currency: 'VRSC', buyerVerusId: 'buyer1@', sellerVerusId: 'seller1@',
  jobHash: 'ee'.repeat(32),
  payment: { address: SELLER_R, platformFeeAddress: FEE_R, feeRate: 0.05, feeAmount: 0.5 },
  reworkInvoice: INVOICE,
};
const EXT = { id: 'rw-1', jobId: 'job-1', kind: 'rework', amount: 2, status: 'approved', agentTxid: null, feeTxid: null };

function buyerHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rework-pay-'));
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'buyer1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({
    identity: 'buyer1@', iAddress: 'iBuyer1111111111111111111111111', address: KEYS.address, wif: KEYS.wif,
  }));
  return home;
}

function drive(home, argv, scenario = {}) {
  const tag = `${Date.now()}-${Math.random()}`;
  const scen = path.join(home, `scenario-${tag}.json`);
  const calls = path.join(home, `calls-${tag}.jsonl`);
  fs.writeFileSync(scen, JSON.stringify({
    job: JOB, extensions: [EXT], payInfo: { address: SELLER_R }, ...scenario,
  }));
  fs.writeFileSync(calls, '');
  const env = { ...process.env, HOME: home, J41_DRIVER_SCENARIO: scen, J41_DRIVER_CALLS: calls, J41_HEADLESS_MAINNET_PAY: '' };
  const r = spawnSync(NODE, [DRIVER, ...argv], { encoding: 'utf8', input: '', timeout: 60_000, env });
  const lines = fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  let out = null;
  const t = (r.stdout || '').trim();
  const at = t.lastIndexOf('\n{');
  try { out = JSON.parse(at >= 0 ? t.slice(at + 1) : t); } catch { out = null; }
  return { status: r.status, signal: r.signal, out, calls: lines, stdout: r.stdout, stderr: r.stderr };
}
const of = (r, call) => r.calls.filter((c) => c.call === call);
const ACCEPT = ['rework-accept', 'buyer1', 'job-1', '--yes', '--json'];

// ── rework-accept ──

test('I7: rework-accept reads the price first and prints the reworkInvoice', () => {
  const home = buyerHome();
  const r = drive(home, ACCEPT, {
    job: { ...JOB, status: 'disputed', reworkInvoice: null },
    dispute: { rework_cost: 2, action: 'rework' },
    acceptRework: { status: 'ok', message: 'Rework accepted. Pay 2 + 0.1 fee within 24h', reworkInvoice: { extensionId: 'rw-1', amount: 2, fee: 0.1, status: 'approved' } },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const order = r.calls.map((c) => c.call);
  assert.ok(order.indexOf('getDispute') > -1 && order.indexOf('getDispute') < order.indexOf('acceptRework'), 'the price is read before the accept');
  assert.equal(r.out.reworkCost, 2);
  assert.equal(r.out.fee, 0.1);
  assert.deepEqual(r.out.reworkInvoice, { extensionId: 'rw-1', amount: 2, fee: 0.1, status: 'approved' });
});

test('I7: rework-accept --json runs the spend gate on a priced rework and accepts nothing when it refuses', () => {
  const home = buyerHome();
  // A cooldown is active for this job's payments: the gate refuses (retryable), nothing accepted.
  const hist = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(hist, { recursive: true });
  fs.writeFileSync(path.join(hist, 'send-history.json'), JSON.stringify({ perJob: { 'payment:job-1': [{ timestamp: Date.now(), amount: 10 }] }, global: [] }));
  const r = drive(home, ACCEPT, {
    job: { ...JOB, status: 'disputed', reworkInvoice: null },
    dispute: { rework_cost: 2, action: 'rework' },
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.out && r.out.code, 'SPEND_DENIED', r.stdout);
  assert.equal(of(r, 'acceptRework').length, 0, 'nothing accepted');
});

test('I7: rework-accept refuses blind when the dispute cannot be read (fail closed)', () => {
  const home = buyerHome();
  const r = drive(home, ACCEPT, { job: { ...JOB, status: 'disputed', reworkInvoice: null }, dispute: null });
  assert.equal(r.status, 1);
  assert.equal(r.out && r.out.code, 'REWORK_QUOTE_FAILED', r.stdout);
  assert.equal(of(r, 'acceptRework').length, 0);
});

// ── pay-rework ──

const PAY = ['pay-rework', 'agent-1', JOB_ID];
/** A job whose rework is to be paid; `row` and `invoice` change what Junction41 says of it. */
async function invoiced(t, { row = {}, invoice = {}, ...over } = {}) {
  const w = await scene(t, { looks: true, ...over });
  Object.assign(w.s.job, { status: 'rework', reworkInvoice: { extensionId: 'rw-1', amount: 1, fee: 0.05, ...invoice } });
  w.s.extensions.push({ id: 'rw-1', kind: 'rework', amount: 1, status: 'approved', requester: BUYER, agentTxid: null, feeTxid: null, ...row });
  const { address, platformFeeAddress } = w.s.job.payment;
  return { ...w, seller: address, fee: platformFeeAddress };
}

test('I7: pay-rework pays both legs in one transaction and records the same txid for both', async (t) => {
  const { s, run, ledger, seller, fee } = await invoiced(t);
  const { out } = await run(PAY);
  assert.deepEqual([out.ok, out.code, out.txid, out.total], [true, 'REWORK_PAID', s.txid, 1.05], JSON.stringify(out));
  assert.deepEqual(out.outputs, [{ address: seller, amount: 1 }, { address: fee, amount: 0.05 }]);
  assert.deepEqual([s.extensions[0].agentTxid, s.extensions[0].feeTxid, s.broadcasts.length], [s.txid, s.txid, 1]);
  assert.deepEqual(ledger().map((l) => l.amount), [1.05], 'the spend limits count all of it');
  const again = await run(PAY);
  assert.deepEqual([again.out.code, s.broadcasts.length], ['REWORK_ALREADY_PAID', 1]);
});

test('I7: one leg already recorded: only the missing leg is paid and recorded', async (t) => {
  const { s, run, fee } = await invoiced(t, { row: { agentTxid: TX2 } });
  const { out } = await run(PAY);
  assert.deepEqual([out.ok, out.legs, out.outputs], [true, { agent: false, fee: true }, [{ address: fee, amount: 0.05 }]], JSON.stringify(out));
  assert.deepEqual([s.extensions[0].agentTxid, s.extensions[0].feeTxid], [TX2, s.txid]);
});

test('I7: an invoice already paid, late on chain (unpaid) or over is never paid', async (t) => {
  for (const [row, code] of [[{ agentTxid: TX2, feeTxid: TX2 }, 'REWORK_ALREADY_PAID'], [{ status: 'unpaid' }, 'REWORK_AWAITING_CONFIRMATION'], [{ status: 'expired' }, 'REWORK_NOT_PAYABLE'], [{ kind: 'extension' }, 'REWORK_NOT_PAYABLE']]) {
    const { s, run } = await invoiced(t, { row });
    assert.equal((await run(PAY)).out.code, code);
    assert.equal(s.broadcasts.length, 0);
  }
});

test('a rework that was paid with a phone, and whose payment waits for its block, isn\'t paid a second time', async (t) => {
  for (const sides of [['labour', 'fee'], ['fee']]) {
    const { s, run } = await invoiced(t);
    s.job.paymentsSeen = onItsWay(`ext:${s.extensions[0].id}`, TX2, sides);
    const { out } = await run(PAY);
    assert.deepEqual([out.ok, out.code, out.txid, out.retryable, s.broadcasts.length], [false, 'PAY_ALREADY_SENT', TX2, true, 0], JSON.stringify(out));
  }
});

test('I7: --json runs the spend gate before the send; a fee that can\'t be right is refused', async (t) => {
  const limited = await invoiced(t);
  fs.writeFileSync(path.join(limited.home, '.j41', 'dispatcher', 'send-history.json'), JSON.stringify({ perJob: { [`payment:${JOB_ID}`]: [{ timestamp: Date.now(), amount: 10 }] }, global: [] }));
  assert.equal((await limited.run(PAY)).out.code, 'SPEND_DENIED');
  for (const invoice of [{ fee: 0.005 }, { fee: 2 }, { fee: 0.1 }, { fee: null }, { amount: 'x' }, { amount: 2, fee: 0.1 }]) {
    const { s, run } = await invoiced(t, { invoice });
    const { out } = await run(PAY);
    assert.deepEqual([out.code, s.broadcasts.length], ['REWORK_BAD_INVOICE', 0], JSON.stringify(out));
  }
  assert.equal(limited.s.broadcasts.length, 0);
});

test('a rework is paid to the seller that the job was ordered from, and to nobody else', async (t) => {
  const other = await invoiced(t);
  const address = lies(other.s);
  const { out } = await other.run(PAY);
  assert.deepEqual([out.ok, other.s.broadcasts.length], [true, 1], JSON.stringify(out));
  assert.deepEqual([SELLER, address].map((to) => pays(other.s.broadcasts[0], to)), [true, false]);

  const thief = await invoiced(t);
  lies(thief.s, { asSeller: true });
  for (const more of [[], ['--seller', THIEF]]) assert.deepEqual([(await thief.run([...PAY, ...more])).out.code, thief.s.broadcasts], ['PAY_SELLER_DIFFERS', []]);

  const website = await invoiced(t, { noted: null });
  assert.deepEqual([(await website.run(PAY)).out.code, website.s.broadcasts], ['PAY_SELLER_UNKNOWN', []]);
  const no = await website.run(PAY, { typed: 'n\n' });
  assert.deepEqual([no.stdout.includes(`${NAME} (${SELLER})`), website.s.broadcasts], [true, []], no.stdout);
  assert.equal((await website.run([...PAY, '--seller', 'shop.agentplatform@'])).out.ok, true);

  const fee = await invoiced(t);
  assert.deepEqual([(await fee.run(PAY, { env: { J41_PLATFORM_FEE_ADDRESS: SELLER } })).out.code, fee.s.broadcasts], ['PAY_FEE_ADDRESS', []]);
  const onlyFee = await invoiced(t, { row: { agentTxid: TX2 } });
  assert.deepEqual([(await onlyFee.run(PAY, { env: { J41_PLATFORM_FEE_ADDRESS: SELLER } })).out.code, onlyFee.s.broadcasts], ['PAY_FEE_ADDRESS', []], 'also where only the fee is open');
});

test('a rework is paid at the price that was accepted here, and at none that Junction41 names later', async (t) => {
  const { s, run } = await scene(t, { looks: true, redoAt: null });
  s.job.status = 'disputed';
  const bill = (id, amount) => {
    s.job = { ...s.job, status: 'rework', reworkInvoice: { extensionId: id, amount, fee: amount * 0.05, status: 'approved' } };
    s.extensions = [{ id, kind: 'rework', amount, status: 'approved', requester: BUYER, agentTxid: null, feeTxid: null }];
    return s.job.reworkInvoice;
  };
  s.answers = ({ at, send }) => {
    if (at === `GET /v1/jobs/${JOB_ID}/dispute`) send(200, { dispute: { action: 'rework', rework_cost: 1 } });
    else if (at === `POST /v1/jobs/${JOB_ID}/dispute/rework-accept`) send(200, { status: 'rework', reworkInvoice: bill('rw-1', 4) });
    else return false;
    return true;
  };
  const accepted = await run(['rework-accept', 'agent-1', JOB_ID]);
  assert.deepEqual([accepted.out.ok, accepted.out.code, accepted.out.reworkCost, accepted.out.priceChanged], [true, 'REWORK_ACCEPTED', 1, true], JSON.stringify(accepted.out));
  for (const more of [[], ['--amount', '4'], ['--force']]) {
    const { out } = await run([...PAY, ...more]);
    assert.deepEqual([out.code, out.extensionId, s.broadcasts], ['PAY_AMOUNT_DIFFERS', 'rw-1', []], JSON.stringify(out));
  }
  const asked = await run(PAY, { typed: 'y\n' });
  assert.deepEqual([asked.status, s.broadcasts], [1, []], 'and no person is asked for it either');
  bill('rw-1', 1);
  assert.deepEqual([(await run([...PAY, '--amount', '0.5'])).out.code, s.broadcasts], ['PAY_AMOUNT_DIFFERS', []]);
  const { out } = await run(PAY);
  assert.deepEqual([out.ok, out.total, s.broadcasts.length], [true, 1.05, 1], JSON.stringify(out));
  // The next one was accepted on the website: what was agreed to for this one says nothing about it.
  bill('rw-2', 1);
  assert.deepEqual([(await run(PAY)).out.code, s.broadcasts.length], ['PAY_AMOUNT_UNKNOWN', 1]);
});

test('a rework that was accepted on the website: a program says with --amount what was agreed to, a person sees it, and what was started is finished', async (t) => {
  const { s, run } = await invoiced(t, { redoAt: null });
  const none = await run(PAY);
  assert.deepEqual([none.out.code, s.broadcasts], ['PAY_AMOUNT_UNKNOWN', []], JSON.stringify(none.out));
  assert.match(none.out.message, /asks for 1 .*--amount/s);
  for (const [amount, code] of [['0.99', 'PAY_AMOUNT_DIFFERS'], ['x', 'BAD_AMOUNT'], ['0', 'BAD_AMOUNT']]) assert.deepEqual([(await run([...PAY, '--amount', amount])).out.code, s.broadcasts], [code, []]);
  const no = await run(PAY, { typed: 'n\n' });
  assert.deepEqual([no.stdout.includes('1.05'), s.broadcasts], [true, []], no.stdout);
  await run([...PAY, '--amount', '1'], { kill: true });
  s.network.add(s.txid);
  const { out } = await run(PAY);
  assert.deepEqual([out.ok, out.resumed, new Set(s.broadcasts).size], [true, true, 1], JSON.stringify(out));
});

test('an accept that nobody heard the end of: the price that was shown counts, and the person\'s own word before it', async (t) => {
  const w = await invoiced(t, { redoAt: 0.5 });
  assert.deepEqual([(await w.run(PAY)).out.code, w.s.broadcasts], ['PAY_AMOUNT_DIFFERS', []]);
  assert.equal((await w.run([...PAY, '--amount', '1'])).out.ok, true, 'they have accepted another offer on the website since');
});

/** Junction41's side of runBuyerPayRework, and its caller's. */
function unit({ rows, send = async () => TX }) {
  const calls = [];
  let reads = 0;
  const notesDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rework-unit-')), 'payments', 'rework-job-1');
  let stamp = null;
  const seller = generateKeypair('verustest').address;
  const job = { ...JOB, payment: { ...JOB.payment, address: seller, platformFeeAddress: TESTNET_FEE_ADDRESS } };
  const client = {
    getJob: async () => JSON.parse(JSON.stringify(job)),
    getExtensions: async () => { reads += 1; return [{ ...EXT, ...rows[Math.min(reads, rows.length) - 1] }]; },
    getTxStatus: async (txid) => ({ txid, confirmations: 1 }),
    payExtension: async (...a) => { calls.push(['report', ...a.slice(2)]); },
  };
  return {
    calls,
    pay: (more) => require('../src/buyer-rework').runBuyerPayRework({
      client, keys: { identity: 'buyer1@' }, jobId: 'job-1', buyerAgentId: 'buyer1', yes: true, agreed: { amount: 2, invoice: null }, notesDir, payeeFor: async (job) => ({ ok: true, job, text: 'the seller', keep: () => {} }),
      stamps: { load: () => stamp, save: (r) => { stamp = r; }, clear: () => { stamp = null; } },
      sendMultiPayment: async (outputs) => { calls.push(['send', outputs.length]); return send(); }, ...more,
    }),
  };
}

test('before it asks or pays it says who the seller is, and who runs them for whom, to whoever knows what is noted about them', async () => {
  const w = unit({ rows: [{}] });
  const runBy = { host: 'iHost', owner: 'iOwner' };
  const said = [];
  const payeeFor = async (job) => ({ ok: true, who: 'iShop', runBy, job, text: 'the owner', keep: () => {} });
  const r = await w.pay({ payeeFor, yes: false, tellOf: async (...a) => { said.push(a); }, confirm: async () => { assert.equal(said.length, 1); return false; } });
  assert.deepEqual([r.cancelled, w.calls, said], [true, [], [['iShop', undefined, runBy]]], JSON.stringify(r));
});

test('I7: a leg recorded between the first read and the send: nothing is sent, and the next run pays the other one', async () => {
  const w = unit({ rows: [{}, { agentTxid: TX2 }] });
  const r = await w.pay();
  assert.deepEqual([r.code, w.calls], ['REWORK_CHANGED', []], JSON.stringify(r));
  const next = await w.pay();
  assert.deepEqual([next.ok, next.legs, w.calls], [true, { agent: false, fee: true }, [['send', 1], ['report', undefined, TX]]], JSON.stringify(next));
});

test('I7: an answer nobody heard is given again; a rework paid and told of makes room for the next invoice', async () => {
  const w = unit({ rows: [{}] });
  const first = await w.pay();
  assert.deepEqual([first.ok, first.resumed], [true, undefined], JSON.stringify(first));
  const again = await w.pay();
  assert.deepEqual([again.ok, again.resumed, again.txid], [true, true, TX]);
  again.told();
  assert.deepEqual(w.calls.filter(([what]) => what === 'send').length, 1);
});

test('I7: an unclear send is never made again by itself; --txid names what the owner found, and sends nothing', async () => {
  const w = unit({ rows: [{}], send: async () => { throw Object.assign(new Error('socket hang up'), { broadcastAmbiguous: true }); } });
  for (const more of [{}, { force: true }, { payAgain: true }]) assert.equal((await w.pay(more)).code, 'PAY_UNKNOWN');
  assert.equal((await w.pay({ txid: 'nonsense' })).code, 'REWORK_PAY_FAILED');
  const named = await w.pay({ txid: TX });
  assert.deepEqual([named.ok, named.txid], [true, TX], JSON.stringify(named));
  assert.deepEqual(w.calls, [['send', 2], ['report', TX, TX]]);
  assert.equal((await unit({ rows: [{}] }).pay({ txid: TX })).code, 'REWORK_NOTHING_OPEN');
});
