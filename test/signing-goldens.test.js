'use strict';
/**
 * What the dispatcher signs today, byte for byte: test/fixtures/signing-goldens.json (its own kinds) and
 * sdk-signing-goldens.json (the SDK's), both made with a made-up key before anything was built around the signing.
 * A failure here means the code is wrong, never the file.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openAccessEnvelope, verifyAccessRequest } = require('@junction41/sovagent-sdk/dist/crypto/envelope.js');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
const g = require('./helpers/signing-goldens');
const { assertHandleGives } = require('./helpers/golden-handle');
const { keyOf } = require('./helpers/key-of');
const { SESSIONS, makeSession } = require('./helpers/session-scenes');

const goldens = g.readGoldens();

test('the stored signatures hold', async () => {
  for (const { kind, args, text, signature } of goldens.texts) assert.deepEqual(await g.makeText(kind, args), { text, signature }, kind);
  for (const { kind, args, text, signature } of goldens.bound) assert.deepEqual(await g.makeBound(args), { text, signature }, kind);
  for (const { kind, args, params, rawhex, txid } of goldens.payments) assert.deepEqual(JSON.parse(JSON.stringify(await g.makePayment(kind, args))), { params, rawhex, txid }, kind);
  for (const { kind, args, rawhex } of goldens.identities) assert.equal(g.makeIdentity(args), rawhex, kind);
  for (const { kind, args, signed } of goldens.shieldedInputs) assert.deepEqual(await g.makeShielded(args), { ok: true, hex: signed }, kind);
});

test('a key handle gives the stored bytes, the SDK\'s and ours', () => assertHandleGives((network) => keyOf({ wif: g.goldenWif(network), network, iAddress: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg' })));

for (const kind of SESSIONS) {
  test(`${kind} is the stored transaction, sent by the real program through its session`, async () => {
    assert.deepEqual(await makeSession(kind), goldens.sessions.find((s) => s.kind === kind).sent);
  });
}

test('no kind is missing or stored twice', () => {
  const names = goldens.texts.map((t) => t.kind.split(',')[0]);
  assert.deepEqual([...new Set(names)].sort(), ['bounty apply', 'bounty award', 'broker', 'broker text', 'buyer', 'buyer contract', 'compute edge attach',
    'data-open', 'dataset hire', 'dataset notice', 'job chat', 'sale delivery', 'sale hire', 'seller contract', 'shielded receipt', 'status']);
  for (const list of Object.values(goldens).filter(Array.isArray)) assert.equal(new Set(list.map((e) => e.kind)).size, list.length);
  assert.deepEqual([goldens.texts.length, goldens.bound.length, goldens.payments.length, goldens.identities.length, goldens.shieldedInputs.length], [33, 2, 2, 3, 2]);
  assert.deepEqual(goldens.sessions.map((s) => s.sent.length), [1, 2, 1, 1]);
  assert.equal(goldens.writes.length, 8); // test/identity-writes.test.js
  assert.equal(g.readSdkGoldens().transactions.filter((t) => t.params.spendOneOf).length, 2, 'a payment in place of an earlier one');
});

test('a stored text signature is one that a node accepts', () => {
  for (const t of goldens.texts) assert.ok(verifyVerusMessage(t.text, g.GOLDEN_ADDRESS, t.signature), t.kind);
});

test('the stored API access is signed by both sides and opens with the buyer\'s key only', async () => {
  const { at, payload, request, envelope } = goldens.access;
  const client = { getIdentityKeys: async () => ({ primaryAddresses: [g.GOLDEN_ADDRESS] }) };
  assert.equal(await verifyAccessRequest(request, client, 'verustest', { now: at }), true);
  const open = (key) => openAccessEnvelope(envelope, key, request.nonce, { client, sellerVerusId: request.sellerVerusId, network: 'verustest', verifyOpts: { now: at } });
  assert.deepEqual(await open(g.EPHEMERAL_KEY), payload);
  await assert.rejects(open(Buffer.alloc(32, 7)));
});
