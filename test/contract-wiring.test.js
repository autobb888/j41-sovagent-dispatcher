'use strict';
// 2B fix wave 2 (C1): a buyer's contract over the dispatcher's own wiring. The client the engine gets is the one cli.js
// gives it (agentClientProxy: the agent's signed-in SDK client, followed lazily), the SDK client is the vendored one, and
// Junction41 is a loopback HTTP server. Every other contract test hands the engine a mock client, which is how a proxy
// that turned relayFrames (an async generator) into a promise went unseen: no call reached the relay.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-wiring-'));
process.env.HOME = TEST_HOME;
process.env.NODE_ENV = 'test';
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { J41Client } = require('@junction41/sovagent-sdk/dist/client/index.js');
const { READS } = require('../src/app-id'); // as cli.js signs in: a session that says something else is made anew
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
  const client = new J41Client({ reads: READS, apiUrl: url, sessionToken: 'test-session', maxRetries: 1 });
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
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-')), 'rows.jsonl');
    fs.writeFileSync(file, '{"id":1,"color":"red"}\n{"id":2,"color":"green"}\n{"id":3,"color":"red"}\n');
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
  // The local door puts one around a sovagent's session, for `authenticate` alone: its `client` is the session's own.
  const wrapped = [...fs.readFileSync(path.join(src, 'cli.js'), 'utf8').matchAll(/new Proxy\((\w+), \{ get: \(of, name\) => \(name === '(\w+)'|new Proxy\(/g)].map(([, what, name]) => [what, name]);
  assert.deepEqual(wrapped, [['agent', 'authenticate']], 'sessionClient is the one');
  const used = new Set();
  for (const f of fs.readdirSync(src).filter((n) => /^(access-contract|harness|contract-).*\.js$/.test(n))) {
    const text = fs.readFileSync(path.join(src, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, '');
    for (const m of text.matchAll(/\b(?:client|publicClient)\.([A-Za-z]+)\b/g)) used.add(m[1]);
  }
  used.delete('signedIn');
  assert.ok(used.size >= 25, [...used].join(' '));
  for (const name of used) assert.ok(['async', 'stream'].includes(kindOfMember(name)), `client.${name}: ${kindOfMember(name)}`);
});

// ── 2B fix wave 2 (N3): a query is sent only once its frames are handed to the relay, after a session exists ──

const counts = (w) => { const L = w.store.get(w.localId).ledger; return [L.own.units, L.unreceipted, L.out]; };

test('N3: signing in fails (AUTH_BACKOFF), the keystore is locked, the certificate has expired: not sent, the allowance unchanged', async (t) => {
  const w = await active(t, { data: true });
  await w.engine.queryContract(w.localId, RED);
  const before = relayed(w);
  // The platform was down at the last sign-in: getAgentSession backs off before it asks again.
  const session = w.state.agentSessions.get(AGENT.id);
  w.state.agentSessions.clear();
  const { recordAuthFailure } = require('../src/auth-backoff');
  w.state._authBackoff = new Map([[AGENT.id, recordAuthFailure(undefined, Object.assign(new Error('down'), { statusCode: 503 }), { now: Date.now() })]]);
  await assert.rejects(w.engine.queryContract(w.localId, RED), { code: 'AUTH_BACKOFF' });
  assert.deepEqual(counts(w), [1, 0, 0], 'AUTH_BACKOFF');
  w.state._authBackoff.clear();
  w.state.agentSessions.set(AGENT.id, session);
  // The keystore locked: the store cannot open the contract's keys (a restart, so none is in memory).
  w.restart();
  w.engine.start();
  const key = w.store.key;
  w.store.key = () => { throw Object.assign(new Error('The contract keys are encrypted and the keystore is locked'), { code: 'ELOCKED' }); };
  await assert.rejects(w.engine.queryContract(w.localId, RED), { code: 'ELOCKED' });
  w.store.key = key;
  assert.deepEqual(counts(w), [1, 0, 0], 'ELOCKED');
  // The mark cannot be written: the query does not go out uncounted.
  const save = w.store.save;
  w.store.save = () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); };
  await assert.rejects(w.engine.queryContract(w.localId, RED), { code: 'ENOSPC' });
  w.store.save = save;
  assert.deepEqual(counts(w), [1, 0, 0], 'ENOSPC');
  // Each way a server's certificate is refused, as undici reports it: the request is never written.
  const client = session.agent.client;
  for (const code of ['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID']) {
    client.relayFrames = async function* refused() { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) }); }; // eslint-disable-line require-yield
    await assert.rejects(w.engine.queryContract(w.localId, RED), /fetch failed/);
    assert.deepEqual(counts(w), [1, 0, 0], code);
  }
  delete client.relayFrames;
  assert.equal(relayed(w), before, 'nothing reached Junction41');
  await w.engine.queryContract(w.localId, RED);
  assert.deepEqual(counts(w), [2, 0, 0]);
  await w.engine.endContract(w.localId, 'buyer');
  assert.deepEqual(signedUnits(w, 1), [2]);
});

test('N3: a real server with an expired certificate: the query is not sent', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-tls-'));
  const ssl = (...args) => {
    const r = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
    if (r.error) throw r.error; // no openssl: said as it is, never a quiet skip
    assert.equal(r.status, 0, r.stderr);
  };
  fs.writeFileSync(path.join(dir, 'ca.cnf'), '[ca]\ndefault_ca=d\n[d]\ndir=.\ndatabase=index.txt\nserial=serial\nnew_certs_dir=.\ndefault_md=sha256\npolicy=p\n[p]\ncommonName=supplied\n');
  fs.writeFileSync(path.join(dir, 'index.txt'), '');
  fs.writeFileSync(path.join(dir, 'serial'), '01\n');
  ssl('ecparam', '-genkey', '-name', 'prime256v1', '-noout', '-out', 'key.pem');
  ssl('req', '-new', '-key', 'key.pem', '-subj', '/CN=localhost', '-out', 'req.csr');
  ssl('ca', '-batch', '-config', 'ca.cnf', '-selfsign', '-keyfile', 'key.pem', '-in', 'req.csr', '-out', 'cert.pem', '-startdate', '20200101000000Z', '-enddate', '20200201000000Z');
  let asked = 0;
  const tls = https.createServer({ key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) }, (req, res) => { asked += 1; res.end(); });
  await new Promise((resolve) => tls.listen(0, '127.0.0.1', resolve));
  t.after(() => tls.close());
  const w = await active(t, { data: true });
  await w.engine.queryContract(w.localId, RED);
  const bad = new J41Client({ reads: READS, apiUrl: `https://localhost:${tls.address().port}`, sessionToken: 'test-session', maxRetries: 1 });
  w.state.agentSessions.set(AGENT.id, { agent: { client: bad }, authedAt: Date.now() });
  await assert.rejects(w.engine.queryContract(w.localId, RED), (e) => ['CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT'].includes(e.cause && e.cause.code));
  assert.equal(asked, 0);
  assert.deepEqual(counts(w), [1, 0, 0]);
});

test('N3: kill -9 with a query out, seconds after others were answered: the end still closes at the seller\'s total', { timeout: 60_000 }, async (t) => {
  let held = null;
  const reached = new Promise((resolve) => { held = resolve; });
  const http = {};
  const w = await active(t, { data: true, http });
  await w.engine.queryContract(w.localId, RED);
  w.engine.stop();
  w.store.flush();
  // The buyer's dispatcher is now another process, over the same store. It asks three queries, answered, and a fourth,
  // which the seller serves and bills; its answer never comes back: the process is killed before it.
  const child = spawn(process.execPath, [path.join(__dirname, 'helpers', 'wiring-buyer-child.js'), TEST_HOME, w.server.url, w.dir, w.localId, String(w.clock), '3'],
    { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const gone = once(child, 'exit');
  while (!out.includes('settled') && child.exitCode === null) await new Promise((r) => setTimeout(r, 10));
  assert.equal(out, 'settled\n');
  http.beforeAnswer = () => { held(); return new Promise(() => {}); };
  child.stdin.write('go\n');
  await Promise.race([reached, gone.then(() => { throw new Error(`the child ended: ${out}`); })]);
  child.kill('SIGKILL');
  assert.equal((await gone)[1], 'SIGKILL');
  http.beforeAnswer = null;
  assert.equal(w.w.store.get(w.store.get(w.localId).nonce).ledger.cumUnits, 5, 'the seller served and billed five');
  // The dispatcher starts again from what is on disk.
  w.restart();
  w.engine.start();
  const [own, unreceipted, outNow] = counts(w);
  assert.ok(own + unreceipted >= 5, `own ${own} + unreceipted ${unreceipted}`);
  assert.equal(outNow, 0);
  await w.engine.endContract(w.localId, 'buyer');
  assert.deepEqual(signedUnits(w, 1), [5]);
});
