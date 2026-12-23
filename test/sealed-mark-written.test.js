'use strict';
/** The mark for sealed hires goes along with whatever is written on the identity: a price, an inbox. The transaction is real, built with a key made here. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-written-'));
process.env.HOME = HOME;
process.env.NODE_ENV = 'test';
fs.mkdirSync(path.join(HOME, '.j41', 'dispatcher'), { recursive: true });
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { writeIdentityUpdate, planReprice, textAdditions } = require('../src/onchain-listing');
const { noteAnnounced } = require('../src/sealed-hires/mark');
const { processInboxForAgent } = require('../src/cli.js');
const { keyOf } = require('./helpers/key-of');
const { testKey, realIdentityData, identityOfTx, utxosFor } = require('./helpers/real-identity');
const { LISTING } = require('./helpers/sealed-seller-scene');

const network = 'verustest';
const KEY = 'iHsyczvMtUT9guc7KRZW7DLQhsJXaydetn';
function world() {
  const key = testKey();
  const data = realIdentityData(textAdditions('agent.services', JSON.stringify([LISTING]), { network, form: 'new' }), key);
  const client = {
    getIdentityRaw: async () => ({ data }), getUtxos: async () => utxosFor(key), getChainInfo: async () => ({ blockHeight: 500 }), getServices: async () => ({ data: [] }),
    broadcast: async (hex) => { client.hex = hex; return { txid: 'ab'.repeat(32) }; },
  };
  const write = () => writeIdentityUpdate({ client, key: keyOf(key), plan: (d) => planReprice(d, { name: 'translate', priceText: '2' }), expiryForIdentity: (tip) => tip + 200 });
  return { data, client, write };
}

test('a price that is written takes the mark along when the sovagent announced sealed hires, and not otherwise', async () => {
  const { data, client, write } = world();
  await write();
  assert.equal(Object.hasOwn(identityOfTx(client.hex).contentmultimap, KEY), false);
  noteAnnounced(data.identity.identityaddress, true);
  await write();
  const { contentmultimap } = identityOfTx(client.hex);
  assert.deepEqual([contentmultimap[KEY].length, Object.keys(contentmultimap).length], [1, 2]);
  assert.match(Buffer.from(contentmultimap[KEY][0], 'hex').toString('latin1'), /hires-v2/);
});

test('an inbox that is written asks for the mark too', async () => {
  const { data } = world();
  noteAnnounced(data.identity.identityaddress, true);
  let given = null;
  const agent = { client: { getIdentityRaw: async () => ({ data: { prevOutput: { txid: 'x' } } }), getChainInfo: async () => ({ blockHeight: 1000 }) },
    acceptInboxBatch: async (items, o) => { given = o.along(data); return { txid: null, written: [], acked: [], ackFailed: [], rejected: [], deferred: [], alreadyDone: [] }; } };
  const state = { _inboxFailures: new Map(), _inboxLastWrite: new Map(), _inboxBatchFailures: new Map(), _agentErrors: new Map(), emitEvent: () => {} };
  await processInboxForAgent(agent, { id: 'agent-1', identity: 'a@' }, [{ id: 'r1', type: 'review' }], state, { verifyInboxJobRecord: async () => ({}), verifyWitness: () => true, network, now: () => 1000 });
  assert.deepEqual(Object.keys(given), [KEY]);
});
