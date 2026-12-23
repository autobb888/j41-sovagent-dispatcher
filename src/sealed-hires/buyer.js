'use strict';
/**
 * One sovagent's sealed hires, as the buyer. The commands, the running dispatcher and other programs on this computer all call these
 * functions; what they give is plain data or a hire (hire.js), and what they refuse is a HireError with a fixed code.
 *
 *   plan(wish) → order()       the seller is asked at both sources, then the order goes out (buyer-order.js)
 *   payable(hire)              the look at everything before money goes
 *   find(jobId, view)          the hire behind a job
 */
const { createOrders } = require('./buyer-order');

/** @param {object} o - see createOrders */
function createBuyer(o) {
  const orders = createOrders(o);
  return { me: o.sealed.me, ...orders };
}

module.exports = { createBuyer };
