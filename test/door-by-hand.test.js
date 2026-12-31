'use strict';
/** The owner pays something of a purchase with a command: it stands in the purchase, and in what the rule may still spend today. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDoor } = require('../src/door');
const { createWork } = require('../src/door/work');
const { createRuleSpend } = require('../src/harness-buylist');
const { extensionNotes, paidOnTop, reactivationNotes, reworkNotes } = require('../src/hire-payment');
const { answerDispute } = require('../src/sealed-hires/disputes');
const { createDoorScene, once } = require('./helpers/door-scene');

const JOB = '7c0c6f0e-0000-4000-8000-000000000001';
const tx = (c) => c.repeat(64);

const POST = 'POST /v1/harness/purchases';
const answers = async (x, id) => answerDispute({ seller: x.program.seller, job: await x.program.core.junction41().job(id), words: 'I do it again.', action: 'rework', reworkCost: 0.25 });
const today = (x) => Object.values(createRuleSpend({ dir: x.dir }).today(x.harness.id));
const does = async (x, args) => { const { out } = await x.run(args); assert.equal(out.ok, true, JSON.stringify(out)); return out; };

/** A purchase of 1.05 that was disputed, and whose second go the seller does for 0.25. */
async function disputed(t, rules) {
  const x = await createDoorScene(t, { rules });
  await x.open();
  const { id, state } = await x.does(POST, x.wish('a'));
  if (state === 'pending_approval') await x.owner(`POST /v1/owner/approvals/${id}/approve`);
  const { jobId, spent } = await x.goesTo(id, 'delivered');
  assert.equal(spent, '1.05000000');
  await x.does(`POST /v1/harness/purchases/${id}/dispute`, { text: 'Half of it is missing.' });
  x.delivers = null;
  await answers(x, jobId);
  x.tells('job.dispute.responded', jobId);
  await x.goesTo(id, 'needs_answer');
  x.block();
  return { x, id, jobId };
}

test('a second go that the owner pays with pay-rework: `spent` has it, once, and the rule has that much less for today', async (t) => {
  const { x, id, jobId } = await disputed(t, [{ ...once, dailyCap: '2.3' }]);
  assert.deepEqual(today(x), ['105000000']);
  await does(x, ['rework-accept', 'one', jobId]);
  const { txid, total } = await does(x, ['pay-rework', 'one', jobId]);
  assert.equal(total, 0.2625);
  x.tells('job.payment', jobId);
  let p = await x.goesTo(id, 'working');
  assert.deepEqual([p.spent, today(x)], ['1.31250000', ['131250000']]);

  await x.kill();
  await x.open();
  await x.worker.desks.get(jobId).deliver({ text: 'All of it.' });
  p = await x.goesTo(id, 'delivered');
  const { paid } = JSON.parse(fs.readFileSync(path.join(x.dir, 'purchases', `${id}.json`), 'utf8'));
  assert.deepEqual([p.spent, today(x), paid.map(({ what, amount, txid: tx }) => [what, amount, tx === txid])], ['1.31250000', ['131250000'], [['price', '1.05000000', false], ['rework', '0.26250000', true]]]);

  x.block();
  const next = await x.does(POST, x.wish('b')); // 1.05 more would be 2.3625 today
  assert.deepEqual([next.state, next.reason, x.broadcasts.length], ['pending_approval', 'daily_cap', 2]);
});

test('the same for a purchase that the owner said yes to: it is the owner\'s own money of that day, and no rule\'s', async (t) => {
  const { x, id, jobId } = await disputed(t, []);
  await does(x, ['rework-accept', 'one', jobId]);
  await does(x, ['pay-rework', 'one', jobId]);
  x.tells('job.payment', jobId);
  let p = null;
  await x.until(async () => { p = await x.get(id); return p.spent === '1.31250000'; }, () => JSON.stringify(p));
  assert.deepEqual(createRuleSpend({ dir: x.dir }).today(x.harness.id), { _owner: '131250000' });
});

test('of the notes only those of a payment that went out count, each with what it was for', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(paidOnTop({ dir, jobId: JOB }), [], 'nothing was paid on top');
  const note = (folder, name, more) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, name), typeof more === 'string' ? more : JSON.stringify({ v: 1, amount: 0.2625, at: 1_766_000_000_000, state: 'sent', ...more }));
  };
  const [reworks, times] = [reworkNotes(dir, JOB), extensionNotes(dir, JOB)];
  note(reworks, 'r1.json', { txid: tx('a'), reportedAt: 1 });
  note(reworks, 'r2.json', { txid: tx('b'), refused: 'PAY_LATE' });
  note(reworks, 'r3.json', { txid: tx('c'), state: 'sending' }); // nobody knows yet whether it went out
  note(reworks, 'r4.json', { txid: null, state: 'building' });
  note(reworks, 'r5.json', { txid: tx('d'), refused: 'PAY_LATE', gone: { times: 3 } }); // it never can
  note(reworks, 'r6.json', '{');
  note(reworks, 'r1.before-1.json.1.tmp', { txid: tx('e'), reportedAt: 1 });
  note(times, 'e1.json', { txid: tx('f'), reportedAt: 1, amount: 0.525 });
  note(reactivationNotes(dir, JOB), 'p1.json', { txid: tx('7'), reportedAt: 1, amount: 1.05 });
  note(dir, `${JOB}.json`, { txid: tx('9'), reportedAt: 1, amount: 1.05 }); // the price itself
  assert.deepEqual(paidOnTop({ dir, jobId: JOB }).map((is) => [is.what, is.txid[0], is.amount, is.at]), [['more', 'f', 0.525, 1_766_000_000_000], ['rework', 'a', 0.2625, 1_766_000_000_000], ['rework', 'b', 0.2625, 1_766_000_000_000],
    ['reactivation', '7', 1.05, 1_766_000_000_000]]);
});

/** One look at a hire in progress, with these payments on this computer. */
function looked(p, onTop, byHand) {
  const client = { getJob: async () => ({ id: JOB, status: 'in_progress', sellerVerusId: 'iS', currency: 'VRSCTEST' }), getExtensions: async () => [], request: async () => ({ data: [] }) };
  const it = { p: { id: 'p1', kind: 'agent', buyerAgent: 'one', jobId: JOB, offer: { sealed: false }, asks: [], taken: [], spent: '1.31250000', paid: [{ what: 'price', amount: '1.05000000', txid: tx('1') }, { what: 'rework', amount: '0.26250000', txid: tx('2') }], ...p } };
  const work = createWork({
    tools: { openBuyer: async () => ({ keys: {}, agent: { client } }), sealedBuy: async () => null }, paidOnTop: () => onTop, takeMore: { byHand, back: () => {} }, tellMessage: async () => {},
    move: (_id, patch) => { it.p = { ...it.p, ...patch }; return it.p; },
  });
  it.look = () => work.steps.follow(it.p);
  return it;
}

test('what the program itself paid counts once, and more time that the owner bought with `extend` counts too', async () => {
  const counted = [];
  const byHand = (p, amount, at) => { counted.push([p.id, amount, at]); return { ruleId: 'r', amount, at }; };
  const own = { what: 'rework', txid: tx('2'), amount: 0.2625, at: 5 };
  const it = looked({}, [own, { what: 'more', txid: tx('3'), amount: 0.525, at: 7 }], byHand);
  await it.look();
  await it.look();
  assert.deepEqual([it.p.spent, it.p.paid.map((is) => is.what), counted, it.p.taken], ['1.83750000', ['price', 'rework', 'more'], [['p1', '0.52500000', 7]], [{ ruleId: 'r', amount: '0.52500000', at: 7 }]]);

  const paying = looked({ more: { askId: 'e1', what: 'more_time', amount: '0.50000000' } }, [{ what: 'more', txid: tx('3'), amount: 0.525, at: 7 }], byHand);
  await paying.look();
  assert.deepEqual([paying.p.spent, counted.length], ['1.31250000', 1], 'its own payment is on its way, and noted when it is done');
});

test('where the sum of the day can\'t be written, the purchase doesn\'t have it either, and the next look counts it', async () => {
  let isBroken = true;
  const it = looked({}, [{ what: 'rework', txid: tx('3'), amount: 0.2625, at: 7 }], (_p, amount, at) => { if (isBroken) throw Object.assign(new Error('no'), { code: 'spend_unreadable' }); return { ruleId: 'r', amount, at }; });
  await assert.rejects(it.look(), { code: 'spend_unreadable' });
  assert.equal(it.p.spent, '1.31250000');
  isBroken = false;
  await it.look();
  assert.equal(it.p.spent, '1.57500000');
});

test('it counts for the day on which it was paid, for the rule that allowed the purchase', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'by-hand-'));
  const ruleSpend = createRuleSpend({ dir });
  const id = `pur_${'a'.repeat(32)}`;
  const { p } = looked({}, [], null);
  fs.mkdirSync(path.join(dir, 'purchases'));
  fs.writeFileSync(path.join(dir, 'purchases', `${id}.json`), JSON.stringify({ ...p, v: 1, id, version: 1, harnessId: 'h1', ruleId: 'r1', state: 'working', todo: 'follow', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', files: [] }));
  const client = { getJob: async () => ({ id: JOB, status: 'in_progress', sellerVerusId: 'iS', currency: 'VRSCTEST' }), getExtensions: async () => [], request: async () => ({ data: [] }), getJobMessages: async () => ({ data: [] }) };
  const at = Date.now() - 36 * 3600_000;
  const it = createDoor({
    dir, buylists: null, ruleSpend, registry: null, buyerAgentOf: () => 'one', harnessRevoked: () => false, audit: () => {}, emit: () => {}, payMore: null, paymentOnFile: null,
    tools: { openBuyer: async () => ({ keys: {}, agent: { client } }), sealedBuy: async () => null }, paidOnTop: ({ jobId }) => [{ what: 'rework', txid: tx('3'), amount: 0.2625, at }].filter(() => jobId === JOB),
  });
  t.after(async () => { await it.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  it.start();
  for (const end = Date.now() + 10_000; it.book.get(id).spent === '1.31250000' && Date.now() < end;) await new Promise((go) => { setTimeout(go, 20); });
  assert.deepEqual([it.book.get(id).spent, ruleSpend.today('h1', at), ruleSpend.today('h1')], ['1.57500000', { r1: '26250000' }, {}]);
});
