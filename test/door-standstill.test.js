'use strict';
/** Nothing of a purchase stands still without a word: what doesn't get on ends or is told to the owner, and what holds money stands in their list. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { runFiles } = require('../src/buy/files-run');
const { runPurchasesCommand } = require('../src/door/command');
const { createBook, idOf } = require('../src/door/book');
const { createDoor } = require('../src/door');
const { createFollower, TICK_MS } = require('../src/door/follower');
const { createWork } = require('../src/door/work');
const { createRuleSpend } = require('../src/harness-buylist');
const { doorNumber } = require('../src/junction41-rules');
const attention = require('../src/lists/attention');
const { createReading } = require('../src/sealed-hires/buyer-read');
const { HireError } = require('../src/sealed-hires/errors');
const { createDataScene } = require('./helpers/door-data-scene');
const { createDoorScene } = require('./helpers/door-scene');
const { madeUpSovguard } = require('./helpers/made-up-sovguard');

const OPEN_MAX = doorNumber('open');
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
/** A purchase whose hire is over at Junction41, and whose files aren't here yet. */
const waiting = { kind: 'agent', seller: 'iSeller', buyerAgent: 'another', state: 'working', todo: null, jobId: null, paid: [], asks: [], files: [], spent: '0.00000000', createdAt: ago(9000) };
const folder = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'still-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const listed = async (x, id) => (await x.owner('GET /v1/owner/attention')).data.items.filter((i) => i.id === id);
/** What a purchase's file says is another thing by now: the dispatcher is off in the meantime. */
async function wasLongAgo(x, id, more) {
  await x.shut();
  const file = path.join(x.dir, 'purchases', `${id}.json`);
  const p = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...p, ...more(p) }));
  await x.open();
}

test('the owner\'s list has whatever holds money or waits for them, from the running door, and nothing that goes well', async (t) => {
  const offer = { sellerName: 'shop@', total: '1.05000000', currency: 'VRSCTEST' };
  const paid = { paid: [{ what: 'price', amount: '1.05000000', txid: 'ab' }], spent: '1.05000000' };
  const of = (id, more) => ({ id, kind: 'agent', seller: 'iSeller', offer, buyerAgent: 'one', maxTotal: '2.00000000', spent: '0.00000000', paid: [], asks: [], updatedAt: ago(1), ...more });
  const all = [
    of('asks', { state: 'pending_approval', reason: 'no_rule', expiresAt: ago(-60) }),
    of('more', { ...paid, state: 'needs_owner', reason: 'over_max_total', held: { askId: 'a' }, asks: [{ id: 'a', amount: '2.00000000', currency: 'VRSCTEST' }] }),
    of('wrong', { ...paid, kind: 'data', state: 'delivered', reason: 'data_wrong', reviewUntil: ago(-600) }),
    of('late', { ...paid, state: 'disputed', reason: 'refund_waits', lateSince: ago(5) }),
    of('stuck', { state: 'paying', stuck: { since: ago(31), why: 'NODE_DOWN' } }),
    of('owed', { ...paid, state: 'ended', reason: 'expired_unpaid', endedAt: ago(29 * 24 * 60) }),
    // These go well, or are over for long.
    of('soon', { state: 'paying', stuck: { since: ago(29), why: 'NODE_DOWN' } }), of('works', { ...paid, state: 'working' }), of('promised', { ...paid, state: 'disputed', reason: 'refund_waits', lateSince: null }),
    of('old', { ...paid, state: 'ended', reason: 'expired_unpaid', endedAt: ago(31 * 24 * 60) }), of('back', { ...paid, state: 'ended', reason: 'refunded', endedAt: ago(5) }), of('done', { ...paid, state: 'completed', endedAt: ago(5) }),
  ];
  const dir = folder(t);
  const book = { list: () => all, damaged: () => [] };
  const { items } = await attention.collect({ dir, running: { book: () => book, held: () => [], disputes: async () => ({ items: [], notAsked: [] }) } });
  assert.deepEqual(items.map((i) => i.id).sort(), ['asks', 'late', 'more', 'owed', 'stuck', 'wrong']);
  const by = Object.fromEntries(items.map((i) => [i.id, i]));
  assert.deepEqual([by.more.amount, by.more.do, by.wrong.until], ['2.10000000', 'j41-dispatcher purchases raise more --max-total 3.15000000', all[2].reviewUntil]);
  assert.match(by.more.text, /more than the program said it may cost/);
  assert.match(by.stuck.text, /NODE_DOWN/);

  fs.writeFileSync(path.join(dir, 'buylist-spend.json'), '{"v":1,');
  const again = await attention.collect({ dir, running: { book: () => book, held: () => [], disputes: async () => ({ items: [], notAsked: [] }) } });
  assert.match(again.items.find((i) => i.id === 'buylist-spend.json').text, /buylist-spend\.json can't be read/);
});

test('what was spent today can\'t be read: nothing is bought, and it isn\'t taken for nothing', async (t) => {
  const dir = folder(t);
  assert.deepEqual(createRuleSpend({ dir }).today('h1'), {}, 'no file: nothing was spent');
  fs.writeFileSync(path.join(dir, 'buylist-spend.json'), '');
  const spend = createRuleSpend({ dir });
  for (const call of [() => spend.today('h1'), () => spend.take('h1', { id: 'r1', dailyCap: '5' }, '1'), () => spend.add('h1', 'r1', '1'), () => spend.giveBack('h1', 'r1', '1')]) assert.throws(call, { code: 'SPEND_UNREADABLE' });
  assert.equal(fs.readFileSync(path.join(dir, 'buylist-spend.json'), 'utf8'), '', 'and it isn\'t written over');

  const x = await createDoorScene(t);
  await x.open();
  fs.writeFileSync(path.join(x.dir, 'buylist-spend.json'), '{"v":1,');
  const no = await x.buy('a');
  assert.deepEqual([no.status, no.code, no.body.error.includes(x.dir), x.j41.jobs.size], [500, 'spend_unreadable', false, 0]);
});

test('a purchase that couldn\'t be ordered for a day ends, says what was in the way, and gives its part of the day back', async (t) => {
  const x = await createDoorScene(t);
  await x.open({ kill: 'write 2 before', files: '/purchases/pur_[0-9a-f]+\\.json$|/buylist-spend\\.json$' });
  await x.buy('a').catch(() => null);
  await x.until(() => x.dead, () => 'it was ordered');
  const [file] = fs.readdirSync(path.join(x.dir, 'purchases')).filter((f) => f.endsWith('.json'));
  const id = file.slice(0, -5);
  await wasLongAgo(x, id, () => ({ orderBy: ago(1), cause: 'SELLER_KEY_WRONG' }));
  const p = await x.goesTo(id, 'ended', 'refused', 'working');
  assert.deepEqual([p.state, p.reason, p.cause, p.spent, x.j41.jobs.size, x.broadcasts.length], ['ended', 'not_ordered', 'SELLER_KEY_WRONG', '0.00000000', 0, 0]);
  const { days } = JSON.parse(fs.readFileSync(path.join(x.dir, 'buylist-spend.json'), 'utf8'));
  assert.deepEqual(Object.values(days).flatMap((d) => Object.values(d)).filter((n) => n !== '0'), []);
});

test('a payment that nobody can say anything about for half an hour is the owner\'s to look into, and goes on once it is known', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  x.front = ({ at }) => (at.endsWith('/payment-combined') ? { status: 503, code: 'DOWN' } : undefined);
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  await x.until(async () => x.broadcasts.length === 1 && (await x.get(id)).state === 'paying', () => 'it was never paid');
  assert.deepEqual(await listed(x, id), [], 'it may still be told');
  await wasLongAgo(x, id, (p) => ({ stuck: { since: ago(31), why: p.cause } }));
  const p = await x.goesTo(id, 'needs_owner', 'ended', 'refused', 'working');
  assert.deepEqual([p.state, p.reason], ['needs_owner', 'payment_unknown']);
  assert.match((await listed(x, id))[0].text, /whether a payment left/);
  x.front = null;
  await x.shut();
  await x.open();
  await x.goesTo(id, 'delivered');
  assert.deepEqual([x.broadcasts.length, await listed(x, id)], [1, []]);
});

/** Paid, and the seller works on it. Then `away` begins, and the work is delivered meanwhile. */
async function deliveredWhile(x, away) {
  const does = x.delivers;
  x.delivers = null;
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  const { jobId } = await x.goesTo(id, 'working');
  await x.until(() => x.worker.desks.has(jobId), () => 'its work never began');
  away();
  x.delivers = does;
  return { id, jobId, isDelivered: () => x.j41.jobs.get(jobId).status === 'delivered' };
}

for (const [what, begins, ends, cause] of [
  ['this computer\'s Verus node doesn\'t answer', (x) => { x.nodeIsDown = true; }, (x) => { x.nodeIsDown = false; }, 'DELIVERY_UNCHECKED'],
  ['Junction41 doesn\'t hand out its message', (x) => { x.front = ({ at }) => (/^GET .*\/frames/.test(at) ? 'cut' : undefined); }, (x) => { x.front = null; }, 'NO_CONNECTION'],
  ['Junction41 doesn\'t hand out its files', (x) => { x.front = ({ at }) => (/^GET .*\/sealed-files\//.test(at) ? { status: 503, code: 'DOWN' } : undefined); }, (x) => { x.front = null; }, null],
]) {
  test(`the work is delivered while ${what}: the purchase stays with the seller, its owner reads until when they can complain, and it goes on once that is over`, async (t) => {
    const x = await createDoorScene(t);
    await x.open();
    const { id, jobId, isDelivered } = await deliveredWhile(x, () => begins(x));
    const states = new Set();
    let p = null;
    await x.until(async () => { p = await x.get(id); states.add(p.state); return isDelivered() && (cause ? p.cause === cause : Boolean(p.cause)); }, () => JSON.stringify(p));
    assert.deepEqual([[...states], p.state, p.reason, p.files, p.next.includes('accept')], [['working'], 'working', null, [], false]);
    // Junction41 has it as delivered, so the time to complain runs: its owner reads that at once, and until when.
    await x.until(async () => Boolean((await x.get(id)).reviewUntil), () => 'nobody knows until when');
    const [row, ...more] = await listed(x, id);
    assert.deepEqual([more.length, row.until, row.amount], [0, (await x.get(id)).reviewUntil, '1.05000000']);
    assert.match(row.text, /is delivered, and it isn't here yet.*It is tried again\. After this time it counts as accepted.*j41-dispatcher dispute one [-0-9a-f]+ --reason/);

    ends(x);
    x.tells('job.delivered', jobId); // news of it is looked at when it comes, however long the wait is by now
    p = await x.goesTo(id, 'delivered');
    assert.deepEqual([p.files.length, p.cause], [3, null]);
    await x.until(async () => (await listed(x, id)).length === 0, () => 'its owner still reads of it'); // once that look is over
  });
}

test('its program can complain while the work can\'t be checked here, for the time to do so runs', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const { id, jobId, isDelivered } = await deliveredWhile(x, () => { x.nodeIsDown = true; });
  let p = null;
  await x.until(async () => { p = await x.get(id); return isDelivered() && p.cause === 'DELIVERY_UNCHECKED' && p.reviewUntil; }, () => JSON.stringify(p));
  assert.deepEqual([p.state, p.next], ['working', ['messages', 'dispute']]);
  assert.equal((await x.call(`POST /v1/harness/purchases/${id}/accept`)).code, 'wrong_state', 'what nobody has seen isn\'t accepted');
  await x.does(`POST /v1/harness/purchases/${id}/dispute`, { text: 'I can\'t see any work.' });
  p = await x.goesTo(id, 'disputed');
  assert.deepEqual([x.j41.jobs.get(jobId).status, p.next.includes('withdraw')], ['disputed', true]);
});

test('the time to complain is nearly over, and the work isn\'t here: its program and its owner hear of it once, as they do of work that is here', (t) => {
  let time = Date.parse('2026-12-30T12:00:00Z');
  const at = (minutes) => new Date(Date.parse('2026-12-30T12:00:00Z') + minutes * 60_000).toISOString();
  const [told, log] = [[], []];
  const it = createDoor({
    dir: folder(t), buylists: null, ruleSpend: null, registry: null, buyerAgentOf: () => 'one', harnessRevoked: () => false, audit: () => {}, emit: (type, { purchaseId, state }) => told.push([type, purchaseId, state]), tools: {}, payMore: null, paymentOnFile: null,
    log: (l) => log.push(l), now: () => time,
  });
  t.after(() => it.stop());
  const of = (key, more) => it.book.create({ id: idOf('h1', key), harnessId: 'h1', kind: 'agent', todo: 'follow', files: [], paid: [], asks: [], delivery: null, buyerAgent: 'one', jobId: `job-${key}`, reviewUntil: at(400), ...more }).id;
  const [waits, disk, here] = [of('waits', { state: 'working', cause: 'DELIVERY_UNCHECKED', notHereSince: at(0) }), of('disk', { state: 'needs_owner', reason: 'files_dont_fit', notHereSince: at(0) }), of('here', { state: 'delivered' })];
  of('works', { state: 'working', reviewUntil: null });
  of('again', { state: 'working', kind: 'data' }); // the seller sends the data a second time, and the time is that of the first
  of('disputed', { state: 'disputed' });
  const minute = (n) => { time = Date.parse(at(n)); for (const id of [waits, disk]) it.book.change(id, { cause: 'DELIVERY_UNCHECKED' }); it.tidy(); }; // it is looked at again and again in between
  minute(299);
  assert.deepEqual(told, [], 'a quarter of the time is still to come');
  minute(301);
  minute(302);
  assert.deepEqual(told.map(([type, id, state]) => [type, id, state]).sort(), [[waits, 'working'], [disk, 'needs_owner'], [here, 'delivered']].map(([id, state]) => ['purchase.review_closing', id, state]).sort());
  assert.deepEqual(log.filter((l) => l.includes(waits)).length, 1);
  assert.match(log.find((l) => l.includes(waits)), /delivered.*isn't here.*2026-12-30T18:40:00\.000Z.*accepted.*j41-dispatcher attention/);
  assert.equal(log.some((l) => l.includes(here)), false);

  // A computer: that is the end of the time for which it is rented. The calls of a model have none.
  told.length = 0;
  const computer = of('computer', { kind: 'compute', state: 'delivered', reviewUntil: at(310) });
  const noWay = of('no-way', { kind: 'compute', state: 'working', cause: 'DELIVERY_UNCHECKED', notHereSince: at(0), reviewUntil: at(310) });
  of('model', { kind: 'model', state: 'delivered', reviewUntil: null });
  minute(303);
  assert.deepEqual(told.map(([type, id]) => [type, id]).sort(), [computer, noWay].map((id) => ['purchase.review_closing', id]).sort());
  assert.match(log.find((l) => l.includes(noWay)), /it is ready, and its way in isn't here.*After 2026-12-30T17:10:00\.000Z its time is over, and it is too late to complain/);

  // Junction41 says it too, where it does so earlier.
  const soon = of('soon', { state: 'working', cause: 'NO_CONNECTION', notHereSince: at(302), reviewUntil: at(2000) });
  told.length = 0;
  it.heard('job-soon', 'job.review_closing');
  it.heard('job-soon', 'job.review_closing');
  assert.deepEqual(told, [['purchase.review_closing', soon, 'working']]);
});

test('the owner\'s list says of work that isn\'t here until when they can complain, and what happens then', async (t) => {
  const offer = { sellerName: 'shop@', total: '1.05000000', currency: 'VRSCTEST' };
  const until = ago(-600);
  const of = (id, more) => ({ id, kind: 'agent', seller: 'iSeller', offer, buyerAgent: 'one', jobId: `job-${id}`, maxTotal: '2.00000000', spent: '1.05000000', paid: [{ what: 'price', amount: '1.05000000', txid: 'ab' }], asks: [], updatedAt: ago(1), reviewUntil: until, ...more });
  const all = [of('waits', { state: 'working', cause: 'HIRE_FILE_WAITS', notHereSince: ago(1) }), of('disk', { state: 'needs_owner', reason: 'files_dont_fit', cause: 'ENOSPC', notHereSince: ago(1) }), of('here', { state: 'delivered' }), of('works', { state: 'working', reviewUntil: null }), of('complained', { state: 'disputed', cause: 'NO_CONNECTION', notHereSince: ago(1), reviewUntil: null })];
  const { items } = await attention.collect({ dir: folder(t), running: { book: () => ({ list: () => all, damaged: () => [] }), held: () => [], disputes: async () => ({ items: [], notAsked: [] }) } });
  assert.deepEqual(items.map((i) => [i.id, i.until]).sort(), [['disk', until], ['waits', until]]);
  for (const { id, text } of items) assert.match(text, new RegExp(`After this time it counts as accepted, and it is too late to complain\\. To complain before: j41-dispatcher dispute one job-${id} --reason`));
  assert.match(items.find((i) => i.id === 'disk').text, /can't go on: the disk is full/);

  const rented = [of('way', { kind: 'compute', state: 'working', cause: 'HIRE_FILE_WAITS', notHereSince: ago(1) })];
  const { items: [way] } = await attention.collect({ dir: folder(t), running: { book: () => ({ list: () => rented, damaged: () => [] }), held: () => [], disputes: async () => ({ items: [], notAsked: [] }) } });
  assert.match(way.text, /the use of a computer from shop@ is ready, and its way in isn't here yet: .*After this time its time is over, and it is too late to complain\. To complain before: /);
});

test('the owner reads of what is rented until when, and never that it isn\'t accepted', async () => {
  const id = `pur_${'0'.repeat(32)}`;
  const shown = async (more) => {
    const out = [];
    const purchase = { id, harness: { id: 'h1' }, buyerAgent: 'one', seller: 'iSeller', state: 'delivered', asks: [], files: [], paid: [], readers: [], reviewUntil: '2026-12-30T17:10:00.000Z', ...more };
    const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ data: purchase })); });
    await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
    try { await runPurchasesCommand('show', [id], {}, { log: (l) => out.push(l) }, { port: server.address().port, token: 'x' }); } finally { server.close(); }
    return out.join('\n');
  };
  assert.match(await shown({ kind: 'agent' }), /delivered, not accepted yet[^]*check until +2026-12-30T17:10/);
  const computer = await shown({ kind: 'compute' });
  assert.match(computer, /  ready\n[^]*rented until +2026-12-30T17:10/);
  const model = await shown({ kind: 'model', reviewUntil: null });
  assert.match(model, /  ready\n/);
  for (const text of [computer, model]) assert.doesNotMatch(text, /accepted|check until/);
  assert.match(await shown({ kind: 'compute', state: 'working', notHereSince: ago(1) }), /ready, and its way in isn't here yet/);
});

test('the owner\'s list says in words why work isn\'t here: at once, and after half an hour where no time runs', async (t) => {
  const number = 'ab'.repeat(32);
  const of = (id, more) => ({ id, kind: 'agent', seller: 'iSeller', offer: { sellerName: 'shop@' }, buyerAgent: 'one', jobId: `job-${id}`, state: 'working', spent: '1.05000000', paid: [{ what: 'price', amount: '1.05000000', txid: 'ab' }], asks: [], updatedAt: ago(1), notHereSince: ago(31), reviewUntil: ago(-600), ...more });
  const slow = (why) => ({ cause: why, reviewUntil: null, stuck: { since: ago(31), why } });
  const all = [
    of('node', { cause: 'DELIVERY_UNCHECKED' }), of('guard', { cause: 'SOVGUARD_NOT_CHECKED', heldMessage: number }), of('line', { cause: 'NO_CONNECTION' }), of('other', { cause: 'HIRE_BUSY' }),
    of('done', { cause: 'DELIVERY_UNCHECKED', reviewUntil: null, isDone: true }), of('full', { state: 'needs_owner', reason: 'files_dont_fit', cause: 'ENOSPC', reviewUntil: null, isDone: true }),
    of('node-slow', slow('DELIVERY_UNCHECKED')), of('guard-slow', { ...slow('SOVGUARD_NOT_CHECKED'), heldMessage: number }),
  ];
  const { items } = await attention.collect({ dir: folder(t), running: { book: () => ({ list: () => all, damaged: () => [] }), held: () => [], disputes: async () => ({ items: [], notAsked: [] }) } });
  const by = Object.fromEntries(items.map((i) => [i.id, i]));
  for (const id of ['node', 'node-slow']) assert.match(by[id].text, /your Verus node doesn't answer, or isn't as far as the chain yet/);
  for (const id of ['guard', 'guard-slow']) {
    assert.match(by[id].text, /SovGuard doesn't answer/);
    assert.equal(by[id].do, `j41-dispatcher sealed allow job-${id} --agent one --message ${number}`);
  }
  assert.match(by.line.text, /Junction41 doesn't answer/);
  assert.match(by.done.text, /is over and counts as accepted, and its files aren't here yet: your Verus node doesn't answer/);
  assert.equal(by.done.until, null, 'nothing runs any more');
  assert.match(by.full.text, /can't go on: the disk is full.* It is over and counts as accepted, and its files aren't here yet\. Junction41 keeps files for 7 days after the end of a hire\.$/);
  assert.match(by.other.text, /HIRE_BUSY/, 'what has no sentence keeps its code');
  assert.equal(items.filter((i) => /_/.test(i.text)).length, 1);
  assert.equal(by.node.do, 'j41-dispatcher purchases show node');
});

test('the owner complained about a rental, and its seller offers to do that again: the owner reads that only a no helps, and the command for it', async (t) => {
  const of = (id, kind) => ({ id, kind, seller: 'iSeller', offer: { sellerName: 'shop@' }, buyerAgent: 'one', jobId: `job-${id}`, state: 'needs_owner', reason: 'owners_complaint', spent: '1.05000000', paid: [], updatedAt: ago(1), asks: [{ id: 'rework', what: 'rework', amount: '0.50000000' }] });
  const { items } = await attention.collect({ dir: folder(t), running: { book: () => ({ list: () => [of('box', 'compute'), of('llama', 'model'), of('text', 'agent')], damaged: () => [] }), held: () => [], disputes: async () => ({ items: [], notAsked: [] }), gone: () => [], unpaid: async () => ({ items: [], notAsked: [] }) } });
  const by = Object.fromEntries(items.map((i) => [i.id, i]));
  assert.deepEqual(['box', 'llama', 'text'].map((id) => by[id].do), ['j41-dispatcher rework-decline one job-box', 'j41-dispatcher rework-decline one job-llama', 'j41-dispatcher rework-accept one job-text']);
  assert.match(by.box.text, /^You complained about the use of a computer from shop@, and the seller offers to do it again\. What is rented.* a yes brings you nothing\. Say no/);
  assert.match(by.llama.text, /about the use of a model from/);
});

test('SovGuard doesn\'t answer while the work is delivered: the command in the owner\'s list lets it through, message by message and file by file', async (t) => {
  const guard = await madeUpSovguard(t);
  const x = await createDoorScene(t, { toml: guard.toml(`selling = "off"\nbuying = "${guard.address}"\non_down = "hold"`) });
  await x.open();
  const { id, jobId, isDelivered } = await deliveredWhile(x, () => { guard.isDown = true; });
  const done = new Set();
  const row = async () => (await listed(x, id))[0] ?? null;
  while ((await x.get(id)).state !== 'delivered') {
    let is = null;
    await x.until(async () => { is = await row(); return (isDelivered() && is && !done.has(is.do)) || (await x.get(id)).state === 'delivered'; }, () => JSON.stringify([is, [...done]]));
    if (!is) break;
    assert.match(is.do, new RegExp(`^j41-dispatcher sealed allow ${jobId} --agent one --message [0-9a-f]+$`), JSON.stringify(is));
    done.add(is.do);
    const { status, stderr } = await x.run(is.do.split(' ').slice(1), { typed: '' });
    assert.equal(status, 0, stderr);
    x.tells('job.delivered', jobId);
  }
  const p = await x.get(id);
  assert.deepEqual([p.state, p.files.length, done.size, guard.isDown], ['delivered', 3, 4, true], [...done].join('\n'));
});

/** One look at a purchase whose work was delivered, and whose files don't come for this reason: [state, reason, cause, again], and all that is noted. */
async function looksWith(no, p = {}, job = {}, now = Date.now) {
  p = { id: 'p1', kind: 'agent', buyerAgent: 'one', jobId: 'job-1', offer: { sealed: false }, paid: [], spent: '1.05000000', state: 'working', ...p };
  const client = { getJob: async () => ({ id: 'job-1', status: 'delivered', sellerVerusId: 'iS', currency: 'VRSCTEST', delivery: { hash: 'ab', signedAt: null }, ...job }), getExtensions: async () => [], request: async () => ({ data: [] }) };
  let is = null;
  const work = createWork({ tools: { openBuyer: async () => ({ keys: {}, agent: { client } }), sealedBuy: async () => null }, move: (id, patch) => { is = patch; return { ...p, ...patch }; }, saveFiles: async () => no, tellMessage: async () => {}, now });
  const { again } = await work.steps.follow(p);
  return { says: [is.state, is.reason, is.cause, again], is };
}
const goes = async (...o) => (await looksWith(...o)).says;
const failed = (more, message = 'x') => Object.assign(new Error(message), more);

test('a delivery that isn\'t here for another reason than the way to it is its owner\'s to look into, as before', async () => {
  for (const no of [new HireError('NO_CONNECTION'), failed({ code: 'DOWN', statusCode: 503 }), { code: 'HIRE_FILE_WAITS', retryable: true }]) assert.deepEqual(await goes(no), ['working', null, no.code, 20_000]);
  const full = failed({ code: 'ENOSPC', syscall: 'write' });
  for (const [no, reason] of [[full, 'files_dont_fit'], [{ code: 'HIRE_FILE_ABSENT', retryable: false }, 'files_missing'], [{ code: 'SOVGUARD_STOPPED', retryable: false }, 'held_back'], [new HireError('DELIVERY_UNPROVEN'), 'files_missing']]) {
    assert.deepEqual((await goes(no)).slice(0, 3), ['needs_owner', reason, no.code]);
  }
  assert.deepEqual((await goes(null))[0], 'delivered');
});

test('where the delivery is read and where its files are fetched, the same failures are on their way, and what is wrong on this computer isn\'t', async () => {
  const { orCode } = createReading({});
  const damaged = (() => { try { return JSON.parse('{"v":1,'); } catch (e) { return e; } })();
  for (const [what, e, isLater] of [
    ['a line that is cut', failed({ cause: failed({ code: 'ECONNREFUSED' }) }, 'fetch failed'), true], ['Junction41 doesn\'t answer', new HireError('NO_CONNECTION'), true], ['it sends something else', new HireError('HIRE_PAGE_WRONG'), true],
    ['too many', failed({ code: 'RATE_LIMITED', statusCode: 429, retryAfter: 120 }), true], ['it is down', failed({ code: 'DOWN', statusCode: 503 }), true], ['the node says nothing', new HireError('DELIVERY_UNCHECKED', { laterMs: 60_000 }), true],
    ['the login waits', failed({ code: 'AUTH_BACKOFF' }), true], ['a file that isn\'t here in full', new HireError('HIRE_FILE_WAITS'), true],
    ['a file of the hire is damaged', damaged, false], ['a fault in the code', new TypeError('Cannot read properties of undefined'), false], ['the key doesn\'t open it', failed({ name: 'SealedHireError', code: 'HIRE_FRAME_DAMAGED' }), false],
    ['the disk', failed({ code: 'EIO', syscall: 'read' }), false], ['an answer', failed({ code: 'FORBIDDEN', statusCode: 403 }), false], ['the identity is revoked', failed({ code: 'IDENTITY_REVOKED', statusCode: 401 }), false],
    ['other files than the seller signed for', failed({ code: 'ARTIFACTS_BAD_HASH' }), false],
  ]) {
    const read = await orCode(async () => { throw e; });
    assert.deepEqual([read.retryable === true, (await goes(e))[0], (await goes(read))[0]], isLater ? [true, 'working', 'working'] : [false, 'needs_owner', 'needs_owner'], what);
  }
});

test('work that isn\'t here is looked at again ever more rarely, and never before the time that was asked for', async () => {
  const time = Date.parse('2026-12-30T12:00:00Z');
  const line = new HireError('NO_CONNECTION');
  /** `away`: so many seconds it hasn't been here already. `left`: so many until nobody can complain any more. */
  const waits = async (no, { away = null, left = null } = {}) => {
    const { says, is } = await looksWith(no, away === null ? {} : { notHereSince: new Date(time - away * 1000).toISOString() }, left === null ? {} : { reviewWindowExpiresAt: new Date(time + left * 1000).toISOString() }, () => time);
    assert.equal(is.notHereSince, new Date(time - (away ?? 0) * 1000).toISOString(), 'since when is noted once');
    return says[3] / 1000;
  };
  assert.deepEqual([await waits(line), await waits(line, { away: 60 }), await waits(line, { away: 400 }), await waits(line, { away: 2000 }), await waits(line, { away: 90_000 })], [20, 20, 100, 500, 600]);
  const { orCode } = createReading({});
  const read = (e) => orCode(async () => { throw e; });
  const many = failed({ code: 'RATE_LIMITED', statusCode: 429, retryAfter: 120 });
  assert.deepEqual([await waits(many), await waits(await read(many)), await waits(await read(new HireError('DELIVERY_UNCHECKED', { laterMs: 60_000 }))), await waits({ code: 'HIRE_FILE_WAITS', retryable: true, laterMs: 45_000 })], [120, 120, 60, 45]);
  assert.deepEqual([await waits(many, { away: 90_000 }), await waits(failed({ code: 'RATE_LIMITED', statusCode: 429, retryAfter: 1200 }), { away: 90_000 })], [600, 1200]);
  // Never more than a quarter of what is left to complain in, whoever asks for it and whatever is wrong.
  assert.deepEqual([await waits(line, { away: 90_000, left: 1200 }), await waits(many, { left: 200 }), await waits(line, { left: 60 }), await waits(line, { left: 8 })], [300, 50, 15, 10]);
  assert.deepEqual([await waits({ code: 'SOVGUARD_STOPPED', retryable: false }), await waits({ code: 'SOVGUARD_STOPPED', retryable: false }, { left: 1200 })], [600, 300]);
  assert.equal(await waits(line, { away: 90_000, left: -5 }), 600, 'and once that is over, it goes on as slowly as before');
  assert.equal(await waits(failed({ code: 'ENOSPC', syscall: 'write' })), 20, 'a disk that has room again is seen soon');
  const { is } = await looksWith(null, { notHereSince: new Date(time).toISOString() });
  assert.equal(is.notHereSince, null, 'it is here');
});

test('a hire that completed by itself while its files couldn\'t be fetched: the buyer has paid, so they are fetched once that goes again', async () => {
  const done = { status: 'completed', reviewWindowExpiresAt: new Date(Date.now() - 60_000).toISOString() };
  const p = { notHereSince: ago(60), todo: 'follow' };
  for (const [no, state, reason] of [[new HireError('NO_CONNECTION'), 'working', null], [failed({ code: 'ENOSPC', syscall: 'write' }), 'needs_owner', 'files_dont_fit']]) {
    const { says, is } = await looksWith(no, p, done);
    assert.deepEqual([says, is.todo, is.reviewUntil], [[state, reason, no.code, 600_000], 'follow', null]);
  }
  for (const no of [{ code: 'HIRE_FILE_ABSENT', retryable: false }, { code: 'SOVGUARD_STOPPED', retryable: false }]) { // looking again brings nothing
    const { says: [state, , cause], is } = await looksWith(no, p, done);
    assert.deepEqual([state, cause, is.todo, is.notHereSince], ['completed', no.code, null, null]);
  }
  const { says: [state], is } = await looksWith(null, p, done);
  assert.deepEqual([state, is.todo, is.notHereSince], ['completed', null, null]);
});

test('what only waits for the files of a hire that is over isn\'t looked at each time that Junction41 is asked how its hires stand', async (t) => {
  let time = Date.parse('2026-12-30T12:00:00Z');
  const book = createBook({ dir: folder(t) });
  const of = (key, more) => book.create({ id: idOf('h1', key), harnessId: 'h1', state: 'working', todo: 'follow', buyerAgent: 'one', jobId: `job-${key}`, ...more }).id;
  const [waits, gone] = [of('waits', { notHereSince: ago(60), isDone: true }), of('gone')];
  const woken = [];
  const follower = createFollower({ book, runner: { wake: (id) => woken.push(id) }, tools: { openBuyer: async () => ({ agent: { client: { request: async () => ({ data: [] }) } } }) }, now: () => time });
  for (let i = 0; i < 4; i += 1) { await follower.tick(); time += TICK_MS; }
  assert.deepEqual([woken.filter((id) => id === waits).length, woken.filter((id) => id === gone).length], [1, 4]);
});

test('the same with a whole hire: it is over at Junction41, and its files are here once the node answers again', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const { id, jobId, isDelivered } = await deliveredWhile(x, () => { x.nodeIsDown = true; });
  await x.until(async () => isDelivered() && (await x.get(id)).cause === 'DELIVERY_UNCHECKED', () => 'it was never looked at');
  x.j41.jobs.get(jobId).status = 'completed';
  x.tells('job.completed', jobId);
  await x.until(async () => (await x.get(id)).reviewUntil === null, () => 'nobody saw that it is over');
  let p = await x.get(id);
  assert.deepEqual([p.state, p.files, p.next], ['working', [], ['messages']], 'what is over can\'t be disputed');
  assert.equal((await x.call(`POST /v1/harness/purchases/${id}/dispute`, { text: 'No.' })).code, 'wrong_state');
  x.nodeIsDown = false;
  x.tells('job.completed', jobId);
  p = await x.goesTo(id, 'completed');
  assert.deepEqual([p.files.length, p.cause, p.next], [3, null, ['review']]);
});

test('a hire that is over and only waits for its files takes no place among those that a program may have open', async (t) => {
  const x = await createDoorScene(t);
  const book = createBook({ dir: x.dir });
  const ids = Array.from({ length: OPEN_MAX }, (_, i) => book.create({ ...waiting, id: idOf(x.harness.id, `old-${i}`), harnessId: x.harness.id }).id);
  await x.open();
  assert.equal((await x.buy('new')).code, 'too_many_purchases');
  await wasLongAgo(x, ids[0], () => ({ isDone: true }));
  assert.equal((await x.buy('new')).status, 200);
});

test('Junction41 has removed the texts of a hire that only waited for its files: it is completed, and says that they are missing', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const { id, jobId, isDelivered } = await deliveredWhile(x, () => { x.nodeIsDown = true; });
  await x.until(async () => isDelivered() && (await x.get(id)).cause === 'DELIVERY_UNCHECKED', () => 'it was never looked at');
  const job = x.j41.jobs.get(jobId);
  job.status = 'completed';
  x.tells('job.completed', jobId);
  await x.until(async () => (await x.get(id)).reviewUntil === null, () => 'nobody saw that it is over');
  assert.match((await listed(x, id))[0].text, /is over and counts as accepted, and its files aren't here yet: your Verus node doesn't answer.* Junction41 keeps files for 7 days after the end of a hire\./);

  job.removedAt = new Date().toISOString(); // 90 days later, and the node is still away
  x.tells('job.completed', jobId);
  const p = await x.goesTo(id, 'completed');
  assert.deepEqual([p.reason, p.cause, p.files, p.next, p.notHereSince], ['files_missing', 'TEXTS_REMOVED', [], ['review'], undefined]);
  await x.until(async () => (await listed(x, id)).length === 0, () => 'they can\'t come any more, and its owner still reads of it');
  assert.deepEqual((await x.does(`GET /v1/harness/purchases/${id}/messages`)).messages ?? [], []);
});

test('the node was away for longer than Junction41 keeps the files: it is completed at the first look after that, and says that they are missing', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const { id, jobId, isDelivered } = await deliveredWhile(x, () => { x.nodeIsDown = true; });
  await x.until(async () => isDelivered() && (await x.get(id)).cause === 'DELIVERY_UNCHECKED', () => 'it was never looked at');
  const job = x.j41.jobs.get(jobId);
  job.status = 'completed';
  job.files.clear();
  x.nodeIsDown = false;
  x.tells('job.completed', jobId);
  const p = await x.goesTo(id, 'completed');
  assert.deepEqual([p.reason, p.cause, p.notHereSince], ['files_missing', 'HIRE_FILE_ABSENT', undefined]);
});

test('the texts went while this dispatcher was off: a hire ends here as it ended there, sealed or not, and one whose files are here lacks nothing', async () => {
  const gone = { textsRemovedAt: ago(1), delivery: null, sealed: { v: 2, accepted: true, order: null, accept: null, delivery: null } };
  const paid = { paid: [{ what: 'price' }] };
  for (const [status, more, state, reason] of [
    ['completed', {}, 'completed', 'files_missing'], ['completed', { delivery: { key: 'ab', round: 1 } }, 'completed', null], ['completed', { notHereSince: ago(9), delivery: { key: 'ab', round: 1 } }, 'completed', 'files_missing'],
    ['cancelled', paid, 'ended', 'expired_unpaid'], ['resolved', paid, 'ended', 'refunded'], ['resolved_rejected', paid, 'ended', 'dispute_rejected'], ['failed', paid, 'ended', 'failed'],
  ]) for (const sealed of [true, false]) {
    const { is } = await looksWith(new HireError('NO_CONNECTION'), { todo: 'follow', offer: { sealed }, sovguard: { mine: 'own' }, ...more }, { status, ...gone, ...(sealed ? {} : { sealed: undefined }) });
    assert.deepEqual([is.state, is.reason, is.todo, is.notHereSince, is.sovguard], [state, reason, null, null, { mine: 'own' }], `${status} ${sealed}`);
  }
});

test('the seller does it again and has time for it: that goes well, and isn\'t told as something that doesn\'t get on', async (t) => {
  const client = {
    getJob: async () => ({ id: 'job-a', status: 'rework', buyerVerusId: 'iMe', sellerVerusId: 'iS', currency: 'VRSCTEST' }), getExtensions: async () => [], request: async () => ({ data: [] }),
    getDispute: async () => ({ raised_by: 'iMe', reason_signature: 'mine', action: 'rework', deadline_owner: 'seller', deadline_at: new Date(Date.now() + 5 * 3600_000).toISOString() }), getChatMessages: async () => ({ data: [], total: 0 }),
  };
  const tools = { openBuyer: async () => ({ keys: { iAddress: 'iMe' }, agent: { client } }), sealedBuy: async () => null };
  const it = createDoor({ dir: folder(t), buylists: null, ruleSpend: null, registry: null, buyerAgentOf: () => 'one', harnessRevoked: () => false, audit: () => {}, emit: () => {}, tools, payMore: null, paymentOnFile: null, log: () => {} });
  t.after(() => it.stop());
  const { id } = it.book.create({ id: idOf('h1', 'a'), harnessId: 'h1', kind: 'agent', offer: { sealed: false }, state: 'disputed', todo: 'follow', files: [], paid: [], asks: [], taken: [], spent: '1', complaint: 'mine', buyerAgent: 'one', jobId: 'job-a' });
  it.heard('job-a');
  for (let i = 0; i < 100 && it.book.get(id).state !== 'working'; i += 1) await new Promise((go) => { setTimeout(go, 20); });
  await new Promise((go) => { setTimeout(go, 50); });
  const p = it.book.get(id);
  assert.deepEqual([p.state, Boolean(p.redo?.from), p.stuck ?? null], ['working', true, null], JSON.stringify(p));
});

test('the files of an older hire, while Junction41 doesn\'t answer: they are on their way too', async () => {
  const job = { id: 'job-1', status: 'delivered', buyerVerusId: 'iMe', sellerVerusId: 'iS', jobHash: 'ab', delivery: null };
  const of = async (e) => {
    const agent = { client: { getJob: async () => job, getService: async () => null }, listFiles: async () => { throw e; } };
    return runFiles({ tools: { openBuyer: async () => ({ keys: { iAddress: 'iMe' }, agent }), sealedBuy: async () => null, signedBy: async () => true }, buyerAgentId: 'one', jobId: 'job-1', options: { out: os.tmpdir(), yes: true }, say: () => {} });
  };
  const [away, no] = [await of(failed({ code: 'DOWN', statusCode: 503 })), await of(failed({ code: 'FORBIDDEN', statusCode: 403 }))];
  assert.deepEqual([away.ok, away.code, away.retryable, no.ok, no.code, no.retryable], [false, 'ARTIFACTS_LIST_FAILED', true, false, 'ARTIFACTS_LIST_FAILED', undefined]);
});

test('the same for data: a payment that Junction41 doesn\'t take, or that nobody knows of, is told to its owner after half an hour, and is made once', async (t) => {
  for (const [away, sent] of [['/payment-combined', 1], ['/v1/tx/broadcast', 0]]) {
    const x = await createDataScene(t);
    await x.open();
    x.front = async ({ at }) => (at.endsWith(away) ? { status: 503, code: 'DOWN' } : undefined);
    const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
    const kept = () => JSON.parse(fs.readFileSync(path.join(x.dir, 'purchases', `${id}.json`), 'utf8'));
    await x.until(() => x.sent() === sent && kept().state === 'paying' && Boolean(kept().cause), () => JSON.stringify({ ...kept(), offer: null }));
    assert.deepEqual(await listed(x, id), [], 'it may still go through');
    await wasLongAgo(x, id, (p) => ({ stuck: { since: ago(31), why: p.cause } }));
    const p = await x.goesTo(id, 'needs_owner', 'ended', 'refused', 'working');
    assert.deepEqual([p.state, p.reason], ['needs_owner', 'payment_unknown'], `${away}: ${p.cause}`);
    assert.equal((await listed(x, id)).length, 1);
    x.front = null;
    await x.shut();
    await x.open();
    await x.goesTo(id, 'delivered');
    assert.deepEqual([x.sent(), await listed(x, id)], [1, []], away);
  }
});

test('data whose price changes at every order is judged anew after a longer wait each time', async (t) => {
  const x = await createDataScene(t);
  await x.open();
  let asked = 0;
  x.front = async ({ at }) => {
    if (at !== 'POST /v1/jobs') return undefined;
    asked += 1;
    return { status: 409, code: 'DATASET_PRICE_CHANGED' };
  };
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  await x.until(() => asked > 0, () => 'it was never ordered');
  await new Promise((go) => { setTimeout(go, 6500); });
  assert.ok(asked <= 3, `${asked} times in 6.5 seconds`);
  assert.deepEqual([(await x.get(id)).state, x.sent()], ['placed', 0]);
});

test('the seller asks for another amount than the program said yes to: that isn\'t agreed to', async () => {
  const done = [];
  const p = { id: 'p1', kind: 'agent', buyerAgent: 'one', jobId: 'job-1', offer: { sealed: false }, more: { askId: 'e1', what: 'more_time', amount: '1.00000000' }, paid: [], spent: '1.05000000' };
  let amount = 5;
  const client = {
    getJob: async () => ({ id: 'job-1', status: 'in_progress', sellerVerusId: 'iS', currency: 'VRSCTEST' }), getExtensions: async () => [{ id: 'e1', requester: 'iS', amount, status: 'pending' }],
    request: async () => ({ data: [] }),
  };
  const agent = { client, approveMore: async (jobId, { id, maxAmount }) => { done.push(`yes to ${id}, at most ${maxAmount}`); } };
  const work = createWork({
    tools: { openBuyer: async () => ({ keys: {}, agent }), sealedBuy: async () => null }, takeMore: { back: () => done.push('counted back') },
    move: (id, patch) => { done.push(patch.todo ?? 'more'); return { ...p, ...patch }; }, payMore: async (o) => { if (!o.isOnlyAsked) done.push(`paid ${o.amount}`); return { ok: true, txid: 'ab' }; },
  });
  await work.steps.more({ ...p, more: { ...p.more, before: ['e1'] } });
  assert.deepEqual(done, ['counted back', 'follow']);
  done.length = 0;
  amount = 1;
  await work.steps.more({ ...p, more: { ...p.more, before: ['e1'] } });
  assert.deepEqual(done.filter((d) => /yes|paid/.test(d)), ['yes to e1, at most 1', 'paid 1.00000000']);
});

test('`purchases list` says that there are more, and which file can\'t be read', async (t) => {
  const x = await createDoorScene(t, { rules: [] });
  await x.open();
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  await x.shut();
  const at = path.join(x.dir, 'purchases');
  const p = JSON.parse(fs.readFileSync(path.join(at, `${id}.json`), 'utf8'));
  for (let n = 10; n < 61; n += 1) fs.writeFileSync(path.join(at, `pur_${String(n).repeat(16)}.json`), JSON.stringify({ ...p, id: `pur_${String(n).repeat(16)}` }));
  fs.writeFileSync(path.join(at, `pur_${'f'.repeat(32)}.json`), '{');
  await x.open();
  const run = async (o) => { const out = []; const is = await runPurchasesCommand('list', [], o, { log: (l) => out.push(l) }, { port: x.at.port, token: x.at.token }); return { is, text: out.join('\n') }; };
  const first = await run({});
  assert.deepEqual([first.is.items.length, first.is.unreadable.length], [50, 1]);
  assert.match(first.text, /There are more: j41-dispatcher purchases list --next pur_/);
  assert.match(first.text, /can't be read.*ffff\.json/);
  const rest = await run({ next: first.is.next, json: true });
  assert.deepEqual([JSON.parse(rest.text).items.length, JSON.parse(rest.text).next], [2, null]);
});
