'use strict';
/**
 * Which way of signing runs, in the words of the door (src/signer), and on mainnet that it is experimental: in `status`, `doctor`,
 * the first lines of `start` and the dashboard's first screen. The real programs, each on both networks; /health stays as it was.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runStart } = require('./helpers/dispatcher-harness');
const { withoutComments } = require('./helpers/without-comments');
const { buildHealthDocument } = require('../src/control');
const g = require('./helpers/signing-goldens');

const SRC = path.join(__dirname, '..', 'src');
const LINE = { verustest: 'Signing: light', verus: 'Signing: light (experimental: our own code, not yet reviewed by anybody outside)' };
const NETWORKS = Object.keys(LINE);

/** The real program with `args`, or `script` in a process of its own, in an empty home on `network`. No Docker, no outside host. */
function program(t, network, { args, script }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mode-line-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.toml'), `[platform]\napi_url = "http://127.0.0.1:1"\nnetwork = "${network}"\n`);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ runtime: 'local' }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('J41_') && k !== 'NODE_ENV'));
  const run = spawnSync(process.execPath, script ? ['-e', script] : [path.join(SRC, 'cli.js'), ...args], {
    encoding: 'utf8', timeout: 90_000, env: { ...env, HOME: home, DOCKER_HOST: 'tcp://127.0.0.1:1', J41_ALLOW_INSECURE: '1', J41_SIGNING_MODE: 'light' },
  });
  return { ...run, all: run.stdout + run.stderr };
}

/** The line once, as it is written, and the word nowhere else. */
function says(text, network, where) {
  const lines = text.split('\n').filter((line) => line.includes('Signing: '));
  assert.equal(lines.length, 1, `${where} on ${network}: ${text}`);
  assert.ok(lines[0].endsWith(LINE[network]), `${where} on ${network}: ${lines[0]}`);
  assert.equal((text.match(/experimental/gi) || []).length, network === 'verus' ? 1 : 0, `${where} on ${network}`);
}

/** The real dashboard: its first screen, and then what is chosen there, one after the other. */
const dashboard = (...choices) => `(async () => {
  const { default: inquirer } = await import(${JSON.stringify(require.resolve('inquirer'))});
  const left = ${JSON.stringify([...choices, 'quit'])};
  inquirer.prompt = async ([q]) => ({ [q.name]: q.name === 'choice' ? left.shift() : '' });
  Object.defineProperty(process.stdin, 'isTTY', { value: true });
  await require(${JSON.stringify(path.join(SRC, 'dashboard.js'))}).main();
})()`;

/** A real start with one sovagent (test/helpers/dispatcher-harness.js). */
async function started(t, network) {
  const r = await runStart({
    agents: [{ id: 'agent-1', identity: 'golden.agentplatform@', iAddress: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg', address: g.GOLDEN_ADDRESS, wif: g.goldenWif(), chainStatus: 'active', platformStatus: 'active' }],
    env: { J41_NETWORK: network, J41_SIGNING_BROKER: '1', J41_PLATFORM_SIGNER: 'RXLEBrEA5eDgJBRgU3hLiMmCbmoTU8Wb2M' },
  });
  t.after(() => r.teardown());
  assert.deepEqual([r.startError, r.exits, r.timedOut], [null, [], false], r.output.slice(-20).join('\n'));
  return r;
}

test('mainnet says experimental in status, doctor, start and the dashboard; testnet says it nowhere', async (t) => {
  const exits = {};
  for (const network of NETWORKS) {
    const status = program(t, network, { args: ['status'] });
    assert.equal(status.status, 0, status.stderr);
    says(status.all, network, 'status');

    const doctor = program(t, network, { args: ['doctor'] });
    says(doctor.all, network, 'doctor');
    const json = program(t, network, { args: ['doctor', '--json'] });
    const report = JSON.parse(json.stdout);
    assert.deepEqual(report.checks.filter((c) => c.id === 'signing').map((c) => [c.status, c.detail, c.nextCommand]), [['pass', LINE[network], null]]);
    exits[network] = [doctor.status, json.status, report.ok, report.nextCommand, report.checks.filter((c) => c.status === 'fail').map((c) => c.id)];

    const screen = program(t, network, { script: dashboard() });
    assert.equal(screen.status, 0, screen.stderr);
    says(screen.all, network, 'the dashboard');

    const start = await started(t, network);
    says(start.output.join('\n'), network, 'start');
    assert.ok(start.output.join('\n').indexOf(LINE[network]) < start.output.join('\n').indexOf('Agents: '), 'among the first lines');
  }
  assert.deepEqual(exits.verus, exits.verustest, 'the word is information: doctor finds the same and ends the same');
});

test('the dashboard\'s doctor and its status page have the check too', (t) => {
  for (const network of NETWORKS) {
    const { status, all } = program(t, network, { script: dashboard('doctor', 'status') });
    assert.equal(status, 0, all);
    assert.equal(all.split('\n').filter((line) => /^ {2}Keys +/.test(line) && line.endsWith(` ${LINE[network]}`)).length, 2, all);
  }
});

test('only the door has the words', () => {
  const files = fs.readdirSync(SRC, { recursive: true }).filter((f) => f.endsWith('.js'));
  const has = (word) => files.filter((f) => withoutComments(fs.readFileSync(path.join(SRC, f), 'utf8')).includes(word));
  assert.deepEqual([has('not yet reviewed by anybody'), has('Signing: ')], [['signer/index.js'], ['signer/index.js']]);
});

/** Every field of /health with one sovagent and nothing to do, as version 2.39.0 has them, and what sealed hires and the files of payments added. Its paths are a promise (README, "Health document"). */
const HEALTH = `
status inbox.deadLettered inbox.retrying inbox.ackFailed inbox.pendingWrites uptime
version.dispatcher version.commit version.node version.jobAgentImage
agents.0.id agents.0.identity agents.0.status agents.0.platformStatus agents.0.chainStatus agents.0.currentJob agents.0.lastError agents.0.feeTank
containers heldHires salesWaiting sessionsUnreadable sealedHires nodeWaits
locks.blocked locks.sendHistoryUnserializedWrites.count locks.sendHistoryUnserializedWrites.lastAt
sendRecords.waiting sendRecords.unreadable
active queue available
summary.agents_total summary.agents_busy summary.agents_available summary.containers_total summary.containers_unhealthy
summary.fee_tanks_empty summary.auth_backoff_agents summary.poll_cycles_skipped summary.fee_tank_cycles_skipped
summary.jobs_active summary.jobs_queued summary.jobs_seen summary.hires_held summary.hires_held_paid summary.sales_waiting
summary.sessions_unreadable summary.locks_blocked summary.send_history_unserialized_writes
summary.send_records_waiting summary.send_history_unreadable summary.sealed_hire_troubles
summary.sealed_hires_open summary.sealed_hires_held summary.sealed_hires_held_paid`.trim().split(/\s+/);

const pathsOf = (value, at = []) => (value && typeof value === 'object' && Object.keys(value).length
  ? Object.entries(value).flatMap(([name, inner]) => pathsOf(inner, [...at, name])) : [at.join('.')]);

test('/health is unchanged', async (t) => {
  for (const network of NETWORKS) {
    const doc = buildHealthDocument((await started(t, network)).state, Date.now());
    assert.deepEqual(pathsOf(doc), HEALTH, network);
    assert.doesNotMatch(JSON.stringify(doc), /signing|experimental|wif/i);
  }
});
