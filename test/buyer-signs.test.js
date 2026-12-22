'use strict';
/** What a buyer signs, all by the key handle: a review, a dispute, a rework, a chat, data-open, a dataset hire, API access. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'buyer-signs-'));
process.env.SIGN_SPY_LOG = path.join(HOME, 'signed.jsonl');
require('./fixtures/sign-spy'); // before anything signs
const { secp256k1 } = require('@noble/curves/secp256k1');
const { verifyAccessRequest } = require('@junction41/sovagent-sdk/dist/crypto/envelope.js');
const { requestAndOpenAccess } = require('../src/buyer-access');
const { TESTNET_PLATFORM_SIGNER } = require('../src/platform-signer');
const g = require('./helpers/signing-goldens');
const { keyOf } = require('./helpers/key-of');

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const actions = g.readGoldens().texts.filter(({ kind }) => /^(buyer,|data-open|dataset hire)/.test(kind));

/** What was signed while `fn` ran. */
async function signedIn(fn) {
  fs.writeFileSync(process.env.SIGN_SPY_LOG, '');
  await fn();
  return fs.readFileSync(process.env.SIGN_SPY_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('each buyer action signs the stored text once', async () => {
  assert.equal(actions.length, 7);
  for (const { kind, args, text, signature } of actions) {
    const signed = await signedIn(async () => {
      const { sent } = await g.buyerAct(kind, args, keyOf({ wif: g.goldenWif() }));
      assert.equal(sent.signature, signature, kind);
    });
    assert.deepEqual(signed, [text], kind);
  }
});

test('a key that is slow, and one that refuses: what is sent waits for the signature, and nothing is sent without one', async () => {
  const key = keyOf({ wif: g.goldenWif() });
  const slow = keyOf({ wif: g.goldenWif() }, { signMessage: async (text) => { await new Promise((r) => { setTimeout(r, 30); }); return key.signMessage(text); } });
  const refuses = keyOf({ wif: g.goldenWif() }, { signMessage: async () => { throw new Error('it is locked'); } });
  for (const { kind, args, signature } of actions) {
    assert.equal((await g.buyerAct(kind, args, slow)).sent.signature, signature, kind);
    let sent = null;
    const ended = await g.buyerAct(kind, args, refuses, (o) => { sent = o; }).then((r) => r.answer.message, (e) => e.message);
    assert.deepEqual([ended, sent], ['it is locked', null], kind);
  }
});

test('openDataset sends no request without a signature', async () => {
  const { kind, args } = actions.find((a) => a.kind === 'data-open');
  for (const [answer, why] of [[undefined, /undefined/], [null, /null/], ['', /base64/], [{ signature: 'x' }, /object/], ['sig', /base64|bytes/]]) {
    let sent = null;
    await assert.rejects(g.buyerAct(kind, args, keyOf({ wif: 'made-up' }, { signMessage: async () => answer }), (o) => { sent = o; }), (e) => e.code === 'NOT_A_SIGNATURE' && why.test(e.message), String(answer));
    assert.equal(sent, null);
  }
});

test('a request for API access is signed by the key', async () => {
  const sdk = require('@junction41/sovagent-sdk/dist/index.js');
  const seller = g.readGoldens().access.request.sellerVerusId;
  const publicKey = secp256k1.getPublicKey(g.EPHEMERAL_KEY, true);
  let sent = null;
  const ended = await requestAndOpenAccess({
    agent: { client: { requestApiAccess: async (to, request) => { sent = { to, request }; throw new Error('that is all'); } } },
    keys: {}, key: keyOf({ wif: g.goldenWif() }), seller, apiUrl: 'https://api.junction41.io', signer: TESTNET_PLATFORM_SIGNER, services: [{ serviceType: 'api-endpoint' }],
    sdk: { ...sdk, generateEphemeralKeypair: () => ({ privateKey: g.EPHEMERAL_KEY, publicKey }), buildAccessRequest: () => assert.fail('the key signs it') },
  });
  const { buyerVerusId, sellerVerusId, ephemeralPubKey } = sent.request;
  assert.deepEqual([ended.message, sent.to, buyerVerusId, sellerVerusId, ephemeralPubKey], ['that is all', seller, g.GOLDEN_ADDRESS, seller, Buffer.from(publicKey).toString('hex')]);
  assert.equal(await verifyAccessRequest(sent.request, null), true);
});
