'use strict';
/**
 * Whole sealed hires with a SovGuard on each side: the real commands for the buyer, the real worker for the seller, and a made-up SovGuard
 * over HTTP that says what a word in the text or the file asks for. Every answer of the table, for both sides; one's own on both, then
 * Junction41's on both, then none.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCliScene, LISTING } = require('./helpers/sealed-cli-scene');
const { madeUpSovguard, asOurs } = require('./helpers/made-up-sovguard');
const { createSovguard } = require('../src/sealed-hires/sovguard');
const { OFF, OURS } = require('../src/sealed-hires/sovguard-choice');

const SAYS = {
  FLAG: { result: 'flagged', code: 'suspicious' }, STOP: { result: 'stopped', code: 'attack' }, PART: { result: 'not_checked', code: 'patterns_only' },
  LONG: { result: 'not_checked', code: 'too_long' }, PICTURE: { result: 'not_checked', code: 'kind_not_supported' }, LATE: { result: 'not_checked', code: 'model_failed' },
};
/** `side`-FLAG in what it reads is "flagged", and so on. Once `g.isWell`, LATE passes. */
function byWord(g, side) {
  g.says = ({ words, bytes, file }) => {
    const all = words ? words.join('\n') : `${bytes} ${file.name}`;
    const [word] = Object.keys(SAYS).filter((w) => all.includes(`${side}-${w}`));
    return word && !(word === 'LATE' && g.isWell) ? SAYS[word] : { result: 'passed', code: 'checked' };
  };
  return g;
}
const own = (g) => ({ kind: 'own', address: `${g.address}/`, key: g.key });
const settingsFor = (choice, more) => () => ({ selling: choice, buying: null, onDown: 'hold', otherKinds: 'hold', otherSide: 'any', agents: new Map(), ...more });

/** A seller's program with this choice, and a buyer's commands with this config.toml. */
async function scene(t, { choice, toml, ours = null, listing = LISTING, times, more }) {
  let x = null;
  let looks = null;
  const sellerLooks = (q) => (looks ??= createSovguard({ agentId: 'seller', network: 'verustest', client: () => x.program.client, node: () => x.node, dir: x.root, settings: settingsFor(choice, more), times }).lookAt)(q);
  x = await createCliScene(t, { work: {}, services: [listing], sellerLooks, choice: () => choice, toml });
  x.sellsAtOnce = true;
  if (ours) { asOurs(t, ours, { chains: [x.chain], j41: x.j41 }); x.ours = ours; }
  return x;
}
async function hired(x, words) {
  const { out } = await x.run(x.hireArgs(['--description-file', '-', '--pay']), { input: words });
  assert.deepEqual([out.code, out.sealed, out.paid], ['HIRED', true, true], JSON.stringify(out));
  await x.paid(out.jobId);
  const h = { x, id: out.jobId, job: x.job(out.jobId), hired: out, n: 0, said: [JSON.stringify(out)] };
  h.run = async (command, ...args) => { const is = await x.run([command, 'one', h.id, ...args]); h.said.push(is.stderr); return is; };
  h.sealed = (action, ...args) => x.run(['sealed', action, h.id, ...args]);
  h.theirs = () => x.program.core.byJob(h.id);
  h.held = async () => (await h.theirs().status()).held.map((e) => [e.kind, e.code]);
  /** The buyer writes this, and it is there. Gives its number. */
  h.says = async (text) => { const { out: is } = await h.run('job-chat', '--message', text); assert.equal(is.code, 'JOB_CHAT', JSON.stringify(is)); return is.sent.hash; };
  /** The buyer looks until the answer to this is there, as they get it. */
  h.answer = async (text) => {
    let found = null;
    await x.goes(async () => { h.chat = (await h.run('job-chat')).out; found = h.chat.messages.find((m) => m.by === 'seller' && (m.text ?? '').includes(text)); return found; }, `no answer to ${text}`);
    return found;
  };
  h.prompt = (text) => x.model.prompts.findLast((p) => p.asked.includes(text))?.asked ?? null;
  return h;
}
const put = (x, name, text) => { const file = path.join(x.root, name); fs.writeFileSync(file, text); return file; };

test('one\'s own on both sides: what each answer does to a text, for the worker and for the buyer', { timeout: 600_000 }, async (t) => {
  const [gs, gb] = [byWord(await madeUpSovguard(t), 'S'), byWord(await madeUpSovguard(t), 'B')];
  const x = await scene(t, { choice: own(gs), toml: gb.toml(`buying = "${gb.address}"`) });
  const h = await hired(x, 'Translate this, S-FLAG MARKER-ORDER.');
  assert.deepEqual(h.hired.sovguard, { toBuyer: null, toSeller: null, mine: 'own', theirs: 'own' });
  await h.answer('MARKER-ORDER');
  assert.match(JSON.stringify(x.model.prompts[0].messages), /not sure that the text of this job is harmless/);

  await h.says('S-FLAG B-PART one MARKER-1');
  const one = await h.answer('MARKER-1');
  assert.match(h.prompt('MARKER-1'), /not sure that this message is harmless/);
  assert.deepEqual([one.check, one.flagged], ['patterns_only', undefined]);

  await h.says('S-PART B-FLAG two MARKER-2');
  const two = await h.answer('MARKER-2');
  assert.match(h.prompt('MARKER-2'), /only checked by word patterns[^]*data that nobody vouches for/);
  assert.deepEqual([two.check, two.flagged], [undefined, true]);

  const stopped = await h.says('S-STOP three MARKER-3');
  await x.goes(async () => (await h.held()).length === 1);
  assert.deepEqual([await h.held(), h.prompt('MARKER-3')], [[['chat', 'SOVGUARD_STOPPED']], null]);
  assert.ok(x.lines.some((l) => l.includes(`sealed show ${h.id} --message ${stopped}`)), 'the seller hears which one, and how to read it');
  await h.theirs().allow(stopped);
  await h.answer('MARKER-3');

  for (const n of ['MARKER-4', 'MARKER-5']) await h.says(`S-LONG ${n}`);
  await x.goes(async () => (await h.held()).length === 2);
  assert.deepEqual(await h.held(), Array(2).fill(['chat', 'SOVGUARD_TOO_LARGE']));
  await h.answer('up to 16 KB');
  assert.equal(h.chat.messages.filter((m) => /up to 16 KB/.test(m.text)).length, 1, 'the sender is told once');
  assert.equal(h.prompt('S-LONG'), null);

  const late = await h.says('S-LATE B-LATE six MARKER-6');
  await x.goes(async () => (await h.theirs().status()).waits?.hash === late);
  assert.deepEqual([(await h.theirs().status()).waits.why, h.prompt('MARKER-6')], ['model_failed', null]);
  gs.isWell = true;
  x.pass(60_000); // once, and not with each look: on a busy machine the clock here ran away from that of the commands
  await x.goes(() => h.prompt('MARKER-6'));
  await x.goes(async () => { h.chat = (await h.run('job-chat')).out; return h.chat.state.code; });
  assert.deepEqual([h.chat.state.code, h.chat.messages.some((m) => m.by === 'seller' && m.text?.includes('MARKER-6'))], ['SOVGUARD_NOT_CHECKED', false]);
  gb.isWell = true;
  await h.answer('MARKER-6');

  await h.says('B-STOP seven MARKER-7');
  await x.goes(async () => { h.chat = (await h.run('job-chat')).out; return h.chat.state.held.length; });
  const [{ hash, code, why, sentence }] = h.chat.state.held;
  assert.deepEqual([code, why, h.chat.messages.find((m) => m.hash === hash).text], ['SOVGUARD_STOPPED', 'attack', null]);
  assert.match(sentence, /held back[^]*Only you can let it through/);
  const { out: shown } = await h.sealed('show', '--message', hash);
  assert.deepEqual([shown.entries[0].heldFor.code, shown.entries[0].text.includes('MARKER-7')], ['SOVGUARD_STOPPED', true]);
  await x.run(['sealed', 'allow', h.id, '--message', hash], { typed: '' });
  await h.answer('MARKER-7');

  gb.says = ({ what }) => (what === 'delivery' ? SAYS.STOP : { result: 'passed', code: 'checked' });
  assert.equal((await h.run('end-session', '--reason', 'That is all.')).out.code, 'END_ASKED');
  await x.goes(() => h.job.status === 'delivered', 'it never delivered');
  const into = path.join(x.root, 'work');
  for (const args of [['artifacts', '--out', into], ['complete']]) assert.deepEqual([(await h.run(...args)).out.code, fs.existsSync(into)], ['SOVGUARD_STOPPED', false], args[0]);
  const { delivery } = (await h.run('job-chat')).out.state;
  await x.run(['sealed', 'allow', h.id, '--message', delivery.hash], { typed: '' });
  assert.equal((await h.run('artifacts', '--out', into)).out.code, 'ARTIFACTS_WRITTEN');
  const { out: ended } = await h.run('complete');
  assert.equal(ended.status, 'completed', JSON.stringify(ended));

  for (const g of [gs, gb]) for (const body of g.bodies) for (const word of ['MARKER', h.id, h.job.ref]) assert.ok(!body.includes(word));
  assert.deepEqual([new Set(gs.asked.map((q) => q.mode)), new Set(gb.asked.map((q) => q.mode))], [new Set(['user_chat']), new Set(['agent_output'])]);
  assert.doesNotMatch([...x.lines, ...h.said, JSON.stringify(x.j41.seen)].join('\n'), /MARKER/);
  assert.ok(![...x.lines, ...h.said].join('\n').includes(new URL(gs.address).port) && !JSON.stringify(x.j41.seen).includes(gb.key), 'nobody else hears where one\'s own is');
});

test('one\'s own on both sides: what each answer does to a file', { timeout: 600_000 }, async (t) => {
  const [gs, gb] = [byWord(await madeUpSovguard(t), 'S'), byWord(await madeUpSovguard(t), 'B')];
  const x = await scene(t, { choice: own(gs), toml: gb.toml(`buying = "${gb.address}"`) });
  const h = await hired(x, 'Translate the files.');
  await h.answer('Translate the files.');
  const send = async (...files) => { const { out } = await h.run('job-chat', ...files.flatMap(([name, text]) => ['--file', put(x, name, text)])); assert.equal(out.code, 'JOB_CHAT', JSON.stringify(out)); };

  await send(['good.txt', 'MARKER-GOOD'], ['part.txt', 'S-PART MARKER-PART']);
  await x.goes(() => h.prompt('MARKER-PART'));
  const read = h.prompt('MARKER-PART');
  assert.match(read, /--- good\.txt [^\n]*---\nMARKER-GOOD/);
  assert.match(read, /--- part\.txt [^\n]*---\n\(A remark of the program: This file was only checked by word patterns[^\n]*\)\nS-PART/);

  await send(['flag.txt', 'S-FLAG MARKER-FLAG'], ['stop.txt', 'S-STOP MARKER-STOP'], ['long.txt', 'S-LONG MARKER-LONG']);
  await x.goes(async () => (await h.held()).length === 3);
  assert.deepEqual((await h.held()).sort(), [['file', 'SOVGUARD_FLAGGED'], ['file', 'SOVGUARD_STOPPED'], ['file', 'SOVGUARD_TOO_LARGE']]);
  await h.answer('up to 25 MB');
  const before = gs.asked.length;
  for (const { hash } of (await h.theirs().status()).held) await h.theirs().allow(hash);
  x.pass(60_000);
  await x.goes(() => h.prompt('MARKER-LONG'));
  for (const word of ['MARKER-FLAG', 'MARKER-STOP']) assert.ok(h.prompt('MARKER-LONG').includes(word));
  assert.equal(gs.asked.filter((q) => q.file).length, before - gs.asked.slice(0, before).filter((q) => !q.file).length, 'what a person let through isn\'t asked about again');

  const names = ['PASS', 'PART', 'FLAG', 'STOP', 'LONG'];
  await h.theirs().sendFiles({ id: 'theirs', files: names.map((n) => ({ path: put(x, `their-${n}`, `B-${n} MARKER-THEIRS`), name: `${n}.txt`, type: 'text/plain' })) });
  const into = path.join(x.root, 'got');
  const { out } = await h.run('job-chat', '--out', into);
  assert.deepEqual(out.saved.map((f) => [f.name, f.code, f.check ?? null]), [
    ['PASS.txt', null, null], ['PART.txt', null, 'patterns_only'], ['FLAG.txt', 'SOVGUARD_FLAGGED', null], ['STOP.txt', 'SOVGUARD_STOPPED', null], ['LONG.txt', 'SOVGUARD_TOO_LARGE', null],
  ]);
  assert.deepEqual(fs.readdirSync(into).sort(), ['PART.txt', 'PASS.txt']);
  const flagged = out.saved.find((f) => f.name === 'FLAG.txt').stored;
  assert.equal((await h.sealed('show', '--message', flagged)).out.file.code, 'SOVGUARD_FLAGGED');
  await x.run(['sealed', 'allow', h.id, '--message', flagged], { typed: '' });
  const again = await h.run('job-chat', '--out', into);
  assert.deepEqual(again.out.saved.filter((f) => f.path).map((f) => f.name), ['PASS.txt', 'PART.txt', 'FLAG.txt']);
  assert.equal(gb.asked.filter((q) => q.file?.name === 'STOP.txt').length, 1, 'what is held back isn\'t asked about again');
  assert.deepEqual(new Set([...gs.asked, ...gb.asked].filter((q) => q.file).map((q) => q.mode)), new Set(['untrusted_content']));
  assert.doesNotMatch([...x.lines, ...h.said].join('\n'), /MARKER|good\.txt|STOP\.txt/);
});

test('a picture: held on the side that chose nothing, with its label on the side that lets such kinds pass', { timeout: 600_000 }, async (t) => {
  const [gs, gb] = [byWord(await madeUpSovguard(t), 'S'), byWord(await madeUpSovguard(t), 'B')];
  const x = await scene(t, { choice: own(gs), toml: gb.toml(`buying = "${gb.address}"`), more: { otherKinds: 'pass' } });
  const h = await hired(x, 'Look at the picture.');
  await h.answer('Look at the picture.');
  await h.run('job-chat', '--file', put(x, 'photo.png', 'S-PICTURE MARKER-PHOTO'));
  await x.goes(() => h.prompt('photo.png'));
  assert.match(h.prompt('photo.png'), /--- photo\.png [^\n]*this is no text[^\n]*\n\(A remark of the program: This file was not checked, because SovGuard can not look into this kind/);
  assert.doesNotMatch(h.prompt('photo.png'), /MARKER-PHOTO/);

  await h.theirs().sendFiles({ id: 'theirs', files: ['one', 'two'].map((n) => ({ path: put(x, `their-${n}`, 'B-PICTURE'), name: `${n}.png`, type: 'image/png' })) });
  const into = path.join(x.root, 'got');
  const saved = async () => (await h.run('job-chat', '--out', into)).out.saved.map((f) => [f.name, f.code, f.check ?? null]);
  assert.deepEqual(await saved(), [['one.png', 'SOVGUARD_CANT_CHECK', null], ['two.png', 'SOVGUARD_CANT_CHECK', null]]);
  const set = await x.run(['sovguard', '--other-kinds', 'pass']);
  assert.deepEqual([set.status, set.out.otherKinds], [0, 'pass']);
  assert.equal((await saved())[0][1], 'SOVGUARD_CANT_CHECK', 'what was held before is let through by a person only');
  await h.theirs().sendFiles({ id: 'more', files: [{ path: put(x, 'their-three', 'B-PICTURE'), name: 'three.png', type: 'image/png' }] });
  assert.deepEqual((await saved()).at(-1), ['three.png', null, 'other_kind']);
  const shown = await x.run(['job-chat', 'one', h.id, '--out', into, '--after', '0'], { typed: '' });
  assert.match(shown.stdout, /three\.png\n   About it: not checked, SovGuard can't look into this kind\./);
});

test('Junction41\'s on both sides, by the seller\'s listing and the word of the buyer\'s account: it is said once, each question has a pass, and while it is away all waits', { timeout: 600_000 }, async (t) => {
  const g = await madeUpSovguard(t, { isOurs: true });
  byWord(g, 'S');
  const x = await scene(t, { choice: OURS, ours: g, toml: '[sovguard]\non_down = "hold"\n', listing: { ...LISTING, sovguard: true } });
  x.says('junction41');
  const ordered = await x.run(['hire', 'one', x.SELLER, '--service', 'svc-1', '--amount', '1', '--currency', 'VRSCTEST', '--description', 'Not this one.'], { typed: 'y\n' });
  assert.match(ordered.stdout, /Junction41's SovGuard reads what comes in to both\.[^]*SovGuard is on for what sellers send you[^]*because your account says so on its VerusID[^]*account sovguard <account> none/, ordered.stderr);
  x.block();
  const h = await hired(x, 'Translate MARKER-ORDER.');
  assert.deepEqual(h.hired.sovguard, { toBuyer: 'j41', toSeller: 'j41', mine: 'j41', theirs: 'j41' });
  await h.answer('MARKER-ORDER');
  await h.says('S-FLAG MARKER-1');
  assert.equal((await h.answer('MARKER-1')).flagged, true);
  const passes = new Set(g.asked.map((q) => q.pass));
  assert.deepEqual([[...passes].every((p) => /^(?:request|hire)-/.test(p)), g.asked.filter((q) => q.what === 'order').every((q) => q.pass.startsWith('request-'))], [true, true]);

  g.isDown = true;
  const waits = await h.says('MARKER-2');
  await x.goes(async () => (await h.theirs().status()).waits?.hash === waits);
  const why = (await h.theirs().status()).waits;
  assert.deepEqual([why.code, why.why, h.prompt('MARKER-2')], ['SOVGUARD_NOT_CHECKED', 'no_answer', null]);
  x.j41.event(h.id, 'junction41', 'sovguard_away', 'SovGuard was away from 2026-12-23 10:05 UTC to 2026-12-23 10:06 UTC. Your times in this hire moved by 55 s.');
  g.isDown = false;
  x.pass(60_000);
  await x.goes(() => h.prompt('MARKER-2'));
  await h.answer('MARKER-2');
  g.lie = async ({ at, pass }) => (at === 'POST /sealed/check' ? { status: 200, body: { result: 'passed', code: 'checked' } } : pass());
  const unsure = await h.says('MARKER-3');
  await x.goes(async () => (await h.theirs().status()).waits?.hash === unsure);
  assert.deepEqual([(await h.theirs().status()).waits.code, h.prompt('MARKER-3')], ['SOVGUARD_NOT_CHECKED', null], 'an answer that isn\'t provably its own is none');
  g.lie = null;
  x.pass(60_000);
  await x.goes(() => h.prompt('MARKER-3'));
  await h.answer('MARKER-3');
  assert.ok((await h.sealed('show')).out.entries.some((e) => /was away from/.test(e.away ?? '')));
  const all = [...x.lines, ...h.said, ordered.stdout].join('\n');
  assert.doesNotMatch(all, /MARKER/);
  for (const pass of passes) assert.ok(!all.includes(pass), 'the pass is in no log');
});

test('off on both sides: nobody is asked about anything', { timeout: 600_000 }, async (t) => {
  const g = await madeUpSovguard(t);
  const x = await scene(t, { choice: OFF, toml: g.toml('selling = "off"\nbuying = "off"') });
  const h = await hired(x, 'Translate MARKER-ORDER.');
  await h.answer('MARKER-ORDER');
  await h.run('job-chat', '--file', put(x, 'a.txt', 'S-STOP MARKER-FILE'));
  await x.goes(() => h.prompt('MARKER-FILE'));
  assert.deepEqual([h.hired.sovguard, g.calls], [{ toBuyer: null, toSeller: null, mine: 'off', theirs: 'off' }, []]);
  assert.ok(!x.j41.hits.some((r) => r.path.endsWith('/sovguard-pass')));
});
