'use strict';
// A seller of datasets, as `j41-dispatcher start` runs it: an order is answered by itself, by whichever way it is heard.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { rig, sleep, I } = require('./lib/rig.js');
const { buildLocalCatalog } = require('../../src/datasets-cli');
const sale = require('../helpers/sale-world');

/** A dispatcher that sells the dataset `apples`, and a buyer. `pollMs`: how often it polls; without it, at its start only. */
async function shop(t, name, { pollMs, who = ['data'], config = '', ...options } = {}) {
  const r = await rig(name, {
    who, ...options,
    tune: ({ dir }) => fs.appendFileSync(path.join(dir, 'config.toml'), `${pollMs ? `[poll]\ninterval_ms = ${pollMs}\n` : ''}${config}`),
  });
  t.after(() => r.close());
  const buyer = sale.newBuyer('bob');
  r.j.byI.set(buyer.iAddress, buyer);
  const world = { agent: r.A.data, agentDir: path.join(r.dir, 'agents', 'agent-data'), j41: r.j.sales, buyer };
  /** An order, as Junction41 has it. `say`: the webhook about it too. */
  r.order = async ({ say = true, ...more } = {}) => {
    const job = await sale.hire(world, { ...more, change: (view) => { view.serviceId = 'svc-data-1'; } });
    if (say) await r.say('job.requested', job);
    return job;
  };
  r.say = (event, job, data) => r.j.emitJob(event, I.data, job.view.id, data);
  r.sealed = (job, ms = 20_000) => r.until(() => job.view.sale.stage === 'sealed', ms, 'the sale to be sealed');
  r.sealsOf = (job) => r.j.sales.seals.filter(({ id }) => id === job.view.id).length;
  /** The buyer has paid, and Junction41 has released the parts. */
  r.release = (job) => {
    Object.assign(job.view, { status: 'delivered', payment: { ...job.view.payment, verified: true, txid: 'aa'.repeat(32) } });
    job.view.sale.stage = 'released';
    job.view.timestamps.delivered = new Date().toISOString();
    return r.say('job.released', job, { buyerVerusId: buyer.iAddress });
  };
  r.events = (type) => fs.readFileSync(path.join(r.dir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.type === type);
  /** Nothing was accepted, and no work was begun. */
  r.nothingStarted = () => {
    assert.deepEqual(r.j.accepts, []);
    assert.deepEqual(r.j.hits.filter((hit) => /\/(accept|deliver)$/.test(hit)), []);
    const jobs = path.join(r.dir, 'jobs');
    assert.deepEqual(fs.existsSync(jobs) ? fs.readdirSync(jobs).filter((f) => !f.startsWith('_')) : [], []);
    assert.deepEqual(r.grep(/awaiting payment|📥 New job|not owned by this agent/), []);
  };
  return r;
}

const colours = async (job) => Buffer.from((await sale.openSale(job)).content).toString().split('\n').filter(Boolean).map((line) => JSON.parse(line).color);

test('an order is answered when the webhook says it, when the program starts, and once when both say it at once', async (t) => {
  const r = await shop(t, 'sale-ways', { pollMs: 1000 });
  // While the program is away.
  const first = await r.order({ say: false, question: { buy: 'rows', where: [{ field: 'color', op: 'eq', value: 'red' }] } });
  await r.start();
  await r.sealed(first);
  assert.deepEqual(await colours(first), ['red', 'red']);

  // The parts are slow: polls come in the middle of it, and the webhook comes twice.
  r.j.sales.before = async (what) => { if (what === 'part') await sleep(2500); };
  const second = await r.order();
  await Promise.all([r.say('job.requested', second), r.say('job.requested', second)]);
  await r.sealed(second);
  await sleep(1500);
  for (const job of [first, second]) {
    assert.equal(r.sealsOf(job), 1);
    assert.equal(r.events('job.accepted').filter(({ jobId }) => jobId === job.view.id).length, 1);
  }
  r.nothingStarted();
  // A sale allows no address for refunds: the owner's approval of one does.
  assert.equal(fs.existsSync(path.join(r.home, '.j41', 'financial-allowlist.json')), false);

  // Paid: said once, by the webhook and by every poll after it, and by a program that starts later.
  await r.release(second);
  await sleep(1500);
  await r.say('job.released', second, { buyerVerusId: second.view.buyerVerusId });
  const { amount, currency } = second.view;
  const said = (lines) => r.grep(new RegExp(`${second.view.id}: sold for ${amount} ${currency}`)).length === lines;
  assert.ok(said(1), r.out.slice(-2000));
  await r.kill();
  await r.start();
  await sleep(1500);
  assert.ok(said(0), 'it was said before the restart');
  assert.deepEqual(r.events('job.released').map((e) => [e.jobId, e.agentId, e.buyerVerusId, e.amount, e.currency]),
    [[second.view.id, 'agent-data', second.view.buyerVerusId, amount, currency]]);
  r.nothingStarted();
});

test('only the webhook says it: the sale isn\'t left to the next poll', async (t) => {
  const r = await shop(t, 'sale-webhook');
  await r.start();
  const job = await r.order();
  await r.sealed(job);
  assert.equal(r.sealsOf(job), 1);
  r.nothingStarted();
});

test('a program without webhooks answers by its polls alone', async (t) => {
  const r = await shop(t, 'sale-poll', { pollMs: 1000, webhook: false });
  await r.start();
  const job = await r.order({ say: false });
  await r.sealed(job);
  await r.release(job);
  await r.until(() => r.grep(/: sold for /).length === 1, 5000, 'the sale to be said');
  assert.equal(r.sealsOf(job), 1);
  r.nothingStarted();
});

test('a program that is killed in the middle of a sale goes on with it when it starts again', async (t) => {
  const r = await shop(t, 'sale-kill');
  await r.start();
  r.j.sales.before = async (what) => { if (what === 'part') await sleep(60_000); };
  const job = await r.order();
  await r.until(() => r.j.sales.hits.some((hit) => hit.startsWith('part')), 20_000, 'the first part');
  await r.kill();
  r.j.sales.before = async () => {};
  await r.start();
  await r.sealed(job);
  assert.deepEqual([r.sealsOf(job), await colours(job)], [1, ['red', 'green', 'red']]);
  r.nothingStarted();
});

test('Junction41 finds the data wrong: it is sent again once, though the event comes twice and the program is killed over it', async (t) => {
  const r = await shop(t, 'sale-again', { pollMs: 1000 });
  await r.start();
  const job = await r.order({ question: { buy: 'rows', where: [{ field: 'color', op: 'eq', value: 'red' }] } });
  await r.sealed(job);
  await r.release(job);
  const heard = sale.askAgain(job);
  let isSlow = true;
  r.j.sales.before = async (what, id, no) => { if (isSlow && no === '2/1') await sleep(60_000); };
  await Promise.all([r.say('job.delivery_check_failed', job, heard), r.say('job.delivery_check_failed', job, heard)]);
  await r.until(() => r.j.sales.hits.some((hit) => hit.endsWith(' 2/1')), 20_000, 'the first part of the second delivery');
  assert.match(r.out, /isn't what was sold \(ORDER\)\. This program makes it ready again from the edition that was sold/);
  await r.kill();
  isSlow = false;
  await r.start();
  await r.until(() => job.view.sale.deliveryNumber === 2, 20_000, 'the second delivery');
  assert.deepEqual([await colours(job), job.view.status], [['red', 'red'], 'delivered']);
  await r.say('job.delivery_check_failed', job, heard);
  await sleep(2500);
  assert.equal(r.sealsOf(job), 2);
  assert.equal(new Set(r.j.sales.puts.filter((p) => p.delivery === 2).map((p) => `${p.no} ${p.sha256}`)).size, job.manifest.parts.length);
  assert.deepEqual([r.events('job.delivered_again').length, r.events('job.released').length], [1, 1]);
  r.nothingStarted();

  // Without the event, by its polls. And nobody can offer it by hand.
  const second = await r.order({ question: { buy: 'rows', where: [], limit: 1 } });
  await r.sealed(second);
  await r.release(second);
  sale.askAgain(second);
  await r.until(() => second.view.sale.deliveryNumber === 2, 20_000, 'the second delivery, by the poll');
  const offer = await r.cli('respond-dispute', second.view.id, '--agent', 'agent-data', '--action', 'rework', '--message', 'once more', '--yes');
  assert.deepEqual([offer.code, r.j.hits.filter((hit) => hit.includes('/dispute/respond'))], [1, []]);
  assert.match(offer.out, /DATASET_SALE_AUTOMATIC: the data of a sale isn't offered again by hand, and nothing was sent/);
});

test('an order that waits: the seller reads why, in the status, in the health, and when they try to accept it by hand', async (t) => {
  const r = await shop(t, 'sale-waits', { pollMs: 1000 });
  await r.start();
  r.j.sales.before = async (what) => (what === 'part' ? { status: 507, code: 'STORAGE_FULL' } : undefined);
  const job = await r.order();
  const { id } = job.view;
  await r.until(() => r.grep(/no room for the data/).length > 0, 20_000, 'the wait');

  const status = await r.cli('status');
  assert.match(status.out, /Orders for datasets being answered: 1\n/);
  assert.ok(status.out.includes(`${id} (agent-data): It waits: Junction41 has no room for the data at the moment.`), status.out);
  const health = await (await fetch(`http://127.0.0.1:${r.ports.health}/health`)).json();
  assert.deepEqual([health.summary.sales_waiting, health.salesWaiting[0].jobId, health.salesWaiting[0].why], [1, id, 'STORAGE_FULL']);

  const accept = await r.cli('accept-job', 'agent-data', id);
  assert.equal(accept.code, 1);
  assert.match(accept.out, /DATASET_SALE_AUTOMATIC/);
  assert.match(accept.out, /It waits: Junction41 has no room for the data at the moment/);
  r.nothingStarted();
});

test('100 MB are prepared and sent while contracts are served: no call waits for it', async (t) => {
  const r = await shop(t, 'sale-big', { who: ['data', 'buyer'] });
  const agentDir = path.join(r.dir, 'agents', 'agent-data');
  const config = JSON.parse(fs.readFileSync(path.join(agentDir, 'agent-config.json')));
  const text = 'x'.repeat(1000);
  fs.writeFileSync(path.join(agentDir, 'big.jsonl'), Array.from({ length: 100_000 }, (_, n) => `${JSON.stringify({ n, text })}\n`).join(''));
  config.datasets.push({ id: 'big', file: 'big.jsonl', title: 'Big', edition: 1, fields: [{ name: 'n', type: 'number' }], whole_price: { currency: 'VRSCTEST', amount: '5' } });
  fs.writeFileSync(path.join(agentDir, 'agent-config.json'), JSON.stringify(config));
  const built = await buildLocalCatalog({ agentDir });
  fs.writeFileSync(path.join(agentDir, 'datasets', 'catalog.json'), built.bytes);

  await r.start();
  await r.harness([r.rule('data')]);
  const { contract } = await r.bought('data', { alias: 'd1', deposit: '1', budget: '2' });
  const waits = async (isOver) => {
    const took = [];
    while (!isOver(took)) {
      const at = performance.now();
      assert.equal((await r.query(contract.nonce)).status, 200);
      took.push(performance.now() - at);
      await sleep(15);
    }
    return took;
  };
  await waits((took) => took.length === 50); // warm
  const without = await waits((took) => took.length === 150);
  // Junction41 is in this process, and the calls go through it: it takes the parts without keeping them waiting.
  r.j.sales.before = async (what, id, no, body) => {
    if (what !== 'part') return undefined;
    const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', body)).toString('hex');
    r.j.sales.jobs.get(id).parts.set(Number(no), { sha256, bytes: body });
    return { status: 201, data: { deliveryNumber: 1, no: Number(no), bytes: body.length, sha256 } };
  };
  // A sale that holds up a call does it every time; a busy machine only now and then. So one of three sales has to go by unnoticed.
  const said = [];
  for (let isNoticed = true; isNoticed && said.length < 3;) {
    const job = await r.order({ dataset: 'big', question: { buy: 'whole' } });
    const during = await waits(() => job.view.sale.stage === 'sealed');
    without.push(...await waits((took) => took.length === 150)); // the machine may have become busier meanwhile
    const [most, mostWithout] = [during, without].map((took) => Math.max(...took));
    said.push(`${job.view.sale.bytes} bytes in ${[...job.parts].length} parts; ${during.length} calls, the longest ${most.toFixed(0)} ms, without a sale ${mostWithout.toFixed(0)} ms`);
    t.diagnostic(said.at(-1));
    assert.ok(job.view.sale.bytes > 100e6 && during.length > 50);
    isNoticed = most >= mostWithout + 100;
    if (isNoticed && said.length === 3) assert.fail(said.join('\n'));
  }
});

test('accept-job for an order that nobody looked at, and for one that has ended', async (t) => {
  const r = await shop(t, 'sale-accept');
  const job = await r.order({ say: false });
  const fresh = await r.cli('accept-job', 'agent-data', job.view.id);
  assert.equal(fresh.code, 1);
  assert.match(fresh.out, /DATASET_SALE_AUTOMATIC/);
  assert.match(fresh.out, /The dispatcher must be running/);
  Object.assign(job.view, { status: 'cancelled' });
  job.view.sale.stage = 'unanswered';
  const ended = await r.cli('accept-job', 'agent-data', job.view.id);
  assert.match(ended.out, /The order is cancelled, so there is nothing left to answer/);
  assert.doesNotMatch(ended.out, /must be running/);
  r.nothingStarted();
  assert.doesNotMatch((await r.cli('status')).out, /Orders for datasets/);
});

test('doctor says whether the chain can be read that the buyers\' signatures are checked on', async (t) => {
  const r = await shop(t, 'sale-doctor');
  const check = async () => {
    const { out } = await r.cli('doctor', '--json');
    return JSON.parse(out.slice(out.indexOf('{'))).checks.find(({ id }) => id === 'sales.chain-source');
  };
  const { status, detail } = await check();
  assert.equal(status, 'pass', detail);
  r.j.opts.node = 'down';
  const down = await check();
  assert.equal(down.status, 'fail');
  assert.match(down.detail, /^orders for your datasets wait, .*\[chain\] rpc_url/);
  fs.rmSync(path.join(r.dir, 'agents', 'agent-data', 'datasets', 'catalog.json'));
  assert.equal(await check(), undefined, 'who sells no dataset reads nothing about it');
});
