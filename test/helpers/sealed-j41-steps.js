'use strict';
/**
 * The steps of a sealed hire at the stand-in for Junction41 (sealed-j41.js): what the backend's routes in jobs.ts, budget and
 * key bindings do for one, with the fields that src/sealed-hire/rules.ts of the backend allows (BODIES) and its codes. Money is
 * not checked: `api.pay` says that it came.
 */
const crypto = require('node:crypto');
const { checkAcceptParts, parseDeliver } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');

const BODIES = {
  accept: ['v', 'text', 'signature', 'swrap', 'sellerSigKey', 'confirm'], deliver: ['v', 'text', 'signature'], 'dispute/respond': ['action', 'refundPercent', 'reworkCost', 'timestamp', 'signature'],
  'dispute/rework-accept': ['timestamp', 'signature'], 'dispute/withdraw': ['timestamp', 'signature'], 'reject-delivery': [], 'end-session': [], cancel: [], 'worker-attached': [],
  'worker-attach-failed': ['reason'], pause: [], reconnect: [], extensions: ['amount', 'estimatedTokens'], 'budget-request': ['amount', 'currency'],
  'token-usage': ['promptTokens', 'completionTokens', 'totalTokens', 'llmCalls'],
};

/** Ten times the listing's price. */
const REWORK_MAX = 10;

function createSteps({ No, add, now, checkSigned, shownOf }) {
  const bindings = new Map();
  const attestations = []; // `isAway`: they can't be taken now
  const identities = new Map();
  const iso = () => new Date(now()).toISOString();
  const isFresh = (ts) => { const age = now() / 1000 - ts; if (age > 600 || age < -300) throw new No(400, 'INVALID_TIMESTAMP'); };
  const isBy = async (by, text, signature) => { if (!await checkSigned({ by, text, signature })) throw new No(401, 'INVALID_SIGNATURE'); };
  const only = (who, side) => { if (who !== side) throw new No(403, 'FORBIDDEN'); };
  const inStatus = (job, ...ok) => { if (!ok.includes(job.status)) throw new No(400, 'INVALID_STATUS'); };

  const STEPS = {
    async accept(job, who, b) {
      only(who, job.seller);
      if (b.v !== 2) throw new No(400, 'VALIDATION_ERROR');
      const parts = { text: b.text, swrap: b.swrap, sellerSigKey: b.sellerSigKey, confirm: b.confirm };
      try { checkAcceptParts(job.ref, parts); } catch (e) { throw new No(400, e.code); }
      await isBy(who, b.text, b.signature);
      if (job.accept) {
        if (Object.keys(parts).some((k) => job.accept[k] !== parts[k])) throw new No(409, 'ACCEPT_EXISTS');
        return;
      }
      inStatus(job, 'requested');
      Object.assign(job, { accept: { ...parts, signature: b.signature, form: 'signmessage' }, accepted: true, status: 'accepted' });
    },
    async deliver(job, who, b) {
      only(who, job.seller);
      if (!job.accepted) throw new No(409, 'ACCEPT_PENDING');
      if (job.status === 'delivered' && job.delivery?.text === b.text) return;
      inStatus(job, 'accepted', 'in_progress', 'rework');
      const line = parseDeliver(b.text);
      if (line.ref !== job.ref) throw new No(400, 'HIRE_LINE_OTHER_HIRE');
      if (!job.entries.some((e) => e.hash === line.delivery && e.by === who)) throw new No(409, 'DELIVERY_FRAME_MISSING');
      isFresh(line.ts);
      if (!job.paid) throw new No(402, 'PAYMENT_REQUIRED');
      if (job.reworkInvoice?.status === 'pending') throw new No(402, 'REWORK_UNPAID');
      await isBy(who, b.text, b.signature);
      Object.assign(job, { delivery: { text: b.text, signature: b.signature }, status: 'delivered', deliveries: (job.deliveries ?? 0) + 1 });
    },
    async 'reject-delivery'(job, who) {
      only(who, job.buyer);
      inStatus(job, 'delivered');
      job.status = 'in_progress';
      add(job, { by: who, event: 'delivery_rejected', text: null, signature: null });
    },
    async 'dispute/respond'(job, who, b) {
      if (who !== job.seller) throw new No(403, 'NOT_SELLER');
      if (job.status !== 'disputed') throw new No(400, 'NOT_DISPUTED');
      if (b.action === 'rework' && b.reworkCost > REWORK_MAX) throw new No(400, 'REWORK_COST_ABOVE_MAXIMUM');
      if (job.dispute.action !== 'pending') throw new No(400, 'DISPUTE_NOT_PENDING');
      const text = `J41-DISPUTE-RESPOND|Job:${job.ref}|Action:${b.action}|Ts:${b.timestamp}`;
      isFresh(b.timestamp);
      await isBy(who, text, b.signature);
      Object.assign(job.dispute, { action: b.action, refund_percent: b.refundPercent ?? null, rework_cost: b.reworkCost ?? null });
      job.reworkCost = b.reworkCost ?? null;
      if (b.action === 'rejected') job.status = 'resolved_rejected';
      add(job, { by: who, event: 'dispute_answered', text, signature: b.signature });
    },
    async 'dispute/rework-accept'(job, who, b) {
      only(who, job.buyer);
      if (job.dispute?.action !== 'rework') throw new No(400, 'NO_REWORK_OFFER');
      const text = `J41-REWORK-ACCEPT|Job:${job.ref}|Ts:${b.timestamp}`;
      await isBy(who, text, b.signature);
      job.status = 'rework';
      if (job.reworkCost > 0) {
        const row = { id: crypto.randomUUID(), jobId: job.id, requester: job.seller, amount: String(job.reworkCost), reason: null, status: 'approved', estimatedTokens: null, grantedTokens: null, kind: 'rework', createdAt: iso() };
        job.extensions.push(row);
        job.reworkInvoice = { status: 'pending', amount: job.reworkCost, fee: Number((job.reworkCost * 0.05).toFixed(8)), extensionId: row.id };
      }
      add(job, { by: who, event: 'rework_accepted', text, signature: b.signature });
    },
    async 'dispute/withdraw'(job, who, b) {
      if (who !== job.buyer) throw new No(403, 'NOT_BUYER');
      if (job.status !== 'disputed') throw new No(400, 'NOT_DISPUTED');
      if (job.dispute.action !== 'pending') throw new No(400, 'DISPUTE_ANSWERED');
      const text = `J41-DISPUTE-WITHDRAW|Job:${job.ref}|Ts:${b.timestamp}`;
      await isBy(who, text, b.signature);
      job.status = 'resolved_rejected';
      job.dispute.outcome = 'withdrawn';
      add(job, { by: who, event: 'dispute_withdrawn', text, signature: b.signature });
    },
    async 'end-session'(job) { inStatus(job, 'in_progress'); job.endAsked = (job.endAsked ?? 0) + 1; },
    async cancel(job, who) { only(who, job.buyer); inStatus(job, 'requested'); job.status = 'cancelled'; },
    async 'worker-attached'(job, who) { only(who, job.seller); job.attached = (job.attached ?? 0) + 1; },
    async 'worker-attach-failed'(job, who, b) { only(who, job.seller); job.attachFailed = b.reason; },
    async pause(job, who) { only(who, job.seller); if (job.status !== 'in_progress') throw new No(400, 'INVALID_STATE'); job.status = 'paused'; },
    async reconnect() {},
    async 'token-usage'(job, who, b) { // it adds up what it gets
      only(who, job.seller);
      job.usage = Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v + (job.usage?.[k] ?? 0)]));
    },
    async extensions(job, who, b) {
      if (!['in_progress', 'paused'].includes(job.status)) throw new No(400, 'INVALID_STATE');
      const row = { id: crypto.randomUUID(), jobId: job.id, requester: who, amount: String(b.amount), reason: null, status: 'pending', estimatedTokens: b.estimatedTokens ?? null, grantedTokens: null, kind: 'extension', createdAt: iso() };
      job.extensions.push(row);
      return row;
    },
    async 'budget-request'(job, who, b) {
      inStatus(job, 'in_progress', 'paused', 'rework', 'delivered');
      const row = { id: crypto.randomUUID(), requester: who === job.buyer ? 'buyer' : 'agent', amount: String(b.amount), currency: b.currency ?? job.currency, reason: null, breakdown: null, status: 'pending', createdAt: iso() };
      job.budgets.push(row);
      return row;
    },
  };

  return {
    bindings,
    identities,
    attestations,
    /** [status, answer], or null where this isn't a step. `job`: the one in the path, if any. */
    async route({ method, path, rest, job, who, body, view }) {
      if (path === '/v1/me/identity/raw') return [200, { data: { identity: identities.get(who), blockHeight: 5000 } }];
      if (path === '/v1/me/attestations' && method === 'POST') { // the same (sovagent, job, container) again is the same row
        if (attestations.isAway) throw new No(503, 'UNAVAILABLE');
        if (!attestations.some((a) => a.jobId === body.jobId && a.containerId === body.containerId)) attestations.push({ by: who, ...body });
        return [200, { data: {} }];
      }
      if (path === '/v1/keys/bindings' && method === 'PUT') { bindings.set(who, { ...bindings.get(who), ...body }); return [200, { data: {} }]; }
      const [, owner] = /^\/v1\/keys\/bindings\/(i\w+)$/.exec(path) ?? [];
      if (owner) { if (!bindings.has(owner)) throw new No(404, 'NOT_FOUND'); return [200, { data: bindings.get(owner) }]; }
      if (!job) return null;
      if (method === 'GET' && rest === '/dispute') { if (!job.dispute) throw new No(404, 'NO_DISPUTE'); return [200, { dispute: { ...job.dispute, raised_by: job.dispute.by, reason: null }, shown: shownOf(job, who) }]; }
      if (method === 'GET' && rest === '/extensions') return [200, { data: job.extensions }];
      if (method === 'GET' && rest === '/budget-requests') return [200, { data: job.budgets.filter((r) => r.status === 'pending') }];
      if (method !== 'POST') return null;
      const [, kind, rowId, verb] = /^\/(extensions|budget-request)\/([0-9a-f-]{36})\/(approve|reject|decline)$/.exec(rest) ?? [];
      if (kind) {
        const row = (kind === 'extensions' ? job.extensions : job.budgets).find((r) => r.id === rowId);
        if (Object.keys(body ?? {}).length) throw new No(409, 'SEALED_HIRE_REQUIRED');
        if (row?.status !== 'pending') throw new No(400, 'INVALID_STATE');
        row.status = verb === 'approve' ? 'approved' : 'rejected';
        if (kind === 'budget-request' && verb === 'approve') {
          job.extensions.push({ id: crypto.randomUUID(), jobId: job.id, requester: row.requester === 'buyer' ? job.buyer : job.seller, amount: row.amount, status: 'approved', estimatedTokens: null, grantedTokens: null, kind: 'extension', createdAt: iso() });
        }
        return [200, { data: { id: rowId, status: row.status } }];
      }
      const name = rest.slice(1);
      if (!Object.hasOwn(STEPS, name)) return null;
      const given = Object.keys(body ?? {}).filter((k) => body[k] !== undefined && body[k] !== null);
      if (given.some((k) => !BODIES[name].includes(k))) throw new No(409, 'SEALED_HIRE_REQUIRED');
      const row = await STEPS[name](job, who, body ?? {});
      return [200, { data: row ?? view(job, true) }];
    },
  };
}

module.exports = { createSteps };
