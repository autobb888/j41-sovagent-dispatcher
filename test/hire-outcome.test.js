'use strict';
// `hire` that breaks off says whether there is a job: `ordered` is true, false or "unknown", and each has a code of its own. The real command against a small Junction41.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { scene, JOB, SELLER } = require('./helpers/pay-scene');
const { brokeOff } = require('../src/order-outcome');

const HIRE = ['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2'];
test('it breaks off before the order, or Junction41 refuses it: nothing was ordered', async (t) => {
  const { s, run } = await scene(t);
  s.answers = ({ at, send }) => at === 'GET /v1/services/svc-1' && (send(502, {}), true);
  const before = await run(HIRE);
  assert.deepEqual([before.status, before.out.code, before.out.ordered, before.out.jobId], [1, 'HIRE_NOT_MADE', false, undefined]);
  s.answers = ({ at, send }) => at === 'POST /v1/jobs' && (send(409, { error: { code: 'SELLER_AWAY', message: 'This seller takes no hires now' } }), true);
  const { out } = await run([...HIRE, '--pay']);
  assert.deepEqual([out.code, out.ordered, s.broadcasts.length], ['HIRE_ORDER_NOT_TAKEN', false, 0]);
  assert.match(out.message, /didn't take the order, so there is no hire, and nothing is paid/);
  const own = await run([...HIRE.slice(0, -1), '0']);
  assert.deepEqual([own.out.code, own.out.ordered], ['BAD_AMOUNT', false], 'a refusal with a code of its own says it too');
});

test('no SovGuard is in an order that nobody asked for one in, and --sovguard orders nothing', async (t) => {
  const { s, run } = await scene(t);
  const { out } = await run(HIRE);
  assert.deepEqual([out.code, s.ordered[0].sovguardToSeller, s.ordered[0].sovguardToBuyer], ['HIRED', null, null], JSON.stringify(out));
  const asked = (await run([...HIRE, '--sovguard'])).out;
  assert.deepEqual([asked.code, asked.ordered, s.ordered.length], ['SOVGUARD_NOT_HERE', false, 1]);
});

for (const loses of ['the order', 'the answer']) {
  test(`${loses} gets lost: nobody can tell, nothing is paid, and the same command again makes no second hire`, async (t) => {
    const { s, run } = await scene(t, { loses });
    const first = (await run([...HIRE, '--pay'])).out;
    assert.deepEqual([first.code, first.ordered, first.jobId, first.retryable, s.broadcasts.length], ['HIRE_ORDER_WAITS', 'unknown', undefined, true, 0], JSON.stringify(first));
    assert.match(first.message, /hasn't said yet that it has the order.*same again with the same --request-id: that makes no second hire/);
    assert.match(first.requestId, /^[0-9a-f-]{36}$/, 'it says which one, also where nobody gave one');
    s.loses = null;
    const { status, out } = await run([...HIRE, '--pay', '--request-id', first.requestId]);
    assert.deepEqual([status, out.code, out.jobId, out.paid, s.ordered.length, s.broadcasts.length], [0, 'HIRED', JOB, true, 1, 1], JSON.stringify(out));
  });
}

test('data from a catalog has its own way to say it (`step`), so nothing is claimed about a job', () => {
  assert.deepEqual(brokeOff({}, 'the disk is full.', 'agent-1'), { code: 'HIRE_FAILED', message: 'the disk is full' });
});

test('it breaks off after the order: the job is named, and how to go on', async (t) => {
  const { s, run } = await scene(t, { onBroadcast: 'refused' });
  const { out } = await run([...HIRE, '--pay']);
  assert.deepEqual([out.ok, out.ordered, out.jobId, s.ordered.length], [false, true, JOB, 1], JSON.stringify(out));
  assert.match(out.message, new RegExp(`j41-dispatcher pay agent-1 ${JOB}`), JSON.stringify(out));
  assert.deepEqual(brokeOff({ ordered: true, jobId: JOB }, 'the disk is full.', 'agent-1'), {
    code: 'HIRE_NOT_FINISHED', next: `j41-dispatcher pay agent-1 ${JOB}`, message: `Job ${JOB} is made, and then it broke off: the disk is full. Don't hire again. This pays it, or finds the payment if there is one: j41-dispatcher pay agent-1 ${JOB}`,
  });
});

test('with a number of one\'s own (`--request-id`): the same command is the way on, and each answer says whether there is a job', async (t) => {
  const { s, run, home } = await scene(t, { loses: 'the answer' });
  const args = [...HIRE, '--request-id', 'r-1', '--pay'];
  const lost = (await run(args)).out;
  assert.deepEqual([lost.code, lost.ordered, lost.requestId, lost.retryable, s.broadcasts.length], ['HIRE_ORDER_WAITS', 'unknown', 'r-1', true, 0]);
  s.answers = ({ at, send }) => at === 'GET /v1/services/svc-1' && (send(502, {}), true);
  const early = (await run(args)).out;
  assert.deepEqual([early.ok, early.ordered, early.requestId, early.retryable], [false, 'unknown', 'r-1', true], `also before it comes to the order: ${JSON.stringify(early)}`);

  Object.assign(s, { loses: null, answers: null });
  const { out } = await run(args);
  assert.deepEqual([out.code, out.jobId, out.isAgain, s.ordered.length, s.broadcasts.length], ['HIRED', JOB, true, 1, 1], JSON.stringify(out));

  const other = (await run([...HIRE.slice(0, -1), '3', '--request-id', 'r-1'])).out;
  assert.deepEqual([other.code, other.ordered, other.jobId], ['REQUEST_ID_USED', false, undefined], 'this order is another one, and it was not made');
  s.answers = ({ at, send }) => at === `GET /v1/jobs/${JOB}` && (send(502, {}), true);
  const known = (await run(args)).out;
  assert.deepEqual([known.ok, known.ordered, known.jobId], [false, true, JOB]);
  const notes = path.join(home, '.j41', 'dispatcher', 'agents', 'agent-1', 'hire-requests');
  for (const f of fs.readdirSync(notes).filter((name) => name.endsWith('.json'))) fs.writeFileSync(path.join(notes, f), 'no JSON');
  const damaged = (await run(args)).out;
  assert.deepEqual([damaged.code, damaged.ordered], ['REQUESTS_DAMAGED', 'unknown']);
});

test('a buyer\'s orders can be listed, with what each costs and where it stands', async (t) => {
  const { s, run } = await scene(t);
  s.answers = ({ at, send }) => at === 'GET /v1/me/jobs' && (send(200, { data: [{ ...s.job, timestamps: { created: '2026-12-01T10:00:00Z' } }], meta: {} }), true);
  const { stdout } = await run(['inspect', 'agent-1', '--orders'], { typed: '' });
  assert.match(stdout, new RegExp(`${JOB}  2026-12-01T10:00:00Z  accepted`));
  const listed = JSON.parse((await run(['inspect', 'agent-1', '--orders', '--json'], { typed: '' })).stdout);
  assert.deepEqual([listed.ok, listed.code, listed.orders[0]], [true, 'ORDERS', { jobId: JOB, jobHash: s.job.jobHash, status: 'accepted', seller: SELLER, amount: 2, currency: 'VRSCTEST', createdAt: '2026-12-01T10:00:00Z', warning: null, warningUnknown: true }]);
  // A payment that Junction41 can't place stands under each order that it fits.
  const [X, message] = ['cd'.repeat(32), 'It fits two of your orders.'];
  s.job.paymentAmbiguities = [{ txid: X, legs: [`hire:${JOB}`], reason: 'ambiguous', message, until: null }];
  const [order] = JSON.parse((await run(['inspect', 'agent-1', '--orders', '--json'], { typed: '' })).stdout).orders;
  assert.deepEqual(order.unplaced, [{ txid: X, reason: 'ambiguous', message, until: null }]);
  assert.match((await run(['inspect', 'agent-1', '--orders'], { typed: '' })).stdout, new RegExp(`accepted [^\\n]*\\n    payment ${X}: ${message} Don't pay the seller again\\. If it is for this one, pay Junction41's part of that on the website, and it counts\\.\\n`));
});
