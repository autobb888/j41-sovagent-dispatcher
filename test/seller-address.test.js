'use strict';
/** Who may be paid for a seller, by a Verus node of this computer's own choice, and how many questions that costs. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkPaysSeller } = require('../src/seller-address');
const { rpcChainSource, chainSourceFromConfig } = require('../src/access-contract-keycheck');

const SELLER = 'iSe11erAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const THIEF = 'iTh1efBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const [KEY, SECOND, OTHER] = ['RKey', 'RSecond', 'ROther'];
const CHAIN = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' };

/** A node that knows this one identity. `asked` is every question it got. */
function node({ identity = {}, status = 'active', answers = {} } = {}) {
  const asked = [];
  const fetchImpl = async (_url, { body }) => {
    const { id, method, params } = JSON.parse(body);
    asked.push([method, ...params].join(' '));
    if (answers[method] instanceof Error) throw answers[method];
    const result = answers[method] ?? { getinfo: CHAIN, getidentity: { status, blockheight: 900, identity: { identityaddress: SELLER, primaryaddresses: [KEY, SECOND], minimumsignatures: 1, flags: 0, ...identity } } }[method];
    const error = result.code ? result : null;
    return new Response(JSON.stringify({ id, result: error ? null : result, error }), { status: error ? 500 : 200 });
  };
  return { asked, chain: rpcChainSource({ url: 'http://127.0.0.1:1', network: 'verustest', fetchImpl }) };
}

test('the seller\'s own address costs no question, one of its keys costs one, and nobody else is paid', async () => {
  const { chain, asked } = node();
  const check = (payTo, seller = SELLER) => checkPaysSeller({ chain, seller, payTo });
  assert.deepEqual([await check(SELLER), asked], [{ ok: true }, []]);
  assert.deepEqual(await check(KEY), { ok: true });
  assert.deepEqual(asked, ['getinfo', `getidentity ${SELLER}`], 'which chain it is, a program asks once');
  assert.deepEqual([await check(SECOND), asked.length], [{ ok: true }, 3]);
  for (const payTo of [OTHER, THIEF, '', null, undefined]) {
    assert.deepEqual(await check(payTo), { ok: false, code: 'PAY_ADDRESS_MISMATCH', message: 'The address that Junction41 names isn\'t the seller\'s. Nothing was paid. Ask support.' }, String(payTo));
  }
  assert.deepEqual([await check(SELLER, 'shop.sovdata@'), await check(KEY, 'shop.sovdata@')], [{ ok: true }, { ok: true }], 'a name is what the node says it is');
});

test('several keys that only count together, and the keys of a revoked identity, aren\'t the seller', async () => {
  for (const over of [{ identity: { minimumsignatures: 2 } }, { identity: { flags: 0x8000 } }, { status: 'revoked' }, { identity: { minimumsignatures: undefined } }]) {
    const { chain } = node(over);
    assert.equal((await checkPaysSeller({ chain, seller: SELLER, payTo: KEY })).code, 'PAY_ADDRESS_MISMATCH', JSON.stringify(over));
    assert.equal((await checkPaysSeller({ chain, seller: SELLER, payTo: SELLER })).ok, true, JSON.stringify(over));
  }
});

test('a node that doesn\'t answer, or gives an answer of no use: nothing is paid, and it can be tried again', async () => {
  const bad = {
    'no line': { getidentity: new Error('ECONNREFUSED') },
    'another chain': { getinfo: { ...CHAIN, name: 'VRSC' } },
    'an identity that it doesn\'t know': { getidentity: { code: -5, message: 'Identity not found' } },
    'another identity': { getidentity: { status: 'active', blockheight: 900, identity: { identityaddress: THIEF, primaryaddresses: [KEY], minimumsignatures: 1, flags: 0 } } },
    nonsense: { getidentity: { identity: 7 } },
  };
  for (const [what, answers] of Object.entries(bad)) {
    const r = await checkPaysSeller({ chain: node({ answers }).chain, seller: SELLER, payTo: KEY });
    assert.deepEqual([r.ok, r.code, r.retryable], [false, 'PAY_NOT_CHECKED', true], what);
    assert.match(r.message, /^Whether this address is the seller's couldn't be checked: .*\. Nothing was paid\. Try again in a few minutes\. If it stays like this, look at rpc_url under \[chain\] in config\.toml\.$/, what);
  }
});

test('without a node there is nobody to ask: it says what to set, and the seller\'s own address is still paid', async () => {
  const none = chainSourceFromConfig({ chain: {} }, { mainnet: true });
  const refused = chainSourceFromConfig({ chain: { rpc_url: 'http://example.com' }, platform: { network: 'verustest' } });
  for (const [chain, says] of [[none, /set \[chain\] rpc_url/], [refused, /plain http/]]) {
    const r = await checkPaysSeller({ chain, seller: SELLER, payTo: KEY });
    assert.deepEqual([r.ok, r.code, r.retryable], [false, 'PAY_NOT_CHECKED', undefined], 'trying again changes nothing');
    assert.match(r.message, says);
    assert.match(r.message, /Nothing was paid\./);
    assert.deepEqual(await checkPaysSeller({ chain, seller: SELLER, payTo: SELLER }), { ok: true });
  }
});

test('a node that was asked about an earlier height, and answers with the identity of today, isn\'t believed', async () => {
  const { chain } = node();
  assert.deepEqual((await chain.getIdentityAt(SELLER, 900)).primaryaddresses, [KEY, SECOND]);
  await assert.rejects(chain.getIdentityAt(SELLER, 899), /above the height/);
});
