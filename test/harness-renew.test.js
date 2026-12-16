'use strict';
// Stage 1D Task 9: auto-renew — 24 hours before the effective term end, the rule re-run, a price rise queued, the
// alias switched at the predecessor's term end (R10; review focus 5).
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-hren-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });
const { createFrontDoor } = require('../src/harness-frontdoor');
const { startControlApi } = require('../src/control-api');
const { _resetDispatcherRateLimit } = require('../src/spend-policy');
const { buyerWorld, chatAnswer, TERMS } = require('./helpers/buyer-world');
const { SELLER } = require('./helpers/seller-world');

const DAY = 86_400;
const ask = (over = {}) => ({ kind: 'model', seller: SELLER, listingId: 'svc-model-1', mode: 'metered_term', term: 30, budget: '10', deposit: '2', alias: 'default', ...over });
const rule = (over = {}) => ({ effect: 'allow', kind: 'model', seller: 'any', listing: 'any', modes: ['metered_term'], maxTotal: '10', dailyCap: '50', autoRenew: true, ...over });
const tick = () => new Promise((r) => setImmediate(r));

/** The real 1C engine behind a front door on a real control server, on 1C's test clock (seconds). */
async function renewDoor(worldOpts = {}) {
  _resetDispatcherRateLimit();
  const t = await buyerWorld(worldOpts);
  const svc = { ...(await t.client.getService('svc-model-1')), verusId: SELLER, models: ['m'] };
  t.svc = svc;
  const client = { ...t.client, getService: async (id) => (id === t.svc.id ? t.svc : null) };
  t.client.getService = client.getService;
  const fd = createFrontDoor({
    dir: fs.mkdtempSync(path.join(TEST_HOME, 'fd-')), agentIds: () => ['agent-b'], makeEngine: () => t.engine,
    publicClient: client, sellerRuntimes: () => new Map(), emit: () => {}, now: () => t.clock * 1000, log: () => {},
  });
  fd.start();
  const push = t.bus.push.bind(t.bus);
  t.bus.push = (e) => { const n = push(e); fd.onEvent(e.type, e.data); return n; };
  const api = startControlApi({}, {}, { port: 0, routes: fd.routes, harnessByToken: fd.registry.byToken });
  await new Promise((r) => api.server.once('listening', r));
  const port = api.server.address().port;
  const close = async () => { fd.stop(); t.engine.stop(); api.server.closeAllConnections?.(); await new Promise((r) => api.server.close(r)); };
  return { t, fd, port, close };
}

async function buy(m, rules = [rule()], over = {}) {
  const { harness: h, token } = await m.fd.registry.addHarness({ name: `h${Math.random().toString(16).slice(2, 8)}`, buyerAgent: 'agent-b' });
  m.fd.buylists.put(h.id, rules);
  const r = await m.fd.approvals.submit(h.id, ask(over));
  assert.equal(r.state, 'in_progress', JSON.stringify(r));
  const { localId } = m.fd.approvals.get(r.requestId);
  assert.equal(await m.t.engine.whenDone(localId), 'active');
  return { h, token, localId, id: m.t.store.get(localId).id, requestId: r.requestId };
}

/** POST one chat call to the alias's base_url; resolves {status, body}. */
function callAlias(m, a, content = 'hi') {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ model: 'm', messages: [{ role: 'user', content }] });
    const rq = http.request({ host: '127.0.0.1', port: m.port, method: 'POST', path: '/v1/harness/models/default/v1/chat/completions',
      headers: { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (rs) => {
      let s = '';
      rs.on('data', (c) => { s += c; });
      rs.on('end', () => resolve({ status: rs.statusCode, body: s }));
    });
    rq.on('error', reject);
    rq.end(data);
  });
}

const renewalOf = (m, a) => m.fd.approvals.list({ harnessId: a.h.id }).find((r) => r.pred === a.localId) || null;
const expiring = (m, a) => m.fd.events.list(a.h.id).filter((e) => e.type === 'contract.expiring');
const callsOn = (m, localId) => m.t.store.get(localId).ledger.calls || 0;

test('review focus 5: the switchover — in-flight calls finish on the old contract, new ones go to the renewal, none lost or counted twice', async () => {
  const m = await renewDoor();
  try {
    const a = await buy(m, [rule({ carryCredit: true })]);
    const end = m.t.termEnd(a.id);
    // More than 24 hours out: nothing.
    m.t.clock = end - DAY - 60;
    await m.fd.autoRenew.tick();
    assert.equal(renewalOf(m, a), null);
    // Inside 24 hours: renewed once, with the rule's carry choice.
    m.t.clock = end - DAY + 60;
    await m.fd.autoRenew.tick();
    await m.fd.autoRenew.tick();
    const rn = renewalOf(m, a);
    assert.ok(rn, 'a renewal was asked');
    assert.equal(m.fd.approvals.list({ harnessId: a.h.id }).filter((r) => r.pred === a.localId).length, 1, 'once');
    assert.equal(rn.alias, 'default');
    assert.equal(rn.carry, 'all');
    assert.equal(await m.t.engine.whenDone(rn.localId), 'active');

    // Before the term end the alias still names the old contract.
    assert.equal((await callAlias(m, a)).status, 200);
    assert.deepEqual([callsOn(m, a.localId), callsOn(m, rn.localId)], [1, 0]);

    // One call in flight on the old contract across its term end.
    let release;
    m.t.upstream = async () => { await new Promise((r) => { release = r; }); return chatAnswer('slow'); };
    const slow = callAlias(m, a, 'slow one');
    while (!release) await tick();
    m.t.clock = end;
    m.t.upstream = async () => chatAnswer('fast');
    // At the term end, a new call goes to the renewal while the old one is still in flight.
    assert.equal((await callAlias(m, a, 'after the end')).status, 200);
    assert.deepEqual([callsOn(m, a.localId), callsOn(m, rn.localId)], [1, 1]);
    const sw = m.fd.autoRenew.tick();
    for (let i = 0; i < 20; i += 1) await tick();
    assert.equal(m.t.w.records.get(a.id).state, 'active', 'the old contract is not ended under a call in flight');
    release();
    assert.equal((await slow).status, 200, 'the call in flight finished on the old contract');
    await sw;
    assert.equal(m.t.w.records.get(a.id).state, 'ended');
    assert.deepEqual([callsOn(m, a.localId), callsOn(m, rn.localId)], [2, 1], 'three calls, each counted once, where it ran');
    assert.ok(m.t.checkpoints.some((c) => c.id === a.id && /\|Final:1\|/.test(c.text)), 'the old contract\'s closing checkpoint');
    assert.equal(m.t.bus.filter((e) => e.type === 'contract.paused').length, 0, 'both sides agree on every count');
    assert.equal((await callAlias(m, a, 'later')).status, 200);
    assert.deepEqual([callsOn(m, a.localId), callsOn(m, rn.localId)], [2, 2]);
  } finally {
    await m.close();
  }
});

test('a price rise goes to the owner\'s queue, not renewed', async () => {
  const m = await renewDoor();
  try {
    const a = await buy(m);
    m.t.svc = { ...m.t.svc, termsHash: 'ab'.repeat(32), contractTerms: { ...TERMS, unitPrice: '0.0002' } };
    m.t.clock = m.t.termEnd(a.id) - 3600;
    await m.fd.autoRenew.tick();
    const rn = renewalOf(m, a);
    assert.ok(rn);
    assert.equal(rn.state, 'pending_approval');
    assert.equal(rn.queueReason, 'price_rise');
    assert.equal(rn.localId, null, 'nothing bought');
    assert.equal(m.t.engine.listContracts().length, 1);
    assert.ok(m.fd.approvals.queue().some((q) => q.id === rn.id), 'the owner decides');
  } finally {
    await m.close();
  }
});

test('a rule with auto-renew off renews nothing; the harness is told its contract is expiring', async () => {
  const m = await renewDoor();
  try {
    const a = await buy(m, [rule({ autoRenew: false })]);
    m.t.clock = m.t.termEnd(a.id) - 3600;
    await m.fd.autoRenew.tick();
    await m.fd.autoRenew.tick();
    assert.equal(renewalOf(m, a), null, 'no renewal asked');
    assert.equal(m.fd.approvals.queue().length, 0, 'nor queued');
    assert.deepEqual(expiring(m, a).map((e) => [e.contractId, e.reason]), [[a.localId, 'auto_renew_off']], 'told once');
    // A deny rule first: no renewal either, and that is the reason given.
    const b = await buy(m);
    m.fd.buylists.put(b.h.id, [{ effect: 'deny', kind: 'model', seller: 'any', listing: 'any' }, rule()]);
    m.t.clock = m.t.termEnd(b.id) - 3600;
    await m.fd.autoRenew.tick();
    assert.equal(renewalOf(m, b), null);
    assert.deepEqual(expiring(m, b).map((e) => e.reason), ['deny_rule']);
  } finally {
    await m.close();
  }
});

test('past its term end a contract is not renewed; a renewal whose predecessor ended early takes the alias at once', async () => {
  const m = await renewDoor();
  try {
    // Junction41 has not ended it yet, but its term is over: too late to renew.
    const a = await buy(m);
    m.t.clock = m.t.termEnd(a.id) + 10;
    await m.fd.autoRenew.tick();
    assert.equal(renewalOf(m, a), null);

    const b = await buy(m);
    m.t.clock = m.t.termEnd(b.id) - 3600;
    await m.fd.autoRenew.tick();
    const rn = renewalOf(m, b);
    assert.equal(await m.t.engine.whenDone(rn.localId), 'active');
    // The owner ends the old contract before its term end: the renewal serves the alias from then.
    await m.fd.fleet.endContract(b.localId, 'buyer');
    assert.equal((await callAlias(m, b)).status, 200);
    assert.deepEqual([callsOn(m, b.localId), callsOn(m, rn.localId)], [0, 1]);
  } finally {
    await m.close();
  }
});

test('a renewal that fails sends contract.expiring with the reason: refused at once, or by 1C later', async () => {
  const m = await renewDoor();
  try {
    // Refused at once: the listing now needs SovGuard v2.
    const a = await buy(m);
    m.t.svc = { ...m.t.svc, sovguard: true };
    m.t.clock = m.t.termEnd(a.id) - 3600;
    await m.fd.autoRenew.tick();
    assert.equal(renewalOf(m, a).state, 'refused');
    assert.deepEqual(expiring(m, a).map((e) => e.reason), ['sovguard_v2_unavailable']);
    await m.fd.autoRenew.tick();
    assert.equal(expiring(m, a).length, 1, 'once');
  } finally {
    await m.close();
  }
  const m2 = await renewDoor();
  try {
    // Failed in 1C, after the rule passed it: by the time 1C checks, the listing no longer offers a model.
    const b = await buy(m2);
    m2.t.clock = m2.t.termEnd(b.id) - 3600;
    m2.t.client.getService = async (id) => (id === m2.t.svc.id ? { ...m2.t.svc, serviceType: 'agent' } : null);
    await m2.fd.autoRenew.tick();
    const rn = renewalOf(m2, b);
    assert.equal(rn.state, 'in_progress');
    await m2.t.engine.whenDone(rn.localId);
    await tick();
    await m2.fd.autoRenew.tick();
    assert.equal(m2.fd.approvals.get(rn.id).state, 'refused');
    assert.deepEqual(expiring(m2, b).map((e) => e.reason), ['kind_not_available']);
  } finally {
    await m2.close();
  }
});

test('an extension pushing the term end later delays the renewal and the switch', async () => {
  const m = await renewDoor();
  try {
    const a = await buy(m);
    const end = m.t.termEnd(a.id);
    await m.t.extend(a.id, 2 * DAY);
    // Inside the first end's 24 hours, but not the extended one's: nothing yet.
    m.t.clock = end - 3600;
    await m.fd.autoRenew.tick();
    assert.equal(renewalOf(m, a), null);
    m.t.clock = end + 2 * DAY - 3600;
    await m.fd.autoRenew.tick();
    const rn = renewalOf(m, a);
    assert.equal(await m.t.engine.whenDone(rn.localId), 'active');
    // A later extension after the renewal was bought: the switch waits for it.
    await m.t.extend(a.id, 3600);
    m.t.clock = end + 2 * DAY + 60;
    await m.fd.autoRenew.tick();
    assert.equal((await callAlias(m, a)).status, 200);
    assert.deepEqual([callsOn(m, a.localId), callsOn(m, rn.localId)], [1, 0], 'still the old contract');
    assert.equal(m.t.w.records.get(a.id).state, 'active');
    m.t.clock = end + 2 * DAY + 3600;
    await m.fd.autoRenew.tick();
    assert.equal(m.t.w.records.get(a.id).state, 'ended');
    assert.equal((await callAlias(m, a)).status, 200);
    assert.deepEqual([callsOn(m, a.localId), callsOn(m, rn.localId)], [1, 1]);
  } finally {
    await m.close();
  }
});

test('review I6: a running dispatcher files the not-served report for a bad hour itself, once', async () => {
  const m = await renewDoor();
  const a = await buy(m);
  let n = 0;
  m.t.upstream = async () => {
    n += 1;
    return n <= 3 ? { status: 500, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":"down"}') } : chatAnswer();
  };
  for (let i = 0; i < 10; i += 1) await callAlias(m, a);
  await m.fd.autoRenew.tick();
  assert.equal(m.t.notServed.length, 0, 'not while the hour runs');
  m.t.clock += 3600;
  await m.fd.autoRenew.tick();
  assert.equal(m.t.notServed.length, 1);
  assert.match(m.t.notServed[0].body.text, /\|Failed:3\|Total:10\|/);
  await m.fd.autoRenew.tick();
  assert.equal(m.t.notServed.length, 1, 'once');
  await m.close();
});

// ── 1F Task 7: the minute's housekeeping reads open disputes every 10 minutes ───────────────────────────────────────
test('1F: a dispute found while its webhook was lost reaches the queue and the harness at the next 10-minute check', async () => {
  const { sats, amt } = require('./helpers/buyer-world');
  const m = await renewDoor();
  try {
    const a = await buy(m);
    m.t.upstream = async () => chatAnswer('x'.repeat(3992));
    m.t.tamperMsg = (msg) => {
      if (!msg.receipt) return null;
      const r = msg.receipt;
      const extra = 21n * sats('0.0001');
      return { ...msg, receipt: { ...r, unitsOut: r.unitsOut + 21, cumUnits: r.cumUnits + 21, price: amt(sats(r.price) + extra),
        cumPrice: amt(sats(r.cumPrice) + extra), balance: amt(sats(r.balance) - extra) } };
    };
    assert.equal((await callAlias(m, a)).status, 200);
    await tick();
    const pc = () => m.fd.approvals.queue().find((e) => e.type === 'pause' && e.localId === a.localId);
    assert.equal(pc().reason, 'divergence');
    assert.ok(pc().choices.includes('dispute'));
    await m.fd.approvals.resolvePause(a.localId, 'dispute');
    assert.equal(pc().dispute.state, 'open');
    m.t.resolveDispute(a.id, 'found_buyer', 'unanswered'); // and no webhook arrives
    m.t.clock += 600;
    await m.fd.autoRenew.tick();
    await tick();
    assert.deepEqual(pc().dispute, { id: 'd-1', state: 'found_buyer', how: 'unanswered' });
    // Fable fix A2: the finding moved no count; the seller's is still past the buyer's, so resume names it.
    assert.deepEqual(pc().choices, ['resume_accept_seller_count', 'resume_checkpoint', 'end']);
    assert.match(pc().labels.resume_accept_seller_count, /^Resume and accept the seller's count: \d+ units, 21 more than yours$/);
    const ev = m.fd.events.list(a.h.id).filter((e) => e.type === 'contract.dispute_resolved');
    assert.equal(ev.length, 1);
    assert.deepEqual({ reason: ev[0].reason, contractId: ev[0].contractId }, { reason: 'unanswered', contractId: a.localId });
  } finally {
    await m.close();
  }
});

test('1F: an unrated review goes out from the minute\'s housekeeping once the hour after the end has passed', async () => {
  const m = await renewDoor();
  try {
    const a = await buy(m);
    assert.equal((await callAlias(m, a)).status, 200);
    await m.fd.fleet.endContract(a.localId, 'buyer');
    await m.fd.autoRenew.tick();
    assert.equal(m.t.reviews.length, 0, 'the harness may still rate it');
    m.t.clock += 3600;
    await m.fd.autoRenew.tick();
    assert.equal(m.t.reviews.length, 1);
    assert.equal(m.t.reviews[0].rating, 0);
    assert.equal(m.t.reviews[0].calls, 1);
  } finally {
    await m.close();
  }
});

test('owner round: the minute\'s housekeeping posts an unrecorded pause again', async () => {
  const m = await renewDoor();
  try {
    const a = await buy(m);
    m.t.pauseFails = 1;
    await m.t.engine.pauseContract(a.localId, 'canary');
    assert.equal(m.t.store.get(a.localId).paused.posted, false);
    await m.fd.autoRenew.tick();
    assert.equal(m.t.store.get(a.localId).paused.posted, true);
    assert.equal(m.t.w.records.get(a.id).state, 'paused');
  } finally {
    await m.close();
  }
});

test('owner round: paused time given back after the renewal started does not take the alias back', async () => {
  const m = await renewDoor();
  try {
    const a = await buy(m);
    const end = m.t.termEnd(a.id);
    m.t.clock = end - 3600;
    await m.fd.autoRenew.tick();
    const rn = renewalOf(m, a);
    assert.equal(await m.t.engine.whenDone(rn.localId), 'active');
    assert.equal(Date.parse(m.t.store.get(rn.localId).termStart) / 1000, end, 'Junction41 fixed its start at activation');
    // A finding for the buyer after the renewal was bought: Junction41 adds the paused time to the old contract.
    m.t.store.update(a.localId, (r) => { r.disputeSeconds = 600; });
    m.t.clock = end + 60;
    assert.equal((await callAlias(m, a)).status, 200);
    assert.deepEqual([callsOn(m, a.localId), callsOn(m, rn.localId)], [0, 1], 'the renewal serves from its own start');
  } finally {
    await m.close();
  }
});

test('2B Task 5: a data contract\'s renewal names its dataset (Junction41 refuses a renewal on another: CONTRACT_PRED_MISMATCH)', async () => {
  const { createAutoRenew } = require('../src/harness-renew');
  const t = Math.floor(Date.now() / 1000);
  const submitted = [];
  const reqs = {
    ['a'.repeat(64)]: { id: 'req_d', harnessId: 'h1', kind: 'data', datasetId: 'orchard', seller: SELLER, listingId: 'svc-data-1', mode: 'metered_term', term: 30, budget: '5', alias: 'orchard', price: { unitPrice: '0.001' } },
    ['b'.repeat(64)]: { id: 'req_m', harnessId: 'h1', kind: 'model', datasetId: null, seller: SELLER, listingId: 'svc-model-1', mode: 'metered_term', term: 30, budget: '5', alias: 'm', price: { unitPrice: '0.001' } },
  };
  const live = Object.keys(reqs).map((nonce) => ({ nonce, id: `c-${nonce[0]}`, state: 'active', termEnd: new Date((t + 3600) * 1000).toISOString() }));
  const ar = createAutoRenew({
    dir: fs.mkdtempSync(path.join(TEST_HOME, 'ar-')),
    approvals: {
      submit: async (h, body, internal) => { submitted.push({ h, body, internal }); return { requestId: `req_${submitted.length}`, state: 'pending_approval' }; },
      get: () => ({ state: 'pending_approval' }),
      forContract: (localId) => reqs[localId] || null,
    },
    buylists: { get: () => [rule({ kind: 'data' }), rule()] },
    fleet: { live: () => live, switchDue: async () => {} },
    now: () => t * 1000,
  });
  await ar.tick();
  assert.deepEqual(submitted.map((s) => [s.body.kind, s.body.datasetId, s.internal.pred]), [['data', 'orchard', 'a'.repeat(64)], ['model', undefined, 'b'.repeat(64)]]);
  assert.ok(!('datasetId' in submitted[1].body), 'a model renewal names no dataset');
});

test('2B Task 5 round 1: a renewal on a dataset matches its pinned rule (and a rule pinned to another dataset does not cover it)', async () => {
  const { createAutoRenew } = require('../src/harness-renew');
  const t = Math.floor(Date.now() / 1000);
  const go = async (rules) => {
    const submitted = [];
    const told = [];
    const nonce = 'c'.repeat(64);
    const req = { id: 'req_d', harnessId: 'h1', kind: 'data', datasetId: 'orchard', seller: SELLER, listingId: 'svc-data-1', mode: 'metered_term', term: 30, budget: '5', alias: 'orchard', price: { unitPrice: '0.001' } };
    const ar = createAutoRenew({
      dir: fs.mkdtempSync(path.join(TEST_HOME, 'ar-')),
      approvals: {
        submit: async (h, body) => { submitted.push(body); return { requestId: 'req_n', state: 'pending_approval' }; },
        get: () => ({ state: 'pending_approval' }), forContract: (l) => (l === nonce ? req : null),
      },
      buylists: { get: () => rules },
      fleet: { live: () => [{ nonce, id: 'c-1', state: 'active', termEnd: new Date((t + 3600) * 1000).toISOString() }], switchDue: async () => {} },
      emit: (type, d) => told.push([type, d.reason]),
      now: () => t * 1000,
    });
    await ar.tick();
    return { submitted, told };
  };
  const pinned = await go([rule({ kind: 'data', seller: SELLER, dataset: 'orchard' })]);
  assert.deepEqual(pinned.submitted.map((b) => b.datasetId), ['orchard'], 'its own pinned rule renews it');
  const other = await go([rule({ kind: 'data', seller: SELLER, dataset: 'pears' })]);
  assert.deepEqual([other.submitted, other.told], [[], [['contract.expiring', 'no_rule']]]);
});
