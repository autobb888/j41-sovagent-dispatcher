'use strict';
/**
 * A started dispatcher with a sovagent that sells API access (the real `start`, test/helpers/dispatcher-harness.js): what it
 * writes and signs for that sovagent goes through its key handle.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { secp256k1 } = require('@noble/curves/secp256k1');
const { runStart } = require('./helpers/dispatcher-harness');
const { identityOfTx, realIdentityData, testKey, utxosFor } = require('./helpers/real-identity');
const { keyOf } = require('./helpers/key-of');
const g = require('./helpers/signing-goldens');
const { openAccessEnvelope, signAccessRequest } = require('@junction41/sovagent-sdk/dist/crypto/envelope.js');
const { VDXF_KEYS, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { canonicalBytes } = require('@junction41/sovagent-sdk/dist/crypto/canonical.js');

const SELLER = { id: 'model-1', identity: 'golden.agentplatform@', iAddress: 'iKMJPS92zhgrS5Zia5CigCFcRdDxFjqJCY', address: g.GOLDEN_ADDRESS, chainStatus: 'active', platformStatus: 'active' };
const LIVE = 'https://proxy.example.com';

/** What nobody waits for has happened then. The harness stands in for the clock, so no timer would end. */
const later = async () => { for (let i = 0; i < 20; i += 1) await new Promise((done) => { setImmediate(done); }); };

/** `status`: what the sovagent's identity says of its sales. `config`: what else its agent-config.json has. */
async function started(t, responses = {}, { status = null, config = {} } = {}) {
  const sent = [];
  const key = { address: g.GOLDEN_ADDRESS };
  const says = { [VDXF_KEYS.agent.profileWebsite]: [makeSubDD(VDXF_KEYS.agent.profileWebsite, 'https://gone.trycloudflare.com')], ...(status && { [VDXF_KEYS.agent.status]: [makeSubDD(VDXF_KEYS.agent.status, status)] }) };
  const chain = realIdentityData(says, key, { name: 'golden' });
  const r = await runStart({
    agents: [{ ...SELLER, wif: g.goldenWif(), files: { 'keys.json': { ...SELLER, wif: g.goldenWif(), network: 'verustest', kind: 'model' }, 'agent-config.json': { kind: 'model', publicUrl: LIVE, apiEndpointUrl: 'http://127.0.0.1:8080/v1', ...config } } }],
    argv: ['--webhook-url', LIVE],
    sdk: {
      responses: {
        getAgentServices: () => ({ data: [{ id: 's-1', name: 'duskseek', serviceType: 'api-endpoint', status: 'active', endpointUrl: 'http://127.0.0.1:8080/v1', modelPricing: [{ model: 'duskseek', inputTokenRate: 1e-6, outputTokenRate: 2e-6 }] }] }),
        getIdentityRaw: () => ({ data: chain }),
        getUtxos: () => utxosFor(key),
        broadcast: ([hex]) => { sent.push(hex); return { txid: 'ab'.repeat(32) }; },
        ...responses,
      },
    },
  });
  t.after(() => r.teardown());
  assert.deepEqual([r.startError, r.exits], [null, []], r.output.slice(-20).join('\n'));
  assert.equal(r.timedOut, false, r.output.slice(-20).join('\n'));
  return { ...r, sent };
}

test('start puts the live public address on the sovagent\'s identity, signed by its key handle', async (t) => {
  const r = await started(t);
  assert.equal(r.sent.length, 1, r.output.join('\n'));
  const text = Buffer.from(identityOfTx(r.sent[0]).contentmultimap[VDXF_KEYS.agent.profileWebsite][0], 'hex').toString('utf8');
  assert.match(text, /https:\/\/proxy\.example\.com/);
});

test('API access works from both ends through the door: asked, minted and opened, with the buyer\'s one-time key only', async (t) => {
  const { by: { friend: { key: buyer }, stranger: { key: other } }, getIdentityKeys } = people();
  const r = await started(t, { getIdentityKeys });
  const { onAccessRequest } = r.sideEffects.find((s) => s.call === 'startWebhookServer').args[3];

  const once = secp256k1.utils.randomPrivateKey();
  const request = await buyer.requestAccess({ sellerVerusId: SELLER.iAddress, ephPub: Buffer.from(secp256k1.getPublicKey(once, true)) });
  const envelope = await onAccessRequest(JSON.parse(JSON.stringify(request)));
  assert.equal(JSON.stringify(envelope).includes(g.goldenWif()), false);
  const open = (key, sellerVerusId = SELLER.iAddress) => openAccessEnvelope(JSON.parse(JSON.stringify(envelope)), Buffer.from(key), request.nonce, { client: { getIdentityKeys: async (id) => getIdentityKeys([id]) }, sellerVerusId, network: 'verustest' });
  const payload = await open(once);
  assert.deepEqual([payload.models, payload.endpointUrl.startsWith(LIVE), payload.apiKey.length > 20], [['duskseek'], true, true]);
  await assert.rejects(open(secp256k1.utils.randomPrivateKey()), 'another one-time key opens nothing');
  await assert.rejects(open(once, buyer.iAddress), 'it is the seller who signed it');
  await assert.rejects(onAccessRequest({ ...request, nonce: 'ab'.repeat(16) }), /signature verification failed/, 'a request that the buyer didn\'t sign gets none');
  const said = async () => { await later(); return r.logged(`Minted key for ${other.iAddress}`); };
  const wrong = await other.requestAccess({ sellerVerusId: SELLER.iAddress, ephPub: Buffer.concat([Buffer.from([2]), Buffer.alloc(32, 0xff)]) });
  await assert.rejects(onAccessRequest(wrong));
  assert.equal(await said(), false, 'nothing can be sealed to a key that is none, and the log doesn\'t say that it was');
  await onAccessRequest(await other.requestAccess({ sellerVerusId: SELLER.iAddress, ephPub: Buffer.from(secp256k1.getPublicKey(once, true)) }));
  assert.equal(await said(), true);
});

test('who got a key stands in the log with what Junction41 notes about them, and only somebody whose signature is right is asked about', async (t) => {
  const BUYER = I.friend;
  const asked = [];
  const p = people();
  const buyer = p.by.friend.key;
  const r = await started(t, {
    getIdentityKeys: p.getIdentityKeys,
    getWarnings: ([accounts]) => { asked.push(accounts); return [{ account: BUYER, warning: [{ kind: 'stopped', times: 1, last: '2026-12-20T00:00:00.000Z', text: 'Stopped by Junction41' }] }]; },
  });
  const { onAccessRequest } = r.sideEffects.find((s) => s.call === 'startWebhookServer').args[3];
  const once = secp256k1.utils.randomPrivateKey();
  const ask = () => buyer.requestAccess({ sellerVerusId: SELLER.iAddress, ephPub: Buffer.from(secp256k1.getPublicKey(once, true)) });
  await assert.rejects(onAccessRequest({ ...await ask(), nonce: 'ab'.repeat(16) }), /signature verification failed/);
  assert.deepEqual(asked, []);
  await onAccessRequest(await ask());
  await later();
  assert.deepEqual(asked, [[BUYER]]);
  const minted = r.said().filter((l) => l.includes('[Discovery] Minted key'));
  assert.equal(minted.length, 1);
  assert.match(minted[0], new RegExp(`Minted key for ${BUYER}  \\[!\\] Warning: Stopped by Junction41 → model-1`));
});

const I = { friend: 'iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km', shared: 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x', stranger: 'iK7a5JNJnbeuYWVHCDRpJosj3irGJ5Qa8c' };
/** Buyers with their VerusIDs. Junction41 knows the keys of an identity, and nothing of an address alone. */
function people() {
  const by = Object.fromEntries(Object.entries(I).map(([name, id]) => [name, { id, key: keyOf({ wif: testKey().wif, id: name, iAddress: id }) }]));
  const keys = { [SELLER.iAddress]: { primaryAddresses: [g.GOLDEN_ADDRESS] }, 'friend.agentplatform@': { iaddress: I.friend, primaryAddresses: [by.friend.key.address] } };
  for (const { id, key } of Object.values(by)) keys[id] = { primaryAddresses: [key.address] };
  keys[I.shared].minimumSignatures = 2; // one of its keys alone doesn't speak for it
  const asked = [];
  const getIdentityKeys = ([id]) => {
    asked.push(id);
    if (!keys[id]) throw Object.assign(new Error('Identity not found'), { code: 'NOT_FOUND', statusCode: 404 });
    if (keys[id].isDown) throw Object.assign(new Error('fetch failed'), { code: 'HTTP_ERROR', statusCode: 503 });
    return { iaddress: id, minimumSignatures: 1, ...keys[id] };
  };
  const ephPub = Buffer.from(secp256k1.getPublicKey(secp256k1.utils.randomPrivateKey(), true));
  /** As a dispatcher asked until 3.1: in the name of the address that signs, of which Junction41 doesn't say whose it is. */
  const byAddress = (name) => signAccessRequest({ address: by[name].key.address, signMessage: by[name].key.signMessage }, SELLER.iAddress, ephPub);
  /** As it asks now: in the name of its VerusID. */
  const now = (name) => by[name].key.requestAccess({ sellerVerusId: SELLER.iAddress, ephPub });
  /** As others may ask: in the name of the VerusID. */
  async function byName(name, signer = name) {
    const now = Date.now();
    const envelope = {
      version: 1, cryptoSuite: 'verus-signmessage-v1', action: 'request-access', buyer: { iaddress: by[name].id, name: `${name}@` }, seller: { iaddress: SELLER.iAddress, name: 'golden.agentplatform@' },
      payload: { ephemeralPubKey: ephPub.toString('hex') }, nonce: require('node:crypto').randomBytes(16).toString('hex'), issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 60_000).toISOString(),
    };
    return { envelope, signatures: [await by[signer].key.signMessage(canonicalBytes(envelope).toString('utf8'))] };
  }
  return { by, keys, asked, getIdentityKeys, byAddress, byName, now };
}
const doorOf = (r) => r.sideEffects.find((s) => s.call === 'startWebhookServer').args[3].onAccessRequest;
const keysOf = (r) => path.join(r.home, '.j41', 'dispatcher', 'agents', SELLER.id, 'api-keys.json');
const isMinted = (r) => fs.existsSync(keysOf(r));

test('API access where the seller picks who can order: only those whom they picked get a key, whichever way they ask', async (t) => {
  const p = people();
  const r = await started(t, { getIdentityKeys: p.getIdentityKeys }, { status: 'invite', config: { buyerAllowlist: ['friend.agentplatform@', I.shared] } });
  const ask = doorOf(r);
  for (const request of [await p.byAddress('stranger'), await p.now('stranger'), await p.byName('stranger'), await p.byAddress('shared')]) {
    await assert.rejects(ask(request), (e) => e.code === 'ACCESS_NOT_INVITED' && /^The seller picks who can use this, and hasn't picked you yet\./.test(e.message));
  }
  await assert.rejects(ask(await p.byName('friend', 'stranger')), /signature verification failed/, 'a name that somebody else signed for says nothing about who is picked');
  assert.equal(isMinted(r), false);
  const asks = [await p.now('friend'), await p.byName('friend'), await p.byAddress('friend')];
  for (const request of asks) assert.equal(typeof (await ask(request)).ciphertext, 'string');
  const { keys } = JSON.parse(fs.readFileSync(keysOf(r), 'utf8'));
  assert.deepEqual(keys.map((k) => k.buyerVerusId), [I.friend, I.friend, p.by.friend.key.address], 'made out to whom a hire names, where they ask by it');
});

test('API access where the seller picks: who can\'t be told now gets no key, and is asked to come again', async (t) => {
  const p = people();
  const answers = { getIdentityKeys: p.getIdentityKeys };
  const r = await started(t, answers, { status: 'invite', config: { buyerAllowlist: [I.friend] } });
  p.keys[I.friend].isDown = true;
  for (const request of [await p.byAddress('friend'), await p.now('friend')]) await assert.rejects(doorOf(r)(request), { code: 'ACCESS_CHECK_LATER' });
  assert.equal(isMinted(r), false);
});

test('API access while nobody can say whether the seller picks: no key, and it is asked to come again, as a hire waits then', async (t) => {
  const p = people();
  const answers = { getIdentityKeys: p.getIdentityKeys };
  const r = await started(t, answers, { status: 'an odd word' });
  await assert.rejects(doorOf(r)(await p.byAddress('friend')), { code: 'ACCESS_CHECK_LATER' }, 'its status is a word that means nothing');
  assert.equal(isMinted(r), false);

  let isDown = false;
  const open = realIdentityData({}, { address: g.GOLDEN_ADDRESS }, { name: 'golden' });
  const later = await started(t, { ...answers, getIdentityRaw: () => { if (isDown) throw new Error('fetch failed'); return { data: open }; } });
  isDown = true;
  await assert.rejects(doorOf(later)(await p.byAddress('friend')), { code: 'ACCESS_CHECK_LATER' });
  assert.equal(isMinted(later), false);
  isDown = false;
  assert.equal(typeof (await doorOf(later)(await p.byAddress('friend'))).ciphertext, 'string');
});

test('API access where the seller is open: nobody\'s keys are asked for beyond those of the buyer, and everybody gets a key', async (t) => {
  for (const status of [null, 'active']) {
    const p = people();
    const r = await started(t, { getIdentityKeys: p.getIdentityKeys }, { status, config: { buyerAllowlist: [I.friend] } });
    const before = p.asked.length;
    for (const request of [await p.byAddress('stranger'), await p.now('stranger')]) assert.equal(typeof (await doorOf(r)(request)).ciphertext, 'string');
    assert.deepEqual(p.asked.slice(before), [I.stranger], `${status}: an address is its own key`);
  }
});
