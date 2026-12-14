'use strict';
// Stage 1C Task 6: the seller verifies a contract request and accepts it, answers full, or refuses it (rev5 §6.4
// step 8), and keeps per-contract state that survives a restart.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSellerEngine } = require('../src/access-contract-seller');
const { createContractStore } = require('../src/access-contract-store');
const { createContractSigner } = require('../src/sign-broker');
const intake = require('../src/access-contract-intake');
const { unwrapSecret, generateSealKeys } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { decodeWrap, wrapHash, encodeSealPublicKey } = require('@junction41/sovagent-sdk/dist/contracts/wire.js');
const { deriveContractKey } = require('@junction41/sovagent-sdk/dist/contracts/keys.js');
const { buildContractFullText } = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
const { testKey } = require('./helpers/real-identity');
const { makeContractRequest, resign, sha256Hex, hex } = require('./helpers/contract-fixtures');

const SELLER = 'iL8d9bavSDDCMTm8UDY2NrkbWCo5DDvvvH';
const BUYER = 'iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km';
const OTHER_BUYER = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';
const PAY = 'RKZoTNUUFqWHRuiCaeQAgdWTBFHgnY7KGP';
const FEE = 'RFgbPkbeFADR2tMk6sAW9teTKtzTbWnTMT';
const TERMS_HASH = 'ab'.repeat(32);
const NOW = Math.floor(Date.now() / 1000);

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'accept-')); }
const plainKeystore = { isUnlocked: () => false };

async function world({ maxContracts = 2, listingOver = {} } = {}) {
  const sellerKey = testKey();
  const buyerKey = testKey();
  const intakeStore = intake.createIntakeStore(tmpDir(), { keystore: plainKeystore });
  const sellerIntake = await intake.currentIntake({ store: intakeStore, seller: SELLER, now: NOW });
  const store = createContractStore(tmpDir(), { keystore: plainKeystore });
  const records = new Map();
  const answers = [];
  const logs = [];
  const client = {
    getContract: async (id) => records.get(id),
    acceptContract: async (id, body) => { answers.push({ id, body }); return { id }; },
  };
  const engine = createSellerEngine({
    seller: SELLER, network: 'verustest', client, intakeStore, store,
    keyChecker: { checkIdentity: async (iaddr) => (iaddr === BUYER
      ? { ok: true, state: { primaryaddresses: [buyerKey.address], minimumsignatures: 1 } }
      : { ok: false, reason: 'chain_mismatch' }) },
    signer: createContractSigner({ wif: sellerKey.wif, network: 'verustest', seller: SELLER }),
    listing: async (id) => (id === 'svc-model-1' ? { termsHash: TERMS_HASH, terms: { capacity: { maxContracts, maxConcurrent: 2 } }, payAddresses: [PAY], sovguard: false, ...listingOver } : null),
    now: () => NOW, log: (l) => logs.push(l),
  });
  const request = async (over = {}) => {
    const req = await makeContractRequest({ buyer: BUYER, buyerKey, seller: SELLER, sellerIntakePub: sellerIntake.keypair.pub,
      termsHash: TERMS_HASH, pay: PAY, feePay: FEE, ts: NOW, ...over });
    records.set(req.record.id, req.record);
    return req;
  };
  return { sellerKey, buyerKey, sellerIntake, store, records, answers, logs, engine, request, client };
}

test('a good request is accepted: the accept wrap opens to the buyer\'s keys and both sides derive one K_contract', async () => {
  const w = await world();
  const req = await w.request();
  const r = await w.engine.onContractRequested(req.record.id);
  assert.deepEqual(r, { ok: true, action: 'accepted' });
  assert.equal(w.answers.length, 1);
  const { text, signature, sellerSigPk, acceptWrap } = w.answers[0].body;
  const p = text.split('|');
  assert.equal(p[0], 'J41-CONTRACT-ACCEPT');
  assert.equal(p[2], `Nonce:${req.nonce}`);
  assert.equal(p[3], `Ref:${req.record.ref}`);
  assert.equal(p[4], `SellerSig:${sha256Hex(Buffer.from(sellerSigPk, 'hex'))}`);
  assert.equal(p[5], `SWrap:${wrapHash(acceptWrap)}`);
  assert.equal(p[6], 'SG-ToSeller:off@0');
  assert.equal(verifyVerusMessage(text, w.sellerKey.address, signature), true);
  // The buyer opens the accept wrap with its per-contract keys and derives the same K_contract.
  const s = await unwrapSecret(decodeWrap(acceptWrap), req.buyerSeal, {
    jobRef: req.nonce, senderIAddr: SELLER, recipientIAddr: BUYER, recipientKeyId: req.buyerSeal.pub.keyId, purpose: 'contract-accept',
  });
  const kBuyer = deriveContractKey({ kGrant: req.kGrant, s, contractNonce: req.nonce, ref: req.record.ref });
  assert.equal(hex(w.store.key(req.nonce, 'kContract')), hex(kBuyer));
  assert.equal(hex(w.store.key(req.nonce, 'kGrant')), hex(req.kGrant));
  const rec = w.store.get(req.nonce);
  assert.equal(rec.state, 'accepted');
  assert.equal(rec.buyer, BUYER);
  assert.equal(rec.sellerSigPk, sellerSigPk);
});

test('a tampered or wrongly signed text is not accepted', async () => {
  const w = await world();
  const req = await w.request();
  w.records.set(req.record.id, resign(req, w.buyerKey, { price: '0.0002' }));
  assert.equal((await w.engine.onContractRequested(req.record.id)).reason, 'text_mismatch');
  w.records.set(req.record.id, { ...req.record, buyerText: `${req.record.buyerText} ` });
  assert.equal((await w.engine.onContractRequested(req.record.id)).reason, 'text_mismatch');
  w.records.set(req.record.id, resign(req, testKey(), {}));
  assert.equal((await w.engine.onContractRequested(req.record.id)).reason, 'bad_signature');
  const unknown = await w.request({ buyer: OTHER_BUYER });
  assert.equal((await w.engine.onContractRequested(unknown.record.id)).reason, 'chain_mismatch');
  assert.equal(w.answers.length, 0);
});

test('a SovGuard switch on, or an epoch whose key is gone, is not accepted', async () => {
  const w = await world();
  for (const over of [{ sgToSeller: true }, { sgToBuyer: true }, { sgEpoch: 7 }]) {
    const req = await w.request(over);
    assert.equal((await w.engine.onContractRequested(req.record.id)).reason, 'sovguard_or_epoch', JSON.stringify(over));
  }
  const sg = await world({ listingOver: { sovguard: true } });
  const req = await sg.request();
  assert.equal((await sg.engine.onContractRequested(req.record.id)).reason, 'sovguard_or_epoch');
  assert.equal(w.answers.length + sg.answers.length, 0);
});

test('a buyerKey whose keyId is not BuyerKey, another kind, other terms or another pay address is not accepted', async () => {
  const w = await world();
  const req = await w.request();
  const other = await generateSealKeys(new Uint8Array(crypto.randomBytes(32)), { fromIAddr: BUYER, toIAddr: SELLER, index: 0 });
  w.records.set(req.record.id, { ...req.record, buyerKey: encodeSealPublicKey(other.pub) });
  assert.equal((await w.engine.onContractRequested(req.record.id)).reason, 'buyer_key_mismatch');
  for (const [over, reason] of [[{ kind: 'data' }, 'kind_not_available'], [{ termsHash: 'cd'.repeat(32) }, 'terms_mismatch'], [{ pay: FEE }, 'pay_mismatch'], [{ listing: 'svc-other' }, 'no_listing']]) {
    const r = await w.request(over);
    assert.equal((await w.engine.onContractRequested(r.record.id)).reason, reason, JSON.stringify(over));
  }
  assert.equal(w.answers.length, 0);
});

test('a wrong-recipient intake wrap is not accepted, and the refusal is kept locally', async () => {
  const w = await world();
  const stranger = await generateSealKeys(new Uint8Array(crypto.randomBytes(32)), { fromIAddr: SELLER, toIAddr: SELLER, index: 0 });
  const req = await w.request({ wrapTo: stranger.pub });
  const r = await w.engine.onContractRequested(req.record.id);
  assert.equal(r.reason, 'intake_unopenable');
  assert.equal(w.answers.length, 0);
  assert.equal(w.store.get(req.nonce).state, 'refused');
  assert.equal(w.store.get(req.nonce).reason, 'intake_unopenable');
  assert.ok(w.logs.some((l) => l.includes('intake_unopenable') && l.includes(req.nonce.slice(0, 12))));
});

test('a bad carry is not accepted (C2): Pred another buyer\'s contract, or Carry:all from a pass', async () => {
  const w = await world({ maxContracts: 5 });
  const live = (nonce, over) => w.store.create(nonce, { role: 'seller', buyer: BUYER, listing: 'svc-model-1', mode: 'metered_term', currency: 'VRSCTEST', state: 'active', ...over });
  const others = crypto.randomBytes(32).toString('hex');
  live(others, { buyer: OTHER_BUYER });
  const pass = crypto.randomBytes(32).toString('hex');
  live(pass, { mode: 'pass' });
  const metered = crypto.randomBytes(32).toString('hex');
  live(metered);
  const ended = crypto.randomBytes(32).toString('hex');
  live(ended, { state: 'ended' });
  const elsewhere = crypto.randomBytes(32).toString('hex');
  live(elsewhere, { listing: 'svc-model-2' });
  for (const [over, reason] of [
    [{ pred: others, carry: '0' }, 'bad_carry'],
    [{ pred: pass, carry: 'all' }, 'bad_carry'],
    [{ pred: metered, carry: 'all', mode: 'pass' }, 'bad_carry'],
    [{ pred: metered, carry: 'all', currency: 'VRSC' }, 'bad_carry'],
    [{ pred: ended, carry: '0' }, 'bad_carry'],
    [{ pred: elsewhere, carry: '0' }, 'bad_carry'],
    [{ pred: null, carry: 'all' }, 'bad_carry'],
  ]) {
    const r = await w.request(over);
    assert.equal((await w.engine.onContractRequested(r.record.id)).reason, reason, JSON.stringify(over));
  }
  assert.equal(w.answers.length, 0);
  const ok = await w.request({ pred: metered, carry: 'all' });
  assert.deepEqual(await w.engine.onContractRequested(ok.record.id), { ok: true, action: 'accepted' });
  assert.equal(w.store.get(ok.nonce).pred, metered);
});

test('a full pool sends a signed full answer instead', async () => {
  const w = await world({ maxContracts: 1 });
  w.store.create(crypto.randomBytes(32).toString('hex'), { role: 'seller', buyer: OTHER_BUYER, listing: 'svc-model-1', mode: 'metered_term', currency: 'VRSCTEST', state: 'active' });
  const req = await w.request();
  assert.deepEqual(await w.engine.onContractRequested(req.record.id), { ok: true, action: 'full' });
  assert.equal(w.answers.length, 1);
  const { fullText, signature } = w.answers[0].body;
  assert.equal(fullText, buildContractFullText({ nonce: req.nonce, listing: 'svc-model-1', ts: NOW }));
  assert.equal(verifyVerusMessage(fullText, w.sellerKey.address, signature), true);
  assert.equal(Object.keys(w.answers[0].body).length, 2);
  assert.equal(w.store.get(req.nonce).state, 'full');
  // A renewal takes over its predecessor's slot (R10): it is accepted at a full pool.
  const live = [...w.store.list()].find((r) => r.state === 'active');
  w.store.update(live.nonce, (r) => { r.buyer = BUYER; });
  const renewal = await w.request({ pred: live.nonce });
  assert.deepEqual(await w.engine.onContractRequested(renewal.record.id), { ok: true, action: 'accepted' });
});

test('a request that is no longer requested, or for another seller, is left alone', async () => {
  const w = await world();
  const req = await w.request();
  w.records.set(req.record.id, { ...req.record, state: 'accepted' });
  assert.equal((await w.engine.onContractRequested(req.record.id)).reason, 'not_requested');
  const again = await w.request();
  assert.deepEqual(await w.engine.onContractRequested(again.record.id), { ok: true, action: 'accepted' });
  assert.equal((await w.engine.onContractRequested(again.record.id)).reason, 'already_answered', 'a repeated webhook does not answer twice');
  assert.equal(w.answers.length, 1);
  const elsewhere = await w.request();
  w.records.set(elsewhere.record.id, { ...elsewhere.record, seller: OTHER_BUYER });
  assert.equal((await w.engine.onContractRequested(elsewhere.record.id)).reason, 'not_ours');
  assert.equal(w.store.has(elsewhere.nonce), false);
});

test('an accept that fails to send keeps its keys, and the next webhook sends the same accept', async () => {
  const w = await world();
  const req = await w.request();
  const send = w.client.acceptContract;
  let fail = true;
  w.client.acceptContract = async (id, body) => { if (fail) { fail = false; throw new Error('ECONNRESET'); } return send(id, body); };
  assert.equal((await w.engine.onContractRequested(req.record.id)).reason, 'send_failed');
  assert.equal(w.store.get(req.nonce).state, 'accepting');
  const k = hex(w.store.key(req.nonce, 'kContract'));
  assert.deepEqual(await w.engine.onContractRequested(req.record.id), { ok: true, action: 'accepted' });
  assert.equal(w.answers.length, 1);
  assert.equal(w.answers[0].body.text, w.store.get(req.nonce).answer.text, 'the stored accept is the one sent');
  assert.equal(hex(w.store.key(req.nonce, 'kContract')), k);
  assert.equal(w.store.get(req.nonce).state, 'accepted');
});

test('the contract signer signs only accept and full texts for this seller', async () => {
  const key = testKey();
  const signer = createContractSigner({ wif: key.wif, network: 'verustest', seller: SELLER });
  const nonce = 'ab'.repeat(32);
  const full = buildContractFullText({ nonce, listing: 'svc-model-1', ts: NOW });
  assert.equal(verifyVerusMessage(full, key.address, await signer.signMessage(full)), true);
  for (const text of ['hello', `J41-CONTRACT|v:1|Nonce:${nonce}`, `${full}\n`, `J41-KEY-V2|intake|x`]) {
    await assert.rejects(signer.signMessage(text), (e) => e.code === 'CONTRACT_SIGN_REFUSED', text.slice(0, 30));
  }
});

test('the store survives a restart with the same windows, ceilings, totals and keys; a ceiling is written first', async () => {
  const dir = tmpDir();
  const store = createContractStore(dir, { keystore: plainKeystore, blockSize: 1024 });
  const nonce = 'cd'.repeat(32);
  store.create(nonce, { role: 'seller', buyer: BUYER, state: 'active' });
  store.setKey(nonce, 'kContract', new Uint8Array(32).fill(7));
  store.update(nonce, (r) => { r.windows[nonce] = { s2b: { max: 12, seen: [10, 11, 12] } }; r.ledger.creditedSats = '500000'; r.counters.calls = 3; });
  // Reserving within a block needs no write; crossing one writes the new ceiling at once (before the block is used).
  assert.equal(store.reserve(nonce, nonce, 's2b', 0), 1024);
  const onDisk = () => JSON.parse(fs.readFileSync(path.join(dir, 'contracts', `${nonce}.json`), 'utf8')).ceilings[nonce].s2b;
  assert.equal(onDisk(), 1024);
  assert.equal(store.reserve(nonce, nonce, 's2b', 1023), 1024);
  assert.equal(store.reserve(nonce, nonce, 's2b', 1024), 2048);
  assert.equal(onDisk(), 2048);
  assert.equal(store.reserve(nonce, nonce, 's2b', 5), 2048, 'a lower sequence never lowers the ceiling');
  assert.equal(onDisk(), 2048);
  assert.throws(() => store.create(nonce, { role: 'seller' }), (e) => e.code === 'CONTRACT_EXISTS');
  store.flush();
  const again = createContractStore(dir, { keystore: plainKeystore, blockSize: 1024 });
  const r = again.get(nonce);
  assert.deepEqual(r.windows[nonce], { s2b: { max: 12, seen: [10, 11, 12] } });
  assert.equal(r.ceilings[nonce].s2b, 2048);
  assert.equal(r.ledger.creditedSats, '500000');
  assert.equal(r.counters.calls, 3);
  assert.equal(hex(again.key(nonce, 'kContract')), '07'.repeat(32));
  assert.equal(JSON.stringify(r).includes('07'.repeat(32)), false, 'get() never returns key bytes');
});

test('the store flushes every 10 s and at stop, with its timer unref\'d', async () => {
  let fn = null;
  let every = null;
  let unrefd = false;
  const dir = tmpDir();
  const store = createContractStore(dir, { keystore: plainKeystore, setIntervalFn: (f, ms) => { fn = f; every = ms; return { unref() { unrefd = true; } }; }, clearIntervalFn: () => {} });
  store.start();
  assert.equal(every, 10_000);
  assert.equal(unrefd, true);
  const nonce = 'ef'.repeat(32);
  store.create(nonce, { role: 'seller', state: 'active' });
  store.update(nonce, (r) => { r.counters.calls = 1; });
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'contracts', `${nonce}.json`), 'utf8')).counters.calls;
  assert.equal(read(), undefined, 'an update waits for the flush');
  fn();
  assert.equal(read(), 1);
  store.update(nonce, (r) => { r.counters.calls = 2; });
  store.stop();
  assert.equal(read(), 2);
});
