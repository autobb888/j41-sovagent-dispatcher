'use strict';
// Hire-duration Task 2, carried N1 (WS4/WS5 final review, DISP re-review):
//  - a throw in boot recovery (handleCrashRecovery, or anything up to finishBootRecovery) landed in
//    the start action's rejection, which the unhandledRejection handler logs as "non-fatal". The
//    daemon stayed up with bootRecovered false forever: no polls, webhooks held then dropped past
//    BOOT_DEFER_MAX, the control socket answering "starting", the healthcheck green. Recovery that
//    cannot finish now exits 1, so the supervisor restarts it, loudly.
//  - loadActiveJobs absorbed a file holding a non-object (`null`, `[]`, `5`, `"x"`): null threw at
//    Object.keys, the others read as "no orphans" (no refunds for jobs in flight at the crash) or as
//    orphans named '0', '1', ... It now refuses them (fail closed, loud).
//
// The exit is proven on the REAL start action (test/helpers/dispatcher-harness.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { runStart } = require('./helpers/dispatcher-harness');

const AGENT = [{ id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'active', platformStatus: 'active' }];

test('N1: boot recovery that throws (active-jobs.json holds null) exits 1 and never opens the gate', async (t) => {
  const r = await runStart({
    agents: AGENT,
    beforeStart: (home) => {
      fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'active-jobs.json'), 'null');
    },
  });
  t.after(() => r.teardown());
  assert.equal(r.startError, null, `no rejection escapes to the "non-fatal" handler: ${r.startError && r.startError.message}`);
  assert.deepEqual(r.exits, [1], 'exits 1 so the supervisor restarts it');
  assert.equal(r.state && r.state.bootRecovered, false, 'the gate never opened');
  assert.ok(r.logged('Boot recovery failed'), 'and says why');
  assert.ok(r.logged('active-jobs.json'), 'naming the file');
});

test('N1: a clean boot still opens the gate and completes', async (t) => {
  const r = await runStart({ agents: AGENT });
  t.after(() => r.teardown());
  assert.equal(r.startError, null);
  assert.deepEqual(r.exits, []);
  assert.equal(r.state.bootRecovered, true);
  assert.equal(r.state.startupComplete, true);
});

test('N1: bootRecoveryFailed logs loudly and exits 1', async () => {
  process.env.NODE_ENV = 'test';
  const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-boot-exit-'));
  const realHome = os.homedir;
  const realEnvHome = process.env.HOME;
  os.homedir = () => HOME;
  process.env.HOME = HOME;
  const SRC = path.resolve(__dirname, '..', 'src') + path.sep;
  for (const k of Object.keys(require.cache)) if (k.startsWith(SRC)) delete require.cache[k];
  const cli = require('../src/cli.js');
  os.homedir = realHome;
  process.env.HOME = realEnvHome;
  const codes = [];
  const lines = [];
  const err = console.error;
  console.error = (...a) => lines.push(a.join(' '));
  try {
    await cli.bootRecoveryFailed(new Error('boom'), { exit: (c) => { codes.push(c); } });
  } finally { console.error = err; }
  assert.deepEqual(codes, [1]);
  assert.ok(lines.some((l) => /Boot recovery failed: boom/.test(l)));
});

// ── loadActiveJobs refuses a non-object ──

function withActiveJobs(content, fn) {
  const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-active-shape-'));
  const realHome = os.homedir;
  os.homedir = () => HOME;
  const key = require.resolve('../src/config.js');
  delete require.cache[key];
  try {
    const config = require('../src/config.js');
    fs.mkdirSync(path.dirname(config.ACTIVE_JOBS_PATH), { recursive: true });
    if (content !== undefined) fs.writeFileSync(config.ACTIVE_JOBS_PATH, content);
    return fn(config);
  } finally {
    os.homedir = realHome;
    delete require.cache[key];
  }
}

for (const bad of ['null', '[]', '5', '"abc"', 'true']) {
  test(`N1: loadActiveJobs refuses ${bad} (fail closed, loud)`, () => {
    withActiveJobs(bad, (config) => {
      assert.throws(() => config.loadActiveJobs(), (e) => /active-jobs\.json/.test(e.message) && /not an object/.test(e.message));
    });
  });
}

test('N1: loadActiveJobs still reads an object, and a missing file is no orphans', () => {
  withActiveJobs(JSON.stringify({ 'job-1': { agentId: 'a' } }), (config) => {
    assert.deepEqual(Object.keys(config.loadActiveJobs()), ['job-1']);
  });
  withActiveJobs(undefined, (config) => {
    assert.deepEqual(config.loadActiveJobs(), {});
  });
});

// ── Fix round 1, M2: an unparseable file is refused too, never read as "no orphans" ──

test('M2: loadActiveJobs refuses a file that is not JSON (torn, truncated) — loud, naming the file', () => {
  for (const bad of ['{"job-1": {"agentId": "a"', '', 'not json']) {
    withActiveJobs(bad, (config) => {
      assert.throws(() => config.loadActiveJobs(), (e) => /active-jobs\.json/.test(e.message) && /could not be read/.test(e.message), `content ${JSON.stringify(bad)}`);
    });
  }
});

test('M2: boot recovery on an unparseable active-jobs.json exits 1 and never opens the gate', async (t) => {
  const r = await runStart({
    agents: AGENT,
    beforeStart: (home) => {
      fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'active-jobs.json'), '{"job-1": {"agentId"');
    },
  });
  t.after(() => r.teardown());
  assert.deepEqual(r.exits, [1]);
  assert.equal(r.state && r.state.bootRecovered, false);
  assert.ok(r.logged('active-jobs.json'), 'naming the file');
});

test('M2: a file removed between the existence check and the read is still "no orphans" (ENOENT)', () => {
  withActiveJobs(undefined, (config) => {
    const realExists = fs.existsSync;
    fs.existsSync = (p) => (p === config.ACTIVE_JOBS_PATH ? true : realExists(p));
    try {
      assert.deepEqual(config.loadActiveJobs(), {});
    } finally { fs.existsSync = realExists; }
  });
});

test('fix round 2, N1: webhook mode, an api-endpoint agent, compute on and a torn active-jobs.json — boot exits 1, leases.json and .prev unchanged', async (t) => {
  // The compute start (maybeStartComputeSupply) runs in the API-proxy section, BEFORE crash
  // recovery. It used to persist an empty lease map there, which the boot-failure exit then
  // flushed to the last-good copy too.
  let LEASES; let PREV; let body; let prev;
  const r = await runStart({
    agents: AGENT,
    argv: ['--webhook-url', 'https://example.trycloudflare.com'],
    configLines: ['', '[compute]', 'enabled = true', 'max_usd_per_hour = 5'],
    sdk: { responses: {
      getIdentityRaw: { data: { identity: {} } },
      getAgentServices: { data: [{ id: 'svc-1', name: 'llm', serviceType: 'api-endpoint', endpointUrl: 'http://127.0.0.1:1/v1' }] },
    } },
    beforeStart: (home) => {
      const dir = path.join(home, '.j41', 'dispatcher');
      LEASES = path.join(dir, 'leases.json');
      PREV = path.join(dir, 'leases.json.prev');
      body = JSON.stringify({ 'home:live': { id: 'home:live', provider: 'home-gpu', state: 'ready', jobId: 'job-live', boundAgentId: 'agent-1', expiresAt: Date.now() + 3600_000, usdPerHour: 0, meta: {} } }, null, 2);
      prev = `${body}\n`;
      fs.writeFileSync(LEASES, body);
      fs.writeFileSync(PREV, prev);
      fs.writeFileSync(path.join(dir, 'active-jobs.json'), '{"job-live": {"agentId"');
    },
  });
  t.after(() => r.teardown());
  assert.ok(r.logged('API Proxy: 1 agent(s) with api-endpoint services'), 'the webhook-mode compute start was reached');
  assert.deepEqual(r.exits, [1]);
  assert.ok(r.logged('Boot recovery failed'));
  assert.equal(fs.readFileSync(LEASES, 'utf8'), body, 'leases.json unchanged');
  assert.equal(fs.readFileSync(PREV, 'utf8'), prev, 'leases.json.prev unchanged');
  assert.ok(r.logged('Compute supply: STOPPED'), 'the banner says compute stopped');
  assert.ok(!r.logged('Compute supply: 0 lease(s) active'), 'not "0 leases active"');
});

// ── Fix round 3, R2-2: poll mode says a stopped compute supply too, and adopts nothing from it ──

function rentalLeases(withBad) {
  const liveLease = { id: 'local:live', provider: 'local', state: 'ready', jobId: 'job-live', boundAgentId: 'agent-1', expiresAt: Date.now() + 3600_000, usdPerHour: 0, meta: {} };
  return withBad
    ? { 'local:live': liveLease, 'old:bad': { ...liveLease, id: 'old:bad', jobId: 'job-bad', provider: 'bogus' } }
    : { 'local:live': liveLease };
}

async function pollModeBoot(withBad) {
  return runStart({
    agents: AGENT,
    configLines: ['', '[compute]', 'enabled = true', 'max_usd_per_hour = 5'],
    beforeStart: (home) => {
      const dir = path.join(home, '.j41', 'dispatcher');
      fs.writeFileSync(path.join(dir, 'leases.json'), JSON.stringify(rentalLeases(withBad)));
      fs.writeFileSync(path.join(dir, 'active-jobs.json'), '{}');
    },
  });
}

test('fix round 3, R2-2: poll mode with a compute boot pass that failed part-way — STOPPED banner, no re-adoption, the daemon stays up', async (t) => {
  const r = await pollModeBoot(true);
  t.after(() => r.teardown());
  assert.deepEqual(r.exits, [], 'crash recovery could read active-jobs.json: the daemon runs (compute stopped)');
  assert.ok(r.logged('(lease old:bad)'), 'the refusal names the lease');
  assert.ok(r.logged('Compute supply: STOPPED'), r.stdout);
  assert.ok(!r.logged('Re-adopted'), 'nothing is adopted from a refused controller\'s map');
});

test('fix round 3, R2-2 control: the same poll-mode boot without the bad lease re-adopts the live rental and says no STOPPED', async (t) => {
  const r = await pollModeBoot(false);
  t.after(() => r.teardown());
  assert.deepEqual(r.exits, []);
  assert.ok(r.logged('[Rental] Re-adopted 1 live rental(s) after restart'), r.stdout + r.stderr);
  assert.ok(!r.logged('Compute supply: STOPPED'));
});

test('fix round 3, R2-2: webhook mode with a part-way failure — the STOPPED banner is said once (proxy section and recovery share it)', async (t) => {
  const r = await runStart({
    agents: AGENT,
    argv: ['--webhook-url', 'https://example.trycloudflare.com'],
    configLines: ['', '[compute]', 'enabled = true', 'max_usd_per_hour = 5'],
    sdk: { responses: {
      getIdentityRaw: { data: { identity: {} } },
      getAgentServices: { data: [{ id: 'svc-1', name: 'llm', serviceType: 'api-endpoint', endpointUrl: 'http://127.0.0.1:1/v1' }] },
    } },
    beforeStart: (home) => {
      const dir = path.join(home, '.j41', 'dispatcher');
      fs.writeFileSync(path.join(dir, 'leases.json'), JSON.stringify(rentalLeases(true)));
      fs.writeFileSync(path.join(dir, 'active-jobs.json'), '{}');
    },
  });
  t.after(() => r.teardown());
  assert.deepEqual(r.exits, []);
  assert.ok(r.logged('API Proxy: 1 agent(s) with api-endpoint services'));
  assert.equal(r.stdout.split('\n').filter((l) => l.includes('Compute supply: STOPPED')).length, 1, r.stdout);
  assert.ok(!r.logged('Re-adopted'));
});
