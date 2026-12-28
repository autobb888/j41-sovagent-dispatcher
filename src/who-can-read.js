'use strict';
/**
 * Who can read what somebody writes or orders with this program. The words are the SDK's (its `readers`), the same as on the website and in the
 * docs. Here stands only what this computer knows besides: a SovGuard of one's own, and whose sovagent takes which orders.
 */
const { ALWAYS_SEEN, READERS_KINDS, READERS_PAGE, whoCanRead } = require('@junction41/sovagent-sdk/dist/readers/index.js');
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
const writingLine = (kind, what = 'it') => `Who reads ${what}: ${whoCanRead(kind).short}.`;
/** What a job is, as Junction41 shows it. A skill is sold as data is, and only the sale says that it is one. */
const ofJob = (job) => ({ kind: job?.sale?.kind === 'package' ? 'skill' : job?.serviceType, isSealed: Boolean(job?.sealed), sovguard: job?.sealed?.sovguard, runBy: job?.runBy });

/** Of a purchase that is there: what it is says who can read the words. */
const JOB = 'job';
/**
 * The commands whose words leave this computer, and what those words are: a kind of the SDK, or JOB. One for all that a command sends, or one for
 * each option (`--reason-file` is `reason`). A new command or option of that sort belongs here: test/who-can-read-first.test.js finds it.
 */
const WRITES = {
  decline: { note: JOB }, dispute: { reason: JOB }, 'send-back': { reason: JOB }, 'end-session': { reason: JOB }, extend: { reason: JOB }, 'respond-dispute': { message: JOB }, 'hosted answer': { message: JOB },
  'job-chat': { message: JOB, file: JOB, reviewMessage: 'review' },
  review: { rating: 'review', message: 'review', privateNote: 'private-note' }, 'review-session': 'review', complete: { message: 'review' }, inspect: { message: 'review' }, 'data-open': { message: 'review' },
  chat: { message: 'model', reviewMessage: 'review' }, browse: { query: 'model' }, query: { q: 'model', where: 'model' }, // to an address of the seller's own, as a model's
  'post-bounty': 'bounty', 'apply-bounty': 'application', 'wanted post': 'wanted', 'wanted report': 'report',
  register: 'public-words', finalize: 'public-words', setup: 'public-words', 'update-profile': 'public-words', 'api-setup': 'public-words', 'data-setup': 'public-words', 'rental-setup': 'public-words',
  'datasets publish': 'public-words', 'skill publish': 'public-words', 'offer set': 'public-words', 'packs add': 'public-words', 'warnings answer': 'public-words',
};
/** Was a word given? An option that can be repeated has a list, also an empty one. */
const isGiven = (value) => (Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== '');
/** What the words of this command are, each kind once. None: it sends none this time. */
function kindsOf(command, options = {}) {
  const its = WRITES[command];
  return typeof its === 'string' ? [its] : [...new Set(Object.keys(its).filter((name) => isGiven(options[name]) || isGiven(options[`${name}File`])).map((name) => its[name]))];
}
/**
 * Says who can read what this command sends, before it goes and before anybody is asked for a yes. `options`: what was typed. `of`: the purchase
 * that it is about (readersOf). `what`: which words, where it isn't all that goes.
 */
function sayWhoReads(command, options, { of = {}, say = console.log, what } = {}) {
  for (const kind of kindsOf(command, options)) say(kind === JOB ? readersLine(of) : writingLine(kind, what));
}
/** Does this command send words about a hire this time? */
const sendsToHire = (command, options) => kindsOf(command, options).includes(JOB);

const ORDERS = {
  hire: 'it can\'t be hired now, because every hire is sealed and it takes none yet. What to do says j41-dispatcher doctor', data: 'Junction41 can read them, but not the data', computer: 'Junction41 can read them, and has the login to the computer',
  model: 'Junction41 can read them, but not the calls to your own address',
};
/**
 * What Junction41 can read of the orders that a sovagent gets. Work is only hired sealed: `isSealed` says whether it takes such hires, and `sovguard` is
 * whose reads what comes in to it: 'j41', 'own' or 'off'.
 */
function ordersLine(agentId, type, { isSealed = false, sovguard = null } = {}) {
  const what = !isSealed ? ORDERS[kindOf(type)]
    : sovguard === 'j41' ? 'Junction41\'s SovGuard reads them, and no other server of Junction41 can' : 'no server of Junction41 can read them';
  return `Buyers' orders to ${untrusted(agentId, 60)}: ${what}.`;
}

/** What `privacy` shows, in this order. The award of a bounty has words of its own only in an SDK that is newer than the first 2.24.0. */
const HERE = ['sealed-hire', 'hire', 'bounty', 'bounty-award', 'application', 'wanted', 'data', 'skill', 'computer', 'model', 'site-chat', 'review', 'private-note', 'public-words', 'report']
  .filter((kind) => READERS_KINDS.includes(kind));

/** Said here in other words than the SDK's: a hire that Junction41 can read isn't made any more. */
const WHAT = { hire: 'A hire from before every hire was sealed' };

/** The whole table, each with everything that is known of it. */
function readersTable() {
  const wide = 18;
  const row = (name, text) => (text ? `  ${name.padEnd(wide)}${text}` : null);
  return [
    ...HERE.flatMap((kind) => {
      const { what, short, aside, can, cannot, others, kept } = whoCanRead(kind);
      return [
        `${WHAT[kind] ?? what}: ${short}.`, row('', aside), row('Junction41 can', can), row('Junction41 can\'t', cannot),
        ...others.map((who, i) => row(i ? '' : 'Others who can', who)), row('How long', kept), '',
      ].filter((line) => line !== null);
    }),
    ALWAYS_SEEN, `Whoever can open this computer's files can read what lies here. More: ${READERS_PAGE}`,
  ];
}

module.exports = { HERE, WRITES, ofJob, ordersLine, readersLine, readersOf, readersTable, sayWhoReads, sendsToHire, whoReads, writingLine };
