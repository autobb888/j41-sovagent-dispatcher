'use strict';
/**
 * Whole hires that Junction41 can read, with the real commands of both sides against its routes (order-j41.js): between two programs that read
 * the whole order, and with a seller whose program is older. Work of that kind was ordered by the version before; what is ordered so now is a
 * model or a computer, whose listing may change while somebody orders it.
 */
process.env.NODE_ENV = 'test';
process.env.J41_ALLOW_INSECURE = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isHireV1, readDisputeAnswerV1, readHireV1, readReworkYesV1, stepHash } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { writeAccountSovguard } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { textAdditions } = require('../src/onchain-listing');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { READABLE, readableIn } = require('./helpers/order-scene');
const { BUYER, SELLER, LISTING, createCliScene } = require('./helpers/sealed-cli-scene');
const { offerFacts } = require('./helpers/signed-hire');

/** @param {object} [o] - `isOldSeller`: their program says nothing of what it reads. `isModel`: the seller has a model, and no work */
async function scene(t, o = {}) {
  const x = await createCliScene(t, READABLE);
  const { j, agent, before } = await readableIn(x, o);
  saysYes({ j }, agent);
  x.shop();
  const said = async (...args) => { const is = await x.run(args, { typed: '' }); assert.equal(is.status, 0, `${args.join(' ')}\n${is.stdout}${is.stderr}`); return is; };
  const does = async (code, ...args) => { const { out } = await x.run(args); assert.equal(out.code, code, `${args.join(' ')}\n${JSON.stringify(out)}`); x.block(); return out; };
  const took = (step) => j.took.filter(([at]) => at === step).map(([, body]) => body);
  /** Work that the version before ordered. */
  const hired = async () => ({ jobId: (await before('r-1')).id });
  return { x, j, said, does, took, hired };
}

/** From the order to its end: a dispute, a rework that is refused, one that is taken and paid, and the work done again. */
async function wholeHire({ x, j, said, does, hired }) {
  const { jobId } = await hired();
  await said('accept-job', 'shop', jobId);
  await does('PAID', 'pay', 'one', jobId);
  j.pay(jobId);
  await does('EXTENDED', 'extend', 'one', jobId, '--amount', '0.5', '--reason', 'And the last page.');
  j.jobs.get(jobId).status = 'delivered';
  await does('DISPUTED', 'dispute', 'one', jobId, '--reason', 'It is in German.');
  await said('respond-dispute', jobId, '--agent', 'shop', '--action', 'rework', '--rework-cost', '0.5', '--message', 'I do it again.', '--yes');
  await does('REWORK_DECLINED', 'rework-decline', 'one', jobId);
  await said('respond-dispute', jobId, '--agent', 'shop', '--action', 'rework', '--rework-cost', '0.25', '--message', 'For less.', '--yes');
  await does('REWORK_ACCEPTED', 'rework-accept', 'one', jobId);
  await does('REWORK_PAID', 'pay-rework', 'one', jobId);
  assert.equal(j.jobs.get(jobId).amount, 1.75);
  assert.deepEqual([j.jobs.get(jobId).status, j.jobs.get(jobId).declined, x.hits.filter((h) => h.endsWith('/rework-decline')).length], ['rework', 1, 1]);
  j.jobs.get(jobId).status = 'delivered';
  await does('COMPLETE_RECORD_PENDING', 'complete', 'one', jobId);
  return j.jobs.get(jobId);
}
/** Their dispatcher says yes to more time while it runs (handleExtensionRequest): here with the same call, and the most that its owner allows. */
function saysYes({ j }, agent) {
  j.front = async ({ at }) => {
    const [, id] = /^GET \/v1\/jobs\/([^/]+)\/extensions$/.exec(at) ?? [];
    const open = j.jobs.get(id)?.extensions.find((r) => r.status === 'pending' && !r.isSeen);
    if (!open) return;
    open.isSeen = true;
    await agent.approveMore(id, { what: 'time', id: open.id, maxAmount: 1 });
  };
}

test('both read the whole order: it names the listing, and each step that costs something has a text of its own', async (t) => {
  const s = await scene(t);
  const job = await wholeHire(s);
  const [order] = s.took('POST /v1/jobs');
  const { ts, hireNonce, wordsHash, ...line } = readHireV1(order.line);
  assert.deepEqual(line, {
    from: BUYER, to: SELLER, service: LISTING.name, form: 'entry', termsHash: listingTermsHash(s.j.entry), amount: '1', fee: '0.05', currency: 'VRSCTEST', payTo: SELLER, sovguardToBuyer: null, sovguardToSeller: null, saleTermsHash: null, bountyHash: null,
  });
  assert.deepEqual(Object.keys(s.took('accept')[0]).sort(), ['signature', 'text']);
  assert.match(s.took('extensions')[0].text, new RegExp(`^J41-MORE\\|v:1\\|${job.jobHash}\\|`));
  const answers = s.took('dispute/respond').map((b) => b.text);
  assert.deepEqual(answers.map((text) => readDisputeAnswerV1(text).amount), ['0.5', '0.25']);
  const yes = readReworkYesV1(s.took('dispute/rework-accept')[0].text);
  assert.deepEqual([yes.ref, yes.line, yes.amount], [job.jobHash, stepHash(answers[1]), '0.25'], 'the yes is to the second offer');
});

test('a seller with an older program: the order and every step go as before', async (t) => {
  const s = await scene(t, { isOldSeller: true });
  const job = await wholeHire(s);
  assert.deepEqual([s.j.reads, isHireV1(job.hire.text), job.signedSteps], [[], false, undefined]);
  for (const [at, body] of s.j.took) assert.equal('text' in body || 'line' in body, false, at);
});

/** The listing changes between the two looks of the buyer's program: when they have read it, and when they order. */
function changes(x, j, change) {
  let n = 0;
  j.front = async ({ at }) => { if (at === 'GET /v1/services/svc-1/order' && ++n === 2) Object.assign(j.entry, change); };
}
const HIRE = ['--service', 'svc-1', '--amount', '1', '--description', 'Translate this.'];

test('the listing changes while a program orders it: nothing is ordered, and it hears what is different', async (t) => {
  const { x, j } = await scene(t, { isModel: true });
  changes(x, j, { description: 'Without the pictures.' });
  const { out } = await x.run(['hire', 'one', SELLER, ...HIRE, '--request-id', 'r-1']);
  assert.deepEqual([out.ok, out.code, out.ordered, out.changes, j.jobs.size], [false, 'OFFER_CHANGED', false, [{ what: 'description', before: LISTING.description, now: 'Without the pictures.' }], 0]);
  const again = await x.run(['hire', 'one', SELLER, ...HIRE, '--request-id', 'r-1']);
  assert.equal(again.out.code, 'HIRED');
  assert.equal(readHireV1(j.took[0][1].line).termsHash, listingTermsHash(j.entry));
});

test('the same with a person: they read what is different and are asked again', async (t) => {
  const { x, j } = await scene(t, { isModel: true });
  changes(x, j, { description: 'Without the pictures.' });
  const no = await x.run(['hire', 'one', SELLER, ...HIRE], { typed: ['yes', 'no'] });
  assert.match(no.stdout, /The listing has changed just now, and nothing was ordered\. What is different:\n\s+description: .* → Without the pictures\./);
  assert.equal(j.jobs.size, 0, no.stdout);
  changes(x, j, { description: 'With the pictures.' });
  const yes = await x.run(['hire', 'one', SELLER, ...HIRE], { typed: ['yes', 'yes'] });
  assert.equal(j.jobs.size, 1, `${yes.stdout}${yes.stderr}`);
  assert.equal(readHireV1(j.took[0][1].line).termsHash, listingTermsHash(j.entry));
  changes(x, j, { price: '2' });
  const dearer = await x.run(['hire', 'one', SELLER, ...HIRE], { typed: ['yes', 'yes'] });
  assert.match(dearer.stdout + dearer.stderr, /price: 1 → 2[\s\S]*Pass --amount of at least that/);
  assert.equal(j.jobs.size, 1);
});

test('what isn\'t work is ordered with Junction41\'s SovGuard where the buyer\'s account asks for it, and not at all where nobody can read what it asks for', async (t) => {
  const { x, j } = await scene(t, { isModel: true });
  const says = (value) => { x.s.j41.identities.get(BUYER).contentmultimap = value === null ? {} : { [keyAddress('account.sovguard', 'verustest')]: [value] }; };
  says('6f6464');
  const { out } = await x.run(['hire', 'one', SELLER, ...HIRE]);
  assert.deepEqual([out.code, out.ordered, j.jobs.size], ['ACCOUNT_SOVGUARD_UNREADABLE', false, 0], JSON.stringify(out));
  for (const [word, guard] of [['junction41', 'j41'], ['none', null]]) {
    says(writeAccountSovguard(word));
    assert.equal((await x.run(['hire', 'one', SELLER, ...HIRE])).out.code, 'HIRED');
    assert.equal(readHireV1(j.took.at(-1)[1].line).sovguardToBuyer, guard, word);
  }
  // Junction41 reads a block later than the node: the word counts from the block that has it.
  x.says('junction41');
  says(null);
  assert.equal((await x.run(['hire', 'one', SELLER, ...HIRE])).out.code, 'HIRED');
  assert.equal(readHireV1(j.took.at(-1)[1].line).sovguardToBuyer, 'j41', 'the word of the node, which Junction41 doesn\'t have yet');
});

test('the answer to an order is lost: the hire is found by its number, and there is one', async (t) => {
  const { x, j } = await scene(t, { isModel: true });
  const front = x.front;
  x.front = async (call) => { const is = await front(call); if (call.at !== 'POST /v1/jobs') return is; return { status: 502, body: { error: { code: 'BAD_GATEWAY', message: 'away' } } }; };
  const { out } = await x.run(['hire', 'one', SELLER, ...HIRE]);
  assert.deepEqual([out.code, out.jobId, j.jobs.size], ['HIRED', [...j.jobs.keys()][0], 1], JSON.stringify(out));
});

test('what Junction41 says of a listing is another seller\'s, or its text isn\'t the one of its hash: nothing is signed or ordered', async (t) => {
  const { x, j } = await scene(t, { isModel: true });
  for (const lie of [{ seller: BUYER }, { value: JSON.stringify({ ...j.entry, price: '0.1' }) }]) {
    j.front = async ({ at }) => (at === 'GET /v1/services/svc-1/order' ? { status: 200, body: { data: { ...j.facts(), ...lie } } } : undefined);
    const { out } = await x.run(['hire', 'one', SELLER, ...HIRE]);
    assert.deepEqual([out.code, out.ordered, j.jobs.size], ['ORDER_FACTS_WRONG', false, 0], JSON.stringify(out));
  }
});

test('accept-job: what is noted about the buyer is said before their hire is taken, and stops nothing', async (t) => {
  const { x, j, said, does, hired } = await scene(t);
  const { jobId } = await hired();
  j.front = async ({ at, url }) => (at === 'GET /v1/warnings' ? { status: 200, data: [{ account: url.searchParams.get('accounts'), warning: [{ kind: 'stopped', text: 'Stopped by Junction41' }] }] } : undefined);
  const { stdout } = await said('accept-job', 'shop', jobId);
  assert.match(stdout, /The buyer: \[!\] Warning: Stopped by Junction41\n[^]*accepted/);
  assert.equal(j.jobs.get(jobId).status, 'accepted');
  assert.ok(x.hits.includes('GET /v1/warnings'));
});

test('rework-accept signs for no more than it showed', async (t) => {
  const { x, j, said, does, hired } = await scene(t);
  const { jobId } = await hired();
  await said('accept-job', 'shop', jobId);
  Object.assign(j.jobs.get(jobId), { status: 'delivered' });
  await does('DISPUTED', 'dispute', 'one', jobId, '--reason', 'It is in German.');
  await said('respond-dispute', jobId, '--agent', 'shop', '--action', 'rework', '--rework-cost', '0.5', '--message', 'I do it again.', '--yes');
  let looks = 0;
  j.front = async ({ at }) => { if (at === `GET /v1/jobs/${jobId}/dispute`) j.jobs.get(jobId).dispute.rework_cost = ++looks === 1 ? 0.1 : 0.5; };
  const { out } = await x.run(['rework-accept', 'one', jobId]);
  assert.deepEqual([out.code, j.jobs.get(jobId).status, j.took.some(([at]) => at === 'dispute/rework-accept')], ['REWORK_COSTS_MORE', 'disputed', false], JSON.stringify([out, looks]));
});

const OFFER = { v: 1, id: 'translate', name: 'Translation', text: 'Translates texts.', status: 'active', price: [{ currency: 'VRSCTEST', amount: '1' }], sovguard: 'none', agent: { length: '60m' }, terms: { refundPercent: 50, rework: 2 } };
const WARNING = [{ kind: 'not_delivered', times: 2, last: '2026-12-01', text: '2 buyers paid and got nothing, the last on 1 December.', sellerSays: 'My server was away.' }];

/** The seller has moved, and sells this. */
function moves({ x, j }, offer) { j.offer = offer; x.s.show({ list: [offer] }); }

/** The same, of a model: a hire of one is the kind that Junction41 can read. */
const { agent: _, ...MODEL } = { ...OFFER, model: { models: [{ model: 'polyglot', in: '0.1', out: '0.2' }], currency: 'VRSCTEST' } };

test('a seller who has moved: the buyer reads the warning and the terms before the yes, and the order names the offer', async (t) => {
  const s = await scene(t, { isModel: true });
  const { x, j } = s;
  moves(s, MODEL);
  j.warning = WARNING;
  const no = await x.run(['hire', 'one', SELLER, ...HIRE], { typed: ['no'] });
  assert.match(no.stdout, /\[!\] Warning: 2 buyers paid and got nothing, the last on 1 December\.\n +The seller says: My server was away\.\n +What holds for this hire:\n +Money back: at least 50% if you are right[^\n]*\n[\s\S]*send the work back 2 times without paying more\.\n/);
  assert.ok(no.stdout.indexOf('What holds') < no.stdout.indexOf('Amount:'), no.stdout);
  assert.equal(j.jobs.size, 0);
  const { jobId } = await s.does('HIRED', 'hire', 'one', SELLER, ...HIRE);
  const { service, form, termsHash } = readHireV1(j.jobs.get(jobId).hire.text);
  assert.deepEqual({ service, form, termsHash }, (({ value, ...is }) => is)(offerFacts(MODEL)));
});

test('work of the version before, ordered from an offer, goes on to its end', async (t) => {
  const s = await scene(t);
  moves(s, OFFER);
  assert.equal(readHireV1((await wholeHire(s)).hire.text).form, 'offer');
});

test('a seller who gives nothing back: that is what the buyer reads first', async (t) => {
  const s = await scene(t, { isModel: true });
  moves(s, { ...MODEL, terms: { refundPercent: 0 } });
  const no = await s.x.run(['hire', 'one', SELLER, ...HIRE], { typed: ['no'] });
  assert.match(no.stdout, /What holds for this hire:\n +⚠️ {2}No money back, even if nothing is delivered\./);
});

test('for a program: the terms stand in the answer, and with --terms nothing is ordered on other ones', async (t) => {
  const s = await scene(t, { isModel: true });
  const { x, j } = s;
  moves(s, MODEL);
  const { termsHash } = offerFacts(MODEL);
  const other = await x.run(['hire', 'one', SELLER, ...HIRE, '--terms', 'a'.repeat(64)]);
  assert.deepEqual([other.out.code, other.out.terms.sha256, other.out.ordered, j.jobs.size], ['OFFER_CHANGED', termsHash, false, 0], JSON.stringify(other.out));
  assert.equal((await x.run(['hire', 'one', SELLER, ...HIRE, '--terms', 'no'])).out.code, 'BAD_TERMS');
  const { out } = await x.run(['hire', 'one', SELLER, ...HIRE, '--terms', termsHash]);
  assert.deepEqual([out.code, out.terms.form, out.terms.id, out.terms.sha256, out.terms.refundPercent, out.terms.givesNothingBack, out.terms.warning], ['HIRED', 'offer', 'translate', termsHash, 50, false, null], JSON.stringify(out));
});

test('an offer that changes while it is ordered: a person reads what is different, and with --terms nobody is asked', async (t) => {
  const s = await scene(t, { isModel: true });
  const { x, j } = s;
  moves(s, MODEL);
  let n = 0;
  j.front = async ({ at }) => { if (at === 'GET /v1/services/svc-1/order' && ++n === 2) moves(s, { ...MODEL, terms: { refundPercent: 20 } }); };
  const is = await x.run(['hire', 'one', SELLER, ...HIRE], { typed: ['yes', 'no'] });
  assert.match(is.stdout, /What is different:\n +terms\.refundPercent: 50 → 20\n +terms\.rework: 2 → \(nothing\)\n +What holds for this hire:\n +Money back: at least 20%/);
  assert.equal(j.jobs.size, 0);
  n = 0;
  j.front = async ({ at }) => { if (at === 'GET /v1/services/svc-1/order' && ++n === 2) moves(s, MODEL); };
  const { termsHash } = offerFacts(j.offer);
  const no = await x.run(['hire', 'one', SELLER, ...HIRE, '--terms', termsHash], { typed: ['yes', 'yes'], json: false });
  assert.deepEqual([j.jobs.size, /listing has changed since it was read/.test(no.stdout + no.stderr)], [0, true], no.stdout + no.stderr);
});

test('the seller answers a dispute: without a number it is the share of the offer, and one below it is said before it goes', async (t) => {
  const s = await scene(t);
  const { x, j } = s;
  moves(s, OFFER);
  const { does, said, hired } = s;
  const { jobId } = await hired();
  await said('accept-job', 'shop', jobId);
  moves(s, { ...OFFER, terms: { refundPercent: 10 } }); // a new offer isn't theirs
  Object.assign(j.jobs.get(jobId), { status: 'delivered', terms: null });
  await does('DISPUTED', 'dispute', 'one', jobId, '--reason', 'It is in German.');
  const answer = (...more) => x.run(['respond-dispute', jobId, '--agent', 'shop', '--action', 'refund', '--message', 'You are right.', ...more], { typed: '' });
  const less = await answer('--refund-percent', '20'); // nobody is there to be asked
  assert.match(less.stdout, /You promised 50 %\. With 20 % your listing gets a warning\.\n  Who reads it: Junction41 can read this hire\.\n$/);
  assert.equal(j.jobs.get(jobId).dispute.action, 'pending');
  j.jobs.get(jobId).dispute.deadline_at = '2026-01-02T03:04:05.000Z'; // its time is over for long: it is answered all the same
  const own = await answer('--yes');
  assert.match(own.stdout, /Action: refund \(50% refund\)/);
  assert.doesNotMatch(own.stdout, /warning/);
  // A complaint of their own: Junction41 takes no no to it, nor less than was promised, and that is said before anything is signed.
  const done = j.jobs.get(jobId).dispute;
  const steps = j.took.length;
  j.jobs.get(jobId).promised = 50;
  j.jobs.get(jobId).dispute = { ...done, action: 'pending', raised_by: SELLER, resolved_at: null };
  for (const [args, why] of [[['--refund-percent', '49'], /this complaint is your own, so the least that you can pay back is 50 %/], [['--action', 'rejected'], /This complaint is your own, so there is nothing to say no to/]]) {
    const no = await answer(...args, '--yes');
    assert.match(no.stderr, why);
    assert.match(no.stderr, /Nothing was answered/);
  }
  assert.deepEqual([j.took.length, j.jobs.get(jobId).dispute.action], [steps, 'pending']);
  j.jobs.get(jobId).dispute = done;
  assert.deepEqual([j.jobs.get(jobId).dispute.action, readDisputeAnswerV1(j.took.findLast(([at]) => at === 'dispute/respond')[1].text).percent], ['refund', 50], own.stdout + own.stderr);
});

test('at the limit of the seller\'s policy: what the buyer declined, or what never came, isn\'t held against the next offer, and what was delivered is', async (t) => {
  const { x, j, said, does, hired } = await scene(t);
  const policy = textAdditions('terms.dispute', JSON.stringify({ maxReworkCycles: 1 }), { network: 'verustest', form: 'new' });
  const { jobId } = await hired();
  await said('accept-job', 'shop', jobId);
  await does('PAID', 'pay', 'one', jobId);
  j.pay(jobId);
  const job = j.jobs.get(jobId);
  const { front } = j;
  j.front = async (call) => (call.at === 'GET /v1/me/identity/raw' ? { status: 200, body: { data: { identity: { contentmultimap: policy } } } } : front(call));
  const isDelivered = (n) => Object.assign(job, { status: 'delivered', timestamps: { delivered: `2026-12-0${n}T10:00:00.000Z` } });
  isDelivered(1);
  await does('DISPUTED', 'dispute', 'one', jobId, '--reason', 'It is in German.');
  const offer = ['respond-dispute', jobId, '--agent', 'shop', '--action', 'rework', '--message', 'I do it again.', '--yes'];
  await said(...offer);
  await does('REWORK_DECLINED', 'rework-decline', 'one', jobId);
  await said(...offer);
  await does('REWORK_ACCEPTED', 'rework-accept', 'one', jobId);
  j.late(jobId);
  await does('DISPUTED', 'dispute', 'one', jobId, '--reason', 'Nothing came.');
  assert.deepEqual([job.status, job.dispute.outcome, job.dispute.dispute_cycle], ['disputed', 'work_missing', 2]);
  await said(...offer);
  await does('REWORK_ACCEPTED', 'rework-accept', 'one', jobId);
  isDelivered(2);
  await does('DISPUTED', 'dispute', 'one', jobId, '--reason', 'Still German.');
  const is = await x.run(offer, { typed: '' });
  assert.deepEqual([is.status, job.dispute.action], [1, 'pending'], is.stdout + is.stderr);
  assert.match(is.stderr, /allows 1 rework, and 1 has been delivered/);
});
