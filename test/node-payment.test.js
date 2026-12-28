'use strict';
/**
 * A payment that the Verus node builds and signs (src/signer/node-payment.js). The node says here what a real one said on a private chain, to exactly the
 * same questions (test/fixtures/node-payments.json). What a wrong node would say is that, changed by hand.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertPayment, payThroughNode } = require('../src/signer/node-payment');
const { plainScript } = require('../src/signer/ask-node');
const { isFundingFailure } = require('../src/inbox-deadletter');
const { WALLET_CALLS } = require('../src/node/wallet-calls');
const { payments, replay } = require('./helpers/node-answers');

const recorded = payments();
const TWO = 'two and change';
/** One recorded payment again, with a node that answers something else. */
function again(name, more = {}, o = {}) {
  const { params, calls } = recorded[name];
  const call = replay(calls, o);
  return { call, paid: payThroughNode({ ...structuredClone(params), ...more, call }) };
}
const SIGNS = 'signrawtransaction';

test('it pays what was asked, and says where the change is, wherever the node puts it', async () => {
  for (const [name, r] of Object.entries(recorded).filter(([, x]) => x.result)) {
    const { call, paid } = again(name);
    const is = await paid;
    assert.deepEqual(is, r.result, name);
    assert.ok(!call.methods().includes('sendrawtransaction'), 'it never sends');
    const { inputs, out } = { inputs: r.params.coins.filter((c) => is.spentUtxos.some((s) => s.txid === c.txid && s.vout === c.vout)), out: r.params.outputs };
    const fee = inputs.reduce((s, c) => s + c.satoshis, 0) - out.reduce((s, o) => s + o.satoshis, 0) - (is.changeUtxo?.satoshis ?? 0);
    assert.equal(fee, name === 'change of 500' ? 10_500 : 10_000, name);
    if (is.changeUtxo) assert.equal(is.changeUtxo.script, plainScript(r.params.changeAddress), name);
  }
  const places = Object.values(recorded).filter((r) => r.result?.changeUtxo).map((r) => r.result.changeUtxo.vout);
  for (const at of [0, 1, 2]) assert.ok(places.includes(at), `change as output ${at}`);
  assert.equal(recorded['exact sum'].result.changeUtxo, null);
  assert.equal(recorded['change of 500'].result.changeUtxo, null, 'too small to be worth an output');
});

test('what it asks is what the node may be asked, and only with the coins that the payment takes', async () => {
  for (const name of Object.keys(recorded).filter((n) => n !== 'a mixed coin')) {
    const { call, paid } = again(name);
    await paid.catch(() => {});
    for (const { method, params } of call.asked) assert.doesNotThrow(() => WALLET_CALLS[method]?.check?.(params), `${name}: ${method}`);
  }
  const { call, paid } = again('two coins');
  await paid;
  assert.equal(call.asked.find((a) => a.method === 'fundrawtransaction').params[1].length, 2, 'of six');
});

test('amounts are exact: 0.1 + 0.2 and 1.23456789', async () => {
  const { call, paid } = again(TWO, { outputs: [{ address: recorded[TWO].params.outputs[0].address, satoshis: Math.round((0.1 + 0.2) * 1e8) }, { address: recorded[TWO].params.outputs[1].address, satoshis: 123_456_789 }] }, { anyQuestion: true });
  await assert.rejects(paid, { code: 'NODE_PAYMENT_WRONG' });
  assert.deepEqual(Object.values(call.asked[0].params[1]), ['0.30000000', '1.23456789']);
});

test('a payment without a last block, with nothing to pay, or to one address twice never gets to the node', async () => {
  const [a, b] = recorded[TWO].params.outputs;
  for (const [more, code] of [
    [{ expiryHeight: undefined }, 'PAYMENT_NO_LAST_BLOCK'], [{ expiryHeight: 0 }, 'PAYMENT_NO_LAST_BLOCK'], [{ outputs: [a, { ...b, address: a.address }] }, 'NODE_SAME_ADDRESS'],
    [{ outputs: [] }, undefined], [{ outputs: [{ ...a, satoshis: 0 }] }, undefined], [{ outputs: [{ ...a, satoshis: 1.5 }] }, undefined],
  ]) {
    const { call, paid } = again(TWO, more);
    await assert.rejects(paid, (e) => e.code === code && !/undefined/.test(e.message));
    assert.deepEqual(call.asked, []);
  }
});

test('coins that hold another currency are left alone as in light, and the node isn\'t asked', async () => {
  const { coins } = recorded[TWO].params;
  const mixed = coins.filter((c) => c.otherCurrencies);
  assert.equal(mixed.length, 2);
  for (const [more, code] of [[{ spendOneOf: mixed }, 'COIN_NOT_PLAIN'], [{ coins: mixed }, 'COINS_HOLD_MORE'], [{ spendOneOf: [{ txid: '00'.repeat(32), vout: 0 }] }, 'COIN_NOT_SPENDABLE']]) {
    const { call, paid } = again(TWO, more);
    await assert.rejects(paid, { code });
    assert.deepEqual(call.asked, []);
  }
});

// ── a node that builds something else ────────────────────────────────────────

const other = 'RXDBoEiXfngB76uS7J2W3kTnZKKjazjmpq'; // of the recording: somebody who is paid
const MINE = recorded[TWO].params.changeAddress;
const changeOf = (tx) => tx.vout.find((o) => o.scriptPubKey.hex === plainScript(MINE));
const [PAYS, MORE, WHERE, FEE, CURRENCY, OFFERED, BLOCK, PARTS] = [/isn't paid what/, /pays somebody more/, /change goes to somebody else/, /its fee is/, /another currency/, /wasn't offered/, /last block/, /parts that nobody/];
/** What is wrong, how it says so, and the change. Each has its own words: a check that is gone isn't hidden by the next one. */
const WRONG = {
  'another payee': [PAYS, (tx) => { tx.vout[0].scriptPubKey.hex = plainScript('RRd91j5HMFNQtrFwyqZG8YmUienxEJ6cEA'); }],
  'one satoshi less': [PAYS, (tx) => { tx.vout[0].value -= 1e-8; }],
  'an output more': [MORE, (tx) => { tx.vout.push({ ...structuredClone(tx.vout[0]), n: 9, value: 0 }); }],
  'change to somebody else': [WHERE, (tx) => { changeOf(tx).scriptPubKey = { hex: plainScript(other), type: 'pubkeyhash', addresses: [other] }; }],
  'change that anybody can spend': [WHERE, (tx) => { changeOf(tx).scriptPubKey = { hex: '51', type: 'nonstandard', addresses: [MINE] }; }],
  'less change': [FEE, (tx) => { changeOf(tx).value -= 0.00001001; }],
  'more change than there is': [FEE, (tx) => { changeOf(tx).value += 1e-8; }],
  'no change': [FEE, (tx) => { tx.vout = tx.vout.filter((o) => o !== changeOf(tx)); }],
  'another currency in the change': [CURRENCY, (tx) => { changeOf(tx).scriptPubKey = { hex: 'cc', type: 'cryptocondition', addresses: [MINE], reserveoutput: { currencyvalues: { iC8F1QQFYyxVjZhJ11SgFiyP9AX2kix4GT: 1 } } }; }],
  'a coin that wasn\'t offered': [OFFERED, (tx) => { tx.vin[0].vout += 1; }],
  'a coin twice': [OFFERED, (tx) => { tx.vin.push({ ...tx.vin[0] }); }],
  'another last block': [BLOCK, (tx) => { tx.expiryheight += 1; }],
  'no last block': [BLOCK, (tx) => { tx.expiryheight = 0; }],
  'a time before which it can\'t be mined': [PARTS, (tx) => { tx.locktime = 5; }],
  'a private output': [PARTS, (tx) => { tx.vShieldedOutput = [{}]; }],
  'a private input': [PARTS, (tx) => { tx.vShieldedSpend = [{}]; }],
  'an old private part': [PARTS, (tx) => { tx.vjoinsplit = [{}]; }],
};

test('a payment that isn\'t the one that was asked for is refused before it is signed', async () => {
  for (const [what, [message, change]] of Object.entries(WRONG)) {
    const { call, paid } = again(TWO, {}, { change: (method, a, n) => { if (method === 'decoderawtransaction' && n === 0) change(a); }, anyQuestion: true });
    await assert.rejects(paid, { code: 'NODE_PAYMENT_WRONG', message }, what);
    assert.ok(!call.methods().includes(SIGNS), what);
  }
});

test('and what was signed is read again: only then is it given out', async () => {
  for (const [what, [message, change]] of Object.entries(WRONG)) {
    const { call, paid } = again(TWO, {}, { change: (method, a, n) => { if (method === 'decoderawtransaction' && n === 1) change(a); }, anyQuestion: true });
    await assert.rejects(paid, { code: 'NODE_PAYMENT_WRONG', message }, what);
    assert.ok(call.methods().includes(SIGNS), what);
  }
});

test('what the node reads out to us has to be about these bytes', async () => {
  for (const n of [0, 1]) {
    const { paid } = again(TWO, {}, { change: (method, a, at) => { if (method === 'decoderawtransaction' && at === n) a.txid = '00'.repeat(32); } });
    await assert.rejects(paid, { code: 'NODE_PAYMENT_WRONG' });
  }
});

test('only money of this sovagent goes in: another one\'s coin and a VerusID never do', async () => {
  const notOurs = again('somebody else\'s coin');
  await assert.rejects(notOurs.paid, { code: 'NODE_PAYMENT_WRONG', message: /isn't money of this sovagent/ });
  assert.ok(!notOurs.call.methods().includes(SIGNS));
  // The coin's own transaction shows an identity at that place, held by our address.
  const script = require('./fixtures/node-writes.json').identityData.prevOutput.scriptHex;
  const id = again(TWO, {}, { change: (method, a) => { if (method === 'getrawtransaction') for (const o of a.vout) o.scriptPubKey = { type: 'cryptocondition', hex: script, addresses: [MINE] }; } });
  await assert.rejects(id.paid, { code: 'NODE_PAYMENT_WRONG' });
  assert.ok(!id.call.methods().includes(SIGNS));
});

test('a coin that has to be spent is spent', async () => {
  const name = 'the small one has to be in';
  const small = recorded[name].params.spendOneOf[0];
  const at = (i) => i.txid === small.txid && i.vout === small.vout;
  assert.ok(recorded[name].result.spentUtxos.some(at));
  // A node that leaves it out: the big one alone would be enough for 3 of its 4.
  const { call, paid } = again(name, {}, { change: (method, a) => { if (method === 'decoderawtransaction') { a.vin = a.vin.filter((i) => !at(i)); const c = changeOf(a); c.value -= 2; } }, anyQuestion: true });
  await assert.rejects(paid, { code: 'NODE_PAYMENT_WRONG', message: /none of the coins/ });
  assert.ok(!call.methods().includes(SIGNS));
});

test('of the coins that one has to be spent of, one that is spent already isn\'t taken', async () => {
  const name = 'the small one has to be in';
  const { params, calls } = recorded[name];
  const spent = recorded['a spent coin'].params.coins[0];
  const asked = calls[0];
  const call = replay([{ ...asked, params: [spent.txid, spent.vout, true], answer: null }, ...calls]);
  const is = await payThroughNode({ ...params, coins: [spent, ...params.coins], spendOneOf: [spent, ...params.spendOneOf], call });
  assert.deepEqual(is, recorded[name].result);
});

test('another currency in a coin comes back whole, or it isn\'t signed', () => {
  const { params, calls } = recorded['a mixed coin'];
  const said = (method) => structuredClone(calls.find((c) => c.method === method).answer);
  const check = (change) => {
    const [tx, parent] = [said('decoderawtransaction'), said('getrawtransaction')];
    change?.(tx.vout.find((o) => o.scriptPubKey.reserveoutput).scriptPubKey.reserveoutput.currencyvalues, tx);
    return assertPayment({ ...params, tx, parents: { [parent.txid]: parent } });
  };
  const change = check();
  assert.equal(change.sats, 199_990_000);
  const [hub] = Object.keys(calls.find((c) => c.method === 'decoderawtransaction').answer.vout.find((o) => o.scriptPubKey.reserveoutput).scriptPubKey.reserveoutput.currencyvalues);
  const lost = { code: 'NODE_PAYMENT_WRONG', message: /another currency/ };
  assert.throws(() => check((held) => { held[hub] = 4.99999999; }), lost);
  assert.throws(() => check((held) => { delete held[hub]; }), lost);
  assert.throws(() => check((held) => { held.iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq = 1; }), lost);
  for (const addresses of [[other], [MINE, other], []]) assert.throws(() => check((held, tx) => { tx.vout.find((x) => x.scriptPubKey.reserveoutput).scriptPubKey.addresses = addresses; }), { message: WHERE });
  assert.throws(() => check((held, tx) => { const o = tx.vout.find((x) => x.scriptPubKey.reserveoutput); o.scriptPubKey = { hex: plainScript(MINE), type: 'pubkeyhash', addresses: [MINE] }; }), lost);
});

// ── a node that says no, or nothing ──────────────────────────────────────────

/** What the node says when it is asked whether a coin is still there. */
const isIt = (c, answer) => ({ method: 'gettxout', params: [c.txid, c.vout, true], answer });

test('a coin that is spent is left out, and the others pay', async () => {
  // Junction41's list still has it, and it is the largest one, so it is taken first. The node says "spent", or "too little" where no block has that payment yet.
  const gone1 = payments()['a spent coin'].params.coins[0];
  const gone2 = { ...gone1, vout: 1, satoshis: 800000000 };
  for (const no of [payments()['a spent coin'].calls[1].no, payments()['less than Junction41 says'].calls[1].no]) {
    const { params, calls, result } = payments()['one and change'];
    const refused = (c) => [calls[0], { ...calls[1], params: [calls[1].params[0], [{ txid: c.txid, voutnum: c.vout }], ...calls[1].params.slice(2)], no }, isIt(c, null)];
    const call = replay([...refused(gone1), ...refused(gone2), ...calls]);
    const paid = await payThroughNode({ ...params, coins: [...params.coins, gone2, gone1], call });
    assert.equal(paid.rawhex, result.rawhex);
    assert.equal(call.asked.length, 6 + calls.length);
  }
  // One that has to be in stays in, whatever else is left out.
  const { params, calls, result } = payments()['the small one has to be in'];
  const [first] = calls[1].params[0];
  const fund = calls[2];
  const small = params.coins.find((c) => c.txid === first.txid);
  const call = replay([calls[0], calls[1], { ...fund, params: [fund.params[0], [{ txid: gone1.txid, voutnum: gone1.vout }], ...fund.params.slice(2)], no: payments()['a spent coin'].calls[1].no },
    isIt(small, { value: 2 }), isIt(gone1, null), ...calls.slice(1)]);
  assert.equal((await payThroughNode({ ...params, coins: [...params.coins, gone1], call })).rawhex, result.rawhex);
});

test('a no of the node says what it means', async () => {
  const no = async (name, more, o) => { try { await again(name, more, o).paid; } catch (e) { return e; } assert.fail(`${name}: it paid`); };
  const little = await no('less than Junction41 says');
  assert.ok(isFundingFailure(little));
  assert.match(little.message, /need 300010000 satoshis, have 200000000/);
  assert.equal((await no('a spent coin that has to be in')).code, 'COIN_NOT_SPENDABLE');
  // It isn't said of the coins of the first payment when another one is spent: a buyer reads there that the first one went through.
  for (const name of ['a spent coin', 'a coin that has to be in, and another one is spent']) {
    const { params, calls } = payments()[name];
    const looks = params.coins.map((c) => isIt(c, c.satoshis === 900000000 ? null : { value: c.satoshis / 1e8 })).sort((a) => (a.params[0] === params.spendOneOf?.[0].txid ? -1 : 1));
    const spent = await payThroughNode({ ...params, call: replay([...calls, ...looks]) }).catch((e) => e);
    assert.deepEqual([spent.code, spent.isSignerAway], ['NODE_COIN_SPENT', true]);
  }
  // Spent by a payment that is in no block yet: the node says "too little", and somebody who has money mustn't read that.
  const { params, calls } = payments()['less than Junction41 says'];
  calls.at(-1).answer = null;
  await assert.rejects(payThroughNode({ ...params, call: replay(calls) }), { code: 'NODE_COIN_SPENT', isSignerAway: true });
  const lost = await no(TWO, {}, { change: (method) => { if (method === 'fundrawtransaction') throw Object.assign(new Error('The node said no: x'), { code: 'NODE_SAID_NO', rpcCode: -1 }); } });
  assert.deepEqual([lost.code, lost.isSignerAway], ['NODE_SAID_NO', undefined], 'that is about the payment, not about the node');
  const key = await no('a key that the node lacks');
  assert.deepEqual([key.code, key.isSignerAway], ['NODE_NO_KEY', true]);
  assert.match(key.message, /signing full/);
  const cannot = await no('a key that the node lacks', {}, { change: (method, a) => (method === 'validateaddress' ? { ...a, ismine: true } : undefined) });
  assert.deepEqual([cannot.code, cannot.isSignerAway], ['NODE_CANNOT_SIGN', undefined]);
});

test('signed in part isn\'t signed', async () => {
  for (const complete of [false, undefined, 'true', 1]) {
    await assert.rejects(again(TWO, {}, { change: (m, a) => (m === SIGNS ? { ...a, complete } : m === 'validateaddress' ? { ismine: true } : undefined), anyQuestion: true }).paid, (e) => e.code !== 'NODE_PAYMENT_WRONG');
  }
});

test('the node goes away after any of its answers: it says so, and nothing was given out', async () => {
  for (const name of [TWO, 'the small one has to be in']) {
    for (let n = 0; n < recorded[name].calls.length; n++) {
      await assert.rejects(again(name, {}, { goneAt: n }).paid, { code: 'NODE_OFF', isSignerAway: true, retryable: true }, `${name}, call ${n}`);
    }
  }
});
