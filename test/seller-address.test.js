'use strict';
/** Who is paid for a job, and where: settled when it is ordered, and by the Verus node that this computer asks, whatever Junction41 says. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { payeeOf, ownNode, sellerTyped, keepSeller } = require('../src/seller-address');
const { partyOf, keepParty } = require('../src/job-parties');
const { rpcChainSource, chainSourceFromConfig } = require('../src/access-contract-keycheck');

const SELLER = 'iSe11erAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const THIEF = 'iTh1efBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const [KEY, SECOND, OTHER] = ['RKey', 'RSecond', 'ROther'];
const CHAIN = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' };
const NAME = 'shop.agentplatform.VRSCTEST@';
const JOB = 'job-1';

/** A node that knows the seller and the thief. `asked` is every question it got. */
function node({ identity = {}, status = 'active', answers = {}, height = 1000 } = {}) {
  const asked = [];
  const fetchImpl = async (_url, { body }) => {
    const { id, method, params } = JSON.parse(body);
    asked.push([method, ...params].join(' '));
    if (answers[method] instanceof Error) throw answers[method];
    const who = { 'shop.agentplatform@': SELLER, [SELLER]: SELLER, [THIEF]: THIEF }[params[0]];
    const known = who ? { status, blockheight: 900, fullyqualifiedname: who === SELLER ? NAME : 'thief.VRSCTEST@',
      identity: { identityaddress: who, primaryaddresses: who === SELLER ? [KEY, SECOND] : [OTHER], minimumsignatures: 1, flags: 0, ...identity } } : { code: -5, message: 'Identity not found' };
    const result = answers[method] ?? { getinfo: CHAIN, getblockcount: height, getidentity: known }[method];
    const error = result.code ? result : null;
    return new Response(JSON.stringify({ id, result: error ? null : result, error }), { status: error ? 500 : 200 });
  };
  return { asked, chain: rpcChainSource({ url: 'http://127.0.0.1:1', network: 'verustest', fetchImpl }) };
}

const folder = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-payee-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
/** The job as Junction41 tells it. */
const job = (payTo = KEY, over = {}) => ({ id: JOB, sellerVerusId: SELLER, amount: 2, ...over, payment: { address: payTo, ...over.payment } });
/** What a command asks, for a job that was ordered here from the seller. */
const asks = (t, chain, over = {}) => {
  const dir = folder(t);
  keepSeller(dir, JOB, { who: SELLER, name: NAME, amount: 2 });
  return (more = {}) => payeeOf({ dir, jobId: JOB, job: job(), chain, height: async () => 1000, ...over, ...more });
};

test('what a payment asks our own node: how far the chain is, and whether it knows a transaction', async () => {
  const [TX, OTHER_TX] = ['ab'.repeat(32), 'cd'.repeat(32)];
  const junction41 = { getChainInfo: async () => ({ blockHeight: 7 }), getTxStatus: async (txid) => ({ txid, confirmations: 4 }) };
  const of = (tx) => ownNode(junction41, { describe: () => ({ state: 'configured' }), getHeight: async () => 1000, getTransaction: async () => tx });
  assert.equal(await of(null).height(), 1000);
  await assert.rejects(of(null).lookup(TX), { code: 'TX_NOT_FOUND' });
  await assert.rejects(of({ txid: OTHER_TX, confirmations: 1 }).lookup(TX), (e) => e.code === undefined && /another transaction/.test(e.message));
  assert.deepEqual(await of({ txid: TX, confirmations: 2, blockhash: 'b' }).lookup(TX), { confirmations: 2, orphaned: false });
  assert.deepEqual(await of({ txid: TX }).lookup(TX), { confirmations: 0, orphaned: false }, 'it waits to be mined');
  assert.deepEqual(await of({ txid: TX, confirmations: 0, height: -1, blockhash: 'b' }).lookup(TX), { confirmations: 0, orphaned: true }, 'its block was dropped');
  assert.equal(of(null).refused, null);
  const no = async () => { throw new Error('refused'); };
  const refused = ownNode(junction41, { describe: () => ({ state: 'refused', reason: 'use https' }), getHeight: no, getTransaction: no });
  assert.equal(refused.refused, 'use https');
  for (const ask of [() => refused.height(), () => refused.lookup(TX)]) await assert.rejects(ask, /refused/, 'one that is named and can\'t be used is no answer');
  // Mainnet without a node: only Junction41 can say anything.
  const none = ownNode(junction41, { describe: () => ({ state: 'not_configured', reason: 'set rpc_url' }) });
  assert.deepEqual([none.refused, await none.height(), (await none.lookup(TX)).confirmations], [null, 7, 4]);
});

test('the notes know a job by its number, also when somebody writes it in capital letters', async (t) => {
  const { chain } = node();
  const id = '3f2a9c1e-aaaa-4bbb-8ccc-0123456789ab';
  const dir = folder(t);
  keepSeller(dir, id.toUpperCase(), { who: SELLER, name: NAME, amount: 2 });
  for (const [typed, answered] of [[id, id], [id, id.toUpperCase()], [id.toUpperCase(), id]]) {
    const ask = (over) => payeeOf({ dir, jobId: typed, job: job(KEY, { id: answered, ...over }), chain, height: async () => 1000, isWhole: true, mayAsk: true });
    assert.equal((await ask()).ok, true);
    assert.deepEqual([(await ask({ sellerVerusId: THIEF })).code, (await ask({ amount: 500 })).code], ['PAY_SELLER_DIFFERS', 'PAY_AMOUNT_DIFFERS'], `${typed} and ${answered}`);
  }
  assert.equal(keepParty(dir, 'hired', id, { who: THIEF }), false, 'the first note stays');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'hired')), [`${id}.json`]);
});

test('the seller\'s own address costs no question, one of their keys costs one; every other address: their own one is paid', async (t) => {
  const { chain, asked } = node();
  const payee = asks(t, chain, { height: null });
  const own = await payee({ job: job(SELLER) });
  assert.deepEqual([own.ok, own.address, own.text, own.note, asked], [true, SELLER, `${NAME} (${SELLER})`, null, []]);
  const key = await payee();
  assert.deepEqual([key.ok, key.address, key.note, asked], [true, KEY, null, ['getinfo', `getidentity ${SELLER}`]], 'which chain it is, a program asks once');
  assert.equal((await payee({ job: job(SECOND) })).address, SECOND);
  for (const payTo of [OTHER, '', null, undefined]) {
    const r = await payee({ job: { ...job(), payment: { address: payTo } } });
    assert.deepEqual([r.ok, r.address, r.job.payment.address], [true, SELLER, SELLER], String(payTo));
    assert.equal(r.note, `The address that Junction41 names isn't the seller's, or not any more. The payment goes to their identity's own address instead: ${SELLER}.`);
  }
  // Another identity is no key that was changed.
  const other = await payee({ job: job(THIEF) });
  assert.deepEqual([other.ok, other.code], [false, 'PAY_ADDRESS_MISMATCH']);
});

test('Junction41 names another seller, for the job or with it: nothing is paid', async (t) => {
  const payee = asks(t, node().chain);
  for (const more of [{}, { mayAsk: true }, { named: SELLER }]) {
    const r = await payee({ job: job(OTHER, { sellerVerusId: THIEF }), ...more });
    assert.deepEqual([r.ok, r.code], [false, 'PAY_SELLER_DIFFERS'], JSON.stringify(more));
    assert.match(r.message, /^Junction41 names another seller for this job than shop\.agentplatform\.VRSCTEST@ \(iSe11er.*Nothing was paid\. Don't pay for it in another way either, and tell support\.$/);
  }
  const named = await payee({ named: THIEF });
  assert.deepEqual([named.ok, named.code], [false, 'PAY_SELLER_DIFFERS']);
  assert.match(named.message, /^This job was ordered from shop.*, and --seller names iTh1ef/);
  assert.equal((await payee({ job: job(KEY, { id: 'job-2' }) })).code, 'PAY_OTHER_JOB', 'and not the answer about another job');
  assert.equal((await payee({ jobId: '../x', job: job(KEY, { id: '../x' }) })).code, 'PAY_OTHER_JOB');
});

test('a job that nobody ordered here: a person is shown who it is, a script has to name the seller', async (t) => {
  const { chain } = node();
  const dir = folder(t);
  const payee = (more) => payeeOf({ dir, jobId: JOB, job: job(SELLER), chain, height: async () => 1000, isWhole: true, ...more });
  const alone = await payee({});
  assert.deepEqual([alone.ok, alone.code], [false, 'PAY_SELLER_UNKNOWN']);
  assert.match(alone.message, /ordered on the website, or with an older version\. Nothing was paid\. .*without --yes and --json.*--seller/);
  assert.ok(!alone.message.includes(SELLER), 'whom Junction41 names is no help here');
  const lie = await payee({ mayAsk: true, job: job(OTHER, { sellerVerusId: THIEF }) });
  assert.deepEqual([lie.ok, lie.text], [true, `thief.VRSCTEST@ (${THIEF})`], 'whoever is asked sees who it is, as the node has it');
  assert.equal(partyOf(dir, 'hired', JOB), null, 'and nothing is settled before the yes');
  for (const named of ['shop.agentplatform@', ' shop.agentplatform ', SELLER]) {
    assert.equal((await payee({ named, most: '2' })).ok, true, named);
    assert.equal((await payee({ named })).code, 'PAY_AMOUNT_UNKNOWN', 'nor is what Junction41 asks for what was agreed to');
    assert.equal((await payee({ named, most: '1.99' })).code, 'PAY_AMOUNT_DIFFERS');
    assert.equal((await payee({ named, job: job(OTHER, { sellerVerusId: THIEF }) })).code, 'PAY_SELLER_DIFFERS', named);
  }
  assert.equal((await payee({ named: 'nobody@' })).code, 'SELLER_NOT_FOUND');
  assert.equal((await payee({ named: '' })).ok, false);
  const yes = await payee({ mayAsk: true });
  yes.keep();
  assert.deepEqual({ ...partyOf(dir, 'hired', JOB), at: null }, { who: SELLER, name: NAME, amount: 2, at: null });
  assert.equal((await payee({ job: job(OTHER, { sellerVerusId: THIEF }), mayAsk: true })).code, 'PAY_SELLER_DIFFERS', 'from the yes on it is this seller');
});

test('the price that was agreed to is the most that is paid for the job itself', async (t) => {
  const payee = asks(t, node().chain, { isWhole: true });
  for (const amount of [2.00000001, 200, '3', 'much', undefined, NaN]) {
    const r = await payee({ job: job(KEY, { amount }) });
    assert.deepEqual([r.ok, r.code], [false, 'PAY_AMOUNT_DIFFERS'], String(amount));
  }
  assert.equal((await payee({ most: '900', job: job(KEY, { amount: 3 }) })).code, 'PAY_AMOUNT_DIFFERS', 'the note stands, whatever is typed');
  assert.equal((await payee({ most: '1' })).code, 'PAY_AMOUNT_DIFFERS', 'and less may be typed');
  for (const amount of [2, '2', 1]) assert.equal((await payee({ job: job(KEY, { amount }) })).ok, true, String(amount));
  assert.equal((await payee({ job: job(KEY, { amount: 5 }), isWhole: false })).ok, true, 'an extension has a price of its own');
});

test('the fee goes to the address that this computer knows', async (t) => {
  const payee = asks(t, node().chain);
  const { TESTNET_FEE_ADDRESS } = require('../src/platform-fee');
  assert.equal((await payee({ job: job(KEY, { payment: { platformFeeAddress: TESTNET_FEE_ADDRESS } }) })).ok, true);
  const r = await payee({ job: job(KEY, { payment: { platformFeeAddress: OTHER } }) });
  assert.deepEqual([r.ok, r.code], [false, 'PAY_FEE_ADDRESS']);
  assert.match(r.message, /^Junction41 names ROther for its fee, and this computer knows RAWw.*fee_address.*Nothing was paid\.$/);
});

test('which fee address is right, and how much a fee may be', () => {
  const { feeAddressProblem, isFeeTooHigh, TESTNET_FEE_ADDRESS } = require('../src/platform-fee');
  const at = (platform) => ({ platform: { api_url: 'https://api.junction41.io', network: 'verustest', ...platform } });
  assert.equal(feeAddressProblem(TESTNET_FEE_ADDRESS, at({})), null);
  assert.match(feeAddressProblem(OTHER, at({})), /this computer knows RAWw/);
  assert.equal(feeAddressProblem(OTHER, at({ fee_address: OTHER })), null, 'a setting comes first');
  assert.match(feeAddressProblem(TESTNET_FEE_ADDRESS, at({ fee_address: OTHER })), /knows ROther/);
  assert.match(feeAddressProblem(OTHER, at({ network: 'verus' })), /Set fee_address under \[platform\]/);
  assert.equal(feeAddressProblem(OTHER, at({ network: 'verus', fee_address: OTHER })), null);
  assert.equal(feeAddressProblem(OTHER, at({ api_url: 'http://127.0.0.1:1' })), null, 'an API of one\'s own');
  for (const [fee, amount, tooHigh] of [[0.1, 2, false], [0.10000001, 2, false], [0.11, 2, true], [2, 2, true], [0.00000001, 0.00000001, false], ['0.1', '2', false], [NaN, 2, true], [0.1, NaN, true]]) {
    assert.equal(isFeeTooHigh(fee, amount), tooHigh, `${fee} of ${amount}`);
  }
});

test('several keys that only count together aren\'t paid, the identity is; and a revoked identity isn\'t paid by its keys at all', async (t) => {
  for (const identity of [{ minimumsignatures: 2 }, { minimumsignatures: undefined }]) {
    assert.equal((await asks(t, node({ identity }).chain)()).address, SELLER, JSON.stringify(identity));
  }
  for (const over of [{ identity: { flags: 0x8000 } }, { status: 'revoked' }]) {
    const r = await asks(t, node(over).chain)();
    assert.deepEqual([r.ok, r.code], [false, 'PAY_SELLER_REVOKED'], JSON.stringify(over));
  }
});

test('a shielded payment: only the address of a key that alone controls the seller\'s identity', async (t) => {
  const payee = asks(t, node().chain, { onlyKeys: true });
  for (const [payTo, address] of [[SELLER, KEY], [SECOND, SECOND], [OTHER, KEY]]) assert.equal((await payee({ job: job(payTo) })).address, address, payTo);
  assert.deepEqual([(await payee({ job: job(SELLER) })).note, (await payee({ job: job(OTHER) })).note?.includes('their key\'s address')], [null, true]);
  assert.equal((await asks(t, node({ identity: { minimumsignatures: 2 } }).chain, { onlyKeys: true })()).code, 'PAY_ADDRESS_MISMATCH');
});

test('a node that doesn\'t answer, is behind, or gives an answer of no use: nothing is paid, and it can be tried again', async (t) => {
  const bad = {
    'no line': { answers: { getidentity: new Error('ECONNREFUSED') } },
    'another chain': { answers: { getinfo: { ...CHAIN, name: 'VRSC' } } },
    'an identity that it doesn\'t know': { answers: { getidentity: { code: -5, message: 'Identity not found' } } },
    'another identity': { answers: { getidentity: { status: 'active', blockheight: 900, identity: { identityaddress: THIEF, primaryaddresses: [KEY], minimumsignatures: 1, flags: 0 } } } },
    nonsense: { answers: { getidentity: { identity: 7 } } },
    'four blocks behind': { height: 996 },
    'no height': { answers: { getblockcount: new Error('ECONNREFUSED') } },
  };
  for (const [what, how] of Object.entries(bad)) {
    const r = await asks(t, node(how).chain)();
    assert.deepEqual([r.ok, r.code, r.retryable], [false, 'PAY_NOT_CHECKED', true], what);
    assert.match(r.message, /^Whether this address is the seller's couldn't be checked: .*\. Nothing was paid\. Try again in a few minutes\. If it stays like this, look at rpc_url under \[chain\] in config\.toml\.$/, what);
  }
  assert.equal((await asks(t, node({ height: 997 }).chain)()).ok, true, 'three blocks are nothing');
  assert.equal((await asks(t, node().chain)({ height: async () => { throw new Error('gone'); } })).code, 'PAY_NOT_CHECKED');
});

test('without a node there is nobody to ask: it says what to set, and the seller\'s own address is still paid', async (t) => {
  const none = chainSourceFromConfig({ chain: {} }, { mainnet: true });
  const refused = chainSourceFromConfig({ chain: { rpc_url: 'http://example.com' }, platform: { network: 'verustest' } });
  for (const [chain, says] of [[none, /set \[chain\] rpc_url/], [refused, /plain http/]]) {
    const r = await asks(t, chain)();
    assert.deepEqual([r.ok, r.code, r.retryable], [false, 'PAY_NOT_CHECKED', undefined], 'trying again changes nothing');
    assert.match(r.message, says);
    assert.match(r.message, /Nothing was paid\./);
    assert.equal((await asks(t, chain)({ job: job(SELLER) })).ok, true);
  }
});

test('who somebody typed: an i-address says it by itself, a name says the node', async () => {
  const { chain, asked } = node();
  assert.deepEqual(await sellerTyped({ typed: SELLER, chain }), { ok: true, who: SELLER, name: null, state: null });
  assert.deepEqual(asked, []);
  assert.deepEqual([(await sellerTyped({ typed: 'shop.agentplatform', chain })).who, asked.at(-1)], [SELLER, 'getidentity shop.agentplatform@']);
  assert.deepEqual((await sellerTyped({ typed: SELLER, withKeys: true, chain })).state.primaryaddresses, [KEY, SECOND]);
  assert.match((await sellerTyped({ typed: 'shop', chain })).message, /^The Verus node knows no identity called shop@\. Nothing was paid\. Type the whole name up to the @, like shop\.sovagent@ or shop\.agentplatform@, or the i-address\.$/);
});

test('whom a job was ordered from is written once: no later order can change it, and a note that can\'t be read is none', (t) => {
  const dir = folder(t);
  assert.equal(keepSeller(dir, JOB, { who: SELLER, name: NAME, amount: 2 }), true);
  assert.equal(keepSeller(dir, JOB, { who: SELLER, name: null, amount: 900 }), true, 'the same one');
  assert.equal(keepSeller(dir, JOB, { who: THIEF, name: null, amount: 2 }), false);
  assert.deepEqual({ ...partyOf(dir, 'hired', JOB), at: null }, { who: SELLER, name: NAME, amount: 2, at: null });
  const file = path.join(dir, 'hired', `${JOB}.json`);
  fs.writeFileSync(file, '{"v":1,"who":"iSe1');
  assert.equal(partyOf(dir, 'hired', JOB).broken, true);
  assert.equal(keepSeller(dir, JOB, { who: THIEF, amount: 2 }), false, 'nobody said who it is');
  assert.equal(keepParty(dir, 'hired', JOB, { who: SELLER }, { isSaid: true }), true);
  assert.equal(partyOf(dir, 'hired', JOB).who, SELLER);
  for (const id of ['../x', '', 'a/b', null]) assert.throws(() => keepSeller(dir, id, { who: SELLER }), /Not a job id/);
});

test('a node that was asked about an earlier height, and answers with the identity of today, isn\'t believed', async () => {
  const { chain } = node();
  assert.deepEqual((await chain.getIdentityAt(SELLER, 900)).primaryaddresses, [KEY, SECOND]);
  await assert.rejects(chain.getIdentityAt(SELLER, 899), /above the height/);
});
