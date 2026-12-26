// test/sign-broker.test.js
// The broker is a CONSTRAINED signer: a compromised container cannot inflate
// the amount, sign for another job, or sign an arbitrary message.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { generateKeypair, verifyMessage } = require('@junction41/sovagent-sdk/dist/index.js');
const {
  buildAcceptMessage, buildDisputeAnswerV1, buildHireAcceptV1, buildMoreV1, buildMoreYesV1, buildReworkYesV1, hireRef,
} = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { newBuyer, newJob } = require('./helpers/signed-hire');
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

const NEW = newJob({ buyer: newBuyer(), id: 'job-1' });
const ask = (more = {}) => buildMoreV1({ ref: NEW.jobHash, what: 'time', amount: '1.5', fee: '0.075', currency: 'VRSCTEST', minutes: 30, wordsHash: 'c'.repeat(64), ts: NOW, ...more });
const step = (text, job = NEW) => buildBrokeredMessage(job, { type: 'step', jobId: 'job-1', text }, NOW);

test('a hire with a whole order is accepted with the text that names it, and only if the job shows that order', () => {
  const { message } = buildBrokeredMessage(NEW, { type: 'accept', jobId: 'job-1', text: 'J41-HIRE-ACCEPT|v:1|x' }, NOW);
  assert.equal(message, buildHireAcceptV1({ ref: hireRef(NEW.hire.text), ts: NOW }));
  const other = newJob({ buyer: newBuyer(), id: 'job-2' });
  for (const job of [{ ...NEW, hire: undefined }, { ...NEW, hire: other.hire }]) {
    assert.throws(() => buildBrokeredMessage(job, { type: 'accept', jobId: 'job-1' }, NOW), { code: 'HIRE_OTHER_ORDER' });
  }
});

test('a delivery of such a hire names a whole hash in small letters, or none', () => {
  const deliver = (deliveryHash, job = NEW) => buildBrokeredMessage(job, { type: 'deliver', jobId: 'job-1', deliveryHash }, NOW).message;
  assert.ok(deliver('ab'.repeat(32)).includes(`|Delivery:${'ab'.repeat(32)}|`));
  assert.ok(deliver('-').includes('|Delivery:-|'));
  for (const wrong of ['AB'.repeat(32), '', 'ab'.repeat(16), '--']) assert.throws(() => deliver(wrong), { code: 'BAD_DELIVERY_HASH' });
  assert.throws(() => deliver('-', JOB), { code: 'BAD_DELIVERY_HASH' });
});

test('a worker asks for more time or budget for its own hire, and what is signed is made from the hire\'s record', () => {
  for (const text of [ask(), ask({ what: 'budget', minutes: null, wordsHash: null }), ask({ ts: NOW - 299 })]) assert.equal(step(text).message, text);
  assert.equal(step(ask()).timestamp, NOW);
});

test('a step for another hire, with another fee or currency, of another time, or in a hire without signed steps isn\'t signed', () => {
  const wrong = {
    'another hire': ask({ ref: 'b'.repeat(64) }),
    'another fee': ask({ fee: '0.01' }),
    'long ago': ask({ ts: NOW - 301 }),
    'still to come': ask({ ts: NOW + 301 }),
    'more behind it': `${ask()}|Pay:1`,
    'written in another way': ask().replace('1.5 ', '1.50 '),
    nothing: undefined,
  };
  for (const [name, text] of Object.entries(wrong)) assert.throws(() => step(text), { code: 'STEP_REFUSED' }, name);
  assert.throws(() => step(ask(), { ...NEW, currency: 'VRSC' }), { code: 'STEP_REFUSED' });
  assert.throws(() => step(ask(), { ...NEW, signedSteps: false }), { code: 'NO_SIGNED_STEPS' });
  assert.throws(() => step(ask(), JOB), { code: 'NO_SIGNED_STEPS' });
});

test('a yes and an answer to a dispute are never signed for a worker', () => {
  const [ref, line] = [NEW.jobHash, 'd'.repeat(64)];
  const texts = [
    buildMoreYesV1({ ref, line, amount: '1', currency: 'VRSCTEST', ts: NOW }), buildReworkYesV1({ ref, line, amount: '1', currency: 'VRSCTEST', ts: NOW }),
    buildDisputeAnswerV1({ ref, action: 'refund', percent: 100, amount: '2', currency: 'VRSCTEST', wordsHash: null, ts: NOW }),
    buildHireAcceptV1({ ref, ts: NOW }), NEW.hire.text, `J41-COMPLETE|Job:${ref}|Ts:${NOW}|x`, 'login',
  ];
  for (const text of texts) assert.throws(() => step(text), { code: 'STEP_REFUSED' }, text.slice(0, 30));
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

test('the signer of sealed hires signs the seller\'s own lines, with the hire\'s whole number, and nothing else', async () => {
  const { createSealedHireSigner } = require('../src/sign-broker.js');
  const { buildAccept, buildDeliver, buildKeysLost } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
  const signed = [];
  const { signMessage } = createSealedHireSigner({ key: { signMessage: async (text) => { signed.push(text); return 'sig'; } } });
  const [ref, other] = ['a'.repeat(64), 'b'.repeat(64)];
  const good = [
    buildDeliver({ ref, delivery: other, ts: NOW }), buildKeysLost({ ref, ts: NOW }), `J41-ACCEPT|v:2|${ref}|SellerJobSig:${other}|SWrap:${other}|Ts:${NOW}`,
    `J41-DISPUTE-RESPOND|Job:${ref}|Action:refund|Ts:${NOW}`, `J41-DISPUTE-WITHDRAW|Job:${ref}|Ts:${NOW}`,
    ask({ ref }), buildMoreYesV1({ ref, line: other, amount: '1', currency: 'VRSCTEST', ts: NOW }), buildDisputeAnswerV1({ ref, action: 'rejected', percent: null, amount: null, currency: '', wordsHash: null, ts: NOW }),
  ];
  for (const text of good) assert.equal(await signMessage(text), 'sig');
  const bad = [
    '', 'login', 'a'.repeat(64), `J41-JOB|v:2|${ref}`, `J41-DISPUTE-RESPOND|Job:${ref.slice(0, 16)}|Action:refund|Ts:${NOW}`, `J41-DISPUTE-RESPOND|Job:${ref}|Action:drain|Ts:${NOW}`,
    `J41-DELIVER|Job:${ref}|Delivery:${other}|Ts:${NOW}`, `J41-REWORK-ACCEPT|Job:${ref}|Ts:${NOW}`,
    buildReworkYesV1({ ref, line: other, amount: '1', currency: 'VRSCTEST', ts: NOW }), ...good.flatMap((text) => [`${text}\n`, `x${text}`, `${text}|Pay:1`]), { toString: () => good[0] },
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
    ask({ ref }), buildMoreYesV1({ ref, line: other, amount: '1', currency: 'VRSCTEST', ts: NOW }), buildReworkYesV1({ ref, line: other, amount: '1', currency: 'VRSCTEST', ts: NOW }),
  ];
  for (const text of good) assert.equal(await signMessage(text), 'sig');
  const bad = [
    '', order(seller, buyer), buildDeliver({ ref, delivery: other, ts: NOW }), buildCompleteMessage(ref.slice(0, 32), NOW), `J41-DISPUTE|Job:${ref}|Reason:x|Ts:${NOW}`,
    buildDisputeAnswerV1({ ref, action: 'rejected', percent: null, amount: null, currency: '', wordsHash: null, ts: NOW }),
    ...good.flatMap((text) => [`${text}\n`, `x${text}`, `${text}|Pay:1`]), { toString: () => good[0] },
  ];
  for (const text of bad) await assert.rejects(signMessage(text), { code: 'SEALED_SIGN_REFUSED' });
  assert.deepEqual(signed, good);
  assert.throws(() => createSealedBuyerSigner({ key: {}, buyer: 'me' }));
});

test('the deletion attestation of a sealed hire: made of checked facts, for this sovagent, and as the SDK checks it', async () => {
  const { createSealedHireSigner } = require('../src/sign-broker.js');
  const { verifyAttestationSignature } = require('@junction41/sovagent-sdk/dist/privacy/attestation.js');
  const kp = generateKeypair(NET);
  const seller = 'iG7ZSCg9kuVmTwhCG249vVzt1YyNkM4qqW';
  const { attest } = createSealedHireSigner({ key: keyOf(kp), seller });
  const facts = { jobId: '11111111-2222-4333-8444-555555555555', box: 'container', createdAt: '2026-12-23T10:00:00.000Z', destroyedAt: '2026-12-23T11:00:00.000Z', usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3, llmCalls: 1 } };
  const is = await attest(facts);
  assert.deepEqual([is.attestedBy, is.containerId, is.dataVolumes, is.tokenUsage.totalTokens, is.schemaVersion], [seller, `j41-sealed-${facts.jobId}`, ['/app/job', '/app/hire'], 3, 2]);
  assert.equal(verifyAttestationSignature(is, kp.address, NET), true);
  assert.equal((await attest({ ...facts, box: 'process', usage: null })).deletionMethod, 'process-end+folder-rm');
  for (const wrong of [{ jobId: '../x' }, { box: 'other' }, { box: 'toString' }, { createdAt: 'yesterday' }, { destroyedAt: '2026-12-23' }]) await assert.rejects(attest({ ...facts, ...wrong }), { code: 'SEALED_SIGN_REFUSED' });
  await assert.rejects(createSealedHireSigner({ key: keyOf(kp) }).attest(facts), { code: 'SEALED_SIGN_REFUSED' });
});
