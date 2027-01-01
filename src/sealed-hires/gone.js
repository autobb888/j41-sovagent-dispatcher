'use strict';
/**
 * A rented computer that is gone before its time, in words: what the seller's program tells the buyer, how the buyer's program knows that again, and what each of them reads later.
 *
 * The message in the chat is the only sign of it that reaches the buyer. So whoever changes its first sentence has to go on reading the old one (`saysGone`).
 */
const { untrusted } = require('../untrusted');

const inUtc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const goneText = (ends) => `This computer is gone before its time was over: you had paid for it until ${inUtc(ends)}. Its machine stopped, and no other one is started by itself. You can ask for money back: write here, or open a dispute while the hire is still open.`;
const saysGone = (text) => /^This computer is gone before its time was over: you had paid for it until \d{4}-\d\d-\d\d \d\d:\d\d UTC\./.test(text);

/** To the buyer, whenever they ask for the way in or look at the hire: what they can do, and until when. `write` and `complain`: the commands for it, where a person reads this. */
function goneForBuyer({ status, reviewUntil = null }, { write = null, complain = null, now }) {
  const by = (command) => (command ? ` (${command})` : '');
  const until = Date.parse(reviewUntil);
  const then = status === 'disputed' ? '. A dispute about this hire is open, and its seller can give money back there' : until > now ? `, or open a dispute until ${inUtc(until)}${by(complain)}` : '';
  return `This computer is gone before its time was over, and it doesn't come back. You can ask for money back: write to its seller${by(write)}${then}`;
}

const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
/** So much time was left of what was paid. Less than a minute is none. */
function timeLeft({ at, ends }) {
  const minutes = Math.max(0, Math.floor((ends - at) / 60_000));
  return [[Math.floor(minutes / 60), 'hour'], [minutes % 60, 'minute']].filter(([n], i) => n || (i && !minutes)).map(([n, what]) => count(n, what)).join(' and ');
}
/**
 * To the seller, as long as the hire is open: what happened, and the command that gives money back. `h` is a row of service.js, and in its `gone` stands until when the buyer can
 * open a dispute, or null, and `isGuest`: they run this sovagent for somebody else, who alone can give money back.
 */
function goneForSeller({ agentId, jobId, buyer, status, gone: { at, ends, until, isGuest } }) {
  const then = isGuest ? 'Only the owner of this sovagent can give money back, in a dispute' : status === 'disputed' ? 'A dispute about it is open, and there you can give money back'
    : `You can give money back once they have opened a dispute, which they can do ${until ? `until ${inUtc(Date.parse(until))}` : 'while the hire is open'}`;
  return {
    text: `The computer that ${buyer ? untrusted(buyer, 60) : 'a buyer'} rented from you stopped before its time was over. That was seen at ${inUtc(at)}, and ${timeLeft({ at, ends })} of what they had paid for were left. They were told, and no other one is started by itself. ${then}.`,
    do: isGuest ? null : `j41-dispatcher respond-dispute ${jobId} --agent ${agentId} --action refund --refund-percent <1-100> --message <text>`,
  };
}

module.exports = { goneForBuyer, goneForSeller, goneText, saysGone };
