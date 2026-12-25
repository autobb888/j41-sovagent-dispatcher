'use strict';
/**
 * `j41-dispatcher dispute show`: a side of a sealed hire shows single lines of it in the dispute, and reads what was shown. Both sides are
 * programs of their own over the stand-in for Junction41, which can lie. The real commands, in processes of their own: sealed-dispute-show-cli.test.js.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDisputeShow } = require('../src/sealed-hires/dispute-show');
const { byHand } = require('./helpers/sealed-by-hand');
const { createScene, sideOf, BUYER, SELLER, signedBy, reader } = require('./helpers/sealed-scene');

/** A hire with one message of each side and an open dispute, and `dispute show` for both. `looks`: what each side's SovGuard says. */
async function scene(t, { looks = {}, line, ...o } = {}) {
  const asked = [];
  const guard = (side) => async (q) => { asked.push([side, q.words]); return looks[side]?.(q) ?? 'off'; };
  const s = await createScene(t, { buyerLooks: guard('buyer'), sellerLooks: guard('seller'), perHire: 1e6, inAll: 1e6, reads: 1e6, ...o, line: { sovguardToBuyer: null, sovguardToSeller: null, ...line } });
  s.asked = asked;
  s.orderSigned = async (text) => {
    const made = await s.hire(text);
    Object.assign(made.job, { text: made.buyer.line, signature: signedBy(BUYER, made.buyer.line) });
    return made;
  };
  const { job, buyer, seller } = await s.orderSigned('Translate this into Dutch.');
  Object.assign(s, { job, mine: { buyer, seller } });
  s.put = async (who, text, kind = 'chat', more = {}) => { const is = await s.mine[who].say({ id: `m-${++s.count}`, kind, text, ...more }); assert.equal(is.code ?? null, null, JSON.stringify(is)); return job.last; };
  s.count = 0;
  /** Both have read all that there is. */
  s.reads = async () => { for (const who of ['buyer', 'seller']) await s.mine[who].receive(reader()); };
  s.ask = await s.put('buyer', 'Is Friday all right?');
  s.answer = await s.put('seller', 'Friday is fine.');
  await s.reads();
  s.j41.dispute(job.id, BUYER);
  s.yes = true;
  s.said = [];
  s.questions = [];
  s.run = (who, lines = [], more = {}) => {
    s.said = [];
    return createDisputeShow({
      agentIds: () => ['buyer', 'seller'], partsOf: (id) => ({ sealed: s[id], sovguard: { lookAt: guard(id) } }), out: (l) => { s.said.push(l); }, askYes: async (q) => { s.questions.push(q); return s.yes; },
    })({ id: job.id, lines: lines.map(String), agent: who, ...more });
  };
  /** As a program does it. */
  s.does = async (who, lines) => { await s.run(who, lines, { json: true, yes: true }); assert.equal(s.said.length, 1); return JSON.parse(s.said[0]); };
  /** As a person reads it. */
  s.reading = async (who, lines) => { await s.run(who, lines); return s.said.join('\n'); };
  s.refuses = async (who, lines, code) => { await assert.rejects(s.run(who, lines, { yes: true }), (e) => { assert.equal(e.code, code, e.stack); return true; }); };
  s.events = () => job.entries.filter((e) => e.event === 'line_shown').length;
  return s;
}
const codes = (is) => is.problems.map((p) => p.code);

test('its own line, the other one\'s and the order: the other side checks each itself, and nothing else gets out', async (t) => {
  const s = await scene(t);
  const secret = await s.put('seller', 'Something that nobody shows.');
  const before = await s.does('buyer');
  assert.deepEqual([before.code, before.isOpen, before.role, before.shown, before.problems], ['DISPUTE_LINES', true, 'buyer', [], []]);
  assert.deepEqual(before.lines.map((l) => [l.line, l.by, l.kind, l.text, l.canShow, l.isShown]), [
    ['order', 'buyer', 'order', 'Translate this into Dutch.', true, false], [s.ask, 'buyer', 'chat', 'Is Friday all right?', true, false],
    [s.answer, 'seller', 'chat', 'Friday is fine.', true, false], [secret, 'seller', 'chat', 'Something that nobody shows.', true, false],
  ]);
  const done = await s.does('buyer', ['order', s.answer, s.answer]);
  assert.deepEqual([done.code, done.reads, done.lines.map((l) => [l.line, l.shownBy, l.wasShown])], ['LINES_SHOWN', ['junction41', 'seller'], [['order', 'buyer', false], [s.answer, 'buyer', false]]]);
  await s.does('seller', [s.ask]);
  for (const who of ['buyer', 'seller']) {
    const is = await s.does(who);
    assert.deepEqual(is.shown.map((x) => [x.line, x.holds, x.by, x.kind, x.text, x.shownBy]), [
      ['order', true, 'buyer', 'order', 'Translate this into Dutch.', 'buyer'], [s.ask, true, 'buyer', 'chat', 'Is Friday all right?', 'seller'], [s.answer, true, 'seller', 'chat', 'Friday is fine.', 'buyer'],
    ], who);
    assert.equal(is.shown[2].storedAt, s.job.entries.find((e) => e.no === s.answer).at);
    assert.deepEqual([is.problems, is.lines.filter((l) => l.isShown).length], [[], 3]);
  }
  const seen = s.j41.seen.join('\n');
  for (const text of ['Translate this', 'Friday is fine', 'Is Friday all right']) assert.ok(seen.includes(text), text);
  assert.ok(!seen.includes('nobody shows') && !s.lines.join('\n').includes('Friday'));
});

test('a person reads first what is shown and who can read it then; without a yes nothing goes', async (t) => {
  const s = await scene(t);
  s.yes = false;
  const text = await s.reading('seller', [s.ask]);
  assert.match(text, /the buyer: chat ──\n│ Is Friday all right\?[^]*Junction41 and the buyer can read this line from then on, for good: nobody can take it back\.[^]*Nothing else in this hire becomes readable\.[^]*Nothing was shown\./);
  assert.deepEqual([s.questions, s.job.shown ?? [], s.events()], [['Show it? (y/N) '], [], 0]);
  assert.ok(!s.j41.seen.join('\n').includes('Friday'));
  await assert.rejects(s.run('seller', [s.ask], { json: true }), { code: 'JSON_REQUIRES_YES' });
  s.yes = true;
  assert.match(await s.reading('seller', [s.ask, 'order']), /these 2 lines from then on[^]*✅ Shown: \d+, order\. Both of you find them/);
  const read = await s.reading('buyer');
  assert.match(read, /Shown until now \(2\)[^]*order\. you wrote: order ──\n│ Translate this[^]*── \d+\. you wrote: chat ──\n│ Is Friday all right\?\n {3}The proof holds, checked here: you wrote it\. It came to Junction41 on 20[^]*Shown by the seller on 20/);
  const dirty = await s.put('buyer', 'Look\x1b[2J\x1b]0;x\x07here.');
  await s.does('buyer', [dirty]);
  const cleaned = await s.reading('seller');
  assert.match(cleaned, /the buyer wrote: chat ──\n│ Look \[2J/);
  // eslint-disable-next-line no-control-regex -- that is what it is about
  assert.doesNotMatch(`${cleaned}${await s.reading('seller', [dirty])}`, /[\x00-\x09\x0b-\x1f\x7f]/);
  assert.match(read, /What you can show[^]*order {2}you, order: Translate this into Dutch\. {3}\[shown\][^]*the seller, chat: Friday is fine\./);
});

test('what can\'t be shown is refused before anybody is asked: other numbers, steps, lists of files, the private note, and once the dispute is over', async (t) => {
  const s = await scene(t);
  const file = s.job.last + 1;
  await s.mine.seller.sendFiles({ id: 'f-1', files: [{ path: __filename, name: 'work.txt', type: 'text/plain' }] });
  const note = await s.put('buyer', 'Kind and fast.', 'review_note');
  const step = s.j41.event(s.job.id, SELLER, 'line_never');
  await s.refuses('buyer', [99], 'LINE_UNKNOWN');
  await s.refuses('buyer', ['../1'], 'LINE_UNKNOWN');
  await s.refuses('buyer', [step], 'LINE_IS_STEP');
  await s.refuses('buyer', [s.ask, file], 'LINE_IS_FILES');
  await s.refuses('seller', [note], 'LINE_IS_PRIVATE');
  const text = await s.reading('seller');
  assert.match(text, /file: This is a list of files\. It holds the keys[^]*private note to the seller\. It is never shown[^]*Which file was delivered can't be proven to Junction41/);
  assert.ok(!text.includes('Kind and fast'));
  for (const status of ['in_progress', 'resolved', 'completed']) {
    s.job.status = status;
    await s.refuses('buyer', [s.ask], 'NO_OPEN_DISPUTE');
  }
  assert.deepEqual([s.questions, s.events()], [[], 0]);
  assert.ok(!s.j41.seen.some((r) => r.includes('/dispute/shown')), 'not even asked: what is refused would have been read');
  assert.match(await s.reading('buyer'), /No dispute is open about it \(completed\)[^]*What could be shown while the dispute was open/);
});

test('20 lines of a side in a dispute: no 21st, and the other side still has its own', async (t) => {
  const s = await scene(t);
  const lines = [];
  for (let i = 0; i < 21; i++) lines.push(await s.put('buyer', `Line ${i}.`));
  await s.refuses('buyer', lines, 'SHOWN_FULL');
  assert.equal(s.events(), 0, 'nothing went before that was known');
  await s.does('buyer', lines.slice(0, 20));
  await assert.rejects(s.run('buyer', [lines[3], lines[20]], { yes: true }), (e) => { assert.deepEqual([e.code, e.shown.map((x) => x.line)], ['SHOWN_FULL', [lines[3]]]); return true; });
  assert.match(s.said.at(-1), new RegExp(`Shown before it stopped: ${lines[3]}\\.`));
  assert.deepEqual([(await s.does('buyer')).problems, s.events()], [[], 20], 'the refused one isn\'t taken for one that was shown');
  assert.equal((await s.does('seller', [lines[20]])).code, 'LINES_SHOWN');
});

/** Another hire of the same two, with one message of each. */
async function another(s) {
  const { job, buyer, seller } = await s.orderSigned('Another order.');
  const first = await buyer.say({ id: 'o-1', kind: 'chat', text: 'Of another hire.' });
  assert.ok(first);
  return { job, buyer, seller, shown: async (role, no) => ({ buyer, seller })[role].show(job.entries.find((e) => e.no === no).frame) };
}

test('a Junction41 that gives what isn\'t proven: it is said loudly, and never shown as theirs', async (t) => {
  const s = await scene(t);
  const other = await another(s);
  const foreign = await other.shown('buyer', 1);
  await s.does('buyer', [s.answer, 'order']);
  const inHeader = (frame, change) => { const f = JSON.parse(frame); Object.assign(f.h, change); return JSON.stringify(f); };
  const LIES = {
    'another text': (l) => { l.line.content = l.line.content.replace('fine', 'bad'); },
    'another time': (l) => { l.line.frame = inHeader(l.line.frame, { ts: 1 }); },
    'another sender': (l) => { l.line.frame = inHeader(l.line.frame, { sender: 'buyer' }); },
    'another hire\'s line': (l) => { l.line = foreign; },
    'another line than it names': (l) => { l.hash = 'a'.repeat(64); },
    'another key': (l) => { l.line.kf = foreign.kf; },
    'no message at all': (l) => { l.line.frame = 'x'; },
  };
  for (const [what, change] of Object.entries(LIES)) {
    s.j41.lie.shown = (list) => { change(list[1]); return list; };
    const is = await s.does('seller');
    assert.deepEqual([is.shown[1].holds, is.shown[1].by, is.shown[1].text, codes(is).includes('SHOWN_FORGED')], [false, null, null, true], what);
    const text = await s.reading('seller');
    assert.match(text, new RegExp(`${s.answer}\\. NOT PROVEN: shown by the buyer, says Junction41 ──\\n {3}⚠️  Junction41 gives this as a line of this hire, and its proof doesn't hold`), what);
    assert.ok(!/is bad|Of another hire/.test(text), what);
  }
  s.j41.lie.shown = (list) => { list[0].order.text = 'Translate this into German.'; return list; };
  const is = await s.does('seller');
  assert.deepEqual([is.shown[0].holds, is.shown[0].text, codes(is)], [false, null, ['SHOWN_FORGED']]);
  // The true one is still taken when a forged one with its name stands before it.
  s.j41.lie.shown = (list) => [list[0], { ...structuredClone(list[1]), line: foreign }, list[1], structuredClone(list[1])];
  assert.deepEqual((await s.does('seller')).shown.map((x) => [x.line, x.holds]), [['order', true], [s.answer, false], [s.answer, true]]);
});

test('a Junction41 that hides a line, moves it, or can\'t open it', async (t) => {
  const s = await scene(t);
  await s.does('buyer', [s.answer]);
  s.j41.lie.shown = () => [];
  const theirs = await s.does('seller');
  assert.deepEqual([codes(theirs), theirs.problems[0].by, theirs.problems[0].count], [['SHOWN_HIDDEN'], 'buyer', 1]);
  assert.match(await s.reading('seller'), /⚠️ {2}SHOWN_HIDDEN: Junction41 says that the buyer showed one more line than it gives you\. Ask them which\./);
  assert.deepEqual(codes(await s.does('buyer')), ['SHOWN_GONE'], 'the one who showed it knows which');
  s.j41.lie.shown = (list) => { list[0].storedAt = '2020-01-01T00:00:00.000Z'; return list; };
  assert.deepEqual(codes(await s.does('seller')), ['SHOWN_PLACE_DIFFERS']);
  s.j41.lie.shown = (list) => { list[0].no = 1; return list; };
  assert.deepEqual(codes(await s.does('seller')), ['SHOWN_PLACE_DIFFERS']);
  s.j41.lie.shown = (list) => { list[0].shownBy = SELLER; return list; };
  assert.deepEqual([codes(await s.does('seller')), codes(await s.does('buyer'))], [['SHOWN_BY_DIFFERS', 'SHOWN_HIDDEN'], ['SHOWN_BY_DIFFERS', 'SHOWN_HIDDEN']]);
  s.j41.lie.shown = (list) => { list[0].line = null; return list; };
  const closed = await s.does('seller');
  assert.deepEqual([closed.shown[0].holds, closed.shown[0].text, codes(closed)], [null, null, ['SHOWN_UNREADABLE']]);
  s.j41.lie.shown = null;
  // A line with a good proof that this side never got: written, and nobody can say that it was sent.
  s.j41.lie.page = (entries, { by }) => (by === SELLER ? entries.filter((e) => e.no !== s.ask) : entries);
  await s.does('buyer', [s.ask]);
  const never = await s.does('seller');
  assert.deepEqual([never.shown.find((x) => x.line === s.ask).holds, codes(never)], [true, ['SHOWN_NOT_SENT']]);
});

const UNCHECKED = 'Nobody has checked whether the other side could read it.';

test('under a line that its own writer shows stands that nobody checked whether the other side could read it, and nowhere else', async (t) => {
  const s = await scene(t);
  await s.does('buyer', [s.ask, s.answer, 'order']);
  const mine = await s.reading('buyer');
  assert.equal(mine.split(UNCHECKED).length - 1, 2, mine);
  assert.match(mine, /you wrote: chat ──\n│ Is Friday all right\?\n[^\n]*Shown by you on [^\n]* Nobody has checked whether the other side could read it\.\n/);
  assert.match(mine, /the seller wrote: chat ──\n│ Friday is fine\.\n[^\n]*Shown by you on 20[0-9: -]* UTC\.\n/);
  assert.deepEqual((await s.does('buyer')).shown.map((x) => [x.line, x.isReadUnchecked ?? false]), [['order', true], [s.ask, true], [s.answer, false]]);
  // The other side's own program opened both of them.
  assert.ok(!(await s.reading('seller')).includes(UNCHECKED));
  assert.ok((await s.does('seller')).shown.every((x) => x.isReadUnchecked === undefined));
});

test('a message that couldn\'t be opened when it came, and that its writer shows: this side reads that, and never that it wasn\'t sent', async (t) => {
  const s = await scene(t, { looks: { seller: (q) => (q.words.join().includes('warned') ? 'flagged' : 'passed') } });
  const { header, hash: prev } = s.job.entries.find((e) => e.no === s.ask);
  const bad = byHand({ root: s.root, ref: s.job.ref, from: 'buyer', device: header.device, seq: header.seq + 1, prev, text: 'I warned you on Monday.', isUnreadable: true });
  const no = s.job.last + 1;
  await s.buyer.junction41().send(s.job.id, bad.frame, bad.hash);
  await s.mine.seller.receive(reader());
  const before = await s.does('seller');
  assert.deepEqual(before.lines.filter((l) => l.line === no).map((l) => [l.text, l.canShow, l.code]), [[null, false, 'LINE_UNREAD']]);
  await s.buyer.junction41().showLine(s.job.id, bad.line);
  s.asked.length = 0;
  const is = await s.does('seller');
  const shown = is.shown.find((x) => x.line === no);
  assert.deepEqual([shown.holds, shown.by, shown.text, shown.flagged, codes(is)], [true, 'buyer', 'I warned you on Monday.', true, ['SHOWN_UNOPENED']]);
  assert.deepEqual(s.asked, [['seller', ['I warned you on Monday.']]], 'nobody had looked at these words before');
  assert.deepEqual(is.lines.filter((l) => l.line === no).map((l) => l.isShown), [true]);
  const text = await s.reading('seller');
  assert.match(text, new RegExp(`⚠️  The proof holds, but this program couldn't open message ${no} when it came`));
  assert.ok(!text.includes(UNCHECKED) && !text.includes('ever sent to you'));
});

test('what the other side shows goes through SovGuard, as their messages do; one that is held back can be shown, and that is said', async (t) => {
  const s = await scene(t, { looks: { seller: (q) => (q.words.join().includes('Friday') ? { result: 'stopped', code: null } : q.words.join().includes('odd') ? 'flagged' : 'passed') } });
  const odd = await s.put('buyer', 'Something odd.');
  await s.reads();
  await s.does('buyer', [s.ask, odd, s.answer]);
  const is = await s.does('seller');
  assert.deepEqual(is.shown.map((x) => [x.line, x.holds, x.text, x.code ?? null, x.flagged ?? false]), [[s.ask, true, null, 'SOVGUARD_STOPPED', false], [s.answer, true, 'Friday is fine.', null, false], [odd, true, 'Something odd.', null, true]].sort((a, b) => a[0] - b[0]));
  assert.ok(!JSON.stringify(is).includes('Is Friday'));
  const text = await s.reading('seller');
  assert.match(text, /\(SOVGUARD_STOPPED: SovGuard found something[^]*sealed show [0-9a-f-]+ --message [0-9a-f]{64}\)/);
  assert.ok(!text.includes('Is Friday'));
  // The seller shows it all the same: they read it before, and a program hears that it was held back, and not what it says.
  const asked = await s.reading('seller', [s.ask]);
  assert.match(asked, /Held back, SOVGUARD_STOPPED[^]*Is Friday all right\?[^]*This one was shown already/);
  const done = await s.does('seller', [s.ask]);
  assert.deepEqual([done.lines[0].heldFor.code, done.lines[0].wasShown], ['SOVGUARD_STOPPED', true]);
  assert.ok(!JSON.stringify(done).includes('Is Friday'));
  // One that isn't among the messages here is asked about now.
  s.asked.length = 0;
  s.j41.lie.page = (entries, { by }) => (by === SELLER ? entries.filter((e) => e.no !== s.ask) : entries);
  assert.equal((await s.does('seller')).shown[0].code, 'SOVGUARD_STOPPED');
  assert.ok(s.asked.some(([who, words]) => who === 'seller' && words.join() === 'Is Friday all right?'));
});

test('no answer, or a cut line: it isn\'t known, that is said, and the same again shows it once', async (t) => {
  const s = await scene(t);
  for (const stage of ['before', 'after']) {
    const line = stage === 'before' ? s.ask : s.answer;
    s.j41.lie.answer = (r) => (r.path.endsWith('/dispute/shown') && r.stage === stage ? 'cut' : null);
    await assert.rejects(s.run('buyer', [line], { yes: true }), { code: 'LINE_SHOW_UNSURE' });
    s.j41.lie.answer = null;
    assert.deepEqual(codes(await s.does('buyer')), stage === 'before' ? ['SHOW_UNSURE'] : [], stage);
    assert.equal((await s.does('buyer', [line])).lines[0].wasShown, stage === 'after');
    assert.deepEqual(codes(await s.does('buyer')), []);
  }
  assert.equal(s.events(), 2);
  // Once it was seen there, it can't go again without a word, also where its own answer never came.
  const third = await s.put('buyer', 'And Monday?');
  s.j41.lie.answer = (r) => (r.path.endsWith('/dispute/shown') && r.stage === 'after' ? 'cut' : null);
  await assert.rejects(s.run('buyer', [third], { yes: true }), { code: 'LINE_SHOW_UNSURE' });
  s.j41.lie.answer = null;
  assert.deepEqual(codes(await s.does('buyer')), []);
  s.j41.lie.shown = (list) => list.filter((x) => x.no !== third);
  assert.deepEqual(codes(await s.does('buyer')), ['SHOWN_GONE']);
  s.j41.lie.shown = null;
  s.j41.lie.answer = (r) => (r.path.endsWith('/dispute/shown') && r.stage === 'before' ? { status: 201, data: { hash: 'a'.repeat(64), no: 1, storedAt: 'x', shownBy: BUYER, shownAt: 'x' } } : null);
  await assert.rejects(s.run('buyer', ['order'], { yes: true }), { code: 'LINE_SHOW_UNSURE' }, 'an answer about another line is none');
});

test('whose hire it is: both sides here, a stranger, and one that Junction41 can read', async (t) => {
  const s = await scene(t);
  await s.refuses(undefined, [], 'AGENT_NEEDED');
  await s.refuses('nobody', [], 'AGENT_NOT_FOUND');
  const STRANGER = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
  const their = sideOf({ root: s.root, name: 'stranger', iAddress: STRANGER, url: s.j41.url, now: Date.now, lines: s.lines });
  const run = (id) => createDisputeShow({ agentIds: () => ['stranger'], partsOf: () => ({ sealed: their, sovguard: { lookAt: async () => 'off' } }), out: () => assert.fail('nothing is shown'), askYes: async () => true })({ id });
  await assert.rejects(run(s.job.id), { code: 'FORBIDDEN' });
  await assert.rejects(run('../x'), { code: 'HIRE_VALUE' });
  await assert.rejects(run('00000000-0000-4000-8000-000000000000'), { code: 'HIRE_UNKNOWN' });
  s.j41.lie.view = (view) => ({ ...view, sealed: undefined });
  Object.assign(s.job, { buyer: STRANGER });
  await assert.rejects(run(s.job.id), { code: 'NOT_A_SEALED_HIRE' });
});
