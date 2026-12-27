'use strict';
/**
 * What a payment for more work buys in a readable hire. Only a request of this sovagent's own says how many tokens it is for; in
 * any other the amount says it, and the worker counts it, because it knows its model and the rate. A real dispatcher with real
 * workers, against a made-up Junction41.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createStandin, until, BUYER } = require('./helpers/standin-j41');
const { tokensForMore, initialTokenBudget } = require('../src/token-budget.js');

const JOB = 'job-more-0001';
const ME = 'iSeller0Standinxxxxxxxxxxxxxxxxxx';
const given = (d) => [...d.out.matchAll(/Budget increased by (\d+) tokens/g)].map((m) => Number(m[1]));
const taken = (d) => [...d.out.matchAll(/took back (\d+) of (\d+) tokens/g)].map((m) => Number(m[2]));

async function running(t) {
  const s = await createStandin();
  t.after(() => s.close());
  const job = s.addJob(JOB, { amount: 5, extensions: [] });
  const d = await s.start();
  await until('the first answer', () => s.seller(JOB).some((l) => l.startsWith('Answer to:')));
  const asks = (id, o) => { const e = { id, jobId: JOB, requester: BUYER, status: 'pending', kind: 'extension', estimatedTokens: null, createdAt: new Date().toISOString(), ...o }; job.extensions.push(e); return e; };
  const pays = (e) => { e.status = 'paid'; e.agentTxid = createHash('sha256').update(`paid ${e.id}`).digest('hex'); job.amount += e.amount; };
  return { s, d, job, asks, pays };
}

test('a buyer who asks for more pays for what the amount buys, whatever number stands beside it', async (t) => {
  const { d, asks, pays } = await running(t);
  const cheap = asks('ext-cheap-1', { amount: 0.001, estimatedTokens: 1_000_000_000 });
  await until('the yes of the dispatcher', () => cheap.status === 'approved');
  pays(cheap);
  await until('the tokens', () => given(d).length === 1);
  assert.deepEqual(given(d), [10], '0.001 of a hire that paid 5 for 50,000');
  const same = asks('ext-same-01', { amount: 5 }); // the website names no number
  await until('the yes of the dispatcher', () => same.status === 'approved');
  pays(same);
  await until('the tokens', () => given(d).length === 2);
  assert.deepEqual(given(d), [10, 50_000]);
  same.status = 'unpaid'; // its payment came back: what this one brought goes, and no more
  await until('the tokens to go', () => taken(d).length === 1);
  assert.deepEqual(taken(d), [50_000]);
  same.status = 'paid';
  await until('the tokens again', () => given(d).length === 3);
  assert.deepEqual(given(d), [10, 50_000, 50_000]);
});

test('what the sovagent asked for itself brings the tokens that it asked for; without a number the amount counts here too', async (t) => {
  const { d, asks, pays } = await running(t);
  const own = asks('ext-own-001', { requester: ME, amount: 1, estimatedTokens: 1234, status: 'approved' });
  pays(own);
  await until('the tokens', () => given(d).length === 1);
  const budget = asks('ext-own-002', { requester: ME, amount: 1, status: 'approved' }); // a budget request that the buyer agreed to
  pays(budget);
  await until('the tokens', () => given(d).length === 2);
  assert.deepEqual(given(d), [1234, 10_000]);
});

test('what an amount buys: never more for each coin than the hire itself, never more than a hire of that amount', () => {
  const rate = { J41_VRSC_USD_RATE: '1', J41_VRSC_USD_RATE_AT: String(Date.now()) };
  const of = (amountVrsc, hireVrsc, model = 'gpt-4o', env = rate) => tokensForMore({ model, amountVrsc, hireVrsc }, env);
  const whole = initialTokenBudget({ model: 'gpt-4o', amountVrsc: 1 }, rate).tokens;
  assert.equal(of(1, 1), whole);
  assert.equal(of(0.001, 1), Math.floor(whole / 1000), 'the least that a hire gets isn\'t given for each small payment');
  assert.equal(of(0.01, 5, 'no-such-model'), Math.floor(initialTokenBudget({ model: 'no-such-model', amountVrsc: 5 }, rate).tokens / 500));
  assert.equal(of(0.01, 5, 'gpt-4o', {}), 100, 'no rate');
  assert.equal(of(5, 0.5, 'no-such-model'), initialTokenBudget({ model: 'no-such-model', amountVrsc: 5 }, rate).tokens);
  assert.equal(of(1, undefined), whole, 'what the hire paid isn\'t known');
  for (const amount of [0, -1, NaN, null, undefined, 'x']) assert.equal(of(amount, 1), 0);
});
