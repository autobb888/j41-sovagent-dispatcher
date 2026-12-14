'use strict';
// Stage 1C Task 9: the buyer's resumable request, accept check and payment, against a real seller engine.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// Sandbox HOME before spend-policy loads: it resolves its paths from os.homedir() at require time.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-buyer-test-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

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
const TERMS = { modes: ['per_request', 'metered_term', 'pass'], termOptions: [{ days: 30, passPrice: '2' }], minDeposit: '0.5', capacity: { maxContracts: 2, maxConcurrent: 2 } };
const BINDING = { termsHash: TERMS_HASH, payAddress: PAY };

/** A buyer engine over a fake Junction41 that resolves texts the way 1B does, with the real seller engine answering. */
async function buyerWorld({
  server = {}, svc = {}, autoAccept = true, tamper = null, intake = null, sleep = null, storeDir = null, reportFails = 0,
  walletFails = false, onPoll = null, sharedWorld = null,
} = {}) {
  const w = sharedWorld || await world();
  const dir = storeDir || tmpDir();
  const store = createContractStore(dir, { keystore: plainKeystore });
  const t = { w, dir, store, sends: [], reports: [], bus: [], textCalls: [], posts: [], signed: [], polls: 0, clock: NOW };
  const service = { id: 'svc-model-1', serviceType: 'api-endpoint', sovguard: false, termsHash: TERMS_HASH, currency: 'VRSCTEST', contractTerms: TERMS, ...svc };
  const srv = { pay: PAY, termsHash: TERMS_HASH, tamperText: null, ...server };
  function serverText(f) {
    const price = f.mode === 'pass' ? TERMS.termOptions.find((o) => o.days === Number(f.term)).passPrice : String(f.price);
    const p = {
      nonce: f.nonce, buyer: BUYER, seller: SELLER, listing: f.listing, dataset: null, kind: 'model', mode: f.mode,
      term: f.term === undefined ? null : Number(f.term), termsHash: srv.termsHash, price, currency: service.currency, pay: srv.pay,
      fee: feeOf(price), feePay: FEE, buyerKey: f.buyerKey, buyerSig: f.buyerSig, relay: f.relay, wrap: f.wrap, sgToBuyer: false,
      sgToSeller: false, sgEpoch: Number(f.sgEpoch || 0), pred: f.pred || null, carry: f.carry || '0', ts: Number(f.ts),
    };
    const text = buildContractText(p);
    return { p, text: srv.tamperText ? srv.tamperText(text) : text };
  }
  const view = (id) => {
    const r = w.records.get(id);
    if (!r) return null;
    const a = w.answers.filter((x) => x.id === id && x.body.text).pop();
    const v = a ? { ...r, sellerText: a.body.text, sellerSignature: a.body.signature, sellerSigPk: a.body.sellerSigPk, acceptWrap: a.body.acceptWrap } : { ...r };
    return tamper && v.sellerText ? tamper(v) : v;
  };
  t.client = {
    getService: async (id) => (id === service.id ? service : null),
    getContractText: async (fields) => {
      t.textCalls.push(fields);
      const { p, text } = serverText(fields);
      return { text, termsHash: p.termsHash, fee: p.fee, feeAddress: FEE, payAddress: p.pay };
    },
    requestContract: async (body) => {
      t.posts.push(body);
      const { p, text } = serverText(body.fields);
      if (body.text !== text) throw err(400, 'CONTRACT_TEXT_MISMATCH');
      if ([...w.records.values()].some((r) => r.nonce === p.nonce)) throw err(409, 'CONTRACT_NONCE_TAKEN');
      const id = crypto.randomUUID();
      w.records.set(id, {
        id, nonce: p.nonce, buyer: BUYER, seller: SELLER, listingId: p.listing, datasetId: null, kind: 'model', mode: p.mode,
        termDays: p.term, termsHash: p.termsHash, price: p.price, currency: p.currency, payAddress: p.pay, fee: p.fee, feeAddress: FEE,
        buyerKey: body.buyerKey, buyerKeyId: hex(decodeSealPublicKey(body.buyerKey).keyId), buyerSigPk: body.buyerSigPk, sellerSigPk: null,
        intakeWrap: body.intakeWrap, intakeWrapHash: wrapHash(body.intakeWrap), acceptWrap: null, ref: contractRef(text),
        sgBuyer: false, sgSeller: false, sgEpoch: p.sgEpoch, predecessorId: null, carry: p.carry, buyerText: text,
        buyerSignature: body.signature, state: 'requested',
      });
      if (autoAccept) await w.engine.onContractRequested(id);
      return view(id);
    },
    getContract: async (id) => {
      t.polls += 1;
      if (onPoll) await onPoll(t, id);
      return view(id);
    },
    listContracts: async () => [...w.records.keys()].map(view),
    reportContractPayment: async (id, body) => {
      t.reports.push({ id, body });
      if (t.reports.length <= reportFails) throw err(503, 'CHAIN_UNAVAILABLE');
      const r = w.records.get(id);
      w.records.set(id, { ...r, state: 'active' });
      return view(id);
    },
  };
  const signer = createBuyerContractSigner({ wif: w.buyerKey.wif, network: 'verustest', buyer: BUYER });
  t.keyChecker = {
    checkIdentity: async (i) => (i === SELLER
      ? { ok: true, state: { primaryaddresses: [w.sellerKey.address, PAY], minimumsignatures: 1 } }
      : { ok: false, reason: 'chain_mismatch' }),
    checkSellerIntake: async () => intake || { ok: true, epoch: w.sellerIntake.epoch, exp: NOW + 86400, pub: w.sellerIntake.keypair.pub },
  };
  t.make = () => createBuyerEngine({
    agentId: 'agent-b', buyer: BUYER, network: 'verustest', client: t.client, store: t.store, keyChecker: t.keyChecker,
    signer: { signMessage: async (text) => { t.signed.push(text); return signer.signMessage(text); } },
    wallet: {
      pending: () => null,
      send: async (outputs) => {
        if (walletFails) throw new Error('No UTXOs available');
        t.sends.push(outputs);
        return crypto.randomBytes(32).toString('hex');
      },
    },
    emit: (type, data) => t.bus.push({ type, data }),
    now: () => t.clock,
    sleep: sleep || (async (ms) => { t.clock += Math.ceil(ms / 1000); await new Promise((r) => setImmediate(r)); }),
  });
  t.engine = t.make();
  /** A restart: a new store read from disk, and a new engine over it. */
  t.restart = () => {
    t.engine.stop();
    t.store = createContractStore(dir, { keystore: plainKeystore });
    t.engine = t.make();
    return t.engine;
  };
  return t;
}

const ask = (t, over = {}) => t.engine.requestContract({
  agentId: 'agent-b', seller: SELLER, listingId: 'svc-model-1', mode: 'metered_term', term: 30, deposit: '1', budget: '10',
  binding: BINDING, ...over,
});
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
  ['Pay', { server: { pay: 'RQ2bHbfnQBztrUEHC2ZY3s6bbBeBsTnFVZ' } }],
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

test('without a binding, the pay address must be the seller\'s own on chain', async () => {
  const good = await buyerWorld();
  const a = ask(good, { binding: undefined });
  assert.equal(await good.engine.whenDone(a.localId), 'active', 'the seller\'s primary address is its own');
  const bad = await buyerWorld({ server: { pay: 'RQ2bHbfnQBztrUEHC2ZY3s6bbBeBsTnFVZ' } });
  const b = ask(bad, { binding: undefined });
  assert.equal(await bad.engine.whenDone(b.localId), 'binding_mismatch');
  assert.equal(bad.signed.length, 0);
});

test('a data kind and a SovGuard switch are refused before anything is signed (I8)', async () => {
  for (const [opts, over, outcome] of [
    [{ svc: { serviceType: 'dataset' } }, {}, 'kind_not_available'],
    [{ svc: { sovguard: true } }, {}, 'sovguard_v2_unavailable'],
    [{}, { sovguard: true }, 'sovguard_v2_unavailable'],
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

test('a payment intent with no txid after a restart is never sent again', async () => {
  const t = await buyerWorld({ sleep: () => new Promise(() => {}) });
  const { localId } = ask(t);
  assert.equal(await t.engine.whenDone(localId), 'active');
  // Rewind the record to "intent written, send result lost", as a crash inside the send leaves it.
  t.store.update(localId, (r) => { r.step = 'pay'; r.txid = null; r.outcome = null; });
  t.store.flush();
  const b = t.restart();
  b.start();
  assert.equal(await b.whenDone(localId), 'expired_unpaid');
  assert.equal(b.listContracts()[0].outcomeReason, 'payment_unknown');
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
  const signer = createBuyerContractSigner({ wif: w.buyerKey.wif, network: 'verustest', buyer: BUYER });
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
