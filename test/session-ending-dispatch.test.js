'use strict';
// Hire duration (J41 2026-12-06 plan, Task 2), the dispatcher side:
//  - the spawn env carries SESSION_ENDS_AT (job.session.endsAt) and no IDLE_TIMEOUT_MS when the
//    backend runs the hire without idle pause (lifecycle.idleAutoPause === false);
//  - the job.session_ending webhook tells a live worker to wrap up (IPC session_ending); with no
//    live worker it only logs, because the backend closes the job at grace end;
//  - the dispatcher's job timeout does not kill a worker whose hire session is still running.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-session-ending-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const cli = require('../src/cli.js');
const { SESSION_HOLD_PAST_END_MS: HOLD_PAST_END } = require('../src/session-end-clock');
const { handleWebhookEvent, buildContainerEnv, sessionHoldBeforeKillMs } = cli;

const MIN = 60_000;
const GRACE = 10 * MIN;
const iso = (ms) => new Date(ms).toISOString();
const AGENT = { id: 'agent-se-1', identity: 'agentse@', iAddress: 'iAgentSe', address: 'Ragent' };

function env(job) {
  return buildContainerEnv(job, AGENT, null, 'canary', path.join(TEST_HOME, 'job'), path.join(TEST_HOME, 'keys.json'));
}

test('spawn env: SESSION_ENDS_AT from job.session.endsAt; none without a session', () => {
  const endsAt = '2026-12-08T11:00:00.000Z';
  assert.equal(env({ id: 'job-a', session: { minutes: 60, startedAt: '2026-12-08T10:00:00.000Z', endsAt, graceEndsAt: '2026-12-08T11:10:00.000Z' } }).SESSION_ENDS_AT, endsAt);
  assert.equal(env({ id: 'job-b', session: null }).SESSION_ENDS_AT, undefined);
  assert.equal(env({ id: 'job-c' }).SESSION_ENDS_AT, undefined);
  assert.equal(env({ id: 'job-d', session: { endsAt: 'not a time' } }).SESSION_ENDS_AT, undefined, 'an unreadable end is not forwarded');
});

test('spawn env: no IDLE_TIMEOUT_MS when idleAutoPause is false; an older backend keeps it', () => {
  const off = env({ id: 'job-e', lifecycle: { idleAutoPause: false, idleTimeout: 10, pauseTTL: 60 }, session: { minutes: 60, endsAt: null } });
  assert.equal(off.IDLE_TIMEOUT_MS, undefined);
  // B-C1: session null (a bounty award; SESSION_CLOCK_ENABLED=false) has no clock to end it, so the
  // worker keeps idle on, with the listing's idle timeout.
  for (const session of [null, undefined]) {
    const noClock = env({ id: 'job-e2', lifecycle: { idleAutoPause: false, idleTimeout: 10 }, session });
    assert.equal(noClock.IDLE_TIMEOUT_MS, String(10 * MIN), `session ${session}: the idle timeout is kept`);
  }
  assert.equal(off.PAUSE_TTL_MS, String(60 * MIN), 'the pause-TTL machinery stays for legacy idle-paused jobs');
  const old = env({ id: 'job-f', lifecycle: { idleTimeout: 10, pauseTTL: 60 } });
  assert.equal(old.IDLE_TIMEOUT_MS, String(10 * MIN));
  const on = env({ id: 'job-g', lifecycle: { idleAutoPause: true, idleTimeout: 10 } });
  assert.equal(on.IDLE_TIMEOUT_MS, String(10 * MIN), 'idle auto-pause switched on: unchanged');
});

function stateWith({ active, getJob } = {}) {
  const sent = [];
  const jobId = 'job-se-1';
  const entry = active === null ? null : {
    agentId: AGENT.id, agentInfo: AGENT, job: { id: jobId, session: { endsAt: iso(Date.now() + 5 * MIN) } },
    process: { connected: true, send: (m) => sent.push(m), kill() {} },
    ...(active || {}),
  };
  const state = {
    agents: [AGENT],
    active: new Map(entry ? [[jobId, entry]] : []),
    reactivationQueue: [], available: [], queue: [],
    seen: new Map([[jobId, Date.now()]]), retries: new Map(), pendingPayment: new Map(), agentSessions: new Map(),
    _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(),
    emitEvent() {},
    _testAgentSession: { client: { getJob: getJob || (async () => ({ id: jobId, status: 'in_progress' })) } },
  };
  return { state, sent, jobId, entry };
}

function captureLogs() {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  return { lines, restore: () => { console.log = orig.log; console.warn = orig.warn; console.error = orig.error; } };
}

test('webhook job.session_ending with a live worker sends the session_ending IPC and records the end', async () => {
  const h = stateWith();
  const endsAt = iso(Date.now() + MIN);
  const cap = captureLogs();
  try {
    await handleWebhookEvent(h.state, AGENT.id, { event: 'job.session_ending', data: { jobId: h.jobId, endsAt, graceEndsAt: iso(Date.parse(endsAt) + GRACE) } });
  } finally { cap.restore(); }
  assert.deepEqual(h.sent, [{ type: 'session_ending', jobId: h.jobId }]);
  assert.ok(h.entry.sessionEndsAt, 'the end is kept for the job timeout');
});

test('webhook job.session_ending with no live worker only logs (the backend closes it at grace end)', async () => {
  const h = stateWith({ active: null });
  const cap = captureLogs();
  try {
    await handleWebhookEvent(h.state, AGENT.id, { event: 'job.session_ending', data: { jobId: h.jobId, endsAt: iso(Date.now()), graceEndsAt: iso(Date.now() + GRACE) } });
  } finally { cap.restore(); }
  assert.deepEqual(h.sent, []);
  assert.ok(cap.lines.some((l) => /no live worker/.test(l)), cap.lines.join('\n'));
});

test('webhook job.session_ending for a worker that is not reachable (no process, no container) only logs', async () => {
  const h = stateWith({ active: { process: null, container: null } });
  const cap = captureLogs();
  try {
    await handleWebhookEvent(h.state, AGENT.id, { event: 'job.session_ending', data: { jobId: h.jobId, endsAt: iso(Date.now()) } });
  } finally { cap.restore(); }
  assert.ok(cap.lines.some((l) => /no live worker/.test(l)), cap.lines.join('\n'));
});

// Final review B-I1: the same owner bind as job.cancelled (T3). One agent's webhook secret must not
// end another agent's hire, nor move the end its job timeout holds for.
test('B-I1 webhook job.session_ending from an agent that does not own the job is refused: no IPC, no end recorded', async () => {
  const OTHER = { id: 'agent-se-2', identity: 'other@', iAddress: 'iOther', address: 'Rother' };
  const h = stateWith();
  h.state.agents.push(OTHER);
  const known = h.entry.sessionEndsAt;
  const cap = captureLogs();
  try {
    await handleWebhookEvent(h.state, OTHER.id, { event: 'job.session_ending', data: { jobId: h.jobId, endsAt: iso(Date.now() + 9 * 60 * MIN) } });
  } finally { cap.restore(); }
  assert.deepEqual(h.sent, [], 'the worker is not told to wrap up');
  assert.equal(h.entry.sessionEndsAt, known, 'the end the job timeout holds for is unchanged');
  assert.ok(cap.lines.some((l) => /not owned by this agent/.test(l)), cap.lines.join('\n'));
  // the owner's own warning still goes through (bound by agentId as well as agentInfo)
  const g = stateWith({ active: { agentInfo: undefined } });
  const cap2 = captureLogs();
  try {
    await handleWebhookEvent(g.state, AGENT.id, { event: 'job.session_ending', data: { jobId: g.jobId, endsAt: iso(Date.now()) } });
  } finally { cap2.restore(); }
  assert.deepEqual(g.sent, [{ type: 'session_ending', jobId: g.jobId }]);
});

// ── the job timeout holds for a live session ──

test('job timeout: a session still running holds the kill until its (re-read) end plus the grace', async () => {
  const now = Date.now();
  const later = now + 90 * MIN;
  const h = stateWith({ getJob: async () => ({ status: 'in_progress', session: { endsAt: iso(later) } }) });
  h.entry.job.session.endsAt = iso(now + 30 * MIN);
  const ms = await sessionHoldBeforeKillMs(h.state, h.entry, h.jobId, { now: () => now });
  assert.equal(ms, 90 * MIN + HOLD_PAST_END, 'the later end the platform reports');
  assert.equal(h.entry.sessionEndsAt, iso(later), 'and it is kept');
});

test('job timeout: a job the platform closed holds nothing', async () => {
  const now = Date.now();
  const h = stateWith({ getJob: async () => ({ status: 'delivered', session: { endsAt: iso(now + 30 * MIN) } }) });
  assert.equal(await sessionHoldBeforeKillMs(h.state, h.entry, h.jobId, { now: () => now }), 0);
});

test('job timeout: an unreadable job holds on the end already known', async () => {
  const now = Date.now();
  const h = stateWith({ getJob: async () => { throw new Error('ECONNRESET'); } });
  h.entry.job.session.endsAt = iso(now + 20 * MIN);
  const cap = captureLogs();
  let ms;
  try { ms = await sessionHoldBeforeKillMs(h.state, h.entry, h.jobId, { now: () => now }); } finally { cap.restore(); }
  assert.equal(ms, 20 * MIN + HOLD_PAST_END);
});

test('job timeout: no session (older backend, rental) holds nothing and reads nothing; a passed end holds nothing', async () => {
  const now = Date.now();
  let reads = 0;
  const h = stateWith({ getJob: async () => { reads += 1; return { status: 'in_progress' }; } });
  delete h.entry.job.session;
  assert.equal(await sessionHoldBeforeKillMs(h.state, h.entry, h.jobId, { now: () => now }), 0);
  assert.equal(reads, 0);
  const g = stateWith({ getJob: async () => ({ status: 'in_progress', session: { endsAt: iso(now - HOLD_PAST_END - MIN) } }) });
  g.entry.job.session.endsAt = iso(now - HOLD_PAST_END - MIN);
  assert.equal(await sessionHoldBeforeKillMs(g.state, g.entry, g.jobId, { now: () => now }), 0);
  assert.equal(await sessionHoldBeforeKillMs(g.state, null, g.jobId, { now: () => now }), 0);
});

test('wiring: both job timeouts (container and local) ask sessionHoldBeforeKillMs before killing', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const docker = src.slice(src.indexOf('async function _onJobTimeout()'), src.indexOf('await stopJobContainer(state, job.id);', src.indexOf('async function _onJobTimeout()')));
  assert.match(docker, /await sessionHoldBeforeKillMs\(state, live, job\.id\)/);
  const localAt = src.indexOf('async function _onLocalJobTimeout()');
  assert.ok(localAt > 0, 'the local timeout is a named function');
  const local = src.slice(localAt, src.indexOf('await stopJobLocal(state, job.id);', localAt));
  assert.match(local, /await sessionHoldBeforeKillMs\(state, live, job\.id\)/);
  // After the read, the timer must still own the worker: a pause or a respawn in between gave the
  // job a new timer, and this stale one must neither re-arm on it nor kill it.
  for (const body of [docker, local]) {
    assert.match(body, /await sessionHoldBeforeKillMs\(state, live, job\.id\);\n\s*if \(!jobTimeoutStillOwns\(state\.active\.get\(job\.id\), timeoutGeneration\)\) return;/);
  }
});

test('resume: a hire the clock closed and a late extension reopened is started again by the stranded-revive poll', () => {
  // The backend's reopen (sessionReopenAfterCloseSet) puts the job back to in_progress with a new
  // end; the clock close never set a delivery hash. job.resumed (reason
  // extension_paid_after_session_end) finds no reactivation entry and no worker, so the poll's
  // stranded revive is what starts it again.
  const { shouldReviveStrandedJob } = require('../src/job-lifetime');
  const reopened = {
    id: 'job-reopened', status: 'in_progress', serviceType: 'agent', delivery: null,
    session: { minutes: 60, endsAt: iso(Date.now() + 30 * MIN) }, lifecycle: { idleAutoPause: false },
  };
  const verdict = shouldReviveStrandedJob(reopened, { seen: new Map([['job-reopened', Date.now()]]), active: new Map() });
  assert.equal(verdict.revive, true, verdict.why);
});

// ── Fix round 1, C1: the session had not started when the worker spawned ──

test('C1 job timeout: no end at spawn — read fresh; the end the backend stamped since then holds', async () => {
  const now = Date.now();
  const h = stateWith({ getJob: async () => ({ status: 'in_progress', session: { minutes: 120, endsAt: iso(now + 59 * MIN) } }) });
  h.entry.job.session = { minutes: 120, startedAt: null, endsAt: null, graceEndsAt: null };
  assert.equal(await sessionHoldBeforeKillMs(h.state, h.entry, h.jobId, { now: () => now }), 59 * MIN + HOLD_PAST_END);
  assert.equal(h.entry.sessionEndsAt, iso(now + 59 * MIN));
});

test('C1 job timeout: still no end (or unreadable) — hold for the session length from spawn', async () => {
  const now = Date.now();
  const h = stateWith({ getJob: async () => ({ status: 'in_progress', session: { minutes: 120, endsAt: null } }) });
  h.entry.job.session = { minutes: 120, startedAt: null, endsAt: null };
  h.entry.startedAt = now - 61 * MIN;
  assert.equal(await sessionHoldBeforeKillMs(h.state, h.entry, h.jobId, { now: () => now }), 59 * MIN + HOLD_PAST_END);
  const u = stateWith({ getJob: async () => { throw new Error('ECONNRESET'); } });
  u.entry.job.session = { minutes: 120, startedAt: null, endsAt: null };
  u.entry.startedAt = now - 61 * MIN;
  const cap = captureLogs();
  try { assert.equal(await sessionHoldBeforeKillMs(u.state, u.entry, u.jobId, { now: () => now }), 59 * MIN + HOLD_PAST_END); } finally { cap.restore(); }
  const c = stateWith({ getJob: async () => ({ status: 'cancelled', session: { minutes: 120, endsAt: null } }) });
  c.entry.job.session = { minutes: 120, endsAt: null };
  assert.equal(await sessionHoldBeforeKillMs(c.state, c.entry, c.jobId, { now: () => now }), 0, 'a job no longer live holds nothing');
  const m = stateWith({ getJob: async () => ({ status: 'in_progress', session: {} }) });
  m.entry.job.session = {};
  m.entry.startedAt = now;
  assert.equal(await sessionHoldBeforeKillMs(m.state, m.entry, m.jobId, { now: () => now }), 0, 'a session with no length and no end holds nothing');
});

test('I1 job timeout: the kill hold covers the grace AND the extension wait (end + 70 min)', async () => {
  const now = Date.now();
  const h = stateWith({ getJob: async () => ({ status: 'in_progress', session: { endsAt: iso(now + 20 * MIN) } }) });
  h.entry.job.session.endsAt = iso(now + 20 * MIN);
  assert.equal(await sessionHoldBeforeKillMs(h.state, h.entry, h.jobId, { now: () => now }), 90 * MIN);
});

// ── Fix round 1, M1: the guards that survived mutation ──

const sessionEnding = (h, data) => handleWebhookEvent(h.state, AGENT.id, { event: 'job.session_ending', data: { jobId: h.jobId, ...data } });

test('M1 webhook: the end kept for the job timeout only moves later; an unreadable end is not kept', async () => {
  const now = Date.now();
  const h = stateWith();
  const cap = captureLogs();
  try {
    await sessionEnding(h, { endsAt: iso(now + 90 * MIN) });
    assert.equal(h.entry.sessionEndsAt, iso(now + 90 * MIN));
    await sessionEnding(h, { endsAt: iso(now + 30 * MIN) }); // a late, stale delivery of an earlier warning
    assert.equal(h.entry.sessionEndsAt, iso(now + 90 * MIN), 'an earlier end never replaces a later one');
    await sessionEnding(h, { endsAt: iso(now + 120 * MIN) });
    assert.equal(h.entry.sessionEndsAt, iso(now + 120 * MIN), 'a later one does');
    const g = stateWith();
    await sessionEnding(g, { endsAt: 'not a time' });
    assert.equal(g.entry.sessionEndsAt, undefined, 'garbage is not kept as an end');
  } finally { cap.restore(); }
});

test('M1 webhook: a rental worker is not told to wrap up (a lease has no hire session)', async () => {
  const h = stateWith({ active: { kind: 'gpu-rental' } });
  const cap = captureLogs();
  try { await sessionEnding(h, { endsAt: iso(Date.now()) }); } finally { cap.restore(); }
  assert.deepEqual(h.sent, [], 'no session_ending IPC to a rental');
  assert.ok(cap.lines.some((l) => /no live worker/.test(l)), cap.lines.join('\n'));
});

test('M1 job timeout: a deferred kill re-arms a minute past the hold, so the worker\'s own clock ends it first', () => {
  assert.equal(cli.SESSION_KILL_SLACK_MS, 60_000);
  assert.equal(cli.sessionKillDelayMs(5 * MIN), 5 * MIN + 60_000);
  assert.equal(cli.sessionKillDelayMs(0), 60_000);
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  for (const [fn, killer] of [['_onJobTimeout', 'await stopJobContainer(state, job.id);'], ['_onLocalJobTimeout', 'await stopJobLocal(state, job.id);']]) {
    const at = src.indexOf(`async function ${fn}()`);
    const body = src.slice(at, src.indexOf(killer, at));
    assert.match(body, new RegExp(`live\\._timeoutTimer = setTimeout\\(${fn}, sessionKillDelayMs\\(sessionHoldMs\\)\\);`), `${fn} re-arms through sessionKillDelayMs`);
  }
});

// Final review B-I2: Node runs a setTimeout whose delay is past 2^31-1 ms (~24.8 days) after 1 ms.
// Both kill timers re-armed with the whole hold, so a hire with an end that far away looped on
// getJob (burning the seller's API rate limit for every other job).
test('B-I2 job timeout: a hire 30 days out re-arms the kill in capped steps — no spin, a bounded number of reads', async () => {
  const NODE_TIMER_MAX = 2 ** 31 - 1;
  const DAY = 24 * 60 * MIN;
  const { MAX_ARM_MS } = require('../src/session-end-clock');
  let now = Date.now();
  const start = now;
  const end = now + 30 * DAY;
  let reads = 0;
  const h = stateWith({ getJob: async () => { reads += 1; return { status: 'in_progress', session: { endsAt: iso(end) } }; } });
  h.entry.job.session.endsAt = iso(end);
  let arms = 0;
  for (;;) {
    const hold = await sessionHoldBeforeKillMs(h.state, h.entry, h.jobId, { now: () => now });
    if (!(hold > 0)) break;
    const d = cli.sessionKillDelayMs(hold);
    assert.ok(d >= 1 && d <= NODE_TIMER_MAX, `an arm Node can keep (${d} ms)`);
    arms += 1;
    now += d > NODE_TIMER_MAX ? 1 : d; // what Node does with the delay
    assert.ok(arms <= 200, 'spinning');
  }
  assert.ok(now >= end + HOLD_PAST_END, 'the kill comes only after the end plus the hold');
  const bound = Math.ceil((end + HOLD_PAST_END - start) / MAX_ARM_MS) + 1;
  assert.ok(arms <= bound, `${arms} arms (bound ${bound})`);
  assert.ok(reads <= bound + 1, `${reads} reads`);
  assert.equal(cli.sessionKillDelayMs(40 * DAY), MAX_ARM_MS, 'a hold past the cap arms one capped step');
});

// ── Fix round 1, concern 2: a reopened hire gets its stranded-revive starts back ──
//
// A hire the clock closed and a late extension reopened (job.resumed, reason
// extension_paid_after_session_end) is started again by the stranded-revive poll, which stops
// after MAX_STRANDED_REVIVES starts per job. Starts used before the close must not leave the
// reopened hire (new paid time) with none.

test('concern 2: job.resumed for a hire reopened by a late extension resets its stranded-revive count', async () => {
  const h = stateWith({ active: null });
  h.state._strandedRevives = new Map([[h.jobId, 3], ['other-job', 2]]);
  h.state._strandedCapLogged = new Set([h.jobId]);
  const cap = captureLogs();
  try {
    await handleWebhookEvent(h.state, AGENT.id, { event: 'job.resumed', data: { jobId: h.jobId, reason: 'extension_paid_after_session_end' } });
  } finally { cap.restore(); }
  assert.equal(h.state._strandedRevives.has(h.jobId), false, 'the reopened hire may be started again');
  assert.equal(h.state._strandedCapLogged.has(h.jobId), false, 'and its cap is logged again if it is reached again');
  assert.equal(h.state._strandedRevives.get('other-job'), 2, 'other jobs keep theirs');
});

test('concern 2: any other job.resumed leaves the stranded-revive count alone', async () => {
  const h = stateWith({ active: null });
  h.state._strandedRevives = new Map([[h.jobId, 3]]);
  const cap = captureLogs();
  try {
    await handleWebhookEvent(h.state, AGENT.id, { event: 'job.resumed', data: { jobId: h.jobId, reason: 'seller_resumed' } });
  } finally { cap.restore(); }
  assert.equal(h.state._strandedRevives.get(h.jobId), 3);
});
