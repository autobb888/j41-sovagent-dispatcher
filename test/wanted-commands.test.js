'use strict';
/** `wanted`: a card for data that nobody sells yet (src/wanted-commands.js). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { cardOf, fits, runWanted } = require('../src/wanted-commands');

const CARD = {
  id: 'card-1', topic: 'Rain\u001b[31m by hour', country: 'NL', place: 'Tilburg', placeHidden: false, columns: [{ name: 'mm', type: 'number' }], freshDays: 30, maxPrice: '0.01', rows: 500,
  currency: 'VRSCTEST', asked: 7, askedBought: 5, answers: 1, postedOn: '2026-12-01', endsOn: '2027-02-01', state: 'open',
};
const PAGE = { ...CARD, offers: [{ fit: { columns: 0, missing: ['mm'], price: 'higher', age: 'fits', date: null, rows: 'fits', points: 3 }, dataset: { datasetId: 'rain', title: 'Rain \u0007data', seller: 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i', sellerName: 'rain@', pricing: { amount: '0.02', currency: 'VRSCTEST' }, wholePrice: null } }], you: null };
const typed = { topic: 'Rain by hour', country: 'NL', column: ['mm:number', 'station'], maxPrice: '0.01', rows: '500' };

async function run(action, words = [], options = {}, answer = true, noted = []) {
  const r = { said: [], asked: [], got: [], wrong: null };
  const client = new Proxy({}, { get: (_, name) => async (...a) => { if (name === 'getWarnings') return noted; r.got.push([name, ...a]); return ['listWanted', 'myWanted'].includes(name) ? { data: [{ ...CARD, ...(name === 'myWanted' && { you: { ask: true, answers: [] } }) }], nextCursor: 'more' } : PAGE; } });
  r.gave = await runWanted({ action, words, options, client, coin: 'VRSCTEST', say: (l) => r.said.push(l), readFile: () => JSON.stringify({ topic: 'x' }), confirm: async (q) => { r.asked.push(q); return answer; } }).catch((e) => { r.wrong = e; });
  r.text = r.said.join('\n');
  return r;
}

test('a card is read before it goes up: what it says, who can read it, and that its place stays hidden', async () => {
  const r = await run('post', [], { ...typed, place: 'Tilburg' });
  assert.deepEqual(r.got, [['postWanted', { topic: 'Rain by hour', country: 'NL', place: 'Tilburg', placeFrom5: true, columns: [{ name: 'mm', type: 'number' }, { name: 'station', type: 'string' }], freshDays: null, maxPrice: '0.01', rows: 500 }]]);
  assert.match(r.text, /Who reads it: Everybody can read this card/);
  assert.match(r.text, /stays hidden until 5 people ask/);
  assert.match(r.text, /Others see the card from the next full hour\./, 'else a seller who is told of it right away finds nothing');
  assert.ok(r.text.indexOf('Who reads it') < r.text.indexOf('card-1'));
  assert.equal(cardOf({ ...typed, place: 'Tilburg', showPlace: true }).placeFrom5, false);
  const no = await run('post', [], typed, false);
  assert.deepEqual([no.got, no.wrong.code], [[], 'CANCELLED']);
});

test('a card that is wrong never leaves, and the field is named', async () => {
  for (const [options, field] of [[{ ...typed, country: 'Narnia' }, 'country'], [{ ...typed, rows: 'many' }, 'rows'], [{ ...typed, column: ['mm:rain'] }, 'columns'], [{ file: 'card.json' }, 'country']]) {
    const r = await run('post', [], options);
    assert.deepEqual([r.got, r.asked, r.wrong.code], [[], [], 'WANTED_CARD']);
    assert.match(r.wrong.message, new RegExp(field));
  }
});

test('who answered a card has the mark, or it is said that it isn\'t known', async () => {
  const [{ dataset }] = PAGE.offers;
  const warning = [{ kind: 'stopped', times: 1, last: '2026-12-20', text: 'Stopped by Junction41.' }];
  const marked = await run('show', ['card-1'], {}, true, [{ account: dataset.seller, warning }]);
  assert.match(marked.text, /for a row\n {4}\[!\] Warning: Stopped by Junction41\.\n {4}Doesn't fit in/);
  assert.deepEqual(marked.gave.offers[0].dataset, { ...dataset, warning }, 'a program gets it too');
  assert.doesNotMatch((await run('show', ['card-1'])).text, /Warning|didn't say/);
  const unknown = await run('answer', ['card-1', 'rain'], {}, true, null);
  assert.match(unknown.text, /Junction41 didn't say whether anything is noted about this seller/);
  assert.deepEqual([unknown.gave.offers[0].dataset.warning, unknown.gave.offers[0].dataset.warningUnknown], [null, true]);
});

test('what somebody else wrote is printed as text, and the answers say where they don\'t fit', async () => {
  const r = await run('show', ['card-1']);
  assert.ok(!/[\u001b\u0007]/.test(r.text));
  assert.match(r.text, /7 ask, 5 of them bought here before, 1 answer, until 2027-02-01/);
  assert.match(r.text, /dataset rain of rain@ \(iC6b\w+\), 0\.02 VRSCTEST for a row\n {4}Doesn't fit in: without mm; price: higher/);
  assert.match((await run('list', ['rain'], { country: 'NL', limit: '5' })).text, /More: --cursor more/);
  assert.deepEqual((await run('list', ['rain'], { country: 'NL', limit: '5' })).got, [['listWanted', { q: 'rain', country: 'NL', limit: 5 }]]);
  assert.match((await run('mine')).text, /You: ask/);
});

test('no field of a card or an answer can move the cursor, whatever Junction41 sends in it', async () => {
  const hurt = (v) => (Array.isArray(v) ? v.map(hurt) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, one]) => [k, hurt(one)])) : ['string', 'number'].includes(typeof v) ? `${v}\u001b[2J\u0007` : v);
  for (const page of [hurt({ ...PAGE, placeHidden: false }), hurt({ ...PAGE, placeHidden: true, state: 'gone' }), hurt({ ...PAGE, offers: [{ ...PAGE.offers[0], fit: { ...PAGE.offers[0].fit, age: 'older', rows: 'fewer' } }] })]) {
    for (const action of ['show', 'list']) {
      const said = [];
      const client = { getWanted: async () => page, listWanted: async () => ({ data: [page] }) };
      await runWanted({ action, words: ['card-1'], options: {}, client, coin: 'VRSCTEST', say: (l) => said.push(l), readFile: () => '', confirm: async () => true });
      const text = said.join('\n');
      assert.match(text, /500/);
      assert.doesNotMatch(text, /[\u001b\u0007]/);
    }
  }
});

test('each other action is one call', async () => {
  assert.deepEqual((await run('me-too', ['card-1'])).got, [['meTooWanted', 'card-1']]);
  assert.deepEqual((await run('leave', ['card-1'])).got, [['leaveWanted', 'card-1']]);
  assert.deepEqual((await run('answer', ['card-1', 'rain'])).got, [['answerWanted', 'card-1', 'rain']]);
  assert.deepEqual((await run('take-back', ['card-1', 'rain'])).got, [['takeBackWantedAnswer', 'card-1', 'rain']]);
  assert.deepEqual((await run('report', ['card-1'], { reason: 'dishonest' })).got, [['reportWanted', 'card-1', 'dishonest']]);
  assert.equal((await run('report', ['card-1'], { reason: 'because' })).wrong.code, 'WANTED_REASON');
  assert.deepEqual([fits('list', []), fits('list', ['a', 'b']), fits('answer', ['a', 'b']), fits('answer', ['a', 'b', 'c']), fits('burn', [])], [true, false, false, true, false]);
});
