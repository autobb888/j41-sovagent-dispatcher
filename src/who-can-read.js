'use strict';
/**
 * Who can read what somebody writes or orders with this program. The words are the SDK's (its `readers`), the same as on the website and in the
 * docs. Here stands only what this computer knows besides: a SovGuard of one's own, and whose sovagent takes which orders.
 */
const { ALWAYS_SEEN, READERS_PAGE, whoCanRead } = require('@junction41/sovagent-sdk/dist/readers/index.js');
const { untrusted } = require('./untrusted');

/** By the type of a listing, or the kind of a sovagent. Every other is work. */
const KINDS = { dataset: 'data', data: 'data', skill: 'skill', 'gpu-rental': 'computer', compute: 'computer', 'api-endpoint': 'model', model: 'model' };
const kindOf = (type) => (Object.hasOwn(KINDS, type ?? '') ? KINDS[type] : 'hire');

/**
 * Who can read a purchase, as lines. `kind`: the listing's type. In a sealed hire `sovguard` says for which side Junction41's is on (`toBuyer`,
 * `toSeller`). Whoever has one of their own sees that too, `mine`, and before an order also that the seller has one, `theirs`. `runBy`: who runs the
 * seller for its owner, where somebody does ({ hostName, ownerName }): they can read all of it, sealed or not.
 */
function readersOf({ kind: type, isSealed, sovguard, runBy = null }) {
  const kind = isSealed && kindOf(type) === 'hire' ? 'sealed-hire' : kindOf(type); // data and the rest are never a sealed hire
  const { toBuyer, toSeller, mine, theirs } = (kind === 'sealed-hire' && sovguard) || {};
  const { short, aside } = whoCanRead(kind, {
    sovguard: toBuyer && toSeller ? 'both' : toBuyer ? 'buyer' : toSeller ? 'seller' : 'none', runBy: runBy && { host: untrusted(runBy.hostName ?? runBy.host, 80), owner: untrusted(runBy.ownerName ?? runBy.owner, 80) },
  });
  return [
    short, aside.replace(/\.$/, ''),
    mine === 'own' && 'Your own SovGuard reads what comes in to you', theirs === 'own' && 'The seller\'s own SovGuard reads what you send',
  ].filter(Boolean);
}
const whoReads = (purchase) => readersOf(purchase).join('. ');
/** The line before a person writes or agrees. */
const readersLine = (purchase) => `Who reads it: ${whoReads(purchase)}.`;
/** The same for what isn't a purchase: a kind of the SDK. */
const writingLine = (kind) => `Who reads it: ${whoCanRead(kind).short}.`;
/** What a job is, as Junction41 shows it. */
const ofJob = (job) => ({ kind: job?.serviceType, isSealed: Boolean(job?.sealed), sovguard: job?.sealed?.sovguard, runBy: job?.runBy });

const ORDERS = {
  hire: 'Junction41 can read them', data: 'Junction41 can read them, but not the data', computer: 'Junction41 can read them, and has the login to the computer',
  model: 'Junction41 can read them, but not the calls to your own address',
};
/**
 * What Junction41 can read of the orders that a sovagent gets. `isSealed`: it takes sealed hires, and `sovguard` is whose reads what comes in to it:
 * 'j41', 'own' or 'off'. `onlySealed`: nothing is done here for a hire that isn't.
 */
function ordersLine(agentId, type, { isSealed = false, sovguard = null, onlySealed = false } = {}) {
  const what = !isSealed ? ORDERS[kindOf(type)]
    : `${sovguard === 'j41' ? 'Junction41\'s SovGuard reads them, and no other server of Junction41 can' : 'no server of Junction41 can read them'}${onlySealed ? '' : '. One that comes unsealed it can read'}`;
  return `Buyers' orders to ${untrusted(agentId, 60)}: ${what}.`;
}

/** What `privacy` shows, in this order. */
const HERE = ['hire', 'sealed-hire', 'bounty', 'application', 'bounty-hire', 'data', 'skill', 'computer', 'model', 'site-chat', 'review', 'private-note', 'public-words'];

/** The whole table, each with everything that is known of it. */
function readersTable() {
  const wide = 18;
  const row = (name, text) => (text ? `  ${name.padEnd(wide)}${text}` : null);
  return [
    ...HERE.flatMap((kind) => {
      const { what, short, aside, can, cannot, others, kept } = whoCanRead(kind);
      return [
        `${what}: ${short}.`, row('', aside), row('Junction41 can', can), row('Junction41 can\'t', cannot),
        ...others.map((who, i) => row(i ? '' : 'Others who can', who)), row('How long', kept), '',
      ].filter((line) => line !== null);
    }),
    ALWAYS_SEEN, `Whoever can open this computer's files can read what lies here. More: ${READERS_PAGE}`,
  ];
}

module.exports = { HERE, ofJob, ordersLine, readersLine, readersOf, readersTable, whoReads, writingLine };
