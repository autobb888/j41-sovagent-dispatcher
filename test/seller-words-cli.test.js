'use strict';
/** `warnings`, `settled`, `brand` and `wanted` through the real program (test/fixtures/write-driver.js): what is asked, what goes out, how it ends. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isWritten } = require('../src/key-names');
const { homeOf, runWrites } = require('./helpers/write-run');
const { ME } = require('./helpers/write-scenes');

const BUYER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const JOB = '0b6f1c1e-52b1-4c0e-9c3e-5a1b2c3d4e5f';
const WARNING = { id: 'w-1', kind: 'not_delivered', jobId: JOB, orderCode: null, notedAt: '2026-12-20T10:00:00.000Z', what: 'The buyer paid and no work was delivered.', goesWhen: 'It goes when you pay back 50% of the price.', payBack: 5, sellerSays: null };
const CARD = { id: 'card-1', topic: 'Rain by hour', country: 'NL', place: null, placeHidden: false, columns: [{ name: 'mm', type: 'number' }], freshDays: null, maxPrice: '0.01', rows: 500, currency: 'VRSCTEST', asked: 2, askedBought: 0, answers: 0, postedOn: '2026-12-01', endsOn: '2027-02-01', state: 'open', offers: [], you: { ask: true, answers: [] } };

function worldOf(t) {
  const home = homeOf(t);
  const ASKED = path.join(home, 'asked');
  const go = async (answers, ...args) => {
    fs.writeFileSync(ASKED, '');
    const r = await runWrites(home, args, { env: { ANSWERS: JSON.stringify(answers), ASKED } });
    return { ...r, asked: fs.readFileSync(ASKED, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
  };
  return Object.assign(go, { dir: path.join(home, '.j41', 'dispatcher') });
}

/** The one object on the way out. */
const objectIn = (said) => JSON.parse(said.slice(said.indexOf('{'), said.lastIndexOf('}') + 1));

test('warnings: the list, a sentence after it was said who reads it, and money only after a yes', async (t) => {
  const go = worldOf(t);
  const stand = { request: { 'GET /v1/me/warnings': { data: [WARNING] }, 'PUT /v1/me/warnings/w-1': { data: { ...WARNING, sellerSays: 'The power went out.' } } }, getJob: { id: JOB, buyerVerusId: BUYER, sellerVerusId: ME, amount: 10, currency: 'VRSCTEST' }, resolveNames: {} };
  const list = await go(stand, 'warnings', 'a');
  assert.deepEqual([list.code, list.asked], [0, [['request', 'GET', '/v1/me/warnings']]], list.said);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(go.dir, 'warnings-seen.json'), 'utf8')), { [ME]: ['w-1'] }, 'so that `answer` and `pay` ask this one alone');
  assert.match(list.said, /1 warning about a\.[^]*Pay back 5 VRSCTEST: j41-dispatcher warnings pay w-1 --agent a/);
  assert.deepEqual(JSON.parse((await go(stand, 'warnings', 'a', '--json')).said).warnings, [WARNING]);

  const says = await go(stand, 'warnings', 'answer', 'w-1', 'The power went out.');
  assert.deepEqual([says.code, says.asked.at(-1)], [0, ['request', 'PUT', '/v1/me/warnings/w-1', { says: 'The power went out.' }]], says.said);
  assert.match(says.said, /Who reads it: Everybody can read this[^]*buyers now read: "The power went out\."/);
  const long = await go(stand, 'warnings', 'answer', 'w-1', 'a'.repeat(281));
  assert.deepEqual([long.code, long.asked], [1, []]);

  const nobody = await go(stand, 'warnings', 'pay', 'w-1');
  assert.equal(nobody.code, 1, nobody.said);
  assert.match(nobody.said, new RegExp(`Pay back: {2}5 VRSCTEST of 10, from a\\n {2}To: +${BUYER}[^]*Nobody answered, so nothing was sent`));
  assert.deepEqual(nobody.sent, []);
  for (const args of [['warnings', 'answer', 'w-1'], ['warnings', 'pay'], ['warnings', 'a', 'w-1']]) {
    const wrong = await go(stand, ...args);
    assert.deepEqual([wrong.code, wrong.asked], [1, []]);
    assert.match(wrong.said, /Usage: warnings <sovagent>/);
  }
});

test('settled: one call after a yes, one object for a program', async (t) => {
  const go = worldOf(t);
  const stand = { request: { [`POST /v1/jobs/${JOB}/settled`]: { data: { jobId: JOB, settledAt: '2026-12-26T00:00:00.000Z' } } } };
  const nobody = await go(stand, 'settled', 'a', JOB);
  assert.deepEqual([nobody.code, nobody.asked], [1, []], nobody.said);
  const { ok, code, jobId, settledAt } = objectIn((await go(stand, 'settled', 'a', JOB, '--yes', '--json')).said);
  assert.deepEqual([ok, code, jobId, settledAt], [true, 'SETTLED', JOB, '2026-12-26T00:00:00.000Z']);
});

test('brand: what an account belongs to can be read, and nothing is written while the names of the keys aren\'t on the chain', async (t) => {
  const go = worldOf(t);
  const stand = { myBrandLinks: { data: { brand: { id: BUYER, name: 'big@', state: 'counting', since: '2026-12-01T00:00:00Z', firstBlock: 9, endsAtBlock: null, waitsFor: null, countsFromBlock: 39 }, members: [], offersToYou: [], offersByYou: [] }, nextCursor: null } };
  const links = await go(stand, 'brand', 'links', 'a');
  assert.deepEqual([links.code, links.sent], [0, []], links.said);
  assert.match(links.said, /Belongs to: big@ \(iC6b/);
  const leave = await go(stand, 'brand', 'leave', 'a', '--yes');
  if (isWritten('brand.link')) assert.deepEqual([leave.code, leave.sent.length], [0, 1], leave.said);
  else {
    assert.deepEqual([leave.code, leave.sent], [1, []], leave.said);
    assert.match(leave.said, /doesn't take links between accounts yet[^]*Nothing was signed or written/);
  }
  assert.match((await go(stand, 'brand', 'burn', 'a')).said, /Usage: brand show/);
});

test('wanted: a card goes up after a yes, and a program gets the card', async (t) => {
  const go = worldOf(t);
  const post = ['wanted', 'post', 'a', '--topic', 'Rain by hour', '--country', 'NL', '--column', 'mm:number', '--rows', '500', '--max-price', '0.01'];
  const nobody = await go({ postWanted: CARD }, ...post);
  assert.deepEqual([nobody.code, nobody.asked], [1, []], nobody.said);
  assert.match(nobody.said, /Who reads it: Everybody can read this card/);
  const up = objectIn((await go({ postWanted: CARD }, ...post, '--yes', '--json')).said);
  assert.deepEqual([up.ok, up.card.id], [true, 'card-1']);
  const too = await go({ meTooWanted: CARD }, 'wanted', 'me-too', 'a', 'card-1');
  assert.deepEqual([too.code, too.asked], [0, [['meTooWanted', 'card-1']]], too.said);
  assert.match(too.said, /You ask on this card\./);
  assert.match((await go({}, 'wanted', 'answer', 'a', 'card-1')).said, /Usage: wanted list/);
});
