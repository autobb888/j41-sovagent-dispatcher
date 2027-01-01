'use strict';
/** The owner's side of a sovagent that a host runs, by terminal: what they sign is what they see, and a refund leaves once, to the address that was shown. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildGuestText, readGuestText } = require('@junction41/sovagent-sdk/dist/guests/index.js');
const { offerHash } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { wordsHash } = require('@junction41/sovagent-sdk/dist/signing/hire-v1.js');
const { readDisputeAnswerV1 } = require('@junction41/sovagent-sdk/dist/signing/steps-v1.js');
const { buildP2IDScript } = require('@junction41/sovagent-sdk/dist/tx/payment.js');
const { testKey } = require('./helpers/real-identity');
const { keyOf } = require('./helpers/key-of');
const { mixed } = require('./helpers/mixed-coins');
const O = require('../src/hosting/owner');
const { coinsOf } = require('../src/tx-coins');
const utxolib = require('../src/verus-utxo-lib');

const [ME, HOST, HELPER, BUYER] = ['iC6bdkugcFbRuPXFsFcK3utr7custBw52i', 'iCo8Ld2j4aSKyRWb4AMHYYLEz4wESR35KN', 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', 'i3sFLdgQdcSonsXzhaZBmd6TCktZaaQTk9'];
const { wif, address } = testKey();
const [HOSTS_KEY, OTHER_KEY, BUYERS_KEY] = [testKey(), testKey(), testKey()].map((k) => k.address);
const hash = (a) => utxolib.address.fromBase58Check(a).hash.toString('hex');
/** Who gets what by this transaction, without what comes back to the one who pays. */
const paidBy = (hex) => utxolib.Transaction.fromHex(hex, utxolib.networks.verustest).outs.map((o) => [[BUYER, address].find((a) => o.script.toString('hex').includes(hash(a))), o.value]).filter(([who]) => who !== address);
const JOB = '1111111a-2222-4333-8444-000000000010';
const HASH = 'ab'.repeat(32);
const listing = (over = {}) => Buffer.from(JSON.stringify({ v: 1, id: 'check', status: 'active', name: 'A check', price: [{ currency: 'VRSCTEST', amount: '2' }], agent: {}, ...over })).toString('hex');
const LISTING = listing();
const text = (over = {}) => buildGuestText({ network: 'verustest', host: HOST, owner: ME, name: 'tester.agentplatform@', key: HOSTS_KEY, listing: offerHash(LISTING), nonce: 'cd'.repeat(32), ts: 1_798_000_000, ...over });
const view = (over = {}) => ({ id: 'agreement-1', state: 'live', host: HOST, hostName: 'cloud', owner: ME, name: 'tester.agentplatform@', key: HOSTS_KEY, sovagent: HELPER, text: text(), listing: LISTING, hires: { open: 1, done: 0, paid: '2', complaints: [], refunds: [] }, ...over });
const complaint = (over = {}) => ({ jobId: JOB, raisedBy: 'buyer', jobHash: HASH, amount: '2.5', currency: 'VRSCTEST', signedSteps: true, sealed: false, answerBy: null, ...over });

function scene(t, { coins = 5e8 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = { dir, calls: [], signed: [], said: [], asked: [], must: [], why: [], byHand: [], stamps: [], released: 0, yes: true, refuse: null, height: 1000 };
  const real = keyOf({ wif, id: 'ann', iAddress: ME });
  s.key = keyOf({ wif, id: 'ann', iAddress: ME }, { signMessage: async (m) => { s.signed.push(m); return real.signMessage(m); } });
  s.coin = (n, satoshis) => ({ txid: n.repeat(32), vout: 0, satoshis, address, script: `76a914${hash(address)}88ac` });
  s.utxos = [s.coin('22', coins)];
  const noted = (name, answer) => async (...a) => { s.calls.push([name, ...a]); return answer; };
  s.client = {
    agreeToHost: noted('agree', {}), runItMyself: noted('own', {}), answerDisputeV1: noted('answer', {}), respondToDispute: noted('answer-before', {}), submitRefundTxid: noted('refund-txid', {}), getTxStatus: async () => { throw Object.assign(new Error('unknown'), { statusCode: 404, code: 'TX_NOT_FOUND' }); },
    getChainInfo: async () => ({ blockHeight: s.height }),
    getUtxos: async () => ({ address, iAddress: ME, utxos: s.utxos }),
    broadcast: async (hex) => { s.calls.push(['broadcast', hex]); if (s.refuse) throw s.refuse; return { txid: 'x' }; },
    request: async (method, url, body) => {
      s.calls.push([method, url, body]);
      if (method !== 'GET') return { data: { platformStatus: 'inactive' } };
      const status = url.split('status=')[1];
      const timestamp = Math.floor(Date.now() / 1000);
      return { data: { message: `J41-STATUS|Agent:${s.namesAgent ?? HELPER}|Status:${status}|Ts:${timestamp}|Nonce:n-1`, status, timestamp, nonce: 'n-1', signer: s.signer ?? ME } };
    },
  };
  /** What a Verus node says of transactions: `s.chain[txid]`, and that the key of the buyer's VerusID is BUYERS_KEY. */
  s.chain = {};
  s.source = { describe: () => ({ state: 'configured' }), getHeight: async () => s.height, getTransaction: async (txid) => s.chain[txid] ?? null, getIdentityAt: async () => ({ primaryaddresses: [BUYERS_KEY] }) };
  s.o = { source: s.source, client: s.client, key: s.key, me: ME, id: 'ann', dir, network: 'verustest', coin: 'VRSCTEST', say: (line) => s.said.push(line), confirm: async (q, { mustAsk, byHand = false }) => { s.asked.push(q); s.must.push(mustAsk !== null); s.why.push(mustAsk); s.byHand.push(byHand); return typeof s.yes === 'function' ? s.yes(q) : s.yes; },
    hold: async () => (s.busy ? { no: 'busy' } : { no: null, stamp: (txid) => s.stamps.push(txid), release: () => { s.released += 1; } }) };
  return s;
}
const sent = (s) => s.calls.filter(([what]) => what === 'broadcast').map(([, hex]) => hex);

test('of two with the same first part none is taken for the other: the whole name says which', () => {
  const views = [view({ id: 'a-1', name: 'alice.agentplatform@', sovagent: HELPER }), view({ id: 'a-2', name: 'alice.sovagent@', sovagent: BUYER }), view({ id: 'a-3', name: 'bob.sovagent@', sovagent: HOST }), view({ id: 'a-4', name: 'bob.agentplatform@', sovagent: HOST, state: 'ended' })];
  const id = (typed) => O.theOne(views, typed).id;
  assert.throws(() => id('Alice'), { code: 'NOT_ONE', message: /2 sovagents of yours are called "Alice": alice\.agentplatform@ and alice\.sovagent@\. Say the whole name\./ });
  assert.deepEqual([id('alice.sovagent@'), id('ALICE.agentplatform'), id(BUYER), id('a-1')], ['a-2', 'a-1', 'a-2', 'a-1']);
  assert.deepEqual([id('bob'), id('bob.agentplatform@')], ['a-3', 'a-4'], 'one that is over is no other choice');
  for (const none of ['', 'carol', 'alice.sovdata@']) assert.throws(() => id(none), { code: 'NOT_YOURS' });
  const again = [view({ id: 'old', name: 'alice.sovagent@', state: 'ended' }), view({ id: 'new', name: 'alice.sovagent@' })];
  assert.equal(O.theOne(again, 'alice').id, 'new', 'the same sovagent, hosted twice');
});

test('the yes: the text is held against what Junction41 shows, and signed as it is', async (t) => {
  const s = scene(t);
  const v = view({ state: 'asked' });
  assert.equal(O.readAgreement(v, s.o).name, 'A check');
  await O.agree(v, s.o);
  assert.deepEqual(s.signed, [v.text]);
  assert.deepEqual([s.calls[0][0], s.calls[0][1]], ['agree', 'agreement-1']);
  const wrong = {
    'another owner': { text: text({ owner: HELPER }) }, 'another host': { text: text({ host: BUYER }) }, 'yourself as the host': { text: text({ host: ME, listing: null }), host: ME }, 'another key': { text: text({ key: OTHER_KEY }) }, 'another name': { text: text({ name: 'other.agentplatform@' }) },
    'another listing': { listing: listing({ price: [{ currency: 'VRSCTEST', amount: '9' }] }) }, 'another promise': { listing: listing({ terms: { refundPercent: 100 } }) }, 'no listing': { listing: null }, 'a listing that nobody can read': { listing: '7b7d', text: text({ listing: offerHash('7b7d') }) }, 'another network': { text: text({ network: 'verus' }) }, 'no text': { text: 'J41-GUEST|v:9' },
  };
  for (const [what, over] of Object.entries(wrong)) assert.throws(() => O.readAgreement(view(over), s.o), { code: 'GUEST_TEXT' }, what);
});

test('no new hires, and hires again: signed by the owner, for that sovagent and that word', async (t) => {
  const s = scene(t);
  await O.takeHires(view(), false, s.o);
  assert.match(s.signed[0], new RegExp(`^J41-STATUS\\|Agent:${HELPER}\\|Status:inactive\\|`));
  assert.equal(s.calls.at(-1)[1], `/v1/agents/${HELPER}/status`);
  await O.takeHires(view(), true, s.o);
  assert.match(s.signed[1], /Status:active/);
  s.signer = HELPER;
  await assert.rejects(O.takeHires(view(), false, s.o), { code: 'STATUS_MESSAGE_UNEXPECTED' });
  Object.assign(s, { signer: ME, namesAgent: BUYER });
  await assert.rejects(O.takeHires(view(), false, s.o), { code: 'STATUS_MESSAGE_UNEXPECTED' });
  assert.equal(s.signed.length, 2);
});

test('the answer to a complaint names what it costs, and is the owner\'s', async (t) => {
  const s = scene(t);
  const refund = O.answerFor(complaint(), { action: 'refund', percent: '50', words: 'Half of it' });
  assert.match(refund.says, /50 % of the price: 1\.25 VRSCTEST/);
  await O.answer(complaint(), refund, s.o);
  const { text: signed, message } = s.calls[0][2];
  assert.deepEqual(readDisputeAnswerV1(signed), { ref: HASH, action: 'refund', percent: 50, amount: '1.25', currency: 'VRSCTEST', wordsHash: wordsHash(HASH, 'Half of it'), ts: readDisputeAnswerV1(signed).ts });
  assert.equal(message, 'Half of it');
  await O.answer(complaint(), O.answerFor(complaint(), { action: 'rework', cost: '0.5' }), s.o);
  assert.deepEqual([readDisputeAnswerV1(s.calls[1][2].text).action, readDisputeAnswerV1(s.calls[1][2].text).amount], ['rework', '0.5']);
  await O.answer(complaint(), O.answerFor(complaint(), { action: 'rejected' }), s.o);
  assert.deepEqual([readDisputeAnswerV1(s.calls[2][2].text).action, readDisputeAnswerV1(s.calls[2][2].text).amount], ['rejected', null]);
  const before = complaint({ signedSteps: false });
  await O.answer(before, O.answerFor(before, { action: 'refund', percent: 100 }), s.o);
  assert.deepEqual([s.calls[3][0], s.calls[3][2].action, s.calls[3][2].refundPercent], ['answer-before', 'refund', 100]);
  assert.match(s.signed[3], new RegExp(`^J41-DISPUTE-RESPOND\\|Job:${HASH.slice(0, 16)}\\|Action:refund\\|`));
  for (const [over, ask, code] of [
    [{}, { action: 'refund' }, 'ANSWER_PERCENT'], [{}, { action: 'refund', percent: 0 }, 'ANSWER_PERCENT'], [{}, { action: 'refund', percent: 101 }, 'ANSWER_PERCENT'], [{}, { action: 'rework', cost: '-1' }, 'ANSWER_COST'],
    [{ raisedBy: 'sovagent' }, { action: 'rejected' }, 'OWN_COMPLAINT'], [{ sealed: true }, { action: 'rejected', words: 'no' }, 'SEALED_HIRE_REQUIRED'], [{}, { action: 'pay' }, 'ANSWER_ACTION'],
  ]) assert.throws(() => O.answerFor(complaint(over), ask), { code });
});

test('money back without --percent is what the listing promises, and where it promises none the owner says how much', () => {
  const answer = (terms, percent, over = {}) => { const is = O.answerFor(complaint({ view: { listing: listing({ terms }) }, ...over }), { action: 'refund', percent }); return [is.percent, is.amount, is.says]; };
  assert.deepEqual(answer({ refundPercent: 40 }).slice(0, 2), [40, '1']);
  assert.deepEqual(answer({ refundPercent: 40 }, '100').slice(0, 2), [100, '2.5']);
  assert.match(answer({ refundPercent: 40 }, '10')[2], /10 % of the price: 0\.25 VRSCTEST.*You promised 40 %\. With 10 % your listing gets a warning/);
  assert.doesNotMatch(answer({ refundPercent: 40 }, '40')[2], /warning/);
  for (const terms of [undefined, { refundPercent: 0 }, { rework: 1 }]) {
    assert.throws(() => answer(terms), { code: 'ANSWER_PERCENT' }, JSON.stringify(terms));
    assert.equal(answer(terms, '30')[0], 30);
  }
  const own = { raisedBy: 'sovagent' };
  assert.equal(answer({ refundPercent: 40 }, undefined, own)[0], 40);
  assert.throws(() => answer({ refundPercent: 40 }, '39', own), (e) => e.code === 'ANSWER_PERCENT' && /at least that with --percent/.test(e.message) && /Nothing was signed/.test(e.message));
  assert.throws(() => answer(undefined, '99', own), { code: 'ANSWER_PERCENT' });
  assert.equal(answer(undefined, '100', own)[0], 100);
});

const refund = (over = {}) => ({ jobId: JOB, why: 'agreed', amount: '1.25', to: BUYER, legId: null, by: null, view: { listing: LISTING }, ...over });

test('a refund leaves once, to the address and with the amount that were shown', async (t) => {
  const s = scene(t);
  const { txid } = await O.payRefund(refund(), s.o);
  assert.equal(sent(s).length, 1);
  assert.match(s.asked[0], new RegExp(`1\\.25 VRSCTEST .*${BUYER}`));
  assert.deepEqual(paidBy(sent(s)[0]), [[BUYER, 1.25e8]]);
  assert.deepEqual(s.calls.at(-1), ['refund-txid', JOB, txid]);
  assert.deepEqual([s.stamps, s.released], [[txid], 1]);
  const again = await O.payRefund(refund(), s.o);
  assert.equal(again.txid, txid);
  assert.equal(new Set(sent(s)).size, 1, 'the same payment, and no other one');
  assert.equal(s.asked.length, 1);
  await O.payRefund(refund({ why: 'returned', legId: `hire:${JOB}` }), s.o);
  assert.deepEqual(s.calls.at(-1).slice(0, 2), ['POST', '/v1/me/stranded-refunds/refund-txid']);
});

const scriptOf = (a) => (a.startsWith('i') ? buildP2IDScript(a).toString('hex') : `76a914${hash(a)}88ac`);
/** A payment as a node shows it: from one address, so much to each of these. */
const [T1, T2] = ['a1'.repeat(32), 'b2'.repeat(32)];
const payment = (txid, from, to, over = {}) => ({ [txid]: { txid, confirmations: 6, vin: [{ txid: 'ee'.repeat(32), vout: 0, address: from }], vout: Object.entries(to).map(([address, n]) => ({ value: n, valueSat: n * 1e8, scriptPubKey: { addresses: [address], hex: scriptOf(address) } })), ...over } });

test('a yes from beforehand is enough only where the owner\'s own node shows that whoever gets it paid the owner at least that', async (t) => {
  const paid = { paidWith: [T1] };
  const cases = [
    ['paid by the key of the buyer\'s VerusID', payment(T1, BUYERS_KEY, { [ME]: 2 }), paid, false],
    ['paid from the very address', payment(T1, OTHER_KEY, { [ME]: 2 }), { ...paid, to: OTHER_KEY, why: 'returned', legId: `hire:${JOB}` }, false],
    ['in two payments', { ...payment(T1, BUYERS_KEY, { [ME]: 1 }), ...payment(T2, BUYERS_KEY, { [ME]: 0.25 }) }, { paidWith: [T1, T2] }, false],
    ['Junction41 names no payment', {}, {}, true],
    ['nor one that can be read', {}, { paidWith: ['everything'] }, true],
    ['the node doesn\'t know it', {}, paid, true],
    ['somebody else paid', payment(T1, OTHER_KEY, { [ME]: 2 }), paid, true],
    ['one of several who paid', payment(T1, OTHER_KEY, { [ME]: 2 }, { vin: [OTHER_KEY, HOSTS_KEY].map((address) => ({ txid: 'ee'.repeat(32), vout: 0, address })) }), { ...paid, to: OTHER_KEY }, true],
    ['the sovagent got it, and not its owner', payment(T1, BUYERS_KEY, { [HELPER]: 2 }), paid, true],
    ['it is too new', payment(T1, BUYERS_KEY, { [ME]: 2 }, { confirmations: 5 }), paid, true],
    ['the node answers with another one', { [T1]: payment(T2, BUYERS_KEY, { [ME]: 2 })[T2] }, paid, true],
  ];
  for (const [what, chain, over, mustAsk] of cases) {
    const s = scene(t);
    s.chain = chain;
    assert.ok(await O.payRefund(refund({ view: view(), ...over }), s.o), what);
    assert.deepEqual([s.must, sent(s).length], [[mustAsk], 1], what);
    assert.equal(/By what Junction41 says/.test(s.asked[0]), mustAsk, s.asked[0]);
  }
  for (const [what, change] of [['no node', { getTransaction: undefined }], ['one that doesn\'t answer', { getTransaction: async () => { throw new Error('no answer'); } }], ['no answer about the buyer', { getIdentityAt: async () => { throw new Error('no answer'); } }]]) {
    const s = scene(t);
    s.chain = payment(T1, BUYERS_KEY, { [ME]: 2 });
    Object.assign(s.source, change);
    await O.payRefund(refund(paid), s.o);
    assert.deepEqual(s.must, [true], what);
  }
});

test('a payment that was made for a hire of this computer\'s own shows nothing for another one, and what is no transaction isn\'t looked up or said', async (t) => {
  const { refundShown } = require('../src/hosting/refund-shown');
  const { NoAnswer } = require('../src/job-payment-notes');
  const s = scene(t);
  s.chain = payment(T1, BUYERS_KEY, { [ME]: 2 });
  const look = (jobPaying, paidWith = [T1]) => refundShown(refund({ view: view(), paidWith }), { source: s.source, dir: s.dir, me: ME, name: 'x', sats: 125000000, jobPaying });
  for (const [noted, isRight] of [[null, true], [JOB, true], ['1111111a-2222-4333-8444-000000000099', false]]) assert.equal((await look(() => noted)).why === null, isRight, noted);
  assert.equal((await look(async () => { throw new NoAnswer('Junction41 did not say it'); })).why, 'Junction41 did not say it', 'and not that the node is away');
  assert.equal((await look(() => null, [T1, 'pay \u001b[2J'])).why, 'Junction41 doesn\'t say with which payment this hire was paid');
});

test('more than the buyer paid, and what went back already, needs a yes from somebody who has read that', async (t) => {
  const s = scene(t);
  const other = '1111111a-2222-4333-8444-000000000011';
  s.yes = false;
  for (const [to, amount, says] of [[ME, '2.00000001', /^by your Verus node the buyer paid 2 for this hire, and this is more than what is left$/], [HELPER, '2.00000001', /the buyer paid 2 for this hire/], [HOSTS_KEY, '2.00000001', /the buyer paid 2 for this hire/],
    [HELPER, '2', /^by your Verus node 0 came to you for this hire\. 2 went to the sovagent itself, and whoever runs it has to pass that on to you$/], [HOSTS_KEY, '1', /0 came to you for this hire\. 2 went to the sovagent itself/]]) {
    s.chain = payment(T1, BUYERS_KEY, { [to]: 2 });
    assert.equal(await O.payRefund(refund({ amount, view: view(), paidWith: [T1] }), s.o), null);
    assert.match(s.why.pop(), says, to);
  }
  assert.deepEqual([sent(s), s.must.length], [[], 5]);
  Object.assign(s, { yes: true, must: [], why: [] });
  s.chain = payment(T1, BUYERS_KEY, { [ME]: 2 });
  await O.payRefund(refund({ view: view(), paidWith: [T1] }), s.o);
  s.yes = false;
  assert.equal(await O.payRefund(refund({ jobId: other, view: view(), paidWith: [T1] }), s.o), null, 'the same payment, named for another hire');
  assert.match(s.why.pop(), /the buyer paid 2 for this hire, and 1\.25 went back already, and this is more than what is left/);
  s.yes = true;
  await O.payRefund(refund({ jobId: other, amount: '0.75', view: view(), paidWith: [T1] }), s.o);
  assert.deepEqual([sent(s).length, s.must], [2, [false, true, false]]);
  // What the owner sent at their own word counts too, once its payment is named.
  const s2 = scene(t);
  s2.chain = s.chain;
  await O.payRefund(refund({ view: view() }), s2.o);
  await O.payRefund(refund({ why: 'returned', legId: `hire:${JOB}`, view: view(), paidWith: [T1] }), s2.o);
  assert.deepEqual(s2.must, [true, true]);
  assert.match(s2.why[1], /1\.25 went back already/);
  // What went back already isn't there a second time: what came to the owner has to be enough for both.
  const s4 = scene(t);
  s4.chain = payment(T1, BUYERS_KEY, { [ME]: 2, [HELPER]: 1 });
  await O.payRefund(refund({ amount: '1', view: view(), paidWith: [T1] }), s4.o);
  await O.payRefund(refund({ why: 'returned', legId: `hire:${JOB}`, view: view(), paidWith: [T1] }), s4.o);
  assert.deepEqual(s4.must, [false, true]);
  // One that wasn't built went nowhere.
  const s3 = scene(t);
  s3.chain = s.chain;
  await assert.rejects(O.payRefund(refund({ view: view(), paidWith: [T1] }), { ...s3.o, key: { buildPayment: async () => { throw new Error('it can\'t be built'); } } }), /be built/);
  assert.equal(fs.existsSync(path.join(s3.dir, 'paid-back')) && fs.readdirSync(path.join(s3.dir, 'paid-back')).length > 0, false);
});

test('a second refund of one hire, with another sum, is another refund, and the question names the first', async (t) => {
  const s = scene(t);
  const first = await O.payRefund(refund(), s.o);
  const { txid } = await O.payRefund(refund({ amount: '0.5' }), s.o);
  assert.notEqual(txid, first.txid);
  assert.deepEqual([sent(s).map((hex) => paidBy(hex)[0][1]), s.calls.at(-1)], [[1.25e8, 0.5e8], ['refund-txid', JOB, txid]]);
  assert.match(s.asked[1], new RegExp(`^1\\.25 VRSCTEST went back for this hire before, as ${first.txid}\\. Give back 0\\.5 VRSCTEST`));
});

test('a refund that couldn\'t be built leaves no permit for one, and no note', async (t) => {
  const s = scene(t);
  let permits = 0;
  const key = { permit: () => { permits += 1; return () => { permits -= 1; }; }, buildPayment: async () => { assert.equal(permits, 1); throw new Error('it can\'t be built'); } };
  const r = { jobId: JOB, why: 'agreed', amount: '1.25', to: BUYER, legId: null, by: null, view: view() };
  await assert.rejects(O.payRefund(r, { ...s.o, key }), /can't be built/);
  assert.deepEqual([permits, sent(s), fs.existsSync(path.join(s.dir, 'hosted-refunds.json'))], [0, [], false]);
});

test('with a payment that may be this refund already, a yes from beforehand is none, and which payment it is is said', async (t) => {
  for (const said of [{ paymentAmbiguities: [{ txid: T1, legs: [`refund:${JOB}`, 'ext:1'] }] }, { paymentsSeen: [{ txid: T1, leg: `refund:${JOB}`, confirmations: 0, required: 1 }] }]) {
    const s = scene(t);
    Object.assign(s.chain, payment(T2, BUYERS_KEY, { [ME]: 2 }));
    const r = refund({ paidWith: [T2], ...said });
    s.yes = false;
    assert.equal(await O.payRefund(r, s.o), null);
    assert.deepEqual([sent(s), s.must], [[], [true]]);
    assert.match(s.why[0], new RegExp(`${T1}.*hosted pay ${JOB} --was ${T1}`));
    s.yes = true;
    await O.payRefund(r, s.o);
    assert.equal(sent(s).length, 1);
    // The one that left here is seen on the chain: that one is told, and nobody is asked.
    const { txid } = JSON.parse(fs.readFileSync(path.join(s.dir, 'hosted-refunds.json'), 'utf8'))[`dispute:${JOB}:125000000`];
    await O.payRefund(refund({ paymentsSeen: [{ txid }] }), s.o);
    assert.deepEqual([s.asked.length, s.calls.at(-1)], [2, ['refund-txid', JOB, txid]]);
    // Nor beside another one, where the network has it.
    s.client.getTxStatus = async () => ({ txid, confirmations: 0 });
    await O.payRefund(refund({ paymentsSeen: [{ txid }], paymentAmbiguities: [{ txid: T1, legs: [] }] }), s.o);
    assert.deepEqual([s.asked.length, s.calls.at(-1), new Set(sent(s)).size], [2, ['refund-txid', JOB, txid], 1]);
  }
});

test('one that was signed here and never left isn\'t sent beside another that may be this refund', async (t) => {
  const s = scene(t);
  s.refuse = Object.assign(new Error('no answer'), { statusCode: 503 });
  await assert.rejects(O.payRefund(refund(), s.o), { code: 'REFUND_NOT_SENT' });
  s.refuse = null;
  const before = sent(s).length;
  s.yes = false;
  assert.equal(await O.payRefund(refund({ paymentAmbiguities: [{ txid: T1, legs: [] }] }), s.o), null);
  assert.deepEqual([sent(s).length, s.must.at(-1)], [before, true]);
  s.yes = true;
  await O.payRefund(refund({ paymentAmbiguities: [{ txid: T1, legs: [] }] }), s.o);
  assert.equal(new Set(sent(s)).size, 1);
});

test('stopped after the payment left: the same command tells Junction41, and pays nothing', async (t) => {
  const s = scene(t);
  s.client.submitRefundTxid = async () => { throw new Error('the power went'); };
  await assert.rejects(O.payRefund(refund(), s.o), /power/);
  const told = [];
  s.client.submitRefundTxid = async (...a) => { told.push(a); };
  await O.payRefund(refund(), s.o);
  assert.equal(told.length, 1);
  assert.equal(new Set(sent(s)).size, 1);
});

test('where the chain\'s answer never came, the very same payment is sent again', async (t) => {
  const s = scene(t);
  s.refuse = Object.assign(new Error('no answer'), { statusCode: 503 });
  await assert.rejects(O.payRefund(refund(), s.o), { code: 'REFUND_NOT_SENT' });
  await assert.rejects(O.payRefund(refund(), s.o), { code: 'REFUND_STUCK' });
  assert.equal(s.calls.some(([what]) => what === 'refund-txid'), false, 'Junction41 isn\'t told of one that nobody sees');
  s.client.getTxStatus = async () => ({ txid: 'x', confirmations: 0 });
  await O.payRefund(refund(), s.o); // refused, because the chain has it
  s.refuse = null;
  await O.payRefund(refund(), s.o);
  assert.deepEqual([new Set(sent(s)).size, s.asked.length, s.calls.filter(([what]) => what === 'refund-txid').length], [1, 1, 2]);
});

const lastBlockOf = (hex) => utxolib.Transaction.fromHex(hex, utxolib.networks.verustest).expiryHeight;
/** One whose answer never came, 70 blocks later: no block will ever take it. */
async function tooOld(t) {
  const s = scene(t);
  s.refuse = Object.assign(new Error('no answer'), { statusCode: 503 });
  await assert.rejects(O.payRefund(refund(), s.o), { code: 'REFUND_NOT_SENT' });
  s.refuse = Object.assign(new Error('tx-expiring-soon'), { code: 'TX_REJECTED', statusCode: 400 });
  s.height = 1070;
  return s;
}

test('a refund has a last block, 60 after the newest one; while nobody says how far the chain is, nothing is signed or noted', async (t) => {
  const s = scene(t);
  s.height = undefined;
  await assert.rejects(O.payRefund(refund({ view: view(), paidWith: [T1] }), s.o), { code: 'PAYMENT_NO_LAST_BLOCK' });
  assert.deepEqual([sent(s), fs.readdirSync(s.dir), s.stamps, s.released], [[], [], [], 1]);
  s.height = 1000;
  await O.payRefund(refund(), s.o);
  assert.deepEqual(sent(s).map(lastBlockOf), [1060]);
});

test('a refund that no block can take any more, by both, is paid anew once, after the usual question', async (t) => {
  const s = await tooOld(t);
  const [first] = sent(s);
  s.refuse = null;
  s.yes = false;
  assert.equal(await O.payRefund(refund(), s.o), null, 'a no is a no');
  assert.deepEqual([sent(s).length, s.asked.length], [1, 2]);
  assert.match(s.asked[1], /^Give back 1\.25 VRSCTEST for hire/, 'the first one went nowhere, so it isn\'t named as money that went back');
  s.yes = true;
  const { txid } = await O.payRefund(refund(), s.o);
  const [, second, ...more] = sent(s);
  assert.deepEqual([more, second === first, lastBlockOf(second), paidBy(second)], [[], false, 1130, [[BUYER, 1.25e8]]]);
  assert.deepEqual(s.calls.at(-1), ['refund-txid', JOB, txid]);
  await O.payRefund(refund(), s.o);
  assert.deepEqual([new Set(sent(s)).size, s.asked.length], [2, 3], 'and that one is the refund from then on');
  // What the first one would have returned isn't counted as gone.
  const shown = await tooOld(t);
  shown.chain = payment(T1, BUYERS_KEY, { [ME]: 1.25 });
  shown.refuse = null;
  await O.payRefund(refund({ view: view(), paidWith: [T1] }), shown.o);
  assert.deepEqual([sent(shown).length, shown.must.at(-1)], [2, false]);
});

/** `A new payment …`: asked where the new payment can't shut the first one out. */
const TWICE = /^Pay 1\.25 VRSCTEST all the same\? If the first one goes through as well, .* gets it twice/;
const inBoth = (a, b) => coinsOf(a).filter((c) => coinsOf(b).includes(c)).length;

test('a refund that is paid anew spends a coin of the first payment, so only one of the two can ever be in a block; and one after that, of both', async (t) => {
  const s = await tooOld(t);
  s.utxos = [s.coin('33', 9e8), s.coin('22', 1e8), s.coin('44', 7e8)]; // it would take the largest
  s.refuse = Object.assign(new Error('no answer'), { statusCode: 503 });
  await assert.rejects(O.payRefund(refund(), s.o), { code: 'REFUND_NOT_SENT' });
  const [first, second] = sent(s);
  assert.deepEqual([inBoth(first, second), s.asked.length], [1, 2]);
  s.height = 1140;
  s.refuse = Object.assign(new Error('tx-expiring-soon'), { code: 'TX_REJECTED', statusCode: 400 });
  await assert.rejects(O.payRefund(refund(), s.o), { code: 'REFUND_NOT_SENT' });
  const third = sent(s).at(-1);
  assert.notEqual(third, second);
  assert.deepEqual([inBoth(first, third), inBoth(second, third)], [1, 2]);
});

test('no coin of the first payment can be spent any more: only a person at a terminal says yes to a second one, whatever Junction41 says', async (t) => {
  const PIECES = { spent: (s) => [s.coin('33', 9e8)], 'beside another currency': (s) => [s.coin('33', 9e8), { ...mixed(address, 5e8), txid: '22'.repeat(32) }] };
  for (const [what, left] of Object.entries(PIECES)) {
    const s = await tooOld(t);
    const [first] = sent(s);
    s.refuse = null;
    s.utxos = left(s);
    s.yes = (q) => !TWICE.test(q);
    assert.equal(await O.payRefund(refund(), s.o), null, what);
    assert.match(s.asked.at(-1), TWICE);
    assert.deepEqual([s.must.at(-1), s.byHand.at(-1), sent(s).length, s.stamps.length], [true, true, 1, 1], what);
    assert.match(s.why.at(-1), what === 'spent' ? /they are spent, or nobody knows them\. Most likely the first one went through/ : /they hold another currency too/);
    assert.match(s.why.at(-1), new RegExp(`hosted pay ${JOB} --was [0-9a-f]{64}`));
    assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, 'hosted-refunds.json'), 'utf8'))[`dispute:${JOB}:125000000`].rawhex, first, 'the first one is still noted');
    s.yes = true;
    assert.ok(await O.payRefund(refund(), s.o));
    assert.deepEqual([sent(s).length, inBoth(first, sent(s)[1])], [2, 0], what);
  }
});

test('two runs of the command at the same moment, for one that is gone or for one that was never signed: only the first pays', async (t) => {
  for (const s of [await tooOld(t), scene(t)]) {
    s.refuse = null;
    const { hold } = s.o;
    let isFirst = true;
    // The other run pays while this one waits for the wallet.
    s.o.hold = async (...a) => { if (isFirst) { isFirst = false; await O.payRefund(refund(), s.o); } return hold(...a); };
    const before = new Set(sent(s)).size;
    await assert.rejects(O.payRefund(refund(), s.o), { code: 'WALLET_BUSY' });
    assert.equal(new Set(sent(s)).size, before + 1);
  }
});

test('one that a block may still take, or where one of the two is silent, is never paid a second time', async (t) => {
  const { txid } = JSON.parse(fs.readFileSync(path.join((await tooOld(t)).dir, 'hosted-refunds.json'), 'utf8'))[`dispute:${JOB}:125000000`];
  const silent = async () => { throw Object.assign(new Error('no answer'), { statusCode: 503 }); };
  for (const [what, change] of Object.entries({
    'the chain isn\'t far enough': (s) => { s.height = 1069; },
    'Junction41 is silent': (s) => { s.client.getTxStatus = silent; },
    'the node is silent': (s) => { s.source.getTransaction = silent; },
    'the node knows it': (s) => { s.chain = { [txid]: { txid } }; },
    'there is no node': (s) => { delete s.source.getTransaction; },
  })) {
    const s = await tooOld(t);
    change(s);
    await assert.rejects(O.payRefund(refund(), s.o), (e) => e.code === 'REFUND_STUCK' && /No second payment is made for it/.test(e.message), what);
    assert.deepEqual([new Set(sent(s)).size, s.asked.length], [1, 1], what);
  }
});

test('nothing leaves without a yes, an address, an amount, the coins, a free wallet, or a file that can be read', async (t) => {
  const s = scene(t, { coins: 2e8 });
  s.yes = false;
  assert.equal(await O.payRefund(refund(), s.o), null);
  s.yes = true;
  for (const [over, code] of [[{ to: null }, 'REFUND_NOBODY'], [{ to: 'someone@' }, 'REFUND_NOBODY'], [{ amount: '0' }, 'REFUND_AMOUNT'], [{ amount: 'all' }, 'REFUND_AMOUNT'], [{ amount: '2' }, 'REFUND_COINS'], [{ view: { listing: LISTING.replace(Buffer.from('VRSCTEST').toString('hex'), Buffer.from('tOTHER').toString('hex')) } }, 'REFUND_COIN'], [{ view: {} }, 'REFUND_COIN']]) await assert.rejects(O.payRefund(refund(over), s.o), { code }, JSON.stringify(over));
  s.busy = true;
  await assert.rejects(O.payRefund(refund(), s.o), { code: 'WALLET_BUSY' });
  s.busy = false;
  fs.writeFileSync(path.join(s.dir, 'hosted-refunds.json'), '{');
  await assert.rejects(O.payRefund(refund(), s.o), { code: 'REFUNDS_FILE' });
  assert.deepEqual(sent(s), []);
});

test('a refund is paid from plain pieces of money, and with too few it says what else lies there', async (t) => {
  const s = scene(t, { coins: 2e8 });
  const { getUtxos } = s.client;
  s.client.getUtxos = async () => { const had = await getUtxos(); return { ...had, utxos: [mixed(address, 9e8), ...had.utxos] }; };
  await assert.rejects(O.payRefund(refund({ amount: '2' }), s.o), (e) => {
    assert.equal(e.code, 'REFUND_COINS');
    assert.match(e.message, /There are 2\.00000000 VRSCTEST .* 9 VRSCTEST stay where they are, in 1 piece of money that holds another currency too \(10 bridge\)/);
    return true;
  });
  await O.payRefund(refund({ amount: '1' }), s.o);
  assert.deepEqual(utxolib.Transaction.fromHex(sent(s)[0], utxolib.networks.verustest).ins.map((i) => Buffer.from(i.hash).toString('hex')), ['22'.repeat(32)]);
});

test('"I run it myself": only once its key is another one than the host\'s', async (t) => {
  const s = scene(t);
  const chain = (keys) => ({ getIdentityNow: async () => ({ identity: { primaryaddresses: keys } }) });
  for (const keys of [[HOSTS_KEY], [OTHER_KEY, HOSTS_KEY], []]) await assert.rejects(O.ownIt(view(), { ...s.o, chain: chain(keys) }), { code: 'NOT_YOURS_YET' });
  await O.ownIt(view(), { ...s.o, chain: chain([address]) });
  const said = readGuestText(s.signed[0]);
  assert.deepEqual([said.host, said.owner, said.key, said.listing, said.name], [ME, ME, address, null, 'tester.agentplatform@']);
});

test('which one is meant: by its name, its VerusID or the number of the agreement, one that runs before one that is over', () => {
  const views = [view({ id: 'a-0', state: 'ended' }), view({ id: 'a-1' }), view({ id: 'a-2', name: 'other.agentplatform@', sovagent: null, state: 'asked' })];
  assert.deepEqual(['tester', 'tester.agentplatform@', HELPER, 'a-0', 'other'].map((n) => O.theOne(views, n).id), ['a-1', 'a-1', 'a-1', 'a-0', 'a-2']);
  assert.throws(() => O.theOne(views, 'nobody'), { code: 'NOT_YOURS' });
});
