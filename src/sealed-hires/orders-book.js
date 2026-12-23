'use strict';
/**
 * Which orders were here before, and what a person decided about one that waits: <agent>/sealed-orders.json. No text and no key.
 *
 * Each signed line counts once: under another job's number, after its folder is gone, after 90 days. The list stays small all the
 * same, because an order is only taken for a day after it was signed (order-check.js). What is older than that goes from the
 * list, and `before` says up to which time everything went: a line that isn't later is refused, also when this computer's clock
 * was set back. So the list holds the orders of about a day.
 *
 * An order that SovGuard holds back stands here with SovGuard's reason, so that it isn't asked about again before a person decides.
 *
 * What this sovagent answered to a dispute stands here too: a refund is held against it (seller.js), and it has to be there when
 * the keys of the hire are lost.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ifThere, makeFolder } = require('../disk-files');
const { holdFile } = require('../file-lock');
const { HireError } = require('./errors');
const { isObject, replaceSoon } = require('./folder');
const { CLOCK_SLACK_S, ORDER_WINDOW_S } = require('./order-check');

const FILE = 'sealed-orders.json';
const LOCK_WAIT_MS = 10_000;
/** As long as Junction41 keeps a hire's texts, and the time that a dispute may take. */
const ANSWERS_KEPT_MS = 180 * 24 * 3600 * 1000;

/** @param {{agentDir: string, now?: () => number}} o */
function createOrdersBook({ agentDir, now = Date.now }) {
  const file = path.join(agentDir, FILE);

  function read() {
    const text = ifThere(() => fs.readFileSync(file, 'utf8'));
    if (text === null) return { v: 1, before: 0, orders: {}, answers: {} };
    let doc = null;
    try { doc = JSON.parse(text); } catch { /* below */ }
    if (!isObject(doc) || doc.v !== 1 || !Number.isSafeInteger(doc.before) || !isObject(doc.orders) || !isObject(doc.answers)) throw new HireError('HIRE_ORDERS_DAMAGED');
    return doc;
  }

  /** One change among all programs that work for this sovagent; on the disk before it resolves. */
  async function change(work) {
    makeFolder(agentDir);
    const letGo = await holdFile(`${file}.lock`, { timeoutMs: LOCK_WAIT_MS, staleMs: 2000 });
    if (!letGo) throw new HireError('HIRE_BUSY');
    try {
      const doc = read();
      const before = JSON.stringify(doc);
      const result = work(doc);
      const old = Math.floor(now() / 1000) - ORDER_WINDOW_S - 2 * CLOCK_SLACK_S;
      for (const [ref, { ts }] of Object.entries(doc.orders)) {
        if (ts >= old) continue;
        doc.before = Math.max(doc.before, ts);
        delete doc.orders[ref];
      }
      for (const [ref, { at }] of Object.entries(doc.answers)) if (at < now() - ANSWERS_KEPT_MS) delete doc.answers[ref];
      if (JSON.stringify(doc) !== before) await replaceSoon(file, JSON.stringify(doc));
      return result;
    } finally { letGo(); }
  }

  /** Throws when this line counted before. `jobId`: the number that Junction41 gives it now. */
  function check(doc, { ref, ts, jobId }) {
    const is = Object.hasOwn(doc.orders, ref) ? doc.orders[ref] : null;
    if (is ? is.isTaken || is.jobId !== jobId : ts <= doc.before) throw new HireError('HIRE_ORDER_USED');
    if (is?.said === 'refuse') throw new HireError('HIRE_ORDER_REFUSED');
    return is;
  }

  return {
    /** Throws when this order was here before, or a person refused it. Gives `isAllowed`: a person let it through; `held`: { code, why } of SovGuard. */
    look(order) {
      const is = check(read(), order);
      return { isAllowed: is?.said === 'allow', held: is?.held ?? null };
    },
    /** What a person decided about it: 'allow', 'refuse' or null. */
    said: (ref) => { const { orders } = read(); return Object.hasOwn(orders, ref) ? orders[ref].said ?? null : null; },
    /** From now on this line counts for this job and no other. */
    note: (order) => change((doc) => {
      check(doc, order);
      doc.orders[order.ref] ??= { ts: order.ts, jobId: order.jobId };
    }),
    /** SovGuard holds it back. */
    hold: (order, { code, why }) => change((doc) => {
      check(doc, order);
      doc.orders[order.ref] = { ts: order.ts, jobId: order.jobId, ...doc.orders[order.ref], held: { code, why: why ?? null } };
    }),
    /** It was taken: its folder is there. Without the folder it isn't taken a second time. */
    taken: ({ ref, ts, jobId }) => change((doc) => { doc.orders[ref] = { ...doc.orders[ref], ts, jobId, isTaken: true }; }),
    /** A person decides about an order that waits: 'allow' or 'refuse'. */
    decide: (order, said) => change((doc) => {
      if (Object.hasOwn(doc.orders, order.ref) && doc.orders[order.ref].isTaken) throw new HireError('HIRE_ORDER_USED');
      doc.orders[order.ref] = { ...doc.orders[order.ref], ts: order.ts, jobId: order.jobId, said };
    }),
    /** What this sovagent signed as its answer to a dispute: { action, refundPercent, reworkCost, at }, or null. */
    answer: (ref) => { const { answers } = read(); return Object.hasOwn(answers, ref) ? answers[ref] : null; },
    answered: (ref, { action, refundPercent = null, reworkCost = null }) => change((doc) => { doc.answers[ref] = { action, refundPercent, reworkCost, at: now() }; }),
  };
}

module.exports = { createOrdersBook, FILE };
