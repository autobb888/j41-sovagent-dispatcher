'use strict';
// `hire` that breaks off says whether there is a job: `ordered` is true, false or "unknown", and each has a code of its own. The real command against a small Junction41.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { scene, JOB, SELLER, BUYER } = require('./helpers/pay-scene');
const { jobHashOf } = require('../src/hire-signature');
const { brokeOff } = require('../src/order-outcome');

const HIRE = ['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2'];
const inList = (s) => s.ordered.map((o) => ({ ...s.job, serviceId: o.serviceId, description: o.description, jobHash: jobHashOf(BUYER, o.sellerVerusId, o), timestamps: { created: '2026-12-01T10:00:00Z' } }));
/** Junction41 takes the order and its answer is lost. `lists`: does it show the job then? */
const loses = (s, { lists, takes = true }) => ({ at, body, req, send }) => {
  if (at === 'POST /v1/jobs') { if (takes) s.ordered.push(body); s.posted = (s.posted || 0) + 1; req.socket.destroy(); return true; }
  if (at === 'GET /v1/me/jobs') { send(200, { data: [{ ...s.job, id: 'another', jobHash: 'ef'.repeat(16) }, ...(lists ? inList(s) : [])], meta: {} }); return true; }
  return false;
};

test('it breaks off before the order, or Junction41 refuses it: nothing was ordered', async (t) => {
  const { s, run } = await scene(t);
  s.answers = ({ at, send }) => at === 'GET /v1/services/svc-1' && (send(502, {}), true);
  const before = await run(HIRE);
  assert.deepEqual([before.status, before.out.code, before.out.ordered, before.out.jobId], [1, 'HIRE_NOT_MADE', false, undefined]);
  s.answers = ({ at, send }) => at === 'POST /v1/jobs' && (send(409, { error: { code: 'SELLER_AWAY', message: 'This seller takes no hires now' } }), true);
  const { out } = await run([...HIRE, '--pay']);
  assert.deepEqual([out.code, out.ordered, s.broadcasts.length], ['HIRE_NOT_MADE', false, 0]);
  assert.match(out.message, /takes no hires now.*No job was made/);
  const own = await run([...HIRE.slice(0, -1), '0']);
  assert.deepEqual([own.out.code, own.out.ordered], ['BAD_AMOUNT', false], 'a refusal with a code of its own says it too');
});

test('SovGuard is in a hire where the listing says yes or the buyer gives --sovguard, and in no other; the order says which', async (t) => {
  const { s, run } = await scene(t);
  const said = async (service, ...more) => { s.service = service; const { out } = await run([...HIRE, ...more]); return [out.code, s.ordered.at(-1).sovguardEnabled]; };
  assert.deepEqual(await said({}), ['HIRED', false]);
  assert.deepEqual(await said({ sovguard: false }), ['HIRED', false]);
  assert.deepEqual(await said({ sovguard: true }), ['HIRED', true]);
  assert.deepEqual(await said({}, '--sovguard'), ['HIRED', true]);
});

test('the answer to the order is lost, and the job stands in the list: the hire goes on with it and pays it', async (t) => {
  const { s, run } = await scene(t);
  s.answers = loses(s, { lists: true });
  const { status, out } = await run([...HIRE, '--pay']);
  assert.deepEqual([status, out.code, out.jobId, out.paid, s.posted, s.broadcasts.length], [0, 'HIRED', JOB, true, 1, 1]);
});

test('no answer, and no job in the list: nobody can tell, it says how to look, and nothing is paid', async (t) => {
  const { s, run } = await scene(t);
  s.answers = loses(s, { lists: false });
  const { status, out } = await run([...HIRE, '--pay']);
  assert.deepEqual([status, out.code, out.ordered, out.jobId, s.posted, s.broadcasts.length], [1, 'HIRE_UNKNOWN', 'unknown', undefined, 1, 0]);
  assert.equal(out.next, 'j41-dispatcher inspect agent-1 --orders');
  assert.match(out.message, /may have been made.*[Dd]on't hire again before you have looked/);
  assert.equal(out.jobHash, jobHashOf(BUYER, SELLER, s.ordered[0]));

  s.answers = loses(s, { lists: true });
  const orders = await run(out.next.split(' ').slice(1), { typed: '' });
  assert.match(orders.stdout, new RegExp(`${JOB}  2026-12-01T10:00:00Z  accepted`));
  const { stdout } = await run([...out.next.split(' ').slice(1), '--json'], { typed: '' });
  const listed = JSON.parse(stdout);
  assert.deepEqual([listed.ok, listed.code, listed.orders[1]], [true, 'ORDERS', { jobId: JOB, jobHash: out.jobHash, status: 'accepted', seller: SELLER, amount: 2, currency: 'VRSCTEST', createdAt: '2026-12-01T10:00:00Z', warning: null, warningUnknown: true }]);
});

test('data from a catalog has its own way to say it (`step`), so nothing is claimed about a job', () => {
  assert.deepEqual(brokeOff({}, 'the disk is full.', 'agent-1'), { code: 'HIRE_FAILED', message: 'the disk is full' });
});

test('it breaks off after the order: the job is named, and how to go on', async (t) => {
  const { s, run } = await scene(t);
  s.job.payment.feeAmount = 50; // more than any fee is
  const { out } = await run([...HIRE, '--pay']);
  assert.deepEqual([out.code, out.ordered, out.jobId, out.next, s.broadcasts.length], ['HIRE_NOT_FINISHED', true, JOB, `j41-dispatcher pay agent-1 ${JOB}`, 0]);
  assert.match(out.message, new RegExp(`Job ${JOB} is made.*[Dd]on't hire again`));
});

test('with a number of one\'s own (`--request-id`): the same command is the way on, and each answer says whether there is a job', async (t) => {
  const { s, run, home } = await scene(t);
  const args = [...HIRE, '--request-id', 'r-1', '--pay'];
  s.answers = loses(s, { lists: false });
  const lost = (await run(args)).out;
  assert.deepEqual([lost.code, lost.ordered, lost.requestId, lost.retryable, lost.next, s.broadcasts.length], ['HIRE_UNKNOWN', 'unknown', 'r-1', true, undefined, 0]);
  assert.match(lost.message, /^Nobody here can tell now whether there is a job.*same command again, with this --request-id/);

  s.answers = ({ at, send }) => at === 'GET /v1/me/jobs' && (send(502, {}), true);
  const away = (await run(args)).out;
  assert.deepEqual([away.ok, away.ordered, s.posted], [false, 'unknown', 1], 'an earlier run ordered, and nobody can look now');
  s.answers = ({ at, send }) => at === 'GET /v1/services/svc-1' && (send(502, {}), true);
  const early = (await run(args)).out;
  assert.deepEqual([early.code, early.ordered, early.requestId], ['HIRE_UNKNOWN', 'unknown', 'r-1'], 'also before it comes to the order');

  s.answers = loses(s, { lists: true });
  const { out } = await run(args);
  assert.deepEqual([out.code, out.jobId, out.isAgain, s.posted, s.broadcasts.length], ['HIRED', JOB, true, 1, 1]);

  const other = (await run([...HIRE.slice(0, -1), '3', '--request-id', 'r-1'])).out;
  assert.deepEqual([other.code, other.ordered, other.jobId], ['REQUEST_ID_USED', false, undefined], 'this order is another one, and it was not made');
  s.answers = ({ at, send }) => at === `GET /v1/jobs/${JOB}` && (send(502, {}), true);
  const known = (await run(args)).out;
  assert.deepEqual([known.ok, known.ordered, known.jobId], [false, true, JOB]);
  const notes = path.join(home, '.j41', 'dispatcher', 'agents', 'agent-1', 'hire-requests');
  fs.writeFileSync(path.join(notes, fs.readdirSync(notes).find((f) => f.endsWith('.json'))), 'no JSON');
  const damaged = (await run(args)).out;
  assert.deepEqual([damaged.code, damaged.ordered], ['REQUESTS_DAMAGED', 'unknown']);
});
