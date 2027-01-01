'use strict';
/** The parts of the local door by themselves: its book, its files, how often it asks Junction41, and its page of words. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBook, idOf } = require('../src/door/book');
const { door } = require('../src/junction41-rules');
const codes = require('../src/door/codes');
const { createFiles, KEEP_MS } = require('../src/door/files');
const { createDoor } = require('../src/door');
const { createFollower, TICK_MS } = require('../src/door/follower');
const { createPurchaseRunner } = require('../src/door/run');
const { createBuyLists, createRuleSpend } = require('../src/harness-buylist');

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'door-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const purchase = (key, more = {}) => ({ id: idOf('h1', key), harnessId: 'h1', state: 'working', todo: 'follow', files: [], delivery: null, buyerAgent: 'one', jobId: `job-${key}`, ...more });
const mode = (file) => (fs.statSync(file).mode & 0o777).toString(8);

test('the book: a number for ever, a file that only its owner reads, and a damaged one is never taken for none', async (t) => {
  const dir = folder(t);
  const lines = [];
  const book = createBook({ dir });
  const p = book.create(purchase('a'));
  const file = path.join(dir, 'purchases', `${p.id}.json`);
  assert.deepEqual([mode(file), mode(path.dirname(file)), p.version], ['600', '700', 1]);
  assert.throws(() => book.create(purchase('a')), { code: 'EEXIST' });
  assert.notEqual(idOf('h1', 'a'), idOf('h2', 'a'));

  assert.equal(book.change(p.id, { state: 'working' }).version, 1, 'nothing changed');
  const later = book.whenLater(p.id, 1, 5000);
  assert.equal(book.change(p.id, { state: 'delivered' }).version, 2);
  await later;
  await book.whenLater(p.id, 1, 5000); // it is later already
  assert.equal(createBook({ dir }).get(p.id).state, 'delivered');

  fs.writeFileSync(file, '{"v":1,"id":');
  const again = createBook({ dir, log: (l) => lines.push(l) });
  assert.deepEqual([again.get(p.id), again.isDamaged(p.id), again.damaged(), lines.length], [null, true, [file], 1]);
  assert.throws(() => again.create(purchase('a')), { code: 'EEXIST' });
});

test('a file\'s name leads nowhere, a file that was changed isn\'t handed out, and all of it is gone 90 days after the end', async (t) => {
  const dir = folder(t);
  let time = Date.parse('2026-12-26T10:00:00Z');
  const book = createBook({ dir, now: () => time });
  const files = createFiles({ book, now: () => time });
  const p = book.create(purchase('a', { text: 'words', purpose: 'mine', begun: true }));
  const never = book.create(purchase('b', { state: 'expired', endedAt: new Date(time).toISOString(), text: 'words' }));
  const hire = (at, name = '../../../control.token') => ({
    fetch: async (into) => {
      fs.mkdirSync(into, { recursive: true });
      const file = at ?? path.join(into, 'saved');
      if (!at) fs.writeFileSync(file, 'work');
      return [{ path: file, name, size: 4, sha256: 'ab' }];
    },
  });
  fs.writeFileSync(path.join(dir, 'control.token'), 'abcd');
  await assert.rejects(files.save(p, { key: 'd1' }, hire(path.join(dir, 'control.token'))), { code: 'not_found' }, 'a path outside its folder');
  assert.deepEqual(book.get(p.id).files, []);

  assert.equal(await files.save(p, { key: 'd1' }, hire()), null);
  const now = () => book.get(p.id);
  assert.deepEqual(files.list(now()), [{ no: 1, name: '../../../control.token', safeName: 'saved', size: 4, sha256: 'ab' }]);
  const f = files.open(now(), '1');
  assert.equal(fs.readFileSync(f.fd, 'utf8'), 'work');
  fs.closeSync(f.fd);
  for (const no of ['0', '2', '../1', '__proto__']) assert.throws(() => files.open(now(), no), { code: 'not_found' }, no);

  const saved = path.join(book.filesOf(p.id), '1', 'saved');
  fs.appendFileSync(saved, 'x');
  assert.throws(() => files.open(now(), 1), { code: 'not_found' });
  fs.rmSync(saved);
  fs.symlinkSync(path.join(dir, 'control.token'), saved);
  assert.throws(() => files.open(now(), 1), { code: 'not_found' }, 'a link');

  // A second delivery has a folder of its own, and the first try of it that failed is used again.
  const full = { fetch: async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } };
  assert.equal(codes.reasonOf(await files.save(now(), { key: 'd2' }, full)), 'files_dont_fit');
  assert.equal(now().delivery.key, 'd1', 'nothing is noted before it is here');
  for (const [code, reason] of [['COMPUTE_PRICE', 'price_changed'], ['SELLER_PRICE_TIME', 'price_changed'], ['SELLER_LISTING_KIND', 'not_for_sale'], ['SELLER_LISTING_NOT_WORK', 'not_for_sale'], ['HIRE_KIND_NOT_YET', 'not_sealed']]) assert.equal(codes.reasonOf({ code }), reason, code);
  for (const code of ['HOST_ENDED', 'HOST_NOT_READY', 'HOST_BROKEN', 'OWNER_STOPPED', 'PAY_NOBODY', 'SELLER_PROGRAM_TOO_OLD']) assert.equal(codes.reasonOf({ code }), 'seller_unavailable', code);
  assert.equal(await files.save(now(), { key: 'd2' }, hire()), null);
  assert.deepEqual(now().delivery, { key: 'd2', round: 2 });

  book.change(p.id, { state: 'completed', endedAt: new Date(time).toISOString() });
  time += KEEP_MS - 1;
  files.sweep();
  assert.deepEqual([now().text, book.get(never.id).text], ['words', 'words']);
  time += 1;
  files.sweep();
  assert.deepEqual([now().text, now().purpose, now().files, now().state, fs.existsSync(book.filesOf(p.id))], [null, null, [], 'completed', false], 'an order stays known, so that its key never buys twice');
  assert.deepEqual([book.get(never.id), createBook({ dir }).get(never.id)], [null, null], 'what was never ordered is gone');
});

/** Junction41's list of jobs, and what it was asked. */
function scene(t, { hasNews, keys }) {
  const book = createBook({ dir: folder(t) });
  for (const key of keys) book.create(purchase(key));
  const x = { book, asked: [], woken: [], time: 0, jobs: keys.map((k) => ({ id: `job-${k}`, status: 'in_progress' })) };
  const client = { request: async (method, at) => { x.asked.push(at); const from = Number(/offset=(\d+)/.exec(at)[1]); return { data: x.jobs.slice(from, from + 100) }; } };
  x.follower = createFollower({ book, runner: { wake: (id) => x.woken.push(id) }, tools: { openBuyer: async () => ({ agent: { client } }) }, hasNews: () => hasNews, now: () => x.time });
  x.hour = async () => { for (let ms = 0; ms < 3600_000; ms += TICK_MS) { await x.follower.tick(); x.time += TICK_MS; } };
  return x;
}

test('an hour with 150 open purchases: Junction41 is asked every five minutes where it tells of news, every 30 seconds where not, and never once they are over', async (t) => {
  const keys = Array.from({ length: 150 }, (_, i) => String(i));
  const told = scene(t, { hasNews: true, keys });
  await told.hour();
  assert.equal(told.asked.length, 12 * 2, '150 hires are two pages');
  assert.equal(told.woken.length, 150, 'each is looked at once, and not again while nothing changes');
  told.jobs[7].status = 'delivered';
  await told.hour();
  assert.deepEqual(told.woken.slice(150), [idOf('h1', '7')]);
  assert.equal(told.follower.heard('job-3').id, idOf('h1', '3'));
  assert.equal(told.follower.heard('job-of-somebody'), null);

  const alone = scene(t, { hasNews: false, keys: ['a'] });
  await alone.hour();
  assert.equal(alone.asked.length, 120);
  alone.book.change(idOf('h1', 'a'), { state: 'completed' });
  alone.time += TICK_MS;
  await alone.hour();
  assert.equal(alone.asked.length, 120);
});

test('two purchases at the same moment, and money for one of them today: the owner is asked about the other', async (t) => {
  const dir = folder(t);
  const buylists = createBuyLists({ dir });
  buylists.put('h1', [{ effect: 'allow', kind: 'any', modes: ['once'], maxTotal: '1', dailyCap: '1.5' }]);
  const offer = { price: '1', fee: '0', total: '1.00000000', currency: 'VRSCTEST', sealed: true, terms: null, edition: null };
  const it = createDoor({
    dir, buylists, ruleSpend: createRuleSpend({ dir }), registry: null, buyerAgentOf: () => 'one', harnessRevoked: () => false, audit: () => {}, emit: () => {}, tools: {}, payMore: null, paymentOnFile: null,
    makeData: () => ({ offer: async () => offer, steps: { buy: async () => ({}) } }),
  });
  t.after(() => it.stop());
  const wish = (key) => ({ idempotencyKey: key, kind: 'data', seller: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', listingId: 'l', datasetId: 'd', whole: true, maxTotal: '1' });
  const both = await Promise.all([it.place('h1', wish('a')), it.place('h1', wish('b'))]);
  assert.deepEqual(both.map((p) => [p.state, p.reason, p.taken.length]), [['placed', null, 1], ['pending_approval', 'daily_cap', 0]]);
});

test('a refund that is late is waited for 30 days, and then the purchase is over and says so', (t) => {
  let time = Date.parse('2026-12-01T12:00:00Z');
  const told = [];
  const it = createDoor({
    dir: folder(t), buylists: null, ruleSpend: null, registry: null, buyerAgentOf: () => 'one', harnessRevoked: () => false, audit: () => {}, emit: (type, { state, reason }) => told.push([type, state, reason]), tools: {}, payMore: null, paymentOnFile: null,
    now: () => time,
  });
  t.after(() => it.stop());
  const p = it.book.create(purchase('a', { state: 'disputed', reason: 'refund_waits', lateSince: new Date(time).toISOString(), paid: [{ what: 'price', amount: '1.05000000', txid: 'ab' }], begun: true, taken: [{ ruleId: 'r', amount: '1.05', at: time }] }));
  time += 29.9 * 24 * 3600_000;
  it.tidy();
  assert.equal(it.book.get(p.id).state, 'disputed');
  time += 0.2 * 24 * 3600_000;
  it.tidy();
  const { state, reason, endedAt, taken } = it.book.get(p.id);
  assert.deepEqual([state, reason, endedAt, taken.length, told], ['ended', 'refund_waits', new Date(time).toISOString(), 1, [['purchase.ended', 'ended', 'refund_waits']]], 'it was paid, so the day keeps its sum');
});

test('a step that fails is tried again, later each time; two purchases of one sovagent pay one after the other; a stop begins nothing', async (t) => {
  const book = createBook({ dir: folder(t) });
  const timers = [];
  const log = [];
  let paying = 0;
  let most = 0;
  let fails = 3;
  const steps = {
    follow: async () => { if (fails) { fails -= 1; throw Object.assign(new Error('Translate this letter'), { code: 'AWAY' }); } return {}; },
    buy: async (p) => { paying += 1; most = Math.max(most, paying); await new Promise((go) => { setImmediate(go); }); paying -= 1; book.change(p.id, { todo: 'follow' }); return {}; },
  };
  let open = true;
  const runner = createPurchaseRunner({ book, steps, money: new Set(['buy']), enter: () => (open ? () => {} : null), log: (l) => log.push(l), setTimer: (fn, ms) => { timers.push([fn, ms]); return {}; }, clearTimer: () => {}, now: () => 0 });
  const a = book.create(purchase('a'));
  await runner.goOn(a.id);
  await runner.goOn(a.id);
  await runner.goOn(a.id);
  assert.deepEqual([timers.map(([, ms]) => ms).slice(0, 1), fails], [[5000], 0]);
  assert.ok(log.every((l) => l.includes('AWAY') && !l.includes('letter')), 'no text in the log');

  const two = ['b', 'c'].map((k) => book.create(purchase(k, { todo: 'buy' })));
  await Promise.all(two.map((p) => runner.goOn(p.id)));
  assert.deepEqual([most, two.map((p) => book.get(p.id).todo)], [1, ['follow', 'follow']]);
  open = false;
  const d = book.create(purchase('d', { todo: 'buy' }));
  await runner.goOn(d.id);
  assert.equal(book.get(d.id).todo, 'buy', 'nothing is paid while it stops');
});

test('docs/local-door.md has each word of the door with its sentence in the rules, and no other', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'docs', 'local-door.md'), 'utf8');
  const linesOf = (title) => page.split(`\n## ${title}\n`)[1].split('\n## ')[0].split('\n').filter((l) => l.startsWith('| `'));
  assert.deepEqual(linesOf('States'), Object.entries(door.states).flatMap(([name, { what, whatRented }]) => [`| \`${name}\` | ${what} |`, ...(whatRented ? [`| \`${name}\`, of a computer or a model | ${whatRented} |`] : [])]));
  assert.ok(door.states.delivered.whatRented);
  assert.deepEqual(linesOf('Reasons'), Object.entries(door.reasons).map(([name, what]) => `| \`${name}\` | ${what} |`));
  assert.deepEqual(linesOf('Why a seller said no'), Object.entries(door.causes).map(([name, what]) => `| \`${name}\` | ${what} |`));
  assert.deepEqual(linesOf('Reviews'), Object.entries(door.reviews).map(([name, { what }]) => `| \`${name}\` | ${what} |`));
  assert.deepEqual(linesOf('Codes of a call'), Object.entries(door.callCodes).map(([name, { status, what }]) => `| \`${name}\` | ${status} | ${what} |`));
});
