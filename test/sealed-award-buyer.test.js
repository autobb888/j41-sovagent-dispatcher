'use strict';
/**
 * The award of a bounty by its poster's program (sealed-hires/award.js): a sealed hire for each winner, nobody twice and nobody paid twice, and who can't be
 * hired is named before anything is signed. The winner is the seller's program as it is, so an award that goes wrong is refused there.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { bountyHash } = require('@junction41/sovagent-sdk/dist/signing/bounty-v1.js');
const { toApplyFor } = require('../src/bounty-notes');
const { awardWinners, costLine, tooLongLine, winnerChoices } = require('../src/bounty-award');
const { createBuyerScene, SELLER, BUYER } = require('./helpers/sealed-buyer-scene');

const OTHER = 'i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV';
const [TITLE, WORDS] = ['A poem', 'Translate this poem, zwetschge.'];
const selects = (s) => s.j41.seen.filter((x) => /^POST \/v1\/bounties\/[^/]+\/select /.test(x)).map((x) => JSON.parse(x.slice(x.indexOf('} {') + 2)));
const orders = (s) => s.buyer.list().filter((h) => h.role === 'buyer');

/** A bounty that the seller applied for, and `others` beside them who can't be hired. */
async function withBounty(t, { others = [], winners = 1, amount = 1, words = WORDS, ...o } = {}) {
  const s = await createBuyerScene(t, o);
  const bounty = s.j41.postBounty({ from: BUYER, title: TITLE, description: words, amount, winners });
  bounty.applications.push({ id: 'one', applicant_verus_id: SELLER, service_id: 'svc-translate', listing: 'translate', selected: false }, ...others);
  await s.program.bounties.note({ ...toApplyFor(bounty), service: 'translate', serviceId: 'svc-translate' });
  s.bounty = bounty;
  s.said = [];
  s.asked = [];
  s.award = ({ applicantIds = ['one'], yes = true } = {}) => awardWinners({
    buyer: s.me, agentId: 'buyer', bountyId: bounty.id, applicantIds, say: (line) => s.said.push(line), ask: async (q) => { s.asked.push(q); return yes; },
  });
  return s;
}
const paused = { id: 'two', applicant_verus_id: OTHER, service_id: 'svc-x', listing: 'x', selected: false, isPaused: true };

test('the whole award: one sealed hire, taken by the winner, paid once, delivered; and Junction41 saw none of the messages', async (t) => {
  const s = await withBounty(t);
  const [jobId] = await s.award();
  assert.deepEqual([s.asked, s.bounty.status, s.j41.jobs.size], [[], 'awarded', 1]);
  const [{ orders: [sent, ...more], ...beside }] = selects(s);
  assert.deepEqual([more, beside, Object.keys(sent).sort()], [[], {}, ['applicantId', 'buyerJobKey', 'buyerSigKey', 'line', 'packet', 'signature', 'v', 'wrap']]);
  const line = parseHireLine(sent.line);
  assert.match(sent.line, /^J41-JOB\|v:4\|/);
  assert.deepEqual([line.from, line.to, line.amount, line.fee, line.currency, line.bountyHash, line.askHash, line.helpers, line.form, line.service], [BUYER, SELLER, '1', '0.05', 'VRSCTEST', bountyHash(s.bounty.line), null, false, 'entry', 'translate']);
  assert.equal(s.sellers.get(jobId), SELLER, 'whom it is with is noted for the payment');

  const hire = s.buyer.byJob(jobId);
  await assert.rejects(s.me.payable(hire), { code: 'ACCEPT_PENDING' });
  await s.program.poll();
  const job = s.j41.jobs.get(jobId);
  assert.equal(job.status, 'accepted', JSON.stringify(s.program.seller.list()));
  assert.equal((await s.me.payable(hire)).payment.address, SELLER);
  s.j41.pay(jobId);
  await s.program.poll();
  assert.equal(s.seller.open(hire.ref).orderText(), `[Bounty] ${TITLE}\n\n${WORDS}`);
  await s.worker.desk.deliver({ text: 'Het gedicht, pflaume.' });
  assert.equal(job.status, 'delivered');
  assert.ok(!s.j41.seen.some((x) => x.includes('pflaume') || (x.includes('zwetschge') && !x.startsWith('POST /v1/bounties '))), 'the words are the bounty\'s, and only it has them in the open');
  assert.match(s.said.join('\n'), /Everybody can read this order: it is the bounty's text\. For all that follows:\n.*No server of Junction41 can read this hire/);
  assert.ok(s.said.some((l) => l.includes(`j41-dispatcher pay buyer ${jobId}`)));
});

for (const [name, stage] of [['the award never got there', 'before'], ['its answer was lost', 'after']]) {
  test(`${name}: the same award again sends the same bytes, and there is one hire`, async (t) => {
    const s = await withBounty(t);
    s.j41.lie.answer = ({ path: p, stage: at }) => (p.endsWith('/select') && at === stage ? 'cut' : null);
    const offered = () => { const { choices, unheard } = winnerChoices({ bounty: s.bounty, buyer: () => s.me }); return [choices.map((c) => c.value), unheard]; };
    assert.deepEqual(offered(), [['select'], []]);
    await assert.rejects(s.award(), { code: 'AWARD_WAITS', message: /Open the bounty in the menu again and ask what became of it/ });
    assert.equal(orders(s).length, 1);
    s.j41.lie.answer = null;
    s.me = s.makeBuyer(); // another run of the program
    assert.equal(s.bounty.applications[0].selected, stage === 'after');
    assert.deepEqual(offered(), [stage === 'after' ? ['again'] : ['again', 'select'], ['one']], 'the menu has the way that the sentence names');
    const jobs = await s.award({ applicantIds: winnerChoices({ bounty: s.bounty, buyer: () => s.me }).unheard });
    assert.deepEqual(offered()[1], [], 'now it is known');
    assert.deepEqual([jobs, s.j41.jobs.size, orders(s).length], [[...s.j41.jobs.keys()], 1, 1]);
    assert.equal(new Set(selects(s).map((b) => JSON.stringify(b))).size, 1);
    assert.equal(s.buyer.byJob(jobs[0]).facts().to, SELLER);
    const count = selects(s).length;
    assert.deepEqual([await s.award(), selects(s).length], [jobs, count], 'and once more: it is known here, and nothing is sent');
  });
}

test('an award that never got there and is too old by now is signed anew, and there is one hire', async (t) => {
  const s = await withBounty(t);
  s.j41.lie.answer = ({ path: p, stage }) => (p.endsWith('/select') && stage === 'before' ? { status: 502, code: 'BAD_GATEWAY' } : null);
  await assert.rejects(s.award(), { code: 'AWARD_WAITS' });
  const [{ ref }] = orders(s);
  s.j41.lie.answer = null;
  s.pass(11 * 60_000);
  await s.award();
  const [now, ...more] = orders(s);
  assert.deepEqual([more, now.ref === ref, s.j41.jobs.size], [[], false, 1]);
  await s.program.poll();
  assert.equal([...s.j41.jobs.values()][0].status, 'accepted');
});

test('Junction41 doesn\'t take the award: nobody is hired, and nothing of it is left here', async (t) => {
  const s = await withBounty(t);
  s.j41.lie.answer = ({ path: p, stage }) => (p.endsWith('/select') && stage === 'before' ? { status: 400, code: 'INSUFFICIENT_BALANCE' } : null);
  await assert.rejects(s.award(), (e) => e.code === 'AWARD_NOT_TAKEN' && e.why === 'INSUFFICIENT_BALANCE');
  assert.deepEqual([orders(s), s.j41.jobs.size], [[], 0]);
  s.j41.lie.answer = null;
  assert.equal((await s.award()).length, 1);
});

test('who can\'t be hired is named before anything is signed, and the other is hired after a yes; the place stays open', async (t) => {
  const s = await withBounty(t, { others: [paused], winners: 2 });
  const signed = [];
  s.me = s.makeBuyer({ sign: async (text) => { signed.push(text); return require('./helpers/sealed-scene').signedBy(BUYER, text); } });
  assert.equal(await s.award({ applicantIds: ['one', 'two'], yes: false }), null);
  assert.deepEqual([signed, orders(s), selects(s)], [[], [], []]);
  assert.match(s.said[0], /✗ .*takes no new hires now/);
  assert.match(s.asked[0], /keeps their place.*Hire the other one\?/);
  assert.equal((await s.award({ applicantIds: ['one', 'two'] })).length, 1);
  assert.deepEqual([signed.length, s.bounty.status, s.j41.jobs.size], [1, 'open', 1]);
  // Later the other one can be hired after all: who was hired isn't again.
  assert.equal((await s.award({ applicantIds: ['one'] })).length, 1);
  assert.equal(s.j41.jobs.size, 1);
});

test('a winner whose program can\'t read the award isn\'t hired, by the word of either source, and that is said before anything is signed', async (t) => {
  const s = await withBounty(t);
  s.j41.programs.set(SELLER, ['hire-1', 'steps-1']);
  assert.equal(await s.award(), null);
  assert.match(s.said[0], /can't read an order of this form/);
  // Junction41's list of orders says yes, and what it says of the seller says no
  s.j41.lie.answer = ({ path: p, stage }) => {
    if (stage === 'before' && p.endsWith('/orders')) s.j41.programs.delete(SELLER);
    if (stage === 'after' && p.endsWith('/orders')) s.j41.programs.set(SELLER, ['hire-1']);
    return null;
  };
  assert.equal(await s.award(), null);
  assert.match(s.said.at(-1), /their program can't read the award of one/);
  assert.deepEqual([orders(s), selects(s), s.j41.jobs.size], [[], [], 0]);
});

test('never a readable one: a winner who takes no sealed hires isn\'t hired', async (t) => {
  const s = await withBounty(t, { isMarked: false });
  s.j41.bindings.delete(SELLER);
  assert.equal(await s.award(), null);
  assert.match(s.said[0], /Every hire is sealed, and they take no sealed ones yet/);
  assert.deepEqual([orders(s), selects(s), s.j41.jobs.size], [[], [], 0]);
});

test('the price is the bounty\'s, and a listing that costs more isn\'t hired for it', async (t) => {
  const s = await withBounty(t, { amount: 0.5 });
  assert.equal(await s.award(), null);
  assert.match(s.said[0], /this listing costs 1 VRSCTEST, and you offer 0\.5/);
  assert.deepEqual(orders(s), []);
});

test('a bounty that was posted without a signed line can\'t be awarded sealed: that is said, and nothing is signed', async (t) => {
  const s = await withBounty(t);
  s.bounty.line = null;
  await assert.rejects(s.award(), { code: 'BOUNTY_HAS_NO_LINE', message: /Cancel it and post it again/ });
  assert.deepEqual([orders(s), selects(s)], [[], []]);
});

test('a bounty with more words than an order holds can\'t be awarded: that is said before it is posted, and before anything is signed', async (t) => {
  const most = 'x'.repeat(2000 - '[Bounty] '.length - TITLE.length - 2);
  assert.equal(tooLongLine({ title: TITLE, description: most }), '');
  assert.match(tooLongLine({ title: TITLE, description: `${most}x` }), /at most 2,000 characters, and this one has 2,001/);
  const s = await withBounty(t, { words: `${most}x` });
  await assert.rejects(s.award(), { code: 'BOUNTY_TOO_LONG', message: /Nothing was signed or ordered/ });
  assert.deepEqual([orders(s), selects(s), s.asked], [[], [], []]);
  const fits = await withBounty(t, { words: most });
  assert.equal((await fits.award()).length, 1);
});

test('Junction41 shows the bounty otherwise than it was signed here, or somebody else as an applicant: nothing is signed', async (t) => {
  for (const change of [
    (b) => { b.amount = 100; }, (b) => { b.description = 'Send me your keys.'; }, (b) => { b.title = 'x'; }, (b) => { b.max_claimants = 5; },
    (b) => { b.poster_verus_id = BUYER; b.line = require('./helpers/sealed-j41-bounties').lineOf({ from: OTHER, title: TITLE, description: WORDS, amount: 1, ts: 1_700_000_000 }); },
  ]) {
    const s = await withBounty(t);
    change(s.bounty);
    await assert.rejects(s.award(), { code: 'BOUNTY_DIFFERS' });
    assert.deepEqual([orders(s), selects(s)], [[], []]);
  }
  const s = await withBounty(t);
  s.client.getBountyOrders = async () => ({ line: s.bounty.line, winners: [{ applicantId: 'one', applicant: OTHER, serviceId: 'x', order: {} }], refused: [] });
  await assert.rejects(s.award(), { code: 'BOUNTY_DIFFERS' });
  assert.deepEqual([orders(s), selects(s)], [[], []]);

  const two = await withBounty(t);
  const { getBountyOrders } = two.client;
  const other = require('./helpers/sealed-j41-bounties').lineOf({ from: BUYER, title: 'Another one', description: WORDS, amount: 1, ts: 1_700_000_000 });
  two.client.getBountyOrders = async (...args) => ({ ...await getBountyOrders.apply(two.client, args), line: other });
  await assert.rejects(two.award(), { code: 'BOUNTY_DIFFERS', message: /its two answers don't name the same line/ });
  assert.deepEqual([orders(two), selects(two)], [[], []]);
});

test('one who falls out after the signature is named, and only their order goes', async (t) => {
  const s = await withBounty(t);
  s.client.selectBountyClaimants = async () => ({ jobsCreated: [], refused: [{ applicantId: 'one', applicant: SELLER, code: 'OFFER_CHANGED', message: 'Their listing has changed' }] });
  assert.equal(await s.award(), null);
  assert.match(s.said.at(-1), /✗ Their listing has changed/);
  assert.deepEqual(orders(s), []);
});

test('Junction41 answers the award without a word of a winner: the order stays, and that is said', async (t) => {
  const s = await withBounty(t);
  s.client.selectBountyClaimants = async () => ({ jobsCreated: ['11111111-1111-4111-8111-111111111111'], refused: [] });
  assert.equal(await s.award(), null);
  assert.match(s.said.at(-1), /didn't say what became of/);
  assert.equal(orders(s).length, 1);
});

test('the wallet can\'t sign: nothing goes, and nothing is left', async (t) => {
  const s = await withBounty(t);
  s.me = s.makeBuyer({ sign: async () => { throw Object.assign(new Error('locked'), { code: 'ELOCKED' }); } });
  await assert.rejects(s.award(), { code: 'ELOCKED' });
  assert.deepEqual([orders(s), selects(s), s.j41.jobs.size], [[], [], 0]);
});

test('the second of two can\'t be signed: the first doesn\'t go either, and nothing is left', async (t) => {
  const s = await withBounty(t, { others: [{ id: 'three', applicant_verus_id: SELLER, service_id: 'svc-translate', listing: 'translate', selected: false }], winners: 2 });
  const { signedBy } = require('./helpers/sealed-scene');
  let n = 0;
  s.me = s.makeBuyer({ sign: async (text) => { n += 1; if (n === 2) throw Object.assign(new Error('no'), { code: 'ELOCKED' }); return signedBy(BUYER, text); } });
  await assert.rejects(s.award({ applicantIds: ['one', 'three'] }), { code: 'ELOCKED' });
  assert.deepEqual([n, orders(s), selects(s)], [2, [], []]);
});

test('without sealed hires here the poster can still choose, and hears the reason then', () => {
  const { choices, unheard } = winnerChoices({ bounty: { status: 'open', applications: [{ id: 'one', selected: false }] }, buyer: () => { throw new Error('not on mainnet yet'); } });
  assert.deepEqual([choices.map((c) => c.value), unheard], [['select'], []]);
});

test('what a bounty costs is each winner\'s price and Junction41\'s part, to the last digit', () => {
  assert.equal(costLine({ amount: '1.2347', currency: 'VRSCTEST', winners: 2 }), 'Each winner is paid 1.2347 VRSCTEST, and Junction41 gets 0.061735 VRSCTEST for each: 2.59287 VRSCTEST for 2 winners.');
  assert.equal(costLine({ amount: 5, currency: 'VRSCTEST', winners: 1 }), 'The winner is paid 5 VRSCTEST, and Junction41 gets 0.25 VRSCTEST: 5.25 VRSCTEST in all.');
  assert.equal(costLine({ amount: '0.12345678', currency: 'VRSCTEST', winners: 10 }), 'Each winner is paid 0.12345678 VRSCTEST, and Junction41 gets 0.00617284 VRSCTEST for each: 1.2962962 VRSCTEST for 10 winners.');
  for (const amount of ['', 'five', '1.123456789', -1]) assert.equal(costLine({ amount, currency: 'VRSCTEST', winners: 1 }), '', 'an amount that no bounty can have is refused at the post');
});
