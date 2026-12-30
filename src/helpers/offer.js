'use strict';
/**
 * For how much a sovagent may hire helpers, as its owner sets it: two sums in the listing itself (`offer set --helpers-per-hire --helpers-per-day`), where
 * buyers read them. Without both it hires nobody, and none of the two has a number of ours.
 */
const { helperLimits, lengthWords, offerMinutes, readOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { satsOf } = require('../door/money');

const refuse = (message, code = 'OFFER_REFUSED') => Object.assign(new Error(message), { code, exitCode: 1 });
const OFF = 'off';
const FLAGS = {
  helpersPerHire: { flag: '--helpers-per-hire', sum: 'perHire', about: 'for how much it may hire other sovagents as helpers in one hire, all of them together, with Junction41\'s fee' },
  helpersPerDay: { flag: '--helpers-per-day', sum: 'perDay', about: 'for how much a day it may hire helpers in this listing, over all its hires, with Junction41\'s fee' },
};
const TAKES = `a sum, or "${OFF}" for no helpers`;

/** The sums in these options, as typed: { perHire?, perDay? }, null for none any more, undefined where nothing is said. */
function sumsIn(options) {
  const said = Object.keys(FLAGS).filter((name) => options[name] !== undefined);
  if (!said.length) return undefined;
  const typed = (name) => String(options[name]).trim();
  const isOff = (name) => typed(name).toLowerCase() === OFF;
  const off = said.find(isOff);
  if (!off) return Object.fromEntries(said.map((name) => [FLAGS[name].sum, typed(name)]));
  const other = said.find((name) => !isOff(name));
  if (other) throw refuse(`${FLAGS[off].flag} off takes both sums away, so ${FLAGS[other].flag} can't have one.`);
  return null;
}

const flagOf = (sums) => Object.values(FLAGS).find(({ sum }) => sums === null || sums[sum] !== undefined).flag;

/** The offer with these sums. One alone changes that one of two that can be read; what can't be read goes as a whole. */
function withSums(offer, sums, kind) {
  if (sums === undefined) return offer;
  if (!offer.agent) throw refuse(`${flagOf(sums)} isn't for a listing of the kind ${kind}: only a sovagent that works hires helpers.`);
  const { helpers, ...agent } = offer.agent;
  if (sums === null) return { ...offer, agent };
  const both = { ...(isReadable(offer) ? helpers : {}), ...sums };
  if (both.perHire === undefined || both.perDay === undefined) {
    throw refuse(`It needs both: ${FLAGS.helpersPerHire.flag}, for all helpers of one hire together, and ${FLAGS.helpersPerDay.flag}, for this listing over all its hires.`);
  }
  return { ...offer, agent: { ...agent, helpers: { perHire: both.perHire, perDay: both.perDay } } };
}

/** Can what an offer says of helpers be read? Also where it says nothing. */
function isReadable(offer) {
  const read = readOffer(Buffer.from(JSON.stringify(offer), 'utf8').toString('hex'));
  return !read.ok || !read.unknown.includes('agent.helpers');
}
const UNREADABLE = `can't be read here, so it hires none. To write it anew: ${FLAGS.helpersPerHire.flag} and ${FLAGS.helpersPerDay.flag}, or ${OFF}.`;

/** What `writeOffer` refused in them, for the seller. */
function wrongSum(field) {
  const its = Object.values(FLAGS).find(({ sum }) => field === `agent.helpers.${sum}`);
  return its ? `${its.flag} takes a sum above 0 and at most 1,000,000, with a point and at most 8 decimals, or ${OFF}` : `what it says of helpers can't be read here. Say it anew: ${FLAGS.helpersPerHire.flag} and ${FLAGS.helpersPerDay.flag}, or ${OFF}`;
}

/** Sums that weren't there like that need a wallet that pays: a buyer is asked about helpers only where one can be hired. */
function needsWallet({ was, offer }, { sovagent, wallet }) {
  const its = offer.agent?.helpers;
  if (its === undefined || wallet || JSON.stringify(its) === JSON.stringify(was?.offer?.agent?.helpers)) return;
  throw refuse(`First say which VerusID of yours pays the helpers: j41-dispatcher helpers ${sovagent} --wallet <buyer>. Nothing was written.`, 'HELPERS_NO_WALLET');
}

const isFree = (offer) => !(offer.price ?? []).some((p) => Number(p.amount) > 0);

/**
 * Can a buyer who owns a helper get their money back that way? Who owns what can only be looked for where it stands on the chain. With a sum for a hire that is as
 * high as the price, all but the two fees comes back to them.
 */
function givesBack(offer, coin) {
  const sum = offer && helperLimits(offer)?.perHire;
  const price = sum && (offer.price ?? []).find((p) => p.currency === coin)?.amount;
  return Boolean(price) && satsOf(sum) >= satsOf(price);
}
const GIVES_BACK = 'A buyer who also owns a helper can get back nearly all that they paid for a hire of this listing, or more than that.';

/** What its seller reads of the sums that this offer has, or has no more. Where they stay as they are, only what another price makes of them. */
function sumsLines({ was, offer }, { wallet, coin }) {
  const [before, now] = [was?.offer?.agent?.helpers, offer.agent?.helpers];
  const back = givesBack(offer, coin) ? [GIVES_BACK] : [];
  if (JSON.stringify(before) === JSON.stringify(now)) return givesBack(was?.offer, coin) ? [] : back;
  if (now === undefined) return ['It hires no helpers any more. Those that are hired already go on.'];
  if (isFree(offer)) return ['This listing costs nothing, so it hires no helpers: one is hired only once the buyer\'s payment is in a block. The two sums count when the listing has a price.'];
  const { perHire, perDay } = helperLimits(offer);
  return [
    `It may hire other sovagents as helpers, in a hire whose buyer allows it: for at most ${perHire} ${coin} in one hire, all its helpers together, and for at most ${perDay} ${coin} a day in this listing, over all its hires.`,
    'Junction41\'s fee is in both. A day goes from midnight to midnight by the clock of this computer. Each computer counts its own day: where a sovagent runs on two, it can spend the sum twice.',
    `${wallet} pays them, from its own money. Helpers can cost more than a hire brings in.`,
    ...back,
    'The buyer reads in the chat whom it hires, what that costs you, and every word that it writes to a helper.',
    `One hire of this listing takes ${lengthWords(offerMinutes(offer) ?? 60)}. A helper is hired only if its own time is over before that.`,
  ];
}

module.exports = { FLAGS, GIVES_BACK, TAKES, UNREADABLE, givesBack, isReadable, needsWallet, sumsIn, sumsLines, withSums, wrongSum };
