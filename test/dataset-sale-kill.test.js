'use strict';
/**
 * Part 3 of SovData sales, Task 7a: the seller's program as a process of its own. It is killed (SIGKILL) at every point of
 * a sale, and started again. One seal stands, with data that the buyer can open, and once the parts are on the disk no
 * others are made. And a sale of 100 MB doesn't hold up the rest of the program.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkContent } = require('@junction41/sovagent-sdk/sovdata');
const { hashes } = require('../src/sovdata-hashes');
const { createWorld, publish, hire, openSale, release, askAgain, rowsTo } = require('./helpers/sale-world');

const CHILD = path.join(__dirname, 'helpers', 'sale-seller-child.js');
const RED = { buy: 'rows', where: [{ field: 'color', op: 'eq', value: 'red' }] };

async function setUp(t, content = rowsTo(1000)) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sale-kill-'));
  const world = await createWorld(root);
  t.after(async () => {
    await world.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await publish(world.agentDir, [{ id: 'apples', content, price: '0.001' }]);
  return world;
}

/** One life of the program: it hears of the hires that still wait for it, as a poll does. {signal, code, events, longest}. */
async function live({ agent, agentDir, j41, chain }, { killAt = null, hasStarted = () => {} } = {}) {
  const jobs = [...j41.jobs.values()].map((j) => j.view).filter((v) => v.sale.stage === 'hired');
  const disputed = [...j41.jobs.values()].filter(({ view }) => view.status === 'rework').map(({ view }) => [view.id, view.sale.deliverAgainBy]);
  const child = spawn(process.execPath, [CHILD, JSON.stringify({ agent, agentDir, j41Url: j41.url, chainUrl: chain.url, jobs, disputed, killAt })], { stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  child.stdout.on('data', (text) => { said += text; });
  hasStarted(child);
  const [code, signal] = await once(child, 'close');
  const lines = said.split('\n').filter(Boolean);
  return { code, signal, events: lines.filter((l) => l.startsWith('job.')), longest: Number(lines.at(-1)) };
}

const RED_ROWS = rowsTo(1000).split('\n').filter((l) => l.includes('"red"')).map((l) => `${l}\n`).join('');

async function isDelivered(world, job, why) {
  assert.deepEqual([job.view.sale.stage, world.j41.seals.length], ['sealed', 1], why);
  assert.equal(Buffer.from((await openSale(job)).content).toString(), RED_ROWS, why);
  const sales = path.join(world.agentDir, 'datasets', 'sales');
  assert.equal(fs.existsSync(path.join(sales, job.view.id)), false, why);
  assert.equal(JSON.parse(fs.readFileSync(path.join(sales, `${job.view.id}.json`), 'utf8')).step, 'posted', why);
}
/** Each part was sent with one content only. */
const sentOnce = (world) => new Set(world.j41.puts.map((p) => `${p.no} ${p.sha256}`)).size === 2;

test('killed at a piece of work for the disk', async (t) => {
  const save = (step, when) => ({ what: 'save', step, when });
  for (const killAt of [
    save('checked', 'before'), save('checked', 'after'),
    { what: 'seal', when: 'before' }, { what: 'seal', when: 'during', ms: 20 }, { what: 'seal', when: 'during', ms: 150 }, { what: 'seal', when: 'after' },
    save('sealed', 'before'), save('sealed', 'after'), save('uploaded', 'before'), save('uploaded', 'after'),
    save('posted', 'before'), save('posted', 'after'),
  ]) {
    const why = JSON.stringify(killAt);
    const world = await setUp(t);
    const job = await hire(world, { question: RED });
    assert.equal((await live(world, { killAt })).signal, 'SIGKILL', why);
    const { code, events } = await live(world);
    assert.equal(code, 0, why);
    await isDelivered(world, job, why);
    assert.equal(sentOnce(world), true, why);
    assert.deepEqual(events, killAt.step === 'posted' && killAt.when === 'after' ? [] : ['job.accepted'], why);
    // And a third one has nothing to do.
    const hits = world.j41.hits.length;
    assert.deepEqual((await live(world)).events, [], why);
    assert.equal(world.j41.hits.length, hits, why);
  }
});

test('killed when Junction41 has a request, before or after it has done it', async (t) => {
  for (const [when, what, no] of [['before', 'part', '1'], ['after', 'part', '1'], ['before', 'part', '2'], ['after', 'part', '2'], ['before', 'seal'], ['after', 'seal']]) {
    const why = [when, what, no].join(' ');
    const world = await setUp(t);
    const job = await hire(world, { question: RED });
    let child;
    world.j41[when] = async (asks, id, number) => {
      if (asks !== what || number !== no) return undefined;
      world.j41[when] = async () => {};
      child.kill('SIGKILL');
      return 'drop';
    };
    assert.equal((await live(world, { hasStarted: (c) => { child = c; } })).signal, 'SIGKILL', why);
    assert.deepEqual((await live(world)).events, ['job.accepted'], why);
    await isDelivered(world, job, why);
    assert.equal(sentOnce(world), true, why);
  }
});

test('killed over a decline: the same reason is sent once more, and counts once', async (t) => {
  for (const [step, when] of [['declining', 'before'], ['declining', 'after'], ['declined', 'before'], ['declined', 'after']]) {
    const why = `${step} ${when}`;
    const world = await setUp(t);
    const job = await hire(world, { question: RED, terms: { price: '1' } });
    assert.equal((await live(world, { killAt: { what: 'save', step, when } })).signal, 'SIGKILL', why);
    await live(world);
    assert.deepEqual([job.view.sale.stage, job.view.sale.declineReason], ['declined', 'terms_invalid'], why);
    assert.equal(world.j41.hits.filter((h) => h.startsWith('decline')).length, 1, why);
    assert.equal(fs.existsSync(path.join(world.agentDir, 'datasets', 'sales', job.view.id)), false, why);
  }
});

test('killed over the second delivery: it is sent once, with what was sold', async (t) => {
  const save = (step, when) => ({ what: 'save', step, when });
  const answers = [['before', 'part', '2/1'], ['after', 'part', '2/2'], ['before', 'seal'], ['after', 'seal']];
  for (const killAt of [save('checked', 'before'), save('checked', 'after'), { what: 'seal', when: 'after' }, save('sealed', 'after'), save('uploaded', 'after'), save('posted', 'before'), save('posted', 'after'), ...answers]) {
    const why = JSON.stringify(killAt);
    const world = await setUp(t);
    const { j41 } = world;
    const job = await hire(world, { question: RED });
    await live(world);
    release(job, Date.now());
    askAgain(job);
    let child;
    const [when, what, no] = Array.isArray(killAt) ? killAt : [];
    if (when) {
      j41[when] = async (asks, id, number) => {
        if (asks !== what || number !== no) return undefined;
        j41[when] = async () => {};
        child.kill('SIGKILL');
        return 'drop';
      };
    }
    assert.equal((await live(world, { killAt: when ? null : killAt, hasStarted: (c) => { child = c; } })).signal, 'SIGKILL', why);
    const { events } = await live(world);
    assert.deepEqual(events, killAt.step === 'posted' && killAt.when === 'after' ? [] : ['job.delivered_again'], why);
    assert.deepEqual([job.view.status, job.view.sale.deliveryNumber, j41.seals.length], ['delivered', 2, 2], why);
    assert.equal(Buffer.from((await openSale(job)).content).toString(), RED_ROWS, why);
    const second = j41.puts.filter((p) => p.delivery === 2);
    assert.equal(new Set(second.map((p) => `${p.no} ${p.sha256}`)).size, 2, why);
    const hits = j41.hits.length;
    assert.deepEqual((await live(world)).events, [], why);
    assert.equal(j41.hits.length, hits, why);
  }
});

test('two programs over one folder take the same hire at the same moment', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  const lives = await Promise.all([live(world), live(world), live(world)]);
  // The other ones see the lock, and wait for it or find the sale done.
  await live(world);
  assert.deepEqual(lives.map((l) => l.events[0]).sort(), ['job.accepted', 'job.seal_waiting SALE_LOCKED', 'job.seal_waiting SALE_LOCKED']);
  await isDelivered(world, job);
  assert.deepEqual([world.j41.puts.length, sentOnce(world)], [2, true]);
});

test('100 MB: the buyer can open them, and the program does other things meanwhile', async (t) => {
  const row = (n) => `${JSON.stringify({ n, color: 'red', text: 'x'.repeat(5200) })}\n`;
  const content = Array.from({ length: 19_900 }, (_, n) => row(n)).join('');
  assert.ok(content.length > 104_000_000);
  const world = await setUp(t, content);
  const job = await hire(world, { question: { buy: 'rows', where: [], sort: { field: 'n', dir: 'desc' } } });
  const { events, longest } = await live(world);
  assert.deepEqual(events, ['job.accepted']);
  const { content: opened, proof, manifest } = await openSale(job);
  assert.deepEqual(checkContent({ terms: job.expected.terms, record: job.record, manifest, content: opened, proof }, hashes).failures, []);
  assert.equal(opened.length, content.length);
  // Any work on all the bytes takes longer than this.
  t.diagnostic(`the longest piece of work: ${longest} ms`);
  assert.ok(longest < 250, `${longest} ms`);
});
