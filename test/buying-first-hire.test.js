'use strict';
/**
 * The first payment of a VerusID that only buys, with the 1 VRSCTEST that Junction41 sent to the address of its key, by the commands as somebody types them. The money comes to its
 * i-address by itself, and the payment goes out from there. Nobody has to know another command.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { generateKeypair } = require('../src/keygen');
const { Transaction, networks } = require('../src/verus-utxo-lib');
const { keepSeller } = require('../src/seller-address');
const { scene, iAddress, JOB, NAME, SELLER } = require('./helpers/pay-scene');
const { plain, scriptOf } = require('./helpers/mixed-coins');

const I = iAddress(5);
const STAYS = 2_000_000;
const COMES = 1e8 - STAYS - 10_000;

/** `agent-1` only buys, and holds `coins(addressOfItsKey)`. A block has what was sent once somebody has looked for coins. `x.sent`: who got what, in the order in which it left. */
async function shopper(t, { coins = (R) => [plain(R, 1e8)], role = 'buyer', price = 0.5, ...facts } = {}) {
  const me = generateKeypair('verustest');
  const x = await scene(t, { me, noted: null, service: { price }, buyer: I });
  const { s } = x;
  keepSeller(path.join(x.home, '.j41', 'dispatcher'), JOB, { who: SELLER, name: NAME, amount: price });
  Object.assign(s, { looks: true, sellers: { ...s.sellers, [I]: me.address }, job: { ...s.job, buyerVerusId: I, amount: price, payment: { ...s.job.payment, feeAmount: price * 0.05 } } });
  fs.writeFileSync(path.join(x.home, '.j41', 'dispatcher', 'agents', 'agent-1', 'keys.json'), JSON.stringify({ ...me, identity: 'shop.agentplatform@', iAddress: I, ...(role && { role }), ...facts }), { mode: 0o600 });
  let list = coins(me.address);
  let taken = 0;
  const who = Object.fromEntries([[I, 'i'], [me.address, 'R'], [s.payTo, 'seller'], [SELLER, 'seller'], [s.job.payment.platformFeeAddress, 'fee']].map(([a, name]) => [scriptOf(a), name]));
  x.sent = () => s.broadcasts.map((rawhex) => {
    const tx = Transaction.fromHex(rawhex, networks.verustest);
    return { txid: tx.getId(), from: tx.ins.map((i) => Buffer.from(i.hash).reverse().toString('hex')), to: tx.outs.map((o) => [who[o.script.toString('hex')] ?? 'somebody else', o.value]) };
  });
  x.gets = (sats) => { list = [...list, plain(me.address, sats)]; };
  s.answers = (call) => {
    if (x.more?.(call)) return true;
    if (call.at !== 'GET /v1/tx/utxos') return false;
    call.send(200, { data: { address: me.address, utxos: list } });
    for (const is of x.sent().slice(taken)) {
      list = [...list.filter((c) => !is.from.includes(c.txid)), ...is.to.flatMap(([to, satoshis], vout) => (['i', 'R'].includes(to) ? [{ ...plain(to === 'i' ? I : me.address, satoshis), txid: is.txid, vout }] : []))];
      taken += 1;
    }
    return true;
  };
  return x;
}
/** The money came over, and paid `price` and the fee from the i-address, where the rest stays. */
function paidFromI(x, price) {
  const [first, second, ...others] = x.sent();
  assert.deepEqual([first?.to, others], [[['i', COMES], ['R', STAYS]], []]);
  assert.deepEqual(second.from, [first.txid]);
  const fee = Math.round(price * 0.05 * 1e8);
  assert.deepEqual(second.to, [['seller', price * 1e8], ['fee', fee], ['i', COMES - price * 1e8 - fee - 10_000]]);
  return second.txid;
}

test('hire --pay: the first small hire is paid, and the money came over before anything was ordered', async (t) => {
  const x = await shopper(t);
  const { status, out } = await x.run(['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '0.5', '--pay']);
  assert.deepEqual([status, out.code, out.paid], [0, 'HIRED', true], JSON.stringify(out));
  assert.equal(out.txid, paidFromI(x, 0.5));
  assert.deepEqual([x.s.ordered.length, x.s.reported], [1, [out.txid]]);
  assert.deepEqual(x.s.hits.filter((h) => ['POST /v1/tx/broadcast', 'POST /v1/jobs'].includes(h)), ['POST /v1/tx/broadcast', 'POST /v1/jobs', 'POST /v1/tx/broadcast']);
});

test('somebody who sits there reads what happens, and says yes before anything moves', async (t) => {
  const x = await shopper(t);
  const no = await x.run(['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '0.5', '--pay'], { typed: 'n\n' });
  assert.deepEqual([no.status, x.s.broadcasts, x.s.ordered], [0, [], []], no.stdout);
  const { status, stdout, stderr } = await x.run(['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '0.5', '--pay'], { typed: 'y\n' });
  assert.equal(status, 0, `${stdout}\n${stderr}`);
  assert.match(stdout, new RegExp(`0\\.9799 VRSCTEST are on their way to ${I}, where it pays from: [0-9a-f]{64}\\n\\s+The payment goes on once a block has it: a minute or two\\.`));
  paidFromI(x, 0.5);
});

test('pay, extend and pay-rework do the same', async (t) => {
  await Promise.all([
    ['pay', ['pay', 'agent-1', JOB]],
    ['extend', ['extend', 'agent-1', JOB, '--amount', '0.5'], (x) => { x.s.job.status = 'in_progress'; x.s.job.payment = { ...x.s.job.payment, txid: 'aa'.repeat(32), platformFeeTxid: 'aa'.repeat(32), verified: true }; }],
    ['pay-rework', ['pay-rework', 'agent-1', JOB], (x) => {
      Object.assign(x.s.job, { status: 'rework', reworkInvoice: { extensionId: 'ext-1', amount: 0.5, fee: 0.025, total: 0.525 } });
      x.s.extensions.push({ id: 'ext-1', amount: 0.5, status: 'approved', kind: 'rework', requester: SELLER, agentTxid: null, feeTxid: null });
    }],
  ].map(([name, args, before]) => t.test(name, async (tt) => {
    const x = await shopper(tt);
    before?.(x);
    x.more = ({ at, body, send }) => {
      if (at !== `POST /v1/jobs/${JOB}/extensions`) return false;
      x.s.extensions.push({ id: 'ext-1', amount: body.amount, status: 'approved', kind: 'extension', requester: I, agentTxid: null, feeTxid: null });
      send(200, { data: { ...x.s.extensions.at(-1), status: 'pending' } });
      return true;
    };
    const { status, out, stderr } = await x.run(args);
    assert.equal(status, 0, `${JSON.stringify(out)}\n${stderr}`);
    assert.equal(out.txid, paidFromI(x, 0.5));
  })));
});

test('where all of it isn\'t enough, nothing is ordered and nothing moves, and it says where the money lies', async (t) => {
  const x = await shopper(t, { price: 5 });
  const { status, out } = await x.run(['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '5', '--pay']);
  assert.deepEqual([status, out.ok, out.code, out.ordered, x.s.ordered, x.s.broadcasts], [1, false, 'PAY_FAILED', false, [], []], JSON.stringify(out));
  assert.match(out.message, new RegExp(`Insufficient funds: this payment takes 5\\.2501 VRSCTEST with the chain's fee, and nothing lies at ${I}, where it pays from, and 0\\.9799 more could come from the address of its key\\.`));
  assert.match(out.message, /Nothing was ordered\./);
  const paying = await x.run(['pay', 'agent-1', JOB]);
  assert.deepEqual([paying.out.code, x.s.broadcasts], ['PAY_FAILED', []]);
  assert.match(paying.out.message, /Nothing was sent: Insufficient funds: this payment takes 5\.2501/);
});

test('a seller who can\'t be hired is found out before the money comes over: nothing moves, and nobody is asked', async (t) => {
  const hire = ['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '0.5', '--pay'];
  for (const [what, set] of Object.entries({
    'takes no sealed orders': (s) => { s.isSealed = false; },
    'its listing costs another sum': (s) => { s.service = { ...s.service, price: 0.7 }; },
  })) {
    const x = await shopper(t);
    set(x.s);
    const { status, out } = await x.run(hire);
    assert.deepEqual([status, out.ok, out.ordered, x.s.ordered, x.s.broadcasts], [1, false, false, [], []], `${what}: ${JSON.stringify(out)}`);
    const { stdout } = await x.run(hire, { typed: 'y\n' });
    assert.doesNotMatch(stdout, /\(y\/N\)/, what);
    assert.deepEqual([x.s.ordered, x.s.broadcasts], [[], []], what);
  }
});

test('typed right after `buyer add`: it waits for what Junction41 sends a new name, and then it is hired and paid', async (t) => {
  const x = await shopper(t, { coins: () => [], registeredAt: new Date().toISOString() });
  let looks = 0;
  const coins = x.s.answers;
  x.s.answers = (call) => {
    if (call.at === 'GET /v1/me/identity/raw') { call.send(200, { data: { identity: { contentmultimap: {} } } }); return true; }
    if (call.at === 'GET /v1/tx/utxos' && (looks += 1) === 3) x.gets(1e8);
    return coins(call);
  };
  const { status, out, stderr } = await x.run(['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '0.5', '--pay']);
  assert.deepEqual([status, out.code], [0, 'HIRED'], `${JSON.stringify(out)}\n${stderr}`);
  paidFromI(x, 0.5);
});

test('a sovagent that sells pays from all its coins, in one payment as ever', async (t) => {
  const x = await shopper(t, { role: null });
  const { out } = await x.run(['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '0.5', '--pay']);
  assert.deepEqual([out.code, x.sent().length, x.sent()[0].to.at(-1)[0]], ['HIRED', 1, 'R'], JSON.stringify(out));
});
