'use strict';
// Stage 1E Task 2: each owner CLI command calls its route with the right method, path and body, against a live control server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-ownercli-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { startControlApi } = require('../src/control-api');
const { runContractsCommand } = require('../src/access-contract-seller');
const { runSpendCommand, runEventsCommand } = require('../src/owner-cli');

const seen = [];
const rec = (method, p, data) => ({ method, path: p, handler: ({ body }) => { seen.push({ method, path: p, body }); return { status: 200, body: { data } }; } });

async function world() {
  const routes = [
    rec('GET', '/v1/owner/contracts', [{ localId: 'L1', state: 'active', listing: 'svc-1', seller: 'iSeller', mode: 'metered_term', balance: '2', deposits: '5', currency: 'VRSCTEST' }]),
    rec('GET', '/v1/owner/seller/contracts', [{ localId: 'S1', state: 'active', listing: 'svc-2', buyer: 'iBuyer', mode: 'pass', price: '1', currency: 'VRSCTEST', agentId: 'a1', refundOwed: { atSettlement: '1.25', lateTopUps: null } },
      { localId: 'S2', state: 'active', listing: 'svc-2', buyer: 'iBuyer', mode: 'pass', price: '1', currency: 'VRSCTEST', agentId: 'a1', refundOwed: { atSettlement: null, lateTopUps: null } }]),
    rec('POST', '/v1/owner/contracts/:id/end', { state: 'ended' }),
    rec('POST', '/v1/owner/contracts/:id/topup', { amount: '3', txid: 'ab'.repeat(32) }),
    rec('POST', '/v1/owner/contracts/:id/dispute/withdraw', { withdrawn: true }),
    rec('GET', '/v1/owner/seller/capacity', { pools: [] }),
    rec('GET', '/v1/owner/spend', { today: '1' }),
  ];
  const api = startControlApi({}, {}, { port: 0, routes });
  await new Promise((res) => api.server.once('listening', res));
  return { api, opts: { port: api.server.address().port, token: api.token }, close: () => new Promise((r) => { api.server.closeAllConnections?.(); api.server.close(r); }) };
}
const io = () => { const out = []; return { out, log: (l) => out.push(String(l)) }; };

test('contracts list / sold / capacity / spend read their routes; --json prints the answer', async () => {
  const w = await world();
  try {
    let i = io();
    await runContractsCommand('list', [], {}, i, w.opts);
    assert.match(i.out.join('\n'), /L1.*active.*svc-1/);
    i = io();
    const j = await runContractsCommand('list', [], { json: true }, i, w.opts);
    assert.deepEqual(JSON.parse(i.out[0]), j);
    i = io();
    await runContractsCommand('sold', [], {}, i, w.opts);
    assert.match(i.out.join('\n'), /S1.*buyer iBuyer/);
    assert.match(i.out[0], /refund you owe: 1\.25 owed at settlement/);
    assert.match(i.out[1], /refund you owe: not reported until settlement/);
    i = io();
    await runContractsCommand('capacity', [], { json: true }, i, w.opts);
    assert.deepEqual(JSON.parse(i.out[0]), { pools: [] });
    i = io();
    await runSpendCommand({ json: true }, i, w.opts);
    assert.deepEqual(JSON.parse(i.out[0]), { today: '1' });
    assert.deepEqual(seen.map((s) => `${s.method} ${s.path}`), ['GET /v1/owner/contracts', 'GET /v1/owner/contracts', 'GET /v1/owner/seller/contracts', 'GET /v1/owner/seller/capacity', 'GET /v1/owner/spend']);
  } finally { await w.close(); }
});

test('contracts end / topup / withdraw call their routes with the right path and body', async () => {
  const w = await world();
  seen.length = 0;
  try {
    await runContractsCommand('end', ['c/1'], {}, io(), w.opts);
    await runContractsCommand('topup', ['c1', '3'], {}, io(), w.opts);
    await runContractsCommand('withdraw', ['c1'], {}, io(), w.opts);
    assert.deepEqual(seen.map((s) => [s.method, s.path]), [['POST', '/v1/owner/contracts/:id/end'], ['POST', '/v1/owner/contracts/:id/topup'], ['POST', '/v1/owner/contracts/:id/dispute/withdraw']]);
    assert.deepEqual(seen[1].body, { amount: '3' });
    await assert.rejects(runContractsCommand('topup', ['c1'], {}, io(), w.opts), /contracts topup <contract-id> <amount>/);
    await assert.rejects(runContractsCommand('end', [], {}, io(), w.opts), /contracts end/);
    await assert.rejects(runContractsCommand('frob', [], {}, io(), w.opts), /Unknown action/);
  } finally { await w.close(); }
});

test('events prints the bus until --count', async () => {
  const w = await world();
  try {
    setTimeout(() => { w.api.bus.emit('contract.test', { id: 'x' }); w.api.bus.emit('contract.test', { id: 'y' }); }, 100);
    const i = io();
    const n = await runEventsCommand({ count: 2, json: true }, i, w.opts);
    assert.equal(n, 2);
    assert.equal(JSON.parse(i.out[0]).type, 'contract.test');
    const j = io();
    setTimeout(() => w.api.bus.emit('contract.test', { id: 'z' }), 100);
    await runEventsCommand({ count: 1 }, j, w.opts);
    assert.match(j.out[0], /contract\.test/);
    await assert.rejects(runEventsCommand({ count: 0 }, io(), w.opts), /--count/);
  } finally { await w.close(); }
});

test('events shows what comes from now on, and says so to a person; --earlier has first what the dispatcher still has', { timeout: 20_000 }, async () => {
  const w = await world();
  try {
    w.api.bus.emit('contract.test', { id: 'before' });
    const comes = () => setTimeout(() => w.api.bus.emit('job.test', { id: 'now' }), 100);
    const run = async (o, more) => { const i = io(); comes(); await runEventsCommand({ count: 1, ...o }, i, { ...w.opts, ...more }); return i.out; };

    const [script, person] = [await run({}), await run({}, { isTerminal: true })];
    assert.match(script.join('\n'), /^\d+  \S+  job\.test  \{"id":"now"\}$/, 'a script reads one event, as before');
    assert.equal(person[0], 'What happens from now on. What was before: j41-dispatcher events --earlier');
    assert.match(person[1], /job\.test/);
    assert.equal(person.length, 2);
    assert.equal(JSON.parse((await run({ json: true }, { isTerminal: true }))[0]).type, 'job.test', '--json has events only');

    const kept = w.api.bus.query(0).events;
    assert.deepEqual([kept.some((e) => e.id === 'before'), new Set(kept.map((e) => e.type)).size], [true, 2]);
    const all = await run({ earlier: true, count: kept.length + 1, json: true }, { isTerminal: true });
    assert.deepEqual(all.slice(0, -1).map((l) => JSON.parse(l)), kept, 'every one that is kept, of every kind, in its order');
    assert.equal(JSON.parse(all.at(-1)).seq, kept.at(-1).seq + 1, 'and then the one that comes');
    assert.equal((await run({ earlier: true, count: 3 }, { isTerminal: true })).length, 3, 'events and no line beside them');
  } finally { await w.close(); }
});

test('events: the dispatcher going away is a lost connection (rejects, so the CLI exits non-zero); --count and a stop are not', async () => {
  const w = await world();
  const i = io();
  const p = runEventsCommand({ json: true }, i, w.opts);
  setTimeout(() => w.api.bus.emit('contract.test', { id: 'x' }), 100);
  setTimeout(() => { w.api.server.closeAllConnections(); w.api.server.close(); }, 300);
  await assert.rejects(p, (e) => e.code === 'stream_lost' && /connection to the dispatcher was lost/.test(e.message));
  assert.equal(JSON.parse(i.out[0]).type, 'contract.test');
});

test('2B Task 5: contracts list and sold name a data contract\'s dataset (and a model contract none)', async () => {
  const routes = [
    rec('GET', '/v1/owner/contracts', [
      { localId: 'L1', state: 'active', listing: 'svc-data', kind: 'data', datasetId: 'orchard', seller: 'iSeller', mode: 'metered_term', balance: '2', deposits: '5', currency: 'VRSCTEST' },
      { localId: 'L2', state: 'active', listing: 'svc-1', kind: 'model', datasetId: null, seller: 'iSeller', mode: 'pass', balance: '2', deposits: '5', currency: 'VRSCTEST' }]),
    rec('GET', '/v1/owner/seller/contracts', [
      { localId: 'S1', state: 'active', listing: 'svc-data', kind: 'data', datasetId: 'pears', buyer: 'iBuyer', mode: 'pass', price: '1', currency: 'VRSCTEST', agentId: 'a1', refundOwed: { atSettlement: null, lateTopUps: null } },
      { localId: 'S2', state: 'active', listing: 'svc-2', kind: 'model', datasetId: null, buyer: 'iBuyer', mode: 'pass', price: '1', currency: 'VRSCTEST', agentId: 'a1', refundOwed: { atSettlement: null, lateTopUps: null } }]),
  ];
  const api = startControlApi({}, {}, { port: 0, routes });
  await new Promise((res) => api.server.once('listening', res));
  const opts = { port: api.server.address().port, token: api.token };
  try {
    let i = io();
    await runContractsCommand('list', [], {}, i, opts);
    assert.match(i.out[0], /^L1  active  svc-data dataset orchard  seller iSeller/);
    assert.doesNotMatch(i.out[1], /dataset/);
    i = io();
    await runContractsCommand('sold', [], {}, i, opts);
    assert.match(i.out[0], /^S1  active  svc-data dataset pears  buyer iBuyer/);
    assert.doesNotMatch(i.out[1], /dataset/);
  } finally { api.server.closeAllConnections?.(); await new Promise((r) => api.server.close(r)); }
});
