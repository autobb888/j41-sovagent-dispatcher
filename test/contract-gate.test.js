'use strict';
// Wiring fix wave (item 3): the gate contract calls pass while the dispatcher runs, and how a stop uses it: refuse new
// work, let what runs finish within the limit, then write the stores.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-gate-'));
process.env.HOME = TEST_HOME;
process.env.NODE_ENV = 'test';
test.after(() => fs.rmSync(TEST_HOME, { recursive: true, force: true }));
const { createCallGate, isContractWork, stoppingAnswer } = require('../src/contract-gate.js');

test('the gate counts each call out once, and takes none once closed unless the caller counts anyway', async () => {
  const g = createCallGate();
  const a = g.enter();
  const b = g.enter();
  assert.equal(g.running(), 2);
  a(); a();
  assert.equal(g.running(), 1, 'a second release of one call changes nothing');
  g.close();
  assert.equal(g.enter(), null);
  const c = g.enter({ always: true });
  assert.equal(g.running(), 2);
  b(); c();
  assert.equal(g.running(), 0);
});

test('drain waits for the last call, reports each look, and gives up at the deadline', async () => {
  const g = createCallGate();
  const leave = g.enter();
  let t = 0;
  const looks = [];
  const sleep = async (ms) => { t += ms; if (t === 300) leave(); };
  assert.equal(await g.drain({ deadline: 1000, now: () => t, sleep, onWait: (n) => looks.push(n) }), true);
  assert.deepEqual([t, looks], [300, [1, 1, 1]]);
  g.enter();
  assert.equal(await g.drain({ deadline: 1000, now: () => t, sleep }), false);
  assert.equal(t, 1000);
});

test('contract work is a change on the harness\'s or the owner\'s contract paths, never a read and never anything else', () => {
  for (const p of ['/v1/harness/requests', '/v1/harness/contracts/x/query', '/v1/harness/models/m/v1/chat/completions', '/v1/owner/contracts/x/topup',
    '/v1/owner/approvals/x/approve', '/v1/owner/seller/contracts/x/end']) {
    assert.equal(isContractWork('POST', p), true, p);
    assert.equal(isContractWork('GET', p), false, p);
  }
  for (const p of ['/v1/owner/session', '/v1/owner/harnesses', '/v1/jobs']) assert.equal(isContractWork('POST', p), false, p);
  assert.equal(stoppingAnswer('/v1/harness/models/m/v1/chat/completions').body.error.code, 'stopping', 'an OpenAI client reads error.code');
  assert.equal(stoppingAnswer('/v1/harness/requests').body.code, 'stopping');
});

test('the control API counts a contract call while it runs and refuses new ones once the gate is closed; reads still work', async () => {
  const { startControlApi } = require('../src/control-api.js');
  const gate = createCallGate();
  let go;
  const held = new Promise((r) => { go = r; });
  let ran = 0;
  const routes = [
    { method: 'POST', path: '/v1/harness/requests', handler: async () => { ran += 1; await held; return { status: 200, body: { ok: true } }; } },
    { method: 'GET', path: '/v1/harness/requests/:id', handler: () => ({ status: 200, body: { read: true } }) },
    { method: 'POST', path: '/v1/owner/approvals/:id/deny', handler: () => { throw new Error('broken'); } },
  ];
  const api = startControlApi({}, {}, { port: 0, routes, gate, bus: { emit() {}, query: () => ({ events: [] }), cursor: () => 0 } });
  await new Promise((r) => api.server.once('listening', r));
  const url = `http://127.0.0.1:${api.server.address().port}`;
  const call = async (method, p) => {
    const r = await fetch(`${url}${p}`, { method, headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
    return { status: r.status, body: await r.json(), retryAfter: r.headers.get('retry-after') };
  };
  try {
    assert.equal((await call('POST', '/v1/owner/approvals/a/deny')).status, 500);
    assert.equal(gate.running(), 0, 'a handler that throws is counted out');
    const first = call('POST', '/v1/harness/requests');
    while (!ran) await new Promise((r) => setTimeout(r, 5));
    assert.equal(gate.running(), 1);
    gate.close();
    const late = await call('POST', '/v1/harness/requests');
    assert.deepEqual([late.status, late.body.code, late.retryAfter, ran], [503, 'stopping', '30', 1]);
    assert.equal((await call('GET', '/v1/harness/requests/r')).status, 200);
    go();
    assert.equal((await first).status, 200, 'the one that ran is answered');
    assert.equal(gate.running(), 0);
  } finally {
    api.server.closeAllConnections();
    await new Promise((r) => api.server.close(r));
  }
});

test('a stop refuses new contract work, waits for what runs, and only then writes the contract stores', async () => {
  const cli = require('../src/cli.js');
  const order = [];
  const gate = createCallGate();
  const state = {
    contractGate: gate,
    contractRuntimes: new Map([['a', { quiesce: () => { order.push('quiesce'); throw new Error('one runtime fails'); }, stop: () => order.push('runtime') }]]),
    _frontDoor: { stop: () => order.push('front door') },
    contractContexts: { stop: () => order.push('stores') },
  };
  const leave = gate.enter();
  cli.refuseContractWork(state);
  assert.equal(gate.closed(), true);
  assert.deepEqual(order, ['quiesce', 'front door'], 'no store is written yet, and one failure stops nothing');
  setTimeout(() => { order.push('call done'); leave(); }, 50);
  await cli.finishContractCalls(state, { deadline: Date.now() + 5000, onWait: () => {} });
  assert.deepEqual(order.slice(2), ['call done', 'runtime', 'stores']);
  gate.enter({ always: true });
  order.length = 0;
  await cli.finishContractCalls(state, { deadline: Date.now() + 150, onWait: () => {} });
  assert.deepEqual(order, ['runtime', 'stores'], 'a call that outlasts the limit does not keep the stores from being written');
});

test('every way out of the dispatcher writes the contract stores last', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  assert.match(src, /process\.on\('exit', \(\) => flushContractStores\(state\)\);/, 'whatever exit it is');
  const at = src.indexOf('async function gracefulShutdown(signal, ');
  const stop = src.slice(at, src.indexOf('crash recovery will handle refunds', at) + 400);
  const refuse = stop.indexOf('refuseContractWork(state);');
  assert.ok(at > 0 && refuse > 0 && !/^\s*[^/\s].*\bawait\b/m.test(stop.slice(0, refuse)), 'new calls are refused before anything that waits');
  const idle = stop.slice(stop.indexOf('if (state.active.size === 0 || !finishing) {'));
  assert.match(idle, /^[\s\S]{0,600}await finishContracts\(\);/, 'with no job running, or the live hires set aside');
  assert.match(stop, /All jobs finished\.[\s\S]{0,300}await finishContracts\(\);/, 'and once the jobs are done');
  assert.match(stop, /crash recovery will handle refunds\n\s*flushContractStores\(state\);/, 'and at the limit');
});
