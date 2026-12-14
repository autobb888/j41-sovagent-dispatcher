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

function readReceipt(pack) {
  try {
    const bytes = Buffer.from(String(pack.plaintext), 'base64');
    const x = JSON.parse(bytes.toString('utf8')).receipt;
    const ints = [x.unitsIn, x.unitsOut, x.cumUnits, x.calls].every((n) => Number.isInteger(n) && n >= 0);
    if (!ints || !HEX64.test(String(x.prev))) return null;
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
