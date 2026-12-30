'use strict';
/** The mark `[!] Warning: …` after the name of an account (src/warning-mark.js), and who asks Junction41 for it. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWarnings, markOf, marked, markOrNotSaid, NOT_SAID, nowOr, warningFields, runByWith, runnerLines } = require('../src/warning-mark');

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

test('where Junction41 gives a label, that stands in the place of the word "Warning", cleaned and short, and the text that it belongs to comes right behind it', () => {
  const MANY = { kind: 'no_answer', times: 3, last: '2027-01-04', text: '3 buyers complained and got no answer, the last on 4 January', label: '3 complaints unanswered' };
  assert.equal(markOf([MANY]), '[!] 3 complaints unanswered: 3 buyers complained and got no answer, the last on 4 January');
  assert.equal(markOf([...OWES, MANY]), '[!] 3 complaints unanswered: 3 buyers complained and got no answer, the last on 4 January; Owes 1 buyer a refund since 20 December');
  assert.equal(marked('shop@', [MANY]), `shop@  ${markOf([MANY])}`);
  for (const label of [undefined, null, 3, {}, ['x'], '', '  ', '\u200b', '\u001b']) assert.equal(markOf([{ ...MANY, label }]), `[!] Warning: ${MANY.text}`, JSON.stringify(label));
  assert.equal(markOf([{ text: '  ', label: 'x' }]), '', 'a label says nothing by itself');
  const odd = markOf([{ text: 'b', label: `[!] ok\u001b[2J\n${'x'.repeat(500)}` }]);
  assert.match(odd, /^\[!\] \(!\) ok \[2J x+\.\.\.: b$/);
  assert.ok(odd.length < 80, odd);
});

test('the label also stands in what is read before a hire, and in its data', () => {
  const { readBefore } = require('../src/terms-shown');
  const { lines, terms } = readBefore({ service: { serviceType: 'agent' }, warning: [{ ...OWES[0], label: '3 complaints unanswered', sellerSays: 'My server was away.' }, OWES[0]] });
  assert.deepEqual(lines.slice(0, 3), [`  [!] 3 complaints unanswered: ${OWES[0].text}`, '      The seller says: My server was away.', `  [!] Warning: ${OWES[0].text}`]);
  assert.deepEqual(terms.warning, [{ text: OWES[0].text, sellerSays: 'My server was away.', label: '3 complaints unanswered' }, { text: OWES[0].text, sellerSays: null }]);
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
    assert.deepEqual([...await w.warnings.of([BAD, 'shop@', GOOD])], [[BAD, undefined], [GOOD, undefined]], 'whom it couldn\'t ask about: nobody says that there is none');
    assert.equal(await w.warnings.one(GOOD), undefined);
    assert.equal(w.asked.length, 1);
    w.now = 60_000;
    w.answer = () => [{ account: BAD, warning: OWES }, null, { account: GOOD, warning: 'x' }];
    assert.deepEqual([await w.warnings.one(BAD), await w.warnings.one(GOOD)], [OWES, null]);
  }
});

test('where somebody pays or decides, not knowing is said, and is never "nothing noted"', async () => {
  assert.equal(NOT_SAID, 'Junction41 didn\'t say whether anything is noted about this seller.');
  assert.deepEqual([markOrNotSaid(undefined), markOrNotSaid(null), markOrNotSaid([]), markOrNotSaid(OWES)], [NOT_SAID, '', '', markOf(OWES)]);
  assert.equal(markOrNotSaid(undefined, 'buyer'), 'Junction41 didn\'t say whether anything is noted about this buyer.');
  assert.deepEqual([warningFields(undefined), warningFields(null), warningFields(OWES)], [{ warning: null, warningUnknown: true }, { warning: null }, { warning: OWES }]);
  // What is known now comes first. What was noted before stands where that isn't known, and "nothing" of then says nothing about now.
  const noted = new Map([[BAD, undefined], [GOOD, null]]);
  assert.deepEqual([nowOr(OWES, noted, BAD), nowOr(null, noted, BAD), nowOr(OWES, noted, GOOD), nowOr(null, { [BAD]: OWES }, BAD), nowOr(null, undefined, BAD)], [OWES, undefined, null, OWES, undefined]);
});

test('a run that pays says it once, before its question, and its answer has the same', async () => {
  for (const [account, lines, fields] of [[BAD, ['The seller: [!] Warning: Owes 1 buyer a refund since 20 December'], { warning: OWES }], [GOOD, [], { warning: null }], ['shop@', [NOT_SAID], { warning: null, warningUnknown: true }]]) {
    const said = [];
    const w = world();
    const about = w.warnings.aboutSeller((line) => said.push(line));
    assert.deepEqual(about.fields(), {}, 'nobody was asked about');
    await about.tell(account);
    await about.tell(account === BAD ? GOOD : BAD);
    assert.deepEqual([said, about.fields()], [lines, fields], account);
  }
  const w = world();
  const said = [];
  await w.warnings.aboutSeller((line) => said.push(line)).tell(GOOD, OWES);
  assert.deepEqual([said.length, w.asked], [1, []], 'what the listing brings isn\'t asked for');
  const away = world({ answer: () => { throw new Error('x'); } }).warnings.aboutSeller((line) => said.push(line));
  await away.tell(BAD);
  assert.deepEqual([said[1], away.fields()], [NOT_SAID, { warning: null, warningUnknown: true }]);
});

test('who runs a seller for its owner, and the owner, have their marks too, each beside their own name', async () => {
  const runBy = { host: BAD, hostName: 'cloud@', owner: GOOD, ownerName: 'maria@', says: 'cloud@ runs it.' };
  const noted = (host, owner) => new Map([[BAD, host], [GOOD, owner]]);
  assert.deepEqual(runByWith(runBy, noted(OWES, null)), { ...runBy, warning: OWES, ownerWarning: null });
  assert.deepEqual(runByWith(runBy, noted(null, undefined)), { ...runBy, warning: null, ownerWarning: null, warningUnknown: true });
  assert.deepEqual(runnerLines(runByWith(runBy, noted(OWES, null))), [`cloud@  ${markOf(OWES)}`]);
  assert.deepEqual(runnerLines(runByWith(runBy, noted(null, OWES))), [`maria@  ${markOf(OWES)}`]);
  assert.deepEqual(runnerLines(runByWith(runBy, noted(null, null))), []);
  assert.deepEqual(runnerLines(runByWith(runBy, noted(undefined, OWES))), [`maria@  ${markOf(OWES)}`, 'Junction41 didn\'t say whether anything is noted about cloud@ or maria@.']);
  // As a job of Junction41 brings it. An older one says nothing of the owner, and beside a name in a chat that is left out.
  assert.deepEqual(runnerLines({ ...runBy, hostName: 'cl[!]oud@', warning: OWES }), [`cl(!)oud@  ${markOf(OWES)}`]);
  assert.deepEqual([runnerLines(undefined), runnerLines(null)], [[], []]);
  // Two of one kind, once as the host and once as the owner: both stand there.
  const twice = [{ kind: 'not_delivered', as: 'host', text: 'As the host of a@: x' }, { kind: 'not_delivered', as: 'owner', text: 'As the owner of b@: y' }];
  assert.equal(markOf(twice), '[!] Warning: As the host of a@: x; As the owner of b@: y');

  const said = [];
  const w = world();
  const about = w.warnings.aboutSeller((line) => said.push(line));
  await about.tell(GOOD, undefined, { ...runBy, owner: 'iUnknown' });
  assert.deepEqual([said, w.asked], [[`cloud@  ${markOf(OWES)}`, 'Junction41 didn\'t say whether anything is noted about cloud@ or maria@.'], [[GOOD, BAD]]], 'one question for all of them');
  assert.deepEqual(about.fields(), { warning: null, runBy: { ...runBy, owner: 'iUnknown', warning: OWES, ownerWarning: null, warningUnknown: true } });
});

test('rows get `warning`; one that brings its own keeps it and isn\'t asked about', async () => {
  const w = world();
  const rows = [{ who: BAD }, { who: BAD, warning: null }, { who: GOOD, warning: OWES }, { who: GOOD }, {}];
  assert.deepEqual((await w.warnings.add(rows, (r) => r.who)).map((r) => r.warning), [OWES, null, OWES, null, null]);
  assert.deepEqual(w.asked, [[BAD, GOOD]]);
});

test('rows of somebody of whom Junction41 didn\'t say anything are marked as not known, and a row that names nobody isn\'t', async () => {
  const w = world({ answer: () => { throw new Error('away'); } });
  const known = { warning: null };
  const unknown = { warning: null, warningUnknown: true };
  const rows = [{ who: BAD }, { who: BAD, ...known }, { who: BAD, ...unknown }, { who: 'shop@' }, { who: null }, {}];
  assert.deepEqual((await w.warnings.add(rows, (r) => r.who)).map(({ who, ...r }) => r), [unknown, known, unknown, unknown, known, known]);
});
