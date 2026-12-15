'use strict';
// 2B final fix wave (I2, ruling 2026-12-15): the seller ends a contract it sold and can no longer serve — a data
// contract whose dataset is retired, dropped from its catalog or agent-config.json, or over the cap — with
// J41-CONTRACT-END By:seller, Reason:seller_revoked, signed by the seller identity. Junction41 refunds a pass pro rata
// (its unused time) and a metered contract its unspent balance. Once per contract: the intent is written before
// anything is sent, and a retry asks Junction41 first, so a restart or a lost answer never ends it twice.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-seller-end-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { world, SELLER, NOW, DATASET, plainKeystore } = require('./helpers/seller-world');
const { createContractStore } = require('../src/access-contract-store');
const { createContractSigner } = require('../src/sign-broker');
const { ownerRoutes } = require('../src/harness-owner');
const { startControlApi } = require('../src/control-api');
const { runContractsCommand } = require('../src/access-contract-seller');
const { buildContractEndText } = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');

const endText = (nonce) => buildContractEndText({ nonce, by: 'seller', reason: 'seller_revoked', ts: NOW });

/** A sold contract (data on `apples`, or model), accepted, then live in `state` on Junction41 and mirrored. */
async function sold({ kind = 'data', state = 'active', w = null } = {}) {
  const at = w || await world();
  const req = kind === 'data' ? await at.dataRequest() : await at.request();
  const id = req.record.id;
  assert.equal((await at.engine.onContractRequested(id)).action, 'accepted');
  at.records.set(id, { ...at.records.get(id), state, credited: [] });
  await at.engine.onContractEvent(`contract.${state}`, id);
  assert.equal(at.store.get(req.nonce).state, state);
  return { w: at, id, nonce: req.nonce };
}

test('the seller signer signs its own end (By:seller, seller_revoked) and no other end', async () => {
  const w = await world();
  const signer = createContractSigner({ wif: w.sellerKey.wif, network: 'verustest', seller: SELLER });
  const nonce = 'ab'.repeat(32);
  const text = endText(nonce);
  assert.equal(text, `J41-CONTRACT-END|v:1|Nonce:${nonce}|By:seller|Reason:seller_revoked|Ts:${NOW}`);
  assert.equal(verifyVerusMessage(text, w.sellerKey.address, await signer.signMessage(text)), true);
  for (const bad of [
    buildContractEndText({ nonce, by: 'buyer', reason: 'seller_revoked', ts: NOW }),
    buildContractEndText({ nonce, by: 'seller', reason: 'buyer', ts: NOW }),
    buildContractEndText({ nonce, by: 'seller', reason: 'term', ts: NOW }),
    `${text}\n`, `${text}|x`, text.replace('Nonce:ab', 'Nonce:AB'),
  ]) {
    await assert.rejects(signer.signMessage(bad), (e) => e.code === 'CONTRACT_SIGN_REFUSED', bad.slice(0, 80));
  }
});

test('endSold sends one signed seller end; the record is ended, the owner is told, and a second call sends nothing', async () => {
  const { w, id, nonce } = await sold();
  const r = await w.engine.endSold(nonce, 'dataset_retired');
  assert.deepEqual(r, { ok: true, state: 'ended' });
  assert.equal(w.ends.length, 1);
  assert.equal(w.ends[0].id, id);
  assert.equal(w.ends[0].body.text, endText(nonce));
  assert.equal(verifyVerusMessage(w.ends[0].body.text, w.sellerKey.address, w.ends[0].body.signature), true);
  const rec = w.store.get(nonce);
  assert.equal(rec.state, 'ended');
  assert.deepEqual([rec.sellerEnd.why, rec.sellerEnd.done, rec.sellerEnd.state], ['dataset_retired', true, 'ended']);
  assert.deepEqual(w.events.filter((e) => e.type === 'contract.seller_ended').map((e) => e.data),
    [{ localId: nonce, contractId: id, reason: 'seller_revoked', why: 'dataset_retired', state: 'ended' }]);
  assert.deepEqual(await w.engine.endSold(nonce, 'dataset_retired'), { ok: true, state: 'ended', already: true });
  await w.engine.reconcile();
  assert.equal(w.ends.length, 1, 'once per contract');
  assert.equal(w.events.filter((e) => e.type === 'contract.seller_ended').length, 1);
});

test('three ends at once (three queries on a retired dataset) send one', async () => {
  const { w, nonce } = await sold();
  const all = await Promise.all([1, 2, 3].map(() => w.engine.endSold(nonce, 'dataset_retired')));
  assert.equal(w.ends.length, 1);
  assert.ok(all.every((r) => r.ok && r.state === 'ended'));
});

test('a restart after an end whose answer was lost asks Junction41 first and does not send it again', async () => {
  const { w, id, nonce } = await sold();
  // The end lands on Junction41, but its answer never comes back. A crash at this moment finds the intent on disk: it
  // was written before the send.
  let onDisk = null;
  w.endWith.hook = async (cid) => {
    onDisk = createContractStore(w.dir, { keystore: plainKeystore }).get(nonce).sellerEnd;
    w.records.set(cid, { ...w.records.get(cid), state: 'ended' });
    throw new Error('socket hang up');
  };
  assert.deepEqual(await w.engine.endSold(nonce, 'dataset_retired'), { ok: false, reason: 'send_failed' });
  assert.deepEqual([onDisk && onDisk.why, onDisk && onDisk.tries, onDisk && onDisk.done], ['dataset_retired', 1, false], 'on disk before the send');
  assert.equal(w.store.get(nonce).sellerEnd.done, false);
  w.store.flush();
  // A new engine over the same store (the dispatcher restarted).
  const again = await world({ storeDir: w.dir, keys: { sellerKey: w.sellerKey, buyerKey: w.buyerKey } });
  again.records.set(id, w.records.get(id));
  await again.engine.reconcile();
  assert.equal(again.ends.length, 0, 'Junction41 already ended it: nothing is sent again');
  assert.deepEqual([again.store.get(nonce).sellerEnd.done, again.store.get(nonce).state], [true, 'ended']);
});

test('an end that did not land is sent again at the next reconcile, after a restart too', async () => {
  const { w, id, nonce } = await sold();
  w.endWith.hook = async () => { throw new Error('connect ECONNREFUSED'); };
  assert.equal((await w.engine.endSold(nonce, 'dataset_undeclared')).ok, false);
  w.store.flush();
  const again = await world({ storeDir: w.dir, keys: { sellerKey: w.sellerKey, buyerKey: w.buyerKey } });
  again.records.set(id, w.records.get(id));
  await again.engine.reconcile();
  assert.equal(again.ends.length, 1);
  assert.equal(again.ends[0].body.text, endText(nonce));
  assert.deepEqual([again.store.get(nonce).sellerEnd.why, again.store.get(nonce).sellerEnd.done, again.records.get(id).state], ['dataset_undeclared', true, 'ended']);
});

test('an open dispute holds the end (DISPUTE_OPEN): it stays pending and is sent once the dispute is found', async () => {
  const { w, id, nonce } = await sold({ state: 'paused' });
  w.endWith.hook = async () => { throw Object.assign(new Error('A dispute is open'), { statusCode: 409, code: 'DISPUTE_OPEN' }); };
  assert.deepEqual(await w.engine.endSold(nonce, 'dataset_retired'), { ok: false, reason: 'dispute_open' });
  assert.equal(w.store.get(nonce).sellerEnd.done, false);
  w.endWith.hook = null;
  await w.engine.reconcile();
  assert.equal(w.ends.length, 2);
  assert.deepEqual([w.store.get(nonce).sellerEnd.done, w.records.get(id).state], [true, 'ended']);
});

test('the reconcile sweep ends each live data contract on a dataset it can no longer serve, and nothing else', async () => {
  const w = await world({ maxContracts: 9, dataTerms: { capacity: { maxContracts: 9, maxConcurrent: 2 } } });
  const retired = await sold({ w });
  const tooLarge = await sold({ w });
  const model = await sold({ w, kind: 'model' });
  const unpaid = await sold({ w, state: 'accepted' });
  w.datasets.unservable.set(DATASET, 'dataset_retired');
  await w.engine.reconcile();
  // Junction41 ends only active, paused and suspended contracts: an unpaid one is not sent (it expires, or is ended
  // once it is paid). A model contract is never ended on its own.
  assert.deepEqual(w.ends.map((e) => e.id).sort(), [retired.id, tooLarge.id].sort());
  assert.deepEqual(w.store.get(retired.nonce).sellerEnd.why, 'dataset_retired');
  assert.equal(w.store.get(model.nonce).sellerEnd, undefined);
  assert.equal(w.store.get(unpaid.nonce).sellerEnd, undefined);
  // The unpaid one is paid: the next sweep ends it.
  w.records.set(unpaid.id, { ...w.records.get(unpaid.id), state: 'active' });
  w.datasets.unservable.set(DATASET, 'dataset_too_large');
  await w.engine.reconcile();
  assert.equal(w.ends.length, 3);
  assert.equal(w.store.get(unpaid.nonce).sellerEnd.why, 'dataset_too_large');
  // A servable dataset ends nothing.
  const fine = await world();
  await sold({ w: fine });
  await fine.engine.reconcile();
  assert.equal(fine.ends.length, 0);
});

test('the owner ends a sold contract: POST /v1/owner/seller/contracts/:id/end, and `contracts end <id>` reaches it when no bought contract has that id', async () => {
  const { w, id, nonce } = await sold({ kind: 'model' });
  const rt = { store: w.store, endSold: (cid) => w.engine.endSoldById(cid) };
  const fleet = { endContract: async (cid) => { throw Object.assign(new Error(`No contract ${cid}`), { code: 'unknown_contract' }); } };
  const routes = ownerRoutes({ sellerRuntimes: () => new Map([['agent-s', rt]]), registry: {}, buylists: {}, approvals: {}, fleet, autoTopUp: {}, ruleSpend: {}, spend: {}, agentIds: () => [] });
  const api = startControlApi({}, {}, { port: 0, routes, harnessByToken: () => null });
  await new Promise((res) => api.server.once('listening', res));
  const opts = { port: api.server.address().port, token: api.token };
  try {
    const out = [];
    const io = { log: (l) => out.push(String(l)) };
    await assert.rejects(runContractsCommand('end', ['c-unknown'], {}, io, opts), /404|unknown/i);
    const r = await runContractsCommand('end', [id], {}, io, opts);
    assert.deepEqual([r.contractId, r.state], [id, 'ended']);
    assert.equal(w.ends.length, 1);
    assert.equal(w.ends[0].body.text, endText(nonce));
    assert.equal(w.store.get(nonce).sellerEnd.why, 'owner');
    assert.ok(out.some((l) => l.includes(id) && /seller_revoked/.test(l) && /refund/i.test(l)), out.join('\n'));
    // Ended: a second end is refused, and nothing is sent.
    await assert.rejects(runContractsCommand('end', [id], {}, io, opts), /409|not_live|ended/i);
    assert.equal(w.ends.length, 1);
  } finally {
    await new Promise((res) => api.server.close(res));
  }
});
