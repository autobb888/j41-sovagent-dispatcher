'use strict';
/**
 * For tests that are about something else than who a refund goes to: a Verus node and a Junction41 by which every refund fits
 * (src/refund-payee.js). Each job was paid by its buyer in a transaction of its own, and so was each stranded payment.
 */
const { createHash } = require('node:crypto');
const { isIAddress } = require('../../src/job-parties');

const BUYER = 'iBuyerofTheTestsXAAAAAAAAAAAAAAAAA';
const PAID_FROM = 'RPaidFromHere';
const HEIGHT = 5000;
const paidBy = (jobId) => createHash('sha256').update(`payment of ${jobId}`).digest('hex');

/** A node that shows any transaction that it is asked for, as 1000 coins from whoever is asked about to `own`. */
const nodeOf = ({ own, addresses = [] }) => ({
  describe: () => ({ state: 'ready' }),
  getHeight: async () => HEIGHT,
  getIdentityNow: async (who) => ({ iAddress: who, name: null, state: { primaryaddresses: addresses, minimumsignatures: 1, revoked: false } }),
  getIdentityAt: async () => ({ primaryaddresses: [PAID_FROM], minimumsignatures: 1, revoked: false }),
  getTransaction: async (txid) => ({
    txid, confirmations: 100, blocktime: Math.floor(Date.now() / 1000), vin: [{ addresses: [PAID_FROM] }],
    vout: [{ valueSat: 1000e8, scriptPubKey: { addresses: [own], hex: `76a914${'0'.repeat(40)}88ac` } }],
  }),
});

/** A transaction as a node shows it, in a block, that pays these: [address, coins]. */
const pays = (txid, to, more = {}) => ({
  txid, blockhash: 'aa', confirmations: 1, ...more,
  vout: to.map(([address, coins]) => ({ valueSat: Math.round(coins * 1e8), scriptPubKey: { addresses: [address], hex: `76a914${'0'.repeat(40)}88ac` } })),
});

/** What Junction41 says of a hire that nobody complained about. */
const noDispute = async () => { throw Object.assign(new Error('No dispute found for this job'), { statusCode: 404 }); };

/** `state`, with its session's client, for whom each transaction is in a block at once. `addresses`: what the buyer has besides the identity that Junction41 names, in the words of the test. */
function fits(state, { addresses = [], client = state._testAgentSession?.client } = {}) {
  state.chainSource ??= nodeOf({ own: state.agents[0]?.iAddress, addresses });
  if (client) {
    const { getJob } = client;
    client.getChainInfo ??= async () => ({ blockHeight: HEIGHT });
    client.getDispute ??= noDispute;
    client.getTxStatus ??= async (txid) => ({ txid, confirmations: 1, orphaned: false });
    client.getJob = async (id) => {
      const job = getJob ? await getJob(id) : { id };
      if (!job) return job;
      return { ...job, payment: { txid: paidBy(id), ...job.payment }, id: job.id ?? id, buyerVerusId: isIAddress(job.buyerVerusId) ? job.buyerVerusId : BUYER };
    };
  }
  return state;
}

module.exports = { fits, noDispute, nodeOf, paidBy, pays, BUYER, HEIGHT };
