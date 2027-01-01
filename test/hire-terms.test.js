'use strict';
/** What a seller owes for one hire, by the words that its buyer ordered: the share after a breakdown, and what a worker is told. */
process.env.NODE_ENV = 'test';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hire-terms-home-')); // cli.js keeps its files under it
const test = require('node:test');
const assert = require('node:assert/strict');
const { writeOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { silent } = require('../src/junction41-rules');
const { keepPolicyBefore, leastForOwn, limitsOfHire, pauseOfHire, policyOf, shareToGive, termsOfHire } = require('../src/hire-terms');
const { keepBuyer } = require('../src/refund-payee');
const { partyOf } = require('../src/job-parties');
const { textAdditions } = require('../src/onchain-listing');
const { movedData, REVIEW } = require('./helpers/offers');
const { newBuyer, newJob, offerFacts, NETWORK } = require('./helpers/signed-hire');

const folder = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hire-terms-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const buyer = newBuyer();
const OLD = { systemCrashRefund: 40, maxReworkCycles: 2 };
const offerWith = (terms, more = {}) => ({ ...REVIEW, ...(terms && { terms }), ...more });
/** A hire of this offer, as Junction41 shows it. */
function hireOf(offer, more = {}) {
  const { value, ...order } = offerFacts(offer);
  return newJob({ buyer, order, terms: { form: 'offer', ruleVersion: '0', offerId: offer.id, sha256: order.termsHash, text: value }, ...more });
}
const share = (o) => termsOfHire({ policy: OLD, ...o }).refundPercent;

test('after a breakdown the buyer gets what the offer says: the promised share, nothing for a 0, and what the seller says then where it says nothing', (t) => {
  const dir = folder(t);
  for (const [terms, percent, promised] of [[{ refundPercent: 50 }, 50, 50], [{ rework: 1 }, null, null], [null, null, null], [{ refundPercent: 0 }, 0, 0], [{ refundPercent: 100 }, 100, 100]]) {
    const job = hireOf(offerWith(terms));
    const its = termsOfHire({ dir, jobId: job.id, job, policy: OLD });
    assert.deepEqual([its.isOffer, its.refundPercent, its.promised], [true, percent, promised], JSON.stringify(terms));
  }
});

test('systemCrashRefund counts for a hire of a listing of before, and for none that was made under a newer edition of the rules', (t) => {
  const dir = folder(t);
  const entry = (ruleVersion) => newJob({ buyer, terms: ruleVersion && { form: 'entry', ruleVersion, sha256: null, text: null } });
  assert.deepEqual([undefined, '0', '2027-02-01'].map((v) => share({ dir, jobId: 'job-1', job: entry(v) })), [40, 40, 100]);
  assert.equal(share({ dir, jobId: 'job-1', job: null }), 40, 'Junction41 doesn\'t answer');
  assert.equal(share({ dir, jobId: 'job-1', job: null, policy: null }), 100);
  assert.equal(share({ dir, jobId: 'job-1', job: entry('0'), policy: { systemCrashRefund: 0 } }), 0);
});

test('what was ordered is kept with the note of the buyer: a new offer, and another text from Junction41, change nothing', (t) => {
  const dir = folder(t);
  const job = hireOf(offerWith({ refundPercent: 50 }));
  keepBuyer(dir, job);
  const other = writeOffer(offerWith({ refundPercent: 10 }));
  assert.equal(partyOf(dir, 'taken', job.id).offer.text, job.terms.text);
  for (const later of [null, { id: job.id }, { ...job, terms: { ...job.terms, text: other } }, { ...job, terms: null }]) assert.equal(share({ dir, jobId: job.id, job: later }), 50);
});

test('a text that isn\'t the one of the order doesn\'t count: then the seller says how much comes back', (t) => {
  const dir = folder(t);
  const job = hireOf(offerWith({ refundPercent: 50 }));
  job.terms.text = writeOffer(offerWith({ refundPercent: 0 }));
  assert.deepEqual([share({ dir, jobId: job.id, job }), termsOfHire({ dir, jobId: job.id, job }).promised], [null, null]);
  keepBuyer(dir, job);
  assert.deepEqual([share({ dir, jobId: job.id, job: null }), termsOfHire({ dir, jobId: job.id, job: null }).isOffer], [null, true], 'and that it was an offer is kept');
});

test('a worker does what both agreed on in a hire of an offer, however often, and takes the offer\'s share on more tokens', (t) => {
  const dir = folder(t);
  const job = hireOf(offerWith({ rework: 1 }));
  assert.deepEqual([termsOfHire({ dir, jobId: job.id, job, policy: OLD, markup: 9 })].map((x) => [x.disputePolicy, x.agentMarkup]), [[null, 1]]);
  const bare = hireOf(offerWith(null, { agent: { length: '60m' } }));
  assert.equal(termsOfHire({ dir, jobId: bare.id, job: bare, markup: 9 }).agentMarkup, silent.extensionPercent);
  const before = newJob({ buyer });
  assert.deepEqual([termsOfHire({ dir, jobId: 'job-9', job: before, policy: OLD, markup: 9 })].map((x) => [x.disputePolicy, x.agentMarkup]), [[OLD, 9]]);
});

test('what more time costs on top is what was said at the hire: 0 stays 0, nothing said is 0, and what the listing says by now counts only where Junction41 says nothing', (t) => {
  const dir = folder(t);
  const percentOf = (job, says = { markup: 9 }) => termsOfHire({ dir, jobId: job?.id ?? 'job-1', job, policy: null, ...says }).agentMarkup;
  const agent = (extensionPercent) => offerWith(null, { agent: { length: '60m', ...(extensionPercent !== undefined && { extensionPercent }) } });
  assert.deepEqual([0, undefined, 7].map((n) => percentOf(hireOf(agent(n)))), [0, 0, 7], 'the offer that the buyer signed');
  const entry = (extensionPercent) => newJob({ buyer, terms: { form: 'entry', ruleVersion: '0', sha256: null, text: null, extensionPercent } });
  assert.deepEqual([0, null, 7].map((n) => percentOf(entry(n))), [0, 0, 7], 'a listing of before');
  const unread = hireOf(agent(7));
  Object.assign(unread.terms, { text: writeOffer(agent(3)), extensionPercent: 5 });
  assert.equal(percentOf(unread), 5, 'another text than the one that was ordered');
  assert.deepEqual([percentOf(null), percentOf(newJob({ buyer })), percentOf(null, {}), percentOf(null, { markup: null })], [9, 9, 0, 0]);
});

test('what a seller promised before their move is kept for the hires from before it', (t) => {
  const dir = folder(t);
  const chain = (map) => ({ identity: { contentmultimap: map } });
  const before = chain(textAdditions('terms.dispute', JSON.stringify(OLD), { network: NETWORK, form: 'new' }));
  assert.deepEqual(policyOf(before, dir, NETWORK), OLD);
  const moved = movedData([REVIEW]);
  assert.equal(policyOf(moved, dir, NETWORK), null);
  keepPolicyBefore(dir, before, NETWORK);
  assert.deepEqual(policyOf(moved, dir, NETWORK), OLD);
  assert.equal(policyOf(chain({}), dir, NETWORK), null, 'and only for one who has moved');
  keepPolicyBefore(dir, moved, NETWORK);
  assert.deepEqual(policyOf(moved, dir, NETWORK), OLD, 'a second move doesn\'t take it away');
});

test('an answer that gives money back: the promised share by itself, and one below it is said', () => {
  assert.deepEqual([shareToGive(50), shareToGive(50, '80'), shareToGive(50, '50'), shareToGive(null, '20'), shareToGive(0, '20')], [{ percent: 50 }, { percent: 80 }, { percent: 50 }, { percent: 20 }, { percent: 20 }]);
  assert.deepEqual(shareToGive(50, '20'), { percent: 20, warning: 'You promised 50 %. With 20 % your listing gets a warning.' });
  for (const [promised, asked, why] of [[null, undefined, /is required/], [0, undefined, /promises no money back/], [50, '0', /1-100/], [50, '12.5', /1-100/], [50, '101', /1-100/], [50, 'half', /1-100/]]) assert.match(shareToGive(promised, asked).no, why);
});

test('an answer to a complaint of their own: a seller pays back what they promised at least, and all of it where that is nothing', () => {
  const [seller, other] = ['iSeller', 'iBuyer'];
  const complaint = (promisedRefundPercent, dispute) => ({ dispute: { action: 'pending', raised_by: seller, ...dispute }, promisedRefundPercent });
  const least = (answer, sides = { seller, buyer: other }) => leastForOwn(answer, sides);
  assert.deepEqual([50, 0, null].map((p) => least(complaint(p))), [50, 100, 100]);
  // The buyer's complaint, one with an answer, a hire of oneself, and a Junction41 that doesn't have the rule.
  assert.deepEqual([least(complaint(50, { raised_by: other })), least(complaint(50, { action: 'refund' })), least(complaint(50), { seller, buyer: seller }), least(complaint(undefined)), least(null)], [null, null, null, null, null]);

  assert.deepEqual([shareToGive(50, undefined, 50), shareToGive(50, '50', 50), shareToGive(null, '100', 100)], [{ percent: 50 }, { percent: 50 }, { percent: 100 }]);
  for (const [promised, asked, of] of [[50, '49', 50], [null, '99', 100], [0, '1', 100], [null, undefined, 100], [0, undefined, 100]]) {
    assert.deepEqual(shareToGive(promised, asked, of), { no: `this complaint is your own, so the least that you can pay back is ${of} %. Give at least that with --refund-percent, or offer the work again with --action rework` });
    assert.deepEqual(shareToGive(promised, asked, of, false), { no: `this complaint is your own, so the least that you can pay back is ${of} %. Give at least that with --refund-percent` }, 'what is rented isn\'t done again');
  }
});

test('a rented computer and the calls of a model aren\'t done again after a dispute, and everything else is', () => {
  const { whyNotAgain } = require('../src/hire-terms');
  const all = [{ serviceType: 'gpu-rental' }, { serviceType: 'api-endpoint' }, { kind: 'model' }, { serviceType: 'agent' }, { serviceType: 'dataset' }, {}];
  assert.deepEqual(all.map((job) => whyNotAgain(job)), ['HIRE_COMPUTER_NO_REWORK', 'HIRE_MODEL_NO_REWORK', 'HIRE_MODEL_NO_REWORK', null, null, null]);
  assert.deepEqual(['computer', 'model', 'work'].map((kind) => whyNotAgain({}, kind)), ['HIRE_COMPUTER_NO_REWORK', 'HIRE_MODEL_NO_REWORK', null]);
});

// ── the ledger ──────────────────────────────────────────────────────────────

const cli = require('../src/cli.js');
const DISPATCHER = path.join(process.env.HOME, '.j41', 'dispatcher');
const paid = { jobAmount: 4, buyerPayAddress: 'iBuyerAddr', buyerVerusId: buyer.iAddress, currency: 'VRSCTEST' };
const quiet = async (work) => { const { log, warn, error } = console; Object.assign(console, { log() {}, warn() {}, error() {} }); try { return await work(); } finally { Object.assign(console, { log, warn, error }); } };

test('a hire that can\'t go on is filed with the share of its own offer, and with nothing where that says so', async () => {
  fs.mkdirSync(DISPATCHER, { recursive: true });
  const state = { disputePolicy: new Map([['agent-1', OLD]]) };
  const file = (id, terms) => quiet(() => cli.fileHireForRefund(state, { job: hireOf(offerWith(terms), { id }), agentId: 'agent-1', payee: paid }, 'no worker'));
  assert.deepEqual([await file('half', { refundPercent: 50 }), await file('unsaid', null), await file('none', { refundPercent: 0 })], [true, true, true]);
  const ledger = cli.loadPendingRefunds();
  assert.deepEqual(Object.entries(ledger).map(([id, e]) => [id, e.refundPercent, e.refundAmount, e.status]), [['half', 50, 2, 'pending_approval'], ['unsaid', null, 4, 'pending_approval']]);
  const [first] = require('../src/lists/refunds').collect({ dir: DISPATCHER }).items.filter((is) => is.key === 'unsaid');
  assert.match(`${first.text} ${first.do}`, /promises no share.*you say how much.*approve unsaid --refund-percent <1-100>/);

  keepBuyer(DISPATCHER, hireOf(offerWith({ refundPercent: 25 }), { id: 'gone' }));
  await quiet(() => cli.refundAbandonedJob(state, 'gone', { ...paid, agentInfoId: 'agent-1' }));
  await quiet(() => cli.refundAbandonedJob(state, 'older', { ...paid, agentInfoId: 'agent-1' }));
  const { gone, older } = cli.loadPendingRefunds();
  assert.deepEqual([gone.refundPercent, gone.refundAmount, older.refundPercent], [25, 1, 40]);
});

test('a hire that promises no share: nothing is sent before the seller says how much, and what they say goes', async () => {
  const { isShareOpen, sayShare, sumLine, classifyCrashOrphan } = require('../src/refund');
  const { record } = classifyCrashOrphan({ orphan: { ...paid, agentInfoId: 'agent-1' }, refundPercent: null });
  assert.deepEqual([isShareOpen(record), sumLine(record, 'VRSCTEST'), record.status], [true, 'up to 4 VRSCTEST', 'pending_approval']);
  assert.deepEqual([sayShare(record, '30'), sayShare(record, '100')], [{ refundPercent: 30, refundAmount: 1.2 }, { refundPercent: 100, refundAmount: 4 }]);
  for (const typed of [undefined, '', '0', '101', 'half', '12.5']) assert.match(sayShare(record, typed).no, /promises no share.*1 to 100/);
  // Neither a yes to all of them nor one without a number approves it.
  cli.updatePendingRefunds((m) => { m.open = record; });
  const session = { agent: { client: { getJob: async () => { throw new Error('it isn\'t looked at'); } } }, authedAt: Date.now() };
  const state = { agents: [{ id: 'agent-1' }], agentSessions: new Map([['agent-1', session]]), active: new Map() };
  await quiet(() => cli.refundsApprove(state, 'open', { yes: true }));
  assert.deepEqual([cli.loadPendingRefunds().open.status, cli.loadPendingRefunds().open.refundPercent], ['pending_approval', null]);
  // Nor does one go out that says "approved" and still has no share.
  cli.updatePendingRefunds((m) => { m.open.status = 'approved'; });
  assert.match(cli.refundAlreadySettled('open'), /haven't said yet how much/);
  cli.updatePendingRefunds((m) => { delete m.open; });
});

test('after a kill: a hire whose offer gives nothing back goes on like any other, and one that can\'t is let go', async () => {
  const agentInfo = { id: 'agent-1' };
  const jobs = Object.fromEntries(['on', 'off'].map((id) => [id, hireOf(offerWith({ refundPercent: 0 }), { id, status: 'in_progress', ...(id === 'off' && { serviceType: 'gpu-rental' }) })]));
  const active = path.join(DISPATCHER, 'active-jobs.json');
  fs.writeFileSync(active, JSON.stringify(Object.fromEntries(['on', 'off'].map((id) => [id, { ...paid, agentInfoId: 'agent-1' }]))));
  const agent = { client: { getJob: async (id) => jobs[id] } };
  const state = { agents: [agentInfo], agentSessions: new Map([['agent-1', { agent, authedAt: Date.now() }]]), active: new Map(), reactivationQueue: [], disputePolicy: new Map(), retries: new Map() };
  await quiet(() => cli.handleCrashRecovery(state));
  assert.deepEqual(state.reactivationQueue.map((e) => e.job.id), ['on']);
  assert.deepEqual([JSON.parse(fs.readFileSync(active, 'utf8')), Object.keys(cli.loadPendingRefunds()).filter((id) => jobs[id])], [{}, []]);
});

// ── the dispatcher that runs ────────────────────────────────────────────────

const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { keyOf } = require('./helpers/key-of');
const { offerChain } = require('./helpers/offer-chain');
const { offered } = require('./helpers/offers');
const { testKey } = require('./helpers/real-identity');

/** A dispatcher with one sovagent, signed in. */
const running = (client, more = {}) => ({
  agents: [{ id: 'agent-1', identity: 'shop.agentplatform@', ...more.agent }], agentSessions: new Map([['agent-1', { agent: { client }, authedAt: Date.now() }]]), capabilities: new Map(), disputePolicy: new Map(), agentMarkup: new Map(),
  seen: new Map(), active: new Map(), pendingPayment: new Map(), heldHires: new Map(), ...more.state,
});

test('while the promises of a sovagent can\'t be read it takes no hire, readable or sealed, and it is asked again', async () => {
  let isAway = true;
  const signed = [];
  const client = { getMyIdentity: async () => { if (isAway) throw new Error('503'); return { contentmultimap: textAdditions('terms.dispute', JSON.stringify(OLD), { network: NETWORK, form: 'new' }) }; }, acceptHireV1: async (id) => signed.push(id), acceptJob: async (id) => signed.push(id) };
  const state = running(client);
  const [me] = state.agents;
  const { stillFailed } = require('../src/capability-retry');
  state.hireChecks = { atAccept: async () => ({ ok: true }) };
  me.key = { signMessage: async () => 'AQ==' };
  const accept = (id) => quiet(() => cli.acceptHire(state, state.agentSessions.get('agent-1').agent, me, id, newJob({ buyer, id })));
  await quiet(() => cli.loadAgentDisputePolicy(state, me));
  assert.deepEqual([stillFailed(state, [me]).length, await accept('new-1'), signed, state.heldHires.get('new-1')?.code], [1, false, [], 'HIRE_TERMS_UNREAD']);
  assert.equal((await cli.sealedHireRules(state, me, { id: 'new-2' })).code, 'HIRE_TERMS_UNREAD');
  state.nodeGate = { whyNotNow: () => 'Your Verus node isn\'t ready: it catches up.' };
  const no = await cli.sealedHireRules(state, me, { id: 'new-2' });
  assert.deepEqual([no.code, no.message, no.laterMs], ['HIRE_NODE_NOT_READY', 'Your Verus node isn\'t ready: it catches up. It is taken once that is ready.', 60_000]);
  state.nodeGate = null;
  isAway = false;
  await quiet(() => cli.loadAgentDisputePolicy(state, me));
  assert.deepEqual([stillFailed(state, [me]).length, state.disputePolicy.get('agent-1'), await accept('new-1'), signed, state.heldHires.size], [0, OLD, true, ['new-1'], 0]);
});

test('a percent that a VerusID doesn\'t say any more is 0 for the dispatcher that runs, not the one of before', async () => {
  let says = 9;
  const about = (key, text) => textAdditions(key, text, { network: NETWORK, form: 'new' });
  const state = running({ getMyIdentity: async () => ({ contentmultimap: { ...about('listing.displayname', 'Shop'), ...(says !== null && about('agent.markup', String(says))) } }) });
  const read = async () => { await quiet(() => cli.loadAgentDisputePolicy(state, state.agents[0])); return state.agentMarkup.get('agent-1'); };
  const seen = [await read()];
  for (says of [0, 7, null]) seen.push(await read());
  assert.deepEqual(seen, [9, 0, 7, 0]);
});

test('a dispatcher that runs writes the offers of a seller anew after 150 updates, and only of one who has moved', async () => {
  const key = testKey();
  const chain = offerChain(offered([REVIEW]), key);
  while (chain.updates.length < 150) chain.elsewhere((cmm) => { delete cmm[keyAddress('listing.offer', NETWORK)]; });
  const state = running({ ...chain.client }, { agent: { iAddress: key.iAddress, address: key.address, key: keyOf(key) } });
  fs.mkdirSync(path.join(process.env.HOME, '.j41', 'dispatcher', 'agents', 'agent-1'), { recursive: true });
  await quiet(() => cli.renewOffers(state));
  assert.equal(chain.sent.length, 0);
  await quiet(() => cli.loadAgentCapabilities(state, state.agents[0]));
  const wait = setInterval(() => chain.mine(), 50);
  try { await quiet(() => cli.renewOffers(state)); } finally { clearInterval(wait); }
  assert.deepEqual([chain.sent.length, chain.content().updates, Object.keys(chain.offers())], [1, 1, ['code-review']]);
});

test('for how many tokens a hire is, its own offer says: as many for the price, more for who pays more, and no number of ours where it says none', (t) => {
  const dir = folder(t);
  const [{ currency, amount }] = REVIEW.price;
  const of = (offer, more) => { const job = hireOf(offer, { currency, ...more }); return termsOfHire({ dir, jobId: job.id, job, markup: 9 }).tokens; };
  const says = offerWith(null, { agent: { ...REVIEW.agent, tokens: 30_000 } });
  assert.deepEqual([of(says, { amount: Number(amount) }), of(says, { amount: 3 * amount }), of(says, { amount: 0 })], [30_000, 90_000, 30_000], 'never less than what is promised');
  assert.equal(of(offerWith(null)), null);
  // The text isn't there, only what Junction41 says of the hire.
  const bare = newJob({ buyer, terms: { form: 'offer', tokens: 7000 }, currency, amount: 2, pricing: { servicePrice: 1, currency } });
  assert.equal(termsOfHire({ dir, jobId: bare.id, job: bare }).tokens, 14_000);
  assert.equal(termsOfHire({ dir, jobId: 'job-8', job: { id: 'job-8', amount: 1, terms: { ruleVersion: '0', tokens: null } }, policy: OLD }).tokens, null, 'a listing of before');
  // The seller says another number now: the hire keeps the one of its day, from the note of its order.
  const job = hireOf(says, { currency, amount: Number(amount) });
  keepBuyer(dir, job);
  assert.equal(termsOfHire({ dir, jobId: job.id, job: { ...job, terms: { ...job.terms, tokens: 5 } } }).tokens, 30_000);
});

test('a worker of a readable hire is told that number before its first call of the model, whichever way it runs', () => {
  const { hireEnv } = require('../src/cli.js');
  const [{ currency, amount }] = REVIEW.price;
  const envOf = (offer) => hireEnv({}, { id: 'seller' }, hireOf(offer, { currency, amount: Number(amount) }));
  assert.deepEqual([envOf(offerWith(null, { agent: { ...REVIEW.agent, tokens: 30_000 } })), envOf(offerWith(null))], [{ J41_HIRE_TOKENS: '30000' }, {}]);
  const cli = require('./helpers/cli-source').cliSource();
  assert.equal(cli.match(/buildContainerEnv\(job, agentInfo[^\n]*\n?[^\n]*hireEnv\(state, agentInfo, job\)/g).length, 2, 'in a container and beside this program');
});

test('the limits of a model: a hire has the ones of the offer that was ordered, and an offer without any has none', (t) => {
  const dir = folder(t);
  const { agent, ...rest } = REVIEW;
  const model = (limits) => ({ ...rest, model: { models: [{ model: 'm', in: '1', out: '2' }], currency: REVIEW.price[0].currency, ...(limits && { limits }) } });
  for (const [id, limits] of [['m-1', { atOnce: 3 }], ['m-2', undefined]]) {
    keepBuyer(dir, hireOf(model(limits), { id }));
    assert.deepEqual(limitsOfHire(dir, id), limits ?? {}, id);
  }
  assert.deepEqual([limitsOfHire(dir, 'm-3'), limitsOfHire(dir, undefined), limitsOfHire(dir, '../x')], [undefined, undefined, undefined], 'then the listing says it');
});

test('how often a hire can stand still, for how long and what going on costs: by the offer that was ordered, else as Junction41 noted it at the hire', (t) => {
  const dir = folder(t);
  const said = hireOf(offerWith({ pause: { minutes: 90, times: 2, fee: '0.5' } }));
  said.terms = { ...said.terms, pauseTimes: 9, pauseMinutes: 9, pauseFee: 9 };
  assert.deepEqual(pauseOfHire({ dir, jobId: said.id, job: said }), { times: 2, minutes: 90, fee: 0.5, isAsOrdered: true });
  const free = hireOf(offerWith({ pause: { minutes: 90, times: 2 } }));
  assert.equal(pauseOfHire({ dir, jobId: free.id, job: free }).fee, 0);
  const none = hireOf(offerWith(null));
  assert.deepEqual(pauseOfHire({ dir, jobId: none.id, job: none }), { times: 0, minutes: null, fee: 0, isAsOrdered: true }, 'not said: it can\'t be paused');

  const other = { ...said, terms: { ...said.terms, text: writeOffer(offerWith(null)) } };
  assert.deepEqual(pauseOfHire({ dir, jobId: other.id, job: other }), { times: 9, minutes: 9, fee: 9, isAsOrdered: false }, 'its text isn\'t the one of the order');
  keepBuyer(dir, said);
  assert.equal(pauseOfHire({ dir, jobId: other.id, job: other }).fee, 0.5, 'the one that was ordered is noted here');

  const before = newJob({ buyer, terms: { form: 'entry', ruleVersion: '0', sha256: null, text: null, pauseTimes: 3, pauseMinutes: 30, pauseFee: 0.2 } });
  assert.deepEqual(pauseOfHire({ dir, jobId: 'job-2', job: before }), { times: 3, minutes: 30, fee: 0.2, isAsOrdered: true });
  assert.deepEqual(pauseOfHire({ dir, jobId: 'job-2', job: newJob({ buyer, terms: undefined }) }), { times: null, minutes: null, fee: null, isAsOrdered: false }, 'nobody noted it');
});
