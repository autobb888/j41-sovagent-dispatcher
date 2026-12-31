'use strict';
/** While an update waits for its block, Junction41 gives the state from before it: the next write of the same VerusID plans nothing from that one (src/last-write.js). */
process.env.NODE_ENV = 'test';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'last-write-home-'));
const test = require('node:test');
const assert = require('node:assert/strict');
const { keepWrite, overtaken, whatWaits } = require('../src/last-write');
const { runOffer } = require('../src/offer-commands');
const { keyOf } = require('./helpers/key-of');
const { movedChain } = require('./helpers/offer-chain');
const { REVIEW } = require('./helpers/offers');
const { realIdentityData, testKey } = require('./helpers/real-identity');
const prim = require('verus-typescript-primitives');

const WAITS = /isn't in a block yet, and the next one has to start from it\. Nothing was written\. Try again in a few minutes\./;
const mine = testKey();
const ME = prim.Identity.fromJson(realIdentityData({}, mine).identity).getIdentityAddress();
/** One `offer set` of the listing, with this share after a refund, and no block after it. */
async function set(chain, refundPercent, key = { ...mine, iAddress: ME }) {
  const said = [];
  const wrong = await runOffer({
    action: 'set', id: 'code-review', options: { refundPercent }, sovagent: 'maple', client: chain.client, key: keyOf(key), expiryForIdentity: (tip) => tip + 200, cost: 'next to nothing', say: (line) => said.push(line), readFile: () => '', confirm: async () => true, ended: () => {},
  }).then(() => null, (e) => e);
  return { said: said.join('\n'), wrong };
}

test('a second listing command before the block of the first: it says that the first one waits, and never "nothing to do"', async () => {
  const chain = movedChain([REVIEW], mine);
  assert.equal((await set(chain, '50')).wrong, null);
  const soon = await set(chain, 'rule'); // by what still stands there it names no share
  assert.match(String(soon.wrong?.message), WAITS, soon.said);
  assert.deepEqual([soon.wrong.code, chain.sent.length], ['NODE_WRITE_WAITS', 1]);
  assert.match(String((await set(chain, '50')).wrong?.message), WAITS, 'and it doesn\'t try to write beside it either');
  assert.equal(chain.sent.length, 1);

  chain.mine();
  assert.equal(chain.offers()['code-review'].terms.refundPercent, 50);
  assert.equal((await set(chain, 'rule')).wrong, null);
  chain.mine();
  assert.equal(chain.offers()['code-review'].terms?.refundPercent, undefined);
});

test('a key holder that doesn\'t say whose it is: the chain says it, and the next write waits all the same', async () => {
  const chain = movedChain([REVIEW], mine);
  assert.equal((await set(chain, '50', mine)).wrong, null);
  assert.match(String((await set(chain, 'rule', mine)).wrong?.message), WAITS);
  chain.mine();
});

test('a name of the old form, whose fields the SDK writes: the write is noted, and the next one waits for it', async () => {
  const notes = path.join(process.env.HOME, '.j41', 'dispatcher', 'last-writes');
  fs.rmSync(notes, { recursive: true, force: true });
  const sent = [];
  const client = {
    getIdentityRaw: async () => ({ data: realIdentityData({}, mine) }), getTxStatus: async (txid) => ({ txid, confirmations: 0 }),
    broadcast: async (raw) => { sent.push(raw); return { txid: 'f2'.repeat(32) }; },
  };
  const { writeFields } = require('../src/new-form');
  const vdxf = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  const its = vdxf.removeAndRewriteVdxfFields;
  vdxf.removeAndRewriteVdxfFields = async ({ agent }) => ({ writeTxid: (await agent.client.broadcast('00')).txid });
  try {
    const write = () => writeFields({ agent: { client }, identityName: 'maple.agentplatform@', fieldsToUpdate: { description: 'Other words.' }, keyHolder: keyOf({ ...mine, iAddress: ME }) });
    assert.equal((await write()).writeTxid, 'f2'.repeat(32));
    await assert.rejects(write, WAITS);
    assert.equal(sent.length, 1);
  } finally { vdxf.removeAndRewriteVdxfFields = its; fs.rmSync(notes, { recursive: true, force: true }); }
});

test('an update that the network has dropped holds up nothing, one that nobody can say anything of does for half an hour', async () => {
  const chain = movedChain([REVIEW], mine);
  await set(chain, '50');
  chain.waiting = null;
  assert.equal((await set(chain, '50')).wrong, null);
  assert.equal(chain.sent.length, 2);

  chain.client.getTxStatus = async () => { throw new Error('no answer'); };
  assert.match(String((await set(chain, 'rule')).wrong?.message), WAITS);
  const [note] = fs.readdirSync(path.join(process.env.HOME, '.j41', 'dispatcher', 'last-writes'));
  const file = path.join(process.env.HOME, '.j41', 'dispatcher', 'last-writes', note);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), at: Date.now() - 31 * 60_000 }));
  chain.waiting = null;
  assert.equal((await set(chain, '50')).wrong, null);
});

test('an update whose block was replaced, and that no other block takes, holds up nothing: the next command says so and goes on', async (t) => {
  const warned = t.mock.method(console, 'warn', () => {});
  const told = () => warned.mock.calls.map((c) => c.arguments[0]).join('\n');
  const chain = movedChain([REVIEW], mine);
  await set(chain, '50');
  warned.mock.resetCalls(); // of the tests before
  chain.waiting = null;
  chain.client.getTxStatus = async (txid) => ({ txid, confirmations: 0, orphaned: false }); // it waits again
  assert.match(String((await set(chain, '40')).wrong?.message), WAITS);
  assert.equal(told(), '');
  chain.client.getTxStatus = async (txid) => ({ txid, confirmations: 0, orphaned: true });
  assert.equal((await set(chain, '40')).wrong, null);
  assert.deepEqual([chain.sent.length, told().match(/isn't in the chain, so what it changed isn't there: look at it, and run that command once more/g)?.length], [2, 1]);

  chain.waiting = null;
  chain.client.getTxStatus = async () => { throw Object.assign(new Error('no such transaction'), { code: 'TX_NOT_FOUND' }); };
  assert.equal((await set(chain, '30')).wrong, null);
  assert.equal(told().match(/isn't in the chain/g).length, 2);
});

test('an update of which nobody knows whether it went out holds up the next one too, and an update that the network refused doesn\'t', async () => {
  const chain = movedChain([REVIEW], mine);
  const { broadcast } = chain.client;
  chain.client.broadcast = async (hex) => { const { txid } = await broadcast(hex); throw Object.assign(new Error('no answer'), { broadcastAmbiguous: true, txid }); };
  assert.match(String((await set(chain, '50')).wrong?.message), /no answer/);
  chain.client.broadcast = broadcast;
  assert.match(String((await set(chain, '40')).wrong?.message), WAITS);
  chain.mine();
  chain.client.broadcast = async () => { throw Object.assign(new Error('refused'), { code: 'TX_REJECTED' }); };
  assert.match(String((await set(chain, '40')).wrong?.message), /refused/);
  chain.client.broadcast = broadcast;
  assert.equal((await set(chain, '40')).wrong, null);
});

test('an update that is what stands there now holds up nothing, whatever Junction41 says of it', async () => {
  const silent = { getTxStatus: async () => { throw new Error('no answer'); } };
  keepWrite(ME, 'e'.repeat(64));
  assert.equal((await whatWaits(silent, ME, 'f'.repeat(64)))?.code, 'NODE_WRITE_WAITS');
  assert.equal(await whatWaits(silent, ME, 'e'.repeat(64)), null);
  assert.equal(await whatWaits(silent, ME, 'f'.repeat(64)), null, 'and it is forgotten');
});

test('the network\'s words for an identity that somebody else has just changed say that nothing was written, but never where nobody knows whether ours went out', () => {
  const said = (more) => overtaken(Object.assign(new Error('Transaction rejected by the network'), { code: 'TX_REJECTED', ...more }));
  for (const detail of ['18: bad-txns-inputs-spent', '-26 - bad-txns-inputs-missing', 'txn-mempool-conflict']) assert.equal(said({ detail }).code, 'CHANGED_MEANWHILE', detail);
  const unsure = said({ detail: '18: bad-txns-inputs-spent', broadcastAmbiguous: true, txid: 'a'.repeat(64) });
  assert.deepEqual([unsure.code, unsure.broadcastAmbiguous], ['TX_REJECTED', true]);
  assert.equal(said({ detail: '16: mandatory-script-verify-flag-failed' }).code, 'TX_REJECTED');
});
