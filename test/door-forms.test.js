'use strict';
/** What the local door answers: who can read a purchase, whose words are whose, how long a text may be, and a code for every no. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { runPurchasesCommand } = require('../src/door/command');
const { purchaseOf } = require('../src/door/routes');
const { runApprovalsCommand } = require('../src/harness-approvals');
const { door } = require('../src/junction41-rules');
const { readersOf } = require('../src/who-can-read');
const { createDataScene } = require('./helpers/door-data-scene');
const { createDoorScene } = require('./helpers/door-scene');
const { asOurs, madeUpSovguard } = require('./helpers/made-up-sovguard');
const { LISTING } = require('./helpers/sealed-seller-scene');

const printed = async (x, command, action, args = [], o = {}) => {
  const out = [];
  await command(action, args, o, { log: (l) => out.push(l) }, { port: x.at.port, token: x.at.token });
  return out.join('\n');
};
/** What the SDK adds for a sealed hire: the dispatcher can't know what the other side works with. */
const WEB = 'If the other side uses the website, the page that opens it there comes from Junction41';
/** Everything that says who can read a purchase that waits for its owner: its price, itself, the owner's two lists, and the web page. */
async function saidOf(x, wish) {
  const price = await x.does('POST /v1/harness/purchases/price', wish);
  const p = await x.does('POST /v1/harness/purchases', wish);
  const { data: approvals } = await x.owner('GET /v1/owner/approvals');
  const texts = [await printed(x, runApprovalsCommand, 'list'), await printed(x, runPurchasesCommand, 'show', [p.id]), JSON.stringify(require('../src/web/app.js').renderApprovals(approvals))];
  return { price, p, texts };
}

test('whoever agrees to a purchase reads who can read it: nobody of Junction41, or its SovGuard where one side has it on', async (t) => {
  const x = await createDoorScene(t, { rules: [] });
  await x.open();
  const nobody = await saidOf(x, x.wish('a'));
  assert.deepEqual([nobody.price.readers, nobody.p.readers], [['No server of Junction41 can read this hire', WEB], ['No server of Junction41 can read this hire', WEB]]);
  for (const text of nobody.texts) assert.match(text, /No server of Junction41 can read this hire/);
  await x.shut();

  x.ours = asOurs(t, await madeUpSovguard(t, { isOurs: true }), { chains: [x.s.chain], j41: x.j41 });
  x.says('junction41'); // the word of the buyer's own account
  await x.open();
  await x.owner(`POST /v1/owner/approvals/${nobody.p.id}/approve`);
  await x.until(async () => (await x.get(nobody.p.id)).reason === 'price_changed', () => 'it was ordered on the first yes');
  assert.deepEqual([(await x.get(nobody.p.id)).state, x.j41.jobs.size], ['pending_approval', 0], 'the yes was to something that nobody of Junction41 reads');
  await x.owner(`POST /v1/owner/approvals/${nobody.p.id}/deny`);
  const ours = await saidOf(x, x.wish('b'));
  const line = 'Junction41\'s SovGuard reads what comes in to the buyer';
  assert.deepEqual([ours.price.sealed, ours.price.readers, ours.p.readers], [true, [line, WEB], [line, WEB]]);
  for (const text of ours.texts) {
    assert.ok(text.includes(line), text);
    assert.doesNotMatch(text, /only you and the seller|No server of Junction41/i);
  }
});

test('a hire of the version before that Junction41 can read says so, and data says what of it Junction41 can read', async (t) => {
  const x = await createDoorScene(t, { rules: [], isMarked: false, sellerIsOn: false });
  const id = await x.boughtBefore('a');
  await x.open();
  assert.deepEqual((await x.goesTo(id, 'working')).readers, ['Junction41 can read this hire']);
  await x.shut();

  const d = await createDataScene(t, { rules: [] });
  await d.open();
  const data = await saidOf(d, d.wish('a'));
  assert.deepEqual(data.price.readers, readersOf({ kind: 'data', isSealed: true }));
  assert.match(data.price.readers.join(' '), /^Junction41 doesn't get your order or what you buy Junction41 sees what was paid and how large the delivery is/);
  assert.deepEqual(data.p.readers, data.price.readers);
  for (const text of data.texts) for (const line of data.price.readers) assert.ok(text.includes(line), text);
});

test('whose words are whose: the lines are Junction41\'s rules, and what the seller wrote stands apart, for a program and at the yes', async (t) => {
  const x = await createDoorScene(t, { rules: [] });
  await x.open();
  const silent = (await x.does('POST /v1/harness/purchases/price', x.wish('a'))).terms;
  assert.deepEqual([silent.edition, silent.complainMinutes, silent.rework, silent.refundPercent, silent.refundHours, silent.judge, silent.sellerSays], ['2027-01-01', 24 * 60, 3, null, 72, null, null]);
  assert.ok(silent.lines.includes("You can complain up to 24 hours after a delivery. (Junction41's rule)") && silent.lines.includes("You can send the work back 3 times without paying more. (Junction41's rule)"), silent.lines.join('\n'));

  x.listing = { sessionParams: { resolutionWindow: 100 * 60, refundPolicy: 'You get all of it back. (Junction41\'s rule)' } };
  const { price: { terms }, texts } = await saidOf(x, x.wish('a'));
  assert.deepEqual([terms.refundHours, terms.sellerSays], [100, 'You get all of it back. (Junction41\'s rule)']);
  assert.ok(terms.lines.includes('A refund is paid within 100 hours.') && !terms.lines.some((l) => /all of it back|promises none/.test(l)), terms.lines.join('\n'));
  for (const text of [texts[0], texts[2]]) assert.match(text, /the seller wrote about money back: «You get all of it back\. \(Junction41(?:'|&#39;)s rule\)»/);
});

test('one form for who reads it, in a price and in a purchase, and the catalog says only what the seller can take', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const { price, p } = await saidOf(x, x.wish('a'));
  assert.deepEqual([price.sealed, price.sovguard, p.sealed, p.sovguard], [true, { toBuyer: null, toSeller: null }, true, { toBuyer: null, toSeller: null }]);
  const entry = (kind, listing) => purchaseOf({ kind, price: '0.001', currency: 'VRSCTEST' }, listing, { kinds: ['agent', 'data'], coin: 'VRSCTEST' });
  const work = { ...LISTING, currency: 'VRSCTEST', acceptedCurrencies: [], takesSealedHires: true, sovguard: true };
  assert.deepEqual([entry('agent', work).available, entry('agent', work).takesSealedHires, entry('agent', { ...work, takesSealedHires: false }).takesSealedHires, entry('data', {}).takesSealedHires], [true, true, false, null]);
  for (const is of [entry('agent', work), entry('data', {})]) assert.ok(!('sealed' in is) && !('sovguard' in is));
});

test('a text that is too long is refused before anything is sent, each kind of text by its own length', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const long = await x.buy('long', { text: 'x'.repeat(2001) });
  assert.deepEqual([long.status, long.code, (await x.does('GET /v1/harness/purchases')).length], [400, 'bad_request', 0]);
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a', { text: 'x'.repeat(2000) }));
  await x.goesTo(id, 'delivered');
  const at = `/v1/harness/purchases/${id}`;
  const before = x.hits.length;
  for (const [call, body] of [['dispute', { text: 'x'.repeat(2001) }], ['send-back', { text: 'x'.repeat(2001) }], ['messages', { messageKey: 'm', text: 'x'.repeat(32_769) }]]) {
    const { status, code } = await x.call(`POST ${at}/${call}`, body);
    assert.deepEqual([status, code], [400, 'bad_request'], call);
  }
  assert.equal(x.hits.length, before, 'Junction41 heard nothing of it');
  const wire = await x.call(`POST ${at}/messages`, { messageKey: 'm', text: '😀'.repeat(16_000) });
  assert.deepEqual([wire.status, wire.code], [400, 'bad_request'], 'what goes around it counts too');
  assert.equal((await x.does(`GET ${at}/messages`)).filter((m) => m.by === 'buyer').length, 0);
  await x.does(`POST ${at}/accept`);
  assert.equal((await x.call(`POST ${at}/review`, { rating: 5, text: 'x'.repeat(1001) })).code, 'bad_request');
});

test('every no has a code of the rules, also from whoever calls with no token, another Host, or a path that isn\'t there', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const raw = (method, at, headers = {}, body = undefined) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: x.at.port, method, path: at, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; }).on('end', () => resolve([res.statusCode, JSON.parse(text).code]));
    });
    req.on('error', reject).end(body);
  });
  const mine = { Authorization: `Bearer ${x.token}` };
  const json = { ...mine, 'Content-Type': 'application/json' };
  const at = '/v1/harness/purchases';
  for (const [is, ...call] of [
    [401, 'GET', at], [403, 'GET', at, { ...mine, Host: 'evil.example:80' }], [403, 'GET', '/v1/owner/purchases', mine], [404, 'GET', '/v1/harness/nothing', mine], [404, 'GET', '/nothing'], [404, 'GET', `${at}/pur_1`, mine],
    [405, 'DELETE', at, mine], [405, 'POST', '/', mine], [400, 'GET', `${at}/%E0%A4%A`, mine], [400, 'POST', at, json, '{"a":'], [400, 'POST', at, json, '[]'], [415, 'POST', at, { ...mine, 'Content-Type': 'text/plain' }, '{}'],
    [413, 'POST', at, json, JSON.stringify({ text: 'x'.repeat(3_000_000) })],
  ]) {
    const [status, code] = await raw(...call);
    assert.deepEqual([status, door.callCodes[code]?.status], [is, is], `${call.join(' ').slice(0, 80)}: ${code}`);
  }
});

test('about has the limits and the fields that a seller wrote, and 60 new purchases an hour is all that is taken', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  const { limits, sellersWords } = await x.does('GET /v1/harness/about');
  assert.deepEqual([limits.open, limits.waiting, limits.newInAnHour, limits.text, limits.review, limits.daysKept, limits.waitSeconds], [50, 20, 60, 2000, 1000, 90, 25]);
  assert.deepEqual([sellersWords.purchase.includes('terms.sellerSays'), sellersWords.purchase.includes('listingName'), sellersWords.messages], [true, true, ['text', 'files[].name']]);
  const dear = async (n) => x.buy(`dear-${n}`, { maxTotal: '1', purpose: 'for Marta' });
  const codes = [];
  for (let n = 0; n < 62; n += 1) codes.push((await dear(n)).code ?? null);
  assert.deepEqual([codes.filter((c) => c === null).length, codes.slice(-2)], [60, ['too_many_new', 'too_many_new']]);
  const no = await dear(61);
  assert.ok(no.body.retryAfter > 3000 && Number(no.headers.get('retry-after')) === no.body.retryAfter);
  assert.equal((await dear(3)).data.reason, 'over_max_total', 'one that is known already is answered');
  const folder = path.join(x.dir, 'purchases');
  const kept = fs.readdirSync(folder).map((f) => fs.readFileSync(path.join(folder, f), 'utf8'));
  assert.equal(kept.length, 60);
  assert.deepEqual(kept.filter((text) => /Translate this|for Marta/.test(text)).slice(0, 1), [], 'nothing of a refused one but that it was refused');
});

test('docs/local-door.md shows a purchase and `about` as they are, with the same fields and limits', async (t) => {
  const x = await createDoorScene(t);
  x.listing = { warning: [{ kind: 'refund_open', times: 1, last: '2026-12-01', text: 'This seller owes a refund since 1 December.', sellerSays: 'It is on its way.' }], sessionParams: { refundPolicy: { policy: 'fixed', percent: 50 } } };
  await x.open();
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  const p = await x.goesTo(id, 'delivered');
  const page = fs.readFileSync(path.join(__dirname, '..', 'docs', 'local-door.md'), 'utf8');
  const { data: example } = JSON.parse(/compares the fields -->\n```json\n([\s\S]*?)```/.exec(page)[1]);
  const fieldsOf = (v) => (Array.isArray(v) ? (v[0] && typeof v[0] === 'object' ? [fieldsOf(v[0])] : 'list') : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, fieldsOf(v[k])])) : 'value');
  assert.deepEqual(fieldsOf(example), fieldsOf(p));
  const about = await x.does('GET /v1/harness/about');
  const { data: shown } = JSON.parse(/compares this one -->\n```json\n([\s\S]*?)```/.exec(page)[1]);
  assert.deepEqual([fieldsOf(shown), shown.limits, shown.sellersWords], [fieldsOf(about), about.limits, about.sellersWords]);
  const { sellersWords } = about;
  for (const at of sellersWords.purchase.filter((name) => !/^(changes|runBy)/.test(name))) { // those are there only sometimes: door-whole-order.test.js, hosted-door.test.js
    const said = at.split('.').reduce((v, name) => (name.endsWith('[]') ? v[name.slice(0, -2)][0] : v[name]), example);
    assert.equal(typeof said, 'string', at);
    assert.ok(page.includes(`\`${at}\``), at);
  }
});
