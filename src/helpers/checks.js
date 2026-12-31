'use strict';
/**
 * What is looked at before a sovagent hires another for one of its hires, as far as it can be said without asking anybody. host.js asks, and says why
 * not (errors.js). Sums are texts, as an offer has them, and are counted in their smallest units.
 */
const { fixed, satsOf } = require('../door/money');

/** The state of a hire in which its sovagent works. */
const AT_WORK = new Set(['accepted', 'in_progress', 'rework']);
/** A helper whose listing says nothing of its length is hired for an hour, as Junction41 has it. */
const HOUR_MIN = 60;

const lower = (a, b) => (satsOf(a) < satsOf(b) ? a : b);
/** The sums that count: those of the day of the hire, which its buyer read, or those of now where they are lower. Null where either has none. */
const lowerOf = (then, now) => then && now && { perHire: lower(then.perHire, now.perHire), perDay: lower(then.perDay, now.perDay) };

/** What a purchase cost or may still cost, fee and all. One that ended before anything was paid cost nothing. A refund doesn't make room for another one. */
const costOf = (p) => (p.paid.length ? satsOf(p.spent) : p.endedAt ? 0n : satsOf(p.offer.total));
/** Does one more for `total` stay within `perHire`, together with all the others of the same hire? */
const isWithin = (perHire, others, total) => others.reduce((sum, p) => sum + costOf(p), satsOf(total)) <= satsOf(perHire);
/** What is left of `perHire`, as a text. */
function leftOf(perHire, others) {
  const left = satsOf(perHire) - others.reduce((sum, p) => sum + costOf(p), 0n);
  return fixed(left > 0n ? left : 0n);
}

/** Is it still open whether its payment left? For a while the door keeps such a purchase where it was, and then it is its owner's. */
const isPaymentUnknown = (p) => (p.state === 'placed' || p.state === 'paying') && p.cause === 'PAY_UNKNOWN';
/**
 * It is hired, and nobody can say now what becomes of it: what it delivered can't be checked or had here, or whether its payment left isn't known. A helper at
 * work that only has some trouble (`cause`) isn't meant: a message that nobody has checked yet, or a second yes that differs. Else a helper could keep its
 * hirer from every other one.
 */
const isHanging = (p) => p.state === 'needs_owner' || (p.state === 'working' && Boolean(p.notHereSince)) || isPaymentUnknown(p);

/**
 * Everybody who could be behind an identity: itself, the addresses of its keys, and who may revoke it or give it other keys. `common`: accounts that stand
 * behind many, so that sharing them says nothing (Junction41's own).
 * @param {{iAddress: string, identity: object}} found - as the chain source gives it
 */
function circleOf({ iAddress, identity, state }, common = []) {
  const keys = identity.primaryaddresses ?? state?.primaryaddresses ?? [];
  return [iAddress, ...keys, identity.revocationauthority, identity.recoveryauthority].filter((who) => who && !common.includes(who));
}
const isTied = (one, others) => one.some((who) => others.includes(who));

/** Would a helper that starts now be done before the hire ends? Where nobody knows the end, nobody can say yes. */
const isInTime = ({ minutes, endsAt, now }) => Date.parse(endsAt) >= now + (minutes ?? HOUR_MIN) * 60_000;

/**
 * Whose words a worker has last, once it has this one too: the number of a message of the buyer's own without a file, null for what somebody else may
 * have put into it (a file, what a helper wrote or sent, a reason or work that was sent back), undefined where it changes nothing.
 */
function turnOf({ step, message }) {
  if (message) return message.kind === 'chat' && !message.files?.length ? message.no : null;
  return ['helper_says', 'again'].includes(step.what) || (step.what === 'helper' && step.files.length > 0) ? null : undefined;
}

/** Does this text say who somebody is? `name`: as the node has it, `carol.agentplatform.VRSCTEST@`. A name of one word only counts with its `@`: without, it may be any word.
 * A longer name that ends the same way is somebody else: `alice.sovagent@` isn't `ice.sovagent@`. */
function namesOne(text, { iAddress, name }) {
  const said = text.toLowerCase();
  if (said.includes(iAddress.toLowerCase())) return true;
  const own = String(name ?? '').toLowerCase().replace(/(\.vrsc(test)?)?@$/, '');
  if (!own) return false;
  const letter = '[\\p{L}\\p{N}_-]';
  const itself = own.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<!${letter}\\.?)${itself}${own.includes('.') ? `(?!${letter})` : '@'}`, 'u').test(said);
}

module.exports = { AT_WORK, circleOf, isHanging, isInTime, isTied, isWithin, leftOf, lowerOf, namesOne, turnOf };
