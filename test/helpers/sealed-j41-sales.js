'use strict';
/**
 * Sealed sales of data and skills at the stand-in for Junction41 (sealed-j41.js): the parts, the seal, a second delivery and what a job says of its sale,
 * with Junction41's checks in the same order; sealed-sale-real-answers.test.js holds the form of the answers against real ones. It can't read what was ordered, so it counts the parts
 * and nothing more. `job.stored` has them, by the number of the delivery.
 */
const crypto = require('node:crypto');
const { checkAcceptParts, checkDeliverParts, parseHireFrame } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const REASONS = ['terms_invalid', 'signature_invalid', 'edition_gone', 'count_differs', 'address_unusable', 'too_large', 'seller_cannot_sell', 'invite_only', 'no_time', 'not_mine', 'other'];
const OVER = ['expired', 'declined', 'unanswered', 'closed'];
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const ACCEPT_PARTS = ['text', 'swrap', 'sellerSigKey', 'confirm'];

function createSales({ No, now, checkSigned, takeFrame }) {
  const iso = (ms = 0) => new Date(now() + ms).toISOString();
  /** A listing that promises nothing of its own: the shared rules' words. */
  const ifBad = { sendAgainHours: 24, refundPercent: 100, text: 'The seller has 24 hours to send the right data or skill, once. If it doesn\'t come, or is wrong again, the seller owes the buyer the whole price back.' };
  /** `kind`: it isn't known before a complaint with its proof. `deliveryNumber`: 0 until something is sealed. */
  const news = () => ({
    kind: null, stage: 'hired', sale: null, sealTo: null, edition: null, editionSha256: null, buy: null, rows: null, bytes: null, price: null, hire: null, manifestHash: null, answerBy: iso(DAY), sealedAt: null, payBy: null, payUntil: null,
    releasedAt: null, partsExpireAt: null, partsDeletedAt: null, declineReason: null, declineNote: null, ifBad, deliveryNumber: 0, check: null, deliverAgainBy: null, disputeAnswer: null,
  });
  const partsIn = (job, no) => (job.stored[no] ??= new Map());

  /** The delivery that may still come, or null (openDelivery). */
  function open({ sale, status }) {
    if (sale.stage === 'hired') return status === 'requested' ? 1 : null;
    return sale.deliverAgainBy && status === 'rework' && now() < Date.parse(sale.deliverAgainBy) ? 2 : null;
  }
  function needOpen(job, no) {
    if (open(job) === no) return;
    if (OVER.includes(job.sale.stage) || (no === 2 && job.status === 'defaulted')) throw new No(409, 'SALE_CLOSED');
    if (job.sale.stage === 'hired' && no === 2) throw new No(400, 'VALIDATION_ERROR');
    throw new No(409, 'SALE_SEALED');
  }

  function putPart(job, deliveryNo, no, bytes, headers) {
    const hash = headers['x-part-sha256'];
    const said = headers['x-sale-bytes'];
    const there = partsIn(job, deliveryNo).get(no);
    if (!there) needOpen(job, deliveryNo);
    else if (there.sha256 !== hash) throw new No(409, 'PART_EXISTS');
    const answer = { data: { deliveryNumber: deliveryNo, no, bytes: bytes.length, sha256: hash } };
    if (there) return [200, answer];
    if (!job.room[deliveryNo] && !(Number(said) >= bytes.length)) throw new No(400, 'VALIDATION_ERROR', undefined, 'Say in x-sale-bytes how much it is.');
    job.room[deliveryNo] ??= Number(said);
    if (sha(bytes) !== hash) throw new No(400, 'PART_HASH');
    if ([...partsIn(job, deliveryNo).values()].reduce((n, p) => n + p.bytes.length, 0) + bytes.length > job.room[deliveryNo]) throw new No(413, 'PART_TOO_LARGE');
    partsIn(job, deliveryNo).set(no, { bytes, sha256: hash });
    return [201, answer];
  }

  async function seal(job, who, b, view) {
    if (who !== job.seller) throw new No(403, 'FORBIDDEN');
    if (b.v !== 2 || Object.keys(b).some((k) => !['v', 'accept', 'frame', 'deliver', 'parts'].includes(k)) || !Number.isInteger(b.parts)) throw new No(409, 'SEALED_HIRE_REQUIRED');
    const { sale } = job;
    const { accept } = b;
    if (job.accepted) {
      if (accept && ACCEPT_PARTS.some((k) => job.accept[k] !== accept[k])) throw new No(409, 'ACCEPT_EXISTS');
    } else {
      if (!accept) throw new No(400, 'VALIDATION_ERROR');
      try { checkAcceptParts(job.ref, Object.fromEntries(ACCEPT_PARTS.map((k) => [k, accept[k]]))); } catch (e) { throw new No(400, e.code); }
    }
    let line;
    try {
      line = checkDeliverParts({ text: b.deliver.text, frame: b.frame }, { ref: job.ref, buyerSigKey: job.order.buyerSigKey, sellerSigKey: (accept ?? job.accept).sellerSigKey });
    } catch (e) { throw new No(400, e.code); }
    const hash = line.delivery;
    if (OVER.includes(sale.stage) || (sale.stage === 'hired' && job.status !== 'requested')) throw new No(409, 'SALE_CLOSED');
    if (sale.stage !== 'hired') {
      if (sale.deliverAgainBy && sale.manifestHash === hash) throw new No(409, 'SAME_DELIVERY_AGAIN');
      if (!sale.deliverAgainBy) {
        if (sale.manifestHash === hash) return [200, { data: view(job, true) }];
        throw new No(409, job.status === 'defaulted' ? 'SALE_CLOSED' : 'SALE_SEALED');
      }
    }
    if (line.ts < job.line.ts - 60 || line.ts > now() / 1000 + 300) throw new No(400, 'INVALID_TIMESTAMP');
    for (const step of [!job.accepted && accept, b.deliver].filter(Boolean)) if (!await checkSigned({ by: who, text: step.text, signature: step.signature })) throw new No(401, 'INVALID_SIGNATURE');
    const deliveryNo = open(job);
    const stored = partsIn(job, deliveryNo);
    const lacking = Array.from({ length: b.parts }, (_, i) => i + 1).filter((no) => !stored.has(no));
    if (lacking.length) throw Object.assign(new No(409, 'PARTS_MISSING'), { more: { parts: lacking } });
    const more = [...stored.keys()].filter((no) => no > b.parts);
    if (more.length) throw Object.assign(new No(409, 'PARTS_DIFFER'), { more: { parts: more } });
    if (deliveryNo === 2 && job.isUnpaid) throw new No(409, 'HIRE_PAYMENT_UNSETTLED');
    takeFrame(job, who, b.frame, hash, parseHireFrame(b.frame).header);
    Object.assign(job, { delivery: { text: b.deliver.text, signature: b.deliver.signature }, sales: (job.sales ?? 0) + 1 });
    Object.assign(sale, { manifestHash: hash, deliveryNumber: deliveryNo });
    if (deliveryNo === 2) {
      Object.assign(sale, { deliverAgainBy: null, check: null, partsExpireAt: iso(7 * DAY) });
      Object.assign(job, { reworkCost: null, reviewWindowExpiresAt: iso(7 * DAY) });
      job.status = 'delivered';
    } else {
      Object.assign(job, { accept: { ...Object.fromEntries(ACCEPT_PARTS.map((k) => [k, accept[k]])), signature: accept.signature, form: 'signmessage' }, accepted: true, status: 'accepted' });
      Object.assign(sale, { stage: 'sealed', answerBy: null, sealedAt: iso(), payBy: iso(HOUR), payUntil: iso(DAY + 45 * 60_000) });
    }
    return [200, { data: view(job, true) }];
  }

  return {
    news,
    /** [status, answer, headers?], or null where this isn't a sale's. */
    async route({ method, rest, job, who, body, headers, view }) {
      if (!job?.sale) return null;
      const [, delivery, , part] = /^\/sealed\/([12])(\/parts\/([1-8]))?$/.exec(rest) ?? [];
      if (method === 'PUT' && part) {
        if (who !== job.seller) throw new No(403, 'FORBIDDEN');
        return putPart(job, Number(delivery), Number(part), body, headers);
      }
      if (method === 'DELETE' && delivery) {
        if (who !== job.seller) throw new No(403, 'FORBIDDEN');
        needOpen(job, Number(delivery));
        const deleted = partsIn(job, Number(delivery)).size;
        job.stored[delivery] = new Map();
        delete job.room[delivery];
        return [200, { data: { deleted } }];
      }
      if (method === 'GET' && rest === '/sealed') {
        if (!job.sale.sealedAt) throw new No(409, OVER.includes(job.sale.stage) ? 'SALE_CLOSED' : 'SALE_NOT_SEALED');
        const { deliveryNumber, releasedAt, partsExpireAt } = job.sale;
        const parts = [...partsIn(job, deliveryNumber)].sort(([a], [b]) => a - b).map(([no, p]) => ({ no, bytes: p.bytes.length, sha256: p.sha256 }));
        return [200, { data: { deliveryNumber, manifest: null, manifestHash: null, signature: null, signedAt: null, parts, releasedAt, partsExpireAt } }];
      }
      if (method === 'GET' && part) {
        if (who !== job.buyer) throw new No(403, 'FORBIDDEN');
        if (!job.sale.releasedAt) throw new No(403, 'SALE_NOT_RELEASED');
        if (job.sale.partsDeletedAt) throw new No(410, 'SALE_PARTS_DELETED');
        const is = Number(delivery) <= job.sale.deliveryNumber && partsIn(job, Number(delivery)).get(Number(part));
        if (!is) throw new No(404, 'PART_NOT_FOUND');
        const from = Number(/^bytes=(\d+)-$/.exec(headers.range ?? '')?.[1] ?? 0);
        if (from >= is.bytes.length) throw new No(416, 'RANGE_NOT_SATISFIABLE');
        return [from ? 206 : 200, is.bytes.subarray(from), { 'content-type': 'application/octet-stream', ...(from && { 'content-range': `bytes ${from}-${is.bytes.length - 1}/${is.bytes.length}` }) }];
      }
      if (method !== 'POST') return null;
      if (rest === '/seal') return seal(job, who, body, view);
      if (rest === '/decline') {
        if (who !== job.seller) throw new No(403, 'FORBIDDEN');
        if (body?.note) throw new No(409, 'SEALED_HIRE_REQUIRED');
        if (!REASONS.includes(body?.reason)) throw new No(400, 'VALIDATION_ERROR');
        if (job.sale.stage === 'declined' && job.sale.declineReason === body.reason) return [200, { data: view(job, true) }];
        if (job.sale.stage !== 'hired' || job.status !== 'requested') throw new No(409, OVER.includes(job.sale.stage) ? 'SALE_CLOSED' : 'SALE_SEALED');
        Object.assign(job.sale, { stage: 'declined', declineReason: body.reason, answerBy: null });
        Object.assign(job, { status: 'cancelled', declined: { reason: body.reason } });
        return [200, { data: view(job, true) }];
      }
      if (['/accept', '/deliver', '/reject-delivery', '/extensions', '/budget-request', '/end-session'].includes(rest)) throw new No(409, 'SEALED_SALE');
      return null;
    },
    /** The buyer's payment is confirmed: the data is theirs. */
    release(job) {
      Object.assign(job, { paid: true, status: 'delivered', deliveredAt: iso(), reviewWindowExpiresAt: iso(7 * DAY) });
      Object.assign(job.sale, { stage: 'released', releasedAt: iso(), payUntil: null, partsExpireAt: iso(7 * DAY) });
    },
    /** A check has found the data wrong: the seller has a day to send it again. */
    askAgain(job, codes = ['ORDER']) {
      Object.assign(job, { status: 'rework', reworkCost: 0, reviewWindowExpiresAt: null });
      Object.assign(job.sale, { deliverAgainBy: iso(DAY), check: { status: 'failed', codes, details: ['The rows are in another order than you asked for.'], checkedAt: iso() } });
    },
  };
}

module.exports = { createSales };
