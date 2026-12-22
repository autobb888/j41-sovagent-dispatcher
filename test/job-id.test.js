'use strict';
/** One spelling of Junction41's numbers and transaction ids, wherever they come in. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { oneSpelling, spellAnswers } = require('../src/job-id');

const ID = '3f2a9c1e-aaaa-4bbb-8ccc-0123456789ab';
const TX = 'ab'.repeat(32);
const big = (text) => text.toUpperCase();

test('a number and a transaction id are in small letters; anything else stays as it is', () => {
  for (const [from, to] of [[big(ID), ID], [ID, ID], [`ext:${big(ID)}`, `ext:${ID}`], [big(TX), TX]]) assert.equal(oneSpelling(from), to);
  for (const other of ['iSe11erAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'Agent-1', 'job-A', '', null, undefined, 7]) assert.equal(oneSpelling(other), other);
});

test('every answer of a client says them in one spelling, and one about another job than the one asked for is none', async () => {
  let answer;
  const client = spellAnswers({
    async request() { return answer; },
    async getJob() { return (await this.request()).data; },
    async getMyJobs() { return this.request(); },
  });
  const text = `Look at ${big(ID)}`;
  answer = { data: { id: big(ID), description: text, sellerVerusId: 'iABC', payment: { txid: big(TX) }, strandedExtensionPayments: [{ legId: `ext:${big(ID)}`, agentTxid: big(TX) }] } };
  const right = { id: ID, description: text, sellerVerusId: 'iABC', payment: { txid: TX }, strandedExtensionPayments: [{ legId: `ext:${ID}`, agentTxid: TX }] };
  assert.deepEqual(await client.getJob(ID), right);
  assert.deepEqual(await client.getJob(big(ID)), right);
  await assert.rejects(client.getJob(ID.replace('3', '4')), (e) => e.code === 'OTHER_JOB' && /another job than the one asked for/.test(e.message));
  answer = { data: [{ id: big(ID) }], meta: { total: 1 } };
  assert.deepEqual(await client.getMyJobs(), { data: [{ id: ID }], meta: { total: 1 } });
  answer = { data: null };
  assert.equal(await client.getJob(ID), null);
});

test('a client that only has some of the calls, and one that was spelled already', async () => {
  const stub = { getJob: async () => ({ id: big(ID) }) };
  assert.equal(spellAnswers(spellAnswers(stub)), stub);
  assert.deepEqual(await stub.getJob(ID), { id: ID });
  assert.equal(spellAnswers(undefined), undefined);
});
