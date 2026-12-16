'use strict';
// The 1B+1C review's seller-engine findings: an accept is never stored without its keys (3), the engine reconciles
// with Junction41 instead of trusting every webhook to arrive (7), keys do not outlive their contract (8), and one
// payment is credited once however many events race (10).
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const path = require('node:path');

const { createContractStore } = require('../src/access-contract-store');
const { world, plainKeystore } = require('./helpers/seller-world');

const TX1 = 'aa'.repeat(32);
const TX2 = 'bb'.repeat(32);
const onDisk = (w, nonce) => JSON.parse(fs.readFileSync(path.join(w.dir, 'contracts', `${nonce}.json`), 'utf8'));
const set = (w, req, over) => w.records.set(req.record.id, { ...w.records.get(req.record.id), ...over });

test('review 3: an accept that cannot be written leaves nothing behind, and the retry accepts with its keys', async () => {
  const w = await world();
  const req = await w.request();
  const folder = path.join(w.dir, 'contracts');
  fs.mkdirSync(folder, { recursive: true });
  fs.chmodSync(folder, 0o500);
  try {
    await w.engine.onContractRequested(req.record.id).catch(() => null);
  } finally {
    fs.chmodSync(folder, 0o700);
  }
  assert.equal(w.answers.length, 0, 'nothing was sent');
  assert.equal(w.store.has(req.nonce), false, 'no record without its keys');
  assert.deepEqual(await w.engine.onContractRequested(req.record.id), { ok: true, action: 'accepted' });
  const fresh = createContractStore(w.dir, { keystore: plainKeystore });
  assert.ok(fresh.key(req.nonce, 'kContract'), 'the keys are on disk with the record');
  assert.ok(fresh.key(req.nonce, 'sellerSigSk'));
});

test('review 8: K_grant is not kept, and the keys are erased once the contract is settled or expired unpaid', async () => {
  const w = await world();
  const a = await w.request();
  await w.engine.onContractRequested(a.record.id);
  assert.equal(w.store.key(a.nonce, 'kGrant'), null);
  assert.ok(w.store.key(a.nonce, 'kContract'));
  set(w, a, { state: 'ended' });
  await w.engine.onContractEvent('contract.ended', a.record.id);
  assert.ok(w.store.key(a.nonce, 'kContract'), 'an ended contract keeps its keys until it settles (final checkpoint)');
  set(w, a, { settledAt: '2026-12-14T00:00:00.000Z' });
  await w.engine.onContractEvent('contract.settled', a.record.id);
  assert.equal(w.store.key(a.nonce, 'kContract'), null);
  assert.equal(w.store.key(a.nonce, 'sellerSigSk'), null);
  assert.deepEqual(onDisk(w, a.nonce).keys, {});

  const b = await w.request();
  await w.engine.onContractRequested(b.record.id);
  set(w, b, { state: 'expired_unpaid' });
  await w.engine.onContractEvent('contract.expired_unpaid', b.record.id);
  assert.deepEqual(onDisk(w, b.nonce).keys, {});
});

test('review 10: two events crediting one payment at once credit it once', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const w = await world({ txCheck: async () => { await gate; return true; } });
  const a = await w.request();
  await w.engine.onContractRequested(a.record.id);
  set(w, a, { state: 'active', credited: [{ txid: TX1, kind: 'initial', amount: '5' }] });
  const p1 = w.engine.onContractEvent('contract.active', a.record.id);
  const p2 = w.engine.onContractEvent('contract.topup', a.record.id);
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
  release();
  await Promise.all([p1, p2]);
  const rec = w.store.get(a.nonce);
  assert.equal('unconfirmed' in rec, false);
  assert.equal(rec.ledger.creditedSats, '500000000');
  assert.deepEqual(rec.ledger.creditedTxids, [TX1]);
});

test('review 7: reconcile mirrors a missed activation and credits it, and answers a request missed while down', async () => {
  const w = await world();
  const a = await w.request();
  await w.engine.onContractRequested(a.record.id);
  set(w, a, { state: 'active', credited: [{ txid: TX2, kind: 'initial', amount: '6' }] });
  const b = await w.request(); // its webhook never arrived
  await w.engine.reconcile();
  assert.equal(w.store.get(a.nonce).state, 'active');
  assert.equal(w.store.get(a.nonce).ledger.creditedSats, '600000000');
  assert.equal(w.store.get(b.nonce).state, 'accepted');
  assert.equal(w.answers.length, 2);
  await w.engine.reconcile();
  assert.equal(w.answers.length, 2, 'a second pass answers nothing twice');
  assert.equal(w.store.get(a.nonce).ledger.creditedSats, '600000000');
});

test('review 7: reconcile frees the slot of a contract whose end was missed, and resends an accept that failed to send', async () => {
  const w = await world({ maxContracts: 1 });
  const a = await w.request();
  await w.engine.onContractRequested(a.record.id);
  set(w, a, { state: 'ended', settledAt: '2026-12-14T00:00:00.000Z' });
  await w.engine.reconcile();
  assert.equal(w.store.get(a.nonce).state, 'ended');
  assert.deepEqual(onDisk(w, a.nonce).keys, {}, 'a settlement seen by reconcile erases the keys too');

  const accept = w.client.acceptContract;
  w.client.acceptContract = async () => { throw new Error('Junction41 is down'); };
  const b = await w.request();
  const r = await w.engine.onContractRequested(b.record.id);
  assert.equal(r.ok, false);
  assert.equal(w.store.get(b.nonce).state, 'accepting');
  w.client.acceptContract = accept;
  await w.engine.reconcile();
  assert.equal(w.store.get(b.nonce).state, 'accepted');
  assert.equal(w.answers.at(-1).id, b.record.id);
});

test('review 7: reconcile stops reading a contract once it is settled or dead', async () => {
  const w = await world({ maxContracts: 5 });
  const a = await w.request();
  await w.engine.onContractRequested(a.record.id);
  set(w, a, { state: 'ended', settledAt: '2026-12-14T00:00:00.000Z' });
  const b = await w.request();
  await w.engine.onContractRequested(b.record.id);
  set(w, b, { state: 'expired_unpaid' });
  await w.engine.reconcile();
  const reads = [];
  const get = w.client.getContract;
  w.client.getContract = async (id) => { reads.push(id); return get(id); };
  await w.engine.reconcile();
  assert.deepEqual(reads, [], 'nothing open is left to read');
});

test('review 7: reconcile credits a payment confirmed before an end the seller missed', async () => {
  const w = await world();
  const a = await w.request();
  await w.engine.onContractRequested(a.record.id);
  set(w, a, { state: 'ended', credited: [{ txid: TX1, kind: 'initial', amount: '2' }] });
  await w.engine.reconcile();
  assert.equal(w.store.get(a.nonce).ledger.creditedSats, '200000000');
});

test('review 7: an accept that keeps failing to send is retried once per reconcile', async () => {
  const w = await world();
  let tries = 0;
  w.client.acceptContract = async () => { tries += 1; throw new Error('Junction41 is down'); };
  const a = await w.request();
  await w.engine.onContractRequested(a.record.id);
  assert.equal(tries, 1);
  await w.engine.reconcile();
  assert.equal(tries, 2, 'one resend, not one per list it appears in');
});
