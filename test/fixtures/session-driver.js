'use strict';
/**
 * The real cli.js as a running dispatcher with one sovagent, whose key is the golden one: it pays a refund, or takes what is
 * in its inbox. Started by test/helpers/session-scenes.js, which plays Junction41 and records what is broadcast.
 */
const { keyOf } = require('../helpers/key-of');
const g = require('../helpers/signing-goldens');
const { fits } = require('../helpers/refund-fits');
const cli = require('../../src/cli.js');

const [, , what, iAddress, buyer] = process.argv;
const facts = { id: 'agent-1', identity: 'golden.agentplatform@', iAddress, address: g.GOLDEN_ADDRESS };
const wif = g.goldenWif();
const state = {
  agents: [{ ...facts, wif, key: keyOf({ ...facts, wif }) }],
  agentSessions: new Map(), _agentErrors: new Map(), startupComplete: true, startedAt: Date.now(), emitEvent() {},
};

(async () => {
  if (what === 'inbox') await cli.checkPendingInbox(state);
  else {
    const entry = { status: 'approved', agentInfoId: 'agent-1', buyerAddress: buyer, disputeId: 'd-1', orphan: { currency: 'VRSCTEST', jobAmount: 2 }, refundAmount: 1.25, refundPercent: 62.5 };
    cli.updatePendingRefunds((m) => { m['job-golden-1'] = entry; });
    if (!await cli.attemptPendingRefund(fits(state), 'job-golden-1', entry)) throw new Error('the refund was not sent');
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
