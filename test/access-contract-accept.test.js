'use strict';
// Stage 1C Task 6: the seller verifies a contract request and accepts it, answers full, or refuses it (rev5 §6.4
// step 8), and keeps per-contract state that survives a restart.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { keyOf } = require('./helpers/key-of');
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

const { world, SELLER, BUYER, OTHER_BUYER, PAY, FEE, TERMS_HASH, NOW, tmpDir, plainKeystore, DATASET, DATA_LISTING } = require('./helpers/seller-world');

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
  assert.equal(w.store.key(req.nonce, 'kGrant'), null, 'K_grant is spent once K_contract exists (review 8)');
  const rec = w.store.get(req.nonce);
  assert.equal(rec.state, 'accepted');
  assert.equal(rec.buyer, BUYER);
  assert.equal(rec.sellerSigPk, sellerSigPk);
});

test('while the node that signs isn\'t ready no contract is answered, and the next reconcile answers it', async () => {
  let why = 'Your Verus node isn\'t ready: it catches up.';
  const w = await world({ whyNotNow: () => why });
  const { record } = await w.request();
  assert.deepEqual(await w.engine.onContractRequested(record.id), { ok: false, reason: why });
  assert.deepEqual([w.store.has(record.nonce), w.records.get(record.id).state], [false, 'requested']);
  why = null;
  await w.engine.reconcile();
  assert.equal(w.store.get(record.nonce).state, 'accepted');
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
  // 2B Task 3: data contracts open (their own tests below); compute and agent are still not sold by contract.
  for (const [over, reason] of [[{ kind: 'compute' }, 'kind_not_available'], [{ kind: 'agent' }, 'kind_not_available'], [{ termsHash: 'cd'.repeat(32) }, 'terms_mismatch'], [{ pay: FEE }, 'pay_mismatch'], [{ listing: 'svc-other' }, 'no_listing']]) {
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
  const signer = createContractSigner({ key: keyOf({ wif: key.wif }), seller: SELLER });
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

test('owner round: evidence is kept beside the record: never in get() or list(), its own 0600 file, read back, dropped with its file', () => {
  const dir = tmpDir();
  const store = createContractStore(dir, { keystore: plainKeystore });
  const nonce = 'aa'.repeat(32);
  store.create(nonce, { role: 'buyer', state: 'active' });
  assert.deepEqual(store.evidence(nonce), { packs: [], found: null });
  const pack = { frame: 'f', kf: '00', plaintext: 'cGFjaw==' };
  store.updateEvidence(nonce, (ev) => { ev.packs = [pack]; ev.found = { rule: 'price', packs: [pack] }; });
  assert.deepEqual(store.evidence(nonce), { packs: [pack], found: { rule: 'price', packs: [pack] } });
  store.evidence(nonce).packs.push({ frame: 'x' });
  assert.equal(store.evidence(nonce).packs.length, 1, 'a reader cannot change what is kept');
  assert.equal(JSON.stringify(store.get(nonce)).includes('cGFjaw=='), false, 'not in the record view');
  assert.equal(JSON.stringify(store.list()).includes('cGFjaw=='), false);
  const file = path.join(dir, 'contracts', `${nonce}.evidence.json`);
  assert.equal(fs.existsSync(file), false, 'an update waits for the flush');
  store.flush();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const again = createContractStore(dir, { keystore: plainKeystore });
  assert.deepEqual(again.evidence(nonce).packs, [pack]);
  assert.equal(again.get(nonce).state, 'active', 'the evidence file is not read as a contract');
  assert.equal(again.list().length, 1);
  again.dropEvidence(nonce);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(again.evidence(nonce), { packs: [], found: null });
  assert.deepEqual(createContractStore(dir, { keystore: plainKeystore }).evidence(nonce), { packs: [], found: null });
  assert.throws(() => again.evidence('bb'.repeat(32)), (e) => e.code === 'CONTRACT_UNKNOWN');
});

test('owner round: a record written before keeps its ledger receipts, as evidence, on load', () => {
  const dir = tmpDir();
  const nonce = 'cc'.repeat(32);
  const pack = { frame: 'f', kf: '00', plaintext: 'b2xk' };
  fs.mkdirSync(path.join(dir, 'contracts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'contracts', `${nonce}.json`), JSON.stringify({ nonce, role: 'buyer', state: 'active', keys: {}, windows: {}, ceilings: {}, ledger: { calls: 3, receipts: [pack] }, counters: {} }));
  const store = createContractStore(dir, { keystore: plainKeystore });
  assert.deepEqual(store.evidence(nonce).packs, [pack]);
  assert.equal(store.get(nonce).ledger.receipts, undefined);
  assert.equal(store.get(nonce).ledger.calls, 3);
  store.flush();
  const again = createContractStore(dir, { keystore: plainKeystore });
  assert.deepEqual(again.evidence(nonce).packs, [pack], 'written to its own file');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'contracts', `${nonce}.json`), 'utf8')).ledger.receipts, undefined);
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

const TX = (ch) => ch.repeat(64);

test('credit: on active and topup the seller credits the confirmed payments once, from its own record', async () => {
  const w = await world();
  const req = await w.request();
  await w.engine.onContractRequested(req.record.id);
  w.records.set(req.record.id, { ...req.record, state: 'active', credited: [{ txid: TX('a'), kind: 'initial', amount: '0.5' }] });
  assert.equal((await w.engine.onContractEvent('contract.active', req.record.id)).ok, true);
  let rec = w.store.get(req.nonce);
  assert.equal(rec.state, 'active');
  assert.equal(rec.ledger.creditedSats, '50000000');
  await w.engine.onContractEvent('contract.active', req.record.id);
  assert.equal(w.store.get(req.nonce).ledger.creditedSats, '50000000', 'a repeated event credits nothing twice');
  w.records.set(req.record.id, { ...w.records.get(req.record.id), credited: [{ txid: TX('a'), kind: 'initial', amount: '0.5' }, { txid: TX('b'), kind: 'topup', amount: '0.00000001' }] });
  await w.engine.onContractEvent('contract.topup', req.record.id);
  rec = w.store.get(req.nonce);
  assert.equal(rec.ledger.creditedSats, '50000001');
  assert.deepEqual(rec.ledger.creditedTxids, [TX('a'), TX('b')]);
  const onDisk = JSON.parse(fs.readFileSync(path.join(w.store.dir, 'contracts', `${req.nonce}.json`), 'utf8'));
  assert.equal(onDisk.ledger.creditedSats, '50000001', 'a credit is on disk at once');
});

test('credit: with its own node the seller credits only a txid its node confirms pays it (R3)', async () => {
  const asked = [];
  const w = await world({ txCheck: async (txid, want) => { asked.push([txid, want]); return txid === TX('a') ? true : txid === TX('c') ? false : undefined; } });
  const req = await w.request();
  await w.engine.onContractRequested(req.record.id);
  w.records.set(req.record.id, { ...req.record, state: 'active', credited: [{ txid: TX('a'), kind: 'initial', amount: '1' }, { txid: TX('c'), kind: 'topup', amount: '2' }, { txid: TX('d'), kind: 'topup', amount: '4' }] });
  await w.engine.onContractEvent('contract.topup', req.record.id);
  assert.equal(w.store.get(req.nonce).ledger.creditedSats, '100000000', 'a node that does not answer yes credits nothing');
  assert.deepEqual(asked[0], [TX('a'), { pay: PAY, amount: '1', currency: 'VRSCTEST' }]);
  assert.ok(w.logs.some((l) => l.includes(TX('c').slice(0, 12)) && l.includes('not confirmed')));
});

test('credit: a carried amount is credited when the predecessor settles (C2), once', async () => {
  const w = await world({ maxContracts: 5 });
  const first = await w.request({ mode: 'metered_term' });
  await w.engine.onContractRequested(first.record.id);
  w.records.set(first.record.id, { ...first.record, state: 'active', credited: [] });
  await w.engine.onContractEvent('contract.active', first.record.id);
  const renewal = await w.request({ pred: first.nonce, carry: 'all' });
  assert.equal((await w.engine.onContractRequested(renewal.record.id)).action, 'accepted');
  w.records.set(renewal.record.id, { ...renewal.record, state: 'active', carriedAmount: '0.3', credited: [] });
  const noCarry = await w.request({ pred: first.nonce, carry: '0' });
  await w.engine.onContractRequested(noCarry.record.id);
  w.records.set(noCarry.record.id, { ...noCarry.record, state: 'active', carriedAmount: '0.6', credited: [] });
  const second = await w.request();
  await w.engine.onContractRequested(second.record.id);
  w.records.set(second.record.id, { ...second.record, state: 'active', credited: [] });
  await w.engine.onContractEvent('contract.active', second.record.id);
  const otherRenewal = await w.request({ pred: second.nonce, carry: 'all' });
  await w.engine.onContractRequested(otherRenewal.record.id);
  w.records.set(otherRenewal.record.id, { ...otherRenewal.record, state: 'active', carriedAmount: '0.7', credited: [] });
  w.records.set(first.record.id, { ...first.record, state: 'ended', settledAt: '2026-12-14T00:00:00.000Z', credited: [] });
  await w.engine.onContractEvent('contract.settled', first.record.id);
  assert.equal(w.store.get(renewal.nonce).ledger.carriedSats, '30000000');
  assert.equal(w.store.get(noCarry.nonce).ledger.carriedSats, undefined, 'Carry:0 carries nothing');
  assert.equal(w.store.get(otherRenewal.nonce).ledger.carriedSats, undefined, 'another predecessor\'s renewal');
  assert.equal(w.store.get(first.nonce).state, 'ended');
  w.records.set(renewal.record.id, { ...w.records.get(renewal.record.id), carriedAmount: '0.4' });
  await w.engine.onContractEvent('contract.settled', first.record.id);
  assert.equal(w.store.get(renewal.nonce).ledger.carriedSats, '30000000', 'credited once');
});

test('state: an expired or ended contract frees its slot in the pool', async () => {
  const w = await world({ maxContracts: 1 });
  const a = await w.request();
  assert.equal((await w.engine.onContractRequested(a.record.id)).action, 'accepted');
  const b = await w.request();
  assert.equal((await w.engine.onContractRequested(b.record.id)).action, 'full');
  w.records.set(a.record.id, { ...a.record, state: 'expired_unpaid' });
  await w.engine.onContractEvent('contract.expired_unpaid', a.record.id);
  assert.equal(w.store.get(a.nonce).state, 'expired_unpaid');
  const c = await w.request();
  assert.equal((await w.engine.onContractRequested(c.record.id)).action, 'accepted');
  assert.equal((await w.engine.onContractEvent('contract.active', 'no-such-id')).ok, false);
  w.records.set(c.record.id, { ...c.record, seller: OTHER_BUYER, state: 'ended' });
  assert.equal((await w.engine.onContractEvent('contract.ended', c.record.id)).reason, 'not_ours');
  assert.equal(w.store.get(c.nonce).state, 'accepted', 'a record naming another seller changes nothing');
});

test('state: a request refused locally is never credited, whatever the record says', async () => {
  const w = await world();
  const stranger = await generateSealKeys(new Uint8Array(crypto.randomBytes(32)), { fromIAddr: SELLER, toIAddr: SELLER, index: 0 });
  const req = await w.request({ wrapTo: stranger.pub });
  assert.equal((await w.engine.onContractRequested(req.record.id)).reason, 'intake_unopenable');
  w.records.set(req.record.id, { ...req.record, state: 'active', credited: [{ txid: TX('a'), kind: 'initial', amount: '5' }] });
  assert.equal((await w.engine.onContractEvent('contract.active', req.record.id)).reason, 'unknown');
  assert.equal(w.store.get(req.nonce).state, 'refused');
  assert.equal(w.store.get(req.nonce).ledger.creditedSats, undefined);
});

// ── 2B Task 3: data contracts. The dataset must be one this agent declares (its agent-config.json `datasets`), and the
// contract's terms hash must be the published record's contractTermsHash, read from Junction41 (GET /v1/datasets/:seller/:id).
test('2B: a data contract on a dataset this agent declares, at the published record\'s terms, is accepted; the record keeps its dataset and terms', async () => {
  const w = await world();
  const req = await w.dataRequest();
  assert.deepEqual(await w.engine.onContractRequested(req.record.id), { ok: true, action: 'accepted' });
  assert.deepEqual(w.datasets.asked, [[SELLER, DATASET]], 'the published record was read for this seller and dataset');
  const rec = w.store.get(req.nonce);
  assert.deepEqual([rec.state, rec.kind, rec.datasetId, rec.listing], ['accepted', 'data', DATASET, DATA_LISTING]);
  assert.deepEqual(rec.terms, w.datasets.terms, 'calls are priced and limited by the record\'s terms');
  assert.equal(w.answers.length, 1);
});

test('2B final fix wave (I4): a data contract\'s pool is its dataset\'s; the datasets of one listing do not share slots, and a model pool is the listing\'s', async () => {
  const w = await world({ maxContracts: 1, dataTerms: { capacity: { maxContracts: 1, maxConcurrent: 1 } } });
  w.datasets.records.set(`${SELLER}/pears`, { ...w.datasets.records.get(`${SELLER}/${DATASET}`), datasetId: 'pears' });
  w.datasets.local.set('pears', { id: 'pears', file: 'pears.json', status: 'active' });
  const a = await w.dataRequest();
  assert.equal((await w.engine.onContractRequested(a.record.id)).action, 'accepted');
  // `pears` is on the same listing, with its own pool of one: `apples` holding its slot does not fill it.
  const p = await w.dataRequest({ dataset: 'pears' });
  assert.equal((await w.engine.onContractRequested(p.record.id)).action, 'accepted');
  // A second on `apples` finds its dataset full.
  const a2 = await w.dataRequest();
  assert.equal((await w.engine.onContractRequested(a2.record.id)).action, 'full');
  // A model contract on a listing is pooled on the listing (no dataset): the data contracts hold none of it.
  const m = await w.request();
  assert.equal((await w.engine.onContractRequested(m.record.id)).action, 'accepted');
  assert.equal((await w.engine.onContractRequested((await w.request()).record.id)).action, 'full');
});

test('2B final fix wave (I1): a data contract on a dataset over the 32 MB cap is refused dataset_too_large, and Junction41 is not asked', async () => {
  const w = await world();
  w.datasets.unservable.set(DATASET, 'dataset_too_large');
  const req = await w.dataRequest();
  assert.equal((await w.engine.onContractRequested(req.record.id)).reason, 'dataset_too_large');
  assert.equal(w.store.get(req.nonce).state, 'refused');
  // Declared but no longer as this seller serves it (dropped from its published catalog): never sold.
  w.datasets.unservable.set(DATASET, 'dataset_undeclared');
  const other = await w.dataRequest();
  assert.equal((await w.engine.onContractRequested(other.record.id)).reason, 'dataset_unknown');
  assert.deepEqual(w.datasets.asked, []);
  assert.equal(w.answers.length, 0);
});

test('2B: a data contract on a dataset this agent does not declare (or has retired) is refused, and Junction41 is not asked', async () => {
  const w = await world();
  w.datasets.records.set(`${SELLER}/pears`, { ...w.datasets.records.get(`${SELLER}/${DATASET}`), datasetId: 'pears' });
  const unknown = await w.dataRequest({ dataset: 'pears' });
  assert.equal((await w.engine.onContractRequested(unknown.record.id)).reason, 'dataset_unknown');
  assert.equal(w.store.get(unknown.nonce).state, 'refused');
  const none = await w.dataRequest({ dataset: null });
  assert.equal((await w.engine.onContractRequested(none.record.id)).reason, 'dataset_unknown', 'a data contract with no dataset');
  w.datasets.local.set(DATASET, { id: DATASET, file: 'apples.json', status: 'retired' });
  const retired = await w.dataRequest();
  assert.equal((await w.engine.onContractRequested(retired.record.id)).reason, 'dataset_unknown');
  assert.deepEqual(w.datasets.asked, []);
  assert.equal(w.answers.length, 0);
});

test('a dataset priced only as a whole is contracted in that price\'s currency', async () => {
  const w = await world();
  const key = `${SELLER}/${DATASET}`;
  w.datasets.records.set(key, { ...w.datasets.records.get(key), pricing: null, wholePrice: { currency: 'VRSCTEST', amount: '0.5' } });
  const other = await w.dataRequest({ currency: 'VRSC' });
  assert.equal((await w.engine.onContractRequested(other.record.id)).reason, 'currency_mismatch');
  const req = await w.dataRequest();
  await w.engine.onContractRequested(req.record.id);
  assert.equal(w.answers.length, 1, w.logs.join('\n'));
  // A record with no price at all says no currency: refused.
  w.datasets.records.set(key, { ...w.datasets.records.get(key), wholePrice: null });
  const none = await w.dataRequest();
  assert.equal((await w.engine.onContractRequested(none.record.id)).reason, 'currency_mismatch');
});

test('2B: a data contract whose terms are not the published record\'s is refused; so is one in another currency, or a record not this dataset\'s', async () => {
  const w = await world();
  const other = await w.dataRequest({ termsHash: 'cd'.repeat(32) });
  assert.equal((await w.engine.onContractRequested(other.record.id)).reason, 'terms_mismatch');
  // The record's own hash must be the hash of its terms: a record that disagrees with itself offers nothing.
  const key = `${SELLER}/${DATASET}`;
  const good = w.datasets.records.get(key);
  w.datasets.records.set(key, { ...good, contractTerms: { ...good.contractTerms, unitPrice: '0.0002' } });
  const tampered = await w.dataRequest();
  assert.equal((await w.engine.onContractRequested(tampered.record.id)).reason, 'terms_mismatch');
  w.datasets.records.set(key, { ...good, contractTerms: null, contractTermsHash: null });
  const noTerms = await w.dataRequest();
  assert.equal((await w.engine.onContractRequested(noTerms.record.id)).reason, 'terms_mismatch');
  w.datasets.records.set(key, good);
  const currency = await w.dataRequest({ currency: 'VRSC' });
  assert.equal((await w.engine.onContractRequested(currency.record.id)).reason, 'currency_mismatch');
  w.datasets.lookup = async () => ({ ...good, seller: OTHER_BUYER });
  const elsewhere = await w.dataRequest();
  assert.equal((await w.engine.onContractRequested(elsewhere.record.id)).reason, 'dataset_not_for_sale');
  w.datasets.lookup = async () => ({ ...good, datasetId: 'pears' });
  const renamed = await w.dataRequest();
  assert.equal((await w.engine.onContractRequested(renamed.record.id)).reason, 'dataset_not_for_sale');
  w.datasets.lookup = null;
  w.datasets.records.delete(key);
  const gone = await w.dataRequest();
  assert.equal((await w.engine.onContractRequested(gone.record.id)).reason, 'dataset_not_for_sale', 'Junction41 no longer sells it (404)');
  assert.equal(w.answers.length, 0);
});

test('2B: when Junction41 cannot be read the data contract is not accepted, nothing is kept, and the next webhook tries again', async () => {
  const w = await world();
  w.datasets.lookup = async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { statusCode: 503 }); };
  const req = await w.dataRequest();
  assert.equal((await w.engine.onContractRequested(req.record.id)).reason, 'dataset_lookup_failed');
  assert.equal(w.store.has(req.nonce), false, 'fail closed, not refused for good');
  assert.equal(w.answers.length, 0);
  w.datasets.lookup = null;
  assert.deepEqual(await w.engine.onContractRequested(req.record.id), { ok: true, action: 'accepted' });
});

test('2B: a data renewal is for the same dataset: a predecessor on another dataset, or a model one, is a bad carry', async () => {
  const w = await world({ maxContracts: 5 });
  const live = (nonce, over) => w.store.create(nonce, { role: 'seller', buyer: BUYER, listing: DATA_LISTING, kind: 'data', datasetId: DATASET, mode: 'metered_term', currency: 'VRSCTEST', state: 'active', ...over });
  const pears = crypto.randomBytes(32).toString('hex');
  live(pears, { datasetId: 'pears' });
  const model = crypto.randomBytes(32).toString('hex');
  live(model, { kind: 'model', datasetId: undefined });
  const same = crypto.randomBytes(32).toString('hex');
  live(same);
  for (const pred of [pears, model]) {
    const r = await w.dataRequest({ pred, carry: '0' });
    assert.equal((await w.engine.onContractRequested(r.record.id)).reason, 'bad_carry', pred);
  }
  const ok = await w.dataRequest({ pred: same, carry: '0' });
  assert.deepEqual(await w.engine.onContractRequested(ok.record.id), { ok: true, action: 'accepted' });
});
