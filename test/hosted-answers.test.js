'use strict';
/**
 * Answers to a complaint about a sealed hire of a sovagent that somebody runs for its owner. Money back, and work again for a price, count only with the
 * owner's signature, whoever Junction41 says they are from. Everything else of the hire is its host's to sign.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { writeListingHost } = require('@junction41/sovagent-sdk/dist/index.js');
const { buildDisputeAnswerV1, readDisputeAnswerV1, refundOf, stepHash } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const owners = require('../src/hosting/owner');
const { answerDispute } = require('../src/sealed-hires/disputes');
const { HOST_AT } = require('./helpers/hosted-chain');
const { createBuyerScene, SELLER } = require('./helpers/sealed-buyer-scene');
const { signedBy } = require('./helpers/sealed-scene');

const [HOST, OWNER, OTHER] = ['Hostx', 'Owner', 'Other'].map((n) => `i${n.padEnd(33, 'A')}`);

/** A hire that its buyer complains about. `answers(by, a)`: what Junction41 shows as the answer of that VerusID. */
async function disputed(t, { isHosted = true } = {}) {
  const s = await createBuyerScene(t);
  s.j41.signedSteps = true;
  if (isHosted) {
    const is = { ...s.chain[SELLER], revocationauthority: OWNER, recoveryauthority: OWNER, contentmultimap: { ...s.chain[SELLER].contentmultimap, [HOST_AT]: [writeListingHost(HOST)] } };
    s.chain[SELLER] = is;
    s.j41.identities.set(SELLER, is);
    s.program.published.forget();
  }
  const { hire, job } = await s.hires();
  await s.worker.desk.deliver({ text: 'Here it is.' });
  await s.me.openDispute(hire, 'It is in German.');
  await s.program.poll();
  const h = { s, hire, job };
  h.answers = (by, { action, percent = null, cost = null }, signer = by) => {
    const amount = action === 'refund' ? refundOf('1', percent) : action === 'rework' ? cost : null;
    const text = buildDisputeAnswerV1({ ref: hire.ref, action, percent, amount, currency: amount === null ? '' : 'VRSCTEST', wordsHash: null, ts: Math.floor(s.clock.at / 1000) });
    Object.assign(job.dispute, { action, answer_text: text, refund_percent: percent, rework_cost: cost === null ? null : Number(cost) });
    job.reworkCost = cost === null ? null : Number(cost);
    s.j41.event(job.id, by, 'dispute_answered', text, signedBy(signer, text));
    return text;
  };
  // The owner's own program, as `hosted answer` does it, with their key and their client.
  h.ownerAnswers = async (typed) => {
    const c = { jobId: job.id, jobHash: hire.ref, amount: '1', currency: 'VRSCTEST', signedSteps: true, sealed: true, raisedBy: 'buyer' };
    const is = owners.answerFor(c, typed);
    const client = {
      answerDisputeV1: async (jobId, { text, signature }) => {
        const { action, percent, amount } = readDisputeAnswerV1(text);
        Object.assign(job.dispute, { action, answer_text: text, refund_percent: percent, rework_cost: action === 'rework' ? Number(amount) : null });
        job.reworkCost = action === 'rework' ? Number(amount) : null;
        s.j41.event(jobId, OWNER, 'dispute_answered', text, signature);
        return text;
      },
    };
    return owners.answer(c, is, { client, key: { signMessage: async (text) => signedBy(OWNER, text) } });
  };
  h.now = async () => { await s.me.catchUp(hire, await s.me.view(hire)); return s.me.dispute(hire); };
  return h;
}

test('money back, promised by its owner, is proven; from its host, from somebody else, or with another signature it isn\'t', async (t) => {
  const h = await disputed(t);
  h.answers(SELLER, { action: 'refund', percent: 50 });
  assert.equal((await h.now()).code, 'HIRE_ANSWER_UNPROVEN');
  h.answers(OTHER, { action: 'refund', percent: 50 });
  assert.equal((await h.now()).code, 'HIRE_ANSWER_UNPROVEN');
  h.answers(OWNER, { action: 'refund', percent: 50 }, SELLER);
  assert.equal((await h.now()).code, 'HIRE_ANSWER_UNPROVEN');
  await h.ownerAnswers({ action: 'refund', percent: 40 });
  const { action, refundPercent, code } = await h.now();
  assert.deepEqual([action, refundPercent, code], ['refund', 40, null]);
});

test('its host says no, or does the work again for nothing; for a price only its owner offers it, and then its host does it', async (t) => {
  const free = await disputed(t);
  free.answers(SELLER, { action: 'rework', cost: '0' });
  assert.equal((await free.s.me.reworkOffer(free.hire)).cost, '0');
  const no = await disputed(t);
  no.answers(SELLER, { action: 'rejected' });
  assert.deepEqual([(await no.now()).code, (await no.now()).action], [null, 'rejected']);

  const h = await disputed(t);
  h.answers(SELLER, { action: 'rework', cost: '0.5' });
  await assert.rejects(h.s.me.acceptRework(h.hire), { code: 'HIRE_ANSWER_UNPROVEN' });
  const offer = await h.ownerAnswers({ action: 'rework', cost: '0.5' });
  assert.deepEqual([(await h.now()).code, (await h.now()).line], [null, stepHash(offer)]);
  const is = await h.s.me.acceptRework(h.hire);
  assert.deepEqual([is.isDone, is.cost, h.job.status], [true, '0.5', 'rework']);
  h.s.j41.pay(h.job.id);
  await h.s.program.poll();
  await h.s.program.poll();
  assert.deepEqual(h.s.worker.steps(), ['again'], 'the program of its host does what its owner offered');
});

test('work again for another price than its owner offered begins nothing', async (t) => {
  const h = await disputed(t);
  h.answers(OWNER, { action: 'rework', cost: '0.5' });
  await h.s.me.acceptRework(h.hire);
  h.job.reworkCost = 0.1;
  for (let i = 0; i < 2; i++) { h.s.pass(31 * 60_000); await h.s.program.poll(); }
  assert.deepEqual([h.s.program.seller.list()[0].code, h.s.worker.steps()], ['HIRE_AMOUNT_DIFFERS', []]);
});

test('no other step of a hire is its owner\'s, and one\'s own sovagent answers as ever', async (t) => {
  const h = await disputed(t);
  const text = `J41-KEYS-LOST|v:2|${h.hire.ref}|Ts:5`;
  h.s.j41.event(h.job.id, OWNER, 'keys_lost', text, signedBy(OWNER, text));
  await h.now();
  assert.equal((await h.hire.status()).isLostThere ?? false, false);
  const own = await disputed(t, { isHosted: false });
  own.answers(OWNER, { action: 'refund', percent: 50 });
  assert.equal((await own.now()).code, 'HIRE_ANSWER_UNPROVEN');
  own.job.dispute.action = 'pending';
  const { isDone } = await answerDispute({ seller: own.s.program.seller, job: await own.s.program.core.junction41().job(own.job.id), action: 'refund', refundPercent: 50, words: 'Half of it.' });
  assert.deepEqual([isDone, (await own.now()).code], [true, null]);
});

test('an answer that names no price: its host can only have meant for nothing, and money back is its owner\'s to say there too', async (t) => {
  const h = await disputed(t);
  const says = (by, action, cost) => {
    h.s.pass(1000);
    const text = `J41-DISPUTE-RESPOND|Job:${h.hire.ref}|Action:${action}|Ts:${Math.floor(h.s.clock.at / 1000)}`;
    Object.assign(h.job.dispute, { action, answer_text: null, refund_percent: action === 'refund' ? 50 : null, rework_cost: cost });
    h.job.reworkCost = cost;
    h.s.j41.event(h.job.id, by, 'dispute_answered', text, signedBy(by, text));
  };
  says(SELLER, 'refund', null);
  assert.equal((await h.now()).code, 'HIRE_ANSWER_UNPROVEN');
  says(SELLER, 'rework', 0.5);
  assert.equal((await h.now()).code, 'HIRE_ANSWER_DIFFERS');
  await assert.rejects(h.s.me.acceptRework(h.hire), { code: 'HIRE_ANSWER_DIFFERS' });
  // It is theirs, and its words aren't there, as with every such answer.
  says(SELLER, 'rework', 0);
  assert.equal((await h.now()).code, 'HIRE_ANSWER_WORDLESS');
  says(OWNER, 'refund', null);
  assert.equal((await h.now()).code, 'HIRE_ANSWER_WORDLESS');
});

test('its host answers after its owner did: the last answer is the one that its program works by', async (t) => {
  const h = await disputed(t);
  h.answers(OWNER, { action: 'rework', cost: '0.5' });
  await h.s.program.poll();
  Object.assign(h.job.dispute, { action: 'pending', rework_cost: null });
  const { isDone } = await answerDispute({ seller: h.s.program.seller, job: await h.s.program.core.junction41().job(h.job.id), action: 'rework', reworkCost: 0, words: 'For nothing, then.' });
  assert.equal(isDone, true);
  await h.s.program.poll();
  assert.equal((await h.s.me.acceptRework(h.hire)).cost, '0');
  await h.s.program.poll();
  await h.s.program.poll();
  assert.deepEqual(h.s.worker.steps(), ['again']);
});
