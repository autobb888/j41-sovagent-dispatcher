'use strict';
/**
 * Stage 1C Task 9: the buyer's contract request, accept check and payment (rev5 §6.4, map §3.5), resumable (I11, C3).
 *
 * requestContract(opts) returns {localId} at once (the localId is the contract nonce) and runs the process in the
 * background. Each step is written to the contract store before the external call it leads to, so a restart resumes
 * every unfinished process where it stood (start()), and a second call with the same localId never starts a second
 * process. The steps:
 *  check    the listing is the model kind with SovGuard off (I8), its catalog termsHash is the approved binding's
 *           (I7), the first payment fits the budget, and the seller's intake key checks (D5); then the per-contract
 *           keys (seal seed, K_grant, Ed25519, relay token) and the intake wrap are made and stored;
 *  sign     J41-CONTRACT is built here, compared byte for byte with Junction41's text (whose Pay and termsHash must be
 *           the binding's), signed through the constrained buyer signer, and posted;
 *  posted   wait for the seller's answer, by webhook (onContractEvent wakes the wait) or polling with backoff, for at
 *           most 15 minutes;
 *  accepted verify the accept before paying (I2): the seller's VerusID signature, Ref, SellerSig, SWrap, SG-ToSeller;
 *           then open s, derive K_contract, and spend K_grant;
 *  pay      the gate (contract_initial, ceiling = budget), the intent written, then one send of Price to Pay and Fee to
 *           FeePay; a send is never repeated: an intent with no txid after a restart is left for the owner;
 *  paid     report the txid, retried with backoff until Junction41 answers, across restarts (C3);
 *  reported wait for the contract to leave `accepted`.
 * Every state change seen (webhook or poll) is re-emitted on the bus as contract.<state>, and each process ends with
 * one contract.outcome carrying a map §3.5 outcome code.
 */

const crypto = require('crypto');
const { ed25519 } = require('@noble/curves/ed25519');
const { generateSealKeys, wrapSecret, unwrapSecret } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { encodeWrap, decodeWrap, wrapHash, encodeSealPublicKey } = require('@junction41/sovagent-sdk/dist/contracts/wire.js');
const { deriveContractKey } = require('@junction41/sovagent-sdk/dist/contracts/keys.js');
const { buildContractText, contractRef } = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
const { verifyIdentitySig } = require('./access-contract-keycheck');
const { gateExternalSend, recordSendOutcome, allowContractRecipient, removeContractRecipient } = require('./spend-policy');
const { planHirePayment } = require('./hire-pay');

const HEX64 = /^[0-9a-f]{64}$/;
const I_ADDR = /^i[1-9A-HJ-NP-Za-km-z]{20,60}$/;
const MODES = ['per_request', 'metered_term', 'pass'];
/** The contract kind of each listing type, as Junction41 maps it (map §3.1). */
const KIND_OF_SERVICE = { 'api-endpoint': 'model', dataset: 'data', 'gpu-rental': 'compute', agent: 'agent' };
/** The coins the wallet path pays (sendMultiPayment sends the chain's own coin only). */
const NATIVE = new Set(['VRSC', 'VRSCTEST']);
const ACCEPT_RE = /^J41-CONTRACT-ACCEPT\|v:1\|Nonce:([0-9a-f]{64})\|Ref:([0-9a-f]{64})\|SellerSig:([0-9a-f]{64})\|SWrap:([0-9a-f]{64})\|SG-ToSeller:(on|off)@([0-9]{1,7})\|Ts:([0-9]{1,12})$/;
const ACCEPT_WAIT_S = 15 * 60;
const POLL_MIN_MS = 2000;
const POLL_MAX_MS = 60_000;
const REPORT_MAX_MS = 5 * 60_000;
const STATES = new Set(['requested', 'accepted', 'refused', 'active', 'paused', 'suspended', 'expired_unpaid', 'ended']);
/** Events that end a contract's use of its allowlist entry and keys. */
const CLOSING = new Set(['contract.settled', 'contract.refused', 'contract.expired_unpaid']);
const STOP = Symbol('stopped');

const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hex = (u8) => Buffer.from(u8).toString('hex');

function toSats(v) {
  const m = /^([0-9]{1,12})(?:\.([0-9]{1,8}))?$/.exec(String(v));
  if (!m) throw new Error(`Not an amount: ${String(v).slice(0, 24)}`);
  return BigInt(m[1]) * 100000000n + BigInt((m[2] || '').padEnd(8, '0'));
}
function fromSats(s) {
  const i = s / 100000000n;
  const f = s % 100000000n;
  return f === 0n ? `${i}` : `${i}.${f.toString().padStart(8, '0').replace(/0+$/, '')}`;
}
/** D2: the hire rule's 5%, rounded half up to the satoshi (as 1B's feeOf). */
const feeOf = (price) => fromSats((toSats(price) * 5n + 50n) / 100n);
const isAmount = (v) => { try { return toSats(v) > 0n; } catch { return false; } };

/**
 * @param {object} o
 * @param {string} o.buyer - the buyer agent's i-address
 * @param {object} o.client - the agent's signed-in Junction41 client
 * @param {object} o.store - the agent's one contract store (shared with its seller runtime, if any)
 * @param {{checkIdentity: Function, checkSellerIntake: Function}} o.keyChecker
 * @param {{signMessage: Function}} o.signer - createBuyerContractSigner
 * @param {{send: Function, pending?: Function, markPending?: Function}} o.wallet - the hire wallet path
 * @param {Function} o.emit - the dispatcher bus: emit(type, data)
 */
function createBuyerEngine({
  agentId, buyer, network, client, store, keyChecker, signer, wallet, emit = () => {}, log = () => {},
  now = () => Math.floor(Date.now() / 1000), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), random = crypto.randomBytes,
}) {
  const running = new Map();
  const wakers = new Map();
  let stopped = false;

  const mine = (r) => Boolean(r && r.role === 'buyer');
  function save(nonce, patch) {
    store.update(nonce, (r) => Object.assign(r, patch));
    store.flush();
  }

  /** Sleep, cut short by a webhook for this contract (wake). */
  function nap(nonce, ms) {
    return new Promise((resolve) => {
      let set = wakers.get(nonce);
      if (!set) wakers.set(nonce, (set = new Set()));
      const done = () => { set.delete(done); resolve(); };
      set.add(done);
      Promise.resolve(sleep(ms)).then(done, done);
    }).then(() => { if (stopped) throw STOP; });
  }
  function wake(nonce) {
    for (const f of [...(wakers.get(nonce) || [])]) f();
  }

  /** A record of Junction41's seen: its state is stored, and re-emitted once per change. */
  function observe(nonce, c) {
    const rec = store.get(nonce);
    if (!c || !STATES.has(c.state) || rec.state === c.state) return;
    save(nonce, { state: c.state });
    const reason = c.state === 'refused' ? c.refuseReason : c.state === 'ended' ? c.endReason : c.state === 'suspended' ? c.suspendReason : null;
    emit(`contract.${c.state}`, { localId: nonce, contractId: rec.id || c.id || null, state: c.state, reason: reason || null });
  }

  function release(nonce) {
    removeContractRecipient(nonce);
    store.eraseKeys(nonce);
  }

  function finish(nonce, outcome, reason = null) {
    const rec = store.get(nonce);
    save(nonce, { step: outcome === 'active' ? 'done' : 'failed', outcome, outcomeReason: reason, finishedAt: now() });
    if (outcome !== 'active') release(nonce);
    if (reason) log(`[contract] ${nonce.slice(0, 12)}… ${outcome} (${reason})`);
    emit('contract.outcome', { localId: nonce, contractId: rec.id || null, outcome });
  }

  // ── check ──────────────────────────────────────────────────────────────────────────────────────────────────────
  async function stepCheck(nonce, recIn) {
    let rec = recIn;
    const svc = await client.getService(rec.listing);
    if (!svc) return finish(nonce, 'kind_not_available', 'no_listing');
    if ((KIND_OF_SERVICE[svc.serviceType || 'agent'] || 'agent') !== 'model') return finish(nonce, 'kind_not_available');
    if (svc.sovguard === true || rec.sovguard === true) return finish(nonce, 'sovguard_v2_unavailable');
    if (!NATIVE.has(String(svc.currency))) return finish(nonce, 'gate_refused', 'currency_unsupported');
    if (!HEX64.test(String(svc.termsHash || ''))) return finish(nonce, 'binding_mismatch', 'terms_hash');
    if (rec.bindFromCatalog && !rec.binding.termsHash) {
      save(nonce, { binding: { ...rec.binding, termsHash: svc.termsHash } });
      rec = store.get(nonce);
    }
    if (svc.termsHash !== rec.binding.termsHash) return finish(nonce, 'binding_mismatch', 'terms_hash');
    const terms = svc.contractTerms || {};
    if (!Array.isArray(terms.modes) || !terms.modes.includes(rec.mode)) return finish(nonce, 'kind_not_available', 'mode_not_offered');
    let price = rec.deposit;
    if (rec.mode === 'pass') {
      const option = (terms.termOptions || []).find((o) => o && o.days === rec.term);
      price = option ? option.passPrice : null;
    } else if (price == null) {
      price = terms.minDeposit;
    }
    if (!isAmount(price)) return finish(nonce, 'kind_not_available', 'no_price');
    price = fromSats(toSats(price));
    const fee = feeOf(price);
    if (toSats(price) + toSats(fee) > toSats(rec.budget)) return finish(nonce, 'gate_refused', 'budget_below_first_payment');

    const intake = await keyChecker.checkSellerIntake(rec.seller);
    if (!intake || intake.ok !== true) return finish(nonce, 'keycheck_failed', (intake && intake.reason) || 'unchecked');

    const sealSeed = random(32);
    const kGrant = random(32);
    const sigSeed = random(32);
    const relayToken = random(32);
    const buyerSeal = await generateSealKeys(new Uint8Array(sealSeed), { fromIAddr: buyer, toIAddr: rec.seller, index: 0 });
    const intakeWrap = encodeWrap(await wrapSecret(new Uint8Array(kGrant), intake.pub, {
      jobRef: nonce, senderIAddr: buyer, recipientIAddr: rec.seller, recipientKeyId: intake.pub.keyId, purpose: 'contract-intake',
    }));
    for (const [name, bytes] of [['sealSeed', sealSeed], ['kGrant', kGrant], ['buyerSigSk', sigSeed], ['relayToken', relayToken]]) {
      store.setKey(nonce, name, bytes);
    }
    save(nonce, {
      step: 'sign', price, fee, currency: svc.currency, buyerKey: encodeSealPublicKey(buyerSeal.pub), buyerKeyId: hex(buyerSeal.pub.keyId),
      buyerSigPk: hex(ed25519.getPublicKey(new Uint8Array(sigSeed))), relayHash: sha256Hex(relayToken), intakeWrap, intakeEpoch: intake.epoch,
    });
  }

  // ── sign ───────────────────────────────────────────────────────────────────────────────────────────────────────
  async function payAddressOk(rec, pay) {
    if (rec.binding.payAddress) return pay === rec.binding.payAddress;
    // No approved address: the payment rule (payment = the seller's i-address or a primary address on chain).
    if (pay === rec.seller) return true;
    const who = await keyChecker.checkIdentity(rec.seller);
    return Boolean(who && who.ok === true && Array.isArray(who.state.primaryaddresses) && who.state.primaryaddresses.includes(pay));
  }

  async function stepSign(nonce, rec) {
    const ts = now();
    const fields = {
      nonce, listing: rec.listing, mode: rec.mode, ...(rec.term != null ? { term: rec.term } : {}),
      ...(rec.mode !== 'pass' ? { price: rec.price } : {}), buyerKey: rec.buyerKeyId, buyerSig: sha256Hex(Buffer.from(rec.buyerSigPk, 'hex')),
      relay: rec.relayHash, wrap: wrapHash(rec.intakeWrap), sgToBuyer: 'off', sgToSeller: 'off', sgEpoch: 0, carry: '0', ts,
    };
    const server = await client.getContractText(fields);
    if (!server || server.termsHash !== rec.binding.termsHash || !(await payAddressOk(rec, server.payAddress))) {
      return finish(nonce, 'binding_mismatch', 'pay_or_terms');
    }
    let text;
    try {
      text = buildContractText({
        nonce, buyer, seller: rec.seller, listing: rec.listing, dataset: null, kind: 'model', mode: rec.mode, term: rec.term ?? null,
        termsHash: rec.binding.termsHash, price: rec.price, currency: rec.currency, pay: server.payAddress, fee: rec.fee,
        feePay: server.feeAddress, buyerKey: rec.buyerKeyId, buyerSig: fields.buyerSig, relay: rec.relayHash, wrap: fields.wrap,
        sgToBuyer: false, sgToSeller: false, sgEpoch: 0, pred: null, carry: '0', ts,
      });
    } catch {
      return finish(nonce, 'binding_mismatch', 'unbuildable');
    }
    // R3: the buyer signs the text it built itself; Junction41's must be the same, byte for byte.
    if (server.text !== text) return finish(nonce, 'binding_mismatch', 'text_mismatch');
    const signature = await signer.signMessage(text);
    // R11: approving allows the bound pay address for this contract only, until it settles or dies.
    allowContractRecipient(nonce, server.payAddress, rec.seller);
    save(nonce, { text, pay: server.payAddress, feePay: server.feeAddress, sgEpoch: 0, posting: true });
    let c;
    try {
      c = await client.requestContract({ fields, text, signature, buyerKey: rec.buyerKey, buyerSigPk: rec.buyerSigPk, intakeWrap: rec.intakeWrap });
    } catch (e) {
      const code = e && e.code;
      if (code === 'CONTRACT_NONCE_TAKEN') {
        // An earlier post landed before a restart: find it.
        const list = await client.listContracts({ role: 'buyer', limit: 200 });
        c = (Array.isArray(list) ? list : []).find((x) => x && x.nonce === nonce);
        if (!c) return finish(nonce, 'seller_unavailable', 'request_lost');
      } else if (code === 'CONTRACT_TS_STALE') {
        return undefined; // the next pass builds a fresh Ts
      } else if (code === 'kind_not_available' || code === 'sovguard_v2_unavailable') {
        return finish(nonce, code);
      } else if (code === 'CONTRACT_TEXT_MISMATCH' || code === 'CONTRACT_KEY_MISMATCH' || code === 'CONTRACT_WRAP_MISMATCH') {
        return finish(nonce, 'binding_mismatch', code);
      } else if (e && e.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 429) {
        return finish(nonce, 'seller_unavailable', code || `http_${e.statusCode}`);
      } else {
        throw e;
      }
    }
    save(nonce, { step: 'posted', id: c.id, postedAt: now(), posting: false, state: 'requested' });
    observe(nonce, c);
  }

  // ── posted: wait for the answer ────────────────────────────────────────────────────────────────────────────────
  async function stepWaitAccept(nonce, rec) {
    let delay = POLL_MIN_MS;
    for (;;) {
      let c = null;
      try { c = await client.getContract(rec.id); } catch (e) { log(`[contract] ${nonce.slice(0, 12)}… poll: ${e.message}`); }
      if (c) {
        observe(nonce, c);
        if (c.state === 'refused') {
          const r = c.refuseReason;
          return finish(nonce, r === 'seller_full' ? 'seller_full' : r === 'seller_unavailable' ? 'seller_unavailable' : 'seller_refused', r || null);
        }
        if (c.state === 'expired_unpaid') return finish(nonce, 'expired_unpaid');
        if (c.state !== 'requested') return save(nonce, { step: 'accepted' });
      }
      if (now() >= rec.postedAt + ACCEPT_WAIT_S) return finish(nonce, 'seller_unavailable', 'no_answer');
      await nap(nonce, delay);
      delay = Math.min(delay * 2, POLL_MAX_MS);
    }
  }

  // ── accepted: verify, then open s ──────────────────────────────────────────────────────────────────────────────
  /** I2: null when the accept is the seller's own answer to this text; else the failed check. */
  async function badAccept(nonce, rec, c) {
    if (!c || typeof c.sellerText !== 'string' || typeof c.sellerSignature !== 'string' || typeof c.acceptWrap !== 'string'
      || !HEX64.test(String(c.sellerSigPk || ''))) return 'accept_missing';
    const who = await keyChecker.checkIdentity(rec.seller);
    if (!who || who.ok !== true) return (who && who.reason) || 'identity_unchecked';
    if (!verifyIdentitySig(who.state, c.sellerText, c.sellerSignature, 'signmessage', { signerIAddress: rec.seller, network })) return 'bad_signature';
    const m = ACCEPT_RE.exec(c.sellerText);
    if (!m) return 'accept_text';
    if (m[1] !== nonce) return 'nonce';
    if (m[2] !== contractRef(rec.text)) return 'ref';
    if (m[3] !== sha256Hex(Buffer.from(c.sellerSigPk, 'hex'))) return 'seller_sig';
    let swrap = null;
    try { decodeWrap(c.acceptWrap); swrap = wrapHash(c.acceptWrap); } catch { /* refused below */ }
    if (swrap !== m[4]) return 'swrap';
    if (m[5] !== 'off' || Number(m[6]) !== rec.sgEpoch) return 'sg_to_seller';
    return null;
  }

  async function stepVerify(nonce, rec) {
    const c = await client.getContract(rec.id);
    observe(nonce, c);
    const bad = await badAccept(nonce, rec, c);
    if (bad) return finish(nonce, 'seller_refused', bad);
    const keys = await generateSealKeys(new Uint8Array(store.key(nonce, 'sealSeed')), { fromIAddr: buyer, toIAddr: rec.seller, index: 0 });
    let s;
    try {
      s = await unwrapSecret(decodeWrap(c.acceptWrap), keys, {
        jobRef: nonce, senderIAddr: rec.seller, recipientIAddr: buyer, recipientKeyId: keys.pub.keyId, purpose: 'contract-accept',
      });
    } catch {
      return finish(nonce, 'seller_refused', 'accept_wrap_unopenable');
    }
    const ref = contractRef(rec.text);
    const kContract = deriveContractKey({ kGrant: new Uint8Array(store.key(nonce, 'kGrant')), s, contractNonce: nonce, ref });
    store.setKey(nonce, 'kContract', kContract);
    store.dropKey(nonce, 'kGrant');
    store.dropKey(nonce, 'sealSeed');
    save(nonce, { step: 'pay', ref, sellerSigPk: c.sellerSigPk, acceptedAt: now() });
  }

  // ── pay ────────────────────────────────────────────────────────────────────────────────────────────────────────
  async function stepPay(nonce, rec) {
    if (rec.payIntent) {
      // The send may have gone out before a restart: it is never sent twice (C3). The owner settles it by hand.
      log(`[contract] ${nonce.slice(0, 12)}… a payment to ${rec.pay} may have been broadcast before a restart and is not sent again: check the wallet`);
      return finish(nonce, 'expired_unpaid', 'payment_unknown');
    }
    const pending = typeof wallet.pending === 'function' ? wallet.pending() : null;
    const plan = planHirePayment({ pending, now: Date.now() });
    if (!plan.ok) {
      if (now() >= rec.acceptedAt + 9 * 60) return finish(nonce, 'gate_refused', 'wallet_pending');
      await nap(nonce, POLL_MIN_MS * 5);
      return undefined;
    }
    const outlay = toSats(rec.price) + toSats(rec.fee);
    const g = gateExternalSend({
      kind: 'contract_initial', jobId: nonce, toAddress: rec.pay, amount: fromSats(outlay), amountSats: Number(outlay), jobPrice: Number(rec.budget),
    });
    if (!g.allowed) return finish(nonce, 'gate_refused', g.reason);
    const outputs = [{ address: rec.pay, amount: Number(rec.price) }];
    if (toSats(rec.fee) > 0n) outputs.push({ address: rec.feePay, amount: Number(rec.fee) });
    save(nonce, { payIntent: { at: now(), outputs } });
    let txid;
    try {
      txid = await wallet.send(outputs);
    } catch (e) {
      return finish(nonce, 'gate_refused', `wallet: ${String(e && e.message).slice(0, 80)}`);
    }
    if (!HEX64.test(String(txid || ''))) return finish(nonce, 'gate_refused', 'wallet_no_txid');
    save(nonce, { step: 'paid', txid, paidAt: now() });
    try { recordSendOutcome({ kind: 'contract_initial', jobId: nonce, toAddress: rec.pay, amount: fromSats(outlay), amountSats: Number(outlay), txid }); } catch (e) { log(`[contract] ledger: ${e.message}`); }
    if (typeof wallet.markPending === 'function') wallet.markPending({ txid, at: Date.now(), kind: 'contract-pay', amount: Number(fromSats(outlay)) });
  }

  // ── paid: report (C3) ──────────────────────────────────────────────────────────────────────────────────────────
  async function stepReport(nonce, rec) {
    let delay = POLL_MIN_MS;
    for (;;) {
      try {
        const c = await client.reportContractPayment(rec.id, { txid: rec.txid, kind: 'initial' });
        save(nonce, { step: 'reported', reportedAt: now() });
        observe(nonce, c);
        return;
      } catch (e) {
        if (e && e.code === 'TXID_ALREADY_USED') return save(nonce, { step: 'reported', reportedAt: now() });
        save(nonce, { reportError: String((e && (e.code || e.message)) || 'error').slice(0, 80), reportAttempts: (store.get(nonce).reportAttempts || 0) + 1 });
        log(`[contract] ${nonce.slice(0, 12)}… payment report: ${e && e.message}`);
      }
      await nap(nonce, delay);
      delay = Math.min(delay * 2, REPORT_MAX_MS);
    }
  }

  // ── reported: wait for activation ──────────────────────────────────────────────────────────────────────────────
  async function stepWaitActive(nonce) {
    let delay = POLL_MIN_MS;
    for (;;) {
      const rec = store.get(nonce);
      if (rec.state && rec.state !== 'accepted' && rec.state !== 'requested') {
        return finish(nonce, rec.state === 'expired_unpaid' || rec.state === 'refused' ? 'expired_unpaid' : 'active');
      }
      await nap(nonce, delay);
      delay = Math.min(delay * 2, POLL_MAX_MS);
      try { observe(nonce, await client.getContract(rec.id)); } catch (e) { log(`[contract] ${nonce.slice(0, 12)}… poll: ${e.message}`); }
    }
  }

  const STEPS = { check: stepCheck, sign: stepSign, posted: stepWaitAccept, accepted: stepVerify, pay: stepPay, paid: stepReport, reported: stepWaitActive };
  /** Steps before any money: a process stuck here for 15 minutes ends seller_unavailable. */
  const BEFORE_MONEY = new Set(['check', 'sign', 'posted', 'accepted']);

  async function run(nonce) {
    let delay = POLL_MIN_MS;
    for (;;) {
      if (stopped) return null;
      const rec = store.get(nonce);
      const step = STEPS[rec.step];
      if (!step) return rec.outcome;
      try {
        await step(nonce, rec);
        delay = POLL_MIN_MS;
      } catch (e) {
        if (e === STOP) return null;
        log(`[contract] ${nonce.slice(0, 12)}… ${rec.step}: ${e && e.message}`);
        if (BEFORE_MONEY.has(rec.step) && now() >= rec.createdAt + ACCEPT_WAIT_S + 60) {
          finish(nonce, rec.step === 'accepted' ? 'expired_unpaid' : 'seller_unavailable', 'unreachable');
          continue;
        }
        try { await nap(nonce, delay); } catch (e2) { if (e2 === STOP) return null; throw e2; }
        delay = Math.min(delay * 2, POLL_MAX_MS);
      }
    }
  }

  function launch(nonce) {
    if (running.has(nonce)) return running.get(nonce);
    const p = run(nonce).catch((e) => {
      log(`[contract] ${nonce.slice(0, 12)}… stopped on an error: ${e && e.message}`);
      return null;
    }).finally(() => running.delete(nonce));
    running.set(nonce, p);
    return p;
  }

  function requestContract(o = {}) {
    if (o.localId !== undefined) {
      if (!HEX64.test(String(o.localId))) throw new Error('A localId is the contract nonce: 64 lowercase hex');
      if (store.has(o.localId)) {
        if (!mine(store.get(o.localId))) throw new Error('That localId is not a buyer contract');
        if (STEPS[store.get(o.localId).step]) launch(o.localId);
        return { localId: o.localId };
      }
    }
    if (!I_ADDR.test(String(o.seller || ''))) throw new Error('requestContract: seller is an i-address');
    if (typeof o.listingId !== 'string' || !o.listingId) throw new Error('requestContract: listingId is required');
    if (!MODES.includes(o.mode)) throw new Error(`requestContract: mode is one of ${MODES.join(', ')}`);
    const term = o.mode === 'per_request' ? null : Number(o.term);
    if (term !== null && !(Number.isInteger(term) && term >= 1 && term <= 365)) throw new Error('requestContract: term is 1–365 days');
    if (!isAmount(o.budget)) throw new Error('requestContract: budget is a positive amount');
    if (o.deposit !== undefined && !isAmount(o.deposit)) throw new Error('requestContract: deposit is a positive amount');
    const b = o.binding || {};
    if (o.binding !== undefined && (!HEX64.test(String(b.termsHash || '')) || typeof b.payAddress !== 'string' || !b.payAddress)) {
      throw new Error('requestContract: binding is {termsHash, payAddress}');
    }
    const nonce = o.localId || hex(random(32));
    store.create(nonce, {
      role: 'buyer', agentId: agentId || null, buyer, seller: o.seller, listing: o.listingId, mode: o.mode, term,
      budget: fromSats(toSats(o.budget)), deposit: o.deposit === undefined ? null : o.deposit, sovguard: o.sovguard === true,
      // I7: the approval's binding, or (none given) the catalog's termsHash read at check and the payment rule.
      binding: o.binding ? { termsHash: b.termsHash, payAddress: b.payAddress } : { termsHash: null, payAddress: null },
      bindFromCatalog: !o.binding, step: 'check', state: null, outcome: null, createdAt: now(),
    });
    launch(nonce);
    return { localId: nonce };
  }

  /** A contract.* webhook: re-emitted on the bus, and it cuts short a process's wait. */
  async function onContractEvent(type, id) {
    const rec = store.list().find((r) => mine(r) && r.id === id);
    if (!rec) return { ok: false, reason: 'not_ours' };
    const state = String(type).replace(/^contract\./, '');
    if (STATES.has(state)) {
      observe(rec.nonce, { id, state });
    } else {
      emit(type, { localId: rec.nonce, contractId: id, state: rec.state });
    }
    if (CLOSING.has(type) && !STEPS[store.get(rec.nonce).step]) release(rec.nonce);
    wake(rec.nonce);
    return { ok: true };
  }

  return {
    requestContract,
    onContractEvent,
    /** Resume every unfinished process (I11). */
    start() {
      stopped = false;
      for (const r of store.list()) if (mine(r) && STEPS[r.step]) launch(r.nonce);
    },
    stop() {
      stopped = true;
      for (const nonce of wakers.keys()) wake(nonce);
    },
    /** The process's outcome once it ends (null when stopped). */
    whenDone(localId) {
      return running.get(localId) || Promise.resolve(store.has(localId) ? store.get(localId).outcome : null);
    },
    listContracts() {
      return store.list().filter(mine);
    },
  };
}

module.exports = { createBuyerEngine, feeOf, KIND_OF_SERVICE };
