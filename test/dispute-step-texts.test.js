'use strict';
/** The signed texts of a dispute: the first 16 characters of the hire's number in a readable hire, all 64 in a sealed one. The vectors are the SDK's. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/index.js');
const sdk = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { createJobSigner } = require('../src/job-signer');
const { buildBrokeredMessage } = require('../src/sign-broker');
const { texts } = require('./fixtures/dispute-step-texts.json');

test('the texts of the SDK that is installed are those of the vectors', () => {
  assert.equal(texts.length, 7);
  for (const { builder, args, text } of texts) assert.equal(sdk[builder](...args), text);
});

test('the answer to a dispute has the whole number in a sealed hire, whoever signs it: the broker or the worker', async () => {
  const answers = texts.filter((v) => v.builder === 'buildDisputeRespondMessage');
  const local = createJobSigner({ wif: generateKeypair('verustest').wif, network: 'verustest', brokerEnabled: false });
  for (const { args: [{ jobHash, action, timestamp, isSealed }], text } of answers) {
    const job = { id: 'job-1', jobHash, buyerVerusId: 'buyer@', amount: 5, currency: 'VRSCTEST', ...(isSealed ? { sealed: { v: 1 } } : {}) };
    assert.equal(buildBrokeredMessage(job, { type: 'dispute_respond', jobId: job.id, action }, timestamp).message, text);
    const { message, timestamp: ts } = await local.signDisputeRespond({ jobId: job.id, jobHash, action, sealed: job.sealed });
    assert.equal(message, text.replace(/\d+$/, String(ts)));
  }
});
