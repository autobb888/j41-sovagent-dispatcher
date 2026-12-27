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
const { testKey } = require('./helpers/real-identity');
const { keyOf } = require('./helpers/key-of');
const O = require('../src/hosting/owner');
const utxolib = require('../src/verus-utxo-lib');

const [ME, HOST, HELPER, BUYER] = ['iC6bdkugcFbRuPXFsFcK3utr7custBw52i', 'iCo8Ld2j4aSKyRWb4AMHYYLEz4wESR35KN', 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', 'i3sFLdgQdcSonsXzhaZBmd6TCktZaaQTk9'];
const { wif, address } = testKey();
const [HOSTS_KEY, OTHER_KEY] = [testKey().address, testKey().address];
const hash = (a) => utxolib.address.fromBase58Check(a).hash.toString('hex');
/** Who gets what by this transaction, without what comes back to the one who pays. */
const paidBy = (hex) => utxolib.Transaction.fromHex(hex, utxolib.networks.verustest).outs.map((o) => [[BUYER, address].find((a) => o.script.toString('hex').includes(hash(a))), o.value]).filter(([who]) => who !== address);
const JOB = '1111111a-2222-4333-8444-000000000010';
const HASH = 'ab'.repeat(32);
const LISTING = Buffer.from(JSON.stringify({ v: 1, id: 'check', name: 'A check', price: [{ currency: 'VRSCTEST', amount: '2' }], agent: {} })).toString('hex');
const text = (over = {}) => buildGuestText({ network: 'verustest', host: HOST, owner: ME, name: 'tester.agentplatform@', key: HOSTS_KEY, listing: offerHash(LISTING), nonce: 'cd'.repeat(32), ts: 1_798_000_000, ...over });
const view = (over = {}) => ({ id: 'agreement-1', state: 'live', host: HOST, hostName: 'cloud', owner: ME, name: 'tester.agentplatform@', key: HOSTS_KEY, sovagent: HELPER, text: text(), listing: LISTING, hires: { open: 1, done: 0, paid: '2', complaints: [], refunds: [] }, ...over });
const complaint = (over = {}) => ({ jobId: JOB, raisedBy: 'buyer', jobHash: HASH, amount: '2.5', currency: 'VRSCTEST', signedSteps: true, sealed: false, answerBy: null, ...over });

function scene(t, { coins = 5e8 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = { dir, calls: [], signed: [], said: [], asked: [], stamps: [], released: 0, yes: true, refuse: null };
  const real = keyOf({ wif, id: 'ann', iAddress: ME });
  s.key = keyOf({ wif, id: 'ann', iAddress: ME }, { signMessage: async (m) => { s.signed.push(m); return real.signMessage(m); } });
  const noted = (name, answer) => async (...a) => { s.calls.push([name, ...a]); return answer; };
  s.client = {
    agreeToHost: noted('agree', {}), runItMyself: noted('own', {}), answerDisputeV1: noted('answer', {}), respondToDispute: noted('answer-before', {}), submitRefundTxid: noted('refund-txid', {}), getTxStatus: async () => { throw Object.assign(new Error('unknown'), { statusCode: 404 }); },
    getUtxos: async () => ({ address, iAddress: ME, utxos: [{ txid: '22'.repeat(32), vout: 0, satoshis: coins, address, script: `76a914${hash(address)}88ac` }] }),
    broadcast: async (hex) => { s.calls.push(['broadcast', hex]); if (s.refuse) throw s.refuse; return { txid: 'x' }; },
    request: async (method, url, body) => {
      s.calls.push([method, url, body]);
      if (method !== 'GET') return { data: { platformStatus: 'inactive' } };
      const status = url.split('status=')[1];
      const timestamp = Math.floor(Date.now() / 1000);
      return { data: { message: `J41-STATUS|Agent:${s.namesAgent ?? HELPER}|Status:${status}|Ts:${timestamp}|Nonce:n-1`, status, timestamp, nonce: 'n-1', signer: s.signer ?? ME } };
    },
  };
  s.o = { client: s.client, key: s.key, me: ME, id: 'ann', dir, network: 'verustest', coin: 'VRSCTEST', say: (line) => s.said.push(line), confirm: async (q) => { s.asked.push(q); return s.yes; },
    hold: async () => (s.busy ? { no: 'busy' } : { no: null, stamp: (txid) => s.stamps.push(txid), release: () => { s.released += 1; } }) };
  return s;
}
const sent = (s) => s.calls.filter(([what]) => what === 'broadcast').map(([, hex]) => hex);

test('the yes: the text is held against what Junction41 shows, and signed as it is', async (t) => {
  const s = scene(t);
  const v = view({ state: 'asked' });
  assert.equal(O.readAgreement(v, s.o).name, 'A check');
  await O.agree(v, s.o);
  assert.deepEqual(s.signed, [v.text]);
  assert.deepEqual([s.calls[0][0], s.calls[0][1]], ['agree', 'agreement-1']);
  const wrong = {
    'another owner': { text: text({ owner: HELPER }) }, 'another host': { text: text({ host: BUYER }) }, 'yourself as the host': { text: text({ host: ME, listing: null }), host: ME }, 'another key': { text: text({ key: OTHER_KEY }) }, 'another name': { text: text({ name: 'other.agentplatform@' }) },
    'another listing': { listing: LISTING.replace('32', '39') }, 'no listing': { listing: null }, 'another network': { text: text({ network: 'verus' }) }, 'no text': { text: 'J41-GUEST|v:9' },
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

test('a refund that couldn\'t be built leaves no permit for one, and no note', async (t) => {
  const s = scene(t);
  let permits = 0;
  const key = { permit: () => { permits += 1; return () => { permits -= 1; }; }, buildPayment: async () => { assert.equal(permits, 1); throw new Error('it can\'t be built'); } };
  const r = { jobId: JOB, why: 'agreed', amount: '1.25', to: BUYER, legId: null, by: null, view: view() };
  await assert.rejects(O.payRefund(r, { ...s.o, key }), /can't be built/);
  assert.deepEqual([permits, sent(s), fs.existsSync(path.join(s.dir, 'hosted-refunds.json'))], [0, [], false]);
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
