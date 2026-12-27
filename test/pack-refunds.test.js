'use strict';
/** What goes back of an order for a pack: may it (src/orders/refund-check.js), and `packs stop`. The last tests go through the sweep and `refunds approve`. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-refunds-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { orderRefundHold } = require('../src/orders/refund-check');
const { notePaidBack } = require('../src/refund-payee');
const { buildStrandedRefundEntry, parseLeg, strandedKey } = require('../src/stranded-refunds');
const { packWorld, outputTo, LISTING, PACK } = require('./helpers/pack-world');

const PAYER = 'RWhoPaidXXXXXXXXXXXXXXXXXXXXXXXXXX';
const OTHER = 'RSomebodyElseXXXXXXXXXXXXXXXXXXXXX';
const GIVES_BACK = { v: 1, id: 'apples', name: LISTING, status: 'active', price: [{ currency: 'VRSCTEST', amount: '1' }], sovguard: 'none', agent: {}, packs: [PACK], terms: { stopped: 'unused' } };
const vinOf = (...from) => from.map((a) => ({ txid: 'ab'.repeat(32), vout: 0, ...(a && { addresses: [a] }) }));
const buried = (w, more = {}) => ({ confirmations: 20, blocktime: Math.floor(w.at.now / 1000), vin: vinOf(PAYER), ...more });
const rowOf = (w, code, more = {}) => {
  const { txid, amount } = w.j41.view(code).legs.find((l) => l.role === 'seller');
  return { legId: `order:part-${code}`, kind: 'order', why: 'unpaid', jobId: null, contractId: null, orderCode: code, buyerVerusId: null, payAddress: PAYER, amount: Number(amount), currency: 'VRSCTEST', txid, createdAt: '2026-12-26T12:00:00.000Z', claimId: null, ...more };
};
/** May what this row says go back? null, or why not. */
async function may(w, row, over = {}) {
  const leg = parseLeg(row);
  assert.ok(leg, 'the row can be read');
  const entry = buildStrandedRefundEntry(leg, 'agent-1', { nativeCoin: 'VRSCTEST' });
  const seen = {};
  const why = await orderRefundHold({ dir: w.dir, source: w.node, orders: w.orders, agent: w.agent, key: strandedKey(leg.legId), entry, jobPaying: (txid) => w.jobs.get(txid) ?? null, contractPaying: () => null, seen, ...over });
  return { why, seen, entry };
}
/** An order that was signed here and whose first part is paid and buried. */
async function paid(t, { world, pay } = {}) {
  const w = packWorld(t, world);
  const { code, secret } = w.j41.order();
  await w.orders.sign(w.agent, code);
  const txid = w.pay(code, 'seller', { more: buried(w), ...pay });
  return { w, code, secret, txid };
}

test('what was paid after the seller\'s VerusID was revoked goes back, and says so', async (t) => {
  const { w, code } = await paid(t);
  const { why, entry } = await may(w, rowOf(w, code, { why: 'address_revoked' }));
  assert.equal(why, null);
  assert.match(entry.reason, new RegExp(`order for a pack that was paid after the VerusID was revoked: .*order ${code}`));
});

test('an order that never began goes back to the address that paid, once', async (t) => {
  const { w, code, txid } = await paid(t);
  const row = rowOf(w, code);
  const { why, seen, entry } = await may(w, row);
  assert.equal(why, null);
  assert.deepEqual([seen.txids, entry.status, entry.strandedJobId, entry.buyerAddress], [[txid], 'pending_approval', null, PAYER]);
  assert.match(entry.reason, new RegExp(`never began.*order ${code}`));
  assert.equal(notePaidBack(w.dir, 'stranded:another', { jobId: 'another', txids: [txid] }, 0.1), null);
  assert.match((await may(w, row)).why, /goes back with another refund already \(stranded:another\)/);
});

test('an order that this sovagent never signed is held, and so is one whose signature isn\'t its own', async (t) => {
  const { w, code } = await paid(t);
  const row = rowOf(w, code);
  assert.match((await may(w, { ...row, orderCode: 'J41-ZZZZZZZZ' })).why, /has signed no order J41-ZZZZZZZZ/);
  fs.rmSync(path.join(w.dir, `${code}.json`));
  assert.equal((await may(w, row)).why, null, 'its file is lost, and Junction41 shows the signature');
  fs.rmSync(path.join(w.dir, `${code}.json`));
  w.j41.orders.get(code).signature = 'A'.repeat(88);
  assert.match((await may(w, row)).why, /has signed no order/);
});

test('it goes to nobody but who paid, by the seller\'s own node', async (t) => {
  for (const [what, vin, says] of [
    ['another payer', vinOf(OTHER), /was not made by RWhoPaid/],
    ['paid from an exchange', vinOf(PAYER, OTHER), /from 2 addresses, as from an exchange/],
    ['paid from a private address', [], /doesn't say who made the payment.*entered by hand/],
    ['a node that doesn\'t say whose', vinOf(null), /doesn't say who made the payment/],
  ]) {
    const { w, code } = await paid(t);
    w.node.txs.get(rowOf(w, code).txid).vin = vin;
    assert.match((await may(w, rowOf(w, code))).why, says, what);
  }
  const { w, code } = await paid(t);
  w.node.txs.get(rowOf(w, code).txid).vin = vinOf(null);
  w.node.txs.set('ab'.repeat(32), { txid: 'ab'.repeat(32), vout: [outputTo(PAYER, 9e8)] });
  assert.equal((await may(w, rowOf(w, code))).why, null, 'the payment before it says whose it was');
});

test('the payment has to be there: to this sovagent, that amount, deep, after the order, and for nothing else', async (t) => {
  const { w, code, txid } = await paid(t);
  const row = rowOf(w, code);
  const tx = w.node.txs.get(txid);
  const whyWith = async (change, over) => { w.node.txs.set(txid, { ...tx, ...change }); const { why } = await may(w, row, over); w.node.txs.set(txid, tx); return why; };
  assert.match(await whyWith({ confirmations: 5 }), /waits for 6/);
  assert.match(await whyWith({ vout: [outputTo(w.seller, 1)] }), /didn't pay you/);
  assert.match(await whyWith({ vout: [outputTo(OTHER, tx.vout[0].valueSat)] }), /didn't pay you/);
  assert.match(await whyWith({ blocktime: Math.floor(w.at.now / 1000) - 3600 }), /before the order was signed/);
  assert.match(await whyWith({}, { contractPaying: () => 'c-1' }), /made for something else \(c-1\)/);
  w.jobs.set(txid, 'job-1');
  assert.match(await whyWith({}), /made for something else \(job-1\)/);
  w.jobs.clear();
  w.orders.store.takePayment(txid, tx.vout[0].valueSat, 'J41-00000009');
  assert.match(await whyWith({}), /made for the order J41-00000009/);
  w.node.txs.delete(txid);
  assert.match((await may(w, row)).why, /does not show the payment/);
  w.node.error = Object.assign(new Error('away'), { code: 'CHAIN_RPC_DOWN' });
  assert.match((await may(w, row)).why, /did not answer/);
  w.node.error = Object.assign(new Error('no'), { code: 'CHAIN_RPC_ERROR', rpcCode: -32601 });
  assert.match((await may(w, row)).why, /looks up no payments/);
  w.node.state = 'not_configured';
  assert.match((await may(w, row)).why, /asks no Verus node/);
});

test('of a pack that had begun only the unused share goes back, and only when the seller ended it', async (t) => {
  const w = packWorld(t, { offer: GIVES_BACK, stopped: 'unused' });
  const { code, secret } = await w.begun();
  for (const tx of w.node.txs.values()) Object.assign(tx, buried(w));
  for (const mark of ['a', 'b', 'c']) (await w.orders.hold(w.agent, code, secret, mark)).done('answered');
  const whole = rowOf(w, code);
  assert.match((await may(w, whole)).why, /haven't ended it \(j41-dispatcher packs stop/);

  const { isBegun, left, comesBack } = await w.orders.atStop(w.agent, code);
  const sats = Math.round(whole.amount * 1e8);
  assert.deepEqual([isBegun, left, comesBack], [true, 47, BigInt(Math.round((sats * 47) / 50))]);
  const open = await w.orders.hold(w.agent, code, secret, 'd');
  assert.equal(await w.orders.end(code), true);
  open.done('answered');
  assert.equal(w.orders.store.read(code).used, 3, 'an answer that comes after the end takes no unit: the note is signed');
  assert.deepEqual([w.j41.orders.get(code).used.used, w.j41.orders.get(code).used.state], [3, 'stopped']);
  assert.equal(w.orders.isRunning(w.agent, code, secret), false);

  const share = { ...whole, why: 'stopped', amount: Number(comesBack) / 1e8 };
  assert.equal((await may(w, share)).why, null);
  assert.match((await may(w, { ...whole, why: 'stopped' })).why, /would go back, and it can only be/);
  fs.rmSync(path.join(w.dir, `${code}.json`)); // another computer of the same seller: the note that Junction41 has is signed with their key
  assert.equal((await may(w, share)).why, null);
  const note = w.j41.orders.get(code).used;
  note.signature = 'A'.repeat(88);
  assert.match((await may(w, share)).why, /haven't ended it/);
});

test('a listing that gives nothing back for a pack that had begun', async (t) => {
  const w = packWorld(t);
  const { code } = await w.begun();
  for (const tx of w.node.txs.values()) Object.assign(tx, buried(w));
  assert.equal((await w.orders.atStop(w.agent, code)).comesBack, 0n);
  await w.orders.end(code);
  assert.match((await may(w, { ...rowOf(w, code), why: 'stopped' })).why, /nothing comes back/);
});

test('a second payment goes back whole, also while the pack runs', async (t) => {
  const w = packWorld(t);
  const { code } = await w.begun();
  const again = w.pay(code, 'seller', { more: buried(w), isSeen: false });
  const row = { ...rowOf(w, code), legId: `order:part-1:again:${again}`, txid: again, why: 'paid_twice' };
  assert.equal((await may(w, row)).why, null);
  assert.equal(parseLeg({ ...row, txid: 'cd'.repeat(32) }), null, 'the id names another payment');
});

test('the payment that a pack began with is no second one, whatever Junction41 calls it', async (t) => {
  const w = packWorld(t);
  const { code } = await w.begun();
  for (const tx of w.node.txs.values()) Object.assign(tx, buried(w));
  const { txid } = w.j41.view(code).legs.find((l) => l.role === 'seller');
  assert.match((await may(w, { ...rowOf(w, code), legId: `order:part-1:again:${txid}`, txid, why: 'paid_twice' })).why, /is the one that the pack began with/);
});

test('money that fits nothing goes back only to who paid it, and never when an order here counts it', async (t) => {
  const w = packWorld(t);
  const txid = 'ef'.repeat(32);
  w.node.txs.set(txid, { txid, vout: [outputTo(OTHER, 5e7), outputTo(w.seller, 3e8)], ...buried(w) });
  const row = { legId: `unmatched:${txid}:1`, kind: 'unmatched', why: null, jobId: null, contractId: null, buyerVerusId: null, payAddress: PAYER, amount: 3, currency: 'VRSCTEST', txid, createdAt: null, claimId: null };
  const { why, entry } = await may(w, row);
  assert.equal(why, null);
  assert.match(entry.reason, /fits no order and no hire: 3 VRSCTEST/);
  assert.match((await may(w, { ...row, legId: `unmatched:${txid}:0` })).why, /didn't pay you/);
  assert.match((await may(w, { ...row, amount: 2 })).why, /didn't pay you/);
  w.orders.store.takePayment(txid, 3e8, 'J41-00000009');
  assert.match((await may(w, row)).why, /made for the order J41-00000009/);
});

test('rows that say one thing in their id and another beside it aren\'t read', () => {
  const row = { legId: 'order:p-1', kind: 'order', jobId: null, orderCode: 'J41-00000001', amount: 1, currency: 'VRSCTEST', txid: 'ab'.repeat(32), payAddress: PAYER };
  assert.equal(parseLeg(row).orderCode, 'J41-00000001');
  for (const wrong of [{ jobId: 'job-1' }, { orderCode: undefined }, { orderCode: '../x' }, { kind: 'unmatched' }, { kind: 'hire' }, { kind: undefined }]) assert.equal(parseLeg({ ...row, ...wrong }), null);
});

// ── through the sweep, the list and the seller's yes ────────────────────────

const DIR = path.join(HOME, '.j41', 'dispatcher');
fs.mkdirSync(DIR, { recursive: true });
fs.writeFileSync(path.join(HOME, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [], operator: [], active_jobs: [] }));
const { sweepStrandedRefunds, refundsList, refundsApprove, refundsApproveAll, _resetDispatcherRateLimit, DISPATCHER_INSTANCE_PATH } = require('../src/cli.js');
const LEDGER = path.join(DIR, 'pending-refunds.json');
const ledger = () => (fs.existsSync(LEDGER) ? JSON.parse(fs.readFileSync(LEDGER, 'utf8')) : {});
const no = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });

/** Junction41's list of what this seller owes, as its routes answer, and a wallet that writes down what it sends. */
function dispatcher(w, rows) {
  const legs = new Map(rows.map((row) => [row.legId, row]));
  const sends = [];
  const reported = [];
  const request = async (method, url, body) => {
    if (method === 'GET') return { data: [...legs.values()], meta: { nextCursor: null } };
    const leg = legs.get(body.legId);
    if (!leg) throw no(404, 'NOT_FOUND');
    if (url.endsWith('/claim')) {
      if (!leg.payAddress) throw no(409, 'LEG_NOT_READY');
      if (leg.claimId && leg.claimId !== body.claimId) throw no(409, 'CLAIMED_ELSEWHERE');
      leg.claimId = body.claimId;
      return { data: leg };
    }
    legs.delete(body.legId);
    reported.push(body);
    return { data: { refunded: true } };
  };
  const state = {
    agents: [{ ...w.agent, identity: 'pippin@', address: w.key.address, wif: w.key.wif }], agentSessions: new Map(), chainSource: w.node, packOrders: w.orders, emitEvent() {},
    _testAgentSession: { client: { ...w.client, request, getChainInfo: async () => ({ blockHeight: 5000 }) }, sendCurrency: async (to, amount) => { sends.push([to, amount]); return 'c'.repeat(64); } },
  };
  _resetDispatcherRateLimit(false);
  for (const file of [LEDGER, path.join(DIR, 'refunded-jobs.json'), path.join(DIR, 'stranded-reports.json')]) fs.rmSync(file, { force: true });
  fs.rmSync(path.join(DIR, 'paid-back'), { recursive: true, force: true });
  const said = [];
  const quiet = async (work) => {
    const real = [console.log, console.error];
    console.log = console.error = (...a) => said.push(a.join(' '));
    try { return await work(); } finally { [console.log, console.error] = real; }
  };
  return { legs, sends, reported, state, said, quiet, sweep: () => quiet(() => sweepStrandedRefunds(state)), approve: (key, o = {}) => quiet(() => refundsApprove(state, key, { yes: true, ...o })) };
}

test('it stands in the list with the number of its order, leaves only with the seller\'s yes, and only once', async (t) => {
  const { w, code } = await paid(t);
  const row = rowOf(w, code);
  const key = strandedKey(row.legId);
  const d = dispatcher(w, [row]);
  await d.sweep();
  await d.sweep();
  assert.deepEqual([Object.keys(ledger()), ledger()[key].status, ledger()[key].held, d.sends], [[key], 'pending_approval', undefined, []]);
  await d.quiet(() => refundsList(d.state));
  assert.ok(d.said.some((line) => line.includes(`(order ${code})`)), d.said.join('\n'));
  await d.approve(key);
  await d.approve(key);
  assert.deepEqual([d.sends, d.reported], [[[PAYER, row.amount]], [{ legId: row.legId, txid: 'c'.repeat(64) }]]);
});

test('two dispatchers of one seller: one of them has it', async (t) => {
  const { w, code } = await paid(t);
  const row = rowOf(w, code);
  await dispatcher(w, [row]).sweep();
  assert.equal(Object.keys(ledger()).length, 1);
  const other = dispatcher(w, [row]);
  fs.rmSync(DISPATCHER_INSTANCE_PATH);
  await other.sweep();
  assert.deepEqual(ledger(), {});
});

test('an address that was entered by hand waits until the seller says so for this one, and before it is named nothing is asked', async (t) => {
  const { w, code, txid } = await paid(t);
  w.node.txs.get(txid).vin = [];
  const row = rowOf(w, code, { payAddress: null });
  const key = strandedKey(row.legId);
  const d = dispatcher(w, [row]);
  await d.sweep();
  await d.sweep();
  assert.deepEqual([ledger(), d.said.filter((line) => line.includes('can\'t go back yet')).length], [{}, 1]);
  row.payAddress = PAYER;
  await d.sweep();
  assert.match(ledger()[key].held.reason, /entered by hand/);
  await d.approve(key);
  await d.quiet(() => refundsApproveAll(d.state, { yes: true }));
  assert.deepEqual(d.sends, []);
  await d.approve(key, { payUnconfirmed: true });
  assert.deepEqual(d.sends, [[PAYER, row.amount]]);
});

test('money that fits nothing never leaves with `--all`', async (t) => {
  const w = packWorld(t);
  const txid = 'ef'.repeat(32);
  w.node.txs.set(txid, { txid, vout: [outputTo(w.seller, 3e8)], ...buried(w) });
  const row = { legId: `unmatched:${txid}:0`, kind: 'unmatched', why: null, jobId: null, contractId: null, buyerVerusId: null, payAddress: PAYER, amount: 3, currency: 'VRSCTEST', txid, createdAt: null, claimId: null };
  const d = dispatcher(w, [row]);
  await d.sweep();
  await d.quiet(() => refundsApproveAll(d.state, { yes: true }));
  assert.deepEqual(d.sends, []);
  await d.approve(strandedKey(row.legId));
  assert.deepEqual(d.sends, [[PAYER, 3]]);
});
