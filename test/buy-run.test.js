'use strict';
/** src/buy: a hire that was cut off anywhere is one hire and one payment when it runs again, and nothing is bought above --max-total. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { scene, JOB, SELLER } = require('./helpers/pay-scene');
const { setUp, buy, jobsOf } = require('./helpers/sale-buyer');
const { whyOver, withFee, sumOf } = require('../src/buy/max-total');
const { runHire } = require('../src/buy/hire-run');

const HIRE = ['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2', '--pay'];
const unique = (s) => new Set(s.broadcasts).size;

test('a hire that was killed, and then the same number again: one order, one payment, and it is reported', { concurrency: 3 }, async (t) => {
  const places = ['/v1/jobs before', '/v1/jobs after', 'write 1 before', 'write 1 after', '/v1/tx/broadcast before', '/v1/tx/broadcast after', `/v1/jobs/${JOB}/payment-combined before`, `/v1/jobs/${JOB}/payment-combined after`];
  await Promise.all(places.map((at) => t.test(at, async (tt) => {
    const { s, run } = await scene(tt);
    s.looks = true;
    s.answers = ({ at: asked, send }) => asked === 'GET /v1/me/jobs' && (send(200, { data: s.ordered.length ? [{ ...s.job, serviceId: 'svc-1', description: s.ordered[0].description, jobHash: require('../src/hire-signature').jobHashOf(s.job.buyerVerusId, SELLER, s.ordered[0]), timestamps: { created: new Date().toISOString() } }] : [], meta: {} }), true);
    const args = [...HIRE, '--request-id', 'r-1'];
    const cut = await run(args, { at });
    assert.equal(cut.killed, true, 'it was killed there');
    const { status, out } = await run(args);
    assert.deepEqual([status, out.code, out.jobId, s.ordered.length, unique(s)], [0, 'HIRED', JOB, 1, 1], JSON.stringify(out));
    assert.deepEqual([...new Set(s.reported)], [out.txid]);
  })));
});

test('--max-total counts the fee: above it nothing is ordered, and at it the hire is paid', async (t) => {
  const { s, run } = await scene(t);
  const over = (await run([...HIRE, '--max-total', '2.09999999'])).out;
  assert.deepEqual([over.code, over.ordered, over.total, s.ordered.length, unique(s)], ['OVER_MAX_TOTAL', false, '2.1', 0, 0]);
  assert.match(over.message, /This costs 2\.1 VRSCTEST with Junction41's fee, and you want to pay 2\.09999999 at most\. This run ordered nothing\./);
  for (const bad of ['0', '-1', 'five', '1.123456789']) assert.equal((await run([...HIRE, '--max-total', bad])).out.code, 'BAD_MAX_TOTAL', bad);
  const { out } = await run([...HIRE, '--max-total', '2.1']);
  assert.deepEqual([out.code, s.ordered.length, unique(s)], ['HIRED', 1, 1]);
});

test('a number that nothing was ordered with yet changes nothing about the price: it is the listing\'s', async (t) => {
  const { s, run } = await scene(t);
  const cheaper = HIRE.map((a) => (a === '2' ? '1' : a));
  const { out } = await run([...cheaper, '--request-id', 'r-9']);
  assert.deepEqual([out.ok, out.code, s.ordered.length, unique(s)], [false, 'LISTING_PRICE', 0, 0]);
});

test('a fee that is higher in the order than it should be isn\'t paid either', async (t) => {
  const { s, run } = await scene(t);
  s.job.payment.feeAmount = 0.10000001;
  const { out } = await run([...HIRE, '--max-total', '2.1']);
  assert.deepEqual([out.code, out.ordered, out.jobId, unique(s)], ['OVER_MAX_TOTAL', true, JOB, 0]);
});

test('data: above --max-total nothing is ordered, and an open order isn\'t gone on with', async (t) => {
  const world = await setUp(t);
  const none = await buy(world, undefined, { maxTotal: '0.01364999' });
  assert.deepEqual([none.result.code, none.result.total, none.asked.length, jobsOf(world).length], ['OVER_MAX_TOTAL', '0.01365', 0, 0]);
  const made = await buy(world, undefined, { maxTotal: '0.01365' });
  assert.deepEqual([made.result.code, jobsOf(world).length], ['DATA_READY', 1]);
  assert.equal((await buy(world, undefined, { maxTotal: '0.01' })).result.code, 'OVER_MAX_TOTAL');
});

test('to the satoshi, for every kind of number', () => {
  assert.equal(withFee('2'), 210_000_000n);
  assert.equal(withFee(0.1), 10_500_000n);
  assert.equal(sumOf([{ amount: 0.1 }, { amount: 0.2 }]), 30_000_000n);
  assert.equal(whyOver(30_000_000n, '0.3', 'VRSCTEST'), null);
  assert.equal(whyOver(30_000_001n, 0.3, 'VRSCTEST').code, 'OVER_MAX_TOTAL');
  assert.equal(whyOver(10n ** 20n, undefined), null, 'who says nothing has no limit here');
});

test('a run never throws and never ends the process, whatever this computer does', async () => {
  const tools = { agentsDir: '/none', unlock: async () => { throw new Error('the disk is gone'); } };
  const answer = await runHire({ tools, buyerAgentId: 'agent-1', seller: SELLER, options: { yes: true }, say: () => {}, ask: () => { throw new Error('nobody is asked'); } });
  assert.deepEqual(answer, { ok: false, code: 'HIRE_NOT_MADE', message: 'the disk is gone', ordered: false });
  for (const name of fs.readdirSync(path.join(__dirname, '../src/buy'))) {
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '../src/buy', name), 'utf8'), /process\.exit|console\.|process\.stdin/, name);
  }
});
