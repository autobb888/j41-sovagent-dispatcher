'use strict';
/** The seller's no by hand, and what a buyer reads and pays where the seller picks who can order: the real commands against a Junction41 that counts what leaves. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { scene, BUYER, JOB, SELLER } = require('./helpers/pay-scene');
const { door: { terms: { sellerPicks } } } = require('../src/junction41-rules');

const WORDS = 'The seller has no time for this now. Try again later, or look for another seller.';
/** The sovagent of the scene sells here. `says`: what Junction41 answers to the no. */
async function seller(t, { job = {}, says = ({ reason, note = null }) => [200, { data: { id: JOB, status: 'cancelled', sale: { stage: 'declined' }, declined: { reason, message: WORDS, note } } }] } = {}) {
  const x = await scene(t);
  Object.assign(x.s.job, { buyerVerusId: SELLER, sellerVerusId: BUYER, status: 'requested', ...job });
  x.noes = [];
  x.s.answers = ({ at, body, send }) => {
    if (at !== `POST /v1/jobs/${JOB}/decline`) return false;
    x.noes.push(body);
    send(...says(body));
    return true;
  };
  x.decline = (...args) => x.run(['decline', 'agent-1', JOB, ...args], { typed: '' });
  return x;
}
const no = (status, code, message, details) => () => [status, { error: { code, message, ...(details && { details }) } }];

test('decline: the reason and the sentence go to Junction41, and the seller reads what the buyer reads', async (t) => {
  for (const status of ['requested', 'accepted']) {
    const x = await seller(t, { job: { status } });
    const r = await x.decline('--reason', 'no_time', '--note', 'Back in January.');
    assert.deepEqual([r.status, x.noes], [0, [{ reason: 'no_time', note: 'Back in January.' }]], r.stderr);
    assert.ok(r.stdout.includes(WORDS), r.stdout);
  }
  const x = await seller(t);
  assert.equal((await x.decline()).status, 0);
  assert.deepEqual(x.noes, [{ reason: 'other' }]);
});

test('decline: once it is taken and a payment is seen it says no, and nothing is told as done', async (t) => {
  const x = await seller(t, { job: { status: 'accepted' }, says: no(409, 'PAYMENT_UNDER_WAY', 'A payment for this hire is on its way.') });
  const r = await x.decline('--reason', 'no_time');
  assert.deepEqual([r.status, r.stdout.includes('is declined')], [1, false]);
  assert.match(r.stderr, /PAYMENT_UNDER_WAY: A payment for this hire is on its way\./);
});

test('decline: a Junction41 that can\'t take it yet, a reason that isn\'t one, and words for a sealed hire change nothing', async (t) => {
  for (const says of [
    no(400, 'VALIDATION_ERROR', 'Invalid answer', [{ path: ['reason'], message: "Invalid enum value. Expected 'SOLD_OUT', received 'no_time'" }]),
    no(404, 'NOT_FOUND', `Route POST /v1/jobs/${JOB}/decline not found`),
  ]) {
    const old = await seller(t, { says });
    const r = await old.decline('--reason', 'no_time');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /DECLINE_NOT_THERE: .*Nothing has changed\./);
  }
  const x = await seller(t, { job: { sealed: { v: 2 } } });
  for (const [args, code] of [[['--reason', 'bored'], 'BAD_REASON'], [['--note', 'x'.repeat(201)], 'NOTE_TOO_LONG'], [['--note', '👋'.repeat(101)], 'NOTE_TOO_LONG'], [['--note', 'Secret'], 'SEALED_HIRE_REQUIRED']]) {
    const is = await x.decline(...args);
    assert.equal(is.status, 1);
    assert.ok(is.stderr.includes(`${code}: `) && is.stderr.includes('Nothing has changed.'), is.stderr);
  }
  assert.deepEqual(x.noes, []);
});

test('decline: anything else that Junction41 refuses is said in Junction41\'s own words', async (t) => {
  const HIDDEN = 'The note has characters in it that can\'t be seen. Write it as plain text.';
  for (const [says, words] of [
    [no(400, 'VALIDATION_ERROR', 'Invalid answer', [{ path: ['note'], message: HIDDEN }]), `VALIDATION_ERROR: ${HIDDEN}`],
    [no(400, 'VALIDATION_ERROR', 'Something is wrong with it.'), 'VALIDATION_ERROR: Something is wrong with it.'],
    [no(404, 'NOT_FOUND', 'You have no hire with this job id.'), 'NOT_FOUND: You have no hire with this job id.'],
  ]) {
    const x = await seller(t, { says });
    const r = await x.decline('--reason', 'no_time', '--note', '👋'.repeat(100));
    assert.deepEqual([r.status, x.noes.length, r.stderr.includes(words), r.stderr.includes('DECLINE_NOT_THERE')], [1, 1, true, false], r.stderr);
  }
});

test('decline: what is paid already is owed back, for work and for data, and it says so', async (t) => {
  const [none, paid] = [{ txid: null, verified: false }, { txid: 'aa'.repeat(32), verified: false }];
  for (const kind of [{}, { sale: { stage: 'hired' }, serviceType: 'dataset' }]) {
    // The last one: Junction41 finds a payment that nobody had reported, and says so with the no.
    for (const [before, after, isOwed] of [[none, none, false], [paid, paid, true], [none, paid, true]]) {
      const x = await seller(t, { job: { ...kind, payment: before }, says: ({ reason }) => [200, { data: { id: JOB, status: 'cancelled', payment: after, sale: kind.sale && { stage: 'declined' }, declined: { reason, message: WORDS, note: null } } }] });
      const r = await x.decline('--reason', 'no_time');
      assert.deepEqual([r.status, /you owe that back: `j41-dispatcher refunds list`/.test(r.stdout)], [0, isOwed], r.stderr);
    }
  }
});

const HIRE = ['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2', '--pay'];
/** A seller who picks who can order. `then`: the job once it has been read `after` times. */
async function picky(t, { then = null, after = 1, status = 'invite' } = {}) {
  const x = await scene(t, { seller: { status }, picks: status === 'invite' }); // whose listing says nothing of it, as with a Junction41 of before
  let read = 0;
  x.s.answers = ({ at }) => {
    if (then && at === `GET /v1/jobs/${JOB}` && x.s.ordered.length && (read += 1) > after) Object.assign(x.s.job, then);
    return false;
  };
  x.saysYes = async () => { await x.s.saysYes(); x.s.job.status = 'accepted'; };
  return x;
}
const SOON = { env: { J41_ACCEPT_WAIT_MS: '1' } };

test('hire: the buyer reads that the seller picks, and nothing is paid before the seller\'s yes', async (t) => {
  const x = await picky(t);
  const r = await x.run(HIRE, SOON);
  assert.deepEqual([r.status, r.out.code, r.out.jobId, r.out.retryable, x.s.ordered.length, x.s.broadcasts.length], [1, 'ACCEPT_PENDING', JOB, true, 1, 0], JSON.stringify(r.out));
  const later = await x.run(['pay', 'agent-1', JOB]);
  assert.deepEqual([later.status, later.out.code, later.out.retryable, x.s.broadcasts.length], [1, 'ACCEPT_PENDING', true, 0], JSON.stringify(later.out));
  await x.saysYes();
  const paid = await x.run(['pay', 'agent-1', JOB]);
  assert.deepEqual([paid.status, x.s.broadcasts.length], [0, 1], JSON.stringify(paid.out));

  const shown = await picky(t);
  const { stdout } = await shown.run(HIRE, { ...SOON, typed: '' });
  assert.ok(stdout.replace(/\s+/g, ' ').includes(sellerPicks), stdout);
  const open = await picky(t, { status: 'active' });
  const o = await open.run(HIRE, { typed: '' });
  assert.ok(!o.stdout.replace(/\s+/g, ' ').includes(sellerPicks), o.stdout);
});

test('hire: a seller who picks says yes while the command waits, and then it is paid', async (t) => {
  const x = await picky(t);
  const going = x.run(HIRE);
  while (!x.s.saysYes) await new Promise((go) => { setTimeout(go, 50); });
  await x.saysYes();
  const r = await going;
  assert.deepEqual([r.status, x.s.broadcasts.length], [0, 1], JSON.stringify(r.out));
});

test('a hire that the seller declined takes no payment, and says why', async (t) => {
  const x = await picky(t, { then: { status: 'cancelled', declined: { reason: 'no_time', message: WORDS } } });
  const r = await x.run(HIRE);
  assert.deepEqual([r.status, r.out.code, x.s.broadcasts.length], [1, 'SELLER_DECLINED', 0], JSON.stringify(r.out));
  assert.ok(r.out.message.startsWith(WORDS), r.out.message);
  const p = await x.run(['pay', 'agent-1', JOB]);
  assert.deepEqual([p.status, p.out.code, p.out.message, x.s.broadcasts.length], [1, 'SELLER_DECLINED', `${WORDS} Nothing is paid.`, 0]);
  Object.assign(x.s.job.payment, { txid: 'aa'.repeat(32), verified: false }); // paid from another program meanwhile
  const again = await x.run(['pay', 'agent-1', JOB]);
  assert.deepEqual([again.out.code, again.out.message.endsWith(' You have paid for it, and the seller owes you that back.'), x.s.broadcasts.length], ['SELLER_DECLINED', true, 0], JSON.stringify(again.out));

  // One from before, which Junction41 can read, can have a note.
  const old = await scene(t);
  Object.assign(old.s.job, { status: 'cancelled', declined: { reason: 'no_time', message: WORDS, note: 'Back in January.' } });
  const its = (await old.run(['pay', 'agent-1', JOB])).out;
  assert.deepEqual([its.code, its.message, old.s.broadcasts.length], ['PAY_DECLINED', `${WORDS} The seller's note: "Back in January."`, 0]);
});
