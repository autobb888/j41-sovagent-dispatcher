'use strict';
/**
 * Why nothing is done with an order now. `code` is one that the chat's page gets (rules/door.json, site.codes); `why` is for the seller's
 * log and goes to nobody else. `WAIT` is no answer yet: whoever asked does so again.
 */
class OrderNo extends Error {
  constructor(code, why = null) {
    super(why ?? code);
    this.name = 'OrderNo';
    this.code = code;
    this.why = why;
  }
}

/** What Junction41 answered, in these codes. No answer, or a session that is over, passes: `isAway` says that it wasn't about the order. */
const THEIRS = {
  ORDER_NOT_FOUND: 'ORDER_UNKNOWN', PACKS_NOT_THERE: 'PACKS_OFF', WRONG_SECRET: 'WRONG_SECRET', ORDER_NOT_PAID: 'WAIT',
  CANCELLING: 'ORDER_ENDED', ORDER_OVER: 'ORDER_ENDED',
};
function orderNo(e) {
  if (e instanceof OrderNo) return e;
  if (Object.hasOwn(THEIRS, String(e?.code))) return new OrderNo(THEIRS[e.code]);
  return Object.assign(new OrderNo('WAIT', `an order can't go on just now (${String(e?.code ?? e?.name ?? 'no answer').slice(0, 60)}). It is tried again.`), { isAway: true });
}

module.exports = { OrderNo, orderNo };
