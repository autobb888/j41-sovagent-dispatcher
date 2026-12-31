'use strict';
// Stage 1C Task 9: the buyer's resumable request, accept check and payment, against a real seller engine.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// Sandbox HOME before spend-policy loads: it resolves its paths from os.homedir() at require time.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-buyer-test-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { keyOf } = require('./helpers/key-of');
const SP = require('../src/spend-policy');
const { createBuyerEngine } = require('../src/access-contract-buyer');
const { createContractStore } = require('../src/access-contract-store');
const { createBuyerContractSigner } = require('../src/sign-broker');
const { world, SELLER, BUYER, PAY, FEE, TERMS_HASH, NOW, tmpDir, plainKeystore } = require('./helpers/seller-world');
const { testKey } = require('./helpers/real-identity');
const { buildContractText, buildContractAcceptText, contractRef } = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { decodeSealPublicKey, encodeWrap, wrapHash } = require('@junction41/sovagent-sdk/dist/contracts/wire.js');
const { wrapSecret, generateSealKeys } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');

const hex = (u8) => Buffer.from(u8).toString('hex');
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sats = (v) => { const [i, f = ''] = String(v).split('.'); return BigInt(i) * 100000000n + BigInt((f + '00000000').slice(0, 8)); };
const amt = (s) => { const i = s / 100000000n; const f = s % 100000000n; return f === 0n ? `${i}` : `${i}.${f.toString().padStart(8, '0').replace(/0+$/, '')}`; };
const feeOf = (price) => amt((sats(price) * 5n + 50n) / 100n);
const err = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });
const { buyerWorld, activeWorld, ask, BINDING } = require('./helpers/buyer-world');

const outcomes = (t) => t.bus.filter((e) => e.type === 'contract.outcome').map((e) => e.data.outcome);
const allowed = (nonce, address = PAY) => SP.contractRecipientAllowed(SP.loadFinancialAllowlist(), nonce, address);

test.beforeEach(() => SP._resetDispatcherRateLimit(false));

test('a request reaches active: one payment of price plus fee to Pay and FeePay, reported as the initial payment', async () => {
  const t = await buyerWorld();
  const { localId } = ask(t);
  assert.match(localId, /^[0-9a-f]{64}$/);
  assert.equal(await t.engine.whenDone(localId), 'active');
  assert.equal(t.sends.length, 1);
  assert.deepEqual(t.sends[0], [{ address: PAY, amount: 1 }, { address: FEE, amount: 0.05 }]);
  assert.equal(t.reports.length, 1);
  assert.equal(t.reports[0].body.kind, 'initial');
  assert.match(t.reports[0].body.txid, /^[0-9a-f]{64}$/);
  assert.deepEqual(outcomes(t), ['active']);
  assert.ok(t.bus.some((e) => e.type === 'contract.accepted' && e.data.localId === localId), 'the accept is re-emitted');
  assert.ok(t.bus.some((e) => e.type === 'contract.active'), 'activation is re-emitted');
  const [rec] = t.engine.listContracts();
  assert.equal(rec.nonce, localId);
  assert.equal(rec.outcome, 'active');
  assert.equal(rec.keys, undefined, 'listContracts never shows keys');
  assert.ok(t.store.key(localId, 'kContract'), 'K_contract is held');
  assert.equal(t.store.key(localId, 'kGrant'), null, 'K_grant is spent once K_contract exists');
  assert.equal(SP.loadSendHistory().perJob[`contract:${localId}`].length, 1, 'the send counts against contract:<nonce>');
});

test('the text the buyer signs is the one it built itself: a server text one byte off is never signed or sent', async () => {
  const t = await buyerWorld({ server: { tamperText: (s) => s.replace(/\|Ts:([0-9]+)$/, (m, d) => `|Ts:${Number(d) + 1}`) } });
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), 'binding_mismatch');
  assert.equal(t.signed.length, 0);
  assert.equal(t.posts.length, 0);
});

test('a failed check of the seller intake key → keycheck_failed, and no request', async () => {
  const t = await buyerWorld({ intake: { ok: false, reason: 'bad_signature' } });
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), 'keycheck_failed');
  assert.equal(t.textCalls.length, 0);
  assert.equal(t.signed.length, 0);
  assert.equal(t.posts.length, 0);
  assert.equal(allowed(localId), false);
});

for (const [name, opts] of [
  ['Pay', { server: { pay: SELLER } }], // the seller's as well, but not the one that was approved
  ['termsHash in the text', { server: { termsHash: 'cd'.repeat(32) } }],
  ['termsHash in the catalog', { svc: { termsHash: 'cd'.repeat(32) } }],
]) {
  test(`a changed ${name} between approval and text → binding_mismatch, nothing signed`, async () => {
    const t = await buyerWorld(opts);
    const { localId } = ask(t);
    assert.equal(await t.engine.whenDone(localId), 'binding_mismatch');
    assert.equal(t.signed.length, 0);
    assert.equal(t.posts.length, 0);
    assert.equal(t.sends.length, 0);
    if (!opts.svc) assert.equal(t.engine.listContracts()[0].outcomeReason, 'pay_or_terms', 'refused on the binding itself');
  });
}

test('Junction41 names a thief\'s address from the start, or another one for its fee: nothing is signed or paid, whatever was approved', async () => {
  const THIEF = 'RQ2bHbfnQBztrUEHC2ZY3s6bbBeBsTnFVZ';
  // Not `binding_mismatch`: the seller's terms are as they were, and the owner isn't asked to approve them again.
  for (const [server, binding, reason] of [[{ pay: THIEF }, { payAddress: THIEF }, 'pay_address'], [{ pay: THIEF }, {}, 'pay_address'], [{ feePay: THIEF }, {}, 'fee_address']]) {
    const t = await buyerWorld({ server });
    const { localId } = ask(t, { binding: { termsHash: TERMS_HASH, payAddress: PAY, ...binding } });
    assert.equal(await t.engine.whenDone(localId), 'wrong_address');
    assert.deepEqual([t.engine.listContracts()[0].outcomeReason, t.signed.length, t.posts.length, t.sends.length], [reason, 0, 0, 0]);
  }
});

test('without a binding, the pay address must be the seller\'s own on chain', async () => {
  const good = await buyerWorld();
  const a = ask(good, { binding: undefined });
  assert.equal(await good.engine.whenDone(a.localId), 'active', 'the seller\'s primary address is its own');
  const bad = await buyerWorld({ server: { pay: 'RQ2bHbfnQBztrUEHC2ZY3s6bbBeBsTnFVZ' } });
  const b = ask(bad, { binding: undefined });
  assert.equal(await bad.engine.whenDone(b.localId), 'wrong_address');
  assert.equal(bad.signed.length, 0);
});

test('no contract has Junction41\'s SovGuard, so an account that asks for it on its VerusID makes none: nothing is signed or paid', async () => {
  const asks = await buyerWorld({ engine: { asksForSovguard: async () => true } });
  const { localId } = ask(asks);
  assert.equal(await asks.engine.whenDone(localId), 'sovguard_v2_unavailable');
  assert.deepEqual([asks.engine.listContracts()[0].outcomeReason, asks.textCalls.length + asks.signed.length + asks.posts.length + asks.sends.length], ['account', 0]);
  const not = await buyerWorld({ engine: { asksForSovguard: async () => false } });
  assert.equal(await not.engine.whenDone(ask(not).localId), 'active');
});

test('a compute kind, a model request on a data listing, a SovGuard switch and another seller\'s listing are refused before anything is signed (I8)', async () => {
  for (const [opts, over, outcome] of [
    // 2B Task 4: data contracts open (contract-data-query.test.js); compute still waits, and a model request is never
    // made on a dataset listing.
    [{ svc: { serviceType: 'gpu-rental' } }, {}, 'kind_not_available'],
    [{ svc: { serviceType: 'dataset' } }, {}, 'kind_not_available'],
    [{ svc: { sovguard: true } }, {}, 'sovguard_v2_unavailable'],
    [{}, { sovguard: true }, 'sovguard_v2_unavailable'],
    // Junction41 takes the seller from the listing: a listing that is not the named seller's is refused.
    [{ svc: { verusId: 'iSecondSeLLerxxxxxxxxxxxxxxxxxxxxx' } }, {}, 'binding_mismatch'],
    [{ svc: { verusId: undefined } }, {}, 'binding_mismatch'],
  ]) {
    const t = await buyerWorld(opts);
    const { localId } = ask(t, over);
    assert.equal(await t.engine.whenDone(localId), outcome);
    assert.equal(t.textCalls.length + t.signed.length + t.posts.length, 0, outcome);
  }
});

/** Forged accepts, one per check of step 8 (I2): each is refused and nothing is paid. */
async function forged(make) {
  const other = testKey();
  const t = await buyerWorld({ tamper: (v) => make(v, other, t) });
  const { localId } = ask(t);
  const outcome = await t.engine.whenDone(localId);
  return { t, outcome, localId };
}
const reparse = (text) => {
  const m = /^J41-CONTRACT-ACCEPT\|v:1\|Nonce:([0-9a-f]{64})\|Ref:([0-9a-f]{64})\|SellerSig:([0-9a-f]{64})\|SWrap:([0-9a-f]{64})\|SG-ToSeller:(on|off)@([0-9]+)\|Ts:([0-9]+)$/.exec(text);
  return { nonce: m[1], ref: m[2], sellerSig: m[3], swrap: m[4], sgToSeller: m[5] === 'on', sgEpoch: Number(m[6]), ts: Number(m[7]) };
};
const resignAccept = (v, t, over) => {
  const text = buildContractAcceptText({ ...reparse(v.sellerText), ...over });
  return { ...v, sellerText: text, sellerSignature: signMessage(t.w.sellerKey.wif, text, 'verustest') };
};

for (const [check, make] of [
  ['the seller\'s VerusID signature', (v, other) => ({ ...v, sellerSignature: signMessage(other.wif, v.sellerText, 'verustest') })],
  ['Ref = contractRef(own text)', (v, other, t) => resignAccept(v, t, { ref: 'ee'.repeat(32) })],
  ['sha256(sellerSigPk) = SellerSig', (v) => ({ ...v, sellerSigPk: 'ff'.repeat(32) })],
  ['wrapHash(acceptWrap) = SWrap', (v, other, t) => resignAccept(v, t, { swrap: 'dd'.repeat(32) })],
  ['SG-ToSeller', (v, other, t) => resignAccept(v, t, { sgToSeller: true })],
  ['the nonce', (v, other, t) => resignAccept(v, t, { nonce: '99'.repeat(32) })],
]) {
  test(`a forged accept fails ${check} → seller_refused, and no payment`, async () => {
    const { t, outcome, localId } = await forged(make);
    assert.equal(outcome, 'seller_refused');
    assert.equal(t.sends.length, 0);
    assert.equal(t.reports.length, 0);
    assert.equal(allowed(localId), false, 'the allowlist entry goes with the contract');
  });
}

test('an accept wrap the buyer cannot open (a wrap to another key, SWrap matching it) → seller_refused, no payment', async () => {
  const stranger = await generateSealKeys(new Uint8Array(crypto.randomBytes(32)), { fromIAddr: BUYER, toIAddr: SELLER, index: 0 });
  const wrap = encodeWrap(await wrapSecret(new Uint8Array(crypto.randomBytes(32)), stranger.pub, {
    jobRef: '00'.repeat(32), senderIAddr: SELLER, recipientIAddr: BUYER, recipientKeyId: stranger.pub.keyId, purpose: 'contract-accept',
  }));
  const { t, outcome } = await forged((v, other, tt) => ({ ...resignAccept(v, tt, { swrap: wrapHash(wrap) }), acceptWrap: wrap }));
  assert.equal(outcome, 'seller_refused');
  assert.equal(t.sends.length, 0);
});

test('a gate refusal → gate_refused, no payment, nothing reported: the contract is left to expire unpaid', async () => {
  const t = await buyerWorld();
  SP.setFinancialSuspended(true);
  try {
    const { localId } = ask(t);
    assert.equal(await t.engine.whenDone(localId), 'gate_refused');
    assert.equal(t.sends.length, 0);
    assert.equal(t.reports.length, 0);
    const id = t.engine.listContracts()[0].id;
    assert.equal(t.w.records.get(id).state, 'accepted', 'left as it is');
    assert.equal(allowed(localId), false);
  } finally {
    SP.setFinancialSuspended(false);
  }
});

test('a budget below the first payment is refused before anything is signed', async () => {
  const t = await buyerWorld();
  const { localId } = ask(t, { budget: '1.04' });
  assert.equal(await t.engine.whenDone(localId), 'gate_refused');
  assert.equal(t.signed.length, 0);
});

test('a wallet that fails to send → gate_refused, and the send is never retried', async () => {
  const t = await buyerWorld({ walletFails: true });
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), 'gate_refused');
  assert.equal(t.reports.length, 0);
  assert.ok(t.engine.listContracts()[0].payIntent, 'the intent was recorded before the send');
});

test('the allowlist entry exists only while the contract is live, and covers no other contract to the same seller', async () => {
  let seen = null;
  const t = await buyerWorld({
    autoAccept: false,
    onPoll: async (tt, id) => {
      if (seen === null) {
        const nonce = tt.w.records.get(id).nonce;
        seen = { during: allowed(nonce), other: allowed('a1'.repeat(32)) };
        await tt.w.engine.onContractRequested(id);
      }
    },
  });
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), 'active');
  assert.deepEqual(seen, { during: true, other: false });
  assert.equal(allowed(localId), true, 'still live');
  assert.equal(allowed(localId, 'RQ2bHbfnQBztrUEHC2ZY3s6bbBeBsTnFVZ'), false, 'only the bound address');
  const id = t.engine.listContracts()[0].id;
  assert.deepEqual(await t.engine.onContractEvent('contract.settled', id), { ok: true });
  assert.equal(allowed(localId), false, 'removed at settlement');
  assert.ok(t.bus.some((e) => e.type === 'contract.settled' && e.data.contractId === id));
});

test('accept by webhook reaches active (no polling sleep ever returns)', async () => {
  const t = await buyerWorld({ autoAccept: false, sleep: () => new Promise(() => {}) });
  const { localId } = ask(t);
  for (let i = 0; i < 50 && !t.engine.listContracts()[0].id; i += 1) await new Promise((r) => setImmediate(r));
  const id = t.engine.listContracts()[0].id;
  assert.ok(id, 'posted');
  await t.w.engine.onContractRequested(id);
  assert.deepEqual(await t.engine.onContractEvent('contract.accepted', id), { ok: true });
  assert.equal(await t.engine.whenDone(localId), 'active');
  assert.equal(t.sends.length, 1);
});

test('accept by polling reaches active', async () => {
  const t = await buyerWorld({
    autoAccept: false,
    onPoll: async (tt, id) => { if (tt.polls === 3) await tt.w.engine.onContractRequested(id); },
  });
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), 'active');
  assert.ok(t.polls >= 3);
  assert.equal(t.sends.length, 1);
  const states = t.bus.filter((e) => e.type !== 'contract.outcome').map((e) => e.type);
  assert.deepEqual(states, ['contract.accepted', 'contract.active'], 'each state is re-emitted once, however often it is polled');
});

test('no accept within 15 minutes → seller_unavailable, nothing paid', async () => {
  const t = await buyerWorld({ autoAccept: false });
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), 'seller_unavailable');
  assert.ok(t.clock - NOW >= 15 * 60);
  assert.equal(t.sends.length, 0);
});

test('a seller that is full → seller_full', async () => {
  const t = await buyerWorld({
    autoAccept: false,
    onPoll: async (tt, id) => { tt.w.records.set(id, { ...tt.w.records.get(id), state: 'refused', refuseReason: 'seller_full' }); },
  });
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), 'seller_full');
});

test('restart during the wait: the process resumes from the store and reaches active', async () => {
  let posted = null;
  const t = await buyerWorld({ autoAccept: false, sleep: () => new Promise(() => {}) });
  const { localId } = ask(t);
  for (let i = 0; i < 50 && !posted; i += 1) {
    await new Promise((r) => setImmediate(r));
    posted = t.store.get(localId).id;
  }
  assert.ok(posted);
  // The process dies here; the seller accepts while it is down.
  await t.w.engine.onContractRequested(posted);
  const b = t.restart();
  b.start();
  assert.equal(await b.whenDone(localId), 'active');
  assert.equal(t.posts.length, 1, 'never posted twice');
  assert.equal(t.sends.length, 1);
});

test('restart between payment and report: no second payment, and the report lands', async () => {
  const t = await buyerWorld({ reportFails: 1, sleep: () => new Promise(() => {}) });
  const { localId } = ask(t);
  for (let i = 0; i < 200 && t.reports.length < 1; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(t.sends.length, 1);
  assert.equal(t.reports.length, 1, 'the first report failed');
  const b = t.restart();
  b.start();
  assert.equal(await b.whenDone(localId), 'active');
  assert.equal(t.sends.length, 1, 'no second payment');
  assert.equal(t.reports.length, 2, 'the report landed after the restart');
  assert.equal(t.reports[1].body.txid, t.reports[0].body.txid);
});

test('a re-run with the same localId sends no second payment, before or after a restart', async () => {
  const t = await buyerWorld();
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), 'active');
  assert.deepEqual(ask(t, { localId }), { localId });
  assert.equal(await t.engine.whenDone(localId), 'active');
  const b = t.restart();
  b.start();
  assert.deepEqual(ask(t, { localId }), { localId });
  assert.equal(await b.whenDone(localId), 'active');
  assert.equal(t.sends.length, 1);
  assert.equal(t.posts.length, 1);
});

test('review M1: a post that landed but whose answer was lost is found and kept, not re-signed and posted again', async () => {
  const t = await buyerWorld();
  t.losePostResponses = 1;
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), 'active');
  assert.equal(t.posts.length, 1, 'found, not posted again');
  assert.equal(t.sends.length, 1);
});

test('review M1: a restart after the post landed and before it was noted finds the contract; the signed text is the one posted', async () => {
  const t = await buyerWorld({ autoAccept: false });
  t.losePostResponses = 1;
  const { localId } = ask(t);
  // The engine is stopped while the lost answer is retried: as a crash leaves it, posting with no contract id.
  for (let i = 0; i < 50 && t.posts.length === 0; i += 1) await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 50 && !t.store.get(localId).posting; i += 1) await new Promise((r) => setImmediate(r));
  t.engine.stop();
  const posted = t.posts[0].text;
  const b = t.restart();
  b.start();
  for (const id of t.w.records.keys()) await t.w.engine.onContractRequested(id);
  assert.equal(await b.whenDone(localId), 'active');
  assert.equal(t.posts.length, 1);
  assert.equal(b.listContracts()[0].text, posted, 'the text the seller signed against');
});

test('review M1: a post that never reached Junction41 is signed afresh and posted again', async () => {
  const t = await buyerWorld();
  t.failPosts = 1;
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), 'active');
  assert.equal(t.posts.length, 2);
});

test('a payment intent with no txid after a restart is never sent again', async () => {
  const t = await buyerWorld({ sleep: () => new Promise(() => {}) });
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), 'active');
  // Rewind the record to "intent written, send result lost", as a crash inside the send leaves it.
  t.store.update(localId, (r) => { r.step = 'pay'; r.txid = null; r.outcome = null; });
  t.store.flush();
  const before = SP.loadSendHistory().perJob[`contract:${localId}`].length;
  const b = t.restart();
  b.start();
  assert.equal(await b.whenDone(localId), null, 'it waits for the owner');
  const r = b.listContracts()[0];
  assert.equal(r.step, 'pay_unknown');
  assert.equal(r.payUnknown.recorded, false, 'a send lost to a restart was never counted');
  assert.equal(t.sends.length, 1);
  // The owner finds it in the wallet: reported, and counted now, once.
  const txid = crypto.randomBytes(32).toString('hex');
  await b.settlePayment(localId, { txid });
  assert.equal(await b.whenDone(localId), 'active');
  assert.equal(SP.loadSendHistory().perJob[`contract:${localId}`].length, before + 1);
  assert.equal(t.sends.length, 1);
});

test('the gate\'s ceiling is the budget: earlier sends under the same contract count against it', async () => {
  const t = await buyerWorld();
  const localId = 'c3'.repeat(32);
  SP.recordSendOutcome({ kind: 'contract_topup', jobId: localId, toAddress: PAY, amount: 9, txid: null, now: Date.now() - 3_600_000 });
  ask(t, { localId });
  assert.equal(await t.engine.whenDone(localId), 'gate_refused');
  assert.match(t.engine.listContracts()[0].outcomeReason, /contract budget/);
  assert.equal(t.sends.length, 0);
});

test('after a restart, requestContract with an unfinished localId resumes that process', async () => {
  let posted = null;
  const t = await buyerWorld({ autoAccept: false, sleep: () => new Promise(() => {}) });
  const { localId } = ask(t);
  for (let i = 0; i < 50 && !posted; i += 1) {
    await new Promise((r) => setImmediate(r));
    posted = t.store.get(localId).id;
  }
  await t.w.engine.onContractRequested(posted);
  const b = t.restart();
  assert.deepEqual(ask(t, { localId }), { localId });
  assert.equal(await b.whenDone(localId), 'active');
  assert.equal(t.posts.length, 1);
  assert.equal(t.sends.length, 1);
});

test('the buyer signer signs only this buyer\'s model request with SovGuard off', async () => {
  const w = await world();
  const signer = createBuyerContractSigner({ key: keyOf({ wif: w.buyerKey.wif }), buyer: BUYER });
  const base = {
    nonce: 'ab'.repeat(32), buyer: BUYER, seller: SELLER, listing: 'svc-model-1', dataset: null, kind: 'model', mode: 'metered_term',
    term: 30, termsHash: TERMS_HASH, price: '1', currency: 'VRSCTEST', pay: PAY, fee: '0.05', feePay: FEE, buyerKey: '01'.repeat(32),
    buyerSig: '02'.repeat(32), relay: '03'.repeat(32), wrap: '04'.repeat(32), sgToBuyer: false, sgToSeller: false, sgEpoch: 0,
    pred: null, carry: '0', ts: NOW,
  };
  assert.match(await signer.signMessage(buildContractText(base)), /\S/);
  for (const over of [{ kind: 'data' }, { buyer: 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x' }, { sgToBuyer: true }, { sgToSeller: true }]) {
    await assert.rejects(signer.signMessage(buildContractText({ ...base, ...over })), /CONTRACT_SIGN_REFUSED|Only this buyer/, JSON.stringify(over));
  }
  const accept = buildContractAcceptText({ nonce: base.nonce, ref: '05'.repeat(32), sellerSig: '06'.repeat(32), swrap: '07'.repeat(32), sgToSeller: false, sgEpoch: 0, ts: NOW });
  await assert.rejects(signer.signMessage(accept), /CONTRACT_SIGN_REFUSED|Only this buyer/);
  await assert.rejects(signer.signMessage(`${buildContractText(base)}|x`), /CONTRACT_SIGN_REFUSED|Only this buyer/);
});

test('2B Task 4: the buyer signer signs a data request naming a well-formed dataset, and no other data or kind', async () => {
  const w = await world();
  const signer = createBuyerContractSigner({ key: keyOf({ wif: w.buyerKey.wif }), buyer: BUYER });
  const base = {
    nonce: 'ab'.repeat(32), buyer: BUYER, seller: SELLER, listing: 'svc-data-1', dataset: 'apples', kind: 'data', mode: 'metered_term',
    term: 30, termsHash: TERMS_HASH, price: '1', currency: 'VRSCTEST', pay: PAY, fee: '0.05', feePay: FEE, buyerKey: '01'.repeat(32),
    buyerSig: '02'.repeat(32), relay: '03'.repeat(32), wrap: '04'.repeat(32), sgToBuyer: false, sgToSeller: false, sgEpoch: 0,
    pred: null, carry: '0', ts: NOW,
  };
  for (const over of [{}, { dataset: 'weather-eu-hourly', mode: 'pass' }, { dataset: 'a'.repeat(48), mode: 'per_request', term: null }]) {
    assert.match(await signer.signMessage(buildContractText({ ...base, ...over })), /\S/, JSON.stringify(over));
  }
  // `Dataset:-` is the text's "no dataset": a data text never says it (a dataset named "-" is not bought either).
  for (const over of [{ dataset: null }, { dataset: '-' }, { dataset: 'Apples' }, { dataset: 'big_apples' }, { dataset: 'a'.repeat(49) },
    { kind: 'compute' }, { kind: 'agent' }, { buyer: 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x' }, { sgToBuyer: true }, { sgToSeller: true }]) {
    await assert.rejects(signer.signMessage(buildContractText({ ...base, ...over })), /CONTRACT_SIGN_REFUSED|Only this buyer/, JSON.stringify(over));
  }
  await assert.rejects(signer.signMessage(`${buildContractText(base)}|x`), /CONTRACT_SIGN_REFUSED|Only this buyer/);
});

test('1F: the buyer signer signs a dispute text, and nothing shaped like one that is not', async () => {
  const w = await world();
  const signer = createBuyerContractSigner({ key: keyOf({ wif: w.buyerKey.wif }), buyer: BUYER });
  const { buildContractDisputeText, buildContractDisputeAnswerText } = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
  const d = { nonce: 'ab'.repeat(32), basis: 'count', buyerUnits: 10, sellerUnits: 12, evidence: 'cd'.repeat(32), ts: NOW };
  assert.match(await signer.signMessage(buildContractDisputeText(d)), /\S/);
  assert.match(await signer.signMessage(buildContractDisputeText({ ...d, basis: 'proof' })), /\S/);
  await assert.rejects(signer.signMessage(`${buildContractDisputeText(d)}|x`), /CONTRACT_SIGN_REFUSED|Only this buyer/);
  await assert.rejects(signer.signMessage(buildContractDisputeText(d).replace('Basis:count', 'Basis:other')), /CONTRACT_SIGN_REFUSED|Only this buyer/);
  // Task 9: the measured review, of the exact shape.
  const { buildContractReviewText } = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
  const rv = { nonce: d.nonce, calls: 120, p50Ms: 512, p95Ms: 4096, errors: 2, timeouts: 1, rating: 0, ts: NOW };
  assert.match(await signer.signMessage(buildContractReviewText(rv)), /\S/);
  await assert.rejects(signer.signMessage(buildContractReviewText(rv).replace('Rating:0', 'Rating:6')), /CONTRACT_SIGN_REFUSED|Only this buyer/);
  await assert.rejects(signer.signMessage(`${buildContractReviewText(rv)}|x`), /CONTRACT_SIGN_REFUSED|Only this buyer/);
  // Owner round: the buyer's withdrawal of its dispute, of the exact shape.
  const { buildContractDisputeWithdrawText } = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
  const wd = buildContractDisputeWithdrawText({ nonce: d.nonce, ts: NOW });
  assert.match(await signer.signMessage(wd), /\S/);
  await assert.rejects(signer.signMessage(`${wd}|x`), /CONTRACT_SIGN_REFUSED|Only this buyer/);
  await assert.rejects(signer.signMessage(wd.replace('v:1', 'v:2')), /CONTRACT_SIGN_REFUSED|Only this buyer/);
  // The seller answers a dispute; the buyer's key never signs an answer.
  await assert.rejects(signer.signMessage(buildContractDisputeAnswerText({ nonce: d.nonce, answer: 'accept', ts: NOW })), /CONTRACT_SIGN_REFUSED|Only this buyer/);
});

test('requestContract answers before its process starts: the first step waits for the next turn of the event loop', async () => {
  const t = await buyerWorld();
  const reads = [];
  const get = t.client.getService;
  t.client.getService = async (...a) => { reads.push(a[0]); return get.apply(t.client, a); };
  const { localId } = ask(t);
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
  assert.equal(reads.length, 0, 'nothing ran in the asker\'s turn (its answer goes out first)');
  assert.equal(await t.engine.whenDone(localId), 'active', 'whenDone follows it from the start');
  assert.ok(reads.length >= 1);
});

test('pauseContract (the gateway\'s canary check) pauses through 1C\'s own path, for the canary reason only', async () => {
  const t = await activeWorld();
  await assert.rejects(t.engine.pauseContract(t.localId, 'divergence'), { code: 'bad_reason' });
  assert.equal(t.store.get(t.localId).paused, undefined);
  const out = await t.engine.pauseContract(t.localId, 'canary');
  assert.equal(out.paused.reason, 'canary');
  assert.equal(t.store.get(t.localId).state, 'paused');
  assert.ok(t.bus.some((e) => e.type === 'contract.paused' && e.data.reason === 'canary'));
  assert.equal(t.pauses.length, 1, 'the signed pause went to Junction41');
  await assert.rejects(t.engine.contractCall(t.localId, { path: '/v1/chat/completions', body: '{}' }), { code: 'contract_paused' });
});

/** Review I1: a send whose broadcast outcome is unknown (the SDK's broadcastAmbiguous): the money may have gone out. */
const ambiguous = (t, txid) => (outputs) => {
  t.sends.push(outputs);
  return Object.assign(new Error('broadcast timed out'), { broadcastAmbiguous: true, ...(txid ? { txid } : {}) });
};

test('review I1: a first payment whose broadcast outcome is unknown but names its txid goes on with that txid', async () => {
  const t = await buyerWorld();
  const txid = crypto.randomBytes(32).toString('hex');
  t.walletError = ambiguous(t, txid);
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), 'active');
  assert.equal(t.store.get(localId).txid, txid);
  assert.equal(t.sends.length, 1, 'never sent twice');
  assert.equal(SP.loadSendHistory().perJob[`contract:${localId}`].length, 1, 'the send counts against the budget');
});

test('review I1: a first payment that may have gone out with no txid waits for the owner, counted, not gate_refused', async () => {
  const t = await buyerWorld();
  t.walletError = ambiguous(t, null);
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), null, 'no outcome: the owner settles it');
  assert.equal(t.store.get(localId).step, 'pay_unknown');
  assert.equal(t.sends.length, 1, 'never sent twice');
  assert.equal(SP.loadSendHistory().perJob[`contract:${localId}`].length, 1, 'the possible send counts against the budget');
});

test('review I1: a wallet whose send returned no txid waits for the owner, counted, never sent again', async () => {
  const t = await buyerWorld();
  t.walletReturns = null;
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), null);
  assert.equal(t.store.get(localId).step, 'pay_unknown');
  assert.equal(t.sends.length, 1);
  assert.equal(SP.loadSendHistory().perJob[`contract:${localId}`].length, 1);
});

/** A first payment the wallet sent with no txid: the contract waits in pay_unknown for the owner. */
async function unknownFirstPayment() {
  const t = await buyerWorld();
  t.walletReturns = null;
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), null);
  return { t, localId };
}

test('owner settle: a first payment with no txid keeps its keys, says what to check, and tells the owner', async () => {
  const { t, localId } = await unknownFirstPayment();
  const r = t.store.get(localId);
  assert.equal(r.step, 'pay_unknown');
  assert.equal(r.payUnknown.to, r.pay);
  assert.equal(sats(r.payUnknown.amount), sats(r.price) + sats(r.fee), 'the whole outlay');
  assert.equal(r.payUnknown.recorded, true, 'already counted against the budget');
  assert.ok(t.store.key(localId, 'kContract'), 'keys kept: the money may have gone out');
  const ev = t.bus.filter((e) => e.type === 'contract.payment_unknown');
  assert.equal(ev.length, 1);
  assert.deepEqual({ localId: ev[0].data.localId, kind: ev[0].data.kind, amount: ev[0].data.amount }, { localId, kind: 'initial', amount: r.payUnknown.amount });
});

test('owner settle: the owner names the txid: reported with it, active, counted once, never sent again', async () => {
  const { t, localId } = await unknownFirstPayment();
  const txid = crypto.randomBytes(32).toString('hex');
  const out = await t.engine.settlePayment(localId, { txid });
  assert.deepEqual(out, { settled: 'sent', txid });
  assert.equal(await t.engine.whenDone(localId), 'active');
  assert.equal(t.reports.at(-1).body.txid, txid);
  assert.equal(t.reports.at(-1).body.kind, 'initial');
  assert.equal(t.sends.length, 1, 'never sent again');
  assert.equal(SP.loadSendHistory().perJob[`contract:${localId}`].length, 1, 'not counted twice');
  await assert.rejects(t.engine.settlePayment(localId, { txid }), { code: 'not_unknown' });
});

test('owner settle: the owner says it was not sent: expired_unpaid (payment_not_sent), keys erased', async () => {
  const { t, localId } = await unknownFirstPayment();
  assert.deepEqual(await t.engine.settlePayment(localId, { sent: false }), { settled: 'not_sent' });
  const r = t.store.get(localId);
  assert.equal(r.outcome, 'expired_unpaid');
  assert.equal(r.outcomeReason, 'payment_not_sent');
  assert.equal(t.store.key(localId, 'kContract'), null);
  assert.ok(t.bus.some((e) => e.type === 'contract.outcome' && e.data.localId === localId && e.data.outcome === 'expired_unpaid'));
});

test('owner settle: a txid Junction41 refuses goes back to the owner, and is not retried', async () => {
  const { t, localId } = await unknownFirstPayment();
  const wrong = crypto.randomBytes(32).toString('hex');
  t.refuseReport = (b) => (b.txid === wrong ? Object.assign(new Error('not a payment of this contract'), { statusCode: 400, code: 'CONTRACT_PAYMENT_MISMATCH' }) : null);
  await t.engine.settlePayment(localId, { txid: wrong });
  assert.equal(await t.engine.whenDone(localId), null);
  const r = t.store.get(localId);
  assert.equal(r.step, 'pay_unknown');
  assert.equal(r.txid, null);
  assert.equal(r.payUnknown.refused, 'CONTRACT_PAYMENT_MISMATCH');
  assert.equal(t.reports.filter((x) => x.body.txid === wrong).length, 1, 'tried once');
  assert.equal(t.bus.filter((e) => e.type === 'contract.payment_unknown').length, 2, 'the owner is told again');
  const right = crypto.randomBytes(32).toString('hex');
  await t.engine.settlePayment(localId, { txid: right });
  assert.equal(await t.engine.whenDone(localId), 'active');
});

test('owner settle: refuses what it cannot settle', async () => {
  const { t, localId } = await unknownFirstPayment();
  await assert.rejects(t.engine.settlePayment(localId, { txid: 'nothex' }), { code: 'bad_txid' });
  await assert.rejects(t.engine.settlePayment(localId, {}), { code: 'bad_choice' });
  await assert.rejects(t.engine.settlePayment(localId, { sent: true }), { code: 'bad_choice' });
  await assert.rejects(t.engine.settlePayment(localId, { txid: 'ab'.repeat(32), sent: false }), { code: 'bad_choice' });
  await assert.rejects(t.engine.settlePayment('ef'.repeat(32), { sent: false }), { code: 'unknown_contract' });
  assert.equal(t.store.get(localId).step, 'pay_unknown', 'nothing changed');
});
