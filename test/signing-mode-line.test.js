'use strict';
/**
 * Who signs, in the words of the door (src/signer), once at each place that says it: `status`, `doctor`, the first lines of `start`, and the dashboard's
 * first screen, its doctor and its status page. The real programs. The node is made up, and the door knows of it only what was looked at. /health stays as it was.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runStart } = require('./helpers/dispatcher-harness');
const { withoutComments } = require('./helpers/without-comments');
const { buildHealthDocument } = require('../src/control');
const settings = require('../src/node/settings');
const g = require('./helpers/signing-goldens');

const SRC = path.join(__dirname, '..', 'src');
const NETWORKS = ['verustest', 'verus'];
const LIGHT = 'Our own code signs, which nobody outside has reviewed. The usual way is a Verus node of your own: j41-dispatcher signing full';
const LINE = { verustest: `Signing: light. ${LIGHT}`, verus: `Signing: light (experimental). ${LIGHT}` };
const FETCH = 'Fetch it: j41-dispatcher signing light. Or let a Verus node of your own sign: j41-dispatcher signing full';
const MORE = ['Encryption is our own code in both ways.', 'Private payments are off with your Verus node.'];
const node = (code, line, is) => ({ mode: 'full', code, line: `Signing: your own Verus node. ${line}`, node: { code, line, isReady: false, isUp: false, isRed: false, isSetUp: true, warnings: [], ...is } });
/** What there is, and what is said then. `row`: how doctor sees it. */
const STATES = {
  light: { mode: 'light', code: 'LIGHT', line: LINE.verustest, row: 'pass' },
  'light, nobody chose it': { mode: 'light', isChosen: false, agents: { writer: null }, code: 'LIGHT', line: LINE.verustest, row: 'pass' },
  'light without its code': { mode: 'light', isFetched: true, code: 'LIGHT_NOT_HERE', line: `Signing: light, but the code for it isn't here. ${FETCH}`, row: 'fail' },
  'light with the code of an older one': { mode: 'light', isFetched: true, older: true, code: 'LIGHT_NOT_HERE', line: `Signing: light, but a newer version of its code is needed. ${FETCH}`, row: 'fail' },
  moving: { mode: 'light', agents: { writer: { state: 'moving', isGiven: true } }, code: 'SIGNING_MOVING', line: 'Signing: light. Moving to your Verus node isn\'t finished: j41-dispatcher signing full goes on with it.', row: 'pass' },
  'the node is ready': { ...node('NODE_READY', 'The node is ready: block 1155210, 8 peers.', { isReady: true, isUp: true }), row: 'pass' },
  'the node waits': { ...node('NODE_SYNCING', 'The node catches up: 1240 blocks are missing. Texts can be signed, money waits.', { isUp: true, warnings: ['Only 9.0 GB are free.'] }), row: 'warn' },
  'the node is away': { ...node('NODE_OFF', 'The node isn\'t running. j41-dispatcher node start', { isRed: true }), row: 'fail' },
};

/** Loaded before the program: the dispatcher's node is one that says what MADE_UP says, once somebody has looked. */
const NODE = `
  if (process.env.MADE_UP) {
    let seen = null;
    const is = JSON.parse(process.env.MADE_UP);
    require(${JSON.stringify(path.join(SRC, 'node', 'index.js'))}).createNode = () => ({
      state: () => seen ?? { code: 'NODE_NOT_LOOKED', line: 'The node hasn\\'t been looked at yet.', isReady: false, isUp: false, isRed: false, warnings: [] },
      look: async () => { seen = is; return is; },
    });
  }`;

/** The real program with `args`, or `script` in a process of its own, in a home of its own. No Docker, no outside host. */
async function program(t, { network = 'verustest', state = { mode: 'light' }, args, script }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mode-line-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.j41', 'dispatcher');
  const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
  put('config.toml', `[platform]\napi_url = "http://127.0.0.1:1"\nnetwork = "${network}"\n${state.isChosen === false ? '' : `[signing]\nmode = "${state.mode}"\n`}`);
  put('config.json', JSON.stringify({ runtime: 'local' }));
  put('node.js', NODE);
  for (const [id, mark] of Object.entries(state.agents ?? {})) {
    put(`agents/${id}/keys.json`, JSON.stringify({ wif: g.goldenWif(), address: g.GOLDEN_ADDRESS }));
    if (mark) put(`agents/${id}/signing.json`, JSON.stringify(mark));
  }
  if (state.older) put('light-signer/0.9.0/index.js', 'old');
  if (state.node) settings.writeNote(path.join(dir, 'verus', network), { isSetUp: true, isWanted: true, version: 'v1.3.0-3' });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('J41_') && k !== 'NODE_ENV'));
  const child = spawn(process.execPath, ['--require', path.join(dir, 'node.js'), ...(script ? ['-e', script] : [path.join(SRC, 'cli.js'), ...args])], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, HOME: home, DOCKER_HOST: 'tcp://127.0.0.1:1', J41_ALLOW_INSECURE: '1', ...(state.isFetched && { J41_LIGHT_FETCHED: '1' }), ...(state.node && { MADE_UP: JSON.stringify(state.node) }) },
  });
  const run = { home, all: '', stdout: '' };
  child.stdout.on('data', (d) => { run.stdout += d; run.all += d; });
  child.stderr.on('data', (d) => { run.all += d; });
  run.status = await new Promise((done) => { child.on('close', done); });
  return run;
}

/** These lines, each `times` times and as they are written, and "Signing: " nowhere else. */
function says(text, wanted, where, times = 1) {
  const lines = text.split('\n');
  assert.equal(lines.filter((l) => l.includes('Signing: ')).length, times, `${where}: ${text}`);
  for (const line of wanted) assert.equal(lines.filter((l) => l.endsWith(line)).length, times, `${where}, "${line}": ${text}`);
}

/** The real dashboard: its first screen, and then what is chosen there, one after the other. `program`: what it starts as the dispatcher. */
const dashboard = (choices = [], start = null) => `(async () => {
  const { default: inquirer } = await import(${JSON.stringify(require.resolve('inquirer'))});
  const left = ${JSON.stringify([...choices, 'quit'])};
  inquirer.prompt = async ([q]) => ({ [q.name]: q.name === 'choice' ? left.shift() : '' });
  Object.defineProperty(process.stdin, 'isTTY', { value: true });
  if (${JSON.stringify(start)}) process.argv[1] = ${JSON.stringify(start)};
  await require(${JSON.stringify(path.join(SRC, 'dashboard.js'))}).main();
})()`;

/** Each of these, some at a time. */
async function each(list, work) {
  const left = [...list];
  await Promise.all(Array.from({ length: 3 }, async () => { while (left.length) await work(left.shift()); }));
}

test('every state is said once at each place, with what it means for doctor', async (t) => {
  await each(Object.entries(STATES), async ([name, state]) => {
    const more = state.mode === 'full' ? MORE : [];
    const status = await program(t, { state, args: ['status'] });
    assert.equal(status.status, 0, status.all);
    says(status.all, [state.line, ...more], `status, ${name}`);
    if (state.node) assert.equal(status.all.split(state.node.line).length, 2, `${name}: the node's line stands in it already`);
    assert.equal(status.all.includes('Only 9.0 GB are free.'), Boolean(state.node?.warnings.length), name);

    const { stdout } = await program(t, { state, args: ['doctor', '--json'] });
    const report = JSON.parse(stdout);
    assert.deepEqual(report.signing, { mode: state.mode, isChosen: state.isChosen !== false, hasLight: !state.isFetched, code: state.code }, name);
    const row = (id) => report.checks.find((c) => c.id === id);
    assert.deepEqual([row('signing').status, row('signing').detail], [state.row, state.line], name);
    assert.equal(row('signing').nextCommand, state.row === 'pass' ? null : `j41-dispatcher ${state.mode === 'full' ? 'node status' : 'signing'}`, name);
    if (state.row === 'fail') assert.deepEqual([report.ok, report.nextCommand], [false, row('signing').nextCommand], `${name}: it can't start`);
    const saves = 'The node\'s folder needs no backup: keys.json has the keys.';
    assert.equal(row('backup').detail.includes(saves), state.mode === 'full', name);
    assert.doesNotMatch(row('backup').detail, /wallet\.dat|light-signer/);
    assert.equal(row('verus-node')?.detail, state.node?.warnings.length ? 'Only 9.0 GB are free.' : undefined, name);

    const screen = await program(t, { state, script: dashboard() });
    assert.equal(screen.status, 0, screen.all);
    says(screen.all, [state.line, ...more], `the dashboard, ${name}`);
  });
});

test('doctor as people read it, and the dashboard\'s doctor and status page', async (t) => {
  await each([STATES.light, STATES['light without its code'], STATES['the node is ready'], STATES['the node is away']], async (state) => {
    const times = state.row === 'fail' ? 2 : 1; // the table, and below it what is wrong
    says((await program(t, { state, args: ['doctor'] })).all, [state.line], 'doctor', times);
    const { status, all } = await program(t, { state, script: dashboard(['doctor', 'status']) });
    assert.equal(status, 0, all);
    assert.equal(all.split('\n').filter((line) => /^ {2}Keys +/.test(line) && line.endsWith(` ${state.line}`)).length, 2, all);
  });
});

test('mainnet calls light experimental, once at each place, and testnet nowhere', async (t) => {
  for (const network of NETWORKS) {
    const isMain = network === 'verus';
    const words = (text) => (text.match(/experimental/gi) || []).length;
    for (const run of [{ args: ['status'] }, { args: ['doctor'] }, { script: dashboard() }]) {
      const { all } = await program(t, { network, ...run });
      says(all, [LINE[network]], network);
      assert.equal(words(all), isMain ? 1 : 0, all);
    }
    if (isMain) says((await program(t, { network, state: STATES['light without its code'], args: ['status'] })).all, [`Signing: light (experimental), but the code for it isn't here. ${FETCH}`], network);
    const start = (await started(t, network)).output.join('\n');
    says(start, [LINE[network]], 'start');
    assert.equal(words(start), isMain ? 1 : 0);
    assert.ok(start.indexOf(LINE[network]) < start.indexOf('Agents: '), 'among the first lines');
  }
});

test('the dashboard\'s "start" that ends because our own code isn\'t here says how to go on, and guesses nothing', async (t) => {
  const start = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mode-start-')), 'start.js');
  t.after(() => fs.rmSync(path.dirname(start), { recursive: true, force: true }));
  fs.writeFileSync(start, 'process.exit(1);');
  const agents = { a: null, b: null };
  const away = await program(t, { state: { ...STATES['light without its code'], agents }, script: dashboard(['start'], start) });
  assert.match(away.all, /❌ Not started\. Say who signs for your 2 sovagents from now on, because our own signing code isn't part of the dispatcher any more:\n +a Verus node of your own, .*j41-dispatcher signing full\n +or our own code as before, .*j41-dispatcher signing light\n +Nothing is lost\. Hires that are open wait until you start again, .*call\n +signing light and start first, and then signing full while it runs\./);
  assert.doesNotMatch(away.all, /exited immediately|passphrase/);
  const other = await program(t, { state: { ...STATES.light, agents }, script: dashboard(['start'], start) });
  assert.match(other.all, /exited immediately/);
  assert.doesNotMatch(other.all, /Not started/);
});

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

test('only the door has the words', () => {
  const files = fs.readdirSync(SRC, { recursive: true }).filter((f) => f.endsWith('.js'));
  const has = (word) => files.filter((f) => withoutComments(fs.readFileSync(path.join(SRC, f), 'utf8')).includes(word));
  assert.deepEqual([has('Signing: '), has('The usual way is a Verus node')], [['signer/index.js'], ['signer/index.js']]);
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
