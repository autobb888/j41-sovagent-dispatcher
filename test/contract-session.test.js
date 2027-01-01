'use strict';
// 2B wiring fix wave (W2): a buyer's live contract across kills, missed webhooks and its closing, through cli.js's own
// client, the vendored SDK and loopback HTTP, under Junction41's real relay rules (test/helpers/j41-rules.js). Wiring
// audit 2026-12-15: a kill within 10 s of a call paused the contract at the next one (3), the closing checkpoint's second
// trip met CLOSING_RATE and started over into it (4), a contract that ended while the dispatcher was away stayed "active"
// for ever (8); and fix-wave concern 2: the buyer's own failures counted against the seller.
const nodeTest = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const net = require('node:net');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-session-'));
process.env.HOME = TEST_HOME;
process.env.NODE_ENV = 'test';
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { J41Client } = require('@junction41/sovagent-sdk/dist/client/index.js');
const { READS } = require('../src/app-id'); // as cli.js signs in: a session that says something else is made anew
const SP = require('../src/spend-policy');
const { buyerView } = require('../src/harness-owner');
const { createApprovals } = require('../src/harness-approvals');
const { E } = require('./helpers/j41-rules');
const { wiredActive, AGENT } = require('./helpers/wired-buyer');

const test = (name, fn) => nodeTest(name, { timeout: 20_000 }, fn);
const OFF = { approvals: { forContract: () => null }, autoTopUp: { status: () => null } };
const tick = () => new Promise((r) => setTimeout(r, 5));
async function until(fn, what, ms = 8000) {
  for (const t0 = Date.now(); ;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`); await tick(); }
}
const KINDS = [['a model contract', false], ['a data contract', true]];
/** The seller's ledger of the contract. */
const sellerL = (w) => w.w.store.get(w.localId).ledger;
nodeTest.beforeEach(() => SP._resetDispatcherRateLimit(false));

// ── audit 3, the buyer's half ──

for (const [kind, data] of KINDS) {
  test(`audit 3: ${kind}: killed right after its calls were answered, the buyer comes back even: calls go on and the end closes`, async (t) => {
    const w = await wiredActive(t, { data });
    for (let i = 0; i < 3; i += 1) await w.call();
    const own = w.L().own.units;
    w.kill(); // no 10-second flush, no stop
    w.engine.start();
    assert.equal(w.L().own.units, own, 'every receipt was on disk');
    assert.equal(w.L().acc.units, sellerL(w).cumUnits);
    for (let i = 0; i < 2; i += 1) await w.call();
    assert.ok(!w.rec().paused, w.rec().paused && w.rec().paused.reason);
    await w.engine.endContract(w.localId, 'buyer');
    await w.engine.whenClosed(w.localId);
    assert.deepEqual(w.signedUnits(1), [sellerL(w).cumUnits]);
  });
}

test('audit 3: a kill with a query out: the first call of the next run asks the seller\'s total first, and the lost query is paid from the allowance, not a pause', async (t) => {
  const w = await wiredActive(t, { data: true });
  await w.call();
  w.server.rules.beforeAnswer = () => new Promise(() => {}); // the seller has answered; the buyer never hears
  w.call().catch(() => {});
  await until(() => sellerL(w).cumUnits === 2, 'served');
  w.kill();
  w.server.rules.beforeAnswer = null;
  w.engine.start();
  await w.call();
  await w.call();
  assert.ok(!w.rec().paused, w.rec().paused && w.rec().paused.reason);
  assert.deepEqual([w.L().own.units, w.L().unreceipted, w.L().unreceiptedPaid], [4, 0, 1]);
  assert.equal(w.events('contract.unreceipted_paid').length, 1);
});

test('audit 3: the same with no receipt yet: the seller\'s signed statement says its total', async (t) => {
  const w = await wiredActive(t, { data: true });
  w.server.rules.beforeAnswer = () => new Promise(() => {});
  w.call().catch(() => {});
  await until(() => sellerL(w).cumUnits === 1, 'served');
  w.kill();
  w.server.rules.beforeAnswer = null;
  w.engine.start();
  await w.call();
  await w.call();
  assert.ok(!w.rec().paused, w.rec().paused && w.rec().paused.reason);
  assert.deepEqual([w.L().own.units, w.L().unreceiptedPaid], [3, 1]);
});

test('audit 3: a model call lost to a kill is the owner\'s question before any other call, and accepting the seller\'s count works', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  w.server.rules.beforeAnswer = () => new Promise(() => {});
  w.call().catch(() => {});
  await until(() => sellerL(w).calls === 2, 'served');
  w.kill();
  w.server.rules.beforeAnswer = null;
  w.engine.start();
  const served = sellerL(w).calls;
  await assert.rejects(w.call(), { code: 'contract_paused' });
  assert.equal(w.rec().paused.reason, 'divergence');
  assert.equal(sellerL(w).calls, served, 'nothing more was bought');
  await assert.rejects(w.engine.pauseResolution(w.localId, 'resume'), { code: 'confirm_seller_count' });
  await w.engine.pauseResolution(w.localId, 'resume_accept_seller_count');
  await w.call();
  await w.call();
  assert.ok(!w.rec().paused);
  assert.equal(w.L().own.units, sellerL(w).cumUnits);
});

test('audit 3: a clean stop needs no resync, a kill needs one, once; one that fails is made again by the next call', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  w.restart();
  w.engine.start();
  let before = w.relayed();
  await w.call();
  assert.equal(w.relayed() - before, 1, 'the call alone');
  w.kill();
  w.engine.start();
  w.server.rules.relay = () => E(502, 'SELLER_UNREACHABLE');
  await assert.rejects(w.call());
  w.server.rules.relay = null;
  before = w.relayed();
  await Promise.all([w.call(), w.call()]);
  assert.equal(w.relayed() - before, 3, 'one resync and the two calls');
  await w.call();
  assert.equal(w.relayed() - before, 4);
});

test('audit 3: the mark is on disk before the call goes, whatever went before it (a due checkpoint)', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  w.restart();
  w.engine.start();
  w.clock += 700; // a checkpoint is due: it goes first, and its sequence numbers are written then
  const before = w.relayed();
  w.server.rules.beforeAnswer = () => (w.relayed() - before > 1 ? new Promise(() => {}) : null); // the checkpoint is answered, the call is not
  w.call().catch(() => {});
  await until(() => sellerL(w).calls === 2, 'served');
  w.kill();
  w.server.rules.beforeAnswer = null;
  w.engine.start();
  const served = sellerL(w).calls;
  await assert.rejects(w.call(), { code: 'contract_paused' });
  assert.equal(sellerL(w).calls, served, 'asked before anything more was bought');
});

test('audit 3: a statement that is not signed as it reads is not taken', async (t) => {
  const w = await wiredActive(t, { data: true });
  w.server.rules.beforeAnswer = () => new Promise(() => {});
  w.call().catch(() => {});
  await until(() => sellerL(w).cumUnits === 1, 'served');
  w.kill();
  w.server.rules.beforeAnswer = null;
  w.store.update(w.localId, (r) => { r.ledger.unreceipted = 5; });
  w.tamperMsg = (msg) => (String(msg.chunk).includes('J41-CONTRACT-STATEMENT') ? { ...msg, chunk: msg.chunk.replace('Units:1|Price:0.0001', 'Units:4|Price:0.0004') } : null);
  w.engine.start();
  await w.call().catch(() => {});
  assert.equal(w.L().unreceiptedPaid, 0, 'nothing is paid on it');
  assert.equal(w.L().faults, 1);
});

test('audit 3: a stop with a call still out is not a clean one', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  w.server.rules.beforeAnswer = () => new Promise(() => {});
  w.call().catch(() => {});
  await until(() => sellerL(w).calls === 2, 'served');
  w.restart();
  w.server.rules.beforeAnswer = null;
  w.engine.start();
  await assert.rejects(w.call(), { code: 'contract_paused' });
  assert.equal(w.rec().paused.reason, 'divergence');
});

for (const [kind, data] of KINDS) {
  test(`audit 3: ${kind}: a seller that lost its counts (receipt_backwards): the plain resume the owner is offered works`, async (t) => {
    const w = await wiredActive(t, { data });
    for (let i = 0; i < 3; i += 1) await w.call();
    const far = sellerL(w).cumUnits;
    // The seller comes back from an old snapshot.
    w.w.store.update(w.localId, (r) => { Object.assign(r.ledger, { cumUnits: 0, cumPriceSats: '0', calls: 0, lastReceiptHash: null }); });
    await w.call().catch(() => {});
    assert.equal(w.rec().paused.reason, 'receipt_backwards');
    const ap = createApprovals({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ap-')), buyer: { listContracts: () => w.engine.listContracts(), pauseResolution: (...a) => w.engine.pauseResolution(...a) },
      client: {}, buylists: {}, ruleSpend: {}, log: () => {} });
    await ap.onEvent('contract.paused', { localId: w.localId, contractId: w.id, reason: 'receipt_backwards' });
    const [p] = ap.queue().filter((e) => e.type === 'pause');
    assert.ok(p.choices.includes('resume'), p.choices.join());
    await ap.resolvePause(w.localId, 'resume');
    assert.ok(sellerL(w).cumUnits >= far, 'the seller took its own receipt back');
    for (let i = 0; i < 3; i += 1) await w.call();
    assert.ok(!w.rec().paused, w.rec().paused && w.rec().paused.reason);
  });
}

test('audit 3: a seller that does not take its receipt back: the resume says so and the contract stays paused', async (t) => {
  const w = await wiredActive(t);
  for (let i = 0; i < 2; i += 1) await w.call();
  w.w.store.update(w.localId, (r) => { Object.assign(r.ledger, { cumUnits: 0, cumPriceSats: '0', calls: 0, lastReceiptHash: null }); });
  await w.call().catch(() => {});
  w.server.rules.relay = () => E(502, 'SELLER_UNREACHABLE');
  await assert.rejects(w.engine.pauseResolution(w.localId, 'resume'), { code: 'seller_not_level' });
  assert.equal(w.rec().paused.reason, 'receipt_backwards');
  w.server.rules.relay = null;
  // The other choice that keeps the contract: the seller's lower count, signed by both.
  await w.engine.pauseResolution(w.localId, 'resume_checkpoint');
  w.kill();
  w.engine.start();
  await w.call();
  await w.call();
  assert.ok(!w.rec().paused, w.rec().paused && w.rec().paused.reason);
  assert.equal(w.L().acc.units, sellerL(w).cumUnits, 'an old receipt does not bring the given-up count back');
});

// ── audit 4 ──

for (const [kind, data] of KINDS) {
  test(`audit 4: ${kind}: the closing checkpoint's second trip waits for Junction41's Retry-After and is made at the seller's total`, async (t) => {
    const w = await wiredActive(t, { data });
    await w.call();
    // The seller counts one unit more than the buyer proposes: a query whose receipt was lost, or within a model's 2%.
    if (data) w.store.update(w.localId, (r) => { r.ledger.unreceipted = 1; });
    else for (let i = 0; i < 12; i += 1) await w.call();
    w.w.store.update(w.localId, (r) => { r.ledger.cumUnits += 1; r.ledger.cumPriceSats = (BigInt(r.ledger.cumPriceSats) + 10000n).toString(); });
    const t0 = w.clock;
    await w.engine.endContract(w.localId, 'buyer');
    await w.engine.whenClosed(w.localId);
    assert.deepEqual(w.signedUnits(1), [sellerL(w).cumUnits]);
    const ended = w.server.relays.slice(-3).map((r) => r.refused || 'ok');
    assert.deepEqual(ended, ['ok', 'CLOSING_RATE', 'ok'], 'one wait, not a new attempt');
    assert.ok(w.clock - t0 <= 10, `${w.clock - t0} s`);
    assert.equal(buyerView(w.rec(), OFF).closing.status, 'signed');
  });
}

test('audit 4: the owner\'s end answers at once, not after the waits', async (t) => {
  let hold = null;
  const w = await wiredActive(t, { data: true, world: { sleep: (ms) => (ms >= 1000 && hold ? hold : new Promise((r) => setImmediate(r))) } });
  await w.call();
  w.store.update(w.localId, (r) => { r.ledger.unreceipted = 1; });
  w.w.store.update(w.localId, (r) => { r.ledger.cumUnits += 1; r.ledger.cumPriceSats = (BigInt(r.ledger.cumPriceSats) + 10000n).toString(); });
  let go;
  hold = new Promise((r) => { go = r; });
  assert.deepEqual(await w.engine.endContract(w.localId, 'buyer'), { state: 'ended' });
  assert.deepEqual(w.signedUnits(1), [], 'still waiting');
  w.clock += 5;
  go();
  await w.engine.whenClosed(w.localId);
  assert.equal(w.signedUnits(1).length, 1);
});

test('audit 4: a relay that never frees a slot: given up after the window, and the contracts view says so', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  w.server.rules.relay = (c) => (c.state === 'ended' ? E(429, 'CLOSING_RATE', 'busy', 5) : null);
  const t0 = w.clock;
  await w.engine.endContract(w.localId, 'buyer');
  await w.engine.whenClosed(w.localId);
  assert.deepEqual(w.signedUnits(1), []);
  assert.ok(w.clock - t0 >= 15 * 60 && w.clock - t0 <= 31 * 60, `${w.clock - t0} s`);
  const v = buyerView(w.rec(), OFF).closing;
  assert.deepEqual([v.status, v.reason], ['not_signed', 'CLOSING_RATE']);
});

// ── audit 8 ──

for (const [kind, data] of KINDS) {
  test(`audit 8: ${kind} that ended while the dispatcher was away: read at start, closed out, and told`, async (t) => {
    const w = await wiredActive(t, { data });
    await w.call();
    w.kill();
    w.w.records.set(w.id, { ...w.w.records.get(w.id), state: 'ended', endReason: 'term' });
    await w.w.engine.onContractEvent('contract.ended', w.id); // the seller heard; the buyer did not
    w.engine.start();
    await until(() => w.signedUnits(1).length, 'the closing checkpoint');
    assert.equal(w.rec().state, 'ended');
    assert.equal(w.events('contract.ended').length, 1);
    await assert.rejects(w.call(), { code: 'not_active' });
  });
}

test('audit 8: a settlement missed while away: the refund is kept, the credit carried, the keys gone, told once', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  w.kill();
  w.w.records.set(w.id, { ...w.w.records.get(w.id), state: 'ended', endReason: 'term', settledAt: '2026-12-15T10:00:00.000Z', refundOwed: '0.9' });
  w.engine.start();
  await until(() => w.rec().settledAt, 'settled');
  await until(() => w.events('contract.settled').length, 'told');
  assert.deepEqual(buyerView(w.rec(), OFF).refundOwed.atSettlement, '0.9');
  assert.equal(w.store.key(w.localId, 'kContract'), null);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(w.server.relays.filter((r) => r.refused).length, 0, 'no closing checkpoint is asked of a settled contract');
  assert.ok(!w.rec().closingFailed);
  await assert.rejects(w.call(), { code: 'not_active' });
});

test('audit 8: Junction41 not there at start: read again until it answers', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  w.kill();
  let down = 4;
  const { listContracts, getContract } = w.client;
  const flaky = (f) => async (...a) => { if ((down -= 1) >= 0) throw E(503, 'UNAVAILABLE'); return f.apply(w.client, a); };
  w.client.listContracts = flaky(listContracts);
  w.client.getContract = flaky(getContract);
  w.w.records.set(w.id, { ...w.w.records.get(w.id), state: 'ended', endReason: 'term' });
  await w.w.engine.onContractEvent('contract.ended', w.id);
  w.engine.start();
  await until(() => w.signedUnits(1).length, 'closed');
});

test('audit 8: a contract the list does not reach is read by its id', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  w.kill();
  w.client.listContracts = async () => [];
  w.w.records.set(w.id, { ...w.w.records.get(w.id), state: 'ended', endReason: 'term' });
  await w.w.engine.onContractEvent('contract.ended', w.id);
  w.engine.start();
  await until(() => w.signedUnits(1).length, 'closed');
});

test('audit 8: a pause Junction41 has not recorded is not undone by the read at start', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  w.client.pauseContract = async () => { throw E(503, 'UNAVAILABLE'); };
  await w.engine.pauseContract(w.localId, 'canary');
  w.restart();
  let reads = 0;
  const list = w.client.listContracts;
  w.client.listContracts = async (...a) => { reads += 1; return list.apply(w.client, a); };
  w.engine.start();
  await until(() => reads, 'read');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(w.rec().state, 'paused');
  await assert.rejects(w.call(), { code: 'contract_paused' });
});

for (const [code, over] of [['CLOSING_RATE', {}], ['CONTRACT_GONE', { settledAt: '2026-12-15T10:00:00.000Z', refundOwed: '0.9' }]]) {
  test(`audit 8: the relay answers ${code} to a call (the webhook was lost): read again, closed out, not_active, and not the seller's failure`, async (t) => {
    const w = await wiredActive(t);
    await w.call();
    const before = structuredClone({ hour: w.L().hour, m: w.L().measure });
    w.w.records.set(w.id, { ...w.w.records.get(w.id), state: 'ended', endReason: 'term', ...over });
    if (code === 'CLOSING_RATE') await w.w.engine.onContractEvent('contract.ended', w.id);
    w.server.rules.relay = (c) => (code === 'CLOSING_RATE' && !w.server.seen ? ((w.server.seen = true), E(429, code, 'ended', 5)) : null);
    await assert.rejects(w.call(), { code: 'not_active' });
    assert.equal(w.rec().state, 'ended');
    assert.deepEqual({ hour: w.L().hour, m: w.L().measure }, before);
    if (code === 'CLOSING_RATE') await until(() => w.signedUnits(1).length, 'closed');
    else assert.equal(buyerView(w.rec(), OFF).settlement.status, 'settled');
  });
}

test('audit 8: the owner ends a contract that had already ended: it says so', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  w.w.records.set(w.id, { ...w.w.records.get(w.id), state: 'ended', endReason: 'term' });
  w.client.endContract = async () => { throw E(409, 'CONTRACT_STATE'); };
  assert.deepEqual(await w.engine.endContract(w.localId, 'buyer'), { state: 'ended' });
});

// ── fix-wave concern 2, and ruling item 10: what never went out ──

/** One failed call of each kind of contract over `url` (or a client that fails): what it counted. */
async function failing(t, data, how) {
  const w = await wiredActive(t, { data });
  await w.call();
  const before = structuredClone({ hour: w.L().hour, measure: w.L().measure, unreceipted: w.L().unreceipted, out: w.L().out });
  const good = w.state.agentSessions.get(AGENT.id);
  await how(w);
  await assert.rejects(w.call());
  w.state.agentSessions.set(AGENT.id, good);
  const after = structuredClone({ hour: w.L().hour, measure: w.L().measure, unreceipted: w.L().unreceipted, out: w.L().out });
  return { w, before, after };
}
const session = (w, client) => w.state.agentSessions.set(AGENT.id, { agent: { client }, authedAt: Date.now() });
async function listen(t, server) {
  const socks = new Set();
  server.on('connection', (s) => { socks.add(s); s.on('error', () => {}); s.on('close', () => socks.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { for (const s of socks) s.destroy(); server.close(); });
  return server.address().port;
}
const tls = (port) => new J41Client({ reads: READS, apiUrl: `https://127.0.0.1:${port}`, sessionToken: 'x', maxRetries: 1 });
const OWN = [
  ['signing in fails', async (w) => { w.state.agentSessions.set(AGENT.id, { agent: { get client() { throw Object.assign(new Error('back off'), { code: 'AUTH_BACKOFF' }); } }, authedAt: Date.now() }); }],
  ['nothing listens', async (w) => {
    const s = net.createServer();
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const { port } = s.address();
    await new Promise((r) => s.close(r));
    session(w, new J41Client({ reads: READS, apiUrl: `http://127.0.0.1:${port}`, sessionToken: 'x', maxRetries: 1 }));
  }],
  ['ERR_SSL_WRONG_VERSION_NUMBER: a plain HTTP port spoken to over TLS', async (w, t) => session(w, tls(await listen(t, http.createServer((q, s) => s.end()))))],
  ['the connection is cut during the TLS handshake', async (w, t) => session(w, tls(await listen(t, net.createServer((s) => { s.once('data', () => s.destroy()); }))))],
];
for (const [kind, data] of KINDS) {
  for (const [name, how] of OWN) {
    test(`concern 2: ${kind}: ${name}: never sent, and not counted against the seller`, async (t) => {
      const { before, after } = await failing(t, data, (w) => how(w, t));
      assert.deepEqual(after, before);
    });
  }
}

test('a plain HTTP port spoken to over TLS has another code in each OpenSSL, and nothing was sent under any of them', () => {
  const { neverConnected } = require('../src/access-contract-buyer');
  for (const code of ['ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_PACKET_LENGTH_TOO_LONG']) assert.equal(neverConnected(Object.assign(new TypeError('fetch failed'), { cause: { code } })), true, code);
  assert.equal(neverConnected(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ERR_SSL_BAD_RECORD_TYPE' } })), false, 'comes only once the connection stands');
});

test('ruling 10: a connection reset after the request was written may have reached the seller: counted', async (t) => {
  const port = await listen(t, net.createServer((s) => { let n = 0; s.on('data', (b) => { n += b.length; if (n > 200) s.resetAndDestroy(); }); }));
  const { before, after } = await failing(t, true, (w) => session(w, new J41Client({ reads: READS, apiUrl: `http://127.0.0.1:${port}`, sessionToken: 'x', maxRetries: 1 })));
  assert.equal(after.unreceipted, before.unreceipted + 1);
  assert.equal(after.measure.errors, before.measure.errors + 1);
  assert.equal(after.hour.failed, before.hour.failed + 1);
});

test('concern 2: a seller that cannot be reached is still counted', async (t) => {
  const { before, after } = await failing(t, false, (w) => { w.server.rules.relay = () => E(502, 'SELLER_UNREACHABLE'); });
  assert.equal(after.measure.errors, before.measure.errors + 1);
  assert.equal(after.hour.failed, before.hour.failed + 1);
});
