'use strict';
/**
 * Pays what a purchase costs on top of its price: more time, a bigger budget, or a rework. It is what the commands `extend` and
 * `pay-rework` do where nobody is asked: the same notes, so one payment for each, and the same limits.
 */
const { limitsRefuse, runBuyerExtend } = require('../buyer-extend');
const { gateRework, reworkQuote, runBuyerPayRework } = require('../buyer-rework');
const { extensionNotes, reworkNotes } = require('../hire-payment');
const { keepPrice, priceOf } = require('../rework-price');
const { gateExternalSend, recordSendOutcome } = require('../spend-policy');

/** @param {{tools: object, notesDir: string}} o - `tools`: this computer (buyTools of cli.js), `notesDir`: where it notes its payments */
function createPayMore({ tools, notesDir }) {
  /** @param {{what: 'extension'|'rework', isOnlyAsked?: boolean, hire: object, buyerAgentId: string, jobId: string, amount: string, extensionId?: string}} o */
  return async function payMore({ what, isOnlyAsked = false, hire: { agent, keys, client }, buyerAgentId, jobId, amount, extensionId }) {
    const job = isOnlyAsked ? await client.getJob(jobId) : null;
    const common = {
      client, agent, keys, jobId, buyerAgentId, node: tools.ownNode(agent.client), yes: true, autonomous: true, stamps: tools.walletStamps(buyerAgentId, agent.client), say: null,
      confirm: async () => false, gateExternalSend, recordSendOutcome, payeeFor: tools.payeeFor({ jobId, options: { yes: true }, client: agent.client }),
    };
    if (what === 'extension') {
      const its = extensionNotes(notesDir, jobId);
      if (isOnlyAsked) {
        const no = await limitsRefuse({ payee: await common.payeeFor(job), client, job, amount: Number(amount), list: await client.getExtensions(jobId), notesDir: its, gate: gateExternalSend });
        return no ? { ok: false, ...no } : { ok: true };
      }
      return runBuyerExtend({ ...common, extensionId, amount: Number(amount), notesDir: its, resolvePending: (stamp) => tools.resolveWalletPending(agent.client, buyerAgentId, stamp) });
    }
    if (isOnlyAsked) {
      if (Number(amount) > 0) {
        const quote = await reworkQuote({ client, job });
        if (!quote.ok) return quote;
        const may = await gateRework({ payee: await common.payeeFor(job), client, job, amount: quote.total, gate: gateExternalSend, isOnlyAsked: true });
        if (!may.ok) return may;
      }
      keepPrice(tools.dir, jobId, { amount: Number(amount), invoice: null }); // before the yes goes out: no more than this is paid
      return { ok: true };
    }
    return runBuyerPayRework({
      ...common, notesDir: reworkNotes(notesDir, jobId), agreed: priceOf(tools.dir, jobId), freeWallet: () => tools.resolveWalletPending(agent.client, buyerAgentId, tools.loadWalletPending(buyerAgentId)),
    });
  };
}

module.exports = { createPayMore };
