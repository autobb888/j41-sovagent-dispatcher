'use strict';
/**
 * What a buyer signed when they ordered a hire that Junction41 can read. There are two forms, and this is the one place that knows both:
 *
 *   J41-HIRE|v:1|…   the whole order: who hires whom, which listing on which terms, the price and the fee, the address that is paid, and for
 *                    each side whether Junction41's SovGuard reads what that side gets. The words go beside it, and it names them by a hash
 *   J41-JOB|To:…     the form of before, with the words in it. A hire that began with it ends with it
 *
 * Whether the signature is the buyer's is asked where a hire is taken (hire-signature.js) or data is sold (dataset-sale-seller.js), and
 * whether the listing is the one that was signed in hire-listing.js.
 */
const { createHash } = require('node:crypto');
const { buildAcceptMessage, buildHireAcceptV1, hireFee, hireRef, isHireV1, parseJobRequestMessage, readHireV1, wordsHash } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { hireAmount } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { sameCurrency } = require('./dataset-price');

/** The hash of a job of the form of before, as Junction41 calculates it (generateJobHash). `datasetTermsHash` only for data. */
function jobHashOf(buyer, seller, { description, amount, timestamp, datasetTermsHash: terms }) {
  return createHash('sha256').update([buyer, seller, description, Number(amount), timestamp, ...(terms ? [terms] : [])].join(':'), 'utf8').digest('hex').slice(0, 32);
}

/** "Shop.agentplatform@" and "shop.agentplatform.vrsctest@" are one name. */
const plainName = (name) => String(name).toLowerCase().replace(/@$/, '').replace(/\.(?:vrsctest|vrsc)$/, '');
const isOwnName = (to, { iAddress, identity }) => to === iAddress || (Boolean(identity) && plainName(to) === plainName(identity));

/** Null for a text that is no order. `isNew`: a whole one. `isNewer`: of a version that this program doesn't know. */
function readOrder(text) {
  if (!isHireV1(text)) {
    const is = parseJobRequestMessage(text);
    return is && { isNew: false, ...is, to: is.sellerVerusId, saleTermsHash: is.datasetTermsHash ?? null };
  }
  try { return { isNew: true, ...readHireV1(text), text }; } catch (e) {
    if (e?.code === 'HIRE_LINE_VERSION') return { isNewer: true };
    if (e?.name === 'HireTextError') return null;
    throw e;
  }
}

/** Is it the same amount, to the last of eight decimals? */
const isAmount = (shown, amount) => { try { return hireAmount(shown) === hireAmount(amount); } catch { return false; } };
const isWords = (order, words) => { try { return wordsHash(order.hireNonce, words) === order.wordsHash; } catch { return false; } };
/** The coin of the chain by its name: an order in the new form knows no other. */
const coinOf = (network) => (network === 'verus' ? 'VRSC' : 'VRSCTEST');

/**
 * What of a job isn't as its order says, by name.
 * @param {object} order - readOrder
 * @param {object} job - as Junction41 shows it
 * @param {object} o
 * @param {{iAddress: string, identity: string}} o.me - the sovagent that is hired
 * @param {string} o.network
 * @param {number|string} o.hired - what the job cost when it was ordered
 * @param {string|null|undefined} o.termsHash - of the terms of the data that come with the job. Undefined: it has none; null: they don't fit together
 */
function misfits(order, job, { me, network, hired, termsHash }) {
  const fits = order.isNew ? {
    seller: order.to === me.iAddress,
    buyer: order.from === job.buyerVerusId,
    description: isWords(order, job.description),
    amount: isAmount(hired, order.amount),
    currency: order.currency === coinOf(network) && sameCurrency(order.currency, job.currency),
    fee: order.fee === hireFee(order.amount),
    'terms of the data': termsHash !== null && order.saleTermsHash === (termsHash ?? null),
    // A bounty's winner is hired with an order that names the bounty, and nobody else is.
    bounty: (order.bountyHash !== null) === Boolean(job.bountyId),
    'job hash': job.jobHash === hireRef(order.text),
  } : {
    seller: isOwnName(order.to, me),
    description: order.description === job.description,
    amount: order.amount === Number(hired).toFixed(4),
    currency: sameCurrency(order.currency, job.currency),
    'terms of the data': order.datasetTermsHash === termsHash,
    'job hash': job.jobHash === jobHashOf(job.buyerVerusId, me.iAddress, { ...order, amount: hired }),
  };
  return Object.keys(fits).filter((name) => !fits[name]);
}

/** The text of a readable hire's order as a job shows it, wherever it stands: for the sale of data it is beside the sale. */
const orderTextOf = (job) => job?.hire?.text ?? job?.sale?.hire?.text;
/** Did this hire begin with a whole order? Junction41 says so with the order, or, where a list leaves that out, with the steps that only such a hire has. */
const isNewHire = (job) => !job?.sealed && (isHireV1(orderTextOf(job)) || job?.signedSteps === true);

/**
 * The text with which the seller takes a readable hire. In a new one it names the order and so all that stands in it. Throws where a job
 * says that it is a new one and doesn't show its order, or another one's: that is never answered in the form of before.
 */
function acceptText(job, timestamp) {
  if (!isNewHire(job)) return buildAcceptMessage({ jobHash: job.jobHash, buyerVerusId: job.buyerVerusId, amount: job.amount, currency: job.currency, timestamp });
  const text = orderTextOf(job);
  if (!isHireV1(text) || hireRef(text) !== job.jobHash) throw Object.assign(new Error('this hire\'s number isn\'t that of the order that Junction41 shows with it'), { code: 'HIRE_OTHER_ORDER' });
  return buildHireAcceptV1({ ref: job.jobHash, ts: timestamp });
}

module.exports = { acceptText, coinOf, isAmount, isNewHire, isOwnName, jobHashOf, misfits, orderTextOf, readOrder };
