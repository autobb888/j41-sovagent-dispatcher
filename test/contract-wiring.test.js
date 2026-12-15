'use strict';
// 2B fix wave 2 (C1): a buyer's contract over the dispatcher's own wiring. The client the engine gets is the one cli.js
// gives it (agentClientProxy: the agent's signed-in SDK client, followed lazily), the SDK client is the vendored one, and
// Junction41 is a loopback HTTP server. Every other contract test hands the engine a mock client, which is how a proxy
// that turned relayFrames (an async generator) into a promise went unseen: no call reached the relay.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-wiring-'));
process.env.HOME = TEST_HOME;
process.env.NODE_ENV = 'test';
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { J41Client } = require('@junction41/sovagent-sdk/dist/client/index.js');
const SP = require('../src/spend-policy');
const cli = require('../src/cli.js');
const { buyerWorld, ask, UPSTREAM_TEXT } = require('./helpers/buyer-world');
const { serveJunction41 } = require('./helpers/j41-http');
const { SELLER, PAY, DATASET, DATA_LISTING } = require('./helpers/seller-world');
const { createDataHandler } = require('../src/contract-data-handler');
const { createScanGate } = require('../src/dataset-door');

const AGENT = { id: 'agent-b', iAddress: 'iBuyer', wif: 'unused', identity: 'buyer.agentplatform@' };
const RED = { where: [{ field: 'color', op: 'eq', value: 'red' }], q: '', offset: 0 };
const chat = (content = 'hi there') => ({ path: '/v1/chat/completions', body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content }] }) });

/** A dispatcher state whose agent is signed in with a real SDK client of `url`. */
function signedIn(url) {
  const client = new J41Client({ apiUrl: url, sessionToken: 'test-session', maxRetries: 1 });
  return { agents: [AGENT], agentSessions: new Map([[AGENT.id, { agent: { client }, authedAt: Date.now() }]]) };
}

/** A buyer engine over agentClientProxy, the real SDK client and loopback HTTP; the contract is active. */
async function active(t, { data = false, deposit = '1', world = {}, http = {} } = {}) {
  let w = null;
  const server = await serveJunction41(() => w.client, http);
  t.after(() => server.close());
  const state = signedIn(server.url);
  let serveOpts = {};
  if (data) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-')), 'rows.json');
    fs.writeFileSync(file, JSON.stringify({ items: [{ id: 1, color: 'red' }, { id: 2, color: 'green' }, { id: 3, color: 'red' }] }));
    const ds = { file, fields: [{ name: 'id', type: 'number' }, { name: 'color', type: 'string' }], status: 'active' };
    serveOpts = { data: createDataHandler({ datasets: (id) => (id === DATASET ? ds : null), scanGate: createScanGate() }) };
  }
  w = await buyerWorld({ engineClient: cli.agentClientProxy(state, AGENT), serveOpts, dataTerms: { fairUse: { rps: 1000, concurrent: 64, dailyUnits: 1000 } }, ...world });
  t.after(() => w.engine.stop());
  const { localId } = data
    ? w.engine.requestContract({ agentId: 'agent-b', seller: SELLER, listingId: DATA_LISTING, kind: 'data', datasetId: DATASET, mode: 'metered_term',
      term: 30, deposit, budget: '10', binding: { termsHash: w.w.datasets.termsHash, payAddress: PAY } })
    : ask(w);
  assert.equal(await w.engine.whenDone(localId), 'active', w.engine.listContracts()[0].outcomeReason);
  return Object.assign(w, { localId, id: w.store.get(localId).id, server, state });
}
const relayed = (w) => w.server.hits.filter((h) => h === `POST /v1/contracts/${w.id}/relay`).length;
const signedUnits = (w, final) => w.checkpoints.filter((c) => c.text.includes(`|Final:${final}|`)).map((c) => Number(/\|Units:(\d+)\|/.exec(c.text)[1]));

test.beforeEach(() => SP._resetDispatcherRateLimit(false));

test('a model contract over the dispatcher\'s client: a call, a streamed call, a checkpoint and the end reach Junction41', async (t) => {
  const w = await active(t);
  const r = await w.engine.contractCall(w.localId, chat());
  assert.equal(r.status, 200);
  assert.ok(r.body.includes(UPSTREAM_TEXT), 'the model answered');
  assert.ok(relayed(w) >= 1, 'through the relay');
  let streamed = '';
  for await (const s of await w.engine.contractCall(w.localId, chat(), { stream: true })) streamed += s;
  assert.ok(streamed.includes(UPSTREAM_TEXT));
  const own = w.store.get(w.localId).ledger.own.units;
  assert.ok(own > 0);
  await w.engine.endContract(w.localId, 'buyer');
  assert.equal(w.ends.length, 1);
  assert.deepEqual(signedUnits(w, 1), [own], 'the closing checkpoint, signed by both at the served total');
  assert.equal(w.store.get(w.localId).ledger.faults, 0);
});

test('a data contract over the dispatcher\'s client: queries, the checkpoint the seller asks for, and the end', async (t) => {
  const w = await active(t, { data: true, deposit: '0.001' });
  for (let i = 1; i <= 6; i += 1) {
    const r = await w.engine.queryContract(w.localId, RED);
    assert.deepEqual(r.rows.map((x) => x.id), [1, 3]);
    assert.equal(r.receipt.cumUnits, i);
  }
  assert.ok(signedUnits(w, 0).length > 0, 'a checkpoint was taken on the way');
  await w.engine.endContract(w.localId, 'buyer');
  assert.deepEqual(signedUnits(w, 1), [6]);
  assert.ok(relayed(w) >= 8, 'six queries and at least two checkpoints went through the relay');
  assert.equal(w.store.get(w.localId).paused, null);
});

test('the lazy client keeps each SDK member its kind, over the real J41Client class', async () => {
  const { sessionClient, kindOfMember } = require('../src/session-client');
  const calls = [];
  const stub = Object.create(J41Client.prototype);
  for (const name of Object.getOwnPropertyNames(J41Client.prototype)) {
    const kind = kindOfMember(name);
    if (kind === 'async') stub[name] = async (...a) => { calls.push(name); return [name, ...a]; };
    if (kind === 'stream') stub[name] = async function* items(...a) { calls.push(name); yield [name, ...a]; yield 2; };
  }
  let sessions = 0;
  const client = sessionClient(async () => { sessions += 1; return stub; });
  let checked = 0;
  for (const name of Object.getOwnPropertyNames(J41Client.prototype)) {
    const kind = kindOfMember(name);
    if (kind === 'async') assert.deepEqual(await client[name](1, 'x'), [name, 1, 'x'], name);
    else if (kind === 'stream') {
      const got = [];
      for await (const x of client[name](1, 'x')) got.push(x);
      assert.deepEqual(got, [[name, 1, 'x'], 2], name);
    } else if (kind === 'sync') assert.throws(() => client[name](), /signedIn/, name);
    else assert.equal(client[name], undefined, name);
    checked += 1;
  }
  assert.ok(checked > 150 && calls.includes('relayFrames'));
  assert.equal(sessions, calls.length, 'the session is asked for at each use');
  assert.equal(await client.signedIn(), stub);
  assert.equal(await client, client, 'not a thenable');
  assert.equal(client.relayFrame, undefined, 'a name the SDK does not have');
});

test('cli.js has no other client wrapper, and every client member the contract code uses is an async method or a stream', () => {
  const { kindOfMember } = require('../src/session-client');
  const src = path.join(__dirname, '..', 'src');
  assert.equal((fs.readFileSync(path.join(src, 'cli.js'), 'utf8').match(/new Proxy\(/g) || []).length, 0, 'sessionClient is the one');
  const used = new Set();
  for (const f of fs.readdirSync(src).filter((n) => /^(access-contract|harness|contract-).*\.js$/.test(n))) {
    const text = fs.readFileSync(path.join(src, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, '');
    for (const m of text.matchAll(/\b(?:client|publicClient)\.([A-Za-z]+)\b/g)) used.add(m[1]);
  }
  used.delete('signedIn');
  assert.ok(used.size >= 25, [...used].join(' '));
  for (const name of used) assert.ok(['async', 'stream'].includes(kindOfMember(name)), `client.${name}: ${kindOfMember(name)}`);
});
