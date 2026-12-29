'use strict';
/** Hires of a sovagent that somebody runs for its owner, with the buyer's real commands: the owner is paid, and everybody reads who runs it before they say yes. */
process.env.NODE_ENV = 'test';
process.env.J41_ALLOW_INSECURE = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { READABLE } = require('./helpers/order-scene');
const { hostedIn, noting, HOST, HOST_NAME, OWNER, OWNER_NAME, OTHER, RUN_BY, RUN_BY_NOT_SAID, SAYS } = require('./helpers/hosted-scene');
const { pays } = require('./helpers/pay-scene');
const { SELLER, createCliScene } = require('./helpers/sealed-cli-scene');

async function scene(t) {
  const x = hostedIn(await createCliScene(t));
  x.sellsAtOnce = true;
  return x;
}
const ordersOf = (x) => x.hits.filter((at) => at === 'POST /v1/jobs').length;
const only = (x, address) => x.broadcasts.length === 1 && pays(x.broadcasts[0], address) && !pays(x.broadcasts[0], SELLER);

test('hired and paid: the order names the owner, and the money goes there', async (t) => {
  const x = await scene(t);
  const { out } = await x.hire();
  assert.equal(out.code, 'HIRED', JSON.stringify(out));
  assert.deepEqual(out.runBy, RUN_BY_NOT_SAID);
  assert.equal(parseHireLine(x.job(out.jobId).text).payTo, OWNER);
  const paid = await x.run(['pay', 'one', out.jobId]);
  assert.equal(paid.out.code, 'PAID', JSON.stringify(paid.out));
  assert.ok(only(x, OWNER));
});

test('a person reads who runs it, who is paid and who can read along before the question; a no orders nothing', async (t) => {
  const x = await scene(t);
  const { stdout } = await x.hire([], { typed: 'n\n' });
  assert.ok(stdout.includes(SAYS), stdout);
  assert.ok(stdout.indexOf(SAYS) < stdout.indexOf('(y/N)'));
  assert.match(stdout, /Who reads it: .*cloud\.agentplatform\.VRSCTEST@/);
  assert.equal(ordersOf(x), 0);
});

test('what is noted about whoever runs it, and about its owner, stands before the question of hire and pay, and in the answer of a program', async (t) => {
  const x = await scene(t);
  const [host, owner] = ['host', 'owner'].map((as) => [{ kind: 'not_delivered', times: 1, last: '2026-12-01', text: `As the ${as} of a@: a hire that never came`, as }]);
  const NOT_SAID_OF = `Junction41 didn't say whether anything is noted about ${HOST_NAME} or ${OWNER_NAME}.`;
  const lines = { [HOST]: `${HOST_NAME}  [!] Warning: ${host[0].text}`, [OWNER]: `${OWNER_NAME}  [!] Warning: ${owner[0].text}` };
  const reads = (stdout, seen) => {
    for (const line of [...Object.values(lines), NOT_SAID_OF]) {
      assert.deepEqual([line, stdout.split(line).length - 1], [line, seen.includes(line) ? 1 : 0], stdout);
      if (seen.includes(line)) assert.ok(stdout.indexOf(line) < stdout.indexOf('(y/N)'), stdout);
    }
  };
  x.front = noting({});
  const { out } = await x.hire();
  assert.deepEqual([out.code, out.warning, out.runBy], ['HIRED', null, { ...RUN_BY, warning: null, ownerWarning: null }], JSON.stringify(out));
  for (const [noted, seen] of [[{}, []], [{ [HOST]: host }, [lines[HOST]]], [{ [HOST]: host, [OWNER]: owner }, [lines[HOST], lines[OWNER]]], [null, [NOT_SAID_OF]]]) {
    x.front = noted && noting(noted);
    reads((await x.hire([], { typed: 'n\n' })).stdout, seen);
    reads((await x.run(['pay', 'one', out.jobId], { typed: 'n\n' })).stdout, seen);
  }
  assert.deepEqual([ordersOf(x), x.broadcasts.length], [1, 0]);
  x.front = noting({ [OWNER]: owner });
  const { out: paid } = await x.run(['pay', 'one', out.jobId]);
  assert.deepEqual([paid.code, paid.warning, paid.runBy], ['PAID', null, { ...RUN_BY, warning: null, ownerWarning: owner }], JSON.stringify(paid));
});

test('Junction41 names the sovagent\'s own address for a job of a hosted one: whom the order names is paid all the same', async (t) => {
  const x = await scene(t);
  const { out } = await x.hire();
  x.j41.lie.view = (view) => { if (view.payment?.address) view.payment.address = SELLER; };
  const { out: paid } = await x.run(['pay', 'one', out.jobId]);
  assert.equal(paid.code, 'PAID', JSON.stringify(paid));
  assert.ok(only(x, OWNER));
});

test('nobody can say who owns it, or its owner is revoked: nothing is ordered', async (t) => {
  const x = await scene(t);
  x.host({ recoveryauthority: OTHER });
  const { out } = await x.hire();
  assert.deepEqual([out.code, ordersOf(x)], ['PAY_NOBODY', 0], JSON.stringify(out));
  x.host();
  x.s.chain[OWNER].flags = 0x8000;
  const { out: revoked } = await x.hire();
  assert.deepEqual([revoked.code, ordersOf(x)], ['PAY_NOBODY', 0], JSON.stringify(revoked));
});

test('data, a model or a computer of a hosted one: not with this program, and nothing is ordered', async (t) => {
  const x = await scene(t);
  const { out } = await x.hire(['--dataset', 'apples']);
  assert.deepEqual([out.code, ordersOf(x)], ['HOSTED_NOT_HERE', 0], JSON.stringify(out));
});

test('the node doesn\'t answer: nothing is ordered on Junction41\'s word, whether it says that somebody runs it or not', async (t) => {
  const x = await scene(t);
  x.nodeIsDown = true;
  for (const runBy of [undefined, RUN_BY]) {
    x.listing = { ...x.listing, runBy };
    const { out } = await x.hire();
    assert.deepEqual([out.code, out.retryable, ordersOf(x)], ['SELLER_UNREAD', true, 0], JSON.stringify(out));
  }
});

test('one of the version before, which Junction41 can read, goes on: its owner is paid, and nobody else whom Junction41 names', async (t) => {
  const x = hostedIn(await createCliScene(t, READABLE));
  const job = await x.orderedBefore('r-1', { payTo: OWNER });
  const { out: no } = await x.run(['pay', 'one', job.id]);
  assert.deepEqual([no.code, x.broadcasts.length], ['PAY_ADDRESS_MISMATCH', 0], JSON.stringify(no));
  job.payment.address = OWNER;
  const { out } = await x.hire(['--request-id', 'r-1', '--pay']);
  assert.deepEqual([out.code, out.jobId, out.isAgain, out.paid, ordersOf(x)], ['HIRED', job.id, true, true, 0], JSON.stringify(out));
  assert.ok(only(x, OWNER));
});

test('hired and paid with one command: the same sentence, and the owner is paid', async (t) => {
  const x = await scene(t);
  const { out } = await x.hire(['--pay']);
  assert.deepEqual([out.code, out.sealed, out.paid], ['HIRED', true, true], JSON.stringify(out));
  assert.deepEqual(out.runBy, RUN_BY_NOT_SAID);
  assert.ok(only(x, OWNER));
});
