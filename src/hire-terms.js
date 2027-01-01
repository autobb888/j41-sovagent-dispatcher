'use strict';
/**
 * What a seller owes for one hire, by the words that its buyer ordered.
 *
 * An order names its offer by a hash. The text with that hash is kept with the note of whose order was taken (job-parties.js), so a hire stays as
 * it was ordered, whatever the seller writes later and whatever Junction41 shows by then.
 *
 * After a breakdown the buyer of an offer gets the share that it promises, and nothing where the seller wrote 0. Where the offer names no share, no
 * share is promised (8.1 of Junction41's rules): the seller says then how much goes back, and no number of ours stands in its place. A hire of a
 * listing of before goes by `systemCrashRefund` of the policy that its seller had, or all of it. That policy leaves the VerusID when they move to
 * offers, so it is kept in their folder for the hires that are still open.
 */
const fs = require('node:fs');
const path = require('node:path');
const { decodeContentMultimap } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { offerHash, readOffer, termsOf } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { ifThere, replace, ownTmp } = require('./disk-files');
const { partyOf } = require('./job-parties');
const { agreedPriceOf, chainPriceIn } = require('./listing-price');
const { silent } = require('./junction41-rules');
const { hasMoved } = require('./key-names');
const { orderTextOf, readOrder } = require('./signed-order');

/** The edition of the rules that a hire has where Junction41 names none. */
const FIRST_EDITION = '0';

/** What a buyer's line says of the listing, readable or sealed: { form, termsHash }. Null where it says nothing of it. */
function listingOf(text) {
  if (typeof text !== 'string') return null;
  const order = readOrder(text);
  if (order) return order.isNew ? order : null;
  try { return parseHireLine(text); } catch { return null; }
}

/** The offer that an order names, as it is noted: { sha256, text }. `text` only if it is the one that was ordered. Undefined for another order. */
function offerOrdered(text, hex) {
  const line = listingOf(text);
  if (line?.form !== 'offer') return undefined;
  return { sha256: line.termsHash, ...(isItsText(hex, line.termsHash) && { text: hex }) };
}
const isItsText = (hex, hash) => typeof hex === 'string' && /^(?:[0-9a-f]{2})+$/.test(hex) && offerHash(hex) === hash && readOffer(hex).ok;

/** What is noted of the offer, if anything is: a job with an id that no note can have has none. */
const notedOffer = (dir, jobId) => { try { return partyOf(dir, 'taken', jobId)?.offer; } catch { return undefined; } };

/** The offer that a hire was ordered on, as notedOffer gives it, {} where its text isn't to be had, and null for a hire of a listing of before. */
function orderedOffer(dir, jobId, job) {
  const noted = notedOffer(dir, jobId);
  return noted?.text ? noted : offerOrdered(orderTextOf(job), job?.terms?.text) ?? noted ?? (job?.terms?.form === 'offer' ? {} : null); // a list shows no order
}

/** For how many tokens of work this hire's payment is, as its offer says it for its price, or null. Who pays more than the price gets as many more. */
function tokensFor(offer, job) {
  const said = (offer ? offer.agent?.tokens : job?.terms?.tokens) || null;
  const price = offer ? chainPriceIn({ pricing: offer.price }, job?.currency).price : agreedPriceOf(job);
  const paid = Number(job?.amount);
  return said && price > 0 && paid > price ? Math.floor(Number((said * paid / price).toFixed(6))) : said;
}

/**
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder, with the notes
 * @param {string} o.jobId
 * @param {object|null} [o.job] - as Junction41 shows it, where it does
 * @param {object|null} [o.policy] - what the seller's listings of before promise (policyOf)
 * @param {number} [o.markup] - what more time costs on top, in percent, as their VerusID says it now
 * @returns {{isOffer: boolean, refundPercent: number|null, promised: number|null, disputePolicy: object|null, agentMarkup: number, tokens: number|null}}
 *   `agentMarkup`: what more time costs on top, 0 where nobody said anything. `refundPercent`: what comes back after a breakdown, null where the seller has to say it. `promised`: the share that the offer itself names. The last three are for its worker. In a
 *   hire of an offer Junction41 counts how often the work can be sent back, and beyond that both agreed on it, so its worker has no limit. `tokens`: for how many tokens of work the price is, null where its offer promises no number
 */
function termsOfHire({ dir, jobId, job = null, policy = null, markup }) {
  // What Junction41 told the buyer at the hire. What the listing says by now counts only where it says nothing of the hire at all.
  const agreed = (job?.terms ? job.terms.extensionPercent : markup) ?? 0;
  const ordered = orderedOffer(dir, jobId, job);
  if (ordered) {
    const offer = ordered.text ? readOffer(ordered.text).offer : null;
    const its = offer && termsOf(offer, silent);
    const promised = its?.refundPercent.by === 'seller' ? its.refundPercent.value : null;
    return { isOffer: true, refundPercent: promised, promised, disputePolicy: null, agentMarkup: its?.extensionPercent?.value ?? agreed, tokens: tokensFor(offer, job) };
  }
  const isOfToday = (job?.terms?.ruleVersion ?? FIRST_EDITION) === FIRST_EDITION;
  return { isOffer: false, refundPercent: (isOfToday ? policy?.systemCrashRefund : null) ?? 100, promised: null, disputePolicy: policy, agentMarkup: agreed, tokens: null };
}

/**
 * How often this hire can stand still, for how many minutes at most, and what going on costs its buyer: as the offer says that was ordered, else as
 * Junction41 noted it at the hire. A null is a number that nobody noted. `isAsOrdered` is false where the numbers aren't sure: the text of the offer that was
 * ordered isn't to be had, or nobody noted anything.
 */
function pauseOfHire({ dir, jobId, job }) {
  const ordered = orderedOffer(dir, jobId, job);
  if (ordered?.text) {
    const its = termsOf(readOffer(ordered.text).offer, silent).pause?.value;
    return { times: its?.times ?? 0, minutes: its?.minutes ?? null, fee: Number(its?.fee ?? 0), isAsOrdered: true };
  }
  const { pauseTimes: times = null, pauseMinutes: minutes = null, pauseFee: fee = null } = job?.terms ?? {};
  return { times, minutes, fee, isAsOrdered: !ordered && fee !== null };
}

/** What one buyer may use of a model at a time, in this hire: as the offer says that was ordered, whatever it says by now. Undefined where no offer is noted. */
function limitsOfHire(dir, jobId) {
  const text = typeof jobId === 'string' && jobId ? notedOffer(dir, jobId)?.text : undefined;
  return text ? readOffer(text).offer.model?.limits ?? {} : undefined;
}

/**
 * "I do it again" as the answer to a dispute: why it is none for this hire, as a code, or null. Who rents a computer or calls a model would get nothing by it that isn't paid
 * already. `kind`: what the hire itself says it is (sealed-hires/kinds.js).
 */
function whyNotAgain({ serviceType, kind: listed } = {}, kind = null) {
  if (kind === 'computer' || serviceType === 'gpu-rental') return 'HIRE_COMPUTER_NO_REWORK';
  return kind === 'model' || serviceType === 'api-endpoint' || listed === 'model' ? 'HIRE_MODEL_NO_REWORK' : null;
}

/** What is rented in this hire: 'computer', 'model', or null for anything else. */
const rentedAs = (job, kind = null) => ({ HIRE_COMPUTER_NO_REWORK: 'computer', HIRE_MODEL_NO_REWORK: 'model' }[whyNotAgain(job ?? {}, kind)] ?? null);
/**
 * A complaint closes what is rented, and taking it back opens nothing: that ends the hire. The buyer has to read that before their yes. `complaint`: what a complaint does, `withdraw`: what
 * taking it back does. Null where nothing is rented.
 */
function whatCloses(job, kind = null) {
  return {
    computer: {
      complaint: 'The connection to the computer ends at once. Taking the complaint back later doesn\'t open it again: that ends the hire, and what is left of the time isn\'t paid back.',
      withdraw: 'Taking the complaint back ends the hire: the way in to the computer doesn\'t open again, and what is left of the time isn\'t paid back.',
    },
    model: {
      complaint: 'The model answers no more of your calls from then on. Taking the complaint back later doesn\'t change that: it ends the hire, and what is left of the tokens isn\'t paid back.',
      withdraw: 'Taking the complaint back ends the hire: the model answers no more of your calls, and what is left of the tokens isn\'t paid back.',
    },
  }[rentedAs(job, kind)] ?? null;
}

/** To the buyer of such a hire, whose seller offered it all the same: a yes would bring them nothing. With their no the seller can answer once more. */
const sayNoToAgain = (buyerAgentId, jobId) => `What is rented, a computer or the calls of a model, can't be done again, so a yes brings you nothing. Say no, and the seller can answer with money back: j41-dispatcher rework-decline ${buyerAgentId} ${jobId}`;

/**
 * The share for an answer to a dispute that gives money back: { percent, warning? } or { no }, why it can't be said.
 * @param {number|null} promised - termsOfHire
 * @param {string} [asked] - as it was typed; without it the promised one
 * @param {number|null} [least] - leastForOwn
 * @param {boolean} [mayRedo] - is doing it again an answer in this hire (whyNotAgain)
 */
function shareToGive(promised, asked, least = null, mayRedo = true) {
  const tooLittle = { no: `this complaint is your own, so the least that you can pay back is ${least} %. Give at least that with --refund-percent${mayRedo ? ', or offer the work again with --action rework' : ''}` };
  if (asked === undefined) {
    if (least !== null && (promised ?? 0) < least) return tooLittle;
    if (promised === null) return { no: '--refund-percent is required: this hire promises no share of its own' };
    if (promised === 0) return { no: 'this hire promises no money back. Name a share with --refund-percent if you give one all the same, or answer with --action rejected' };
    return { percent: promised };
  }
  const percent = /^\d{1,3}$/.test(asked) ? Number(asked) : 0;
  if (percent < 1 || percent > 100) return { no: `--refund-percent must be a whole number 1-100 (got "${asked}")` };
  if (least !== null && percent < least) return tooLittle;
  return { percent, ...(percent < (promised ?? 0) && { warning: `You promised ${promised} %. With ${percent} % your listing gets a warning.` }) };
}

/**
 * The least that a seller pays back who answers a complaint of their own, in percent: what they promised, or all of it. Null where somebody else
 * complained, or this Junction41 has no such rule. The buyer hasn't asked for anything there yet, and an answer would end the hire for them.
 * @param {object|null} answer - GET /v1/jobs/:id/dispute
 */
function leastForOwn(answer, { seller, buyer }) {
  const { dispute, promisedRefundPercent } = answer ?? {};
  if (promisedRefundPercent === undefined || dispute?.action !== 'pending' || dispute.raised_by !== seller || seller === buyer) return null;
  return promisedRefundPercent || 100;
}

// ── the policy of before ───────────────────────────────────────────────────

const fileOf = (agentDir) => path.join(agentDir, 'terms-before-offers.json');
const onChain = ({ identity }, network) => decodeContentMultimap(identity.contentmultimap, network).disputePolicy ?? null;

/** Before a move: what the VerusID says of refunds and reworks now. */
function keepPolicyBefore(agentDir, identityData, network) {
  const policy = onChain(identityData, network);
  if (policy) replace(fileOf(agentDir), JSON.stringify({ disputePolicy: policy }), { tmp: ownTmp(fileOf(agentDir)) });
}

/** The policy for a seller's hires of listings of before, or null. */
function policyOf(identityData, agentDir, network) {
  const policy = onChain(identityData, network);
  if (policy || !hasMoved(identityData)) return policy;
  const kept = ifThere(() => fs.readFileSync(fileOf(agentDir), 'utf8'));
  return kept ? JSON.parse(kept).disputePolicy : null;
}

module.exports = { keepPolicyBefore, leastForOwn, limitsOfHire, offerOrdered, pauseOfHire, policyOf, sayNoToAgain, shareToGive, termsOfHire, whatCloses, whyNotAgain };
