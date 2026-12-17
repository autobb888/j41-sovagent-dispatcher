'use strict';
// A dispatcher stopped or killed around contract calls (wiring fix wave, item 3): neither side comes back behind the
// other, and no call is paid for twice or lost.
const test = require('node:test');
const assert = require('node:assert/strict');
const { rig, sleep } = require('./lib/rig.js');

/** Seller and buyer dispatchers, one model contract ('m1') and one data contract ('d1'), two calls made on each. */
async function trading(t, name, { seller = {}, buyer = {} } = {}) {
  const s = await rig(`${name}-s`, { who: ['model', 'data'], ...seller });
  t.after(() => s.close());
  const b = await rig(`${name}-b`, { who: ['buyer'], join: s, ...buyer });
  t.after(() => b.close());
  await s.start(); await b.start();
  await b.harness([b.rule('model'), b.rule('data')]); await sleep(1000);
  const w = { s, b, j: s.j };
  w.model = (await b.bought('model', { alias: 'm1' })).contract;
  // One wallet: the second purchase waits for the first payment, which Junction41 reports confirmed.
  w.data = (await b.bought('data', { alias: 'd1' }, 60000)).contract;
  for (let i = 0; i < 2; i += 1) await healthy(w);
  return w;
}
/** One call on each contract is answered, and neither is paused. */
async function healthy({ s, b, j, model, data }) {
  // A 502 that came once, under load, was never explained: what Junction41 passed on, and what the seller said last.
  const told = (answer) => `${JSON.stringify(answer.body)}\nrelays: ${JSON.stringify(j.relays.slice(-10))}\nthe seller:\n${s.out.split('\n').slice(-25).join('\n')}`;
  const c = await b.chat();
  assert.equal(c.status, 200, told(c));
  const q = await b.query(data.nonce);
  assert.equal(q.status, 200, told(q));
  for (const x of [model, data]) {
    const v = await b.contract(x.nonce);
    assert.deepEqual([v.state, v.paused || null], ['active', null], JSON.stringify(v.paused));
  }
}
/** Both contracts end and close at one count: the seller's, which is the buyer's. */
async function closes({ b, j, s, model, data }) {
  for (const [w, x] of [['model', model], ['data', data]]) {
    assert.equal((await b.end(x.nonce)).status, 200);
    const final = () => j.checkpoints.find((c) => c.id === x.id && /\|Final:1\|/.test(c.text));
    await b.until(final, 30000, `the ${w} contract's closing checkpoint`);
    const units = Number(/\|Units:(\d+)\|/.exec(final().text)[1]);
    assert.equal(s.disk(w, x.nonce).ledger.cumUnits, units, 'what the seller counted');
    if (w === 'data') assert.equal(units, j.dataAnswered, 'one unit for each query answered, and no more');
  }
}

test('the seller is killed straight after its receipts, then restarted: the buyer carries on', async (t) => {
  const w = await trading(t, 'skill');
  w.j.dataAnswered = 2;
  await w.s.kill('SIGKILL');
  const disk = w.s.disk('data', w.data.nonce).ledger;
  assert.deepEqual([disk.cumUnits, disk.calls], [2, 2], 'each receipt\'s totals were on disk before it was sent');
  await w.s.start();
  await w.b.kill('SIGTERM'); await w.b.start(); await sleep(1000);
  for (let i = 0; i < 2; i += 1) { await healthy(w); w.j.dataAnswered += 1; }
  await closes(w);
});

/** Calls made one after another while `side` stops; their statuses. */
async function callsWhile({ b, data, j }, side) {
  const seen = [];
  const t0 = Date.now();
  while (!side.exited && Date.now() - t0 < 60000) {
    for (const call of [() => b.chat(), () => b.query(data.nonce)]) {
      try {
        const c = await call();
        if (c.status === 200 && c.body.data) j.dataAnswered += 1;
        seen.push(`${c.status} ${(c.body.error && c.body.error.code) || c.body.code || 'ok'}`);
      } catch (e) { seen.push(e.code); }
    }
    await sleep(100);
  }
  return seen;
}

test('the seller is stopped while calls go on: they are refused, none is lost, and it serves again after the restart', async (t) => {
  const w = await trading(t, 'sterm', { seller: { allowStatus: true } });
  w.j.dataAnswered = 2;
  w.j.opts.statusDelay = 2000; // Junction41 takes 2 s for each agent's status post: the time a stop leaves for calls
  w.s.child.kill('SIGTERM');
  const seen = await callsWhile(w, w.s);
  assert.ok(seen.some((x) => /^503 seller_stopping/.test(x)), `calls are refused while it stops: ${seen.join(', ')}`);
  assert.equal(w.s.exited.code, 0);
  w.j.opts.statusDelay = 0;
  await w.s.start(); await sleep(1500);
  for (let i = 0; i < 2; i += 1) { await healthy(w); w.j.dataAnswered += 1; }
  await closes(w);
});

test('the buyer is stopped while a call is out: the call is answered, later ones are refused, and it carries on after the restart', async (t) => {
  const w = await trading(t, 'bterm', { buyer: { allowStatus: true } });
  w.j.dataAnswered = 2;
  w.j.opts.statusDelay = 1000;
  w.j.opts.modelDelay = 4000;
  const out = w.b.chat();
  await w.b.until(() => w.j.modelCalls >= 3, 10000, 'the call at the model');
  w.b.child.kill('SIGTERM');
  await sleep(500);
  const late = await w.b.chat();
  assert.deepEqual([late.status, late.body.error.code], [503, 'stopping'], JSON.stringify(late.body));
  assert.ok(Number(late.headers['retry-after']) > 0);
  const buy = await w.b.buy('data', { alias: 'd2' });
  assert.equal(buy.status, 503, 'nothing is bought any more');
  const c = await out;
  assert.equal(c.status, 200, `the call that was out: ${JSON.stringify(c.body)}`);
  w.j.opts.modelDelay = 0;
  await w.b.until(() => w.b.exited, 30000, 'the exit');
  assert.equal(w.b.exited.code, 0);
  assert.ok(w.b.disk('buyer', w.model.nonce).ledger.calls >= 3, 'its receipt is on disk');
  w.j.opts.statusDelay = 0;
  await w.b.start(); await sleep(1500);
  for (let i = 0; i < 2; i += 1) { await healthy(w); w.j.dataAnswered += 1; }
  await closes(w);
});
