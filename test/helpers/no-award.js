'use strict';
const assert = require('node:assert/strict');

/**
 * Nobody works in the hire of a computer, a model or data: an order for one that is the award of a bounty, or that says yes to helpers, is no order. It is declined
 * as such at the first look, before its buyer's signature or a bounty is asked about. Gives the scene and its two orders.
 */
async function noAwardAndNoHelpers(t, createScene) {
  let looks = 0;
  const checks = () => ({ ofBuyer: async () => { looks += 1; return { ok: true }; }, signedBy: async () => true });
  const s = await createScene(t, { checks, service: { checks } });
  const orders = [];
  for (const [line, bountyId] of [[{ helpers: true }, null], [{ bountyHash: 'e'.repeat(64) }, '5f0f8e0e-6d0e-4a55-9a5c-0d9f6f0f9a11']]) {
    const hired = await s.order({ line });
    hired.job.bountyId = bountyId;
    assert.match(hired.mine.line, /^J41-JOB\|v:4\|/);
    await s.program.poll();
    assert.deepEqual([hired.job.status, hired.job.accept, looks], ['cancelled', null, 0], `${Object.keys(line)}\n${s.lines.join('\n')}`);
    assert.match(s.lines.join('\n'), /HIRE_ORDER_FORM/);
    orders.push(hired);
  }
  return { s, orders };
}

module.exports = { noAwardAndNoHelpers };
