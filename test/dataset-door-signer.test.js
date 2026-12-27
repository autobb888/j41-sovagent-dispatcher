'use strict';
/** Who may open bought data: the VerusID that bought it, as it signs. Over HTTP, with real keys. */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const signing = require('@junction41/sovagent-sdk/dist/signing/identity-signed.js');
const { buildDataOpenMessage } = require('@junction41/sovagent-sdk/dist/signing/program-messages.js');
const { createOrchardDoor, identityKeysVia } = require('../src/dataset-door');
const { startWebhookServer, setOrchardDoor } = require('../src/webhook-server');
const { idOf, keyNamed, openAs } = require('./helpers/data-open');
const { wholeSignature } = require('./helpers/whole-signature');

const NAME = 'russethire.agentplatform@';
const ID = idOf(NAME);
const now = () => Math.floor(Date.now() / 1000);

/** The door of a seller, whose client asks Junction41 for keys: `answer` is what that says of the buyer. */
async function doorWith(t, answer) {
  const asked = [];
  const door = createOrchardDoor({
    docPath: path.join(__dirname, '../templates/orchard-apples.json'), unitPrice: '0.0001', secret: 's', network: 'verustest',
    getJob: async () => ({
      id: 'job-1', buyerVerusId: ID, amount: '0.0002', payment: { verified: true }, reviewWindowExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      datasetTerms: { color: 'red', kind: '', taste: 'sweet', q: '', hash: 'h' },
    }),
    identityKeys: identityKeysVia({
      dataAgents: () => [{ id: 'seller' }],
      clientOf: async () => ({ getIdentityKeys: async (who) => { asked.push(who); return { iaddress: ID, name: 'russethire.agentplatform.VRSCTEST@', ...answer }; } }),
    }),
  });
  const server = startWebhookServer(0, new Map(), async () => {});
  setOrchardDoor(door);
  await new Promise((r) => { if (server.listening) r(); else server.once('listening', r); });
  t.after(() => { setOrchardDoor(null); server.close(); });
  const open = (body) => new Promise((resolve, reject) => {
    const req = http.request({ port: server.address().port, host: '127.0.0.1', path: '/j41/datasets/open', method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ iAddress: ID, ...body }));
  });
  return { open, asked };
}

const keys = (names, minimumSignatures, more) => ({ primaryAddresses: names.map((n) => keyNamed(n).address), minimumSignatures, cachedAt: new Date().toISOString(), ...more });
/** The open signed for the whole VerusID: it says no address. */
function whole(names, by, { iAddress = ID, buyer = NAME } = {}) {
  const timestamp = now();
  const text = buildDataOpenMessage({ jobId: 'job-1', timestamp, buyer });
  return { jobId: 'job-1', timestamp, buyer, signature: wholeSignature({ keys: names.map(keyNamed), iAddress, text, by }) };
}

test('the whole VerusID opens its data, signed by a node or by a phone, with as many keys as it asks for', async (t) => {
  const { open } = await doorWith(t, keys(['one', 'two', 'three'], 2));
  for (const by of ['node', 'phone']) {
    const r = await open(whole(['one', 'three'], by));
    assert.equal(typeof r.token, 'string', `${by}: ${JSON.stringify(r)}`);
  }
  for (const [what, body] of [
    ['one of the two', whole(['one'], 'node')], ['one of the two, by phone', whole(['one'], 'phone')],
    ['somebody else', whole(['one', 'stranger'], 'node')], ['a namesake with the same keys', whole(['one', 'two'], 'node', { iAddress: idOf('other@') })],
    ['another text', { ...whole(['one', 'two'], 'node'), buyer: ID }],
  ]) assert.deepEqual(await open(body), { status: 403, error: 'DATA_OPEN_SIGNER' }, what);
});

test('a buyer with one key opens as before, with its address or without', async (t) => {
  const { open } = await doorWith(t, keys(['one'], 1));
  const { address, ...body } = openAs(NAME, 'one', 'job-1');
  assert.equal(typeof (await open({ ...body, address })).token, 'string');
  assert.equal(typeof (await open(body)).token, 'string', 'which key it was is seen from the signature');
  assert.deepEqual(await open({ ...body, address: keyNamed('two').address }), { status: 403, error: 'DATA_OPEN_SIGNATURE' });
  assert.deepEqual(await open(openAs(NAME, 'two', 'job-1')), { status: 403, error: 'DATA_OPEN_SIGNER' });
  assert.deepEqual(await open({ ...openAs(NAME, 'two', 'job-1'), address }), { status: 403, error: 'DATA_OPEN_SIGNATURE' }, 'the buyer\'s address, another key');
  assert.deepEqual(await open({ ...body, signature: [body.signature] }), { status: 403, error: 'DATA_OPEN_SIGNATURE' });
});

test('keys that were looked up more than ten minutes ago open nothing', async (t) => {
  const at = (seconds) => keys(['one'], 1, { cachedAt: new Date(Date.now() - seconds * 1000).toISOString() });
  assert.equal(typeof (await (await doorWith(t, at(590))).open(openAs(NAME, 'one', 'job-1'))).token, 'string');
  assert.deepEqual(await (await doorWith(t, at(610))).open(openAs(NAME, 'one', 'job-1')), { status: 403, error: 'DATA_OPEN_SIGNER' });
  assert.deepEqual(await (await doorWith(t, keys(['one'], undefined))).open(openAs(NAME, 'one', 'job-1')), { status: 403, error: 'DATA_OPEN_SIGNER' }, 'nobody says how many keys it asks for');
});

test('after the day on which older signatures end, the whole VerusID and a buyer with one key open as before', async (t) => {
  const day = signing.OLD_SIGNATURES_UNTIL;
  t.after(() => { signing.OLD_SIGNATURES_UNTIL = day; });
  signing.OLD_SIGNATURES_UNTIL = now() - 60;
  const two = await doorWith(t, keys(['one', 'two'], 2));
  for (const by of ['node', 'phone']) assert.equal(typeof (await two.open(whole(['one', 'two'], by))).token, 'string', by);
  const one = await doorWith(t, keys(['one'], 1));
  assert.equal(typeof (await one.open(openAs(NAME, 'one', 'job-1'))).token, 'string');
});
