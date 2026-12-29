'use strict';
/** Who decides about a purchase of the local door, and what stops it: the buy list, the owner, the purchase's own limit, and the seller's terms. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runApprovalsCommand } = require('../src/harness-approvals');
const { createBuyLists } = require('../src/harness-buylist');
const { createDoorScene, once } = require('./helpers/door-scene');
const { NOT_SAID } = require('../src/warning-mark');

const allow = (more) => [{ ...once, ...more }];
const spent = (x) => [x.j41.jobs.size, x.broadcasts.length];

test('without a rule the owner is asked, with the seller\'s words, the warning and what the program wrote; yes with a rule buys the next one at once', async (t) => {
  const x = await createDoorScene(t, { rules: [] });
  const warning = [{ kind: 'refund_open', times: 1, last: '2026-12-01', text: 'This seller owes a refund since 1 December.' }];
  x.listing = { warning, sessionParams: { resolutionWindow: 6000, refundPolicy: { policy: 'fixed', percent: 50 } } };
  await x.open();
  const price = await x.does('POST /v1/harness/purchases/price', x.wish('a'));
  assert.deepEqual([price.needsYes, price.reason, price.warning, price.terms.complainMinutes, price.terms.judge], [true, 'no_rule', warning, 24 * 60, null]);

  const asked = await x.does('POST /v1/harness/purchases', x.wish('a', { purpose: 'for <b>Marta</b>' }));
  assert.deepEqual([asked.state, asked.reason, asked.next, asked.warning], ['pending_approval', 'no_rule', ['cancel'], warning]);
  assert.deepEqual(spent(x), [0, 0]);
  const [e] = (await x.owner('GET /v1/owner/approvals')).data;
  assert.deepEqual([e.id, e.type, e.price.total, e.maxTotal, e.sealed, e.readers, e.warning, e.purpose, e.text], [asked.id, 'purchase', '1.05000000', '2.00000000', true, ['No server of Junction41 can read this hire', 'If the other side uses the website, the page that opens it there comes from Junction41'], warning, 'for &lt;b&gt;Marta&lt;/b&gt;', x.wish('a').text]);

  // What a yes with a rule would allow from then on stands there before it: this listing, and no other of the same seller.
  const only = { effect: 'allow', kind: 'agent', seller: x.SELLER, listing: 'svc-1', modes: ['once'], maxTotal: '2', dailyCap: '2' };
  assert.deepEqual(e.rule, only);
  const said = [];
  await runApprovalsCommand('list', [], {}, { log: (l) => said.push(l) }, { port: x.at.port, token: x.at.token });
  assert.match(said.join('\n'), /yes with --add-rule: this listing can be bought again without asking, for at most 2 VRSCTEST each and 2 a day/);
  assert.match(said.join('\n'), /why: «for <b>Marta<\/b>»/, 'a terminal shows text as it was written, and a page gets it escaped');

  assert.equal((await x.call(`POST /v1/owner/approvals/${asked.id}/approve`)).status, 403, 'a program can\'t say yes to itself');
  assert.equal((await x.owner(`POST /v1/owner/approvals/${asked.id}/approve`, { addRule: true })).status, 200);
  assert.equal((await x.owner(`POST /v1/owner/approvals/${asked.id}/approve`)).status, 409);
  await x.goesTo(asked.id, 'delivered');
  assert.deepEqual(spent(x), [1, 1]);
  const { allowed } = await x.does('GET /v1/harness/about');
  assert.deepEqual([allowed.length, allowed[0].seller, allowed[0].maxTotal, allowed[0].leftToday], [1, x.SELLER, '2.00000000', '0.95000000']);
  const [{ id: _, ...rule }] = createBuyLists({ dir: x.dir }).get(x.harness.id);
  assert.deepEqual(rule, { ...only, dataset: null });

  // The rule's sum for the day is used up by the first: the second waits, and a no ends it.
  const second = await x.does('POST /v1/harness/purchases', x.wish('b'));
  assert.deepEqual([second.state, second.reason], ['pending_approval', 'daily_cap']);
  assert.equal((await x.owner(`POST /v1/owner/approvals/${second.id}/deny`)).status, 200);
  assert.deepEqual([(await x.get(second.id)).state, (await x.get(second.id)).reason], ['refused', 'owner_denied']);
  assert.equal((await x.buy('b')).data.state, 'refused', 'a key that was refused stays refused');
  assert.deepEqual(spent(x), [1, 1]);
});

test('what can\'t be bought is refused before anything is ordered, and says why', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const is = async (key, more) => { const { data } = await x.buy(key, more); return [data?.state, data?.reason]; };
  assert.deepEqual(await is('dear', { maxTotal: '1' }), ['refused', 'over_max_total']);
  assert.deepEqual(await is('exact', { maxTotal: '1.05', seller: 'i5pdDMoVL1GMBi4sr8uWUJGVf5vLjD1s4t' }), ['refused', 'seller_mismatch']);
  x.listing = { hireable: false, hireBlockedReason: 'OFFLINE' };
  assert.deepEqual(await is('off'), ['refused', 'seller_unavailable']);
  x.listing = { acceptedCurrencies: [], price: 1, currency: 'EURtest' };
  assert.deepEqual(await is('euro'), ['refused', 'currency_not_taken']);
  x.listing = { serviceType: 'gpu-rental' };
  assert.deepEqual(await is('gpu'), ['refused', 'kind_not_available']);
  x.listing = {};
  x.rules([{ effect: 'deny', kind: 'any', seller: x.SELLER }, once]);
  assert.deepEqual(await is('no'), ['refused', 'deny_rule']);
  x.rules([{ effect: 'allow', kind: 'agent', modes: ['once'], maxTotal: '1.5', dailyCap: '5' }]);
  assert.deepEqual(await is('more'), ['pending_approval', 'total'], 'the rule is about the most that it may cost, not about the price now');
  for (const [body, why] of [[{ maxTotal: undefined }, 'no limit'], [{ maxTotal: 2 }, 'a number'], [{ text: '' }, 'no text'], [{ kind: 'model' }, 'a kind that isn\'t bought so'], [{ readableBy: 'x' }, 'readable by somebody else'], [{ idempotencyKey: 'a b' }, 'a key with a space']]) {
    const { status, code } = await x.call('POST /v1/harness/purchases', { ...x.wish('bad'), ...body });
    assert.deepEqual([status, code], [400, 'bad_request'], why);
  }
  assert.deepEqual(spent(x), [0, 0]);
});

test('a price that rose after the yes asks the owner again; one that a rule allows is bought at the new price', async (t) => {
  const x = await createDoorScene(t, { rules: [] });
  await x.open();
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  x.asksPrice(1.5);
  await x.owner(`POST /v1/owner/approvals/${id}/approve`);
  await x.until(async () => (await x.get(id)).reason === 'price_changed', () => 'it was bought');
  const [e] = (await x.owner('GET /v1/owner/approvals')).data;
  assert.deepEqual([e.price.total, e.before.total, e.queueReason], ['1.57500000', '1.05000000', 'price_changed']);
  assert.deepEqual(spent(x), [0, 0]);
  const today = (await x.owner('GET /v1/owner/approvals')).data[0].spend.today;
  assert.equal(today, '0', 'the first yes isn\'t counted any more');
  await x.owner(`POST /v1/owner/approvals/${id}/approve`);
  assert.equal((await x.goesTo(id, 'delivered')).spent, '1.57500000');
});

test('a new token between two equal requests: one purchase, one hire, one payment. A revoked program buys nothing more', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const first = await x.does('POST /v1/harness/purchases', x.wish('a'));
  x.token = (await x.registry.rotateToken(x.harness.id)).token;
  assert.equal((await x.does('POST /v1/harness/purchases', x.wish('a'))).id, first.id);
  await x.goesTo(first.id, 'delivered');
  assert.deepEqual(spent(x), [1, 1]);

  x.rules([]);
  const waits = await x.does('POST /v1/harness/purchases', x.wish('b'));
  x.registry.revoke(x.harness.id);
  assert.equal((await x.call('GET /v1/harness/about')).status, 401);
  const { status, code, body } = await x.owner(`POST /v1/owner/approvals/${waits.id}/approve`);
  assert.deepEqual([status, code, body.cause], [409, 'wrong_state', 'harness_revoked']);
  assert.deepEqual(spent(x), [1, 1]);
});

test('Junction41 is away: nothing is kept, and the same key buys it later. A purchase that nobody can read any more buys nothing new', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  x.front = ({ at }) => (at.startsWith('GET /v1/services/') ? { status: 503, code: 'DOWN' } : undefined);
  const away = await x.buy('a');
  assert.deepEqual([away.status, away.code, away.body.retryAfter > 0, away.headers.get('retry-after') !== null], [503, 'junction41_away', true, true]);
  assert.deepEqual(await x.does('GET /v1/harness/purchases'), []);
  x.front = null;
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  await x.goesTo(id, 'delivered');
  await x.shut();
  const file = require('node:path').join(x.dir, 'purchases', `${id}.json`);
  require('node:fs').writeFileSync(file, '{"v":1,');
  await x.open();
  const damaged = await x.buy('a');
  assert.deepEqual([damaged.status, damaged.code], [500, 'purchase_unreadable']);
  assert.equal((await x.call(`GET /v1/harness/purchases/${id}`)).status, 404);
  assert.deepEqual((await x.owner('GET /v1/owner/purchases')).body.unreadable, [file]);
  assert.deepEqual(spent(x), [1, 1]);
});

test('taken back before it is paid, it is over, and the rule has its sum for the day again', async (t) => {
  const x = await createDoorScene(t, { rules: allow({ dailyCap: '1.05', maxTotal: '2' }), takesOrders: false });
  await x.open();
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  await x.until(async () => (await x.get(id)).jobId, () => 'it was never ordered');
  assert.equal((await x.does('POST /v1/harness/purchases', x.wish('b'))).reason, 'daily_cap');
  const gone = await x.does(`POST /v1/harness/purchases/${id}/cancel`);
  assert.deepEqual([gone.state, gone.reason, x.job(gone.jobId).status], ['ended', 'cancelled', 'cancelled']);
  assert.equal((await x.does('GET /v1/harness/about')).allowed[0].leftToday, '1.05000000');
  assert.deepEqual(x.broadcasts, []);
});

test('the owner\'s command, the terminal and the web page show what is bought, and raise what it may cost', async (t) => {
  const { runPurchasesCommand } = require('../src/door/command');
  const x = await createDoorScene(t, { rules: [], takesOrders: false });
  x.listing = { warning: [{ kind: 'refund_open', text: 'This seller owes a refund.' }] };
  await x.open();
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  const run = async (command, action, args = [], o = {}) => {
    const out = [];
    const is = await command(action, args, o, { log: (l) => out.push(l) }, { port: x.at.port, token: x.at.token });
    return { is, text: out.join('\n') };
  };
  const { text } = await run(runApprovalsCommand, 'list');
  for (const words of ['1.00000000 + fee 0.05000000 = 1.05000000 VRSCTEST, at most 2.00000000', '[!] Warning: This seller owes a refund.', 'who can read it: No server of Junction41 can read this hire.', 'Translate this']) assert.ok(text.includes(words), `${words}\n${text}`);
  const { data: approvals } = await x.owner('GET /v1/owner/approvals');
  assert.match(require('../src/tui/owner-screens').renderApprovals({ approvals }), /brain wants to buy work from/);
  const web = require('../src/web/app.js').renderApprovals(approvals);
  assert.match(JSON.stringify(web), /at most 2\.00000000 with everything that comes on top/);

  await run(runApprovalsCommand, 'approve', [id]);
  assert.match((await run(runPurchasesCommand, 'list')).text, new RegExp(`${id}  brain  work from .* ordered`));
  const { is } = await run(runPurchasesCommand, 'raise', [id], { maxTotal: '4', json: true });
  assert.equal(is.maxTotal, '4.00000000');
  await assert.rejects(run(runPurchasesCommand, 'raise', [id], { maxTotal: '3' }), /already/);
  await assert.rejects(run(runPurchasesCommand, 'show', ['pur_1']), /Name the purchase/);
  await x.until(async () => (await x.get(id)).jobId, () => 'it was never ordered');
  assert.match((await run(runPurchasesCommand, 'cancel', [id])).text, /over, owner_cancelled/);
  assert.match((await run(runPurchasesCommand, 'list')).text, /No purchase is open/);
});

test('what is noted about a seller stands in every answer as it is now, for the program and for the owner', async (t) => {
  const { runPurchasesCommand } = require('../src/door/command');
  const x = await createDoorScene(t, { rules: [], takesOrders: false });
  x.listing = { warning: [{ kind: 'refund_open', text: 'It owes a refund.' }] };
  const now = [{ kind: 'made_up', text: 'Junction41 stopped this account.' }];
  const asked = [];
  x.front = ({ at, url }) => { if (at !== 'GET /v1/warnings') return undefined; asked.push(url.searchParams.get('accounts')); return { status: 200, data: [{ account: x.SELLER, warning: now }] }; };
  await x.open();
  const p = await x.does('POST /v1/harness/purchases', x.wish('a'));
  assert.equal(p.state, 'pending_approval', 'it stops nothing');
  const { data: list } = await x.call('GET /v1/harness/purchases');
  const { data: [mine] } = await x.owner('GET /v1/owner/purchases');
  assert.deepEqual([p.warning, list[0].warning, mine.warning, (await x.get(p.id)).warning], [now, now, now, now]);
  const out = [];
  await runPurchasesCommand('list', [], {}, { log: (l) => out.push(l) }, { port: x.at.port, token: x.at.token });
  await runApprovalsCommand('list', [], {}, { log: (l) => out.push(l) }, { port: x.at.port, token: x.at.token, warnings: { of: async (all) => new Map(all.map((a) => [a, now])) } });
  assert.equal(out.join('\n').split('[!] Warning: Junction41 stopped this account.').length, 3, out.join('\n'));
  const at = `/v1/owner/warnings?accounts=${x.SELLER}`;
  assert.deepEqual((await x.owner(`GET ${at}`)).data, [{ account: x.SELLER, warning: now }]);
  assert.deepEqual((await x.call(`GET ${at}`)).status, 403);
  assert.deepEqual(asked, [x.SELLER], 'one question for all of it');
});

test('a price says the same about a seller as the purchase, also where the listing says nothing of it, or something else', async (t) => {
  const x = await createDoorScene(t, { rules: [], takesOrders: false });
  const now = [{ kind: 'made_up', text: 'Junction41 stopped this account.' }];
  const answers = (noted) => ({ at }) => (at === 'GET /v1/warnings' ? { status: 200, data: noted } : undefined);
  x.front = answers([]);
  await x.open();
  const said = async (n) => {
    const price = await x.does('POST /v1/harness/purchases/price', x.wish(`p${n}`));
    const p = await x.does('POST /v1/harness/purchases', x.wish(`o${n}`));
    return [price, p].map(({ warning, warningUnknown }) => [warning, warningUnknown]);
  };
  assert.deepEqual(await said(1), [[null, undefined], [null, undefined]], 'Junction41 was asked, and nothing is noted');
  x.listing = { warning: [{ kind: 'refund_open', text: 'It owes a refund.' }] };
  assert.deepEqual(await said(2), [[null, undefined], [null, undefined]], 'it has gone since the listing was read');
  const y = await createDoorScene(t, { rules: [], takesOrders: false });
  y.front = answers([{ account: y.SELLER, warning: now }]);
  await y.open();
  assert.deepEqual((await y.does('POST /v1/harness/purchases/price', y.wish('a'))).warning, now);
});

test('where Junction41 doesn\'t say whether anything is noted about a seller, the program and the owner read just that, and it stops nothing', async (t) => {
  const x = await createDoorScene(t, { rules: [], takesOrders: false });
  x.front = ({ at }) => (at === 'GET /v1/warnings' ? { status: 500, data: null } : undefined);
  await x.open();
  const price = await x.does('POST /v1/harness/purchases/price', x.wish('a'));
  assert.deepEqual([price.needsYes, price.warning, price.warningUnknown, price.terms.warningUnknown], [true, null, true, undefined]);
  const p = await x.does('POST /v1/harness/purchases', x.wish('a'));
  const { data: list } = await x.call('GET /v1/harness/purchases');
  const [waits] = (await x.owner('GET /v1/owner/approvals')).data;
  for (const is of [p, list[0], waits]) assert.deepEqual([is.state, is.warning, is.warningUnknown], ['pending_approval', null, true]);
  const out = [];
  const lists = (warnings) => { out.length = 0; return runApprovalsCommand('list', [], {}, { log: (l) => out.push(l) }, { port: x.at.port, token: x.at.token, warnings }); };
  await lists({ of: async (all) => new Map(all.map((a) => [a, undefined])) });
  assert.equal(out.join('\n').split(NOT_SAID).length, 2, out.join('\n'));
  await lists({ of: async (all) => new Map(all.map((a) => [a, null])) });
  assert.doesNotMatch(out.join('\n'), /didn't say|Warning/);
});

test('once the order may be out, another price at Junction41 changes nothing: the hire that was ordered is the one that is paid', async (t) => {
  const x = await createDoorScene(t);
  await x.open({ kill: '/v1/jobs after' });
  const { id } = (await x.buy('a').catch(() => null))?.data ?? {};
  await x.until(() => x.dead, () => 'it was never ordered');
  x.listing = { price: 1.5 };
  await x.open();
  const p = await x.goesTo(id ?? (await x.does('POST /v1/harness/purchases', x.wish('a'))).id, 'delivered', 'pending_approval', 'refused', 'needs_owner');
  assert.deepEqual([p.state, p.spent, ...spent(x)], ['delivered', '1.05000000', 1, 1]);
});

test('taken back while its payment is on its way: the money is out, so it goes on as bought', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  let isAway = true;
  x.front = ({ at }) => (isAway && at.endsWith('/payment-combined') ? { status: 503, code: 'DOWN' } : undefined);
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  await x.until(async () => x.broadcasts.length === 1 && (await x.get(id)).state === 'paying', () => 'it was never paid');
  const p = await x.does(`POST /v1/harness/purchases/${id}/cancel`);
  assert.equal(p.state, 'paying');
  assert.equal(x.job(p.jobId).status, 'accepted', 'the hire wasn\'t cancelled');
  isAway = false;
  await x.shut();
  await x.open(); // a start looks at each open one at once
  assert.equal((await x.goesTo(id, 'delivered')).spent, '1.05000000');
  assert.deepEqual(spent(x), [1, 1]);
});
