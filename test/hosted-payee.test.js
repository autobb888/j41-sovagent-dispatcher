'use strict';
/** Somebody runs a sovagent for its owner: the owner is paid, at their own i-address, whatever Junction41 says. Where it isn't clear who owns it, nobody is. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeListingHost } = require('@junction41/sovagent-sdk/dist/index.js');
const { payeeOf, sellerTyped, keepSeller } = require('../src/seller-address');
const { partyOf } = require('../src/job-parties');
const { HELPER, HOST, OWNER, OTHER, SHOP, HELPER_KEY, HOST_KEY, OWNER_KEY, SHOP_KEY, HOST_AT, nameOf, identityOf, hosted, hostedChain } = require('./helpers/hosted-chain');

const JOB = 'job-1';
const folder = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-hosted-payee-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const job = (payTo, over = {}) => ({ id: JOB, sellerVerusId: HELPER, amount: 2, payment: { address: payTo }, ...over });
const height = async () => 1000;
/** Pays for a hire that was ordered here, `noted` as `hire` noted it. */
function asks(t, { chain }, noted) {
  const dir = folder(t);
  if (noted) keepSeller(dir, JOB, { who: HELPER, name: nameOf(HELPER), amount: 2, ...noted });
  return (payTo, more = {}) => payeeOf({ dir, jobId: JOB, job: job(payTo, more.job), chain, height, isWhole: true, ...more, ...(more.job && { job: job(payTo, more.job) }) });
}
/** The node answers for the sovagent, and not any more for its owner. */
function ownerAway(node) {
  const { getIdentityNow } = node.chain;
  return { ...node, chain: { ...node.chain, getIdentityNow: (who) => (who === OWNER ? Promise.reject(new Error('no answer')) : getIdentityNow(who)) } };
}
test('the node says that somebody runs it, and doesn\'t say who its owner is: nothing is ordered on that', async () => {
  const is = await sellerTyped({ typed: HELPER, withKeys: true, height, chain: ownerAway(hostedChain()).chain });
  assert.deepEqual([is.ok, is.code, is.retryable, is.runs.host], [false, 'PAY_NOT_CHECKED', true, HOST]);
});
/** What `hire` settles about the seller before it orders. */
const settle = async (node, typed = 'helper.agentplatform@') => sellerTyped({ typed, withKeys: true, height, chain: node.chain });

test('who is paid, by what stands on the identity of the sovagent', async () => {
  const says = (contentmultimap) => ({ contentmultimap });
  const cases = [
    ['its owner may revoke and recover it', hosted(), [OWNER], OWNER],
    ['another one recovers it', hosted({ recoveryauthority: OTHER }), [], null],
    ['another one revokes it', hosted({ revocationauthority: OTHER }), [], null],
    ['nobody but itself', hosted({ revocationauthority: HELPER, recoveryauthority: HELPER }), [], null],
    ['the host', hosted({ revocationauthority: HOST, recoveryauthority: HOST }), [], null],
    ['two hosts', hosted(says({ [HOST_AT]: [writeListingHost(HOST), writeListingHost(OTHER)] })), [], undefined],
    ['a host that can\'t be read', hosted(says({ [HOST_AT]: ['00ff'] })), [], undefined],
    ['it is its own host', hosted(says({ [HOST_AT]: [writeListingHost(HELPER)] })), [], null],
    ['no host, though somebody else may revoke it', hosted(says({})), [HELPER, HELPER_KEY], undefined],
    ['no host, and two keys', hosted({ ...says({}), primaryaddresses: [HELPER_KEY, OWNER_KEY], minimumsignatures: 2 }), [HELPER], undefined],
  ];
  for (const [what, identity, pay, owner] of cases) {
    const is = await settle(hostedChain({ [HELPER]: identity }));
    if (pay.length) assert.deepEqual([is.ok, is.pay, is.runBy?.owner], [true, pay, owner], what);
    else assert.deepEqual([is.ok, is.code], [false, 'PAY_NOBODY'], what);
  }
});

test('a hired sovagent that somebody runs: its owner is paid, and an answer that names anybody else is refused', async (t) => {
  const node = hostedChain();
  const settled = await settle(node);
  assert.deepEqual(settled.runBy, {
    host: HOST, hostName: nameOf(HOST), owner: OWNER, ownerName: nameOf(OWNER),
    says: `${nameOf(HOST)} runs this sovagent for ${nameOf(OWNER)} and can read everything in this hire. Your payment goes straight to ${nameOf(OWNER)}.`,
  });
  const dir = folder(t);
  const pay = (payTo) => payeeOf({ dir, jobId: JOB, job: job(payTo), who: settled, chain: node.chain, height });
  const right = await pay(OWNER);
  assert.deepEqual([right.ok, right.address, right.job.payment.address, right.note, right.who], [true, OWNER, OWNER, null, HELPER]);
  assert.equal(right.text, `${nameOf(OWNER)} (${OWNER}), who owns ${nameOf(HELPER)} (${HELPER})`);
  assert.equal(right.isOwner, true);
  // The host could have any of these from a broken Junction41: the sovagent's own addresses are the host's to spend from.
  for (const payTo of [HELPER, HELPER_KEY, HOST, HOST_KEY, OWNER_KEY, OTHER, '', null, undefined]) {
    const r = await pay(payTo);
    assert.deepEqual([r.ok, r.code, r.address], [false, 'PAY_ADDRESS_MISMATCH', undefined], String(payTo));
    assert.match(r.message, /Nothing was paid\./);
  }
});

test('a hire ordered here from its owner stays the owner\'s, whatever becomes of the agreement', async (t) => {
  for (const [what, now] of [['still run', hosted()], ['its owner runs it now', hosted({ contentmultimap: {} })], ['it is another one\'s now', hosted({ revocationauthority: OTHER, recoveryauthority: OTHER })]]) {
    const pay = asks(t, hostedChain({ [HELPER]: now }), { payTo: OWNER });
    const right = await pay(OWNER);
    assert.deepEqual([right.ok, right.address], [true, OWNER], what);
    for (const payTo of [HELPER, HELPER_KEY, OTHER, HOST]) assert.equal((await pay(payTo)).code, 'PAY_ADDRESS_MISMATCH', `${what}, ${payTo}`);
  }
});

test('an owner whose identity is revoked isn\'t paid, nor one of whom the node says nothing', async (t) => {
  for (const noted of [{ payTo: OWNER }, undefined]) {
    const more = noted ? {} : { mayAsk: true };
    const revoked = await asks(t, hostedChain({ [OWNER]: identityOf(OWNER, { flags: 0x8000 }) }), noted)(OWNER, more);
    assert.deepEqual([revoked.ok, revoked.code], [false, 'PAY_NOBODY']);
    const taken = await asks(t, hostedChain({ [HELPER]: hosted({ flags: 0x8000 }) }), noted)(OWNER, more);
    assert.deepEqual([taken.ok, taken.code], [false, 'PAY_SELLER_REVOKED'], 'a sovagent that its owner took back works for nobody');
    for (const node of [hostedChain({ [OWNER]: null }), hostedChain({}, { down: true }), hostedChain({}, { height: 900 })]) {
      const r = await asks(t, node, noted)(OWNER, more);
      assert.deepEqual([r.ok, r.code, r.retryable], [false, 'PAY_NOT_CHECKED', true]);
    }
  }
});

test('ordered on the website, or before its seller could be looked at: the node is asked, also when Junction41 names the seller itself', async (t) => {
  const node = hostedChain();
  const website = asks(t, node);
  const ordered = asks(t, node, { isUnseen: true });
  for (const [what, pay, more] of [['a person', website, { mayAsk: true }], ['--seller', website, { named: HELPER, most: '2' }], ['not looked at', ordered, {}]]) {
    const wrong = await pay(HELPER, more);
    assert.deepEqual([wrong.ok, wrong.code], [false, 'PAY_ADDRESS_MISMATCH'], what);
    const right = await pay(OWNER, more);
    assert.deepEqual([right.ok, right.address], [true, OWNER], what);
  }
  const dir = folder(t);
  const first = await payeeOf({ dir, jobId: JOB, job: job(OWNER), chain: node.chain, height, isWhole: true, mayAsk: true });
  first.keep();
  assert.equal(partyOf(dir, 'hired', JOB).payTo, OWNER, 'from the yes on it is this owner\'s');
});

test('a job of a hosted one whose owner can\'t be told: nobody is paid, whoever Junction41 names', async (t) => {
  const node = hostedChain({ [HELPER]: hosted({ recoveryauthority: OTHER }) });
  for (const [noted, more] of [[undefined, { mayAsk: true }], [{ isUnseen: true }, {}]]) {
    for (const payTo of [HELPER, HELPER_KEY, OWNER, OTHER, undefined]) {
      const r = await asks(t, node, noted)(payTo, more);
      assert.deepEqual([r.ok, r.code, r.address], [false, 'PAY_NOBODY', undefined], String(payTo));
    }
  }
});

test('the node says that nobody runs it, and Junction41 names somebody else to pay: that isn\'t put right to its own address', async (t) => {
  const node = hostedChain({ [HELPER]: hosted({ contentmultimap: {} }) });
  const runBy = { host: HOST, owner: OWNER };
  for (const [what, noted, more] of [['a person, and no note', undefined, { mayAsk: true }], ['--seller', undefined, { named: HELPER, most: '2' }], ['ordered here, not looked at', { isUnseen: true }, {}], ['ordered here', {}, {}]]) {
    const pay = asks(t, node, noted);
    for (const payTo of [OWNER, HOST, OTHER]) {
      const is = await pay(payTo, more);
      assert.deepEqual([is.ok, is.code, is.address], [false, 'PAY_ADDRESS_MISMATCH', undefined], `${what}, ${payTo}`);
      assert.match(is.message, /another identity.*Nothing was paid\./);
    }
    for (const payTo of [OWNER, HELPER, HELPER_KEY, OTHER, 'RSomebodysKey', undefined]) {
      const is = await pay(payTo, { ...more, job: { runBy } });
      assert.deepEqual([is.ok, is.code, is.retryable, is.address], [false, 'PAY_NOT_CHECKED', true, undefined], `${what}, somebody runs it, ${payTo}`);
      assert.match(is.message, /somebody runs .* for its owner.*Nothing was paid\./);
    }
    // A key that was changed since is put right, as ever.
    const right = await pay('RAnEarlierKeyOfTheirs', more);
    assert.deepEqual([right.ok, right.address], [true, HELPER], what);
  }
});

test('an owner isn\'t paid from a private address', async (t) => {
  for (const noted of [{ payTo: OWNER }, { isUnseen: true }]) {
    const r = await asks(t, hostedChain(), noted)(OWNER, { onlyKeys: true });
    assert.deepEqual([r.ok, r.code], [false, 'PAY_OWNER_OPENLY']);
    assert.match(r.message, /j41-dispatcher pay/);
  }
});

test('without a node of one\'s own, which only mainnet allows: a job that says that somebody runs its seller isn\'t paid to the seller', async (t) => {
  const chain = { describe: () => ({ state: 'not_configured', reason: 'set rpc_url', network: 'verus' }) };
  const pay = asks(t, { chain }, { isUnseen: true });
  assert.equal((await pay(HELPER)).ok, true, 'as before');
  for (const [payTo, runBy] of [[HELPER, { host: HOST, owner: OWNER }], [OWNER, { host: HOST, owner: OWNER }], [OWNER, undefined]]) {
    assert.equal((await pay(payTo, { job: { runBy } })).code, 'PAY_NOT_CHECKED', `${payTo} ${Boolean(runBy)}`);
  }
});

test('a seller that nobody hosts: the same note, the same questions and the same answer as ever', async (t) => {
  const node = hostedChain();
  const dir = folder(t);
  const settled = await settle(node, 'shop.agentplatform@');
  assert.equal(settled.runBy, undefined);
  assert.deepEqual(node.asked, ['shop']);
  keepSeller(dir, JOB, { ...settled, amount: 2 });
  const [file] = fs.readdirSync(path.join(dir, 'hired'));
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'hired', file), 'utf8'))), ['v', 'who', 'name', 'amount', 'at']);
  const pay = (payTo) => payeeOf({ dir, jobId: JOB, job: job(payTo, { sellerVerusId: SHOP }), chain: node.chain, height, isWhole: true });
  const own = await pay(SHOP);
  assert.deepEqual([own.address, own.note, own.isOwner, node.asked.length], [SHOP, null, undefined, 1], 'its own address costs no question');
  assert.deepEqual([(await pay(SHOP_KEY)).address, (await pay(OWNER_KEY)).address], [SHOP_KEY, SHOP]);
});
