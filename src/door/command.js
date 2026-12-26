'use strict';
/** `j41-dispatcher purchases list|show|cancel|raise`: what the owner's programs bought through the local door, from the running dispatcher. */
const { controlCall } = require('../control-client');
const { untrusted } = require('../untrusted');

const u = (v, max = 80) => untrusted(v == null ? '-' : String(v), max);
const WORDS = {
  pending_approval: 'waits for your yes', placed: 'ordered, the seller hasn\'t taken it yet', paying: 'being paid', working: 'the seller works on it', needs_answer: 'the program has to answer the seller',
  delivered: 'delivered, not accepted yet', disputed: 'in dispute', needs_owner: 'needs you', completed: 'done', refused: 'not bought', expired: 'nobody said yes in time', ended: 'over',
};

function lineOf(p) {
  const why = p.reason ? `, ${u(p.reason)}${p.cause ? ` (${u(p.cause)})` : ''}` : '';
  return `${p.id}  ${u(p.harness.name || p.harness.id)}  ${p.kind === 'data' ? `data ${u(p.datasetId)}` : 'work'} from ${u(p.sellerName || p.seller)}  ${u(p.total)} ${u(p.currency ?? '')}  ${WORDS[p.state] ?? u(p.state)}${why}`;
}

function detailsOf(p) {
  const rows = [
    ['asked by', `${u(p.harness.name || p.harness.id)}, paid by ${u(p.buyerAgent)}`], ['listing', `${u(p.listingName)} (${u(p.listingId)})`], ['job', u(p.jobId)],
    ['price', `${u(p.price)} + fee ${u(p.fee)} = ${u(p.total)} ${u(p.currency ?? '')}, spent ${u(p.spent)} of at most ${u(p.maxTotal)}`], ['who reads it', p.sealed === null ? '-' : p.sealed ? 'only you and the seller' : 'Junction41 too'],
    ['check until', u(p.reviewUntil)], ...p.asks.map((a) => ['the seller asks', `${u(a.what)}, ${u(a.total)} ${u(a.currency)} with the fee`]), ...p.files.map((f) => ['file', `${u(f.name, 200)} (${f.size} bytes)`]),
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
      const all = await (o.all ? controlCall('GET', '/v1/owner/purchases', null, opts) : controlCall('GET', '/v1/owner/purchases?state=open', null, opts));
      if (o.json) io.log(JSON.stringify(all, null, 2));
      if (!all.length) say(o.all ? 'No program has bought anything.' : 'No purchase is open. `j41-dispatcher purchases list --all` shows those that are over.');
      for (const p of all) say(lineOf(p));
      if (all.length === 50) say('These are the newest 50, and there may be more.');
      return all;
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
