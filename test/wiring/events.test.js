'use strict';
// The harness's event log and the owner's event feed (wiring fix wave, items 5 and 6).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { rig, sleep, I } = require('./lib/rig.js');

/** The harness stream after `lastId`, for a second: ["id:type", …]. */
const stream = (r, lastId) => new Promise((resolve, reject) => {
  const rq = http.get({ host: '127.0.0.1', port: r.ports.api, path: '/v1/harness/events', headers: { Authorization: `Bearer ${r.token}`, 'Last-Event-ID': String(lastId) } }, (rs) => {
    let s = ''; rs.on('data', (c) => { s += c; });
    setTimeout(() => { rq.destroy(); resolve([...s.matchAll(/^id: (\d+)\nevent: (\S+)/gm)].map((m) => `${m[1]}:${m[2]}`)); }, 1000);
  });
  rq.on('error', reject);
});
const jsonl = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('the harness log is its own file: a busy bus does not erase it, and a harness resumes after a restart', async (t) => {
  const r = await rig('events', { who: ['model', 'buyer'] });
  t.after(() => r.close());
  await r.start(); await r.harness([r.rule('model')]); await sleep(1000);
  const { contract } = await r.bought('model', { alias: 'm1' }); await sleep(500);
  const own = path.join(r.dir, 'harness-events.jsonl');
  const bus = path.join(r.dir, 'events.jsonl');
  const before = jsonl(own);
  assert.ok(before.length >= 4 && before.every((e) => e.event), JSON.stringify(before));
  assert.ok(jsonl(bus).every((e) => e.type && !e.event), 'the bus file holds bus events only');
  const all = await stream(r, 0);
  const last = Number(all[all.length - 1].split(':')[0]);
  // Over 1,000 bus events: the bus rewrites its file to its ring.
  for (let i = 0; i < 1010; i += 1) await r.j.emit('review.received', [I.model], { id: contract.id, nonce: contract.nonce, state: 'x' });
  assert.deepEqual(jsonl(own), before, 'the harness log is as it was');
  await r.kill('SIGTERM'); await r.start(); await sleep(500);
  assert.equal((await r.end(contract.nonce)).status, 200); await sleep(800);
  const missed = await stream(r, last);
  assert.ok(missed.some((e) => e.endsWith(':contract.ended')), `after id ${last} the harness reads ${JSON.stringify(missed)}`);
  assert.deepEqual((await stream(r, 0)).slice(0, all.length), all, 'and the earlier ones are still there, with their ids');
});

test('each contract event reaches the owner\'s feed once, whichever sides this dispatcher holds', async (t) => {
  const s = await rig('feed-s', { who: ['model'] });
  t.after(() => s.close());
  const b = await rig('feed-b', { who: ['buyer'], join: s });
  t.after(() => b.close());
  const both = await rig('feed-both', { who: ['model', 'buyer'] });
  t.after(() => both.close());
  await Promise.all([s.start(), b.start(), both.start()]);
  for (const r of [b, both]) {
    await r.harness([r.rule('model')]); await sleep(1000);
    const { contract } = await r.bought('model', { alias: 'm1' }); await sleep(500);
    const topUp = () => r.call('POST', `/v1/owner/contracts/${contract.nonce}/topup`, r.owner(), { amount: '0.1' });
    let top = await topUp();
    // The spend policy keeps two sends of one agent apart.
    for (let i = 0; i < 60 && /Cooldown/.test(JSON.stringify(top.body)); i += 1) { await sleep(1000); top = await topUp(); }
    assert.equal(top.status, 200, JSON.stringify(top.body));
    await sleep(1500);
    assert.equal((await r.end(contract.nonce)).status, 200); await sleep(1500);
  }
  const feed = async (r) => {
    const n = {};
    for (const e of (await r.call('GET', '/v1/events?since=0', r.owner())).body.events) if (/^contract\./.test(e.type)) n[e.type] = (n[e.type] || 0) + 1;
    return n;
  };
  const lived = { 'contract.accepted': 1, 'contract.active': 1, 'contract.ended': 1 };
  // Junction41 sends a request and a top-up to the seller alone.
  const sold = { 'contract.requested': 1, 'contract.topup': 1, ...lived };
  assert.deepEqual(await feed(s), sold, 'a dispatcher that sold it');
  assert.deepEqual(await feed(b), { 'contract.outcome': 1, ...lived }, 'one that bought it');
  assert.deepEqual(await feed(both), { 'contract.outcome': 1, ...sold }, 'one that did both');
});
