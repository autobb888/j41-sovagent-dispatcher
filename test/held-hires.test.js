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

const { keyOf } = require('./helpers/key-of');
const { BUYER } = require('./helpers/refund-fits');
const { AS_PAID, AS_SIGNED, NO_NODE } = require('./helpers/signed-hire');
const { partyOf } = require('../src/job-parties');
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
  recheckGateWithListing, noteHeldHire, clearHeldHire, listHeldHires, PAID_REWARN_MS, REFRESH_MIN_MS, heldDismissLines,
  reconcileHeldHires, UNSEEN_POLLS_BEFORE_LOOKUP, HELD_MAX,
} = require('../src/held-hires.js');
const { acceptPriceGate } = require('../src/listing-price');
const { buildHealthDocument, handleCommand } = require('../src/control.js');
const { stillFailed } = require('../src/capability-retry.js');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/index.js');

const { buildDeliverMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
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
  const agentInfo = { id: 'gpu-1', identity: 'gpu-1@', address: 'Rseller', iAddress: 'iSeller', key: keyOf({ wif: KEYS.wif }) };
  const job = {
    id: 'job-held-1',
    status: 'requested',
    jobHash: 'hash',
    buyerVerusId: BUYER,
    serviceType: 'gpu-rental',
    serviceId: 'svc-1',
    amount: 2,
    currency: 'VRSCTEST',
    ...jobOver,
  };
  const state = {
    hireChecks: AS_SIGNED, chainSource: NO_NODE,
    paymentLook: AS_PAID,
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

  test(`${name}: a listing with two currencies: the hire is held to the price in its own, with either Junction41`, async () => {
    const usdtFirst = {
      id: 'svc-1', serviceType: 'gpu-rental', price: 2, currency: 'USDT', verusId: 'iSeller',
      acceptedCurrencies: [{ currency: 'USDT', price: 2 }, { currency: 'VRSCTEST', price: 40 }],
    };
    const onlyUsdt = { ...usdtFirst, acceptedCurrencies: [{ currency: 'USDT', price: 2 }] };
    for (const [service, amount, code] of [[usdtFirst, 2, 'COMPUTE_PRICE'], [usdtFirst, 40, null], [onlyUsdt, 2, 'LISTING_CURRENCY']]) {
      // An older Junction41 shows the first price as the floor; a new one says which currency its numbers are in.
      for (const shown of [
        { minAcceptableAmount: 2, pricing: { servicePrice: 2 } },
        { minAcceptableAmount: service === usdtFirst ? 40 : null, pricing: { servicePrice: 40, currency: 'VRSCTEST' } },
      ]) {
        const out = silence();
        const f = fixture({ job: { amount, ...shown }, snapshot: [service], platform: { 'svc-1': service } });
        try { await drive(f); } finally { out.restore(); }
        assert.equal(f.accepted.length, code ? 0 : 1, `${amount} ${code} ${JSON.stringify(shown)}`);
        assert.equal(f.held()[0]?.data.code ?? null, code);
        if (code) assert.deepEqual(f.serviceReads, ['svc-1'], 'the listing is read again before the hire is held');
      }
    }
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

// ── A hire that Junction41 didn't answer for is asked for again ─────────────

const failure = (statusCode, code) => Object.assign(new Error(`${code}: no luck`), { statusCode, code });
for (const [what, error, asked] of [
  ['a gateway that is down', failure(502, 'HTTP_ERROR'), 2],
  ['a check of the signature that is away', failure(503, 'VERIFICATION_UNAVAILABLE'), 2],
  ['no answer in time', failure(408, 'TIMEOUT'), 2],
  ['too many questions', failure(429, 'RATE_LIMITED'), 2],
  ['a session that is over', failure(401, 'UNAUTHORIZED'), 2],
  ['a line that broke', Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }), 2],
  ['a refusal', failure(400, 'INVALID_STATUS'), 1],
]) {
  test(`poll: after ${what}, the next poll ${asked === 2 ? 'accepts the hire' : "doesn't ask again, and it is held"}`, async () => {
    const f = fixture();
    const { client } = f.state._testAgentSession;
    const { acceptJob } = client;
    client.acceptJob = async (...args) => { await acceptJob(...args); if (f.accepted.length === 1) throw error; };
    const out = silence();
    try { await viaPoll(f); await viaPoll(f); await viaPoll(f); } finally { out.restore(); }
    assert.equal(f.accepted.length, asked, out.lines.join('\n'));
    const isRefused = asked === 1; // it waits in the list of what is held (hire-signature-wired.test.js), and nobody waits for its payment
    assert.equal(f.state.pendingPayment.get(f.job.id)?.accepted, isRefused ? undefined : true);
    assert.equal(f.state.heldHires?.get(f.job.id)?.code, isRefused ? 'INVALID_STATUS' : undefined);
    assert.equal(out.lines.filter(([, line]) => line.includes('Failed to accept job')).length, isRefused ? 0 : 1);
  });
}

test("poll: a hire that Junction41 couldn't show is looked at again", async () => {
  const f = fixture();
  const { client } = f.state._testAgentSession;
  const { getJob } = client;
  let looks = 0;
  client.getJob = async () => { looks += 1; if (looks === 1) throw failure(502, 'HTTP_ERROR'); return getJob(); };
  const out = silence();
  try { await viaPoll(f); await viaPoll(f); } finally { out.restore(); }
  assert.equal(f.accepted.length, 1, out.lines.join('\n'));
});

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
  assert.ok(out.lines.some(([lvl, l]) => lvl === 'error' && /HELD AND PAID/.test(l) && l.includes(`accept-job gpu-1 ${f.job.id}`) && l.includes(`decline gpu-1 ${f.job.id}`)),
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
  Object.assign(f.state._testAgentSession.client, {
    getJob: async (id) => ({ id, status: 'in_progress' }), getExtensions: async () => ['ext-1', 'ext-other'].map((id) => ({ id, status: 'paid', kind: 'extension', amount: 0.5 })),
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
    assert.deepEqual(f.sent, [{ type: 'budget_increased', data: { additionalTokens: 4000, extensionId: 'ext-1' } }]);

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
  assert.deepEqual(f.sent, [{ type: 'budget_increased', data: { additionalTokens: 1000, extensionId: 'ext-free' } }]);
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

test('startRentalJobWired: the period price is the one in the job\'s currency', async () => {
  const service = { id: 'svc-1', serviceType: 'gpu-rental', price: 2, currency: 'USDT', turnaround: '4 hours', verusId: 'iSeller' };
  const both = [{ currency: 'USDT', price: 2 }, { currency: 'VRSC', price: 40 }];
  for (const [acceptedCurrencies, price, what] of [
    [both, 40, 'the listing\'s in that currency'],
    [both.slice(0, 1), null, 'none: the paid period runs, and no extension is sold at a price in dollars'],
  ]) {
    const out = silence();
    const f = rentalStartFixture({ service: { ...service, acceptedCurrencies } });
    try { await startRentalJobWired(f.state, f.job, f.agentInfo); } finally { out.restore(); }
    assert.equal(f.started.length, 1, what);
    assert.equal(f.started[0].periodPrice, price, what);
    assert.equal(f.held().length, 0);
  }
});

test('a rental is delivered, and its machine attached, by what the key signed', async () => {
  const out = silence();
  const f = rentalStartFixture({ service: { id: 'svc-1', serviceType: 'gpu-rental', price: 2, turnaround: '4 hours', verusId: 'iSeller' } });
  try { await startRentalJobWired(f.state, f.job, f.agentInfo); } finally { out.restore(); }
  const { signDeliver, signMessage } = f.started[0];
  const { signature, timestamp } = await signDeliver({ hash: 'cd'.repeat(32) });
  assert.equal(verifyVerusMessage(buildDeliverMessage({ jobHash: f.job.jobHash, deliveryHash: 'cd'.repeat(32), timestamp }), KEYS.address, signature), true);
  assert.ok(Math.abs(timestamp - Date.now() / 1000) < 60);
  assert.equal(verifyVerusMessage('J41-EDGE', KEYS.address, await signMessage('J41-EDGE')), true);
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

  const two = { ...row, currency: 'USDT', acceptedCurrencies: [{ currency: 'USDT', price: 5 }, { currency: 'VRSC', price: 100 }] };
  const inVrsc = await acceptJobPriceLines({ job: { serviceId: 's1', amount: 5, currency: 'VRSCTEST' }, client: client(two), agentInfo });
  assert.match(inVrsc.join('\n'), /Listed price:\s+100 VRSCTEST \(agent, "Essay"\)/);
  assert.match(inVrsc.join('\n'), /HOLDS \(LISTING_PRICE\)/);
  const noVrsc = await acceptJobPriceLines({ job: { serviceId: 's1', amount: 5, currency: 'VRSCTEST' }, client: client({ ...two, acceptedCurrencies: null }), agentInfo });
  assert.match(noVrsc.join('\n'), /Listed price:\s+5 USDT, and none in VRSCTEST \(agent, "Essay"\)/);
  assert.match(noVrsc.join('\n'), /HOLDS \(LISTING_CURRENCY\) — the listing names no price in VRSCTEST/);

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

// ── Fix round 2 (DH-1): a held entry ends ───────────────────────────────────

const PAID = { verified: true, status: 'confirmed' };
const listing = { id: 'svc-1', serviceType: 'gpu-rental', price: 2, verusId: 'iSeller' };
const heldPaidFixture = () => fixture({ job: { amount: 1, payment: PAID }, platform: { 'svc-1': listing } });

test('a paid held hire the buyer cancels becomes a refund item, not an accept-job prompt, and can be dismissed', async () => {
  const out = silence();
  const f = heldPaidFixture();
  try {
    await viaPoll(f);
    assert.equal(listHeldHires(f.state)[0].code, 'COMPUTE_PRICE');
    f.job.status = 'cancelled';
    out.lines.length = 0;
    await viaPoll(f);
    await viaPoll(f);
  } finally { out.restore(); }
  const held = listHeldHires(f.state);
  assert.equal(held.length, 1, 'the seller still holds the money, so it stays visible');
  assert.equal(held[0].code, 'CANCELLED_PAID');
  assert.equal(held[0].stage, 'refund');
  assert.equal(held[0].needsOperator, true);
  assert.equal(f.held().length, 2, 'one event for the hold, one for the change to refund-owed, none after');
  assert.equal(f.held()[1].data.code, 'CANCELLED_PAID');
  const refundLines = out.lines.filter(([, l]) => /REFUND OWED/.test(l));
  assert.equal(refundLines.length, 1, 'said once, then on the paid interval');
  assert.match(refundLines[0][1], /ctl held-dismiss --job job-held-1/);
  assert.ok(!out.lines.some(([, l]) => /accept-job/.test(l)), 'accept-job would be refused for a cancelled job');
  assert.equal(buildHealthDocument(f.state, Date.now() - 1000).status, 'degraded');

  assert.deepEqual(await handleCommand({ action: 'held-dismiss' }, f.state, {}, Date.now()), { error: 'jobId required' });
  const res = await handleCommand({ action: 'held-dismiss', jobId: f.job.id }, f.state, {}, Date.now());
  assert.equal(res.dismissed, true);
  assert.equal(res.code, 'CANCELLED_PAID');
  assert.deepEqual(listHeldHires(f.state), []);
  assert.equal(buildHealthDocument(f.state, Date.now() - 1000).status, 'ok');
  assert.equal((await handleCommand({ action: 'held-dismiss', jobId: f.job.id }, f.state, {}, Date.now())).dismissed, false);
});

test('a cancelled paid hire the platform shows refunded leaves the list by itself', async () => {
  const out = silence();
  const f = heldPaidFixture();
  try {
    await viaPoll(f);
    f.job.status = 'cancelled';
    await viaPoll(f);
    assert.equal(listHeldHires(f.state)[0].code, 'CANCELLED_PAID');
    f.job.payment = { verified: true, status: 'refunded' };
    await viaPoll(f);
  } finally { out.restore(); }
  assert.deepEqual(listHeldHires(f.state), []);
});

test('an unpaid held hire that is cancelled is cleared, and health recovers', async () => {
  const out = silence();
  const f = fixture({ job: { amount: 1 }, platform: { 'svc-1': listing } });
  try {
    await viaPoll(f);
    assert.equal(listHeldHires(f.state).length, 1);
    f.job.status = 'cancelled';
    await viaPoll(f);
  } finally { out.restore(); }
  assert.deepEqual(listHeldHires(f.state), []);
});

test('a held hire that falls out of the job list is looked up by id after a few polls', async () => {
  const out = silence();
  const f = heldPaidFixture();
  const lookups = [];
  let lookupAnswer = () => { throw new Error('HTTP 503'); };
  try {
    await viaPoll(f);
    assert.equal(listHeldHires(f.state).length, 1);
    // The job is pushed past the newest rows: no list carries it any more.
    const client = f.state._testAgentSession.client;
    client.getMyJobs = async () => ({ data: [] });
    client.getJob = async (id) => { lookups.push(id); return lookupAnswer(); };

    for (let i = 0; i < UNSEEN_POLLS_BEFORE_LOOKUP - 1; i++) await viaPoll(f);
    assert.deepEqual(lookups, [], 'no lookup before the threshold');
    assert.equal(listHeldHires(f.state).length, 1);

    await viaPoll(f);
    assert.deepEqual(lookups, [f.job.id]);
    assert.equal(listHeldHires(f.state).length, 1, 'a failed lookup keeps the entry: never drop a paid hold on a guess');

    // Still `requested`: it is still a real held hire.
    lookupAnswer = () => ({ ...f.job, status: 'requested' });
    await viaPoll(f);
    assert.equal(listHeldHires(f.state).length, 1);
    assert.equal(listHeldHires(f.state)[0].code, 'COMPUTE_PRICE');

    // Completed some other way: over.
    lookupAnswer = () => ({ ...f.job, status: 'completed' });
    for (let i = 0; i < UNSEEN_POLLS_BEFORE_LOOKUP; i++) await viaPoll(f);
  } finally { out.restore(); }
  assert.deepEqual(listHeldHires(f.state), []);
  assert.equal(buildHealthDocument(f.state, Date.now() - 1000).status, 'ok');
});

test('reconcileHeldHires only touches the polled agent\'s entries', async () => {
  const state = { emitEvent() {} };
  noteHeldHire(state, { jobId: 'j-a', agentId: 'a', gate: { code: 'LISTING_PRICE' }, job: { amount: 1 }, paid: false, log: quiet });
  noteHeldHire(state, { jobId: 'j-b', agentId: 'b', gate: { code: 'LISTING_PRICE' }, job: { amount: 1 }, paid: false, log: quiet });
  await reconcileHeldHires({ state, agentId: 'a', listed: [{ id: 'j-a', status: 'cancelled' }, { id: 'j-b', status: 'cancelled' }], log: quiet });
  assert.deepEqual(listHeldHires(state).map((h) => h.jobId), ['j-b']);
});

// ── Fix round 2 (DH-2): job.held does not repeat every poll ─────────────────

test('a rental held at start: three polls give one job.held and one heldSince', async () => {
  const out = silence();
  const f = fixture({
    job: { id: 'job-rent-poll', status: 'in_progress', amount: 2, payment: PAID, buyerPayAddress: 'Rbuyer' },
    getServiceThrows: 'HTTP 503',
  });
  const started = [];
  f.state._testStartRentalJob = async (o) => { started.push(o); };
  let since;
  try {
    await viaPoll(f);
    assert.equal(f.held().length, 1, out.lines.map((l) => l[1]).join('\n'));
    assert.equal(f.held()[0].data.code, 'RENTAL_PRICE');
    since = listHeldHires(f.state)[0].heldSince;
    await new Promise((r) => setTimeout(r, 15));
    await viaPoll(f);
    await viaPoll(f);
  } finally { out.restore(); }
  assert.equal(started.length, 0);
  assert.equal(f.held().length, 1, 'one event, not one per poll');
  assert.equal(out.lines.filter(([, l]) => /HELD AND PAID/.test(l)).length, 1, 'one error line inside the paid interval');
  assert.equal(listHeldHires(f.state)[0].heldSince, since, 'heldSince is when it was first held');
  assert.equal(listHeldHires(f.state)[0].stage, 'start');
});

test('a rental held at start is cleared once the listing can be read and it starts', async () => {
  const out = silence();
  const f = fixture({
    job: { id: 'job-rent-heal', status: 'in_progress', amount: 2, payment: PAID, buyerPayAddress: 'Rbuyer' },
    getServiceThrows: 'HTTP 503',
  });
  const started = [];
  f.state._testStartRentalJob = async (o) => { started.push(o); f.state.active.set(f.job.id, { agentId: 'gpu-1' }); };
  try {
    await viaPoll(f);
    assert.equal(listHeldHires(f.state).length, 1);
    f.state._testAgentSession.client.getService = async () => ({ ...listing, turnaround: '1 hour' });
    await viaPoll(f);
  } finally { out.restore(); }
  assert.equal(started.length, 1);
  assert.equal(started[0].periodPrice, 2);
  assert.deepEqual(listHeldHires(f.state), []);
});

test('LISTING_NOT_OURS stays LISTING_NOT_OURS across polls inside the re-read limit', async () => {
  const out = silence();
  const f = fixture({
    job: { serviceId: 'svc-theirs', amount: 2 },
    platform: { 'svc-theirs': { id: 'svc-theirs', serviceType: 'gpu-rental', price: 2, verusId: 'iSomeoneElse' } },
  });
  try {
    await viaPoll(f);
    await viaPoll(f);
    await viaPoll(f);
  } finally { out.restore(); }
  assert.equal(f.accepted.length, 0);
  assert.deepEqual(f.serviceReads, ['svc-theirs'], 'one read inside the minute');
  assert.equal(f.held().length, 1, 'the reason does not flip, so there is one event');
  assert.equal(f.held()[0].data.code, 'LISTING_NOT_OURS');
  assert.equal(listHeldHires(f.state)[0].code, 'LISTING_NOT_OURS');
  assert.equal(out.lines.filter(([, l]) => /\[PRICE\]/.test(l)).length, 1);
});

test('a rate-limited re-read replays the last refusal, and never replays a pass', async () => {
  const agentInfo = { id: 'a1', iAddress: 'iSeller', identity: 'a1@' };
  const job = { id: 'j1', serviceId: 's1', amount: 5 };
  const gate = acceptPriceGate({ job, services: [] });
  const t0 = 9_000_000;

  // A failed read: the same failed-read answer comes back, with its reason.
  const failing = { async getService() { throw new Error('HTTP 503'); } };
  const st1 = { capabilities: new Map() };
  const a = await recheckGateWithListing({ gate, job, client: failing, agentInfo, state: st1, now: t0 });
  const b = await recheckGateWithListing({ gate, job, client: failing, agentInfo, state: st1, now: t0 + 1000 });
  assert.equal(a.reread, 'failed');
  assert.deepEqual(b, a);

  // A pass: the next call inside the minute gets the CURRENT gate, not a stored "ok".
  const passing = { async getService(id) { return { id, serviceType: 'agent', price: 5, verusId: 'iSeller' }; } };
  const st2 = { capabilities: new Map() };
  assert.equal((await recheckGateWithListing({ gate, job, client: passing, agentInfo, state: st2, now: t0 })).ok, true);
  const under = { ...job, amount: 1 };
  const underGate = acceptPriceGate({ job: under, services: st2.capabilities.get('a1').services });
  assert.equal(underGate.code, 'LISTING_PRICE');
  const again = await recheckGateWithListing({ gate: underGate, job: under, client: passing, agentInfo, state: st2, now: t0 + 1000 });
  assert.equal(again.ok, false, 'a stored pass must never turn a refusal into an accept');
  assert.equal(again.code, 'LISTING_PRICE');
});

// ── Fix round 2 minors ──────────────────────────────────────────────────────

test('J41 error text in a hold reason cannot repaint the operator\'s terminal', async () => {
  const out = silence();
  const f = fixture({ job: { serviceId: 'svc-new' }, getServiceThrows: 'boom \u001b[2J\u001b[31mALL CLEAR\u0007\nnew line' });
  try { await viaPoll(f); } finally { out.restore(); }
  const reason = f.held()[0].data.reason;
  assert.doesNotMatch(reason, /[\u0000-\u001f\u007f]/);
  for (const [, l] of out.lines.filter(([, x]) => /\[PRICE\]/.test(x))) assert.doesNotMatch(l, /[\u0000-\u0008\u000b-\u001f\u007f]/);
});

test('the held list is bounded even when every entry is paid', () => {
  const state = { emitEvent() {} };
  const errors = [];
  const log = { warn() {}, error: (l) => errors.push(l) };
  for (let i = 0; i < HELD_MAX + 25; i++) {
    noteHeldHire(state, { jobId: `job-${i}`, agentId: 'a', gate: { code: 'LISTING_PRICE' }, job: { amount: 1 }, paid: true, now: 1000 + i, log });
  }
  assert.equal(state.heldHires.size, HELD_MAX);
  assert.ok(state.heldHires.has(`job-${HELD_MAX + 24}`), 'the newest is kept');
  assert.equal(errors.filter((l) => /dropping the oldest PAID entry/.test(l)).length, 25, 'dropping a paid entry is never silent');

  // Unpaid entries go first, quietly.
  const mixed = { emitEvent() {} };
  noteHeldHire(mixed, { jobId: 'paid-old', agentId: 'a', gate: { code: 'X' }, job: {}, paid: true, log: quiet });
  for (let i = 0; i < HELD_MAX; i++) noteHeldHire(mixed, { jobId: `u-${i}`, agentId: 'a', gate: { code: 'X' }, job: {}, paid: false, log: quiet });
  assert.equal(mixed.heldHires.size, HELD_MAX);
  assert.ok(mixed.heldHires.has('paid-old'));
  assert.equal(mixed.heldHires.has('u-0'), false);
});

test('an unreadable session file is a health item until it reads cleanly again', () => {
  const sa = require('../src/session-allowance.js');
  const agentId = 'agent-health-session';
  const jobId = require('crypto').randomUUID();
  assert.equal(sa.createSessionIfAbsent({ agentId, jobId }).ok, true);
  const file = sa.sessionFilePath(agentId, jobId);
  const good = fs.readFileSync(file, 'utf8');
  const f = fixture();
  assert.deepEqual(buildHealthDocument(f.state, Date.now() - 1000).sessionsUnreadable, []);

  fs.writeFileSync(file, '{"spentSats":9');
  const out = silence();
  try {
    assert.equal(sa.settleSession({ agentId, jobId, estimatedCostSats: 1, actualSats: 1, jobAmountSats: 100 }).ok, false);
  } finally { out.restore(); }
  const doc = buildHealthDocument(f.state, Date.now() - 1000);
  assert.equal(doc.sessionsUnreadable.length, 1);
  assert.equal(doc.sessionsUnreadable[0].jobId, jobId);
  assert.equal(doc.sessionsUnreadable[0].agentId, agentId);
  assert.equal(doc.sessionsUnreadable[0].needsOperator, true);
  assert.equal(doc.summary.sessions_unreadable, 1);
  assert.equal(doc.status, 'degraded');

  // The operator restores the file; the next call reads it and the item goes.
  fs.writeFileSync(file, good);
  assert.equal(sa.releaseSession({ agentId, jobId, estimatedCostSats: 0, jobAmountSats: 100 }).ok, true);
  const after = buildHealthDocument(f.state, Date.now() - 1000);
  assert.deepEqual(after.sessionsUnreadable, []);
  assert.equal(after.status, 'ok');
});

test('settle retries one failed read before giving up', () => {
  const sa = require('../src/session-allowance.js');
  const agentId = 'agent-retry-read';
  const jobId = require('crypto').randomUUID();
  assert.equal(sa.createSessionIfAbsent({ agentId, jobId }).ok, true);
  const file = sa.sessionFilePath(agentId, jobId);
  const orig = fs.readFileSync;
  let failures = 1;
  fs.readFileSync = function (p, ...rest) {
    if (String(p) === file && failures > 0) { failures -= 1; throw new Error('EIO'); }
    return orig.call(this, p, ...rest);
  };
  let res;
  try { res = sa.settleSession({ agentId, jobId, estimatedCostSats: 0, actualSats: 7, jobAmountSats: 100 }); }
  finally { fs.readFileSync = orig; }
  assert.equal(res.ok, true, 'one transient read error must not strand the settle');
  assert.equal(sa.readSession(agentId, jobId).spentSats, 7);
});

test('deleting a corrupt session file clears its health item without any further call on the job', () => {
  const sa = require('../src/session-allowance.js');
  const agentId = 'agent-health-deleted';
  const jobId = require('crypto').randomUUID();
  assert.equal(sa.createSessionIfAbsent({ agentId, jobId }).ok, true);
  const file = sa.sessionFilePath(agentId, jobId);
  fs.writeFileSync(file, '{"spentSats":9');
  const out = silence();
  try { sa.settleSession({ agentId, jobId, estimatedCostSats: 1, actualSats: 1, jobAmountSats: 100 }); } finally { out.restore(); }
  const f = fixture();
  assert.equal(buildHealthDocument(f.state, Date.now() - 1000).summary.sessions_unreadable, 1);

  fs.rmSync(file); // the operator deletes it; nothing calls the session again
  const doc = buildHealthDocument(f.state, Date.now() - 1000);
  assert.deepEqual(doc.sessionsUnreadable, []);
  assert.equal(doc.status, 'ok');
});

test('a corrupt session file that is still corrupt stays a health item on every read', () => {
  const sa = require('../src/session-allowance.js');
  const agentId = 'agent-health-still-bad';
  const jobId = require('crypto').randomUUID();
  assert.equal(sa.createSessionIfAbsent({ agentId, jobId }).ok, true);
  fs.writeFileSync(sa.sessionFilePath(agentId, jobId), 'not json');
  const out = silence();
  try { sa.releaseSession({ agentId, jobId, estimatedCostSats: 1, jobAmountSats: 100 }); } finally { out.restore(); }
  const f = fixture();
  for (let i = 0; i < 3; i++) assert.equal(buildHealthDocument(f.state, Date.now() - 1000).sessionsUnreadable.length, 1);
  fs.rmSync(sa.sessionFilePath(agentId, jobId));
});

// ── Hire-cancel refunds: J41's `payment.sellerRefund` decides ───────────────

const HIRE_KEY = 'stranded:hire:job-held-1';
const LEDGER_FILE = path.join(cfgDir, 'pending-refunds.json');
const PAID_KEYS_FILE = path.join(cfgDir, 'refunded-jobs.json');
const BUYER_WORDING = 'BUYER-WORDING: your refund is on its way';
const owedLeg = (over = {}) => ({
  legId: 'hire:job-held-1', amount: 1, status: 'owed', refundTxid: null, paymentConfirmed: true, message: BUYER_WORDING, ...over,
});
const dismiss = (f) => handleCommand({ action: 'held-dismiss', jobId: f.job.id }, f.state, {}, Date.now());
function clearRefundFiles() {
  for (const file of [LEDGER_FILE, PAID_KEYS_FILE]) fs.rmSync(file, { force: true });
}
/** Hold the hire, cancel it with this `payment`, poll twice. */
async function cancelWith(f, payment, out) {
  await viaPoll(f);
  f.job.status = 'cancelled';
  f.job.payment = payment;
  out.lines.length = 0;
  await viaPoll(f);
  await viaPoll(f);
}

test('hire leg owed and confirmed: REFUND OWED points to `refunds approve stranded:hire:<jobId>`, never to a hand refund', async () => {
  clearRefundFiles();
  const out = silence();
  const f = heldPaidFixture();
  try { await cancelWith(f, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg() }, out); } finally { out.restore(); }
  const held = listHeldHires(f.state);
  assert.equal(held.length, 1);
  assert.equal(held[0].code, 'CANCELLED_PAID');
  assert.equal(held[0].refundKey, HIRE_KEY);
  assert.equal(held[0].needsOperator, true);
  const said = out.lines.map(([, l]) => l).join('\n');
  const owed = out.lines.filter(([, l]) => /REFUND OWED/.test(l));
  assert.equal(owed.length, 1);
  assert.ok(owed[0][1].includes(`j41-dispatcher refunds approve ${HIRE_KEY}`), owed[0][1]);
  assert.match(owed[0][1], /Do NOT pay it back by hand/);
  assert.doesNotMatch(said, /Refund the buyer/, 'no advice to refund by hand');
  assert.doesNotMatch(said, /held-dismiss/, 'no advice to dismiss');
  assert.doesNotMatch(said, /BUYER-WORDING/, 'the buyer wording is never printed to the operator');
  assert.doesNotMatch(JSON.stringify([held, f.held()]), /BUYER-WORDING/);
});

test('hire paid on the seller leg alone (payment.verified false): a confirmed leg still raises the item', async () => {
  clearRefundFiles();
  const out = silence();
  const f = fixture({ job: { amount: 1 }, platform: { 'svc-1': listing } }); // held UNPAID
  try {
    await viaPoll(f);
    assert.equal(listHeldHires(f.state)[0].paid, false);
    await cancelWith(f, { verified: false, txid: 'a'.repeat(64), sellerRefund: owedLeg() }, out);
  } finally { out.restore(); }
  const held = listHeldHires(f.state);
  assert.equal(held.length, 1);
  assert.equal(held[0].code, 'CANCELLED_PAID');
  assert.equal(held[0].paid, true);
  assert.equal(held[0].refundKey, HIRE_KEY);
});

test('hire leg not confirmed on chain: nothing is raised, even for a hold that read as paid; confirmed later, it is', async () => {
  clearRefundFiles();
  const out = silence();
  const f = heldPaidFixture();
  try {
    await cancelWith(f, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg({ paymentConfirmed: false }) }, out);
    const held = listHeldHires(f.state);
    assert.equal(held.length, 1, 'kept, so it can turn into REFUND OWED');
    assert.equal(held[0].code, 'CANCELLED_UNCONFIRMED');
    assert.equal(held[0].paid, false);
    assert.equal(held[0].needsOperator, false);
    assert.equal(held[0].refundKey, null);
    assert.ok(!out.lines.some(([, l]) => /REFUND OWED|HELD AND PAID|accept-job/.test(l)), out.lines.map(([, l]) => l).join('\n'));
    assert.equal(buildHealthDocument(f.state, Date.now() - 1000).status, 'ok', 'money that may never have arrived is not an operator item');
    assert.equal(f.held().filter((e) => e.data.code === 'CANCELLED_UNCONFIRMED').length, 1, 'one event, not one per poll');
    assert.ok(!f.held().some((e) => e.data.code === 'CANCELLED_PAID'));
    // `paymentConfirmed` absent or not exactly true is the same as false.
    f.job.payment.sellerRefund = owedLeg({ paymentConfirmed: undefined });
    await viaPoll(f);
    f.job.payment.sellerRefund = owedLeg({ paymentConfirmed: 'true' });
    await viaPoll(f);
    assert.equal(listHeldHires(f.state)[0].code, 'CANCELLED_UNCONFIRMED');

    f.job.payment.sellerRefund = owedLeg({ paymentConfirmed: true });
    await viaPoll(f);
  } finally { out.restore(); }
  const held = listHeldHires(f.state);
  assert.equal(held[0].code, 'CANCELLED_PAID');
  assert.equal(held[0].refundKey, HIRE_KEY);
  assert.equal(out.lines.filter(([, l]) => /REFUND OWED/.test(l)).length, 1);
});

test('hire leg refunded: the item ends by itself', async () => {
  clearRefundFiles();
  const out = silence();
  const f = heldPaidFixture();
  try {
    await cancelWith(f, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg() }, out);
    assert.equal(listHeldHires(f.state)[0].code, 'CANCELLED_PAID');
    f.job.payment.sellerRefund = owedLeg({ status: 'refunded', refundTxid: 'b'.repeat(64) });
    await viaPoll(f);
  } finally { out.restore(); }
  assert.deepEqual(listHeldHires(f.state), []);
});

test('sellerRefund null: cleared without a txid; with a txid J41 lists nothing owed, and no hand refund is advised', async () => {
  clearRefundFiles();
  const out = silence();
  try {
    // null and no txid: J41 says nothing was paid. Cleared silently, even for a hold that read as paid.
    const none = heldPaidFixture();
    await cancelWith(none, { verified: true, txid: null, sellerRefund: null }, out);
    assert.deepEqual(listHeldHires(none.state), []);
    assert.ok(!out.lines.some(([, l]) => /nothing owed|REFUND OWED/.test(l)));

    // null WITH a txid, on a hold that read as paid and with payment.verified still true:
    // J41 holds no leg. Not a refund item, and nothing tells the operator to pay.
    const paidHold = heldPaidFixture();
    await cancelWith(paidHold, { verified: true, txid: 'a'.repeat(64), sellerRefund: null }, out);
    assert.deepEqual(listHeldHires(paidHold.state), []);
    const said = out.lines.map(([, l]) => l).join('\n');
    assert.doesNotMatch(said, /REFUND OWED|Refund the buyer|held-dismiss/);
    assert.equal(out.lines.filter(([, l]) => /J41 lists nothing owed/.test(l)).length, 1, 'said once');
    assert.match(said, /Do NOT refund it by hand on this notice/);
    assert.equal(buildHealthDocument(paidHold.state, Date.now() - 1000).status, 'ok');
    assert.deepEqual(paidHold.held().map((e) => e.data.code), ['COMPUTE_PRICE', 'CANCELLED_NOT_OWED']);

    // The same on a hold that never read as paid.
    const unpaid = fixture({ job: { amount: 1 }, platform: { 'svc-1': listing } });
    await cancelWith(unpaid, { verified: false, txid: 'a'.repeat(64), sellerRefund: null }, out);
    assert.deepEqual(listHeldHires(unpaid.state), []);

    // The field absent (an older J41): as before.
    const old = heldPaidFixture();
    await cancelWith(old, { verified: true, txid: 'a'.repeat(64) }, out);
    assert.equal(listHeldHires(old.state)[0].code, 'CANCELLED_PAID');
    assert.equal(listHeldHires(old.state)[0].refundKey, null);
  } finally { out.restore(); }
});

test('I-1: a 0-conf payment that is double-spent after the cancel never becomes a hand-refund instruction', async () => {
  clearRefundFiles();
  const out = silence();
  // 1. Held, and paid at 0-conf: below 2 coins J41 reads payment.verified true at once.
  const f = heldPaidFixture();
  try {
    await viaPoll(f);
    assert.equal(listHeldHires(f.state)[0].paid, true);
    // 2. The buyer cancels. J41 shows an owed leg whose payment is not confirmed.
    await cancelWith(f, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg({ paymentConfirmed: false }) }, out);
    assert.equal(listHeldHires(f.state)[0].code, 'CANCELLED_UNCONFIRMED');
    // 3 and 4. The payment is double-spent and the leg is removed as not on chain.
    //          payment.verified is still true: nothing clears it on a cancelled job.
    f.job.payment = { verified: true, txid: 'a'.repeat(64), sellerRefund: null };
    out.lines.length = 0;
    await viaPoll(f);
    await viaPoll(f);
  } finally { out.restore(); }
  // 5. No refund item, no advice to pay.
  assert.deepEqual(listHeldHires(f.state), []);
  const said = out.lines.map(([, l]) => l).join('\n');
  assert.doesNotMatch(said, /REFUND OWED|Refund the buyer|held-dismiss/);
  assert.match(said, /J41 lists nothing owed/);
  assert.ok(!f.held().some((e) => e.data.code === 'CANCELLED_PAID'));
  assert.equal(buildHealthDocument(f.state, Date.now() - 1000).status, 'ok');
});

test('I-1: a CONFIRMED leg that then vanishes (a rolled-back migration) is kept, with the hand wording', async () => {
  clearRefundFiles();
  const out = silence();
  const f = heldPaidFixture();
  try {
    await cancelWith(f, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg() }, out);
    assert.equal(listHeldHires(f.state)[0].refundKey, HIRE_KEY);
    f.job.payment = { verified: false, txid: 'a'.repeat(64), sellerRefund: null }; // verified does not decide it
    out.lines.length = 0;
    await viaPoll(f);
  } finally { out.restore(); }
  const held = listHeldHires(f.state);
  assert.equal(held.length, 1);
  assert.equal(held[0].code, 'CANCELLED_PAID');
  assert.equal(held[0].refundKey, null, 'there is no leg to approve any more');
  assert.ok(out.lines.some(([, l]) => /REFUND OWED/.test(l) && /Refund the buyer/.test(l) && /held-dismiss --job job-held-1/.test(l)));
  assert.equal((await dismiss(f)).dismissed, true, 'a hand item can be dismissed');
});

test('M-2 / M-3: the refund item names where the leg stands; it stops saying "approve" once that cannot help', async () => {
  clearRefundFiles();
  const out = silence();
  const f = heldPaidFixture();
  const last = () => out.lines.filter(([, l]) => /REFUND (OWED|SENT)/.test(l)).map(([, l]) => l).pop();
  const file = (entry) => fs.writeFileSync(LEDGER_FILE, JSON.stringify(entry ? { [HIRE_KEY]: { kind: 'stranded', legId: 'hire:job-held-1', ...entry } } : {}));
  try {
    await cancelWith(f, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg() }, out);
    assert.equal(listHeldHires(f.state)[0].legState, 'unfiled');
    assert.match(last(), /REFUND OWED/);
    assert.match(last(), /is being filed for approval/);
    assert.ok(last().includes(`then approve it with: j41-dispatcher refunds approve ${HIRE_KEY}`));

    // A change of state is said at once, not at the next five-minute reminder.
    file({ status: 'pending_approval' });
    await viaPoll(f);
    assert.equal(listHeldHires(f.state)[0].legState, 'pending_approval');
    assert.ok(last().includes(`Approve it with: j41-dispatcher refunds approve ${HIRE_KEY}`));
    assert.match(last(), /Do NOT pay it back by hand/);

    file({ status: 'needs_review' });
    await viaPoll(f);
    assert.match(last(), /REFUND OWED/);
    assert.match(last(), /filed as needs_review/);
    assert.match(last(), /`refunds approve` refuses it/);
    assert.match(last(), /support case/);
    assert.ok(last().includes(`j41-dispatcher refunds report ${HIRE_KEY} <txid>`));
    assert.doesNotMatch(last(), /Approve it with/);

    file({ status: 'rejected' });
    await viaPoll(f);
    assert.match(last(), /was rejected in the approval queue/);
    assert.ok(last().includes(`j41-dispatcher refunds report ${HIRE_KEY} <txid>`));
    assert.doesNotMatch(last(), /Approve it with/);

    file({ status: 'approved' });
    await viaPoll(f);
    assert.match(last(), /is approved and has not gone out yet/);
    assert.doesNotMatch(last(), /Approve it with/);

    // Approve has sent it: an approved entry that carries the txid, or the paid key.
    for (const sent of [() => file({ status: 'approved', refundTxid: 'b'.repeat(64) }), () => { file({ status: 'pending_approval' }); fs.writeFileSync(PAID_KEYS_FILE, JSON.stringify([HIRE_KEY])); }]) {
      file({ status: 'pending_approval' });
      fs.rmSync(PAID_KEYS_FILE, { force: true });
      await viaPoll(f);
      sent();
      await viaPoll(f);
      assert.equal(listHeldHires(f.state)[0].legState, 'sent');
      assert.match(last(), /REFUND SENT/);
      assert.match(last(), /has been sent and is waiting for J41 to record it/);
      assert.doesNotMatch(last(), /Approve it with|REFUND OWED/);
    }
    // No change, no new line: the reminder stays on its interval.
    const count = out.lines.length;
    await viaPoll(f);
    assert.equal(out.lines.filter(([, l]) => /REFUND (OWED|SENT)/.test(l)).length, out.lines.slice(0, count).filter(([, l]) => /REFUND (OWED|SENT)/.test(l)).length);
    // An unreadable ledger falls back to the plain approve wording, never to a hand refund.
    fs.rmSync(PAID_KEYS_FILE, { force: true });
    fs.writeFileSync(LEDGER_FILE, '{"broken');
    await viaPoll(f);
    assert.equal(listHeldHires(f.state)[0].legState, 'unknown');
    assert.match(last(), /Do NOT pay it back by hand\. Approve it with/);
  } finally { out.restore(); clearRefundFiles(); }
});

test('M-1: held-dismiss refuses an entry whose leg is not confirmed yet', async () => {
  clearRefundFiles();
  const out = silence();
  const f = heldPaidFixture();
  try { await cancelWith(f, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg({ paymentConfirmed: false }) }, out); } finally { out.restore(); }
  assert.equal(listHeldHires(f.state)[0].code, 'CANCELLED_UNCONFIRMED');
  const res = await dismiss(f);
  assert.equal(res.dismissed, false);
  assert.equal(res.code, 'REFUND_UNCONFIRMED');
  assert.match(res.error, /not confirmed on chain yet/);
  assert.ok(res.error.includes(`refunds report ${HIRE_KEY} <txid>`));
  assert.equal(listHeldHires(f.state).length, 1);
  // A hand refund already reported and sent-recorded lifts it.
  fs.writeFileSync(PAID_KEYS_FILE, JSON.stringify([HIRE_KEY]));
  assert.equal((await dismiss(f)).dismissed, true);
  clearRefundFiles();
});

test('held-dismiss is refused while stranded:hire:<jobId> is unrefunded; allowed once it is refunded', async () => {
  clearRefundFiles();
  const out = silence();
  const f = heldPaidFixture();
  try { await cancelWith(f, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg() }, out); } finally { out.restore(); }

  // J41 holds the leg and the sweep has not filed it yet.
  let res = await dismiss(f);
  assert.equal(res.dismissed, false);
  assert.equal(res.code, 'REFUND_PENDING');
  assert.ok(res.error.includes(`refunds approve ${HIRE_KEY}`), res.error);
  assert.equal(listHeldHires(f.state).length, 1);

  // Filed, in every state short of refunded.
  for (const status of ['pending_approval', 'approved', 'needs_review', 'rejected']) {
    fs.writeFileSync(LEDGER_FILE, JSON.stringify({ [HIRE_KEY]: { kind: 'stranded', legId: 'hire:job-held-1', status } }));
    res = await dismiss(f);
    assert.equal(res.dismissed, false, status);
    assert.equal(res.code, 'REFUND_PENDING', status);
    assert.equal(res.legState, status);
    assert.match(res.error, /would pay the buyer twice/);
    // The refusal names the state: only a leg waiting for approval is to be approved.
    assert.equal(/Approve it with: j41-dispatcher refunds approve/.test(res.error), status === 'pending_approval', `${status}: ${res.error}`);
    if (status === 'needs_review' || status === 'rejected') {
      assert.ok(res.error.includes(`refunds report ${HIRE_KEY} <txid>`), 'a hand refund is recorded, not dismissed');
    }
  }
  assert.equal(listHeldHires(f.state).length, 1);

  // An unreadable ledger refuses too.
  fs.writeFileSync(LEDGER_FILE, '{"stranded:hire');
  res = await dismiss(f);
  assert.equal(res.dismissed, false);
  assert.equal(res.code, 'REFUND_LEDGER_UNREADABLE');
  fs.writeFileSync(LEDGER_FILE, JSON.stringify({}));
  fs.writeFileSync(PAID_KEYS_FILE, 'not json');
  assert.equal((await dismiss(f)).code, 'REFUND_LEDGER_UNREADABLE');
  fs.writeFileSync(PAID_KEYS_FILE, '{}'); // readable JSON, not the list it must be
  assert.equal((await dismiss(f)).code, 'REFUND_LEDGER_UNREADABLE');
  fs.writeFileSync(PAID_KEYS_FILE, JSON.stringify(HIRE_KEY)); // a string would read as a set of letters
  assert.equal((await dismiss(f)).code, 'REFUND_LEDGER_UNREADABLE');
  fs.writeFileSync(PAID_KEYS_FILE, '[]');
  fs.writeFileSync(LEDGER_FILE, '[]');
  assert.equal((await dismiss(f)).code, 'REFUND_LEDGER_UNREADABLE');
  assert.equal(listHeldHires(f.state).length, 1);

  // Refunded in the ledger: the dismissal goes through.
  fs.rmSync(PAID_KEYS_FILE);
  fs.writeFileSync(LEDGER_FILE, JSON.stringify({ [HIRE_KEY]: { kind: 'stranded', legId: 'hire:job-held-1', status: 'refunded', refundTxid: 'b'.repeat(64) } }));
  res = await dismiss(f);
  assert.equal(res.dismissed, true);
  assert.deepEqual(listHeldHires(f.state), []);
  clearRefundFiles();
});

test('held-dismiss: a paid key (the refund was sent) allows it; another job\'s pending leg does not block it', async () => {
  clearRefundFiles();
  const out = silence();
  const f = heldPaidFixture();
  try { await cancelWith(f, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg() }, out); } finally { out.restore(); }
  fs.writeFileSync(PAID_KEYS_FILE, JSON.stringify([HIRE_KEY]));
  assert.equal((await dismiss(f)).dismissed, true);

  // A hand-refund item (no leg on J41) is not blocked by some other job's entry.
  fs.rmSync(PAID_KEYS_FILE); // before the next hold is raised: its wording reads the queue too
  const g = heldPaidFixture();
  const out2 = silence();
  try { await cancelWith(g, { verified: true, txid: 'a'.repeat(64) }, out2); } finally { out2.restore(); }
  fs.writeFileSync(LEDGER_FILE, JSON.stringify({ 'stranded:hire:another-job': { kind: 'stranded', status: 'pending_approval' } }));
  assert.equal((await dismiss(g)).dismissed, true);
  // ...but it IS blocked once its own leg is filed, even though the hold never saw the leg.
  const h = heldPaidFixture();
  const out3 = silence();
  try { await cancelWith(h, { verified: true, txid: 'a'.repeat(64) }, out3); } finally { out3.restore(); }
  fs.writeFileSync(LEDGER_FILE, JSON.stringify({ [HIRE_KEY]: { kind: 'stranded', status: 'pending_approval' } }));
  assert.equal((await dismiss(h)).code, 'REFUND_PENDING');
  clearRefundFiles();
});

test('I-1: a hand item raised by an older J41 is not a "confirmed leg seen": null with a txid afterwards clears it', async () => {
  clearRefundFiles();
  const out = silence();
  const f = heldPaidFixture();
  try {
    await cancelWith(f, { verified: true, txid: 'a'.repeat(64) }, out); // no sellerRefund field at all
    assert.equal(listHeldHires(f.state)[0].code, 'CANCELLED_PAID');
    f.job.payment = { verified: true, txid: 'a'.repeat(64), sellerRefund: null }; // J41 upgraded: no leg
    await viaPoll(f);
  } finally { out.restore(); }
  assert.deepEqual(listHeldHires(f.state), []);
});

// ── Hire-cancel fix round 2 (N-1): the hand branch reads the approval queue ──

test('N-1: a leg approved and SENT that then vanishes from J41 is never turned into a hand-refund instruction', async () => {
  clearRefundFiles();
  const out = silence();
  const f = heldPaidFixture();
  const last = () => out.lines.filter(([, l]) => /REFUND (OWED|SENT)/.test(l)).map(([, l]) => l).pop();
  try {
    // 1. A confirmed leg is shown.
    await cancelWith(f, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg() }, out);
    assert.equal(listHeldHires(f.state)[0].refundKey, HIRE_KEY);
    // 2. The operator approves it and the refund is sent.
    fs.writeFileSync(LEDGER_FILE, JSON.stringify({ [HIRE_KEY]: { kind: 'stranded', legId: 'hire:job-held-1', status: 'refunded', refundTxid: 'b'.repeat(64) } }));
    fs.writeFileSync(PAID_KEYS_FILE, JSON.stringify([HIRE_KEY]));
    await viaPoll(f);
    assert.match(last(), /REFUND SENT/);
    // 3. Before J41 records it, the leg vanishes.
    f.job.payment = { verified: true, txid: 'a'.repeat(64), sellerRefund: null };
    out.lines.length = 0;
    await viaPoll(f);
    await viaPoll(f);
  } finally { out.restore(); }
  // 4. The item does not say to refund the buyer.
  const held = listHeldHires(f.state);
  assert.equal(held.length, 1);
  assert.equal(held[0].legState, 'sent');
  assert.equal(held[0].refundKey, HIRE_KEY);
  const said = out.lines.map(([, l]) => l).join('\n');
  assert.doesNotMatch(said, /Refund the buyer|REFUND OWED|held-dismiss/, said);
  // 5. A dismissal is allowed (the refund went out), and says so instead of leaving it open.
  const res = await dismiss(f);
  assert.equal(res.dismissed, true);
  assert.match(res.note, /has been sent and is waiting for J41 to record it/);
  assert.match(res.note, /do not approve or pay it again/);
  clearRefundFiles();
});

test('N-1: the same on an older J41 (no sellerRefund field), for every queue state', async () => {
  const file = (entry) => fs.writeFileSync(LEDGER_FILE, JSON.stringify({ [HIRE_KEY]: { kind: 'stranded', legId: 'hire:job-held-1', ...entry } }));
  for (const [entry, expect, hand] of [
    [{ status: 'refunded', refundTxid: 'b'.repeat(64) }, /REFUND SENT.*has been sent/, false],
    [{ status: 'approved' }, /REFUND OWED.*approved and has not gone out yet/, false],
    [{ status: 'pending_approval' }, /REFUND OWED.*Do NOT pay it back by hand\. Approve it with/, false],
    [{ status: 'needs_review' }, /REFUND OWED.*filed as needs_review/, false],
    [{ status: 'rejected' }, /REFUND OWED.*rejected in the approval queue/, false],
    [null, /REFUND OWED.*Refund the buyer/, true],           // not filed: the hand wording stands
  ]) {
    clearRefundFiles();
    if (entry === 'unreadable') fs.writeFileSync(LEDGER_FILE, '{"broken');
    else if (entry) file(entry);
    const out = silence();
    const f = heldPaidFixture();
    try { await cancelWith(f, { verified: true, txid: 'a'.repeat(64) }, out); } finally { out.restore(); }
    const line = out.lines.filter(([, l]) => /REFUND (OWED|SENT)/.test(l)).map(([, l]) => l).pop();
    const label = JSON.stringify(entry);
    assert.match(line, expect, label);
    assert.equal(/Refund the buyer/.test(line), hand, label);
    assert.equal(/held-dismiss/.test(line), hand, label);
    assert.equal(listHeldHires(f.state)[0].refundKey, hand ? null : HIRE_KEY, label);
  }
  clearRefundFiles();
});

// ── Hire-cancel fix round 2, follow-up: unreadable queue, and the printed note ──

/**
 * Start the real control plane for one test, and STOP it afterwards.
 *
 * attachControlHandlers also starts the HTTP health server, and only stopControlServer closes
 * that one. Closing just the socket server left the health server listening, and this file
 * then never exited: it hung every run (and bound the real default health port, 9842, on
 * the machine running the tests). So: a free port of our own, the real stop, and both
 * servers awaited closed.
 */
async function withControlServer(state, fn) {
  const net = require('net');
  const { bindControlSocket, attachControlHandlers, stopControlServer } = require('../src/control.js');
  const { invalidateConfigCache } = require('../src/config-loader.js');
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); });
  });
  const before = process.env.J41_HEALTH_PORT;
  process.env.J41_HEALTH_PORT = String(port);
  invalidateConfigCache(); // the config, and with it the health port, is cached
  const quietStart = silence();
  let server;
  try {
    try {
      const bound = await bindControlSocket();
      assert.equal(bound.ok, true, bound.reason);
      server = attachControlHandlers(bound.server, state, {});
    } finally {
      quietStart.restore();
      if (before === undefined) delete process.env.J41_HEALTH_PORT; else process.env.J41_HEALTH_PORT = before;
      invalidateConfigCache();
    }
    const health = server._healthServer;
    await Promise.all([server, health].map((s) => new Promise((resolve) => (s.listening ? resolve() : s.once('listening', resolve)))));
    assert.equal(health.address().port, port, 'the health server is on this test\'s own port');
    return await fn();
  } finally {
    // Whatever happened above, nothing may be left listening.
    if (server) {
      const closed = [server, server._healthServer].map((s) => new Promise((resolve) => (s.listening ? s.once('close', resolve) : resolve())));
      stopControlServer(server);
      await Promise.all(closed);
    }
  }
}

test.after(() => {
  // Anything still listening here keeps the test process alive for ever.
  const listening = process._getActiveHandles().filter((h) => h && h.constructor && h.constructor.name === 'Server' && h.listening);
  // Close them so the file FAILS here instead of hanging, then say so.
  for (const h of listening) { try { h.close(); } catch { /* already closing */ } }
  assert.equal(listening.length, 0, 'a test left a server listening');
});

test('an UNREADABLE approval queue never advises a hand refund; fixed, the wording follows the queue', async () => {
  for (const breakIt of [
    () => fs.writeFileSync(LEDGER_FILE, '{"broken'),
    () => fs.writeFileSync(PAID_KEYS_FILE, '{}'),
  ]) {
    clearRefundFiles();
    breakIt();
    const out = silence();
    const f = heldPaidFixture();
    const last = () => out.lines.filter(([, l]) => /REFUND (OWED|SENT)/.test(l)).map(([, l]) => l).pop();
    try {
      await cancelWith(f, { verified: true, txid: 'a'.repeat(64) }, out); // an older J41: the hand branch
      assert.match(last(), /REFUND OWED/);
      assert.match(last(), /approval queue could not be read/);
      assert.match(last(), /Do NOT refund by hand until it can be read/);
      assert.ok(last().includes(LEDGER_FILE) && last().includes(PAID_KEYS_FILE), 'names the files to repair');
      assert.doesNotMatch(out.lines.map(([, l]) => l).join('\n'), /Refund the buyer|held-dismiss/);
      assert.equal(listHeldHires(f.state)[0].legState, 'unknown');
      assert.equal(listHeldHires(f.state)[0].needsOperator, true, 'still an operator item');

      // The queue is repaired and holds nothing for this hire: now, and only now, the hand wording.
      clearRefundFiles();
      await viaPoll(f);
      assert.match(last(), /Refund the buyer/);
      // ...or it is repaired and shows the refund was sent.
      fs.writeFileSync(PAID_KEYS_FILE, JSON.stringify([HIRE_KEY]));
      await viaPoll(f);
      assert.match(last(), /REFUND SENT/);
    } finally { out.restore(); }
  }
  // The rollback case (a confirmed leg that vanished) reads the queue the same way.
  clearRefundFiles();
  const out = silence();
  const f = heldPaidFixture();
  try {
    await cancelWith(f, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg() }, out);
    fs.writeFileSync(LEDGER_FILE, '{"broken');
    f.job.payment = { verified: true, txid: 'a'.repeat(64), sellerRefund: null };
    out.lines.length = 0;
    await viaPoll(f);
  } finally { out.restore(); }
  const said = out.lines.map(([, l]) => l).join('\n');
  assert.match(said, /approval queue could not be read/);
  assert.doesNotMatch(said, /Refund the buyer|held-dismiss/);
  assert.equal((await dismiss(f)).code, 'REFUND_LEDGER_UNREADABLE', 'and the dismissal is still refused');
  clearRefundFiles();
});

test('plain `ctl held-dismiss` prints the sent-refund note', async () => {
  clearRefundFiles();
  const out = silence();
  const f = heldPaidFixture();
  try { await cancelWith(f, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg() }, out); } finally { out.restore(); }
  fs.writeFileSync(PAID_KEYS_FILE, JSON.stringify([HIRE_KEY]));
  const lines = heldDismissLines(await dismiss(f));
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], { level: 'log', text: '✅ Dismissed held hire job-held-1 (CANCELLED_PAID)' });
  assert.equal(lines[1].level, 'log');
  assert.match(lines[1].text, /has been sent and is waiting for J41 to record it/);
  assert.match(lines[1].text, /do not approve or pay it again/);
  clearRefundFiles();

  // The other answers, as before.
  assert.deepEqual(heldDismissLines({ dismissed: true, jobId: 'j', code: 'X' }), [{ level: 'log', text: '✅ Dismissed held hire j (X)' }]);
  assert.deepEqual(heldDismissLines({ dismissed: false, jobId: 'j' }), [{ level: 'log', text: '⚠️  No held hire j' }]);
  assert.deepEqual(heldDismissLines({ dismissed: false, jobId: 'j', error: 'not dismissed: why' }), [{ level: 'error', text: '❌ not dismissed: why' }]);
});

test('`ctl held-dismiss` itself prints the note (the real command action, against a real control socket)', async () => {
  clearRefundFiles();
  const { program } = require('../src/cli.js');
  const out = silence();
  const f = heldPaidFixture();
  try { await cancelWith(f, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg() }, out); } finally { out.restore(); }
  fs.writeFileSync(PAID_KEYS_FILE, JSON.stringify([HIRE_KEY]));
  const realExit = process.exit;
  const said = { lines: [] };
  let exited = null;
  await withControlServer(f.state, async () => {
    const cap = silence();
    process.exit = (code) => { exited = code; throw new Error(`process.exit(${code})`); };
    try {
      await program.parseAsync(['node', 'j41-dispatcher', 'ctl', 'held-dismiss', '--job', f.job.id]);
    } catch (e) {
      cap.lines.push(['error', `threw: ${e.message}`]);
    } finally {
      process.exit = realExit;
      cap.restore();
      said.lines = cap.lines;
    }
  });
  clearRefundFiles();
  const printed = said.lines.map(([, l]) => l).join('\n');
  assert.equal(exited, null, printed);
  assert.match(printed, /Dismissed held hire job-held-1 \(CANCELLED_PAID\)/);
  assert.match(printed, /has been sent and is waiting for J41 to record it/);
  assert.match(printed, /do not approve or pay it again/);
  assert.deepEqual(listHeldHires(f.state), []);
});

test('a caller that passes no ledger reader still fails closed on an unreadable queue', async () => {
  clearRefundFiles();
  fs.writeFileSync(LEDGER_FILE, '{"broken');
  const lines = [];
  const log = { warn: (l) => lines.push(l), error: (l) => lines.push(l), log: (l) => lines.push(l) };
  const state = { heldHires: new Map(), emitEvent() {} };
  noteHeldHire(state, { jobId: 'job-held-1', agentId: 'gpu-1', gate: { ok: false, code: 'COMPUTE_PRICE' }, job: { amount: 1 }, paid: true, log });
  lines.length = 0;
  await reconcileHeldHires({ state, agentId: 'gpu-1', log, listed: [{ id: 'job-held-1', status: 'cancelled', payment: { verified: true, txid: 'a'.repeat(64) } }] });
  clearRefundFiles();
  assert.match(lines.join('\n'), /approval queue could not be read/);
  assert.doesNotMatch(lines.join('\n'), /Refund the buyer/);

  // ...and it reads the real queue by itself: once that is readable and empty, the hand wording.
  lines.length = 0;
  await reconcileHeldHires({ state, agentId: 'gpu-1', log, listed: [{ id: 'job-held-1', status: 'cancelled', payment: { verified: true, txid: 'a'.repeat(64) } }] });
  assert.match(lines.join('\n'), /Refund the buyer/);
  assert.doesNotMatch(lines.join('\n'), /could not be read/);
});

test('`ctl held-dismiss`: a refusal is printed as an error and the command exits non-zero', async () => {
  clearRefundFiles();
  const { program } = require('../src/cli.js');
  const out = silence();
  const f = heldPaidFixture();
  try { await cancelWith(f, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg() }, out); } finally { out.restore(); }
  const realExit = process.exit;
  const before = process.exitCode;
  const said = { lines: [] };
  let code;
  await withControlServer(f.state, async () => {
    const cap = silence();
    process.exit = (c) => { throw new Error(`process.exit(${c})`); };
    try {
      await program.parseAsync(['node', 'j41-dispatcher', 'ctl', 'held-dismiss', '--job', f.job.id]);
    } catch (e) {
      cap.lines.push(['error', `threw: ${e.message}`]);
    } finally {
      code = process.exitCode;
      process.exitCode = before; // this is the test runner's own exit code
      process.exit = realExit;
      cap.restore();
      said.lines = cap.lines;
    }
  });
  clearRefundFiles();
  assert.equal(code, 1);
  const errors = said.lines.filter(([level]) => level === 'error').map(([, l]) => l).join('\n');
  assert.match(errors, /❌ not dismissed: J41 holds a refund for this hire/);
  assert.equal(listHeldHires(f.state).length, 1);
});

// ── Re-review minors M-a (unrecognised status) and M-b (one ledger read per reconcile) ──

test('M-a: a queue entry in a status this dispatcher does not recognise gets its own sentence, and still blocks a dismissal', async () => {
  for (const payment of [{ verified: true, txid: 'a'.repeat(64) }, { verified: true, txid: 'a'.repeat(64), sellerRefund: owedLeg() }]) {
    clearRefundFiles();
    fs.writeFileSync(LEDGER_FILE, JSON.stringify({ [HIRE_KEY]: { kind: 'stranded', legId: 'hire:job-held-1', status: 'in_progress' } }));
    const out = silence();
    const f = heldPaidFixture();
    try { await cancelWith(f, payment, out); } finally { out.restore(); }
    const line = out.lines.filter(([, l]) => /REFUND (OWED|SENT)/.test(l)).map(([, l]) => l).pop();
    assert.match(line, /REFUND OWED/);
    assert.match(line, /a status this dispatcher does not recognise \(in_progress\)/);
    assert.match(line, /Do NOT pay it back by hand/);
    assert.doesNotMatch(line, /could not be read|repair|Approve it with|Refund the buyer|held-dismiss/, line);
    assert.equal(listHeldHires(f.state)[0].legState, 'unrecognised');
    assert.equal(listHeldHires(f.state)[0].refundKey, HIRE_KEY);

    const res = await dismiss(f);
    assert.equal(res.dismissed, false);
    assert.equal(res.code, 'REFUND_PENDING');
    assert.equal(res.legState, 'unrecognised');
    assert.match(res.error, /does not recognise \(in_progress\)/);
    assert.doesNotMatch(res.error, /Approve it with|approve it with/);
    assert.equal(listHeldHires(f.state).length, 1);
  }
  clearRefundFiles();
});

test('M-b: one reconcile reads the ledger once for all its refund items, and not at all when it has none', async () => {
  const log = { warn() {}, error() {}, log() {} };
  const state = { heldHires: new Map(), emitEvent() {} };
  const ids = ['job-a', 'job-b', 'job-c', 'job-d'];
  for (const jobId of ids) noteHeldHire(state, { jobId, agentId: 'gpu-1', gate: { ok: false, code: 'COMPUTE_PRICE' }, job: { amount: 1 }, paid: true, log });
  let reads = 0;
  const readRefundLedger = () => { reads += 1; return { entries: {}, refunded: new Set() }; };
  const cancelled = ids.map((id) => ({ id, status: 'cancelled', payment: { verified: true, txid: 'a'.repeat(64) } }));

  // Still requested: nothing needs the ledger.
  await reconcileHeldHires({ state, agentId: 'gpu-1', log, readRefundLedger, listed: ids.map((id) => ({ id, status: 'requested' })) });
  assert.equal(reads, 0);
  // Four refund items in one call: one read.
  await reconcileHeldHires({ state, agentId: 'gpu-1', log, readRefundLedger, listed: cancelled });
  assert.equal(listHeldHires(state).filter((h) => h.code === 'CANCELLED_PAID').length, 4);
  assert.equal(reads, 1);
  // The next call reads again: a change in the queue is seen on the next poll.
  await reconcileHeldHires({ state, agentId: 'gpu-1', log, readRefundLedger, listed: cancelled });
  assert.equal(reads, 2);
});

// ── Smoke 12-12 F7: `ctl <unknown>` names the mistake ───────────────────────

test('`ctl` with an unknown command rejects the name and lists the commands, running or not', async () => {
  const { program } = require('../src/cli.js');
  const { CTL_COMMANDS, SOCKET_PATH } = require('../src/control.js');
  const f = fixture();
  async function ctl(...args) {
    const before = process.exitCode;
    const realExit = process.exit;
    const cap = silence();
    let code;
    process.exit = (c) => { throw new Error(`process.exit(${c})`); };
    try {
      await program.parseAsync(['node', 'j41-dispatcher', 'ctl', ...args]);
    } catch (e) {
      cap.lines.push(['error', `threw: ${e.message}`]);
    } finally {
      code = process.exitCode;
      process.exitCode = before; // the test runner's own exit code
      process.exit = realExit;
      cap.restore();
    }
    return { code, text: cap.lines.map(([, l]) => l).join('\n') };
  }

  // Not running: the smoke test's case.
  assert.equal(fs.existsSync(SOCKET_PATH), false);
  const down = await ctl('health');
  assert.equal(down.code, 1);
  assert.match(down.text, /Unknown ctl command 'health'/);
  assert.doesNotMatch(down.text, /not running/);
  for (const name of ['status', 'jobs', 'agents', 'inbox-redrive', 'leases', 'held-dismiss', 'stop-rental', 'shutdown']) {
    assert.ok(down.text.includes(name), `lists ${name}`);
  }
  // A known command with no dispatcher still says so.
  const known = await ctl('status');
  assert.match(known.text, /Dispatcher is not running/);

  // Running: the same answer for the unknown name, and every listed command is one the control plane takes.
  await withControlServer(f.state, async () => {
    const up = await ctl('health');
    assert.equal(up.code, 1);
    assert.match(up.text, /Unknown ctl command 'health'/);
    const unknown = await handleCommand({ action: 'health' }, f.state, {}, Date.now());
    assert.deepEqual(unknown.available, CTL_COMMANDS);
    for (const name of ['status', 'jobs', 'agents', 'inbox', 'leases']) {
      const res = await handleCommand({ action: name }, f.state, {}, Date.now());
      assert.ok(!/^Unknown command/.test(String(res && res.error)), `${name} is a real command`);
    }
  });
});

test('whose order it is, is noted before it is taken, by every way that takes one; one that got the number of somebody else\'s isn\'t taken', async () => {
  const labour = { id: 'svc-1', serviceType: 'agent', price: 2, verusId: 'iSeller' };
  const THIEF = 'iThiefXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
  const out = silence();
  try {
    for (const [i, [name, via]] of Object.entries([['webhook', viaWebhook], ['poll', viaPoll], ['bounty', viaBounty]])) {
      const id = `job-taken-${i}`;
      const noted = [];
      const order = (over) => {
        const f = fixture({ job: { id, amount: 2, serviceType: 'agent', ...over }, snapshot: [labour] });
        f.state._testAgentSession.client.acceptJob = async (...a) => { noted.push(partyOf(cfgDir, 'taken', id)?.who); f.accepted.push(a); throw new Error('stop after accept'); };
        return f;
      };
      const good = order();
      await via(good);
      assert.deepEqual([good.accepted.length, noted], [1, [BUYER]], `${name}: ${out.lines.map((l) => l[1]).join(' | ')}`);
      const other = order({ buyerVerusId: THIEF });
      await via(other);
      assert.deepEqual([other.accepted.length, partyOf(cfgDir, 'taken', id).who], [0, BUYER], name);
      const nobody = order({ id: `${id}-x`, buyerVerusId: 'somebody@' });
      await via(nobody);
      assert.equal(nobody.accepted.length, 0, name);
    }
  } finally { out.restore(); }
  assert.match(out.lines.map((l) => l[1]).join('\n'), /names another buyer or another order for job job-taken-0 than before, so it wasn't accepted/);
});
