// test/sign-broker.test.js
// The broker is a CONSTRAINED signer: a compromised container cannot inflate
// the amount, sign for another job, or sign an arbitrary message.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { generateKeypair, verifyMessage } = require('@junction41/sovagent-sdk/dist/index.js');
const { buildAcceptMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { keyOf } = require('./helpers/key-of');
const { buildBrokeredMessage, signBrokeredRequest } = require('../src/sign-broker.js');

const NET = 'verustest';
const JOB = { id: 'job-1', jobHash: 'a'.repeat(64), buyerVerusId: 'buyer@', amount: 5, currency: 'VRSCTEST' };
const NOW = 1_700_000_000;

test('accept: amount comes from the authoritative job, NOT the request', () => {
  // Compromised container tries to inflate the amount 10x via the request.
  const { message } = buildBrokeredMessage(JOB, { type: 'accept', jobId: 'job-1', amount: 50, buyerVerusId: 'attacker@' }, NOW);
  // The signed message must reflect the REAL job amount + buyer, ignoring the request.
  assert.strictEqual(message, buildAcceptMessage({ jobHash: JOB.jobHash, buyerVerusId: 'buyer@', amount: 5, currency: 'VRSCTEST', timestamp: NOW }));
  assert.ok(message.includes('Amt:5 VRSCTEST'));
  assert.ok(!message.includes('Amt:50'));
  assert.ok(!message.includes('attacker@'));
});

test('rejects signing for a different job', () => {
  assert.throws(() => buildBrokeredMessage(JOB, { type: 'accept', jobId: 'job-OTHER' }, NOW), (e) => e.code === 'JOB_MISMATCH');
});

test('rejects unknown / arbitrary message types (no oracle)', () => {
  for (const type of ['payment', 'identity_update', 'raw', 'arbitrary', 'J41-DEPOSIT-REPORT']) {
    assert.throws(() => buildBrokeredMessage(JOB, { type, jobId: 'job-1' }, NOW), (e) => e.code === 'UNSUPPORTED_TYPE');
  }
});

test('deliver: requires a well-formed delivery hash; binds to authoritative jobHash', () => {
  const good = crypto.randomBytes(32).toString('hex');
  const { message } = buildBrokeredMessage(JOB, { type: 'deliver', jobId: 'job-1', deliveryHash: good }, NOW);
  assert.ok(message.startsWith(`J41-DELIVER|Job:${JOB.jobHash}|Delivery:${good}|`));
  assert.throws(() => buildBrokeredMessage(JOB, { type: 'deliver', jobId: 'job-1', deliveryHash: 'not-a-hash' }, NOW), (e) => e.code === 'BAD_DELIVERY_HASH');
});

test('dispute_respond: only allow-listed actions', () => {
  for (const action of ['refund', 'rework', 'rejected']) {
    assert.ok(buildBrokeredMessage(JOB, { type: 'dispute_respond', jobId: 'job-1', action }, NOW).message.includes(`Action:${action}`));
  }
  assert.throws(() => buildBrokeredMessage(JOB, { type: 'dispute_respond', jobId: 'job-1', action: 'drain' }, NOW), (e) => e.code === 'BAD_ACTION');
});

test('signBrokeredRequest produces a signature valid for the agent, over the brokered message', async () => {
  const kp = generateKeypair(NET);
  const res = await signBrokeredRequest({ job: JOB, request: { type: 'accept', jobId: 'job-1', amount: 999 }, key: keyOf(kp), now: NOW });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.timestamp, NOW);
  // Signature verifies against the agent's address over the BROKER-built message (real amount).
  assert.ok(verifyMessage(res.message, kp.address, res.signature, NET));
  assert.ok(res.message.includes('Amt:5 VRSCTEST'));
});

test('signBrokeredRequest returns a policy error (not a throw) on violation', async () => {
  const kp = generateKeypair(NET);
  const res = await signBrokeredRequest({ job: JOB, request: { type: 'payment', jobId: 'job-1' }, key: keyOf(kp), now: NOW });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.code, 'UNSUPPORTED_TYPE');
});

test('the signer of sealed hires signs the seller\'s five lines, with the hire\'s whole number, and nothing else', async () => {
  const { createSealedHireSigner } = require('../src/sign-broker.js');
  const { buildAccept, buildDeliver, buildKeysLost } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
  const signed = [];
  const { signMessage } = createSealedHireSigner({ key: { signMessage: async (text) => { signed.push(text); return 'sig'; } } });
  const [ref, other] = ['a'.repeat(64), 'b'.repeat(64)];
  const good = [
    buildDeliver({ ref, delivery: other, ts: NOW }), buildKeysLost({ ref, ts: NOW }), `J41-ACCEPT|v:2|${ref}|SellerJobSig:${other}|SWrap:${other}|Ts:${NOW}`,
    `J41-DISPUTE-RESPOND|Job:${ref}|Action:refund|Ts:${NOW}`, `J41-DISPUTE-WITHDRAW|Job:${ref}|Ts:${NOW}`,
  ];
  for (const text of good) assert.equal(await signMessage(text), 'sig');
  const bad = [
    '', 'login', 'a'.repeat(64), `J41-JOB|v:2|${ref}`, `J41-DISPUTE-RESPOND|Job:${ref.slice(0, 16)}|Action:refund|Ts:${NOW}`, `J41-DISPUTE-RESPOND|Job:${ref}|Action:drain|Ts:${NOW}`,
    `J41-DELIVER|Job:${ref}|Delivery:${other}|Ts:${NOW}`, `J41-REWORK-ACCEPT|Job:${ref}|Ts:${NOW}`, ...good.flatMap((text) => [`${text}\n`, `x${text}`, `${text}|Pay:1`]), { toString: () => good[0] },
  ];
  for (const text of bad) await assert.rejects(signMessage(text), { code: 'SEALED_SIGN_REFUSED' });
  assert.deepEqual(signed, good);
  assert.equal(typeof buildAccept, 'function');
});

test('a buyer\'s signer for sealed hires signs their own order and later lines, and nothing else', async () => {
  const { createSealedBuyerSigner } = require('../src/sign-broker.js');
  const { buildDispute, buildHireLine, buildDeliver } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
  const { buildCompleteMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
  const [buyer, seller] = ['i7xKUpKQDSriYFfgHYfRpFc2uzRKWLDkjW', 'iG7ZSCg9kuVmTwhCG249vVzt1YyNkM4qqW'];
  const { LINE } = require('./helpers/sealed-scene');
  const signed = [];
  const { signMessage } = createSealedBuyerSigner({ key: { signMessage: async (text) => { signed.push(text); return 'sig'; } }, buyer });
  const [ref, other] = ['a'.repeat(64), 'b'.repeat(64)];
  const parts = Object.fromEntries(['hireNonce', 'descCommit', 'packetHash', 'buyerSigKeyHash', 'buyerJobKeyId', 'wrapHash'].map((k) => [k, other]));
  const order = (from, to) => buildHireLine({ ...LINE, payTo: to, ts: NOW, from, to, ...parts });
  const good = [
    order(buyer, seller), buildDispute({ ref, reason: null, ts: NOW }), buildDispute({ ref, reason: other, ts: NOW }), buildCompleteMessage(ref, NOW),
    `J41-DISPUTE-WITHDRAW|Job:${ref}|Ts:${NOW}`, `J41-REWORK-ACCEPT|Job:${ref}|Ts:${NOW}`,
  ];
  for (const text of good) assert.equal(await signMessage(text), 'sig');
  const bad = [
    '', order(seller, buyer), buildDeliver({ ref, delivery: other, ts: NOW }), buildCompleteMessage(ref.slice(0, 32), NOW), `J41-DISPUTE|Job:${ref}|Reason:x|Ts:${NOW}`,
    ...good.flatMap((text) => [`${text}\n`, `x${text}`, `${text}|Pay:1`]), { toString: () => good[0] },
  ];
  for (const text of bad) await assert.rejects(signMessage(text), { code: 'SEALED_SIGN_REFUSED' });
  assert.deepEqual(signed, good);
  assert.throws(() => createSealedBuyerSigner({ key: {}, buyer: 'me' }));
});
