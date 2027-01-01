'use strict';
/** `j41-dispatcher purchases list|show|cancel|raise`: what the owner's programs bought through the local door, from the running dispatcher. */
const { controlCall } = require('../control-client');
const { untrusted, untrustedLines } = require('../untrusted');
const { SAME_OWNER, ownerWords } = require('../helpers/errors');
const { marked } = require('../warning-mark');
const { isRented, workOrUse } = require('./access');

const u = (v, max = 80) => untrusted(v == null ? '-' : String(v), max);
const WORDS = {
  pending_approval: 'waits for your yes', placed: 'ordered, the seller hasn\'t taken it yet', paying: 'being paid', working: 'the seller works on it', needs_answer: 'the program has to answer the seller',
  delivered: 'delivered, not accepted yet', disputed: 'in dispute', needs_owner: 'needs you', completed: 'done', refused: 'not bought', expired: 'nobody said yes in time', ended: 'over',
};

/** What is rented is there to be used, and nobody has to accept it. */
const isReady = (p) => isRented(p.kind) && p.state === 'delivered';
const UNTIL = { compute: 'rented until', model: 'can be used until' };

function lineOf(p) {
  const words = ownerWords(p);
  const why = p.reason ? `, ${u(p.reason)}${p.cause ? ` (${u(p.cause)}${words ? `: ${words}` : ''})` : ''}` : '';
  const isAway = p.state === 'working' && p.notHereSince;
  const is = isReady(p) ? 'ready' : isAway ? (isRented(p.kind) ? 'ready, and its way in isn\'t here yet' : 'delivered, and not here yet') : WORDS[p.state] ?? u(p.state);
  return `${p.id}  ${u(p.harness.name || p.harness.id)}  ${p.datasetId ? `${u(p.kind)} ${u(p.datasetId)}` : workOrUse(p.kind)} from ${u(p.sellerName || p.seller)}  ${u(p.total)} ${u(p.currency ?? '')}  ${marked(`${is}${why}`, p.warning)}`;
}

const REVIEW = { waiting: 'waits for your yes: j41-dispatcher approvals', sending: 'isn\'t with Junction41 yet, and is sent again by itself', sent: 'is with Junction41', refused: 'you said no', not_possible: 'wasn\'t taken, and there can\'t be one any more' };

function detailsOf(p) {
  const rows = [
    ...(p.fault === 'belongs' ? [['why', SAME_OWNER]] : []),
    ['asked by', `${u(p.harness.name || p.harness.id)}, paid by ${u(p.buyerAgent)}`], ['listing', `${u(p.listingName)} (${u(p.listingId)})`], ['job', u(p.jobId)],
    ['price', `${u(p.price)} + fee ${u(p.fee)} = ${u(p.total)} ${u(p.currency ?? '')}, spent ${u(p.spent)} of at most ${u(p.maxTotal)}`], ['who can read it', p.readers ? p.readers.join('. ') : '-'],
    ...(p.reviewUntil || !UNTIL[p.kind] ? [[UNTIL[p.kind] ?? 'check until', u(p.reviewUntil)]] : []), ...(p.disputeFrom ? [['promised until', `${u(p.disputeFrom)}, and then it can be disputed anew`]] : []), ...p.asks.map((a) => ['the seller asks', `${u(a.what)}, ${u(a.total)} ${u(a.currency)} with the fee`]), ...p.files.map((f) => ['file', `${u(f.name, 200)} (${f.size} bytes)`]),
    ...(p.review ? [['review', `${u(p.review.rating)} of 5 stars, ${REVIEW[p.review.state] ?? u(p.review.state)}${p.review.cause ? ` (${u(p.review.cause)})` : ''}${p.review.text ? `  «${untrustedLines(p.review.text).replace(/\n/g, ' ')}»` : ''}`]] : []),
    ...p.paid.map((x) => ['paid', `${u(x.amount)} ${u(x.what)} ${u(x.txid)}`]), ['program\'s words', p.text ? `«${u(p.text, 2000)}»` : '-'],
  ];
  const wide = Math.max(...rows.map(([name]) => name.length));
  return rows.map(([name, value]) => `  ${name.padEnd(wide)}  ${value}`);
}

/** @returns {Promise<object|object[]>} what was printed, as data */
async function runPurchasesCommand(action = 'list', args = [], o = {}, io = console, opts = {}) {
  const id = args[0];
  const say = (line) => { if (!o.json) io.log(line); };
  const named = () => { if (!/^pur_[0-9a-f]{32}$/.test(String(id))) throw new Error('Name the purchase, as `j41-dispatcher purchases` lists it: pur_…'); return id; };
  const one = (p) => {
    say(lineOf(p));
    for (const line of detailsOf(p)) say(line);
    if (o.json) io.log(JSON.stringify(p, null, 2));
    return p;
  };
  switch (action) {
    case 'list': {
      const at = o.next === undefined ? '' : `cursor=${encodeURIComponent(o.next)}`;
      const { data: all, next, unreadable } = await (o.all ? controlCall('GET', `/v1/owner/purchases?${at}`, null, { ...opts, whole: true }) : controlCall('GET', `/v1/owner/purchases?state=open&${at}`, null, { ...opts, whole: true }));
      if (o.json) io.log(JSON.stringify({ items: all, next, unreadable }, null, 2));
      if (!all.length) say(o.all ? 'No program has bought anything.' : 'No purchase is open. `j41-dispatcher purchases list --all` shows those that are over.');
      for (const p of all) say(lineOf(p));
      if (next) say(`There are more: j41-dispatcher purchases list${o.all ? ' --all' : ''} --next ${next}`);
      for (const file of unreadable) say(`The file of a purchase can't be read, and it stands still until you put it back from a copy: ${u(file, 300)}`);
      return { items: all, next, unreadable };
    }
    case 'show': return one(await controlCall('GET', `/v1/owner/purchases/${named()}`, null, opts));
    case 'cancel': return one(await controlCall('POST', `/v1/owner/purchases/${named()}/cancel`, {}, opts));
    case 'raise': {
      if (!o.maxTotal) throw new Error('purchases raise <purchase> --max-total <coins>');
      const p = await controlCall('POST', `/v1/owner/purchases/${named()}/raise`, { maxTotal: String(o.maxTotal) }, opts);
      return one(p);
    }
    default: throw new Error(`Unknown purchases action ${action}: list | show | cancel | raise`);
  }
}

module.exports = { runPurchasesCommand, lineOf, WORDS };
