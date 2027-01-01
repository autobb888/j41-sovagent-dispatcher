'use strict';
/**
 * What a buyer asks of the stand-in for Junction41 beside the messages (sealed-j41.js): the history of an identity, the end of a
 * hire, a dispute, and that something was paid. The checks, their order and the codes are those of the backend's jobs.ts and
 * submit-review.ts for a sealed hire. Nothing looks at the chain: a payment that is reported counts.
 */
const { parseDispute } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { buildReviewMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const work = require('./promised-work');

const ALLOWED = { complete: ['timestamp', 'signature', 'rating', 'reviewMessage', 'publicReview'], dispute: ['v', 'text', 'signature', 'proof'] };
const ENDED = ['completed', 'cancelled', 'resolved', 'resolved_rejected', 'defaulted', 'attach_failed', 'failed', 'disputed', 'rework'];

function createBuyerRoutes({ No, add, now, checkSigned, identities, histories }) {
  const isFresh = (ts) => { const age = now() / 1000 - ts; if (age > 600 || age < -300) throw new No(400, 'INVALID_TIMESTAMP'); };
  const isBy = async (by, text, signature) => { if (!await checkSigned({ by, text, signature })) throw new No(401, 'INVALID_SIGNATURE'); };
  const reviews = [];

  const DO = {
    async complete(job, who, b) {
      if (who !== job.buyer) throw new No(403, 'FORBIDDEN');
      if (!['delivered', 'in_progress'].includes(job.status)) throw new No(409, 'INVALID_STATUS');
      isFresh(b.timestamp);
      await isBy(who, `J41-COMPLETE|Job:${job.ref}|Ts:${b.timestamp}|I confirm the work has been delivered satisfactorily.`, b.signature);
      Object.assign(job, { status: 'completed', deliveredAt: job.deliveredAt ?? new Date().toISOString(), reviewWindowExpiresAt: null });
    },
    async dispute(job, who, b) {
      if (b.v !== 2) throw new No(400, 'VALIDATION_ERROR');
      const isInPlace = job.status === 'disputed' && who === job.buyer && job.dispute.by === job.seller && ['pending', 'rework'].includes(job.dispute.action) && !job.isOlder; // the seller's own complaint keeps nobody out
      if (ENDED.includes(job.status) && !isInPlace && !work.isLate(job, now())) throw new No(409, 'INVALID_STATUS', undefined, job.status === 'rework' ? work.TELL.INVALID_STATUS : undefined);
      if (!job.paid) throw new No(400, 'NOT_PAID');
      let line;
      try { line = parseDispute(b.text); } catch (e) { throw new No(400, e.code); }
      if (line.ref !== job.ref) throw new No(400, 'HIRE_LINE_OTHER_HIRE');
      if (line.reason && !job.entries.some((e) => e.by === who && e.header?.kind === 'dispute_reason' && e.header.commit === line.reason)) throw new No(409, 'REASON_FRAME_MISSING');
      isFresh(line.ts);
      await isBy(who, b.text, b.signature);
      Object.assign(job, { status: 'disputed', dispute: { by: who, dispute_cycle: (job.dispute?.dispute_cycle ?? 0) + 1, outcome: work.outcomeAfter(job, now()), rework_accepted: false, ...work.complained(now()), action: 'pending', refund_percent: null, rework_cost: null, reason_signature: b.signature, text: b.text } });
      add(job, { by: who, event: 'dispute_opened', text: b.text, signature: b.signature });
    },
  };

  return {
    reviews,
    /** [status, answer], or null where this isn't one of these. */
    async route({ method, path, query, rest, job, who, body, view }) {
      if (path === '/v1/reviews/message') {
        const [agentVerusId, jobHash] = [query.get('agentVerusId'), query.get('jobHash')];
        return [200, { data: { message: buildReviewMessage({ agentVerusId, jobHash, rating: Number(query.get('rating')), message: query.get('message') ?? '', timestamp: Number(query.get('timestamp')) }) } }];
      }
      if (path === '/v1/tx/info') return [200, { data: { blockHeight: 5000 } }];
      const [, asked] = /^\/v1\/identity\/(i\w+)\/history$/.exec(path) ?? [];
      if (asked) {
        if (histories.has(asked)) return [200, { data: { history: histories.get(asked) } }];
        if (!identities.has(asked)) throw new No(404, 'NOT_FOUND');
        return [200, { data: { history: [{ height: 4000, identity: identities.get(asked) }] } }];
      }
      if (method !== 'POST') return null;
      if (path === '/v1/reviews') {
        if (body.message && body.prosePublic !== true) throw new No(409, 'SEALED_HIRE_REQUIRED');
        const { agentVerusId, jobHash, rating, message, timestamp } = body;
        await isBy(who, buildReviewMessage({ agentVerusId, jobHash, rating, message, timestamp }), body.signature);
        const was = reviews.find((r) => r.jobHash === jobHash);
        if (was && (was.rating !== rating || was.message !== message)) throw new No(409, 'RATING_ALREADY_SET');
        if (was) return [200, { data: { status: 'recorded', updated: false } }];
        reviews.push({ by: who, ...body });
        return [201, { data: { id: `review-${reviews.length}`, status: 'pending' } }];
      }
      if (!job) return null;
      if (rest === '/payment-combined') {
        if (who !== job.buyer) throw new No(403, 'FORBIDDEN');
        if (!job.accepted) throw new No(409, 'ACCEPT_PENDING');
        Object.assign(job, { paid: true, txid: body.txid, feeTxid: body.txid, status: job.status === 'accepted' ? 'in_progress' : job.status });
        return [200, { data: view(job, true) }];
      }
      const [, rowId] = /^\/extensions\/([0-9a-f-]{36})\/payment$/.exec(rest) ?? [];
      if (rowId) {
        const row = job.extensions.find((r) => r.id === rowId);
        if (!row || !['approved', 'paid'].includes(row.status)) throw new No(400, 'INVALID_STATE');
        if (row.kind === 'rework') { if (row.status !== 'paid') work.promised(job, now(), { isPaid: true }); job.reworkInvoice.status = 'paid'; }
        else if (row.status !== 'paid') job.amount += Number(row.amount);
        Object.assign(row, { status: 'paid', agentTxid: body.agentTxid ?? row.agentTxid ?? null, feeTxid: body.feeTxid ?? row.feeTxid ?? null });
        return [200, { data: { id: row.id, status: 'paid' } }];
      }
      const name = rest.slice(1);
      if (!Object.hasOwn(DO, name)) return null;
      const given = Object.keys(body ?? {}).filter((k) => body[k] !== undefined && body[k] !== null);
      if (given.some((k) => !ALLOWED[name].includes(k)) || (body.reviewMessage && body.publicReview !== true)) throw new No(409, 'SEALED_HIRE_REQUIRED');
      await DO[name](job, who, body);
      return [200, { data: view(job, true) }];
    },
  };
}

module.exports = { createBuyerRoutes };
