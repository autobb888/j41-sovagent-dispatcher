'use strict';
/** The same `hire` command again, typed by a person: it asks about what is left to do. An order that is there isn't ordered again, and what is paid isn't asked about. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCliScene } = require('./helpers/sealed-cli-scene');
const { scene, JOB, SELLER, NAME } = require('./helpers/pay-scene');

/** Each question, without the lines above it. */
const questions = (stdout) => stdout.split(/(?<=\(y\/N\))/).slice(0, -1).map((part) => part.split('\n').at(-1).trim());

test('a sealed order that is there: the question is about its payment, a no pays nothing, and once it is paid nobody is asked', async (t) => {
  const x = await createCliScene(t);
  const hire = async (more, typed) => { const { status, stdout, stderr } = await x.hire(['--request-id', 'r-1', ...more], { typed }); return { status, stdout, stderr, asked: questions(stdout) }; };
  const is = () => [x.j41.jobs.size, x.broadcasts.length];

  const first = await hire([], ['y']);
  const [id] = x.j41.jobs.keys();
  assert.deepEqual([first.status, first.asked.length, ...is()], [0, 1, 1, 0], first.stdout + first.stderr);
  assert.match(first.asked[0], /^Create this job for 1 with .* without paying yet\? \(y\/N\)$/);

  const same = await hire([], '');
  assert.deepEqual([same.status, same.asked, ...is()], [0, [], 1, 0], 'nothing is left to do, so nobody is asked');
  assert.match(same.stdout, new RegExp(`✅ Job ${id} is the one that was ordered with this --request-id`));
  assert.match(same.stdout, /Pay later: /);

  const early = await hire(['--pay'], '');
  assert.deepEqual([early.status, early.asked, ...is()], [1, [], 1, 0], 'the seller hasn\'t taken it, so there is nothing to pay yet');
  await x.program.poll();

  const no = await hire(['--pay'], ['n']);
  assert.deepEqual([no.status, no.asked.length, ...is()], [0, 1, 1, 0], no.stdout + no.stderr); // whoever says no ends the command well, as before
  assert.match(no.stdout, new RegExp(`${id} is ordered, and not paid yet\\. Pay it now: 1\\.05 \\(1 to the seller, and a fee of 0\\.05\\) to .*\\? This spends the buyer's wallet\\. \\(y/N\\)`));
  assert.doesNotMatch(no.stdout, /Broadcast|Create this job/);
  assert.match(no.stdout + no.stderr, new RegExp(`Cancelled\\. Nothing was paid\\. ${id} is ordered still`));
  const nobody = await hire(['--pay'], '');
  assert.deepEqual([nobody.status, ...is()], [1, 1, 0]);
  assert.match(nobody.stderr, /Nobody answered, so nothing was paid\./);

  const yes = await hire(['--pay'], ['y']);
  assert.deepEqual([yes.status, yes.asked.length, ...is()], [0, 1, 1, 1], yes.stdout + yes.stderr);
  for (const [when, before] of [['its note says that it is paid', () => {}], ['Junction41 says so', () => x.paid(id)]]) {
    await before();
    const paid = await hire(['--pay'], '');
    assert.deepEqual([paid.status, paid.asked, ...is()], [0, [], 1, 1], `${when}: ${paid.stdout}${paid.stderr}`);
    assert.match(paid.stdout, /It is paid already \(.*\)\. No second payment was sent\./, when);
  }
  const looked = await hire([], '');
  assert.deepEqual([looked.asked, /Pay later/.test(looked.stdout), /It is paid already/.test(looked.stdout)], [[], false, true], looked.stdout);

  const other = await x.run(x.hireArgs(['--description', 'Something else.', '--pay', '--request-id', 'r-1']), { typed: ['y', 'y'] });
  assert.deepEqual([other.status, questions(other.stdout), ...is()], [1, [], 1, 1], 'another order under this number is refused, and nobody is asked for a yes to it');
  assert.match(other.stderr, /This --request-id was used for another order/);
});

test('a payment that was cut off goes out as it was signed: whoever said yes to it isn\'t asked again', async (t) => {
  const x = await createCliScene(t);
  await x.hire(['--request-id', 'r-1']);
  await x.program.poll();
  const cut = await x.hire(['--request-id', 'r-1', '--pay'], { typed: ['y'], kill: '/v1/tx/broadcast before' });
  assert.equal(cut.killed, true, 'it was killed there');
  const again = await x.hire(['--request-id', 'r-1', '--pay'], { typed: '' });
  assert.deepEqual([again.status, questions(again.stdout), new Set(x.broadcasts).size, x.j41.jobs.size], [0, [], 1, 1], again.stdout + again.stderr);
});

test('the same for a model: it is asked once about the payment, with the fee in it, and never about one that was made', async (t) => {
  const { s, run } = await scene(t);
  s.answers = ({ at, send }) => at === 'GET /v1/me/jobs' && (send(200, { data: [] }), true);
  const args = ['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2', '--request-id', 'r-1'];
  const is = () => [s.ordered.length, new Set(s.broadcasts).size];
  const first = await run(args, { typed: 'y\n' });
  assert.deepEqual([first.status, ...is()], [0, 1, 0], first.stdout + first.stderr);
  s.knowsBuyer = false; // what the account says is for what is ordered: an order that is there goes on without it

  const no = await run([...args, '--pay'], { typed: 'n\n' });
  assert.deepEqual([no.status, questions(no.stdout).length, ...is()], [0, 1, 1, 0], no.stdout + no.stderr);
  assert.match(no.stdout, new RegExp(`${JOB} is ordered, and not paid yet\\. Pay it now: 2\\.1 \\(2 to the seller, and a fee of 0\\.1\\) to `));
  const yes = await run([...args, '--pay'], { typed: 'y\n' });
  assert.deepEqual([yes.status, ...is()], [0, 1, 1], yes.stdout + yes.stderr);
  const paid = await run([...args, '--pay'], { typed: '' });
  assert.deepEqual([paid.status, questions(paid.stdout), ...is()], [0, [], 1, 1], paid.stdout + paid.stderr);

  const other = await run([...args, '--description', 'Something else.', '--pay'], { typed: 'y\n' });
  assert.deepEqual([other.status, questions(other.stdout), ...is()], [1, [], 1, 1], other.stdout + other.stderr);
  assert.match(other.stderr, /This --request-id was used for another order\. Nothing was ordered\./);
});

test('an order that isn\'t there yet is asked about as before: one yes for the order and its payment', async (t) => {
  const { s, run } = await scene(t);
  s.answers = ({ at, send }) => at === 'GET /v1/me/jobs' && (send(200, { data: [] }), true);
  const hire = (typed) => run(['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2', '--request-id', 'r-1', '--pay'], { typed });
  const no = await hire('n\n');
  assert.deepEqual([questions(no.stdout).length, s.ordered.length, s.broadcasts.length], [1, 0, 0]);
  const yes = await hire('y\n');
  assert.deepEqual([yes.status, questions(yes.stdout), s.ordered.length, new Set(s.broadcasts).size], [0, [`Broadcast dual payment of 2 to ${NAME} (${SELLER})? This spends the buyer's wallet. (y/N)`], 1, 1], yes.stdout + yes.stderr);
});
