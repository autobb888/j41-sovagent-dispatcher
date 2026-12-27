'use strict';
/** The mark `[!] Warning: …` after the name of an account (src/warning-mark.js), and who asks Junction41 for it. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWarnings, markOf, marked } = require('../src/warning-mark');

const iOf = (n) => `i${String(n).padStart(33, 'A').replace(/0/g, 'z')}`;
const [BAD, GOOD] = [iOf(1), iOf(2)];
const OWES = [{ kind: 'stopped', times: 1, last: '2026-12-20T00:00:00.000Z', text: 'Owes 1 buyer a refund since 20 December' }];

/** Junction41, asked by the SDK; `answer` says what else it does. */
function world({ answer = (asked) => asked.filter((a) => a === BAD).map((account) => ({ account, warning: OWES })), ...over } = {}) {
  const w = { asked: [], now: 0, answer };
  w.warnings = createWarnings({
    now: () => w.now, waitMs: 50, ...over,
    client: () => ({ getWarnings: async (asked) => { w.asked.push(asked); return w.answer(asked); } }),
  });
  return w;
}

test('one form: Junction41\'s words, also for a kind that nobody here knows, on one line', () => {
  assert.equal(markOf(OWES), '[!] Warning: Owes 1 buyer a refund since 20 December');
  assert.equal(markOf([...OWES, { kind: 'made_up', text: 'Something new' }]), '[!] Warning: Owes 1 buyer a refund since 20 December; Something new');
  for (const none of [null, undefined, [], 'text', [{ kind: 'stopped' }], [{ text: '  ' }], [null]]) assert.equal(markOf(none), '');
  assert.doesNotMatch(markOf([{ text: 'a\u001b[2Jb\nc' }]), /[\u0000-\u001f]/);
  assert.deepEqual([marked('shop@', OWES), marked('shop@', null), marked('', OWES)], ['shop@  [!] Warning: Owes 1 buyer a refund since 20 December', 'shop@', '[!] Warning: Owes 1 buyer a refund since 20 December']);
});

test('all accounts of a list are asked about at once, a hundred at most, and an answer holds for a minute', async () => {
  const w = world();
  const many = Array.from({ length: 250 }, (_, i) => iOf(i + 10));
  assert.deepEqual([...await w.warnings.of([BAD, GOOD, BAD, null, 'shop@', 'RWfwnMvcP2MjhgT2zWyuVDJuHsF1GzDYVN'])], [[BAD, OWES], [GOOD, null]]);
  assert.deepEqual(w.asked, [[BAD, GOOD]]);
  await w.warnings.of(many);
  assert.deepEqual(w.asked.slice(1).map((a) => a.length), [100, 100, 50]);
  assert.equal(await w.warnings.one(GOOD), null);
  assert.equal(await w.warnings.one(BAD), OWES);
  assert.equal(w.asked.length, 4);
  w.now = 60_000;
  w.answer = () => [];
  assert.equal(await w.warnings.one(BAD), null, 'it has gone');
  assert.equal(w.asked.length, 5);
  await w.warnings.of(['shop@']);
  assert.equal(w.asked.length, 5, 'a name is no account');
});

test('a Junction41 that doesn\'t know it, is away, answers nonsense or takes long: no mark, no fault, and no question more for a minute', async () => {
  const never = () => new Promise(() => {});
  const no = (statusCode, code) => () => { throw Object.assign(new Error('x'), { statusCode, code }); };
  for (const answer of [no(404, 'WARNINGS_NOT_THERE'), no(500), () => 'x', () => ({ data: [] }), never]) {
    const w = world({ answer });
    assert.deepEqual([...await w.warnings.of([BAD])], [], 'nobody says that there is none');
    assert.equal(await w.warnings.one(GOOD), null);
    assert.equal(w.asked.length, 1);
    w.now = 60_000;
    w.answer = () => [{ account: BAD, warning: OWES }, null, { account: GOOD, warning: 'x' }];
    assert.deepEqual([await w.warnings.one(BAD), await w.warnings.one(GOOD)], [OWES, null]);
  }
});

test('rows get `warning`; one that brings its own keeps it and isn\'t asked about', async () => {
  const w = world();
  const rows = [{ who: BAD }, { who: BAD, warning: null }, { who: GOOD, warning: OWES }, { who: GOOD }, {}];
  assert.deepEqual((await w.warnings.add(rows, (r) => r.who)).map((r) => r.warning), [OWES, null, OWES, null, null]);
  assert.deepEqual(w.asked, [[BAD, GOOD]]);
});
