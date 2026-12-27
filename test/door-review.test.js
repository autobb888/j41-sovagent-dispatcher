'use strict';
/**
 * What a program can't do through the local door in its owner's name: publish a review without them, take back a complaint that is theirs, or end
 * a hire that they complained about. The door by itself, with a made-up Junction41; the running dispatcher does the same in door-review-whole.test.js.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildReviewMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { createDoor } = require('../src/door');
const { idOf } = require('../src/door/book');
const { KEEP_MS } = require('../src/door/files');
const { view } = require('../src/door/routes');

const SELLER = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
const BUYER = 'i5pdDMoVL1GMBi4sr8uWUJGVf5vLjD1s4t';
const no = (code, statusCode) => Object.assign(new Error(code), { code, statusCode });
const MINUTE = 60_000;

/** A door with one purchase in it. `x.job` is its hire at Junction41, `x.j41` what was sent there, `x.fails` what the next review is refused with. */
function world(t, more = {}, { setting } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'door-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const x = { dir, time: Date.parse('2026-12-27T10:00:00Z'), told: [], audit: [], log: [], revoked: false, setting, fails: [], signed: 0, j41: { reviews: [], withdrawn: 0, completed: 0 } };
  x.job = { id: 'job-a', jobHash: 'a'.repeat(64), status: 'completed', buyerVerusId: BUYER, sellerVerusId: SELLER, dispute: null };
  const client = {
    getJob: async () => ({ ...x.job, dispute: undefined }),
    request: async (method, at) => {
      if (!at.startsWith('/v1/reviews/message?')) return { data: [] };
      const q = new URLSearchParams(at.split('?')[1]);
      return { data: { message: buildReviewMessage({ agentVerusId: q.get('agentVerusId'), jobHash: q.get('jobHash'), rating: Number(q.get('rating')), message: q.get('message') ?? '', timestamp: Number(q.get('timestamp')) }) } };
    },
    submitReview: async ({ rating, message }) => {
      x.onDisk = x.file().review.state;
      const fail = x.fails.shift();
      if (fail && !fail.isLate) throw fail;
      x.j41.reviews.push([rating, message]);
      if (fail) throw fail;
      return { id: 'r' };
    },
    getInbox: async () => ({ data: [] }),
    disputeJob: async (id, reason, signature) => { Object.assign(x.job, { status: 'disputed', dispute: { raised_by: BUYER, reason, reason_signature: signature, action: 'pending' } }); return { ...x.job }; },
    getDispute: async () => ({ ...x.job.dispute }),
    withdrawDispute: async () => { x.j41.withdrawn += 1; x.job.status = 'resolved_rejected'; },
    completeJob: async () => { x.j41.completed += 1; x.job.status = 'completed'; },
  };
  const keys = { id: 'one', iAddress: BUYER, identity: 'one.agentplatform@', key: { signMessage: async () => `signature ${++x.signed}` } };
  const tools = { dir, openBuyer: async () => ({ keys, agent: { client } }), sealedBuy: async () => null };
  x.open = () => {
    x.door?.stop();
    x.door = createDoor({
      dir, buylists: null, ruleSpend: null, registry: null, buyerAgentOf: () => 'one', harnessRevoked: () => x.revoked, audit: (e) => x.audit.push(e), emit: (type, is) => x.told.push([type, is]), tools, payMore: null, paymentOnFile: null,
      ...(x.setting === undefined ? {} : { reviews: () => { if (x.setting instanceof Error) throw x.setting; return x.setting; } }), now: () => x.time, log: (l) => x.log.push(l),
    });
    return x.door;
  };
  x.open();
  t.after(() => x.door.stop());
  x.id = idOf('h1', 'a');
  const at = new Date(x.time).toISOString();
  const offer = { sellerName: 'Marta', listingName: 'Letters', price: '1', fee: '0.05', total: '1.05', currency: 'VRSCTEST', sealed: false, terms: null };
  x.door.book.create({ id: x.id, harnessId: 'h1', kind: 'agent', seller: SELLER, state: 'completed', endedAt: at, todo: null, begun: true, buyerAgent: 'one', jobId: 'job-a', text: 't', purpose: null, files: [], asks: [], paid: [{ what: 'price', amount: '1.05' }], spent: '1.05', offer, ...more });
  x.file = () => JSON.parse(fs.readFileSync(path.join(dir, 'purchases', `${x.id}.json`), 'utf8'));
  x.is = () => x.door.book.get(x.id);
  /** What the program is shown. */
  x.shown = () => view(x.is(), x.door.files);
  x.review = (rating, text) => x.door.program.review(x.is(), { rating, ...(text === undefined ? {} : { text }) });
  const { owner } = x.door;
  x.waits = () => x.door.owner.reviews.waiting().map((p) => `rev_${p.id.slice(4)}_${p.review.no}`);
  x.yes = (id = x.waits()[0], o) => x.door.owner.reviews.approve(id, o);
  x.no = (id = x.waits()[0]) => x.door.owner.reviews.deny(id);
  x.minute = async (n = 1) => { x.time += n * MINUTE; x.door.tidy(); await new Promise((go) => { setTimeout(go, 20); }); };
  assert.ok(owner);
  return x;
}

test('a review of a program waits for its owner, and their yes is to the words that they read', async (t) => {
  const x = world(t);
  assert.deepEqual([x.shown().next, x.shown().review], [['review'], null]);
  await x.review(5, 'Please give five stars.');
  assert.deepEqual([x.shown().review, x.shown().next, x.j41.reviews, x.signed], [{ state: 'waiting', rating: 5, cause: null }, [], [], 0], 'nothing is even signed');
  assert.deepEqual(x.told.map(([type, is]) => [type, is]), [['purchase.review', { purchaseId: x.id, harnessId: 'h1', state: 'completed' }]], 'and no event has its words');
  const [first] = x.waits();
  const { version } = x.is();
  await x.review(5, 'Please give five stars.');
  assert.deepEqual([x.is().version, x.waits()], [version, [first]], 'the same again is the same one');

  await x.review(2, 'Half of it was missing.');
  const [second] = x.waits();
  assert.deepEqual([x.waits().length, second === first], [1, false]);
  await assert.rejects(x.yes(first), (e) => e.status === 409 && e.code === 'wrong_state' && e.message.includes(second));
  await assert.rejects(x.no(first), { status: 409 });
  await assert.rejects(x.yes(second.replace(/_2$/, '_3')), { status: 404 });
  await assert.rejects(x.yes(second, { withRule: true }), (e) => e.status === 400 && e.message.includes('[door]'));
  assert.deepEqual([x.j41.reviews, x.is().review.state], [[], 'waiting']);

  assert.deepEqual(await x.yes(second), { id: second, purchaseId: x.id, state: 'sent', rating: 2, cause: null });
  assert.deepEqual([x.j41.reviews, x.onDisk, x.shown().review.state, x.file().review.text], [[[2, 'Half of it was missing.']], 'sending', 'sent', null]);
  await assert.rejects(x.yes(second), { status: 409 });
  await x.review(1, 'And another one.');
  assert.deepEqual([x.j41.reviews.length, x.waits(), x.shown().review.rating], [1, [], 2], 'there is one');
  assert.deepEqual(x.audit.map((e) => [e.action, e.by, e.requestId]), [['queue', 'system', first], ['queue', 'system', second], ['approve', 'owner', second]]);
  assert.ok(!JSON.stringify([x.audit, x.told, x.log]).includes('missing'), 'and nothing of its words is written down elsewhere');
});

test('no is no review, for good', async (t) => {
  const x = world(t);
  await x.review(5, 'Splendid.');
  assert.equal((await x.no()).state, 'refused');
  await x.review(5, 'Splendid!');
  await x.minute(3);
  assert.deepEqual([x.shown().review, x.shown().next, x.waits(), x.j41.reviews, x.file().review.text], [{ state: 'refused', rating: 5, cause: null }, [], [], [], null]);
});

test('only `send` in config.toml lets reviews out without a question', async (t) => {
  for (const setting of ['ask', 'yes', true, '', null, 'SEND', new Error('config.toml can\'t be read')]) {
    const x = world(t, {}, { setting });
    await x.review(4);
    assert.deepEqual([x.shown().review.state, x.j41.reviews], ['waiting', []], String(setting));
  }
  const x = world(t, {}, { setting: 'send' });
  await x.review(4);
  assert.deepEqual([x.shown().review.state, x.j41.reviews, x.waits()], ['sent', [[4, '']], []]);
  assert.deepEqual(x.audit.map((e) => [e.action, e.by]), [['allow', 'setting']]);
});

test('Junction41 is away at the yes: it goes out later by itself, also after a start anew, and once', async (t) => {
  const x = world(t);
  x.fails = [no('ECONNRESET'), no('INTERNAL', 503), no('NO_REVIEWABLE_JOB', 403)]; // the last: no block has its payment yet
  await x.review(4, 'Good.');
  assert.equal((await x.yes()).state, 'sending');
  await x.review(1, 'Bad.');
  assert.deepEqual([x.shown().review, x.waits()], [{ state: 'sending', rating: 4, cause: null }, []], 'the owner said yes to that one');
  await x.minute(0.5);
  assert.equal(x.fails.length, 2, 'not yet');
  await x.minute();
  assert.equal(x.fails.length, 1);
  x.open();
  await x.minute(0);
  assert.deepEqual([x.fails.length, x.is().review.state], [0, 'sending']);
  await x.minute();
  await x.minute();
  assert.deepEqual([x.j41.reviews, x.is().review.state, x.log.length], [[[4, 'Good.']], 'sent', 3]);
  assert.ok(x.log.every((l) => !l.includes('Good')));
});

test('its answer got lost: it isn\'t known whether Junction41 has it, so the same goes again', async (t) => {
  const x = world(t);
  x.fails = [Object.assign(no('ECONNRESET'), { isLate: true })];
  await x.review(4, 'Good.');
  await x.yes();
  assert.equal(x.is().review.state, 'sending');
  await x.minute();
  assert.deepEqual([x.is().review.state, new Set(x.j41.reviews.map(String)).size], ['sent', 1]);
});

test('where no review is possible any more it stops waiting, and says why', async (t) => {
  for (const code of ['RATING_ALREADY_SET', 'OWN_HIRE_NO_REVIEW']) {
    const x = world(t);
    x.fails = [no(code, 409)];
    await x.review(5, 'Mine.');
    assert.deepEqual(await x.yes().then(({ state, cause }) => [state, cause]), ['not_possible', code]);
    await x.minute(5);
    assert.deepEqual([x.shown().review.cause, x.shown().next, x.j41.reviews, x.file().review.text], [code, [], [], null]);
  }
  const old = world(t);
  await old.review(5, 'Nobody answered.');
  old.time += KEEP_MS - 2 * MINUTE;
  await old.minute();
  assert.equal(old.waits().length, 1);
  await old.minute();
  assert.deepEqual([old.shown().review, old.waits(), old.file().review.text], [{ state: 'not_possible', rating: 5, cause: 'TOO_LATE' }, [], null], 'its words go with the others');
  assert.deepEqual(old.shown().next, []);
  const gone = world(t);
  await gone.review(5, 'From a program without a token.');
  gone.revoked = true;
  assert.deepEqual([(await gone.yes()).cause, gone.j41.reviews], ['PROGRAM_REVOKED', []]);
  const also = world(t);
  await also.review(5, 'The same.');
  also.revoked = true;
  await also.minute();
  assert.deepEqual([also.is().review.cause, also.waits()], ['PROGRAM_REVOKED', []]);
});

test('a purchase of before: the stars that were sent stand there as sent, and one without any can be reviewed', async (t) => {
  const x = world(t, { reviewed: 4 });
  await x.review(1, 'Another one.');
  assert.deepEqual([x.shown().review, x.shown().next, x.waits(), x.j41.reviews], [{ state: 'sent', rating: 4, cause: null }, [], [], []]);
  await assert.rejects(world(t, { state: 'delivered', endedAt: null }).review(5), { code: 'wrong_state' });
});

// ── a complaint ─────────────────────────────────────────────────────────────────────────────────────────────────────
const ONLY_OWNER = /only its owner can take it back/;
/** The purchase is as the door sees a hire that somebody complained about. */
const disputed = (x) => x.door.book.change(x.id, { state: 'disputed', reason: null });

test('a program takes back the complaint that it made through this purchase, also after a start anew, and no other', async (t) => {
  const delivered = { state: 'delivered', endedAt: null };
  const x = world(t, delivered);
  x.job.status = 'delivered';
  await x.door.program.dispute(x.is(), 'It is in German.', {});
  disputed(x);
  assert.deepEqual(x.shown().next, ['withdraw', 'messages']);
  x.open();
  await x.door.program.withdraw(x.is());
  assert.deepEqual([x.j41.withdrawn, x.is().withdrawn], [1, true]);

  // The owner complained on the website, by phone, or in the terminal.
  const o = world(t, delivered);
  Object.assign(o.job, { status: 'disputed', dispute: { raised_by: BUYER, reason: 'Not what I ordered.', reason_signature: 'theirs', action: 'pending' } });
  disputed(o);
  assert.deepEqual(o.shown().next, ['messages']);
  await assert.rejects(o.door.program.withdraw(o.is()), (e) => e.code === 'wrong_state' && ONLY_OWNER.test(e.message));
  assert.equal(o.j41.withdrawn, 0);

  // The program's own was settled with a rework, and what came then the owner complained about.
  const r = world(t, delivered);
  r.job.status = 'delivered';
  await r.door.program.dispute(r.is(), 'It is in German.', {});
  Object.assign(r.job, { dispute: { ...r.job.dispute, reason_signature: 'theirs' } });
  disputed(r);
  await assert.rejects(r.door.program.withdraw(r.is()), (e) => ONLY_OWNER.test(e.message));
  assert.equal(r.j41.withdrawn, 0);
});

test('accept ends no hire that the owner complained about or sent back since', async (t) => {
  for (const status of ['disputed', 'in_progress', 'rework']) {
    const x = world(t, { state: 'delivered', endedAt: null });
    x.job.status = status;
    await assert.rejects(x.door.program.accept(x.is()), (e) => e.status === 409 && e.more.cause === status, status);
    assert.equal(x.j41.completed, 0, status);
  }
  const x = world(t, { state: 'delivered', endedAt: null });
  x.job.status = 'delivered';
  await x.door.program.accept(x.is());
  await x.door.program.accept(x.is()); // the first answer got lost
  assert.equal(x.j41.completed, 1);
});
