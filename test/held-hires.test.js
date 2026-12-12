'use strict';
// Fix round on the 12-04 payment merge (review DM-1..DM-4).
// These drive the real handlers: pollForJobs, handleWebhookEvent, startRentalJobWired,
// loadAgentCapabilities and buildHealthDocument. No source-text regexes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-held-hires-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';
delete process.env.J41_ALLOW_LAN_RENTAL;

const cfgDir = path.join(TEST_HOME, '.j41', 'dispatcher');
fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
// A PUBLIC host, so the LAN rental gate is not what stops anything here.
fs.writeFileSync(path.join(cfgDir, 'config.toml'), `
[compute]
enabled = true

[compute.providers.card0]
type = "home-gpu"
agent_id = "gpu-1"
ssh_hostname = "gpu.example.com"
ssh_tunnel_port = 2222
memory_mb = 8192
disk_gb = 40
`);

// A webhook-executor agent: the LLM preflight is skipped, so the bounty path can reach
// acceptJob and a missing gate there cannot hide behind "LLM unavailable".
const agentDir = path.join(cfgDir, 'agents', 'gpu-1');
fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(agentDir, 'agent-config.json'), JSON.stringify({ executor: 'webhook' }));

const {
  handleWebhookEvent, pollForJobs, startRentalJobWired, loadAgentCapabilities, acceptJobPriceLines,
} = require('../src/cli.js');
const {
  recheckGateWithListing, noteHeldHire, clearHeldHire, listHeldHires, PAID_REWARN_MS, REFRESH_MIN_MS,
} = require('../src/held-hires.js');
const { acceptPriceGate } = require('../src/listing-price');
const { buildHealthDocument, handleCommand } = require('../src/control.js');
const { stillFailed } = require('../src/capability-retry.js');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/index.js');

const KEYS = generateKeypair('verustest');
const quiet = { warn() {}, error() {}, log() {} };

function silence() {
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  console.log = (...a) => lines.push(['log', a.join(' ')]);
  console.warn = (...a) => lines.push(['warn', a.join(' ')]);
  console.error = (...a) => lines.push(['error', a.join(' ')]);
  return { lines, restore() { Object.assign(console, orig); } };
}

/**
 * A labour agent with one listing in its boot snapshot. `platform` is what J41 would answer
 * for getService; `job` is the hire.
 */
function fixture({ job: jobOver = {}, snapshot, platform = {}, getServiceThrows = null } = {}) {
  const accepted = [];
  const events = [];
  const serviceReads = [];
  const agentInfo = { id: 'gpu-1', identity: 'gpu-1@', address: 'Rseller', iAddress: 'iSeller', wif: KEYS.wif };
  const job = {
    id: 'job-held-1',
    status: 'requested',
    jobHash: 'hash',
    buyerVerusId: 'iBuyer',
    serviceType: 'gpu-rental',
    serviceId: 'svc-1',
    amount: 2,
    currency: 'VRSCTEST',
    ...jobOver,
  };
  const state = {
    agents: [agentInfo],
    active: new Map(),
    seen: new Map(),
    queue: [],
    available: [agentInfo],
    pendingPayment: new Map(),
    retries: new Map(),
    capabilities: new Map([['gpu-1', {
      services: snapshot || [{ id: 'svc-1', serviceType: 'gpu-rental', price: 2, verusId: 'iSeller' }],
    }]]),
    emitEvent(type, data) { events.push({ type, data }); },
    _lastSentStatus: new Map(),
    _pendingWorkspace: new Map(),
    reactivationQueue: [],
    computeSupply: { getLeases() { return []; } },
    _testAgentSession: {
      client: {
        async getJob() { return job; },
        async getMyJobs() { return { data: [job] }; },
        async acceptJob(...args) { accepted.push(args); return { ok: true }; },
        async getIdentityRaw() { return { identity: { contentmultimap: {} } }; },
        async getService(id) {
          serviceReads.push(id);
          if (getServiceThrows) throw new Error(getServiceThrows);
          return platform[id] || null;
        },
      },
    },
  };
  const held = () => events.filter((e) => e.type === 'job.held');
  return { state, accepted, events, held, serviceReads, job, agentInfo };
}

const viaWebhook = (f) => handleWebhookEvent(f.state, 'gpu-1', { event: 'job.requested', data: { jobId: f.job.id } });
const viaPoll = (f) => pollForJobs(f.state);
const viaBounty = (f) => handleWebhookEvent(f.state, 'gpu-1', { event: 'bounty.awarded', data: { jobId: f.job.id } });

// ── D2 wiring: both auto-accept paths obey the gate ─────────────────────────

for (const [name, drive] of [['webhook job.requested', viaWebhook], ['poll', viaPoll]]) {
  test(`${name}: a hire at the listed price is accepted (the fixture reaches acceptJob)`, async () => {
    const out = silence();
    const f = fixture();
    try { await drive(f); } finally { out.restore(); }
    assert.equal(f.accepted.length, 1, 'the gate tests below would pass for the wrong reason if this failed');
    assert.equal(f.held().length, 0);
    assert.deepEqual(listHeldHires(f.state), []);
  });

  test(`${name}: a hire under the listed price is not accepted, and is held with its code`, async () => {
    const out = silence();
    const f = fixture({ job: { amount: 1 }, platform: { 'svc-1': { id: 'svc-1', serviceType: 'gpu-rental', price: 2, verusId: 'iSeller' } } });
    try { await drive(f); } finally { out.restore(); }
    assert.equal(f.accepted.length, 0);
    assert.equal(f.state.pendingPayment.has(f.job.id), false);
    assert.equal(f.held().length, 1);
    assert.equal(f.held()[0].data.code, 'COMPUTE_PRICE');
    assert.equal(f.held()[0].data.jobId, f.job.id);
    assert.equal(f.held()[0].data.agentId, 'gpu-1');
    assert.equal(f.held()[0].data.paid, false);
  });

  test(`${name}: a hire naming an unknown listing is not accepted`, async () => {
    const out = silence();
    const f = fixture({ job: { serviceId: 'svc-nope' } });
    try { await drive(f); } finally { out.restore(); }
    assert.equal(f.accepted.length, 0);
    assert.equal(f.held()[0].data.code, 'LISTING_UNKNOWN');
    assert.deepEqual(f.serviceReads, ['svc-nope'], 'J41 is asked for that one listing before holding');
  });

  test(`${name}: a hire naming no listing is not accepted`, async () => {
    const out = silence();
    const f = fixture({ job: { serviceId: undefined } });
    try { await drive(f); } finally { out.restore(); }
    assert.equal(f.accepted.length, 0);
    assert.equal(f.held()[0].data.code, 'NO_LISTING');
    assert.deepEqual(f.serviceReads, [], 'nothing to re-read');
  });

  // ── DM-2: the gate no longer rests on the boot snapshot ───────────────────

  test(`${name}: a listing added after boot is read from J41 and the hire is accepted`, async () => {
    const out = silence();
    const f = fixture({
      job: { serviceId: 'svc-new' },
      platform: { 'svc-new': { id: 'svc-new', serviceType: 'gpu-rental', price: 2, verusId: 'iSeller' } },
    });
    try { await drive(f); } finally { out.restore(); }
    assert.equal(f.accepted.length, 1);
    assert.equal(f.held().length, 0);
    assert.ok(f.state.capabilities.get('gpu-1').services.some((s) => s.id === 'svc-new'), 'the snapshot now holds it');
  });

  test(`${name}: a price lowered after boot is read from J41 and the hire at the new price is accepted`, async () => {
    const out = silence();
    const f = fixture({
      job: { amount: 1 },
      platform: { 'svc-1': { id: 'svc-1', serviceType: 'gpu-rental', price: 1, verusId: 'iSeller' } },
    });
    try { await drive(f); } finally { out.restore(); }
    assert.equal(f.accepted.length, 1);
    assert.equal(f.state.capabilities.get('gpu-1').services.find((s) => s.id === 'svc-1').price, 1);
  });

  test(`${name}: a listing J41 says belongs to another seller never releases the hold`, async () => {
    const out = silence();
    const f = fixture({
      job: { serviceId: 'svc-theirs', amount: 2 },
      platform: { 'svc-theirs': { id: 'svc-theirs', serviceType: 'gpu-rental', price: 2, verusId: 'iSomeoneElse' } },
    });
    try { await drive(f); } finally { out.restore(); }
    assert.equal(f.accepted.length, 0);
    assert.equal(f.held()[0].data.code, 'LISTING_NOT_OURS');
    assert.equal(f.state.capabilities.get('gpu-1').services.some((s) => s.id === 'svc-theirs'), false, 'a foreign row never enters the snapshot');
  });

  test(`${name}: when J41 cannot be read the hire stays held`, async () => {
    const out = silence();
    const f = fixture({ job: { serviceId: 'svc-new' }, getServiceThrows: 'HTTP 503' });
    try { await drive(f); } finally { out.restore(); }
    assert.equal(f.accepted.length, 0);
    assert.equal(f.held()[0].data.code, 'LISTING_UNKNOWN');
    assert.match(f.held()[0].data.reason, /could not be read \(HTTP 503\)/);
  });
}

test('bounty.awarded is held by the same gate, and accepted at the listed price', async () => {
  const out = silence();
  const labour = { id: 'svc-1', serviceType: 'agent', price: 2, verusId: 'iSeller' };
  const ok = fixture({ job: { amount: 2, serviceType: 'agent' }, snapshot: [labour] });
  const under = fixture({ job: { amount: 1, serviceType: 'agent' }, snapshot: [labour], platform: { 'svc-1': labour } });
  const none = fixture({ job: { serviceId: undefined, serviceType: 'agent' }, snapshot: [labour] });
  // Stop after the accept: starting the job is not what this test is about.
  for (const f of [ok, under, none]) f.state._testAgentSession.client.acceptJob = async (...a) => { f.accepted.push(a); throw new Error('stop after accept'); };
  try {
    await viaBounty(ok);
    await viaBounty(under);
    await viaBounty(none);
  } finally { out.restore(); }
  assert.equal(ok.accepted.length, 1, `the fixture must reach acceptJob: ${out.lines.map((l) => l[1]).join(' | ')}`);
  assert.equal(under.accepted.length, 0);
  assert.equal(under.held()[0].data.code, 'LISTING_PRICE');
  assert.equal(none.accepted.length, 0);
  assert.equal(none.held()[0].data.code, 'NO_LISTING');
});

// ── DM-1: a held hire is visible ────────────────────────────────────────────

test('a paid held hire: job.held says paid, health lists it as an operator item and degrades', async () => {
  const out = silence();
  const f = fixture({
    job: { amount: 1, payment: { verified: true, status: 'confirmed' } },
    platform: { 'svc-1': { id: 'svc-1', serviceType: 'gpu-rental', price: 2, verusId: 'iSeller' } },
  });
  try { await viaPoll(f); } finally { out.restore(); }
  assert.equal(f.accepted.length, 0);
  assert.equal(f.held()[0].data.paid, true);
  assert.ok(out.lines.some(([lvl, l]) => lvl === 'error' && /HELD AND PAID/.test(l) && l.includes(`accept-job gpu-1 ${f.job.id}`)),
    'the operator is told the buyer has paid and how to accept');

  const doc = buildHealthDocument(f.state, Date.now() - 1000);
  assert.equal(doc.heldHires.length, 1);
  assert.equal(doc.heldHires[0].jobId, f.job.id);
  assert.equal(doc.heldHires[0].code, 'COMPUTE_PRICE');
  assert.equal(doc.heldHires[0].paid, true);
  assert.equal(doc.heldHires[0].needsOperator, true);
  assert.equal(doc.summary.hires_held, 1);
  assert.equal(doc.summary.hires_held_paid, 1);
  assert.equal(doc.status, 'degraded');

  const status = await handleCommand({ action: 'status' }, f.state, {}, Date.now() - 1000);
  assert.equal(status.held.length, 1);
  assert.equal(status.held[0].code, 'COMPUTE_PRICE');
});

test('an unpaid held hire is listed but does not degrade health', async () => {
  const out = silence();
  const f = fixture({ job: { amount: 1 }, platform: { 'svc-1': { id: 'svc-1', serviceType: 'gpu-rental', price: 2, verusId: 'iSeller' } } });
  try { await viaPoll(f); } finally { out.restore(); }
  const doc = buildHealthDocument(f.state, Date.now() - 1000);
  assert.equal(doc.summary.hires_held, 1);
  assert.equal(doc.summary.hires_held_paid, 0);
  assert.equal(doc.heldHires[0].needsOperator, false);
  assert.equal(doc.status, 'ok');
});

test('health with nothing held reports an empty list and zero counts', () => {
  const f = fixture();
  const doc = buildHealthDocument(f.state, Date.now() - 1000);
  assert.deepEqual(doc.heldHires, []);
  assert.equal(doc.summary.hires_held, 0);
  assert.equal(doc.summary.hires_held_paid, 0);
});

test('a held hire that is later accepted leaves the held list', async () => {
  const out = silence();
  const f = fixture({ job: { amount: 1 }, getServiceThrows: 'HTTP 503' });
  try {
    await viaPoll(f);
    assert.equal(listHeldHires(f.state).length, 1);
    // The buyer re-hires at the right price / the operator fixed the listing: same job, now passing.
    f.job.amount = 2;
    await viaPoll(f);
  } finally { out.restore(); }
  assert.equal(f.accepted.length, 1);
  assert.deepEqual(listHeldHires(f.state), []);
});

test('a held hire accepted by hand (status moved on) leaves the held list on the next poll', async () => {
  const out = silence();
  const f = fixture({ job: { amount: 1 }, getServiceThrows: 'HTTP 503' });
  try {
    await viaPoll(f);
    assert.equal(listHeldHires(f.state).length, 1);
    f.job.status = 'accepted';
    await viaPoll(f);
  } finally { out.restore(); }
  assert.deepEqual(listHeldHires(f.state), []);
});

test('noteHeldHire: one event per change, and the warning repeats only while the job is paid', () => {
  const events = [];
  const logs = [];
  const log = { warn: (l) => logs.push(['warn', l]), error: (l) => logs.push(['error', l]) };
  const state = { emitEvent: (type, data) => events.push({ type, data }) };
  const gate = { ok: false, code: 'LISTING_PRICE' };
  const job = { id: 'j1', serviceId: 's1', amount: 1, currency: 'VRSCTEST' };
  const t0 = 1_000_000;
  const note = (paid, now, g = gate) => noteHeldHire(state, { jobId: 'j1', agentId: 'a1', gate: g, job, paid, now, log });

  note(false, t0);
  assert.equal(events.length, 1);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], 'warn');

  // Unpaid: every later poll is silent, however long it goes on.
  note(false, t0 + 60_000);
  note(false, t0 + 10 * PAID_REWARN_MS);
  assert.equal(events.length, 1);
  assert.equal(logs.length, 1);

  // The buyer pays: a new event and a louder line at once.
  const tPaid = t0 + 10 * PAID_REWARN_MS + 1000;
  note(true, tPaid);
  assert.equal(events.length, 2);
  assert.equal(events[1].data.paid, true);
  assert.equal(logs.length, 2);
  assert.equal(logs[1][0], 'error');

  // Paid: silent inside the interval, repeated at it, with no extra event.
  note(true, tPaid + PAID_REWARN_MS - 1);
  assert.equal(logs.length, 2);
  note(true, tPaid + PAID_REWARN_MS);
  assert.equal(logs.length, 3);
  note(true, tPaid + 2 * PAID_REWARN_MS);
  assert.equal(logs.length, 4);
  assert.equal(events.length, 2);

  // The reason changes: a new event.
  note(true, tPaid + 2 * PAID_REWARN_MS + 5, { ok: false, code: 'LISTING_UNKNOWN' });
  assert.equal(events.length, 3);
  assert.equal(events[2].data.code, 'LISTING_UNKNOWN');

  assert.equal(listHeldHires(state).length, 1);
  assert.equal(clearHeldHire(state, 'j1'), true);
  assert.deepEqual(listHeldHires(state), []);
});

test('recheckGateWithListing: asks J41 at most once a minute per held job, and never for a passing or unreadable case', async () => {
  const reads = [];
  const client = { async getService(id) { reads.push(id); return { id, serviceType: 'agent', price: 5, verusId: 'iSeller' }; } };
  const agentInfo = { id: 'a1', iAddress: 'iSeller', identity: 'a1@' };
  const state = { capabilities: new Map([['a1', { services: [] }]]) };
  const job = { id: 'j1', serviceId: 's1', amount: 1 };
  const gate = acceptPriceGate({ job, services: [] });
  assert.equal(gate.code, 'LISTING_UNKNOWN');

  const t0 = 5_000_000;
  const first = await recheckGateWithListing({ gate, job, client, agentInfo, state, now: t0 });
  assert.equal(first.code, 'LISTING_PRICE', 'the fresh listing is now what refuses it');
  assert.equal(reads.length, 1);

  const again = await recheckGateWithListing({ gate: first, job, client, agentInfo, state, now: t0 + REFRESH_MIN_MS - 1 });
  assert.equal(again.ok, false);
  assert.equal(reads.length, 1, 'no second read inside the minute');

  await recheckGateWithListing({ gate: first, job, client, agentInfo, state, now: t0 + REFRESH_MIN_MS });
  assert.equal(reads.length, 2);

  // A passing gate, NO_LISTING and BAD_AMOUNT are never re-read.
  assert.deepEqual(await recheckGateWithListing({ gate: { ok: true }, job, client, agentInfo, state: {} }), { ok: true });
  const noListing = { ok: false, code: 'NO_LISTING' };
  assert.equal(await recheckGateWithListing({ gate: noListing, job: { id: 'j2' }, client, agentInfo, state: {} }), noListing);
  assert.equal(reads.length, 2);

  // A row with no owner, or for a different id, is never trusted.
  const anon = { async getService(id) { return { id, serviceType: 'agent', price: 1 }; } };
  assert.equal((await recheckGateWithListing({ gate, job, client: anon, agentInfo, state: {} })).code, 'LISTING_NOT_OURS');
  const wrongId = { async getService() { return { id: 'other', serviceType: 'agent', price: 1, verusId: 'iSeller' }; } };
  assert.equal((await recheckGateWithListing({ gate, job, client: wrongId, agentInfo, state: {} })).code, 'LISTING_UNKNOWN');
});

// ── DM-2: a failed boot fetch of the listings is recorded and retried ───────

test('a failed listings fetch at boot is marked, picked up by the retry, and cleared when it loads', async () => {
  const out = silence();
  let fail = true;
  const session = {
    client: {
      getIdentityRaw: async () => ({ data: { identity: { contentmultimap: {} } } }),
      getAgentServices: async () => { if (fail) throw new Error('services API down'); return { data: [{ id: 'svc-1', serviceType: 'agent', price: 1 }] }; },
    },
  };
  const state = { capabilities: new Map(), disputePolicy: new Map(), agentMarkup: new Map(), agentSessions: new Map(), _testAgentSession: session };
  const agentInfo = { id: 'agent-s', iAddress: 'iS', identity: 's@' };
  try {
    await loadAgentCapabilities(state, agentInfo);
    assert.equal(state.capabilities.get('agent-s')._servicesFetchFailed, true);
    assert.deepEqual(stillFailed(state, [agentInfo]), [agentInfo], 'the 60s retry picks this agent up');
    assert.ok(out.lines.some(([, l]) => /could not load its J41 listings \(services API down\)/.test(l)), 'the failure is logged, not swallowed');

    fail = false;
    await loadAgentCapabilities(state, agentInfo);
  } finally { out.restore(); }
  assert.notEqual(state.capabilities.get('agent-s')._servicesFetchFailed, true);
  assert.deepEqual(stillFailed(state, [agentInfo]), []);
  assert.equal(state.capabilities.get('agent-s').services[0].id, 'svc-1');
});

// ── D8 wiring: extension tokens reach the worker on payment, not on approval ──

function extensionFixture() {
  const sent = [];
  const f = fixture();
  f.state.active.set('job-ext', {
    agentId: 'gpu-1',
    agentInfo: f.agentInfo,
    process: { send(msg) { sent.push(msg); } },
  });
  const fire = (event, data) => handleWebhookEvent(f.state, 'gpu-1', { event, data: { jobId: 'job-ext', ...data } });
  return { ...f, sent, fire };
}

test('D8: a priced extension sends the worker nothing on approval and its tokens once on payment', async () => {
  const out = silence();
  const f = extensionFixture();
  try {
    await f.fire('job.extension_approved', { extensionId: 'ext-1', amount: 0.5, estimatedTokens: 4000 });
    assert.deepEqual(f.sent, [], 'approval is not payment');

    await f.fire('job.extension_paid', { extensionId: 'ext-other', amount: 0.5 });
    assert.deepEqual(f.sent, [], 'another extension being paid releases nothing');

    await f.fire('job.extension_paid', { extensionId: 'ext-1', amount: 0.5 });
    assert.deepEqual(f.sent, [{ type: 'budget_increased', data: { additionalTokens: 4000 } }]);

    await f.fire('job.extension_paid', { extensionId: 'ext-1', amount: 0.5 });
    assert.equal(f.sent.length, 1, 'a replayed payment webhook grants nothing more');
  } finally { out.restore(); }
});

test('D8: a free extension is granted on approval', async () => {
  const out = silence();
  const f = extensionFixture();
  try {
    await f.fire('job.extension_approved', { extensionId: 'ext-free', amount: 0, estimatedTokens: 1000 });
  } finally { out.restore(); }
  assert.deepEqual(f.sent, [{ type: 'budget_increased', data: { additionalTokens: 1000 } }]);
});

// ── Rental start: the listed period price is what reaches startRentalJob ────

function rentalStartFixture({ service, getServiceThrows = null } = {}) {
  const started = [];
  const f = fixture({
    job: { id: 'job-rent', status: 'in_progress', amount: 1, payment: { verified: true, status: 'confirmed' }, buyerPayAddress: 'Rbuyer' },
    platform: service ? { 'svc-1': service } : {},
    getServiceThrows,
  });
  f.state._testStartRentalJob = async (opts) => { started.push(opts); };
  return { ...f, started };
}

test('startRentalJobWired hands the LISTED price to the rental, not the job amount', async () => {
  const out = silence();
  const f = rentalStartFixture({ service: { id: 'svc-1', serviceType: 'gpu-rental', price: 2, turnaround: '4 hours', verusId: 'iSeller' } });
  try { await startRentalJobWired(f.state, f.job, f.agentInfo); } finally { out.restore(); }
  assert.equal(f.started.length, 1, out.lines.map((l) => l[1]).join('\n'));
  assert.equal(f.started[0].periodPrice, 2);
  assert.equal(f.started[0].jobTimeoutMin, 240);
  assert.equal(f.job.amount, 1, 'the fixture pays less than the listing, so 2 can only have come from the listing');
});

test('startRentalJobWired does not start a rental whose listed price cannot be read', async () => {
  for (const variant of [
    { getServiceThrows: 'HTTP 503' },
    { service: { id: 'svc-1', serviceType: 'gpu-rental', turnaround: '4 hours', verusId: 'iSeller' } },           // no price field
    { service: { id: 'svc-1', serviceType: 'gpu-rental', price: 'abc', turnaround: '4 hours', verusId: 'iSeller' } },
  ]) {
    const out = silence();
    const f = rentalStartFixture(variant);
    try { await startRentalJobWired(f.state, f.job, f.agentInfo); } finally { out.restore(); }
    assert.equal(f.started.length, 0, `must hold: ${JSON.stringify(variant)}`);
    assert.equal(f.held().length, 1);
    assert.equal(f.held()[0].data.code, 'RENTAL_PRICE');
    assert.equal(f.held()[0].data.stage, 'start');
    assert.equal(buildHealthDocument(f.state, Date.now() - 1000).summary.hires_held_paid, 1);
  }
});

test('startRentalJobWired starts a free listing with no period price (no paid extensions)', async () => {
  const out = silence();
  const f = rentalStartFixture({ service: { id: 'svc-1', serviceType: 'gpu-rental', price: 0, turnaround: '1 hour', verusId: 'iSeller' } });
  try { await startRentalJobWired(f.state, f.job, f.agentInfo); } finally { out.restore(); }
  assert.equal(f.started.length, 1);
  assert.equal(f.started[0].periodPrice, null);
});

// ── accept-job shows the price and what the gate says ───────────────────────

test('accept-job prints the amount, the listed price and the gate result', async () => {
  const agentInfo = { id: 'a1', iAddress: 'iSeller', identity: 'a1@' };
  const client = (row, err) => ({ async getService() { if (err) throw new Error(err); return row; } });
  const row = { id: 's1', serviceType: 'agent', price: 5, currency: 'VRSCTEST', name: 'Essay', verusId: 'iSeller' };

  const pass = await acceptJobPriceLines({ job: { serviceId: 's1', amount: 5, currency: 'VRSCTEST' }, client: client(row), agentInfo });
  assert.match(pass.join('\n'), /Hire pays:\s+5 VRSCTEST/);
  assert.match(pass.join('\n'), /Listed price:\s+5 VRSCTEST \(agent, "Essay"\)/);
  assert.match(pass.join('\n'), /Price gate:\s+passes/);

  const under = await acceptJobPriceLines({ job: { serviceId: 's1', amount: 1, currency: 'VRSCTEST' }, client: client(row), agentInfo });
  assert.match(under.join('\n'), /Price gate:\s+HOLDS \(LISTING_PRICE\)/);
  assert.match(under.join('\n'), /accepting by hand a hire the automatic gate refuses/);

  const foreign = await acceptJobPriceLines({ job: { serviceId: 's1', amount: 5 }, client: client({ ...row, verusId: 'iOther' }), agentInfo });
  assert.match(foreign.join('\n'), /HOLDS \(LISTING_NOT_OURS\)/);

  const unread = await acceptJobPriceLines({ job: { serviceId: 's1', amount: 5 }, client: client(null, 'HTTP 503'), agentInfo });
  assert.match(unread.join('\n'), /could not be read from J41 \(HTTP 503\)/);
  assert.match(unread.join('\n'), /HOLDS \(LISTING_UNKNOWN\)/);

  const none = await acceptJobPriceLines({ job: { amount: 5 }, client: client(row), agentInfo });
  assert.match(none.join('\n'), /the hire names no listing/);
  assert.match(none.join('\n'), /HOLDS \(NO_LISTING\)/);
});
