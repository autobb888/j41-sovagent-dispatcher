'use strict';
// Stage 1E Task 3: the guided `setup` (no arguments) and the checks `doctor` re-runs for it.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-setupg-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { runGuidedSetup, setupChecks, writeAtomic, SAME_USER_WARNING, KEY_CHECK_MODES } = require('../src/setup-guided');
const { runDoctor, formatDoctorTable } = require('../src/doctor');
const { invalidateConfigCache } = require('../src/config-loader');

const IADDR = 'iPn5RFgDZ1QJ6dPPGe1nJRa8bbJUTHhKkk';
const SRC = path.join(__dirname, '..', 'src');
// Two keys made for this run: the one whose address is a primary address of the VerusID, and one of somebody else.
const [MATCH, OTHER] = [0, 1].map(() => require('../src/keygen').generateKeypair('verustest'));
const showsAKey = (text) => text.includes(MATCH.wif) || text.includes(OTHER.wif);

/** A new empty "home": os.homedir() answers it, so config.toml lands in it. */
function newHome() {
  const home = fs.mkdtempSync(path.join(TEST_HOME, 'h-'));
  os.homedir = () => home;
  invalidateConfigCache();
  const dir = path.join(home, '.j41', 'dispatcher');
  return { home, dir };
}

const identityState = (over = {}) => ({
  atHeight: 100, height: 50, primaryaddresses: [MATCH.address], minimumsignatures: 1,
  revocationauthority: IADDR, recoveryauthority: IADDR, revoked: false, ...over,
});
/** Two fake chain sources. chainvue: 'down' | 'unconfigured' | state overrides. */
function sources({ chainvue = {}, j41 = {} } = {}) {
  const j41Src = { async getHeight() { return 100; }, async getIdentityAt() { return identityState(j41); } };
  let cv;
  if (chainvue === 'unconfigured') cv = {};
  else if (chainvue === 'down') cv = { async getHeight() { throw new Error('connect ECONNREFUSED'); }, async getIdentityAt() { throw new Error('down'); } };
  else cv = { async getHeight() { return 100; }, async getIdentityAt() { return identityState(chainvue); } };
  return async () => ({ j41: j41Src, client: null, chainvue: cv, network: 'verustest' });
}

/** Scripted answers, in order; a prompt past the script answers ''. */
function script(...answers) {
  const left = [...answers];
  const asked = [];
  return { asked, ask: async (q) => { asked.push(q); return left.length ? left.shift() : ''; } };
}
const SAY = ['alice', '1']; // the owner's VerusID, isolation: separate user

function io() { const out = []; return { out, log: (l) => out.push(String(l)), text: () => out.join('\n') }; }

function writeLocalKey(dir, agentId = 'agent-b', wif = MATCH.wif) {
  const d = path.join(dir, 'agents', agentId);
  fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, 'keys.json');
  if (!fs.existsSync(f)) fs.writeFileSync(f, JSON.stringify({ address: 'RLocal1', wif, network: 'verustest' }), { mode: 0o600 });
}

function makeDeps(dir, over = {}) {
  const s = script(...(over.answers || SAY));
  const i = io();
  // The dispatcher's own key, as `j41-dispatcher init` leaves it (no registered identity on it).
  if (!over.noKey) writeLocalKey(dir, 'agent-b', over.wif || MATCH.wif);
  const deps = {
    dir, io: i, ask: s.ask, port: 9843, now: () => Date.parse('2026-12-14T10:00:00Z'),
    brokerProbe: () => ({ ok: true, detail: 'the signing broker answers' }),
    sources: sources(),
    identityExists: async (text) => (text === 'alice' || text === 'alice@' || text === IADDR ? { iAddress: IADDR, name: 'alice@', primaryAddresses: [MATCH.address] } : null),
    procNetTcp: () => null,
    uid: 1000,
    ...over.deps,
  };
  return { deps, io: i, script: s };
}

/** Everything setup leaves, with ids and tokens normalised, so two end states can be compared. */
function snapshot(dir, home) {
  const out = {};
  const walk = (d) => {
    for (const f of fs.readdirSync(d).sort()) {
      const p = path.join(d, f);
      if (fs.statSync(p).isDirectory()) { walk(p); continue; }
      const rel = path.relative(dir, p);
      if (/\.tmp$/.test(f)) { out[`TMP:${rel}`] = 'leftover temp file'; continue; }
      let text = fs.readFileSync(p, 'utf8');
      if (rel === 'harnesses.json') {
        const doc = JSON.parse(text);
        text = JSON.stringify(doc.harnesses.map((h) => ({ name: h.name, aliases: h.aliases, buyerAgent: h.buyerAgent, revoked: !!h.revokedAt })));
      }
      out[rel] = text.replace(/h_[0-9a-f]{16}/g, 'H');
    }
  };
  walk(dir);
  void home;
  return out;
}
const run = (deps) => runGuidedSetup(deps);

class Interrupt extends Error {}
const interruptAfter = (n) => (step) => { if (step === n) throw new Interrupt(`stopped after step ${step}`); };

test('a fresh empty home finishes: all six steps, and the end prints base_url, key, MCP snippet, curl and the key-check mode', async () => {
  const { dir } = newHome();
  const { deps, io: i } = makeDeps(dir);
  const r = await run(deps);
  assert.equal(r.ok, true, i.text());
  assert.equal(r.mode, 'chainvue_cross_check');
  const text = i.text();
  assert.match(text, /Step 1\/6.*ok/);
  assert.match(text, /Step 6\/6.*ok/);
  assert.equal(r.baseUrl, 'http://127.0.0.1:9843/v1/harness/models/brainbox/v1');
  assert.match(r.key, /^j41h_/);
  assert.ok(text.includes(`base_url: ${r.baseUrl}`));
  assert.ok(text.includes(`key:      ${r.key}`));
  // The MCP snippet uses the names the MCP server's gateway tools read.
  const snippet = JSON.parse(text.slice(text.indexOf('{\n  "mcpServers"'), text.indexOf('\n}\n', text.indexOf('{\n  "mcpServers"')) + 2));
  assert.deepEqual(snippet.mcpServers.j41.env, { J41_GATEWAY_URL: 'http://127.0.0.1:9843', J41_HARNESS_TOKEN: r.key });
  // B3: the token is never inside a command (argv is world-readable): the curl line reads it from the environment.
  assert.ok(text.includes(`curl -s -H "Authorization: Bearer $J41_HARNESS_TOKEN" ${r.baseUrl}/models`));
  assert.ok(!text.split('\n').some((l) => /curl/.test(l) && l.includes(r.key)), 'no line with curl carries the token');
  assert.match(text, /export J41_HARNESS_TOKEN=/);
  assert.ok(!text.split('\n').some((l) => /export J41_HARNESS_TOKEN=/.test(l) && l.includes(r.key)), 'the export line does not carry the token either');
  assert.ok(text.includes(`Key-check mode: chainvue_cross_check: ${KEY_CHECK_MODES.chainvue_cross_check}`));
  assert.doesNotMatch(text, /sealed|encrypted/i);
  assert.doesNotMatch(text.replace(/<agent-id>|agent-[a-z0-9]+/g, ''), /\bagents?\b/i, 'a seller is a sovagent');
  // The token is stored only as a hash, and never in the setup state.
  const files = Object.values(snapshot(dir)).join('\n');
  assert.ok(!files.includes(r.key));
  // The buy list is empty; the file holds no secret and is 0600.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'buylists.json'), 'utf8')).lists[JSON.parse(fs.readFileSync(path.join(dir, 'setup-state.json'), 'utf8')).steps.harness.id], []);
  assert.equal(fs.statSync(path.join(dir, 'setup-state.json')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, 'buylists.json')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, 'config.toml')).mode & 0o777, 0o600, 'config.toml can hold provider keys');
});

test('the key is shown once: a second run checks every step, prints no key, and changes nothing', async () => {
  const { dir } = newHome();
  const first = makeDeps(dir);
  const a = await run(first.deps);
  const before = snapshot(dir);
  const second = makeDeps(dir, { answers: [] });
  const b = await run(second.deps);
  assert.equal(b.ok, true);
  assert.equal(b.key, null);
  assert.ok(!second.io.text().includes(a.key));
  assert.match(second.io.text(), /not shown again/);
  assert.deepEqual(snapshot(dir), before);
  assert.deepEqual(second.script.asked, [], 'a finished setup asks nothing');
});

test('Review focus 2: interrupt after each step, resume, and the end state equals a clean run', async () => {
  const clean = newHome();
  assert.equal((await run(makeDeps(clean.dir).deps)).ok, true);
  const want = snapshot(clean.dir);
  for (const n of [1, 2, 3, 4, 5, 6]) {
    const h = newHome();
    const first = makeDeps(h.dir, { deps: { afterStep: interruptAfter(n) } });
    await assert.rejects(run(first.deps), Interrupt, `interrupted after step ${n}`);
    const mid = snapshot(h.dir);
    assert.ok(!Object.keys(mid).some((k) => k.startsWith('TMP:')), `no temp file left after step ${n}`);
    for (const f of Object.values(mid)) { if (f.startsWith('{')) JSON.parse(f); }
    const second = makeDeps(h.dir, { answers: n <= 4 ? ['1'] : [] });
    const r = await run(second.deps);
    assert.equal(r.ok, true, `resume after step ${n}: ${second.io.text()}`);
    assert.deepEqual(snapshot(h.dir), want, `end state after an interruption at step ${n}`);
    if (n >= 6) assert.equal(r.key, null, 'a token lost to an interruption is never rotated away by a later run');
  }
});

test('an interruption inside a write leaves the old file or none, never a partial one (atomic write)', () => {
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'aw-'));
  const file = path.join(dir, 'x.json');
  writeAtomic(file, '{"a":1}');
  assert.throws(() => writeAtomic(file, '{"a":2', { rename: () => { throw new Error('killed'); } }), /killed/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
  assert.deepEqual(fs.readdirSync(dir), ['x.json'], 'the temp file is gone');
  const other = path.join(dir, 'new.json');
  assert.throws(() => writeAtomic(other, 'half', { rename: () => { throw new Error('killed'); } }), /killed/);
  assert.equal(fs.existsSync(other), false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

for (const [label, chainvue, mode] of [
  ['chainvue is down', 'down', 'unreachable_fail_closed'],
  ['chainvue disagrees with Junction41', { primaryaddresses: ['RAttacker'] }, 'mismatch_fail_closed'],
]) {
  test(`${label}: setup stops at step 3 with the fix printed, and writes nothing after step 3`, async () => {
    const { dir } = newHome();
    const { deps, io: i } = makeDeps(dir, { deps: { sources: sources({ chainvue }) } });
    const r = await run(deps);
    assert.equal(r.ok, false);
    assert.equal(r.step, 3);
    assert.equal(r.mode, mode);
    assert.match(i.text(), /Step 3\/6.*stop/);
    assert.match(i.text(), /Fix: /);
    assert.ok(r.fix && r.fix.length > 20);
    assert.doesNotMatch(i.text(), /Step 4\/6/);
    assert.equal(fs.existsSync(path.join(dir, 'buylists.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'harnesses.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'config.toml')), false);
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'setup-state.json'), 'utf8'));
    assert.deepEqual(Object.keys(st.steps).sort(), ['identity'], 'only steps 1 and 2 are recorded');
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
  });
}

test('chainvue back up: setup resumes from step 3 and ends as a clean run does', async () => {
  const clean = newHome();
  await run(makeDeps(clean.dir).deps);
  const h = newHome();
  const down = makeDeps(h.dir, { deps: { sources: sources({ chainvue: 'down' }) } });
  assert.equal((await run(down.deps)).ok, false);
  const up = makeDeps(h.dir, { answers: ['1'] });
  assert.equal((await run(up.deps)).ok, true);
  assert.deepEqual(snapshot(h.dir), snapshot(clean.dir));
});

test('the isolation step is shown with what a same-user harness can read; "same user" records the choice and the warning', async () => {
  const { dir } = newHome();
  const { deps, io: i } = makeDeps(dir, { answers: ['alice', '3'] });
  const r = await run(deps);
  assert.equal(r.ok, true);
  const text = i.text();
  assert.match(text, /separate user/);
  assert.match(text, /container/);
  assert.ok(text.includes(SAME_USER_WARNING));
  assert.match(text, /control token/);
  const st = JSON.parse(fs.readFileSync(path.join(dir, 'setup-state.json'), 'utf8'));
  assert.equal(st.steps.isolation.choice, 'same-user');
  assert.equal(st.steps.isolation.warning, SAME_USER_WARNING);
  assert.match(text, /Isolation: same user\./);
  // doctor warns on it, naming the fix
  const checks = await setupChecks(deps);
  const iso = checks.find((c) => c.id === 'setup.isolation');
  assert.equal(iso.status, 'warn');
  assert.match(iso.detail, /same user/);
  assert.ok(iso.fix);
});

test('an unanswered isolation prompt stops at step 5 with the fix, and nothing after it is written', async () => {
  const { dir } = newHome();
  const { deps, io: i } = makeDeps(dir, { answers: ['alice', ''] });
  const r = await run(deps);
  assert.equal(r.ok, false);
  assert.equal(r.step, 5);
  assert.match(i.text(), /Fix: /);
  assert.equal(fs.existsSync(path.join(dir, 'harnesses.json')), false);
});

test('a missing broker stops setup at step 2 and doctor names it', async () => {
  const { dir } = newHome();
  const bad = { brokerProbe: () => ({ ok: false, detail: 'the signing broker is not available: Cannot find module' }) };
  const { deps, io: i } = makeDeps(dir, { deps: bad });
  const r = await run(deps);
  assert.equal(r.ok, false);
  assert.equal(r.step, 2);
  assert.match(i.text(), /signing broker missing/);
  const good = makeDeps(dir, { answers: ['1'] });
  assert.equal((await run(good.deps)).ok, true);

  const report = await runDoctor({
    homedir: path.dirname(path.dirname(dir)), platform: 'linux', env: {}, execSync: () => { throw new Error('no docker'); },
    fetchOk: true, fetchDateHeader: new Date().toUTCString(), feeTankRows: [], llm: { provider: 'groq', configured: true },
    setup: { ...good.deps, ...bad },
  });
  const c = report.checks.find((x) => x.id === 'setup.keys');
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /signing broker missing/);
  assert.match(c.detail, /Fix: /);
  assert.ok(formatDoctorTable(report).includes('signing broker missing'));
  assert.equal(report.ok, false);
  // J41_SIGNING_BROKER=0 is a missing broker too (the default probe)
  const prev = process.env.J41_SIGNING_BROKER;
  process.env.J41_SIGNING_BROKER = '0';
  try {
    const { brokerProbe, ...rest } = good.deps;
    void brokerProbe;
    const k = (await setupChecks(rest)).find((x) => x.id === 'setup.keys');
    assert.equal(k.status, 'fail');
    assert.match(k.detail, /J41_SIGNING_BROKER=0/);
    delete process.env.J41_SIGNING_BROKER;
    const on = (await setupChecks(rest)).find((x) => x.id === 'setup.keys');
    assert.deepEqual([on.status, /the signing broker answers, and our own signing code is here$/.test(on.detail)], ['pass', true], on.detail);
  } finally {
    if (prev === undefined) delete process.env.J41_SIGNING_BROKER; else process.env.J41_SIGNING_BROKER = prev;
  }
});

test('doctor runs one line per guided step, each with its fix, and passes on a complete setup', async () => {
  const { dir, home } = newHome();
  const { deps } = makeDeps(dir);
  await run(deps);
  const report = await runDoctor({
    homedir: home, platform: 'linux', env: {}, execSync: () => { throw new Error('no docker'); },
    fetchOk: true, fetchDateHeader: new Date().toUTCString(), feeTankRows: [], llm: { provider: 'groq', configured: true }, setup: deps,
  });
  const lines = report.checks.filter((c) => c.id.startsWith('setup.'));
  assert.deepEqual(lines.map((c) => c.id), ['setup.identity', 'setup.keys', 'setup.chain-source', 'setup.ceilings', 'setup.isolation', 'setup.harness', 'setup.harness-user']);
  for (const id of ['setup.identity', 'setup.keys', 'setup.chain-source', 'setup.ceilings', 'setup.isolation', 'setup.harness']) {
    assert.equal(lines.find((c) => c.id === id).status, 'pass', id);
  }
  // the chain source goes down after setup: doctor says so, with the fix
  const down = await setupChecks({ ...deps, sources: sources({ chainvue: 'down' }) });
  const cs = down.find((c) => c.id === 'setup.chain-source');
  assert.equal(cs.status, 'fail');
  assert.match(cs.fix, /chain source/);
  // A doctor with no setup at all names the missing guided setup on each step
  const fresh = newHome();
  assert.deepEqual(await setupChecks({ dir: fresh.dir }), [], 'no setup state and no harness: no rows');

});

test('doctor warns when a connection to the gateway runs as the dispatcher\'s user, and says it cannot tell otherwise', async () => {
  const { dir } = newHome();
  const { deps } = makeDeps(dir, { answers: ['alice', '1'] });
  await run(deps);
  const row = (remPortHex, st, uid) => `   0: 0100007F:C350 0100007F:${remPortHex} ${st} 00000000:00000000 00:00000000 00000000  ${uid}        0 12345 1 0000000000000000 100 0 0 10 0`;
  const head = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
  const port = (9843).toString(16).toUpperCase();
  const harnessUser = async (text, uid = 1000) => (await setupChecks({ ...deps, procNetTcp: () => text, uid })).find((c) => c.id === 'setup.harness-user');
  let c = await harnessUser(`${head}\n${row(port, '01', 1000)}`);
  assert.equal(c.status, 'warn');
  assert.match(c.detail, /runs as your user \(uid 1000\)/);
  c = await harnessUser(`${head}\n${row(port, '01', 1234)}`);
  assert.equal(c.status, 'pass');
  assert.match(c.detail, /uid 1234, not your user/);
  c = await harnessUser(`${head}\n${row(port, '06', 1000)}\n${row('1F90', '01', 1000)}`);
  assert.equal(c.status, 'warn');
  assert.match(c.detail, /no harness is connected/);
  c = await harnessUser(null);
  assert.equal(c.status, 'warn');
  assert.match(c.detail, /cannot tell/);
});

test('the printed base_url and key work against a test gateway', async () => {
  const { buyerWorld } = require('./helpers/buyer-world');
  const { SELLER } = require('./helpers/seller-world');
  const { createFrontDoor } = require('../src/harness-frontdoor');
  const { startControlApi } = require('../src/control-api');
  const { _resetDispatcherRateLimit } = require('../src/spend-policy');
  const T0 = new Date(2026, 11, 14, 10, 0, 0).getTime();
  const MODEL = 'Llama-3.1 70B';
  _resetDispatcherRateLimit();
  const { dir } = newHome();
  const { deps } = makeDeps(dir, { answers: ['alice', '1'] });
  const r = await run(deps);
  assert.equal(r.ok, true);

  const t = await buyerWorld();
  const svc = { ...(await t.client.getService('svc-model-1')), verusId: SELLER, models: [MODEL] };
  t.client.getService = async (id) => (id === svc.id ? svc : null);
  // The gateway runs over the same directory setup wrote: the harness and its token are setup's.
  const fd = createFrontDoor({ dir, agentIds: () => ['agent-b'], makeEngine: () => t.engine, publicClient: t.client, sellerRuntimes: () => new Map(), emit: () => {}, now: () => T0, log: () => {} });
  fd.start();
  const push = t.bus.push.bind(t.bus);
  t.bus.push = (e) => { const n = push(e); fd.onEvent(e.type, e.data); return n; };
  const api = startControlApi({}, {}, { port: 0, routes: fd.routes, harnessByToken: fd.registry.byToken });
  await new Promise((res) => api.server.once('listening', res));
  const port = api.server.address().port;
  try {
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'setup-state.json'), 'utf8'));
    const hid = st.steps.harness.id;
    fd.buylists.put(hid, [{ effect: 'allow', kind: 'model', seller: 'any', listing: 'any', modes: ['metered_term'], maxTotal: '10', dailyCap: '50' }]);
    const sub = await fd.approvals.submit(hid, { kind: 'model', seller: SELLER, listingId: 'svc-model-1', mode: 'metered_term', term: 30, budget: '10', alias: 'brainbox', deposit: '5' });
    assert.equal(sub.state, 'in_progress', JSON.stringify(sub));
    assert.equal(await t.engine.whenDone(fd.approvals.get(sub.requestId).localId), 'active');
    // The printed base_url, with the printed port swapped for the test gateway's, and the printed key.
    const url = new URL(`${r.baseUrl}/models`.replace('127.0.0.1:9843', `127.0.0.1:${port}`));
    const get = (key) => new Promise((resolve, reject) => {
      http.get({ host: url.hostname, port: url.port, path: url.pathname, headers: { Authorization: `Bearer ${key}` } }, (rs) => {
        let s = ''; rs.setEncoding('utf8'); rs.on('data', (c) => { s += c; }); rs.on('end', () => resolve({ status: rs.statusCode, body: s }));
      }).on('error', reject);
    });
    const ok = await get(r.key);
    assert.equal(ok.status, 200, ok.body);
    assert.deepEqual(JSON.parse(ok.body).data.map((m) => m.id), [MODEL]);
    assert.equal((await get('j41h_' + '0'.repeat(64))).status, 401);
  } finally {
    fd.stop(); t.engine.stop(); api.server.closeAllConnections?.(); await new Promise((res) => api.server.close(res));
  }
});

// ---- the CLI switch: no arguments is the guided flow; arguments are today's command --------------------------------

function cli(args, home) {
  return spawnSync(process.execPath, [path.join(SRC, 'cli.js'), ...args], {
    env: { ...process.env, HOME: home, J41_API_URL: 'http://127.0.0.1:9' }, input: '', encoding: 'utf8', timeout: 60000,
  });
}

test('`setup` with no arguments runs the guided flow; with arguments it is today\'s command', () => {
  const home = fs.mkdtempSync(path.join(TEST_HOME, 'cli-'));
  const none = cli(['setup'], home);
  assert.match(none.stdout, /guided setup \(6 steps\)/, none.stdout + none.stderr);
  assert.notEqual(none.status, 0, 'EOF on the first prompt exits non-zero');
  assert.match(none.stdout, /Stopped at step 1/);

  const home2 = fs.mkdtempSync(path.join(TEST_HOME, 'cli-'));
  const withArgs = cli(['setup', 'agent-x', 'bob', '--template', 'no-such-template'], home2);
  assert.equal(withArgs.status, 1);
  assert.match(withArgs.stderr, /Template "no-such-template" not found/);
  assert.doesNotMatch(withArgs.stdout, /guided setup/);
  assert.equal(fs.existsSync(path.join(home2, '.j41', 'dispatcher', 'setup-state.json')), false);

  const one = cli(['setup', 'agent-x'], fs.mkdtempSync(path.join(TEST_HOME, 'cli-')));
  assert.notEqual(one.status, 0);
  assert.match(one.stderr, /missing required argument 'identity-name'/);
  assert.doesNotMatch(one.stdout, /guided setup/);
});

const registryOf = (dir) => require('../src/harness-registry').createHarnessRegistry({ dir });

test('a harness named brainbox that setup did not create keeps its token: setup adopts it and never rotates', async () => {
  const { dir } = newHome();
  const old = await registryOf(dir).addHarness({ name: 'brainbox', aliases: ['mine'] });
  const { deps, io: i } = makeDeps(dir, { answers: ['alice', '1'] });
  const r = await run(deps);
  assert.equal(r.ok, true, i.text());
  assert.equal(r.key, null);
  assert.ok(registryOf(dir).byToken(old.token), 'the old token still authenticates');
  assert.match(i.text(), /already existed; setup keeps its token/);
  assert.match(i.text(), /harness rotate/);
  assert.equal(r.baseUrl, 'http://127.0.0.1:9843/v1/harness/models/mine/v1');
  const st = JSON.parse(fs.readFileSync(path.join(dir, 'setup-state.json'), 'utf8'));
  assert.equal(st.steps.harness.createdBySetup, false);
});

test('a crash after the key was printed, then a resume, does not rotate: the first key still works', async () => {
  const { dir } = newHome();
  const first = makeDeps(dir);
  const real = first.io.log;
  first.io.log = (l) => { real(l); if (String(l).startsWith('Key-check mode')) throw new Interrupt('crash after the printout'); };
  await assert.rejects(run(first.deps), Interrupt);
  const key = /key:      (j41h_[0-9a-f]+)/.exec(first.io.text())[1];
  const st = JSON.parse(fs.readFileSync(path.join(dir, 'setup-state.json'), 'utf8'));
  assert.equal(st.steps.harness.tokenShown, true, 'saved before it was printed');
  assert.equal(st.steps.harness.createdBySetup, true);
  const second = makeDeps(dir, { answers: [] });
  const r = await run(second.deps);
  assert.equal(r.ok, true);
  assert.equal(r.key, null);
  assert.ok(registryOf(dir).byToken(key), 'the first key still authenticates');
});

test('no chain source configured: setup completes, prints the mode, and names the setting that is read to enable it', async () => {
  const { dir } = newHome();
  const { deps } = makeDeps(dir, { deps: { sources: sources({ chainvue: 'unconfigured' }) } });
  const r = await run(deps);
  assert.equal(r.ok, true);
  const row = (await setupChecks(deps)).find((c) => c.id === 'setup.chain-source');
  assert.equal(row.status, 'warn');
  assert.match(row.fix, /\[chain\] rpc_url/);
  assert.match(row.fix, /J41_CHAIN_RPC_URL/);
  assert.doesNotMatch(row.fix + row.detail, /in this build|J41_CHAINVUE|\[chainvue\]|nothing else is wrong/i);
  // the setting it names is the one the dispatcher reads
  const { resolveChainRpc } = require('../src/chain-rpc');
  assert.equal(resolveChainRpc({ platform: { network: 'verus' }, chain: { rpc_url: 'https://node.example' } }).state, 'configured');
});

test('a harness connection owned by root warns; a malformed uid is ignored, not a pass', async () => {
  const { dir } = newHome();
  const { deps } = makeDeps(dir, { answers: ['alice', '1'] });
  await run(deps);
  const port = (9843).toString(16).toUpperCase();
  const head = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
  const row = (uid) => `   0: 0100007F:C350 0100007F:${port} 01 00000000:00000000 00:00000000 00000000  ${uid}        0 12345 1 0000000000000000 100 0 0 10 0`;
  const check = async (text) => (await setupChecks({ ...deps, procNetTcp: () => text, uid: 1000 })).find((c) => c.id === 'setup.harness-user');
  let c = await check(`${head}\n${row(0)}`);
  assert.equal(c.status, 'warn');
  assert.match(c.detail, /runs as root \(uid 0\)/);
  c = await check(`${head}\n${row('x1')}`);
  assert.equal(c.status, 'warn');
  assert.match(c.detail, /no harness is connected/);
  c = await check(`${head}\n${row('-5')}`);
  assert.equal(c.status, 'warn');
});

test('input closed (EOF) on a prompt stops at that step with the resume message', async () => {
  const { dir } = newHome();
  const eof = async () => { throw Object.assign(new Error('input closed'), { code: 'INPUT_CLOSED' }); };
  const { deps, io: i } = makeDeps(dir, { deps: { ask: eof } });
  const r = await run(deps);
  assert.equal(r.ok, false);
  assert.equal(r.step, 1);
  assert.match(i.text(), /Stopped at step 1 .*Run `j41-dispatcher setup` again to resume/);
});

test('no chain source configured: steps 4-6 still run, the end names the mode and what it means', async () => {
  const { dir } = newHome();
  const { deps, io: i } = makeDeps(dir, { deps: { sources: sources({ chainvue: 'unconfigured' }) } });
  const r = await run(deps);
  assert.equal(r.ok, true, i.text());
  assert.equal(r.mode, 'not_configured_fail_closed');
  assert.match(i.text(), /Step 6\/6.*ok/);
  assert.match(i.text(), /Key-check mode: not_configured_fail_closed: .*contracts are refused until \[chain\] rpc_url names a Verus node; nothing else needs fixing/);
  assert.ok(r.key);
  const st = JSON.parse(fs.readFileSync(path.join(dir, 'setup-state.json'), 'utf8'));
  assert.equal(st.steps.chainsource.mode, 'not_configured_fail_closed');
});

test('step 1 takes an existing VerusID, checks it, records it, and spawns nothing', async () => {
  const cp = require('node:child_process');
  const calls = [];
  const saved = {};
  for (const k of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    saved[k] = cp[k];
    cp[k] = (...a) => { calls.push(k); return saved[k](...a); };
  }
  try {
    const { dir } = newHome();
    const { deps, io: i } = makeDeps(dir, { answers: [IADDR, '1'] });
    const r = await run(deps);
    assert.equal(r.ok, true, i.text());
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'setup-state.json'), 'utf8'));
    assert.equal(st.steps.identity.iAddress, IADDR);
    assert.equal(st.steps.identity.name, 'alice@');
    assert.deepEqual(calls, [], 'no child process');
  } finally {
    for (const k of Object.keys(saved)) cp[k] = saved[k];
  }
});

for (const [label, answers] of [['an unknown VerusID', ['nobody', '1']], ['no VerusID at all', ['', '1']]]) {
  test(`${label}: setup stops at step 1 with the fix (get one in Verus Mobile), and writes nothing`, async () => {
    const { dir } = newHome();
    const { deps, io: i } = makeDeps(dir, { answers });
    const r = await run(deps);
    assert.equal(r.ok, false);
    assert.equal(r.step, 1);
    assert.match(r.fix, /Verus Mobile/);
    assert.match(r.fix, /j41-dispatcher setup/);
    assert.doesNotMatch(r.fix, /https?:/);
    assert.doesNotMatch(i.text(), /Step 2\/6/);
    assert.equal(fs.existsSync(path.join(dir, 'harnesses.json')), false);
  });
}

test('no key on this machine: setup stops at step 2 and says how to make one', async () => {
  const { dir } = newHome();
  const { deps, io: i } = makeDeps(dir, { noKey: true });
  const r = await run(deps);
  assert.equal(r.ok, false);
  assert.equal(r.step, 2);
  assert.match(r.fix, /j41-dispatcher init/);
  assert.match(i.text(), /Fix: /);
});

test('doctor is unchanged for an owner who never ran guided setup and has no harness', async () => {
  const { home, dir } = newHome();
  fs.mkdirSync(dir, { recursive: true });
  const base = { homedir: home, platform: 'linux', env: {}, execSync: () => { throw new Error('no docker'); }, now: () => Date.parse('2026-12-14T10:00:00Z'), fetchOk: true, fetchDateHeader: new Date('2026-12-14T10:00:00Z').toUTCString(), feeTankRows: [], llm: { provider: 'groq', configured: true } };
  const { deps } = makeDeps(dir);
  const before = await runDoctor(base);
  const after = await runDoctor({ ...base, setup: deps });
  assert.deepEqual(after.checks, before.checks);
  assert.equal(after.nextCommand, before.nextCommand);
  assert.equal(after.ok, before.ok);
  assert.equal(formatDoctorTable(after), formatDoctorTable(before));
});

test('doctor after a stopped setup: rows for the steps not done are warnings with a nextCommand, and the exit is not failed by them', async () => {
  const { dir, home } = newHome();
  const { deps } = makeDeps(dir, { deps: { sources: sources({ chainvue: 'down' }) } });
  assert.equal((await run(deps)).ok, false);
  const base = { homedir: home, platform: 'linux', env: {}, execSync: () => { throw new Error('no docker'); }, now: () => Date.parse('2026-12-14T10:00:00Z'), fetchOk: true, fetchDateHeader: new Date('2026-12-14T10:00:00Z').toUTCString(), feeTankRows: [], llm: { provider: 'groq', configured: true } };
  const report = await runDoctor({ ...base, setup: deps });
  const rows = report.checks.filter((c) => c.id.startsWith('setup.'));
  assert.ok(rows.length >= 6);
  assert.ok(!rows.some((c) => c.status === 'fail'), JSON.stringify(rows.map((c) => [c.id, c.status])));
  for (const c of rows) if (c.status !== 'pass') assert.ok(c.nextCommand, `${c.id} nextCommand`);
});

test('setup keeps a refund_limits.max_sends_per_hour the owner configured; doctor reports the configured value', async () => {
  const { dir } = newHome();
  require('../src/config-loader').saveDispatcherConfig({ refund_limits: { max_sends_per_hour: 50 } });
  const { deps, io: i } = makeDeps(dir);
  const r = await run(deps);
  assert.equal(r.ok, true, i.text());
  assert.equal(require('../src/config-loader').loadDispatcherConfig().refund_limits.max_sends_per_hour, 50);
  const row = (await setupChecks(deps)).find((c) => c.id === 'setup.ceilings');
  assert.match(row.detail, /at most 50 sends an hour/);
  // and with none configured, the starting value is 5
  const other = newHome();
  const b = makeDeps(other.dir);
  assert.equal((await run(b.deps)).ok, true);
  assert.equal(require('../src/config-loader').loadDispatcherConfig().refund_limits.max_sends_per_hour, 5);
});

test('the harness-user line does not accuse: it says a connection runs as your user and what it can read if it is a harness', async () => {
  const { dir } = newHome();
  const { deps } = makeDeps(dir);
  await run(deps);
  const port = (9843).toString(16).toUpperCase();
  const head = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
  const text = `${head}\n   0: 0100007F:C350 0100007F:${port} 01 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0`;
  const c = (await setupChecks({ ...deps, procNetTcp: () => text, uid: 1000 })).find((x) => x.id === 'setup.harness-user');
  assert.match(c.detail, /runs as your user \(uid 1000\)/);
  assert.match(c.detail, /if it is a harness \(not your own dashboard or j41-dispatcher command\)/);
});

test('a key slot that belongs to another identity: step 2 fails closed with the fix, printing only R-addresses', async () => {
  const { dir } = newHome();
  const { deps, io: i } = makeDeps(dir, { wif: OTHER.wif });
  const r = await run(deps);
  assert.equal(r.ok, false);
  assert.equal(r.step, 2);
  assert.match(r.detail, new RegExp(`this machine's key \\(${OTHER.address}\\) is not a primary key of alice@`));
  assert.match(r.fix, /Verus Mobile, add this machine's R-address as a primary address of alice@/);
  assert.match(r.fix, /or run j41-dispatcher setup again with the VerusID this machine's key belongs to/);
  assert.doesNotMatch(i.text(), /Step 3\/6/);
  assert.ok(!i.text().includes(OTHER.wif));
  assert.ok(!fs.readFileSync(path.join(dir, 'setup-state.json'), 'utf8').includes(OTHER.wif));
});

test('a slot whose derived R-address is a primary key passes; the key itself is never printed or saved', async () => {
  const { dir } = newHome();
  writeLocalKey(dir, 'agent-a', OTHER.wif); // an unrelated slot sorts first and is skipped, never used as a fallback
  const { deps, io: i } = makeDeps(dir);
  const r = await run(deps);
  assert.equal(r.ok, true, i.text());
  const st = JSON.parse(fs.readFileSync(path.join(dir, 'setup-state.json'), 'utf8'));
  assert.equal(st.steps.identity.agentId, 'agent-b');
  assert.deepEqual(st.steps.identity.primaryAddresses, [MATCH.address]);
  assert.ok(!showsAKey(i.text()), 'never printed');
  assert.ok(!showsAKey(fs.readFileSync(path.join(dir, 'setup-state.json'), 'utf8')), 'never saved by setup');
  const row = (await setupChecks(deps)).find((c) => c.id === 'setup.keys');
  assert.equal(row.status, 'pass');
  assert.ok(!showsAKey(row.detail));
});

test('doctor\'s keys row runs the same primary-key check', async () => {
  const { dir } = newHome();
  const { deps } = makeDeps(dir);
  await run(deps);
  fs.writeFileSync(path.join(dir, 'agents', 'agent-b', 'keys.json'), JSON.stringify({ address: 'RLocal1', wif: OTHER.wif, network: 'verustest' }));
  const row = (await setupChecks(deps)).find((c) => c.id === 'setup.keys');
  assert.equal(row.status, 'fail');
  assert.match(row.detail, /not a primary key of alice@/);
});

test('a state recorded without primary addresses (an earlier build): the step 1 lookup runs again, and step 2 does not pass without it', async () => {
  const { dir } = newHome();
  const { deps } = makeDeps(dir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'setup-state.json'), JSON.stringify({ v: 1, steps: { identity: { name: 'alice@', iAddress: IADDR, agentId: 'agent-b' } } }));
  const row = (await setupChecks(deps)).find((c) => c.id === 'setup.keys');
  assert.equal(row.status, 'fail');
  const looked = [];
  const again = makeDeps(dir, { answers: ['1'], deps: { identityExists: async (t) => { looked.push(t); return { iAddress: IADDR, name: 'alice@', primaryAddresses: [MATCH.address] }; } } });
  const r = await run(again.deps);
  assert.equal(r.ok, true, again.io.text());
  assert.deepEqual(looked, [IADDR], 'looked up by the recorded i-address, without asking');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'setup-state.json'), 'utf8')).steps.identity.primaryAddresses, [MATCH.address]);
});

test('a slot with no key uses its stored address; a key that will not derive never falls back to it', async () => {
  const a = newHome();
  const keyless = makeDeps(a.dir, { noKey: true });
  fs.mkdirSync(path.join(a.dir, 'agents', 'agent-k'), { recursive: true });
  fs.writeFileSync(path.join(a.dir, 'agents', 'agent-k', 'keys.json'), JSON.stringify({ address: MATCH.address, network: 'verustest' }));
  assert.equal((await run(keyless.deps)).ok, true, keyless.io.text());
  const b = newHome();
  const broken = makeDeps(b.dir, { noKey: true });
  fs.mkdirSync(path.join(b.dir, 'agents', 'agent-k'), { recursive: true });
  fs.writeFileSync(path.join(b.dir, 'agents', 'agent-k', 'keys.json'), JSON.stringify({ address: MATCH.address, wif: `${MATCH.wif.slice(0, -1)}${MATCH.wif.endsWith('1') ? '2' : '1'}`, network: 'verustest' }));
  const r = await run(broken.deps);
  assert.equal(r.ok, false);
  assert.equal(r.step, 2);
});

test('B6: an encrypted key pool passes step 2 on the stored address and says it was not derived', async () => {
  const { dir } = newHome();
  const { deps, io: i } = makeDeps(dir, { noKey: true });
  fs.mkdirSync(path.join(dir, 'agents', 'agent-e'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents', 'agent-e', 'keys.json'), JSON.stringify({ v: 2, address: MATCH.address, network: 'verustest', encrypted: { iv: 'x', ct: 'y', tag: 'z' } }));
  const r = await run(deps);
  assert.equal(r.ok, true, i.text());
  const c = (await setupChecks(deps)).find((x) => x.step === 2);
  assert.equal(c.status, 'pass');
  assert.match(c.detail, /the stored address for an encrypted key matches a primary address \(not derived: the key is encrypted\)/);
});

// ── Side task CS: the chain source is a Verus node over JSON-RPC ([chain] rpc_url) ──────────────────────────────

const kcMod = require('../src/access-contract-keycheck');
const RPC_USER = 'setup-rpcuser-55';
const RPC_PASS = 'setup-SECRET-pw-0a9';
const TESTNET_INFO = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', blocks: 100 };
const MAINNET_INFO = { name: 'VRSC', testnet: false, chainid: 'i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV', blocks: 4365802 };

/** A fake Verus node holding the owner's identity as identityState() describes it (entry at 50, tip 100). */
function fakeNodeFetch({ info = TESTNET_INFO, down = false, primaries = [MATCH.address] } = {}) {
  return async (url, init) => {
    if (down) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const b = JSON.parse(init.body);
    const ok = (result) => new Response(JSON.stringify({ result, id: b.id }));
    if (b.method === 'getinfo') return ok(info);
    if (b.method === 'getblockcount') return ok(100);
    if (b.method === 'getidentity') {
      return ok({ blockheight: 50, status: 'active', identity: { identityaddress: IADDR, primaryaddresses: primaries, minimumsignatures: 1, revocationauthority: IADDR, recoveryauthority: IADDR, flags: 0 } });
    }
    return new Response(JSON.stringify({ error: { code: -32601, message: 'Method not found' } }));
  };
}
/** The sources the CLI builds: Junction41 (fake) and the chain source made from [chain] settings. */
function rpcSources(chain, { network = 'verustest', fetchImpl = fakeNodeFetch() } = {}) {
  const j41Src = { async getHeight() { return 100; }, async getIdentityAt() { return identityState(); } };
  return async () => ({
    j41: j41Src, client: null, network,
    chainvue: kcMod.chainSourceFromConfig({ platform: { network }, chain: { rpc_url: '', rpc_user: '', rpc_password: '', ...chain } }, { fetchImpl }),
  });
}

test('chain source: a testnet node that agrees passes step 3, and setup prints the source and URL it checked', async () => {
  const { dir } = newHome();
  const { deps, io: i } = makeDeps(dir, { deps: { sources: rpcSources({}) } });
  const r = await run(deps);
  assert.equal(r.ok, true, i.text());
  assert.equal(r.mode, 'chainvue_cross_check');
  assert.match(i.text(), /Step 3\/6 Chain-source check: ok .*https:\/\/api\.verustest\.net.*VRSCTEST/);
  const row = (await setupChecks(deps)).find((c) => c.id === 'setup.chain-source');
  assert.equal(row.status, 'pass');
  assert.match(row.detail, /Verus node JSON-RPC at https:\/\/api\.verustest\.net/);
});

test('chain source: a node on another chain stops setup at step 3, naming both chains and the URL', async () => {
  const { dir } = newHome();
  const { deps, io: i } = makeDeps(dir, { deps: { sources: rpcSources({ rpc_url: 'https://api.verus.services/testnet' }, { fetchImpl: fakeNodeFetch({ info: MAINNET_INFO }) }) } });
  const r = await run(deps);
  assert.equal(r.ok, false);
  assert.equal(r.step, 3);
  assert.equal(r.mode, 'wrong_chain_fail_closed');
  assert.match(i.text(), /Step 3\/6.*stop.*another chain/);
  assert.match(i.text(), /https:\/\/api\.verus\.services\/…/, 'the path is masked');
  assert.match(i.text(), /VRSC\b.*VRSCTEST|VRSCTEST.*VRSC\b/);
  assert.match(r.fix, /\[chain\] rpc_url/);
  assert.equal(fs.existsSync(path.join(dir, 'buylists.json')), false, 'nothing after step 3 is written');
});

test('chain source: a node that disagrees with Junction41 stops setup (mismatch)', async () => {
  const { dir } = newHome();
  const { deps } = makeDeps(dir, { deps: { sources: rpcSources({}, { fetchImpl: fakeNodeFetch({ primaries: ['RAttacker'] }) }) } });
  const r = await run(deps);
  assert.equal(r.ok, false);
  assert.equal(r.mode, 'mismatch_fail_closed');
});

test('chain source: an http URL off loopback is refused, and setup stops saying why', async () => {
  const { dir } = newHome();
  const { deps, io: i } = makeDeps(dir, { deps: { sources: rpcSources({ rpc_url: 'http://10.0.0.5:18843' }) } });
  const r = await run(deps);
  assert.equal(r.ok, false);
  assert.equal(r.step, 3);
  assert.equal(r.mode, 'unreachable_fail_closed');
  assert.match(i.text(), /plain http to a host that is not loopback/);
  assert.match(r.fix, /https/);
});

test('chain source: unreachable stops setup with the reason, and the fix names the settings', async () => {
  const { dir } = newHome();
  const { deps, io: i } = makeDeps(dir, { deps: { sources: rpcSources({ rpc_url: 'http://127.0.0.1:18843' }, { fetchImpl: fakeNodeFetch({ down: true }) }) } });
  const r = await run(deps);
  assert.equal(r.ok, false);
  assert.equal(r.mode, 'unreachable_fail_closed');
  assert.match(i.text(), /ECONNREFUSED/);
  assert.match(i.text(), /http:\/\/127\.0\.0\.1:18843/);
  assert.match(r.fix, /\[chain\] rpc_url/);
});

test('chain source: mainnet with no rpc_url is not configured (fail closed), and setup says what to set', async () => {
  const { dir } = newHome();
  const { deps, io: i } = makeDeps(dir, { deps: { sources: rpcSources({}, { network: 'verus' }) } });
  const r = await run(deps);
  assert.equal(r.ok, true, i.text());
  assert.equal(r.mode, 'not_configured_fail_closed');
  assert.match(i.text(), /mainnet has no default chain source/);
});

test('chain source: the rpc user and password never appear in setup output, doctor rows or setup state', async () => {
  for (const [label, fetchImpl] of [['agrees', fakeNodeFetch()], ['down', fakeNodeFetch({ down: true })], ['wrong chain', fakeNodeFetch({ info: MAINNET_INFO })]]) {
    const { dir } = newHome();
    const src = rpcSources({ rpc_url: 'http://127.0.0.1:18843', rpc_user: RPC_USER, rpc_password: RPC_PASS }, { fetchImpl });
    const { deps, io: i } = makeDeps(dir, { deps: { sources: src } });
    await run(deps);
    const rows = JSON.stringify(await setupChecks(deps));
    const state = fs.readFileSync(path.join(dir, 'setup-state.json'), 'utf8');
    for (const text of [i.text(), rows, state]) {
      assert.ok(!text.includes(RPC_PASS), `${label}: password leaked`);
      assert.ok(!text.includes(RPC_USER), `${label}: user leaked`);
    }
    assert.match(i.text(), /http:\/\/127\.0\.0\.1:18843/, label);
  }
});

test('chain source: a hostile node\'s getinfo cannot put control characters into setup output', async () => {
  const { dir } = newHome();
  const info = { ...TESTNET_INFO, name: 'VRSC\u001b[2J', testnet: '\u001b]0;pwned\u0007' };
  const { deps, io: i } = makeDeps(dir, { deps: { sources: rpcSources({}, { fetchImpl: fakeNodeFetch({ info }) }) } });
  const r = await run(deps);
  assert.equal(r.mode, 'wrong_chain_fail_closed');
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(i.text()), JSON.stringify(i.text()));
  const rows = await setupChecks(deps);
  assert.ok(!/[\u0000-\u001f\u007f]/.test(rows.find((c) => c.id === 'setup.chain-source').detail));
});
