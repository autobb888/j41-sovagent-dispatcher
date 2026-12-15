'use strict';
/**
 * Stage 1C Task 6: the seller's answer to a contract request (rev5 §6.4 step 8).
 *
 * onContractRequested(id), in order:
 *  1. fetch the contract record (it carries buyerKey and intakeWrap, I1);
 *  2. rebuild the buyer's J41-CONTRACT text from the record and refuse a 1-byte difference (Relay, Pred and Ts are
 *     the only values taken from the text: the record holds no relay hash, and names the predecessor by id);
 *  3. check the buyer's identity (D5) and verify its signature on the text;
 *  4. BuyerKey is the keyId of the record's buyerKey, Kind is model or data, and the listing, its terms hash and its pay
 *     address are this seller's own (Wrap is checked by the rebuild: it is computed from the record's intakeWrap). A
 *     data contract (2B Task 3) names a dataset this agent declares (its agent-config.json `datasets`, not retired),
 *     and its terms hash is the contractTermsHash of the record Junction41 publishes for it (getDataset), whose terms
 *     hash to it; its currency is the dataset's. Its terms are that record's;
 *  5. SG-ToSeller and its epoch equal the seller's setting, and neither switch is on (I8);
 *  6. Pred and Carry against the local store (C2);
 *  7. the capacity pool: full → a signed J41-CONTRACT-FULL instead (a renewal skips it: it takes over a live slot);
 *  8. open the intake wrap under the intake epochs still held;
 *  9. generate s, wrap it to the buyer's key, derive K_contract (map §3.1) and a per-contract Ed25519 key;
 * 10. sign J41-CONTRACT-ACCEPT with Ref = contractRef(text) through the constrained signer;
 * 11. send it with client.acceptContract.
 *
 * Until the buyer's signature has verified, nothing is stored (the input is nobody's). From then on every outcome is
 * stored under the nonce, so a webhook is answered at most once. The keys and the accept are stored before the accept
 * is sent: a send that fails is retried with the same accept by the next webhook, and an accepted contract never
 * exists without its keys.
 */

const crypto = require('crypto');
const { unwrapSecret, wrapSecret } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { decodeWrap, encodeWrap, wrapHash, decodeSealPublicKey } = require('@junction41/sovagent-sdk/dist/contracts/wire.js');
const { deriveContractKey } = require('@junction41/sovagent-sdk/dist/contracts/keys.js');
const {
  buildContractText, buildContractAcceptText, buildContractFullText, contractRef, buildContractDisputeAnswerText, buildContractEndText,
} = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
const { parseContractTerms, termsHash } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
const { verifyIdentitySig } = require('./access-contract-keycheck');
const { intakeKeypair } = require('./access-contract-intake');

/** States that hold a capacity slot. */
const LIVE = ['accepting', 'accepted', 'active', 'paused', 'suspended'];
/** Fable fix A2: what accepting a dispute does, and does not do (a dispute moves no money). */
const ACCEPT_NOTE = 'Accepting records your agreement; it does not lower your ledger.';
/** States a predecessor may be in (as Junction41 checks it). */
const PRED_LIVE = ['active', 'paused', 'suspended'];
/** 2B final fix wave (I2): the states Junction41 ends a contract from (POST /v1/contracts/:id/end). */
const ENDABLE = PRED_LIVE;
/** States in which an end not yet made may still be made (the contract may still become endable). */
const NOT_YET_ENDABLE = ['requested', 'accepted'];
// What ends a data contract for its dataset (unservableReason's answers). 'dataset_unavailable' is not one: a config, a
// catalog or a data file that could not be read says nothing about the dataset (2B fix wave 2, N2).
const UNSERVABLE = ['dataset_undeclared', 'dataset_retired', 'dataset_too_large'];
/** States with no further use for a contract's keys. */
const DEAD = ['refused', 'expired_unpaid'];
/** States whose record's confirmed payments reconcile credits. */
const CREDITABLE = ['active', 'paused', 'suspended', 'ended'];
const HEX64 = /^[0-9a-f]{64}$/;
const DATASET_ID_RE = /^[a-z0-9-]{1,48}$/;

/** A decimal amount (up to 8 places) in satoshis. */
function toSats(v) {
  const m = /^([0-9]{1,12})(?:\.([0-9]{1,8}))?$/.exec(String(v));
  if (!m) throw new Error(`Not an amount: ${String(v).slice(0, 24)}`);
  return BigInt(m[1]) * 100000000n + BigInt((m[2] || '').padEnd(8, '0'));
}

const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hex = (u8) => Buffer.from(u8).toString('hex');

/** The buyer's text rebuilt from the record, or null when the record cannot make one. */
function rebuildBuyerText(c) {
  const text = String(c.buyerText || '');
  const relay = /\|Relay:([0-9a-f]{64})\|/.exec(text);
  const pred = /\|Pred:([0-9a-f]{64}|-)\|/.exec(text);
  const ts = /\|Ts:([0-9]{1,12})$/.exec(text);
  if (!relay || !pred || !ts || !/^[0-9a-f]{64}$/.test(String(c.buyerSigPk))) return null;
  try {
    return buildContractText({
      nonce: c.nonce, buyer: c.buyer, seller: c.seller, listing: c.listingId, dataset: c.datasetId, kind: c.kind,
      mode: c.mode, term: c.termDays, termsHash: c.termsHash, price: c.price, currency: c.currency, pay: c.payAddress,
      fee: c.fee, feePay: c.feeAddress, buyerKey: c.buyerKeyId, buyerSig: sha256Hex(Buffer.from(c.buyerSigPk, 'hex')),
      relay: relay[1], wrap: wrapHash(c.intakeWrap), sgToBuyer: c.sgBuyer, sgToSeller: c.sgSeller, sgEpoch: c.sgEpoch,
      pred: pred[1] === '-' ? null : pred[1], carry: c.carry, ts: Number(ts[1]),
    });
  } catch {
    return null;
  }
}

/**
 * @param {object} o
 * @param {string} o.seller - this seller's i-address
 * @param {{getContract(id): Promise<object>, acceptContract(id, body): Promise<object>}} o.client
 * @param {object} o.intakeStore - createIntakeStore
 * @param {object} o.store - createContractStore
 * @param {{checkIdentity(iaddr): Promise<{ok: boolean, state?: object, reason?: string}>}} o.keyChecker
 * @param {{signMessage(text): Promise<string>}} o.signer - createContractSigner
 * @param {(listingId: string) => Promise<{termsHash: string, terms: object, payAddresses: string[], sovguard: boolean, sgEpoch?: number}|null>} o.listing
 * @param {null|((txid: string, want: {pay: string, amount: string, currency: string}) => Promise<boolean>)} o.txCheck -
 *   the seller's own node, when it has one (R3): a payment is credited only once it says the txid pays `want`
 * @param {(contractId: string) => void} [o.onUncredited] - a payment Junction41 reports was not credited (txCheck): the
 *   runtime reads the contract again soon
 * @param {null|((datasetId: string) => ({id: string, status: string}|null))} [o.localDataset] - 2B Task 3: the dataset as
 *   this agent declares it (its agent-config.json `datasets`); none, no data contract is accepted
 * @param {string[]} [o.payAddresses] - 2B Task 3: this seller's pay addresses, for a data contract (a model one's come
 *   with its listing)
 */
function createSellerEngine({
  seller, network = 'verustest', client, intakeStore, store, keyChecker, signer, listing, txCheck = null,
  localDataset = null, payAddresses = [],
  now = () => Math.floor(Date.now() / 1000), log = () => {}, random = crypto.randomBytes, emit = () => {},
  unservable = null, onUncredited = () => {},
}) {
  const tag = (nonce) => `contract ${String(nonce).slice(0, 12)}…`;

  function fail(nonce, reason) {
    log(`${tag(nonce)} not answered: ${reason}`);
    return { ok: false, reason };
  }

  /** A refusal of the buyer's own signed request, kept so the webhook is answered once. */
  function refuse(c, reason) {
    store.create(c.nonce, { role: 'seller', id: c.id, buyer: c.buyer, listing: c.listingId, state: 'refused', reason });
    log(`${tag(c.nonce)} refused: ${reason}`);
    return { ok: false, reason };
  }

  async function send(c, rec, okState) {
    try {
      await client.acceptContract(c.id, rec.answer);
    } catch (err) {
      log(`${tag(c.nonce)} answer not sent (${err && err.message}); the next webhook sends it again`);
      return { ok: false, reason: 'send_failed' };
    }
    store.update(c.nonce, (r) => { r.state = okState; });
    store.flush();
    return { ok: true, action: okState === 'accepted' ? 'accepted' : 'full' };
  }

  /**
   * 2B Task 3: a data contract's view, as a listing's: the dataset must be one this agent declares (not retired), and
   * Junction41's record for it (this seller's, this dataset's) must carry terms whose hash is its contractTermsHash and
   * the contract's Terms, in the contract's currency. {view} | {refuse: reason} | {fail: reason} — fail when
   * Junction41 cannot be read: nothing is kept, and the next webhook or reconcile asks again (never accepted unread).
   */
  async function dataView(c) {
    const id = c.datasetId;
    const own = typeof id === 'string' && DATASET_ID_RE.test(id) && typeof localDataset === 'function' ? localDataset(id) : null;
    const why = typeof unservable === 'function' ? unservable(id) : null;
    // 2B fix wave 2 (N2): its config, catalog or file could not be read. Nothing is known of the dataset, so the request
    // is not refused for good: it is asked again, as when Junction41 cannot be read.
    if ((own && own.unreadable) || why === 'dataset_unavailable') {
      log(`${tag(c.nonce)} dataset ${id}: agent-config.json, the catalog or the dataset's file could not be read; the request is answered once it can`);
      return { fail: 'dataset_unavailable' };
    }
    if (!own || own.status !== 'active') return { refuse: 'dataset_unknown' };
    // 2B final fix wave (I1): a dataset this seller could not serve (over the 32 MB a contract query reads, or not as it
    // serves it now) is never sold: the contract would be ended at its first query.
    if (why === 'dataset_too_large') return { refuse: 'dataset_too_large' };
    if (why) return { refuse: 'dataset_unknown' };
    let d;
    try {
      d = await client.getDataset(seller, id);
    } catch (e) {
      if (e && e.statusCode === 404) return { refuse: 'dataset_not_for_sale' };
      log(`${tag(c.nonce)} dataset ${id} could not be read from Junction41: ${String((e && e.message) || e).slice(0, 200)}`);
      return { fail: 'dataset_lookup_failed' };
    }
    if (!d || d.seller !== seller || d.datasetId !== id) return { refuse: 'dataset_not_for_sale' };
    const terms = d.contractTerms === null || d.contractTerms === undefined ? null : parseContractTerms(d.contractTerms, 'data');
    // The contract's own hash is compared with this one in step 4, as a listing's is.
    if (!terms || termsHash(terms) !== d.contractTermsHash) return { refuse: 'terms_mismatch' };
    if (!d.pricing || d.pricing.currency !== c.currency) return { refuse: 'currency_mismatch' };
    return { view: { termsHash: d.contractTermsHash, terms, payAddresses: [...payAddresses], sovguard: false, sgEpoch: 0 } };
  }

  async function openIntake(c) {
    let w;
    try { w = decodeWrap(c.intakeWrap); } catch { return null; }
    const epochs = intakeStore.epochs().map((e) => e.epoch).reverse();
    for (const epoch of epochs) {
      const keys = await intakeKeypair({ store: intakeStore, seller, epoch });
      try {
        return await unwrapSecret(w, keys, {
          jobRef: c.nonce, senderIAddr: c.buyer, recipientIAddr: seller, recipientKeyId: keys.pub.keyId, purpose: 'contract-intake',
        });
      } catch { /* not this epoch's key */ }
    }
    return null;
  }

  async function onContractRequested(id) {
    // 1.
    const c = await client.getContract(id);
    if (!c || c.seller !== seller) return fail(c && c.nonce, 'not_ours');
    if (store.has(c.nonce)) {
      const rec = store.get(c.nonce);
      if (rec.state === 'accepting') return send(c, rec, 'accepted');
      if (rec.state === 'full_pending') return send(c, rec, 'full');
      return { ok: false, reason: 'already_answered' };
    }
    if (c.state !== 'requested') return fail(c.nonce, 'not_requested');
    // 2.
    const text = rebuildBuyerText(c);
    if (text === null || text !== c.buyerText) return fail(c.nonce, 'text_mismatch');
    // 3.
    const who = await keyChecker.checkIdentity(c.buyer);
    if (!who || who.ok !== true) return fail(c.nonce, (who && who.reason) || 'identity_unchecked');
    if (!verifyIdentitySig(who.state, text, c.buyerSignature, 'signmessage', { signerIAddress: c.buyer, network })) {
      return fail(c.nonce, 'bad_signature');
    }
    // 4. From here the request is the buyer's own.
    let buyerPub = null;
    try { buyerPub = decodeSealPublicKey(c.buyerKey); } catch { /* refused below */ }
    if (!buyerPub || hex(buyerPub.keyId) !== c.buyerKeyId) return refuse(c, 'buyer_key_mismatch');
    let l;
    if (c.kind === 'data') {
      const d = await dataView(c);
      if (d.fail) return fail(c.nonce, d.fail);
      if (d.refuse) return refuse(c, d.refuse);
      l = d.view;
    } else if (c.kind === 'model') {
      l = await listing(c.listingId);
      if (!l) return refuse(c, 'no_listing');
    } else {
      return refuse(c, 'kind_not_available');
    }
    if (l.termsHash !== c.termsHash) return refuse(c, 'terms_mismatch');
    if (!Array.isArray(l.payAddresses) || !l.payAddresses.includes(c.payAddress)) return refuse(c, 'pay_mismatch');
    // 5.
    const sgEpoch = Number.isInteger(l.sgEpoch) ? l.sgEpoch : 0;
    if (c.sgBuyer !== false || c.sgSeller !== false || l.sovguard !== false || c.sgEpoch !== sgEpoch) {
      return refuse(c, 'sovguard_or_epoch');
    }
    // 6.
    const pred = /\|Pred:([0-9a-f]{64})\|/.exec(text)?.[1] || null;
    if (pred) {
      const p = store.get(pred);
      if (!p || p.role !== 'seller' || p.buyer !== c.buyer || p.listing !== c.listingId || !PRED_LIVE.includes(p.state)) {
        return refuse(c, 'bad_carry');
      }
      // 2B: a renewal is for the same kind and dataset (Junction41's CONTRACT_PRED_MISMATCH).
      if ((p.kind || 'model') !== c.kind || (p.datasetId ?? null) !== (c.datasetId ?? null)) return refuse(c, 'bad_carry');
      if (c.carry === 'all' && (p.mode !== 'metered_term' || c.mode !== 'metered_term' || p.currency !== c.currency)) {
        return refuse(c, 'bad_carry');
      }
    } else if (c.carry !== '0') {
      return refuse(c, 'bad_carry');
    }
    // 7.
    const max = l.terms && l.terms.capacity && l.terms.capacity.maxContracts;
    if (!Number.isInteger(max) || max < 1) return refuse(c, 'no_capacity_terms');
    // A renewal takes over its predecessor's slot and skips the pool (R10), as Junction41 does. 2B final fix wave (I4): a
    // data contract's pool is its dataset's (the dataset's terms carry maxContracts), as Junction41 counts it (mig 138);
    // a model contract names no dataset, so its pool is the listing's.
    const dataset = c.datasetId ?? null;
    const held = store.list().filter((r) => r.role === 'seller' && r.listing === c.listingId && (r.datasetId ?? null) === dataset
      && LIVE.includes(r.state)).length;
    if (!pred && held >= max) {
      const fullText = buildContractFullText({ nonce: c.nonce, listing: c.listingId, ts: now() });
      const answer = { fullText, signature: await signer.signMessage(fullText) };
      store.create(c.nonce, { role: 'seller', id: c.id, buyer: c.buyer, listing: c.listingId, state: 'full_pending', answer });
      return send(c, store.get(c.nonce), 'full');
    }
    // 8.
    const kGrant = await openIntake(c);
    if (!kGrant) return refuse(c, 'intake_unopenable');
    // 9.
    const s = new Uint8Array(random(32));
    const acceptWrap = encodeWrap(await wrapSecret(s, buyerPub, {
      jobRef: c.nonce, senderIAddr: seller, recipientIAddr: c.buyer, recipientKeyId: buyerPub.keyId, purpose: 'contract-accept',
    }));
    const ref = contractRef(text);
    const kContract = deriveContractKey({ kGrant, s, contractNonce: c.nonce, ref });
    const ed = crypto.generateKeyPairSync('ed25519');
    const sellerSigPk = Buffer.from(ed.publicKey.export({ format: 'jwk' }).x, 'base64url');
    const sellerSigSk = Buffer.from(ed.privateKey.export({ format: 'jwk' }).d, 'base64url');
    // 10.
    const acceptText = buildContractAcceptText({
      nonce: c.nonce, ref, sellerSig: sha256Hex(sellerSigPk), swrap: wrapHash(acceptWrap), sgToSeller: false, sgEpoch, ts: now(),
    });
    const answer = { text: acceptText, signature: await signer.signMessage(acceptText), sellerSigPk: hex(sellerSigPk), acceptWrap };
    store.create(c.nonce, {
      role: 'seller', id: c.id, buyer: c.buyer, listing: c.listingId, kind: c.kind, ...(c.kind === 'data' ? { datasetId: c.datasetId } : {}),
      mode: c.mode, termDays: c.termDays,
      price: c.price, currency: c.currency, pay: c.payAddress, pred, carry: c.carry, ref, buyerKeyId: c.buyerKeyId,
      buyerSigPk: c.buyerSigPk, sellerSigPk: hex(sellerSigPk), state: 'accepting', answer,
      terms: l.terms, // Task 8: calls are priced and limited by the terms agreed here, never the live listing
    }, { kContract, sellerSigSk }); // review 3: one write; review 8: K_grant is spent once K_contract exists
    // 11.
    return send(c, store.get(c.nonce), 'accepted');
  }

  /** Per contract, the credit() calls running: a call that comes in meanwhile waits for them (crediting below). */
  const creditsRunning = new Map();
  function credit(c) {
    const run = creditPayments(c);
    const all = creditsRunning.get(c.nonce) || new Set();
    creditsRunning.set(c.nonce, all.add(run));
    const over = () => { all.delete(run); if (!all.size) creditsRunning.delete(c.nonce); };
    run.then(over, over);
    return run;
  }
  /** The payment checks running for a contract, as one promise (it never rejects), or null. */
  const crediting = (nonce) => (creditsRunning.has(nonce) ? Promise.allSettled([...creditsRunning.get(nonce)]) : null);

  /**
   * Credit the record's confirmed payments not yet credited (R3: through the seller's own node, when it has one). Those
   * Junction41 reports and the node has not confirmed are in `unconfirmed`, from before the node is asked: the contract is
   * active by then, and a call that finds no credit is told to wait, not to pay again (access-contract-serve.js).
   */
  async function creditPayments(c) {
    const rec = store.get(c.nonce);
    const done = new Set((rec.ledger && rec.ledger.creditedTxids) || []);
    const due = [];
    for (const p of Array.isArray(c.credited) ? c.credited : []) {
      if (!/^[0-9a-f]{64}$/.test(String(p.txid)) || done.has(p.txid)) continue;
      done.add(p.txid);
      due.push(p);
    }
    const noteUnconfirmed = () => {
      const r = store.get(c.nonce);
      const have = new Set((r.ledger && r.ledger.creditedTxids) || []);
      const left = due.map((p) => p.txid).filter((x) => !have.has(x));
      if (JSON.stringify(left) === JSON.stringify(r.unconfirmed || [])) return;
      store.update(c.nonce, (x) => { if (left.length) x.unconfirmed = left; else delete x.unconfirmed; });
      store.flush();
    };
    if (txCheck || !due.length) noteUnconfirmed();
    // Together: the wait is one check's, however many payments there are.
    const ok = await Promise.all(due.map(async (p) => !txCheck || (await txCheck(p.txid, { pay: rec.pay, amount: p.amount, currency: rec.currency })) === true));
    const fresh = due.filter((p, i) => ok[i]);
    for (const [i, p] of due.entries()) if (!ok[i]) log(`${tag(c.nonce)} payment ${p.txid.slice(0, 12)}… not confirmed by this node; not credited`);
    if (fresh.length < due.length) onUncredited(c.id);
    if (!fresh.length) return;
    store.update(c.nonce, (r) => {
      // Review 10: another event may have credited these while txCheck ran: filter again where the ledger changes.
      const have = new Set(r.ledger.creditedTxids || []);
      const add = fresh.filter((p) => !have.has(p.txid));
      let sats = BigInt(r.ledger.creditedSats || '0');
      for (const p of add) sats += toSats(p.amount);
      r.ledger.creditedSats = sats.toString();
      r.ledger.creditedTxids = [...(r.ledger.creditedTxids || []), ...add.map((p) => p.txid)];
    });
    store.flush();
    noteUnconfirmed();
  }

  /** C2: on a predecessor's settlement, each renewal that carries all is credited its carried amount, once. */
  async function creditCarried(pred) {
    for (const r of store.list()) {
      if (r.role !== 'seller' || r.pred !== pred.nonce || r.carry !== 'all' || (r.ledger && r.ledger.carriedSats !== undefined)) continue;
      const succ = await client.getContract(r.id);
      if (!succ || succ.nonce !== r.nonce || succ.carriedAmount === null || succ.carriedAmount === undefined) continue;
      store.update(r.nonce, (x) => { x.ledger.carriedSats = toSats(succ.carriedAmount).toString(); });
      store.flush();
    }
  }

  /**
   * A contract webhook: contract.requested answers the request; every other event mirrors the record's state into
   * the store (the pool counts it); a live or ended contract's confirmed payments are credited, a settlement credits renewals.
   */
  async function onContractEvent(type, id) {
    if (type === 'contract.requested') return onContractRequested(id);
    const c = await client.getContract(id);
    if (!c || c.seller !== seller) return { ok: false, reason: 'not_ours' };
    const rec = store.get(c.nonce);
    if (!rec || rec.role !== 'seller' || !rec.answer || !rec.answer.text) return { ok: false, reason: 'unknown' };
    await sync(c, rec);
    if (type === 'contract.disputed' || type === 'contract.dispute_resolved') await readDispute(c);
    return { ok: true };
  }

  // ── 1F: disputes. The owner answers (contracts answer); unanswered, Junction41 finds for the buyer at the deadline. ──
  const codeErr = (code, message) => Object.assign(new Error(message), { code });
  /** Keep Junction41's dispute as the owner's note; tell the owner once when it opens and once when it is found. */
  function writeNote(c, d, pausedAt) {
    const was = store.get(c.nonce).dispute || null;
    const note = {
      disputeId: String(d.id), state: String(d.state), how: d.how == null ? null : String(d.how),
      buyerUnits: Number(d.buyerUnits), sellerUnits: Number(d.sellerUnits), deadlineAt: d.deadlineAt || null,
    };
    store.update(c.nonce, (r) => { r.dispute = note; if (pausedAt !== undefined) r.disputeSeenPause = pausedAt; });
    store.flush();
    const fresh = !was || was.disputeId !== note.disputeId;
    const base = { localId: c.nonce, contractId: c.id, disputeId: note.disputeId };
    if (note.state === 'open' && fresh) {
      log(`${tag(c.nonce)} disputed by the buyer: the buyer counts ${note.buyerUnits} units, you ${note.sellerUnits}; answer by ${note.deadlineAt} `
        + `(unanswered, Junction41 finds for the buyer): j41-dispatcher contracts answer ${c.id} accept|reject`);
      emit('contract.disputed', { ...base, buyerUnits: note.buyerUnits, sellerUnits: note.sellerUnits, deadlineAt: note.deadlineAt });
    } else if (note.state !== 'open' && (fresh || was.state === 'open')) {
      log(`${tag(c.nonce)} dispute ${note.disputeId} found: ${note.state}${note.how ? ` (${note.how})` : ''}`);
      emit('contract.dispute_resolved', { ...base, state: note.state, reason: note.how });
    }
    return note;
  }
  /** Read the contract's latest dispute from Junction41 (none: null). */
  async function readDispute(c) {
    let d;
    try { d = await client.getContractDispute(c.id); } catch (e) { if (e && e.statusCode === 404) { store.update(c.nonce, (r) => { r.disputeSeenPause = c.pausedAt ?? null; }); return null; } throw e; }
    return writeNote(c, d, c.pausedAt ?? null);
  }
  /** The open disputes, for the owner: both counts and the deadline. */
  function disputes() {
    return store.list().filter((r) => r.role === 'seller' && r.dispute && r.dispute.state === 'open').map((r) => ({
      contractId: r.id, localId: r.nonce, disputeId: r.dispute.disputeId, buyerUnits: r.dispute.buyerUnits,
      sellerUnits: r.dispute.sellerUnits, deadlineAt: r.dispute.deadlineAt,
    }));
  }
  /**
   * The owner's answer: signed with the seller identity (the constrained signer) and posted. Fable fix A2: an accept
   * carries ACCEPT_NOTE, which every place that shows the result shows.
   */
  async function answerDispute(contractId, answer) {
    if (answer !== 'accept' && answer !== 'reject') throw codeErr('bad_answer', 'An answer is accept or reject');
    const rec = store.list().find((r) => r.role === 'seller' && r.id === contractId);
    if (!rec) throw codeErr('unknown_contract', `No seller contract ${String(contractId).slice(0, 64)}`);
    let d = null;
    try { d = await client.getContractDispute(contractId); } catch (e) { if (!(e && e.statusCode === 404)) throw e; }
    if (!d || d.state !== 'open') throw codeErr('no_open_dispute', `Contract ${contractId} has no open dispute`);
    const text = buildContractDisputeAnswerText({ nonce: rec.nonce, answer, ts: now() });
    const out = await client.answerContractDispute(contractId, { text, signature: await signer.signMessage(text) });
    const note = writeNote({ id: contractId, nonce: rec.nonce }, out);
    return { contractId, disputeId: note.disputeId, state: note.state, how: note.how, ...(answer === 'accept' ? { note: ACCEPT_NOTE } : {}) };
  }

  // ── 2B final fix wave (I2): the seller's end of a contract it sold (J41-CONTRACT-END By:seller, seller_revoked) ──
  const ending = new Map();
  /** The end is made (or Junction41 shows the contract no longer live): kept, mirrored, and told once. */
  function endDone(nonce, state) {
    store.update(nonce, (r) => { r.sellerEnd.done = true; r.sellerEnd.state = state; r.state = state; });
    store.flush();
    const rec = store.get(nonce);
    log(`${tag(nonce)} ended by the seller (seller_revoked, ${rec.sellerEnd.why}): ${state}`);
    emit('contract.seller_ended', { localId: nonce, contractId: rec.id, reason: 'seller_revoked', why: rec.sellerEnd.why, state });
    return { ok: true, state };
  }
  /** The owner asks for an end that is pending for its dataset: it is the owner's from now on, on disk. */
  function ownerAsked(nonce) {
    const rec = store.get(nonce);
    if (!rec || !rec.sellerEnd || rec.sellerEnd.done || rec.sellerEnd.why === 'owner') return;
    store.update(nonce, (r) => { r.sellerEnd.why = 'owner'; });
    store.flush();
  }
  async function endOnce(nonce, why) {
    const rec = store.get(nonce);
    if (!rec || rec.role !== 'seller' || typeof rec.id !== 'string') return { ok: false, reason: 'unknown' };
    if (rec.sellerEnd && rec.sellerEnd.done) return { ok: true, state: rec.sellerEnd.state, already: true };
    // The intent is written to disk before anything is sent (with the try, below): whatever happens next, a restart finds
    // it and finishes it.
    const pending = !!rec.sellerEnd;
    if (!pending) store.update(nonce, (r) => { r.sellerEnd = { why: String(why), at: now(), tries: 0, done: false }; });
    else if (why === 'owner') ownerAsked(nonce);
    // A try before this one may have landed (its answer lost, or a restart): Junction41 says.
    const settledThere = async () => {
      const c = await client.getContract(rec.id);
      return c && c.nonce === nonce && !ENDABLE.includes(c.state) && !NOT_YET_ENDABLE.includes(c.state) ? c.state : null;
    };
    if (store.get(nonce).sellerEnd.tries > 0) {
      const there = await settledThere();
      if (there) return endDone(nonce, there);
    }
    // 2B fix wave 2, minor (a): an end that waited (a failed send, an open dispute, a restart) is asked about again: the
    // owner may have put the dataset back since. Served again: the end is dropped. Not known (its files cannot be read):
    // it waits. One the owner asked for is sent whatever the dataset.
    if (pending && store.get(nonce).sellerEnd.why !== 'owner' && typeof unservable === 'function') {
      const still = unservable(rec.datasetId);
      if (still === null) {
        store.update(nonce, (r) => { delete r.sellerEnd; });
        store.flush();
        log(`${tag(nonce)} the pending end is dropped: its dataset is served again`);
        return { ok: false, reason: 'served_again' };
      }
      if (!UNSERVABLE.includes(still)) return { ok: false, reason: still };
    }
    store.update(nonce, (r) => { r.sellerEnd.tries += 1; });
    store.flush();
    const text = buildContractEndText({ nonce, by: 'seller', reason: 'seller_revoked', ts: now() });
    let out;
    try {
      out = await client.endContract(rec.id, { text, signature: await signer.signMessage(text) });
    } catch (e) {
      const code = e && typeof e.code === 'string' ? e.code : null;
      if (code === 'CONTRACT_STATE') {
        const there = await settledThere().catch(() => null);
        if (there) return endDone(nonce, there);
      }
      store.update(nonce, (r) => { r.sellerEnd.lastError = String(code || (e && e.message) || e).slice(0, 80); });
      store.flush();
      log(`${tag(nonce)} the seller end was not made (${String((e && e.message) || e).slice(0, 160)}); it is tried again at the next reconcile`);
      return { ok: false, reason: code === 'DISPUTE_OPEN' ? 'dispute_open' : 'send_failed' };
    }
    return endDone(nonce, out && typeof out.state === 'string' ? out.state : 'ended');
  }
  /**
   * End a contract this seller sold and can no longer serve (`why`: dataset_retired, dataset_undeclared,
   * dataset_too_large) or that its owner ends (`owner`): J41-CONTRACT-END By:seller, Reason:seller_revoked, signed by
   * the seller identity. Junction41 refunds a pass its unused time, pro rata, and a metered contract its unspent balance,
   * at settlement. Once per contract: the intent is written before anything is sent, a try after another asks
   * Junction41 first, and concurrent calls share one. An open dispute holds it (DISPUTE_OPEN), and a failed send is
   * tried again, at each reconcile. Before a later try the dataset is asked about again, unless the owner asked for the
   * end: served_again (dropped) or dataset_unavailable (it waits).
   * @returns {Promise<{ok:true, state:string, already?:true}
   *   | {ok:false, reason:'unknown'|'dispute_open'|'send_failed'|'served_again'|'dataset_unavailable'}>}
   */
  function endSold(nonce, why) {
    const running = ending.get(nonce);
    if (running && why !== 'owner') return running;
    if (running) {
      // The owner's end joins the one on its way, as the owner's; had that one just been dropped, it is made now.
      ownerAsked(nonce);
      return running.then((r) => (r.reason === 'served_again' ? endSold(nonce, 'owner') : r));
    }
    const p = endOnce(nonce, why).finally(() => ending.delete(nonce));
    ending.set(nonce, p);
    return p;
  }
  /** The owner's `contracts end <id>` on a contract it sold. */
  async function endSoldById(contractId) {
    const rec = store.list().find((r) => r.role === 'seller' && r.id === contractId);
    if (!rec) throw codeErr('unknown_contract', `No seller contract ${String(contractId).slice(0, 64)}`);
    const pending = rec.sellerEnd && !rec.sellerEnd.done;
    if (!pending && !ENDABLE.includes(rec.state)) throw codeErr('not_live', `Contract ${contractId} is ${rec.state}: only an active, paused or suspended contract is ended`);
    const r = await endSold(rec.nonce, 'owner');
    if (!r.ok) {
      throw codeErr(r.reason, r.reason === 'dispute_open'
        ? 'An open dispute holds the end: the dispatcher sends it once the dispute is found'
        : 'The end was not made; the dispatcher tries again at its next reconcile');
    }
    return { contractId, state: r.state };
  }

  /**
   * Mirror Junction41's record into the store: its state, its confirmed payments (credit is once per txid), and its
   * settlement (renewals credited). A dead or settled contract's keys are erased (review 8).
   */
  async function sync(c, rec) {
    if (rec.state !== c.state) {
      store.update(c.nonce, (r) => { r.state = c.state; });
      store.flush();
    }
    if (CREDITABLE.includes(c.state)) await credit(c);
    if (c.settledAt && !rec.settled) {
      await creditCarried(c);
      store.update(c.nonce, (r) => { r.settled = true; r.settledAt = c.settledAt; r.refundOwed = typeof c.refundOwed === 'string' ? c.refundOwed : null; });
      store.flush();
    }
    if (c.settledAt || DEAD.includes(c.state)) store.eraseKeys(c.nonce);
  }

  /**
   * Review 7: webhooks can be missed (a restart, an outage). Read every open contract's record again, answer an accept
   * that never reached Junction41, and answer requests this dispatcher never heard of. Run at start and on a timer.
   */
  async function reconcile() {
    const out = { synced: 0, answered: 0, failed: 0 };
    for (const rec of store.list()) {
      if (rec.role !== 'seller' || rec.settled || DEAD.includes(rec.state) || rec.state === 'full') continue;
      try {
        const c = await client.getContract(rec.id);
        if (!c || c.seller !== seller || c.nonce !== rec.nonce) continue;
        if (c.state === 'requested' && (rec.state === 'accepting' || rec.state === 'full_pending')) {
          await onContractRequested(rec.id);
          out.answered += 1;
        } else if (rec.answer && rec.answer.text) {
          await sync(c, rec);
          // 1F: a paused contract's dispute is read again unless this pause was read and its dispute is not open.
          const note = store.get(c.nonce).dispute;
          if (c.state === 'paused' && ((note && note.state === 'open') || store.get(c.nonce).disputeSeenPause !== (c.pausedAt ?? null) || !('disputeSeenPause' in store.get(c.nonce)))) {
            await readDispute(c);
          }
          out.synced += 1;
        }
      } catch (e) {
        out.failed += 1;
        log(`${tag(rec.nonce)} reconcile failed: ${String((e && e.message) || e).slice(0, 200)}`);
      }
    }
    let waiting = [];
    try {
      const listed = await client.listContracts({ role: 'seller', state: 'requested', limit: 200 });
      waiting = Array.isArray(listed) ? listed : [];
    } catch (e) {
      out.failed += 1;
      log(`reconcile: listing requested contracts failed: ${String((e && e.message) || e).slice(0, 200)}`);
    }
    for (const c of waiting) {
      if (!c || typeof c.id !== 'string' || !HEX64.test(String(c.nonce)) || store.has(c.nonce)) continue;
      try {
        await onContractRequested(c.id);
        out.answered += 1;
      } catch (e) {
        out.failed += 1;
        log(`${tag(c.nonce)} reconcile: answering failed: ${String((e && e.message) || e).slice(0, 200)}`);
      }
    }
    // 2B final fix wave (I2): every live data contract on a dataset this seller can no longer serve — retired, dropped
    // from its catalog or agent-config.json (a publish or a config load), or over the cap — is ended; an end not yet
    // made is tried again. At start and every reconcile; a query on such a dataset ends its contract at once.
    out.ended = 0;
    for (const rec of store.list()) {
      if (rec.role !== 'seller' || rec.settled) continue;
      const pending = rec.sellerEnd && !rec.sellerEnd.done;
      const why = pending ? rec.sellerEnd.why
        : rec.kind === 'data' && ENDABLE.includes(rec.state) && typeof unservable === 'function' ? unservable(rec.datasetId) : null;
      // Only what is known to be gone ends a contract: not a dataset whose files could not be read (2B fix wave 2, N2).
      if (!pending && !UNSERVABLE.includes(why)) continue;
      try {
        if ((await endSold(rec.nonce, why)).ok) out.ended += 1;
      } catch (e) {
        out.failed += 1;
        log(`${tag(rec.nonce)} reconcile: the seller end failed: ${String((e && e.message) || e).slice(0, 200)}`);
      }
    }
    return out;
  }

  return { onContractRequested, onContractEvent, reconcile, crediting, disputes, answerDispute, endSold, endSoldById };
}

/** `j41-dispatcher contracts disputes | answer <contract-id> accept|reject`: a client of the running dispatcher's owner routes. */
async function runContractsCommand(action, args = [], o = {}, io = console, opts = {}) {
  const { controlCall } = require('./control-client');
  const { untrusted } = require('./untrusted.js');
  const u = (v, max = 80) => untrusted(v == null ? '?' : String(v), max);
  switch ((action || 'disputes').toLowerCase()) {
    case 'disputes': {
      const list = await controlCall('GET', '/v1/owner/seller/disputes', null, opts);
      if (!list.length) io.log('No open disputes.');
      for (const d of list) {
        io.log(`${u(d.contractId)}  DISPUTED (${u(d.agentId)})  you ${u(d.sellerUnits)} units, the buyer ${u(d.buyerUnits)}  answer by ${u(d.deadlineAt)}`);
        io.log(`    answer: j41-dispatcher contracts answer ${u(d.contractId)} accept|reject  (unanswered, Junction41 finds for the buyer)`);
      }
      return list;
    }
    case 'answer': {
      const id = args[0];
      const answer = args[1];
      if (!id || (answer !== 'accept' && answer !== 'reject')) throw new Error('contracts answer <contract-id> accept|reject');
      const r = await controlCall('POST', `/v1/owner/seller/contracts/${encodeURIComponent(id)}/answer`, { answer }, opts);
      io.log(`Contract ${u(id)}: ${answer}ed — the dispute is ${u(r.state)}.${answer === 'accept' ? ` ${ACCEPT_NOTE}` : ''}`);
      return r;
    }
    default: {
      // The buyer side and the read-only owner routes live in owner-cli.js.
      const r = await require('./owner-cli').runOwnerContractsAction(String(action).toLowerCase(), args, o, io, opts);
      if (r !== undefined) return r;
      throw new Error(`Unknown action: ${action} (disputes | answer <contract-id> accept|reject | list | sold | end <id> | topup <id> <amount> | withdraw <id> | capacity)`);
    }
  }
}

module.exports = { createSellerEngine, rebuildBuyerText, toSats, LIVE, runContractsCommand, ACCEPT_NOTE };
