'use strict';
/** What a purchase of the local door paid stays paid, whatever Junction41 says of its hire, and the sum of a day counts each purchase once. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createDoorScene, once } = require('./helpers/door-scene');

const COIN = 100_000_000;
/** What counts for today, in coins, of all rules together. */
const today = (x) => {
  const { days } = JSON.parse(fs.readFileSync(path.join(x.dir, 'buylist-spend.json'), 'utf8'));
  return Object.values(days).flatMap((d) => Object.values(d)).reduce((sum, n) => sum + Number(n), 0) / COIN;
};
const down = ({ at }) => (at.endsWith('/payment-combined') ? { status: 503, code: 'DOWN' } : undefined);
const attention = async (x) => (await x.owner('GET /v1/owner/attention')).data.items;

test('the payment is out and couldn\'t be told, and Junction41 ends the hire as unpaid: it is told, and the owner sees what is owed back', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  x.front = down;
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  await x.until(async () => x.broadcasts.length === 1 && (await x.get(id)).state === 'paying', () => 'it was never paid');
  const { jobId } = await x.get(id);
  await x.shut();
  x.job(jobId).status = 'cancelled';
  const tells = () => x.hits.filter((at) => at.endsWith('/payment-combined')).length;
  const before = tells();
  await x.open();
  await x.until(async () => tells() > before || (await x.get(id)).state !== 'paying', () => 'it wasn\'t told again');
  assert.deepEqual([(await x.get(id)).state, today(x)], ['paying', 1.05], 'while it can\'t be told, nothing says that nothing was paid');
  x.front = null;
  await x.shut();
  await x.open();
  const p = await x.goesTo(id, 'ended', 'refused', 'working', 'needs_owner');
  assert.deepEqual([p.state, p.reason, p.spent, x.broadcasts.length, today(x)], ['ended', 'expired_unpaid', '1.05000000', 1, 1.05]);
  const { paid } = (await x.owner(`GET /v1/owner/purchases/${id}`)).data;
  assert.deepEqual([paid.length, paid[0].amount, paid[0].txid], [1, '1.05000000', x.job(jobId).txid]);
  const [item] = (await attention(x)).filter((i) => i.id === id);
  assert.deepEqual([item.amount, item.currency], ['1.05000000', 'VRSCTEST']);
  assert.match(item.text, /owed back/);
  assert.ok(!fs.readFileSync(path.join(x.dir, 'harness-events.jsonl'), 'utf8').includes('"refused"'));
});

test('Junction41 refuses the payment for good, because the hire ended before it: it is over, and what was paid is said', async (t) => {
  const x = await createDoorScene(t);
  await x.open();
  x.front = ({ at }) => {
    if (!at.endsWith('/payment-combined')) return undefined;
    for (const [, job] of x.j41.jobs) job.status = 'cancelled';
    return { status: 409, code: 'JOB_NOT_PAYABLE' };
  };
  const { id } = await x.does('POST /v1/harness/purchases', x.wish('a'));
  const p = await x.goesTo(id, 'ended', 'refused', 'needs_owner');
  assert.deepEqual([p.state, p.reason, p.spent, today(x), new Set(x.broadcasts).size], ['ended', 'expired_unpaid', '1.05000000', 1.05, 1]);
  assert.equal((await attention(x)).filter((i) => i.id === id).length, 1);
});

test('a purchase that is refused at the last look before its order gives back its own part of the day, once', async (t) => {
  const x = await createDoorScene(t, { rules: [{ effect: 'allow', kind: 'any', modes: ['once'], maxTotal: '2', dailyCap: '2.2' }] });
  await x.open();
  const a = await x.does('POST /v1/harness/purchases', x.wish('a'));
  await x.goesTo(a.id, 'delivered');
  await x.shut();
  await x.open({ kill: 'write 2 before', files: '/purchases/pur_[0-9a-f]+\\.json$|/buylist-spend\\.json$' });
  await x.buy('b').catch(() => null);
  await x.until(() => x.dead, () => 'b was ordered');
  const folder = path.join(x.dir, 'purchases');
  const file = fs.readdirSync(folder).filter((f) => f.endsWith('.json') && !f.startsWith(a.id)).map((f) => path.join(folder, f))[0];
  const b = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([b.state, b.begun, b.taken.length, today(x)], ['placed', false, 1, 2.1]);
  fs.writeFileSync(file, JSON.stringify({ ...b, judgedAt: b.judgedAt - 300_000 })); // five minutes went by
  x.listing = { price: 3 };
  await x.open();
  const p = await x.goesTo(b.id, 'refused', 'pending_approval', 'working');
  assert.deepEqual([p.state, p.reason, today(x)], ['refused', 'over_max_total', 1.05], 'what the first one paid still counts');
  x.listing = {};
  const c = await x.does('POST /v1/harness/purchases', x.wish('c'));
  const d = await x.does('POST /v1/harness/purchases', x.wish('d'));
  assert.deepEqual([c.state, d.state, d.reason], ['placed', 'pending_approval', 'daily_cap']);
});
