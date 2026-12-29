'use strict';
/**
 * The award of a bounty at the winner's: a sealed order whose line (`J41-JOB|v:4`) names the bounty. The seven points that a program has to look
 * at before it says "job-4", each of them wrong on its own, and one that is right worked on to its end.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { bountyHash, bountyWords } = require('@junction41/sovagent-sdk/dist/signing/bounty-v1.js');
const { READS } = require('../src/app-id');
const { createBountyNotes, toApplyFor } = require('../src/bounty-notes');
const { createSellerScene, LISTING, SELLER, BUYER } = require('./helpers/sealed-seller-scene');
const { lineOf } = require('./helpers/sealed-j41-bounties');

const only = (s) => s.program.seller.list()[0];
const [TITLE, WORDS] = ['A poem', 'Translate this poem.\nKeep its rhyme.'];
const OTHER = 'i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV';

/** A bounty of the buyer's, and the application of the sovagent, noted as `apply-bounty` does it. */
async function withBounty(t, { note = true, amount = 1, from = BUYER, ...o } = {}) {
  const s = await createSellerScene(t, o);
  const bounty = s.j41.postBounty({ from, title: TITLE, description: WORDS, amount });
  bounty.applications.push({ id: 'application-1', applicant_verus_id: SELLER, service_id: 'svc-translate', listing: 'translate', selected: true });
  if (note) await s.program.bounties.note({ ...toApplyFor(bounty), service: 'translate', serviceId: 'svc-translate' });
  /** The poster's order for this winner. `line`: what stands in it otherwise. */
  const award = (line = {}, { text = bountyWords(TITLE, WORDS), bountyId = bounty.id } = {}) => s.buy(text, { form: 'entry', bountyHash: bountyHash(bounty.line), ...line }, { bountyId });
  return { s, bounty, award };
}

function untouched(s, job, code, field, status = 'requested') {
  assert.equal(only(s)?.code, code, only(s)?.sentence);
  if (field) assert.ok(only(s).sentence.endsWith(`(${field}).`), only(s).sentence);
  assert.deepEqual([job.status, job.accept, s.seller.list().length, s.worker.starts.length], [status, null, 0, 0], code);
}

test('it says that it reads the award, once all seven points are looked at', () => assert.ok(READS.includes('job-4')));

test('a good award is a hire like any other: taken, begun when it is paid, delivered with its words', async (t) => {
  const { s, award } = await withBounty(t);
  const { mine, job } = await award();
  assert.match(mine.line, /^J41-JOB\|v:4\|.*\|Bounty:[0-9a-f]{64}\|Ask:-\|Helpers:no\|/);
  await s.program.poll();
  assert.equal(job.status, 'accepted', JSON.stringify(only(s)));
  assert.equal(s.seller.open(mine.ref).orderText(), `[Bounty] ${TITLE}\n\n${WORDS}`);
  assert.equal(s.worker.starts.length, 0, 'nothing begins before it is paid');
  await mine.accepted((({ text, swrap, sellerSigKey, confirm }) => ({ text, swrap, sellerSigKey, confirm }))(job.accept));
  s.j41.pay(job.id);
  await s.program.poll();
  assert.equal(s.worker.starts.length, 1);
  await s.worker.desk.deliver({ text: 'Het gedicht.' });
  await s.program.poll();
  assert.equal(job.status, 'delivered');
});

test('helpers in the line change nothing here: this program has none', async (t) => {
  const { s, award } = await withBounty(t);
  const { job } = await award({ helpers: true });
  await s.program.poll();
  assert.equal(job.status, 'accepted', JSON.stringify(only(s)));
});

test('point 1: the line names a bounty exactly when the job is out of one', async (t) => {
  const { s, bounty, award } = await withBounty(t);
  const { job } = await award({}, { bountyId: null });
  await s.program.poll();
  untouched(s, job, 'HIRE_ORDER_VIEW', 'Bounty');
  s.j41.jobs.delete(job.id);

  const other = await withBounty(t);
  const { job: plain } = await other.s.buy(bountyWords(TITLE, WORDS), { form: 'entry' }, { bountyId: other.bounty.id });
  await other.s.program.poll();
  untouched(other.s, plain, 'HIRE_ORDER_VIEW', 'Bounty');
  assert.ok(bounty.id);
});

test('point 2: another line of a bounty than the one that it applied for', async (t) => {
  const { s, award } = await withBounty(t);
  const { job } = await award({ bountyHash: 'e'.repeat(64) });
  await s.program.poll();
  untouched(s, job, 'HIRE_BOUNTY_NOT_OURS');
});

test('point 2: Junction41 shows the bounty with another line now', async (t) => {
  const { s, bounty, award } = await withBounty(t);
  const { job } = await award();
  bounty.line = lineOf({ from: BUYER, title: TITLE, description: WORDS, amount: 1, ts: 1_700_000_000 });
  await s.program.poll();
  untouched(s, job, 'HIRE_BOUNTY_UNREAD');
});

test('point 3: somebody else posted the bounty than the one who orders', async (t) => {
  const { s, award } = await withBounty(t, { from: OTHER });
  const { job } = await award();
  await s.program.poll();
  untouched(s, job, 'HIRE_BOUNTY_DIFFERS', 'From');
});

test('point 3: another price than the bounty\'s, though the listing would take it', async (t) => {
  const { s, award } = await withBounty(t, { amount: 3 });
  const { job } = await award({ amount: 2, fee: 0.1 });
  await s.program.poll();
  untouched(s, job, 'HIRE_BOUNTY_DIFFERS', 'Amt');
});

test('point 4: the bounty pays less than the listing asks', async (t) => {
  const { s, award } = await withBounty(t, { amount: 0.5 });
  const { job } = await award({ amount: 0.5, fee: 0.025 });
  await s.program.poll();
  untouched(s, job, 'HIRE_ORDER_PRICE', null, 'cancelled'); // the buyer hears a no, and the place is free for another one
});

test('point 5: a bounty that it never applied for, whatever Junction41 says; and taken once it applied', async (t) => {
  const { s, bounty, award } = await withBounty(t, { note: false });
  const { job } = await award();
  await s.program.poll();
  untouched(s, job, 'HIRE_BOUNTY_NOT_OURS');
  assert.match(only(s).sentence, /apply-bounty/);
  await s.program.bounties.note({ ...toApplyFor(bounty), service: 'translate', serviceId: 'svc-translate' });
  s.pass(3_600_000);
  await s.program.poll();
  assert.equal(job.status, 'accepted', JSON.stringify(only(s)));
});

test('point 5: with another of its listings than the one that it applied with', async (t) => {
  const second = { ...LISTING, name: 'rhymes' };
  const { s, award } = await withBounty(t, { services: [LISTING, second] });
  const { job } = await award({ service: 'rhymes', termsHash: listingTermsHash(second) });
  await s.program.poll();
  untouched(s, job, 'HIRE_BOUNTY_NOT_OURS');
});

test('point 5: a note that can\'t be read takes no award, and stands as it was', async (t) => {
  const { s, award } = await withBounty(t);
  const folder = path.join(s.root, 'seller', 'bounties');
  const [name] = fs.readdirSync(folder).filter((f) => f.endsWith('.json'));
  fs.writeFileSync(path.join(folder, name), '{"v":1');
  const { job } = await award();
  await s.program.poll();
  untouched(s, job, 'BOUNTY_NOTE_DAMAGED');
  assert.equal(fs.readFileSync(path.join(folder, name), 'utf8'), '{"v":1');
});

test('point 6: the sealed words aren\'t the bounty\'s', async (t) => {
  for (const text of ['Do something else.', bountyWords(TITLE, `${WORDS} And one more.`), bountyWords(TITLE, WORDS).replace('[Bounty] ', '')]) {
    const { s, award } = await withBounty(t);
    const { job } = await award({}, { text });
    await s.program.poll();
    untouched(s, job, 'HIRE_BOUNTY_DIFFERS', 'Words');
  }
});

test('point 6: Junction41 shows other words of the bounty than the poster signed, and the order has those', async (t) => {
  const { s, bounty, award } = await withBounty(t);
  bounty.description = 'Translate all of it.';
  const { job } = await award({}, { text: bountyWords(TITLE, 'Translate all of it.') });
  await s.program.poll();
  untouched(s, job, 'HIRE_BOUNTY_DIFFERS', 'Words');
});

test('point 7: a question for data in the line, with a bounty and without', async (t) => {
  const { s, award } = await withBounty(t);
  const { job } = await award({ askHash: 'd'.repeat(64) });
  await s.program.poll();
  untouched(s, job, 'HIRE_ORDER_ASK', null, 'cancelled');

  const other = await createSellerScene(t);
  const { job: plain } = await other.buy('Translate this into Dutch.', { form: 'entry', askHash: 'd'.repeat(64) });
  await other.program.poll();
  untouched(other, plain, 'HIRE_ORDER_ASK', null, 'cancelled');
});

test('Junction41 doesn\'t give the bounty: it is asked again soon, and the award is taken then', async (t) => {
  const { s, bounty, award } = await withBounty(t);
  const { job } = await award();
  s.j41.lie.answer = ({ path: p, stage }) => (p.startsWith('/v1/bounties/') && stage === 'before' ? { status: 500, code: 'INTERNAL_ERROR' } : null);
  await s.program.poll();
  untouched(s, job, 'HIRE_BOUNTY_UNREAD');
  s.j41.lie.answer = null;
  s.pass(61_000);
  await s.program.poll();
  assert.equal(job.status, 'accepted', JSON.stringify(only(s)));
  assert.equal(bounty.status, 'open');
});

// The note itself
const J41 = { id: 'b-1', title: TITLE, description: WORDS, amount: 1, currency: 'VRSCTEST', max_claimants: 1, applications: [] };
const posted = (o = {}) => ({ ...J41, line: lineOf({ from: BUYER, title: TITLE, description: WORDS, amount: 1, ts: 1_700_000_000 }), ...o });

test('the note: a second listing is added, the same one isn\'t twice, and nothing that is there goes', async (t) => {
  const { s } = await withBounty(t);
  const notes = createBountyNotes(path.join(s.root, 'seller'));
  const it = toApplyFor(posted());
  assert.equal(notes.read('b-1'), null);
  await notes.note({ ...it, service: 'translate', serviceId: 'svc-1' });
  await notes.note({ ...it, service: 'rhymes', serviceId: 'svc-2' });
  await notes.note({ ...it, service: 'translate', serviceId: 'svc-1' });
  const { listings, ...rest } = notes.read('b-1');
  assert.deepEqual(rest, { v: 1, bountyId: 'b-1', bounty: it.bounty });
  assert.deepEqual(listings.map(({ service, serviceId }) => [service, serviceId]), [['translate', 'svc-1'], ['rhymes', 'svc-2']]);
  await assert.rejects(notes.note({ ...it, bounty: 'f'.repeat(64), service: 'x', serviceId: 'x' }), { code: 'BOUNTY_DIFFERS' });
  assert.equal(notes.read('b-1').bounty, it.bounty);
});

test('nobody applies for a bounty without a line, or for one that its poster didn\'t sign like this', () => {
  assert.throws(() => toApplyFor(posted({ line: null })), { code: 'BOUNTY_HAS_NO_LINE' });
  for (const other of [{ title: 'Another' }, { description: 'Another' }, { amount: 2 }, { currency: 'VRSC' }, { max_claimants: 2 }, { line: 'J41-BOUNTY|v:1|x' }]) {
    assert.throws(() => toApplyFor(posted(other)), { code: 'BOUNTY_DIFFERS' }, JSON.stringify(other));
  }
});
