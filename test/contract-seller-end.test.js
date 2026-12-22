'use strict';
// 2B final fix wave (I2, ruling 2026-12-15): the seller ends a contract it sold and can no longer serve — a data
// contract whose dataset is retired, dropped from its catalog or agent-config.json, or over the cap — with
// J41-CONTRACT-END By:seller, Reason:seller_revoked, signed by the seller identity. Junction41 refunds a pass pro rata
// (its unused time) and a metered contract its unspent balance. Once per contract: the intent is written before
// anything is sent, and a retry asks Junction41 first, so a restart or a lost answer never ends it twice.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-seller-end-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { world, SELLER, NOW, DATASET, plainKeystore } = require('./helpers/seller-world');
const { keyOf } = require('./helpers/key-of');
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
  const signer = createContractSigner({ key: keyOf({ wif: w.sellerKey.wif }), seller: SELLER });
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
  again.datasets.unservable.set(DATASET, 'dataset_undeclared');
  again.records.set(id, w.records.get(id));
  await again.engine.reconcile();
  assert.equal(again.ends.length, 1);
  assert.equal(again.ends[0].body.text, endText(nonce));
  assert.deepEqual([again.store.get(nonce).sellerEnd.why, again.store.get(nonce).sellerEnd.done, again.records.get(id).state], ['dataset_undeclared', true, 'ended']);
});

test('an open dispute holds the end (DISPUTE_OPEN): it stays pending and is sent once the dispute is found', async () => {
  const { w, id, nonce } = await sold({ state: 'paused' });
  w.datasets.unservable.set(DATASET, 'dataset_retired');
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

// 2B fix wave 2, minor (c): one dispatcher may hold both sides of a contract (its own buyer and seller). `contracts end`
// then ends what it bought; --sold ends what it sold.
test('minor (c): `contracts end --sold <id>` ends the sold side, also when this dispatcher bought the same contract', async () => {
  const { w, id, nonce } = await sold();
  const rt = { store: w.store, endSold: (cid) => w.engine.endSoldById(cid) };
  const bought = [];
  const fleet = { endContract: async (cid) => { bought.push(cid); return { contractId: cid, state: 'ended' }; } };
  const routes = ownerRoutes({ sellerRuntimes: () => new Map([['agent-s', rt]]), registry: {}, buylists: {}, approvals: {}, fleet, autoTopUp: {}, ruleSpend: {}, spend: {}, agentIds: () => [] });
  const api = startControlApi({}, {}, { port: 0, routes, harnessByToken: () => null });
  await new Promise((res) => api.server.once('listening', res));
  const port = api.server.address().port;
  try {
    const out = [];
    const io = { log: (l) => out.push(String(l)) };
    const opts = { port, token: api.token };
    await runContractsCommand('end', [id], {}, io, opts);
    assert.deepEqual([bought, w.ends.length], [[id], 0], 'without --sold: the side it bought');
    await assert.rejects(runContractsCommand('end', [], { sold: true }, io, opts), /contracts end --sold <contract-id>/);
    // As the owner types it: the command, its flag, and the running dispatcher's port and token.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-end-sold-'));
    const dir = path.join(home, '.j41', 'dispatcher');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'config.toml'), `[runtime]\ncontrol_api_port = ${port}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'control.token'), api.token, { mode: 0o600 });
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'contracts', 'end', '--sold', id],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: home, NODE_ENV: 'production' } });
    let said = '';
    child.stdout.on('data', (d) => { said += d; });
    child.stderr.on('data', (d) => { said += d; });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, said);
    assert.match(said, /ended by the seller \(seller_revoked\)/);
    assert.deepEqual(bought, [id], 'the side it bought is not asked');
    assert.equal(w.ends.length, 1);
    assert.deepEqual([w.ends[0].body.text, w.store.get(nonce).sellerEnd.why], [endText(nonce), 'owner']);
    // A contract it never sold: said, and the side it bought is left alone.
    await assert.rejects(runContractsCommand('end', ['c-unknown'], { sold: true }, io, opts), /404|unknown/i);
    assert.deepEqual(bought, [id]);
  } finally {
    await new Promise((res) => api.server.close(res));
  }
});

// ── 2B fix wave 2, minor (a): an end not yet made is asked about again before it is sent ──

/** A dataset end whose first try never reached Junction41: pending, tries 1. */
async function pendingEnd({ why = 'dataset_retired', by = why } = {}) {
  const at = await sold();
  const { w, nonce } = at;
  if (why !== 'owner') w.datasets.unservable.set(DATASET, why);
  w.endWith.hook = async () => { throw new Error('connect ECONNREFUSED'); };
  assert.deepEqual(await w.engine.endSold(nonce, by), { ok: false, reason: 'send_failed' });
  w.endWith.hook = null;
  assert.deepEqual([w.store.get(nonce).sellerEnd.why, w.store.get(nonce).sellerEnd.done], [by, false]);
  w.ends.length = 0;
  return at;
}

test('minor (a): a pending end whose dataset is served again is dropped, not sent; retired once more, it ends', async () => {
  for (const restart of [false, true]) {
    const { w, id, nonce } = await pendingEnd();
    w.datasets.unservable.delete(DATASET); // the owner put it back
    let on = w;
    if (restart) {
      w.store.flush();
      on = await world({ storeDir: w.dir, keys: { sellerKey: w.sellerKey, buyerKey: w.buyerKey } });
      on.records.set(id, w.records.get(id));
    }
    const r = await on.engine.reconcile();
    assert.equal(on.ends.length, 0, 'nothing sent');
    assert.equal(r.ended, 0);
    assert.equal(on.store.get(nonce).sellerEnd, undefined, 'the intent is gone');
    assert.equal(createContractStore(on.dir, { keystore: plainKeystore }).get(nonce).sellerEnd, undefined, 'on disk too');
    assert.equal(on.store.get(nonce).state, 'active');
    on.datasets.unservable.set(DATASET, 'dataset_retired');
    await on.engine.reconcile();
    assert.equal(on.ends.length, 1);
    assert.equal(on.store.get(nonce).state, 'ended');
  }
});

test('minor (a): while its files cannot be read a pending end waits; once they say retired it is sent', async () => {
  const { w, nonce } = await pendingEnd();
  w.datasets.unservable.set(DATASET, 'dataset_unavailable');
  await w.engine.reconcile();
  assert.equal(w.ends.length, 0);
  assert.deepEqual([w.store.get(nonce).sellerEnd.why, w.store.get(nonce).sellerEnd.done], ['dataset_retired', false], 'kept');
  w.datasets.unservable.set(DATASET, 'dataset_retired');
  await w.engine.reconcile();
  assert.equal(w.ends.length, 1);
});

test('minor (a): an end Junction41 already made is kept as made, whatever the dataset is now', async () => {
  const { w, id, nonce } = await pendingEnd();
  w.datasets.unservable.delete(DATASET);
  w.records.set(id, { ...w.records.get(id), state: 'ended' }); // the first try landed after all
  await w.engine.reconcile();
  assert.equal(w.ends.length, 0);
  assert.deepEqual([w.store.get(nonce).sellerEnd.done, w.store.get(nonce).state], [true, 'ended']);
});

test('minor (a): the owner\'s end is sent whatever the dataset: pending, over a pending dataset end, or asked while one is on its way', async () => {
  // Pending since the owner asked; the dataset was served all along.
  const a = await pendingEnd({ why: 'owner' });
  await a.w.engine.reconcile();
  assert.equal(a.w.ends.length, 1);
  // A dataset end is pending, then the owner asks, and that try fails too; the dataset is back: the owner's word stands.
  const b = await pendingEnd();
  b.w.datasets.unservable.delete(DATASET);
  b.w.endWith.hook = async () => { throw new Error('connect ECONNREFUSED'); };
  await assert.rejects(b.w.engine.endSoldById(b.id), { code: 'send_failed' });
  b.w.endWith.hook = null;
  b.w.ends.length = 0;
  assert.equal(b.w.store.get(b.nonce).sellerEnd.why, 'owner');
  await b.w.engine.reconcile();
  assert.equal(b.w.ends.length, 1);
  assert.equal(b.w.events.filter((e) => e.type === 'contract.seller_ended').at(-1).data.why, 'owner');
  // The owner asks while a dataset's end is on its way, and that send fails: it is the owner's from then on.
  const d = await sold();
  d.w.datasets.unservable.set(DATASET, 'dataset_retired');
  let fail = null;
  d.w.endWith.hook = () => new Promise((resolve, reject) => { fail = reject; });
  const first = d.w.engine.endSold(d.nonce, 'dataset_retired');
  while (!fail) await new Promise((r) => setImmediate(r));
  const asked = d.w.engine.endSoldById(d.id);
  fail(new Error('connect ECONNREFUSED'));
  assert.equal((await first).ok, false);
  await assert.rejects(asked, { code: 'send_failed' });
  d.w.endWith.hook = null;
  d.w.ends.length = 0;
  d.w.datasets.unservable.delete(DATASET);
  await d.w.engine.reconcile();
  assert.deepEqual([d.w.ends.length, d.w.store.get(d.nonce).sellerEnd.why], [1, 'owner']);
  // The sweep is asking Junction41 about a pending dataset end (which it would drop) as the owner asks for the end: at
  // each turn of that, the end is made once.
  for (let turns = 0; turns < 12; turns += 1) {
    const c = await pendingEnd();
    c.w.datasets.unservable.delete(DATASET);
    const sweep = c.w.engine.endSold(c.nonce, 'dataset_retired');
    for (let i = 0; i < turns; i += 1) await null;
    assert.deepEqual(await c.w.engine.endSoldById(c.id), { contractId: c.id, state: 'ended' }, `${turns} turns in`);
    await sweep;
    assert.equal(c.w.ends.length, 1, `${turns} turns in`);
  }
});
