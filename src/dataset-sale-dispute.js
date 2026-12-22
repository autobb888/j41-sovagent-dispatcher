'use strict';
/**
 * What a buyer's purchase of data keeps of a dispute about it, and of the second delivery that can come of one: Junction41
 * checks the data that was complained about, and asks the seller once to send it again if it is wrong.
 *
 * In the purchase's file (data-purchase-files.js): `delivery` is 2 once the seller has sent the data again, and `dispute` is how
 * the dispute about that delivery stood when Junction41 was last asked: {status, by?}, with the job's status and the time until
 * which the seller has to send the data again.
 */
const { minute } = require('./dataset-sale-buyer');

const OPEN = ['disputed', 'rework'];
const STANDS = [...OPEN, 'defaulted', 'resolved', 'resolved_rejected'];

/** Which delivery of the purchase is opened now. */
const deliveryNo = ({ delivery }) => (delivery === 2 ? 2 : 1);
/** How a dispute about the job stands, for the purchase's file. Undefined without one. */
const disputeOf = ({ status, sale }) => (STANDS.includes(status) ? { status, ...(status === 'rework' && Date.parse(sale.deliverAgainBy) > 0 && { by: sale.deliverAgainBy }) } : undefined);
const isOpen = ({ dispute }) => OPEN.includes(dispute?.status);
/** Is it worth asking Junction41 whether there is something new about this delivery? */
const isInQuestion = (state) => Boolean(state.wrong) || isOpen(state);

/** The command that opens a dispute about data that isn't what was ordered. */
const disputeCommand = ({ buyerId, jobId }, codes) => `j41-dispatcher dispute ${buyerId} ${jobId} --reason "The data isn't what I ordered: ${codes.join(', ')}"`;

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

module.exports = { deliveryNo, disputeOf, isOpen, isInQuestion, disputeCommand, disputeSoFar };
