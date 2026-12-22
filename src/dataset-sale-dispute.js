'use strict';
/**
 * What a buyer's purchase of data keeps of a dispute about it, and of the second delivery that can come of one: Junction41
 * checks the data that was complained about, and asks the seller once to send it again if it is wrong.
 *
 * In the purchase's file (data-purchase-files.js): `delivery` is 2 once the seller has sent the data again, and `dispute` is how
 * the dispute about that delivery stood when Junction41 was last asked: {status, by?}, with the job's status and the time until
 * which the seller has to send the data again.
 */
const { toHex } = require('@junction41/sovagent-sdk/sovdata');
const { purchaseFile, readPurchase, readPurchases } = require('./data-purchase-files');
const { locked, minute, refuse, save } = require('./dataset-sale-buyer');
const { purchaseKey } = require('./sale-key');

const OPEN = ['disputed', 'rework'];
const STANDS = [...OPEN, 'defaulted', 'resolved', 'resolved_rejected'];

/** Which delivery of the purchase is opened now. */
const deliveryNo = ({ delivery }) => (delivery === 2 ? 2 : 1);
/** How a dispute about the job stands, for the purchase's file. Undefined without one. */
const disputeOf = ({ status, sale }) => (STANDS.includes(status) ? { status, ...(status === 'rework' && Date.parse(sale.deliverAgainBy) > 0 && { by: sale.deliverAgainBy }) } : undefined);
const isOpen = ({ dispute }) => OPEN.includes(dispute?.status);
/** Is it worth asking Junction41 whether there is something new about this delivery? */
const isInQuestion = (state) => Boolean(state.wrong) || isOpen(state);

/** The command that opens a dispute about data that isn't what was ordered. With the key, because without it nobody checks the data. */
const disputeCommand = ({ buyerId, jobId }, codes) => `j41-dispatcher dispute ${buyerId} ${jobId} --send-key --reason "The data isn't what I ordered: ${codes.join(', ')}"`;

/** How the dispute stands, for the buyer: {says, next?}, or null if there is none. `open`: the command that opens the data. */
function disputeSoFar({ dispute, jobId }, open) {
  const owed = 'the seller owes you the whole amount. Junction41 tells you when it is paid back';
  switch (dispute?.status) {
    case 'disputed': return { says: 'Your dispute about it is open, and Junction41 tells you what comes of it.' };
    case 'rework': return {
      says: `Junction41 checked it for your dispute, and it isn't what was sold. The seller has ${dispute.by ? `until ${minute(dispute.by)}` : 'a day'} to send the right data, and you don't have to do anything until then. If it doesn't come, ${owed}. If it comes, this opens it: ${open}`,
      next: open,
    };
    case 'defaulted': return { says: `The right data didn't come after your dispute, so ${owed}.` };
    case 'resolved':
    case 'resolved_rejected': return { says: `Your dispute about it is closed. If something is still wrong, tell support, with the number of this order: ${jobId}.` };
    default: return null;
  }
}

const purchaseOf = (agentDir, jobId) => readPurchases(agentDir).find((state) => state?.jobId === jobId);

/**
 * The key of this one order, as Junction41 takes it with a dispute. It opens what was sealed for this order and nothing else, so
 * the order is taken from the file here: a number and an address that somebody else names could be those of another one.
 * Nothing prints it.
 */
async function keyToSend(agentDir, buyer, jobId) {
  const state = purchaseOf(agentDir, jobId);
  if (!state) {
    throw refuse('SALE_KEY_NOT_HERE', 'This computer has no file of an order for data with this number, so it has no key to send. Nothing was filed. If the order was made with a phone, open the dispute on the website with that phone. '
      + 'Without --send-key the dispute is opened all the same, and nobody checks the data.');
  }
  try { return toHex(await purchaseKey(agentDir, buyer, state)); } catch (e) {
    throw e.isSecret ? refuse(e.code, `${e.message}, so there is no key to send. Nothing was filed. Put the right one back from a backup, and run this again. Without --send-key the dispute is opened all the same, and nobody checks the data.`) : e;
  }
}

/** Is this job an order for data that was made here? */
const isPurchase = (agentDir, jobId) => Boolean(purchaseOf(agentDir, jobId));

/** A dispute was opened from here. So `start` asks what comes of it, also if nothing that Junction41 says of it arrives. */
async function noteDispute(agentDir, jobId) {
  const state = purchaseOf(agentDir, jobId);
  if (!state) return;
  const o = { agentDir, asked: state.asked, state, lockWaitMs: 5000 };
  await locked(o, () => save(o, { ...readPurchase(purchaseFile(agentDir, state)) ?? state, dispute: { status: 'disputed' } }));
}

module.exports = { deliveryNo, disputeOf, isOpen, isInQuestion, disputeCommand, disputeSoFar, keyToSend, isPurchase, noteDispute };
