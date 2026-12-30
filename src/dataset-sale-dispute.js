'use strict';
/**
 * What a buyer's purchase of data keeps of a dispute about it, and of the second delivery that can come of one: Junction41
 * checks the data that was complained about, and asks the seller once to send it again if it is wrong.
 *
 * In the purchase's file (data-purchase-files.js): `delivery` is 2 once the seller has sent the data again, and `dispute` is how
 * the dispute about that delivery stood when Junction41 was last asked: {status, by?, refundPercent?}, with the job's status and the time until
 * which the seller has to send the data again. `refundPercent`: the seller answered that they pay so much back.
 */
const { toHex } = require('@junction41/sovagent-sdk/sovdata');
const { nameOf, purchaseFile, readPurchase, readPurchases } = require('./data-purchase-files');
const { locked, minute, refuse, save } = require('./dataset-sale-buyer');
const { purchaseKey } = require('./sale-key');

const OPEN = ['disputed', 'rework'];
const STANDS = [...OPEN, 'defaulted', 'resolved', 'resolved_rejected'];

/** Which delivery of the purchase is opened now. */
const deliveryNo = ({ delivery }) => (delivery === 2 ? 2 : 1);
/** How a dispute about the job stands, for the purchase's file. Undefined without one. */
const disputeOf = ({ status, sale }) => (STANDS.includes(status) ? { status, ...(status === 'disputed' && sale.disputeAnswer?.action === 'refund' && { refundPercent: sale.disputeAnswer.refundPercent }), ...(status === 'rework' && Date.parse(sale.deliverAgainBy) > 0 && { by: sale.deliverAgainBy }) } : undefined);
const isOpen = ({ dispute }) => OPEN.includes(dispute?.status);
/** Is it worth asking Junction41 whether there is something new about this delivery? */
const isInQuestion = (state) => Boolean(state.wrong) || isOpen(state);

/** The command that opens a dispute about data, or a skill, that isn't what was ordered. With the key, because without it nobody checks the data. */
const disputeCommand = ({ buyerId, jobId, state }, codes) => `j41-dispatcher dispute ${buyerId} ${jobId} --send-key --reason "The ${nameOf(state.record)} isn't what I ordered: ${codes.join(', ')}"`;

/** How the dispute stands, for the buyer: {says, next?}, or null if there is none. `open`: the command that opens the data. */
function disputeSoFar({ dispute, jobId, record }, { open, buyerId }) {
  const name = nameOf(record);
  const owed = 'the seller owes you the whole amount. Junction41 tells you when it is paid back';
  switch (dispute?.status) {
    case 'disputed': return { says: dispute.refundPercent !== undefined ? `The seller answered your dispute, and pays back ${dispute.refundPercent} %. Junction41 tells you when it is paid.`
      : `Your dispute about it is open. If the seller doesn't answer, it ends by itself only where Junction41 checked the ${name} and found it right. You can take it back until they have answered, but then this order can't be disputed again: j41-dispatcher dispute-withdraw ${buyerId} ${jobId}` };
    case 'rework': return {
      says: `Junction41 checked it for your dispute, and it isn't what was sold. The seller has ${dispute.by ? `until ${minute(dispute.by)}` : 'a day'} to send the right ${name}, and you don't have to do anything until then. If it doesn't come, ${owed}. If it comes, this opens it: ${open}`,
      next: open,
    };
    case 'defaulted': return { says: `The right ${name} didn't come after your dispute, so ${owed}.` };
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
    throw refuse('SALE_KEY_NOT_HERE', 'This computer has no file of an order for data or a skill with this number, so it has no key to send. Nothing was filed. If the order was made with a phone, open the dispute on the website with that phone. '
      + 'Without --send-key the dispute is opened all the same, and nobody checks what came.');
  }
  try { return toHex(await purchaseKey(agentDir, buyer, state)); } catch (e) {
    throw e.isSecret ? refuse(e.code, `${e.message}, so there is no key to send. Nothing was filed. Put the right one back from a backup, and run this again. Without --send-key the dispute is opened all the same, and nobody checks the ${nameOf(state.record)}.`) : e;
  }
}

/** What was ordered here with this job: 'data' or 'skill'. Null if it is no such order. */
const nameOfPurchase = (agentDir, jobId) => { const state = purchaseOf(agentDir, jobId); return state ? nameOf(state.record) : null; };

/** A dispute was opened from here. So `start` asks what comes of it, also if nothing that Junction41 says of it arrives. */
async function noteDispute(agentDir, jobId) {
  const state = purchaseOf(agentDir, jobId);
  if (!state) return;
  const o = { agentDir, asked: state.asked, state, lockWaitMs: 5000 };
  await locked(o, () => save(o, { ...readPurchase(purchaseFile(agentDir, state)) ?? state, dispute: { status: 'disputed' } }));
}

module.exports = { deliveryNo, disputeOf, isOpen, isInQuestion, disputeCommand, disputeSoFar, keyToSend, nameOfPurchase, noteDispute };
