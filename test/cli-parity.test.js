'use strict';
/**
 * Stage 1E Task 2: every /v1/owner/* route the control server mounts has a CLI command that calls it.
 *
 * The test reads two tables and compares them: the route table the control server really mounts (the front door's
 * routes plus control-api's own, through startControlApi), and the CLI's call sites (every
 * controlCall/controlStream('METHOD', path) in the command modules under src/, with `${...}` holes read as :param).
 * A new owner route without a command fails here.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-parity-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { createFrontDoor } = require('../src/harness-frontdoor');
const { startControlApi } = require('../src/control-api');

const SRC = path.join(__dirname, '..', 'src');

/** Not owner actions (ledger ruling): the dashboard's sign-in and sign-out. The CLI holds the bearer token itself. */
const EXCLUDED = [
  { method: 'POST', path: '/v1/owner/session', reason: 'the web dashboard\'s sign-in; the CLI holds the bearer token' },
  { method: 'DELETE', path: '/v1/owner/session', reason: 'the web dashboard\'s sign-out; the CLI holds the bearer token' },
];

/**
 * The harness and buy-list commands act on the same files the routes do (harnesses.json, buylists), so they work with
 * the dispatcher stopped and call no route. Each is a twin: the test checks its command and action still exist.
 */
const TWINS = [
  { method: 'GET', path: '/v1/owner/harnesses', command: 'harness', action: 'list', file: 'harness-registry.js' },
  { method: 'POST', path: '/v1/owner/harnesses', command: 'harness', action: 'add', file: 'harness-registry.js' },
  { method: 'POST', path: '/v1/owner/harnesses/:id/rotate', command: 'harness', action: 'rotate', file: 'harness-registry.js' },
  { method: 'DELETE', path: '/v1/owner/harnesses/:id', command: 'harness', action: 'revoke', file: 'harness-registry.js' },
  { method: 'GET', path: '/v1/owner/harnesses/:id/buylist', command: 'buylist', action: 'show', file: 'harness-buylist.js' },
  { method: 'PUT', path: '/v1/owner/harnesses/:id/buylist', command: 'buylist', action: 'add', file: 'harness-buylist.js' },
];

const canon = (p) => p.replace(/\$\{[^}]*\}/g, ':p').replace(/:[A-Za-z_]+/g, ':p');

/** Every literal controlCall/controlStream site in the CLI's command modules (not the TUI, the web page or the client itself). */
function cliCallSites() {
  const skip = new Set(['dashboard.js', 'dashboard-session.js', 'control-client.js']);
  const out = [];
  for (const f of fs.readdirSync(SRC).filter((n) => n.endsWith('.js') && !skip.has(n))) {
    const text = fs.readFileSync(path.join(SRC, f), 'utf8');
    for (const m of text.matchAll(/control(?:Call|Stream)\(\s*'(GET|POST|PUT|DELETE)'\s*,\s*([`'])([^`']*)\2/g)) {
      out.push({ method: m[1], path: canon(m[3]), file: f });
    }
  }
  return out;
}

/** The owner routes no command reaches. */
function missingCommands(routes, sites, { excluded = EXCLUDED, twins = TWINS } = {}) {
  return routes
    .filter((r) => r.path.startsWith('/v1/owner/'))
    .filter((r) => !excluded.some((x) => x.method === r.method && x.path === r.path))
    .filter((r) => !twins.some((x) => x.method === r.method && x.path === r.path))
    .filter((r) => !sites.some((s) => s.method === r.method && s.path === canon(r.path)))
    .map((r) => `${r.method} ${r.path}`);
}

async function mountedRoutes() {
  const fd = createFrontDoor({
    dir: fs.mkdtempSync(path.join(TEST_HOME, 'fd-')),
    agentIds: () => [],
    makeEngine: () => null,
    publicClient: {},
    sellerRuntimes: () => new Map(),
    emit: () => {},
    log: () => {},
  });
  const api = startControlApi({}, {}, { port: 0, routes: fd.routes, harnessByToken: fd.registry.byToken });
  await new Promise((res) => api.server.once('listening', res));
  const routes = api.routes.slice();
  await new Promise((res) => api.server.close(res));
  return routes;
}

test('the mounted route table holds the owner routes this test is about', async () => {
  const routes = await mountedRoutes();
  const owner = routes.filter((r) => r.path.startsWith('/v1/owner/'));
  assert.ok(owner.length >= 20, `expected the whole owner table, saw ${owner.length}`);
  assert.ok(owner.some((r) => r.method === 'GET' && r.path === '/v1/owner/events'));
  assert.ok(owner.some((r) => r.method === 'POST' && r.path === '/v1/owner/contracts/:id/topup'));
});

test('every /v1/owner/* route has a CLI command that calls it', async () => {
  const routes = await mountedRoutes();
  assert.deepEqual(missingCommands(routes, cliCallSites()), []);
});

test('the exclusions are exactly the session routes, each with its reason', () => {
  assert.deepEqual(EXCLUDED.map((x) => `${x.method} ${x.path}`).sort(), ['DELETE /v1/owner/session', 'POST /v1/owner/session']);
  for (const x of EXCLUDED) assert.ok(x.reason.length > 10);
});

test('each twin names a harness or buylist command and action that exist', () => {
  const cli = fs.readFileSync(path.join(SRC, 'cli.js'), 'utf8');
  for (const t of TWINS) {
    assert.match(cli, new RegExp(`\\.command\\('${t.command} \\[action\\]`), `${t.command} command`);
    assert.match(fs.readFileSync(path.join(SRC, t.file), 'utf8'), new RegExp(`case '${t.action}':`), `${t.command} ${t.action}`);
  }
});

test('the parity check bites: an owner route no command calls is reported', async () => {
  const routes = [...(await mountedRoutes()), { method: 'POST', path: '/v1/owner/synthetic/:id/frob' }, { method: 'GET', path: '/v1/owner/synthetic-read' }];
  assert.deepEqual(missingCommands(routes, cliCallSites()), ['POST /v1/owner/synthetic/:id/frob', 'GET /v1/owner/synthetic-read']);
});

test('the parity check bites on a removed command: no call site for a real route', async () => {
  const routes = await mountedRoutes();
  const sites = cliCallSites().filter((s) => !(s.method === 'POST' && s.path === '/v1/owner/contracts/:p/end'));
  assert.deepEqual(missingCommands(routes, sites), ['POST /v1/owner/contracts/:id/end']);
});
