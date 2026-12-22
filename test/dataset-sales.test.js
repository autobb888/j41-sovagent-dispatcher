'use strict';
// What the program needs around the answering of orders: what the seller reads of them, and the deleting of old files.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createSales, saleStandsAt, openSaleLines } = require('../src/dataset-sales');

const HOUR = 3600 * 1000;
const NOW = Date.parse('2026-12-17T12:00:00Z');
const AGENT = { id: 'shop', iAddress: 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x' };

function setUp(t) {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sales-'));
  const dir = path.join(agentDir, 'datasets', 'sales');
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
  const clock = { at: NOW };
  const said = [];
  const events = [];
  const seen = new Set();
  const sales = createSales({
    agents: () => [AGENT], agentDir: () => agentDir, client: () => null, keyChecker: () => null, sign: () => '', network: 'verustest', scanGate: {},
    bus: { emitEvent: (type, data) => events.push([type, data]) }, log: (line) => said.push(line), now: () => new Date(clock.at),
    firstTime: (jobId) => !seen.has(jobId) && Boolean(seen.add(jobId)),
  });
  /** A sale's file, `hours` after its last step, and the folder that an open one has. */
  const put = (step, hours = 0, more = {}, isOpen = false) => {
    const jobId = crypto.randomUUID();
    const at = new Date(clock.at - hours * HOUR);
    fs.writeFileSync(path.join(dir, `${jobId}.json`), JSON.stringify({ v: 1, jobId, agentId: AGENT.id, step, at: at.toISOString(), since: at.toISOString(), dataset: 'apples', edition: 1, ...more }));
    fs.utimesSync(path.join(dir, `${jobId}.json`), at, at);
    if (isOpen) fs.mkdirSync(path.join(dir, jobId));
    return jobId;
  };
  return { agentDir, dir, clock, said, events, sales, put, names: () => fs.readdirSync(dir).sort() };
}

test('the files of finished sales go by themselves: at the program\'s start, and every 6 hours', async (t) => {
  const w = setUp(t);
  const old = w.put('posted', 11 * 24);
  const young = w.put('posted', 9.5 * 24);
  w.sales.tidy();
  await w.sales.idle();
  assert.deepEqual(w.names(), [`${young}.json`], `${old} went`);
  const another = w.put('declined', 11 * 24);
  w.clock.at += 5.9 * HOUR;
  w.sales.tidy();
  await w.sales.idle();
  assert.ok(w.names().includes(`${another}.json`), 'not with every poll: there may be 100,000');
  w.clock.at += 0.2 * HOUR;
  w.sales.tidy();
  await w.sales.idle();
  assert.deepEqual(w.names(), [`${young}.json`]);
  assert.deepEqual(w.said, []);
});

test('the disputes are heard before anything is deleted: what the buyer complains about stays, and so does everything of an agent whose disputes nobody named', async (t) => {
  const w = setUp(t);
  const [old, disputed] = [w.put('posted', 11 * 24), w.put('posted', 11 * 24)];
  w.sales.tend();
  await w.sales.idle();
  assert.equal(w.names().length, 2, 'nothing goes before Junction41 has said what is disputed');
  w.sales.tidy(new Set([AGENT.id]));
  await w.sales.idle();
  assert.equal(w.names().length, 2);
  w.clock.at += 7 * HOUR;
  w.sales.disputed(AGENT, disputed);
  w.sales.tidy(new Set());
  await w.sales.idle();
  assert.deepEqual(w.names(), [`${disputed}.json`], `${old} went`);
  // The complaint is over, and nobody names it any more.
  w.clock.at += 7 * HOUR;
  w.sales.tidy();
  await w.sales.idle();
  assert.deepEqual(w.names(), []);
});

test('the clock was set back: the files are looked through all the same', async (t) => {
  const w = setUp(t);
  w.sales.tidy();
  await w.sales.idle();
  w.clock.at -= 30 * 24 * HOUR;
  const old = w.put('posted', 11 * 24);
  w.sales.tidy();
  await w.sales.idle();
  assert.deepEqual(w.names(), [], old);
});

test('an order that came only half is said once, until it came whole', async (t) => {
  const w = setUp(t);
  const jobId = crypto.randomUUID();
  for (let i = 0; i < 3; i += 1) w.sales.notNow(jobId);
  assert.equal(w.said.length, 1);
  assert.match(w.said[0], new RegExp(`^\\[Sale\\] ${jobId}: .*next poll`));
  w.sales.offer(AGENT, { id: jobId });
  w.sales.notNow(jobId);
  assert.equal(w.said.length, 2);
});

test('a file that can\'t be read stops the deleting, and the seller reads it once, until it was good again', async (t) => {
  const w = setUp(t);
  const old = w.put('posted', 11 * 24);
  const damaged = path.join(w.dir, `${crypto.randomUUID()}.json`);
  const clean = async () => { w.clock.at += 7 * HOUR; w.sales.tidy(); await w.sales.idle(); };
  const damage = () => { fs.writeFileSync(damaged, '{"v":1'); fs.utimesSync(damaged, new Date(w.clock.at), new Date(w.clock.at)); };
  damage();
  await clean();
  await clean();
  assert.ok(w.names().includes(`${old}.json`));
  assert.equal(w.said.length, 1, w.said.join('\n'));
  assert.match(w.said[0], /finished sales of shop can't be deleted.*datasets\/sales\/.*\.json/);
  assert.ok(!w.said[0].includes(w.agentDir), 'the path as the seller knows it');
  fs.rmSync(damaged);
  await clean();
  assert.ok(!w.names().includes(`${old}.json`));
  damage();
  await clean();
  assert.equal(w.said.length, 2);
});

test('for an agent that never sold a dataset no thread is started: a dispatcher may have a hundred of them', async (t) => {
  const w = setUp(t);
  fs.rmSync(path.join(w.agentDir, 'datasets'), { recursive: true });
  let threads = 0;
  const count = () => { threads += 1; };
  process.on('worker', count);
  t.after(() => process.off('worker', count));
  w.sales.tidy();
  await w.sales.idle();
  assert.deepEqual([threads, w.said, fs.existsSync(path.join(w.agentDir, 'datasets'))], [0, [], false]);
});

test('a sale is said to be sold once, for what the buyer signed', (t) => {
  const w = setUp(t);
  const price = { currency: 'VRSCTEST' };
  const rows = w.put('posted', 1, { order: { terms: { buy: 'rows', rows: 30, price: '0.01' } }, record: { pricing: { ...price, amount: '0.01' }, wholePrice: { currency: 'OTHER', amount: '9' } } });
  const whole = w.put('posted', 1, { order: { terms: { buy: 'whole', rows: 30, price: '9' } }, record: { pricing: { currency: 'OTHER', amount: '0.01' }, wholePrice: { ...price, amount: '9' } } });
  const withoutFile = crypto.randomUUID();
  for (const jobId of [rows, rows, whole, withoutFile, withoutFile]) w.sales.sold(AGENT, jobId, { buyerVerusId: 'iBuyer' });
  assert.deepEqual(w.events, [
    ['job.released', { jobId: rows, agentId: 'shop', buyerVerusId: 'iBuyer', amount: 0.3, currency: 'VRSCTEST' }],
    ['job.released', { jobId: whole, agentId: 'shop', buyerVerusId: 'iBuyer', amount: 9, currency: 'VRSCTEST' }],
    ['job.released', { jobId: withoutFile, agentId: 'shop', buyerVerusId: 'iBuyer', amount: undefined, currency: undefined }],
  ]);
  assert.match(w.said[0], new RegExp(`${rows}: sold for 0.3 VRSCTEST\\.`));
  assert.match(w.said[2], new RegExp(`${withoutFile}: sold\\. `));
  assert.equal(w.said.length, 3);
});

test('data that was sent again isn\'t sold a second time', (t) => {
  const w = setUp(t);
  const jobId = w.put('posted', 1, { delivery: 2 });
  w.sales.sold(AGENT, jobId, { buyerVerusId: 'iBuyer', deliveryNumber: 2 }); // the event
  w.sales.sold(AGENT, w.put('posted', 1), { buyerVerusId: 'iBuyer', sale: { deliveryNumber: 2 } }); // the job, by a poll
  assert.deepEqual([w.events, w.said], [[], []]);
});

test('how a sale stands, in a sentence for who wants to accept it by hand', (t) => {
  const w = setUp(t);
  const at = (jobId) => saleStandsAt(w.agentDir, 'shop', jobId);
  assert.match(at(crypto.randomUUID()), /dispatcher must be running.*sales-mode shop.*allowlist shop/);
  assert.match(at(w.put('posted')), /stored and signed for/);
  assert.match(at(w.put('declined', 0, { reason: 'edition_gone' })), /declined \(edition_gone\)/);
  assert.match(at(w.put('declining', 0, { reason: 'edition_gone' }, true)), /declined \(edition_gone\)/);
  assert.match(at(w.put('over')), /ended before/);
  assert.match(at(w.put('posted', 0, { delivery: 2 })), /sent again after the buyer's complaint, and the buyer has it/);
  assert.match(at(w.put('over', 0, { delivery: 2, end: 'defaulted' })), /wasn't sent again\. If you owe the buyer for it, `j41-dispatcher refunds list` shows it/);
  assert.equal(at(w.put('sealed', 0, {}, true)), 'It is being answered.');
  assert.equal(at(w.put('checked', 0, { waiting: { why: 'DISK_FULL', detail: 'ENOSPC' } }, true)), 'It waits: the disk is full. Make room on it.');
  assert.equal(at(w.put('checked', 0, { waiting: { why: 'constructor' } }, true)), 'It is being answered.', 'a cause that a newer version wrote');
  const noFile = crypto.randomUUID();
  fs.mkdirSync(path.join(w.dir, noFile));
  assert.equal(at(noFile), 'It is being answered.');
});

test('the orders that are open, one line each: none that is done, though its folder is still there', (t) => {
  const w = setUp(t);
  w.put('posted');
  w.put('posted', 0, {}, true);
  const open = w.put('checked', 0, { waiting: { why: 'DISK_FULL', detail: 'ENOSPC' } }, true);
  assert.deepEqual(openSaleLines(w.agentDir, 'shop'), [`${open} (shop): It waits: the disk is full. Make room on it.`]);
  fs.chmodSync(w.dir, 0);
  const unreadable = openSaleLines(w.agentDir, 'shop');
  fs.chmodSync(w.dir, 0o700);
  assert.match(unreadable.join('\n'), /^The sales of shop can't be read \(EACCES.*\)\.$/);
  fs.rmSync(w.dir, { recursive: true });
  assert.deepEqual(openSaleLines(w.agentDir, 'shop'), []);
  fs.writeFileSync(w.dir, '');
  assert.deepEqual(openSaleLines(w.agentDir, 'shop').length, 0, 'a file in the place of the folder: nothing was sold');
});
