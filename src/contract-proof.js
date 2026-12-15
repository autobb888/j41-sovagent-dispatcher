'use strict';
/**
 * Stage 1F: what a seller's own signed receipts prove against it, with no access to any call's content.
 *
 * A pack is a receipt frame in revealable form: { frame, kf, plaintext (base64) }. The caller has already checked
 * each frame (verifyFrank against the seller's key); this module reads only the plaintext. Two rules:
 *   price  one receipt whose price is not (unitsIn + unitsOut) × the contract's unit price;
 *   chain  receipts A and B where B names A as the receipt before it (B.prev = sha256(A's plaintext)), and B's
 *          call count, cumulative units or cumulative price is not A's plus B's own.
 * The chain rule uses only pairs the seller linked itself: leaving receipts out cannot make a pair, and an honest
 * seller that crashed (and resynced or not) still links each receipt to the one its ledger last sent.
 * Junction41's check (backend src/contracts/proof.ts) applies the same rules; test/fixtures/contract-proof-vectors.json
 * pins both.
 */
const crypto = require('node:crypto');
const { toSats } = require('./access-contract-seller');

const HEX64 = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]{1,8})?$/;
/** Review M8: a receipt plaintext is small and content-free; Junction41 refuses a larger one. */
const PLAINTEXT_MAX = 2048;
const TOP_KEYS = new Set(['reqId', 'reqCommit', 'receipt', 'kc']);
const RECEIPT_KEYS = ['unitsIn', 'unitsOut', 'price', 'cumUnits', 'cumPrice', 'balance', 'calls', 'prev'];
/** 2B: a data contract's receipt also carries the sealed answer's sha256, written last, after `prev`. */
const RESULT_HASH = 'resultHash';

/**
 * A receipt plaintext, read exactly as Junction41 reads it (backend src/contracts/proof.ts): only these keys (and,
 * on a data receipt, `resultHash`: 64 lowercase hex), every count a safe whole number (calls from 1), prices in the
 * 8-decimal form. Anything else is null, so a receipt Junction41 would refuse never becomes a proof or a count's
 * evidence here (review I2).
 */
function readReceipt(pack) {
  try {
    const bytes = Buffer.from(String(pack.plaintext), 'base64');
    if (bytes.length > PLAINTEXT_MAX) return null;
    const o = JSON.parse(bytes.toString('utf8'));
    if (!o || typeof o !== 'object' || Array.isArray(o) || !Object.keys(o).every((k) => TOP_KEYS.has(k))) return null;
    if (typeof o.reqId !== 'string' || typeof o.reqCommit !== 'string') return null;
    if (o.kc !== undefined && (typeof o.kc !== 'string' || !/^[0-9a-f]+$/.test(o.kc))) return null;
    const x = o.receipt;
    if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
    const keys = Object.keys(x);
    const hasResult = keys.includes(RESULT_HASH);
    if (keys.length !== RECEIPT_KEYS.length + (hasResult ? 1 : 0) || !RECEIPT_KEYS.every((k) => keys.includes(k))) return null;
    if (hasResult && (typeof x.resultHash !== 'string' || !HEX64.test(x.resultHash))) return null;
    const ints = [x.unitsIn, x.unitsOut, x.cumUnits, x.calls].every((n) => Number.isSafeInteger(n) && n >= 0);
    if (!ints || x.calls < 1 || typeof x.prev !== 'string' || !HEX64.test(x.prev) || typeof x.balance !== 'string') return null;
    if (typeof x.price !== 'string' || typeof x.cumPrice !== 'string' || !DECIMAL.test(x.price) || !DECIMAL.test(x.cumPrice)) return null;
    return {
      hash: crypto.createHash('sha256').update(bytes).digest('hex'),
      unitsIn: x.unitsIn, unitsOut: x.unitsOut, cumUnits: x.cumUnits, calls: x.calls, prev: x.prev,
      price: toSats(String(x.price)), cumPrice: toSats(String(x.cumPrice)),
      ...(hasResult ? { resultHash: x.resultHash } : {}),
    };
  } catch {
    return null;
  }
}

/** The first contradiction among `packs`, with the one or two packs that prove it alone; null if none. */
function findContradiction(packs, { unitPriceSats }) {
  const read = (Array.isArray(packs) ? packs : []).map((p) => ({ p, r: readReceipt(p) })).filter((x) => x.r);
  for (const { p, r } of read) {
    if (r.price !== BigInt(r.unitsIn + r.unitsOut) * unitPriceSats) return { rule: 'price', packs: [p] };
  }
  const byHash = new Map(read.map((x) => [x.r.hash, x]));
  for (const b of read) {
    const a = byHash.get(b.r.prev);
    if (!a) continue;
    const B = b.r;
    const A = a.r;
    if (B.calls !== A.calls + 1 || B.cumUnits !== A.cumUnits + B.unitsIn + B.unitsOut || B.cumPrice !== A.cumPrice + B.price) {
      return { rule: 'chain', packs: [a.p, b.p] };
    }
  }
  return null;
}

/**
 * Owner round: the buyer's kept receipts, checked as they arrive. Each receipt is read once: its price, the kept receipt
 * it names as the one before it, and any kept receipt that names it (receipts settle in any order). What load() reads
 * back is kept and never judged again. Past `max` the oldest is forgotten, as the kept set is. Over the same set it
 * finds a contradiction exactly when findContradiction does (test/contract-proof.test.js pins it on the vectors).
 */
function createReceiptChain({ unitPriceSats, max = 64 }) {
  const kept = []; // { p, r }, oldest first; r is null for a pack that is not a receipt
  const byHash = new Map();
  const byPrev = new Map();
  const chain = { reads: 0 };
  function keep(p) {
    chain.reads += 1;
    const e = { p, r: readReceipt(p) };
    kept.push(e);
    if (e.r) {
      byHash.set(e.r.hash, e);
      if (!byPrev.has(e.r.prev)) byPrev.set(e.r.prev, new Set());
      byPrev.get(e.r.prev).add(e);
    }
    while (kept.length > max) forget(kept.shift());
    return e;
  }
  function forget(e) {
    if (!e.r) return;
    if (byHash.get(e.r.hash) === e) byHash.delete(e.r.hash);
    const s = byPrev.get(e.r.prev);
    if (s) { s.delete(e); if (s.size === 0) byPrev.delete(e.r.prev); }
  }
  const broken = (a, b) => b.r.calls !== a.r.calls + 1 || b.r.cumUnits !== a.r.cumUnits + b.r.unitsIn + b.r.unitsOut
    || b.r.cumPrice !== a.r.cumPrice + b.r.price;
  chain.load = (packs) => { for (const p of Array.isArray(packs) ? packs : []) keep(p); };
  chain.add = (p) => {
    const e = keep(p);
    if (!e.r) return null;
    if (e.r.price !== BigInt(e.r.unitsIn + e.r.unitsOut) * unitPriceSats) return { rule: 'price', packs: [p] };
    const a = byHash.get(e.r.prev);
    if (a && a !== e && broken(a, e)) return { rule: 'chain', packs: [a.p, p] };
    for (const b of byPrev.get(e.r.hash) || []) if (b !== e && broken(e, b)) return { rule: 'chain', packs: [p, b.p] };
    return null;
  };
  chain.packs = () => kept.map((e) => e.p);
  /** The furthest kept receipt (its cumulative is the seller's count), or null. */
  chain.top = () => {
    let top = null;
    for (const e of kept) if (e.r && (!top || e.r.cumUnits > top.cumUnits)) top = { pack: e.p, cumUnits: e.r.cumUnits };
    return top;
  };
  return chain;
}

module.exports = { findContradiction, readReceipt, createReceiptChain };
