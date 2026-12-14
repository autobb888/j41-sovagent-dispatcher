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

/**
 * A receipt plaintext, read exactly as Junction41 reads it (backend src/contracts/proof.ts): only these keys, every
 * count a safe whole number (calls from 1), prices in the 8-decimal form. Anything else is null, so a receipt
 * Junction41 would refuse never becomes a proof or a count's evidence here (review I2).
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
    if (keys.length !== RECEIPT_KEYS.length || !RECEIPT_KEYS.every((k) => keys.includes(k))) return null;
    const ints = [x.unitsIn, x.unitsOut, x.cumUnits, x.calls].every((n) => Number.isSafeInteger(n) && n >= 0);
    if (!ints || x.calls < 1 || !HEX64.test(String(x.prev)) || typeof x.balance !== 'string') return null;
    if (typeof x.price !== 'string' || typeof x.cumPrice !== 'string' || !DECIMAL.test(x.price) || !DECIMAL.test(x.cumPrice)) return null;
    return {
      hash: crypto.createHash('sha256').update(bytes).digest('hex'),
      unitsIn: x.unitsIn, unitsOut: x.unitsOut, cumUnits: x.cumUnits, calls: x.calls, prev: x.prev,
      price: toSats(String(x.price)), cumPrice: toSats(String(x.cumPrice)),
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

module.exports = { findContradiction, readReceipt };
