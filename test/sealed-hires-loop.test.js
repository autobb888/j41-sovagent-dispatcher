'use strict';
/** The loop of a running dispatcher over many sealed hires: few requests, one pass at a time for each hire, and what fails is tried later. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createScene, reader, BUYER, SELLER } = require('./helpers/sealed-scene');
const { createLoop } = require('../src/sealed-hires/loop');

const MINUTE = 60_000;
const until = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** A scene with a clock of its own, the seller's loop, and what it handed on. */
async function setUp(t, { clock = { ms: 1_800_000_000_000 }, onMessage, ...o } = {}) {
  const s = await createScene(t, { now: () => clock.ms, perHire: 10_000, inAll: 10_000, reads: 10_000 });
  const got = new Map();
  const passes = { n: 0 };
  const ofHire = (hire) => { passes.n++; if (!got.has(hire.ref)) got.set(hire.ref, reader(onMessage)); return got.get(hire.ref); };
  const log = [];
  const loop = createLoop({ sovagents: () => [s.seller], handlers: ofHire, log: (line) => log.push(line), now: () => clock.ms, firstWaitMs: 30, ...o });
  t.after(() => loop.stop());
  const asked = async (work) => { const from = s.j41.hits.length; await work(); return s.j41.hits.slice(from); };
  return { s, loop, log, clock, asked, passes, texts: (hire) => got.get(hire.ref)?.texts() ?? [], got };
}

test('100 open hires cost one request a minute, and one more for each that has news', async (t) => {
  const { s, loop, clock, asked, texts } = await setUp(t);
  const hires = [];
  for (let i = 0; i < 100; i++) hires.push(await s.hire());
  assert.equal((await asked(() => loop.tick())).length, 1);
  for (const i of [3, 50, 99]) await hires[i].buyer.say({ id: '1', kind: 'chat', text: `to ${i}` });
  clock.ms += MINUTE;
  assert.equal((await asked(() => loop.tick())).length, 4);
  for (const i of [3, 50, 99]) assert.deepEqual(texts(hires[i].seller), [`to ${i}`]);
  assert.equal((await asked(() => loop.tick())).length, 1);
  // The dispatcher's own poll has the lists already: then not even that one.
  await hires[7].buyer.say({ id: '1', kind: 'chat', text: 'to 7' });
  const jobs = [...s.j41.jobs.values()].map((j) => ({ id: j.id, jobHash: j.ref, status: j.status, sealed: { v: 2, last: j.last } }));
  assert.equal((await asked(() => loop.heard(s.seller, jobs))).length, 1);
  assert.deepEqual(texts(hires[7].seller), ['to 7']);
});

test('a sovagent without sealed hires asks for nothing', async (t) => {
  const { loop, asked } = await setUp(t);
  assert.deepEqual(await asked(() => loop.tick()), []);
});

test('news and the poll at the same moment are one pass, and each message comes once', async (t) => {
  let inside = 0;
  let most = 0;
  const { s, loop, asked, passes, texts } = await setUp(t, { firstWaitMs: 60_000, onMessage: async () => { most = Math.max(most, ++inside); await until(80); inside--; } });
  const { buyer, seller, job } = await s.hire();
  for (let i = 0; i < 3; i++) await buyer.say({ id: `${i}`, kind: 'chat', text: `${i}` });
  const hits = await asked(() => Promise.all([loop.news({ jobId: job.id }), loop.tick(), loop.news({ jobId: job.id }), loop.news({ jobId: job.id })]));
  assert.deepEqual(texts(seller), ['0', '1', '2']);
  assert.equal(most, 1);
  assert.ok(hits.length <= 4, String(hits.length));
  assert.ok(passes.n <= 3, `one that runs, one after it, and a look at the list: ${passes.n}`);
  await buyer.say({ id: '3', kind: 'chat', text: '3' });
  await loop.tick();
  assert.deepEqual(texts(seller), ['0', '1', '2', '3']);
  await loop.news({ jobId: 'of somebody else' });
});

test('while a command takes the messages of a hire, the loop comes back later and says nothing of it', async (t) => {
  const { s, loop, log, texts } = await setUp(t);
  const { buyer, seller } = await s.hire();
  await buyer.say({ id: '1', kind: 'chat', text: 'x' });
  const letGo = await s.seller.folders.at(seller.ref).hold('receive');
  await loop.tick();
  assert.deepEqual([texts(seller), log, loop.health()], [[], [], { isDegraded: false, troubles: [] }]);
  letGo();
  await until(300);
  assert.deepEqual(texts(seller), ['x']);
});

test('at most four hires are worked on at once', async (t) => {
  let inside = 0;
  let most = 0;
  const { s, loop, texts } = await setUp(t, { onMessage: async () => {
    most = Math.max(most, ++inside);
    for (let i = 0; i < 250 && most < 4; i++) await until(20); // on a busy machine the others take a while to get here
    await until(30);
    inside--;
  } });
  const hires = [];
  for (let i = 0; i < 12; i++) { hires.push(await s.hire()); await hires[i].buyer.say({ id: '1', kind: 'chat', text: 'x' }); }
  await loop.tick();
  assert.equal(most, 4);
  assert.ok(hires.every((h) => texts(h.seller).length === 1));
});

test('a caller that can\'t take a message gets it again by itself; the other hires go on', async (t) => {
  const failing = { is: true };
  const { s, loop, log, clock, texts, got } = await setUp(t, { onMessage: async (m) => { if (failing.is && m.text === 'hard') throw new Error('the worker is full'); } });
  const [one, two] = [await s.hire(), await s.hire()];
  await one.buyer.say({ id: '1', kind: 'chat', text: 'hard' });
  await two.buyer.say({ id: '1', kind: 'chat', text: 'easy' });
  await loop.tick();
  assert.deepEqual([texts(one.seller), texts(two.seller)], [[], ['easy']]);
  assert.deepEqual(loop.health(), { isDegraded: false, troubles: [{ agentId: 'seller', jobId: one.job.id, code: 'HIRE_NOT_HANDLED', no: 1, count: 1, at: clock.ms }] });
  failing.is = false;
  for (let i = 0; i < 100 && loop.health().troubles.length; i++) await until(100);
  assert.deepEqual(texts(one.seller), ['hard']);
  assert.equal(got.get(one.seller.ref).messages[0].repeated, true);
  assert.deepEqual(loop.health().troubles, []);
  assert.ok(![...log, ...s.lines].join().includes('the worker is full'));
});

test('when Junction41 names a time, nothing more is asked for this sovagent until then', async (t) => {
  const { s, loop, clock, asked, texts } = await setUp(t);
  const { buyer, seller } = await s.hire();
  await buyer.say({ id: '1', kind: 'chat', text: 'later' });
  s.j41.lie.answer = ({ stage }) => stage === 'before' && { status: 429, code: 'RATE_LIMITED', retryAfter: 60 };
  const limited = await asked(() => loop.tick());
  assert.equal(limited.length, 1);
  assert.equal(loop.health().troubles[0].code, 'RATE_LIMITED');
  s.j41.lie.answer = null;
  clock.ms += 59_000;
  assert.deepEqual(await asked(() => loop.tick()), []);
  clock.ms += 2000;
  await loop.tick();
  assert.deepEqual(texts(seller), ['later']);
  assert.deepEqual(loop.health().troubles, []);
});

test('what a command left unsent goes out, also where the command takes the messages', async (t) => {
  const { s, loop, texts } = await setUp(t, { handlers: () => null });
  const { buyer, seller, job } = await s.hire();
  await buyer.say({ id: '1', kind: 'chat', text: 'for the command' });
  const file = path.join(s.root, 'result.txt');
  fs.writeFileSync(file, 'content');
  s.j41.lie.answer = ({ stage }) => stage === 'before' && 'cut';
  const command = s.again('seller').open(seller.ref);
  assert.equal((await command.say({ id: 'a', kind: 'chat', text: 'left' })).sent, false);
  assert.equal((await command.sendFiles({ id: 'f', files: [{ path: file, name: 'result.txt' }] })).sent, false);
  s.j41.lie.answer = null;
  await loop.tick();
  assert.equal(job.entries.length, 3);
  assert.deepEqual([...job.files.values()].map((f) => f.complete), [true]);
  assert.deepEqual(texts(seller), []);
  const own = reader();
  await command.receive(own);
  assert.deepEqual(own.texts(), ['for the command']);
});

test('after a pass that worked nothing waits any more', async (t) => {
  const { s, loop, texts } = await setUp(t, { firstWaitMs: 60_000 });
  const { buyer, seller, job } = await s.hire();
  await buyer.say({ id: '1', kind: 'chat', text: 'x' });
  s.j41.lie.answer = ({ path: p, stage }) => stage === 'before' && p.includes('/frames') && { status: 503, code: 'UNAVAILABLE' };
  await loop.tick();
  s.j41.lie.answer = null;
  await loop.news({ jobId: job.id });
  await buyer.say({ id: '2', kind: 'chat', text: 'y' });
  await loop.tick();
  assert.deepEqual(texts(seller), ['x', 'y']);
});

test('a line that is down is tried ever more rarely, and each hire is said once in the log', async (t) => {
  const { s, loop, log, asked } = await setUp(t, { firstWaitMs: 40 });
  const { buyer, seller, job } = await s.hire();
  await buyer.say({ id: '1', kind: 'chat', text: 'x' });
  s.j41.lie.answer = ({ path: p, stage }) => stage === 'before' && p.includes('/frames') && { status: 503, code: 'UNAVAILABLE' };
  const hits = await asked(async () => { await loop.tick(); await until(700); }); // after 40, 80, 160, 320 …
  const tries = hits.filter((h) => String(h.path ?? h).includes('/frames')).length;
  assert.ok(tries >= 3 && tries <= 6, String(tries));
  assert.equal(log.filter((l) => l.includes(job.id)).length, 1, log.join('\n'));
  s.j41.lie.answer = null;
  for (let i = 0; i < 50 && (await seller.status()).place !== 1; i++) await until(200); // a busy machine takes its time
  assert.equal((await seller.status()).place, 1);
});

test('a hire that is over is noted, and one that begins again isn\'t over', async (t) => {
  const { s, loop, clock, asked } = await setUp(t);
  const { seller, job } = await s.hire();
  s.j41.event(job.id, BUYER, 'dispute_opened', 'not signed', 'x');
  await loop.tick();
  assert.deepEqual(loop.health().troubles.map((x) => x.code), ['HIRE_EVENT_UNPROVEN']);
  job.status = 'completed'; // it isn't in the list of open hires any more
  clock.ms += MINUTE;
  assert.equal((await asked(() => loop.tick())).length, 2);
  assert.equal((await seller.status()).endedAt, clock.ms);
  assert.deepEqual(loop.health().troubles, [], 'nobody can do anything about it any more');
  await loop.news({ jobId: job.id });
  assert.deepEqual(loop.health().troubles, []);
  clock.ms += MINUTE;
  assert.equal((await asked(() => loop.tick())).length, 1, 'asked for by itself once a day');
  job.status = 'in_progress';
  clock.ms += MINUTE;
  await loop.tick();
  assert.equal((await seller.status()).endedAt, null);
  job.status = 'completed';
  clock.ms += 25 * 60 * MINUTE;
  await loop.tick();
  clock.ms += 91 * 24 * 60 * MINUTE;
  await loop.tick();
  assert.equal(fs.existsSync(seller.dir), false);
});

test('a complaint that nobody answers for a year: the keys stay on both sides, and the answer is written and read then', async (t) => {
  const { s, loop, clock } = await setUp(t);
  const { buyer, seller, job } = await s.hire();
  job.status = 'disputed';
  for (let day = 0; day < 400; day += 1) { clock.ms += 24 * 60 * MINUTE; await loop.tick(); }
  await s.buyer.clean();
  assert.deepEqual([fs.existsSync(seller.dir), fs.existsSync(buyer.dir), (await seller.status()).endedAt, (await buyer.status()).endedAt], [true, true, null, null]);
  await seller.say({ id: 'answer', kind: 'dispute_response', text: 'It was agreed so.' });
  const got = [];
  await buyer.receive({ message: async (m) => { got.push(m.text); }, event: async () => {}, notice: async () => {} });
  assert.deepEqual(got, ['It was agreed so.']);
  job.status = 'resolved_rejected'; // only from now on the 90 days run
  clock.ms += 25 * 60 * MINUTE;
  await loop.tick();
  clock.ms += 89 * 24 * 60 * MINUTE;
  await loop.tick();
  assert.equal(fs.existsSync(seller.dir), true);
});

test('a hire that is gone from here is gone from /health', async (t) => {
  const { s, loop, clock } = await setUp(t);
  const { seller, job } = await s.hire();
  await s.hire();
  s.j41.event(job.id, BUYER, 'dispute_opened', 'not signed', 'x');
  await loop.tick();
  assert.equal(loop.health().troubles.length, 1);
  await s.seller.folders.remove(seller.ref);
  clock.ms += MINUTE;
  job.status = 'completed';
  await loop.tick();
  assert.deepEqual(loop.health().troubles, []);
});

test('a damaged folder is told to the other side only after ten minutes, and not when it was put back', async (t) => {
  const { s, loop, clock } = await setUp(t);
  const [one, two] = [await s.hire(), await s.hire()];
  const file = (h) => path.join(h.seller.dir, 'hire-keys.json');
  const kept = fs.readFileSync(file(one));
  for (const h of [one, two]) fs.writeFileSync(file(h), '{"v":1}');
  s.again('seller');
  await loop.tick();
  assert.deepEqual([loop.health().isDegraded, loop.health().troubles.map((x) => x.code)], [true, ['HIRE_FOLDER_DAMAGED', 'HIRE_FOLDER_DAMAGED']]);
  clock.ms += 5 * MINUTE;
  await loop.tick();
  assert.deepEqual([one.job.last, two.job.last], [0, 0]);
  fs.writeFileSync(file(one), kept);
  clock.ms += 6 * MINUTE;
  await loop.tick();
  assert.deepEqual([one.job.last, two.job.entries.map((e) => [e.event, e.by])], [0, [['keys_lost', SELLER]]]);
  clock.ms += MINUTE;
  await loop.tick();
  assert.equal(two.job.last, 1);
  assert.deepEqual(loop.health().troubles.map((x) => [x.jobId, x.code]), [[two.job.id, 'HIRE_KEYS_LOST_HERE']]);
});

test('a loss that couldn\'t be told yet is told at the next look', async (t) => {
  const { s, loop, clock } = await setUp(t);
  const { seller, job } = await s.hire();
  fs.rmSync(seller.dir, { recursive: true });
  s.j41.lie.answer = ({ stage }) => stage === 'before' && 'cut';
  await assert.rejects(s.seller.lose({ ref: seller.ref, jobId: job.id }), { code: 'NO_CONNECTION' });
  assert.deepEqual(s.seller.lost(), [{ ref: seller.ref, jobId: job.id, isTold: false }]);
  s.j41.lie.answer = null;
  clock.ms += MINUTE;
  await loop.tick();
  assert.deepEqual([job.entries.map((e) => e.event), s.seller.lost()[0].isTold], [['keys_lost'], true]);
});

test('a hire that isn\'t here is left alone: another program may have it', async (t) => {
  const { s, loop, log } = await setUp(t);
  const [here, gone] = [await s.hire(), await s.hire()];
  fs.rmSync(gone.seller.dir, { recursive: true });
  await gone.buyer.say({ id: '1', kind: 'chat', text: 'x' });
  await loop.tick();
  assert.deepEqual([gone.job.last, here.job.last, log, loop.health().troubles], [1, 0, [], []]);
});

test('a locked keystore: nothing is asked, nothing is called lost, and it goes on once it is open', async (t) => {
  const { s, loop, asked, texts } = await setUp(t);
  const { buyer, seller, job } = await s.hire();
  await buyer.say({ id: '1', kind: 'chat', text: 'x' });
  const keystore = require('../src/keystore');
  keystore.lock();
  assert.deepEqual(await asked(() => loop.tick()), []);
  assert.deepEqual([loop.health().isDegraded, loop.health().troubles[0].code, job.last], [true, 'KEYSTORE_LOCKED', 1]);
  require('./helpers/sealed-scene').unlock(s.root);
  await loop.tick();
  assert.deepEqual([texts(seller), loop.health()], [['x'], { isDegraded: false, troubles: [] }]);
});

test('stopped, it ends what runs and begins nothing', async (t) => {
  let go;
  const { s, loop, asked, texts } = await setUp(t, { onMessage: () => new Promise((r) => { go = r; }) });
  const { buyer, seller, job } = await s.hire();
  await buyer.say({ id: '1', kind: 'chat', text: 'x' });
  const tick = loop.tick();
  while (!go) await until(5);
  let isStopped = false;
  const stop = loop.stop().then(() => { isStopped = true; });
  await until(20);
  assert.equal(isStopped, false);
  go();
  await Promise.all([stop, tick]);
  assert.deepEqual(texts(seller), ['x']);
  await buyer.say({ id: '2', kind: 'chat', text: 'y' });
  assert.deepEqual(await asked(() => loop.news({ jobId: job.id })), []);
});
