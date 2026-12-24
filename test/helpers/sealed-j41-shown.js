'use strict';
/**
 * The lines that a side shows in the dispute of a sealed hire, at the stand-in for Junction41 (sealed-j41.js): the checks, their
 * order, the codes and the answers of the backend's routes/sealed-shown.ts. `lie.shown(list, { by, all })` changes what a side gets of them.
 */
const { verifyShown, verifyShownOrder } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');

const LINES = 20;
const has = (x, ...fields) => x !== null && typeof x === 'object' && Object.keys(x).length === fields.length && fields.every((f) => typeof x[f] === 'string');

function createShownRoutes({ No, add, now, lie }) {
  const keysOf = (job) => ({ ref: job.ref, buyerSigKey: job.order.buyerSigKey, sellerSigKey: job.accept?.sellerSigKey ?? '' });
  const rows = (job) => (job.shown ??= []);
  const placeOf = ({ hash, no, storedAt, shownBy, shownAt }) => ({ hash, no, storedAt, shownBy, shownAt });

  function show(job, who, body) {
    if (job.removedAt) throw new No(409, 'TEXTS_REMOVED');
    const [only, ...more] = Object.keys(body ?? {});
    const isLine = only === 'line' && !more.length && has(body.line, 'frame', 'kf', 'content');
    const isOrder = only === 'order' && !more.length && has(body.order, 'text', 'kd');
    if (!isLine && !isOrder) throw new No(400, 'VALIDATION_ERROR');
    let hash = null;
    try {
      if (isLine) ({ hash } = verifyShown(body.line, keysOf(job)));
      else verifyShownOrder(job.text, body.order);
    } catch (e) { throw new No(400, e.code); }
    const message = isLine ? job.entries.find((e) => e.hash === hash) : null;
    if (isLine && !message) throw new No(409, 'LINE_NOT_SENT');
    const before = rows(job).find((r) => r.hash === hash);
    if (before) return [200, { data: placeOf(before) }];
    if (job.status !== 'disputed') throw new No(409, 'NO_OPEN_DISPUTE');
    const round = job.dispute.dispute_cycle;
    if (rows(job).filter((r) => r.shownBy === who && r.round === round).length >= LINES) throw new No(409, 'SHOWN_FULL');
    const row = { hash, no: message?.no ?? null, storedAt: message?.at ?? job.at, shownBy: who, shownAt: new Date(now()).toISOString(), round, ...(isLine ? { line: { ...body.line } } : { order: { ...body.order } }) };
    rows(job).push(row);
    add(job, { by: who, event: 'line_shown', text: null, signature: null });
    return [201, { data: placeOf(row) }];
  }

  return {
    /** `shown` of the view of a dispute, for one of the two. */
    view(job, by) {
      const all = [...rows(job)].sort((a, b) => (a.no ?? 0) - (b.no ?? 0)).map((r) => ({ ...placeOf(r), ...(r.line ? { line: r.line } : { order: r.order }) }));
      return lie.shown?.(structuredClone(all), { by, job }) ?? all;
    },
    /** [status, answer], or null where this isn't it. */
    route: ({ method, rest, job, who, body }) => (job && method === 'POST' && rest === '/dispute/shown' ? show(job, who, body) : null),
  };
}

module.exports = { createShownRoutes, LINES };
