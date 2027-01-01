'use strict';
/**
 * Junction41 hears which version this dispatcher is, because an older one can't answer orders for datasets, and what
 * Junction41 says about that reaches whoever runs it.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-client-version-'));
process.env.HOME = HOME; // before anything of src/ is loaded
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const { APP } = require('../src/app-id');
const { createNotices } = require('../src/seller-notices');

const ROOT = path.join(__dirname, '..');

test('every client says that it is the dispatcher, and which version', () => {
  assert.deepEqual(APP, { name: 'dispatcher', version: require('../package.json').version });
  const files = [...fs.readdirSync(path.join(ROOT, 'src'), { recursive: true }).filter((name) => name.endsWith('.js')).map((name) => `src/${name}`), 'scripts/pay-jobs.js'];
  let found = 0;
  for (const file of files) {
    // It runs in the job's container, which has no package.json of ours. What it asks for doesn't count for this.
    if (file === 'src/job-agent.js') continue;
    for (const [, options] of fs.readFileSync(path.join(ROOT, file), 'utf8').matchAll(/new J41(?:Agent|Client)\(([\s\S]{0,30})/g)) {
      found += 1;
      assert.match(options, /^\{\s*app: APP,/, `${file}: ${options}`);
    }
  }
  // The sessions are made in one place (src/signer/session.js), whose own test says so.
  assert.ok(found > 10, String(found));
});

/** What the client of this SDK sends about itself with a request. */
async function headerBy(t, sdk) {
  const heads = [];
  const server = http.createServer((req, res) => {
    heads.push(req.headers);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"data":[]}');
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const { J41Client } = require(sdk);
  await new J41Client({ app: APP, apiUrl: `http://127.0.0.1:${server.address().port}` }).getMyJobs({ role: 'seller' });
  return heads[0]['x-j41-client'];
}

test('the version is in what is sent, and nothing else about this computer', async (t) => {
  assert.match(await headerBy(t, '@junction41/sovagent-sdk/dist/index.js'), new RegExp(`^sovagent-sdk/\\d+\\.\\d+\\.\\d+ dispatcher/${APP.version.replaceAll('.', '\\.')}$`));
});

const SDK_SPEC = require('../package.json').dependencies['@junction41/sovagent-sdk'];
test('the SDK as it is packed in vendor/ sends it too: what is installed here may be another build', { skip: !SDK_SPEC.startsWith('file:') && 'the SDK is from npm' }, async (t) => {
  const [, file, version] = /^file:(vendor\/junction41-sovagent-sdk-(\d+\.\d+\.\d+)-.*\.tgz)$/.exec(SDK_SPEC);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sdk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('tar', ['xzf', path.join(ROOT, file), '-C', dir]);
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules')); // what isn't packed with it
  assert.equal(await headerBy(t, path.join(dir, 'package', 'dist', 'index.js')), `sovagent-sdk/${version} dispatcher/${APP.version}`);
  // And it is the one that is installed.
  for (const name of ['version.js', 'agent.js', path.join('client', 'index.js'), path.join('tx', 'payment.js')]) {
    assert.equal(fs.readFileSync(path.join(ROOT, 'node_modules/@junction41/sovagent-sdk/dist', name), 'utf8'), fs.readFileSync(path.join(dir, 'package', 'dist', name), 'utf8'), `run the install again: ${name}`);
  }
});

test('what Junction41 says about the seller\'s side is shown once, and again when it changes', () => {
  const lines = [];
  const notices = createNotices({ log: (line) => lines.push(line), version: '2.38.0' });
  const [a, b] = [{ id: 'agent-1' }, { id: 'agent-2' }];
  const old = { code: 'DISPATCHER_TOO_OLD', version: '2.38.0', needs: '2.39.0', message: 'Your dispatcher is version 2.38.0.' };
  const unknown = { code: 'DISPATCHER_VERSION_UNKNOWN', version: null, needs: '2.39.0', message: 'Which version is it?\u001b[31m' };
  for (let i = 0; i < 3; i++) for (const agent of [a, b]) notices.heard(agent, { notices: [old] });
  assert.deepEqual(lines.splice(0), ['[Junction41] agent-1: Your dispatcher is version 2.38.0.']);
  notices.heard(a, { notices: [unknown] });
  assert.equal(lines.length, 1);
  assert.match(lines.splice(0)[0], /^\[Junction41\] agent-1: Which version is it\?/);
  // As long as it is true for one of them it isn't said again; once it was over for all of them it is.
  notices.heard(a, { notices: [old] });
  assert.deepEqual(lines, []);
  for (const agent of [a, b]) notices.heard(agent, {});
  notices.heard(b, { notices: [old] });
  assert.deepEqual(lines.splice(0), ['[Junction41] agent-2: Your dispatcher is version 2.38.0.']);
  // An answer that isn't one says nothing, and a very long one isn't kept.
  for (const meta of [undefined, null, 'x', { notices: 'x' }, { notices: [null, {}, { message: 5 }, { message: '' }] }]) notices.heard(a, meta);
  assert.deepEqual(lines, []);
  notices.heard(a, { notices: Array(500).fill(0).map((_, i) => ({ message: `${i} ${'x'.repeat(5000)}` })) });
  assert.equal(lines.length, 5);
  for (const line of lines) assert.ok(line.length < 700 && !line.includes('\u001b'));
});

test('what is about the seller and not about the program is said for each of them, also in the same words, and nobody has to know its code', () => {
  const lines = [];
  const notices = createNotices({ log: (line) => lines.push(line) });
  const [a, b] = [{ id: 'agent-1' }, { id: 'agent-2' }];
  const late = (message) => ({ notices: [{ code: 'COMPLAINTS_UNANSWERED', version: null, needs: null, message }] });
  const ONE = 'The time to answer a complaint has been over since 27 December. You find it with: j41-dispatcher attention';
  const TWO = 'The time to answer 2 complaints is over, for the oldest since 27 December. You find them with: j41-dispatcher attention';
  for (let i = 0; i < 3; i++) for (const agent of [a, b]) notices.heard(agent, late(ONE));
  assert.deepEqual(lines.splice(0), [`[Junction41] agent-1: ${ONE}`, `[Junction41] agent-2: ${ONE}`]);
  notices.heard(b, late(TWO));
  assert.deepEqual(lines.splice(0), [`[Junction41] agent-2: ${TWO}`], 'one more is news');
  notices.heard(b, {});
  notices.heard(a, late(ONE));
  assert.deepEqual(lines, []);
  notices.heard(b, late(ONE));
  assert.deepEqual(lines.splice(0), [`[Junction41] agent-2: ${ONE}`], 'it was over for this one');
  notices.heard(a, { notices: [{ code: 'MADE_UP_LATER', message: 'Something else.' }] });
  assert.deepEqual(lines, ['[Junction41] agent-1: Something else.']);
});

test('that nobody can order from one is kept with its time for `attention`; and who has the version already that is asked for isn\'t told to update', () => {
  const lines = [];
  let at = 1000;
  const notices = createNotices({ log: (line) => lines.push(line), version: '3.2.0', now: () => at });
  const [a, b] = [{ id: 'agent-1' }, { id: 'agent-2' }];
  const say = (code, needs = null) => ({ notices: [{ code: 'MADE_UP', message: 'Something else.' }, { code, needs, message: `${code} ${needs}` }] });
  assert.equal(notices.ordersSince('agent-1'), null);
  for (const code of ['DISPATCHER_TOO_OLD', 'DISPATCHER_VERSION_UNKNOWN', 'ORDERS_NOT_TAKEN', 'SEALED_KEY_MISSING']) {
    notices.heard(a, say(code));
    assert.deepEqual([notices.ordersSince('agent-1'), notices.ordersSince('agent-2')], [1000, null], code);
    at += 5;
  }
  notices.heard(b, say('COMPLAINTS_UNANSWERED'));
  assert.equal(notices.ordersSince('agent-2'), null);
  notices.heard(a, {});
  assert.equal(notices.ordersSince('agent-1'), null, 'over');

  lines.length = 0;
  for (const [needs, isSaid] of [['3.2.0', false], ['3.1.9', false], ['2.40.0', false], ['3.2.1', true], ['3.10.0', true], ['4.0.0', true], ['soon', true]]) {
    notices.heard(b, { notices: [{ code: 'DISPATCHER_TOO_OLD', needs, message: `Update to ${needs}.` }] });
    assert.deepEqual(lines.splice(0), isSaid ? [`[Junction41] agent-2: Update to ${needs}.`] : [], needs);
    assert.equal(notices.ordersSince('agent-2'), at, 'Junction41 refuses its orders all the same');
  }
});

test('complaints about a sovagent that is hosted here: the host reads that only its owner can give money back', () => {
  const lines = [];
  const notices = createNotices({ log: (line) => lines.push(line), isGuest: ({ id }) => id === 'letters' });
  const message = 'The time to answer a complaint has been over since 27 December. It stays open until you answer it.';
  for (const id of ['agent-1', 'letters']) notices.heard({ id }, { notices: [{ code: 'COMPLAINTS_UNANSWERED', needs: null, message }] });
  notices.heard({ id: 'letters' }, { notices: [{ code: 'COMPLAINTS_UNANSWERED', needs: null, message }, { code: 'constructor', message: 'Something else.' }] });
  assert.deepEqual(lines, [
    `[Junction41] agent-1: ${message}`, `[Junction41] letters: ${message} Only its owner can give money back, and sees this at Junction41.`, '[Junction41] letters: Something else.',
  ]);
});

test('the poll shows it', async () => {
  const { pollForJobs } = require('../src/cli.js');
  const client = { getMyJobs: async ({ status }) => ({ data: [], meta: status ? {} : { notices: [{ code: 'DISPATCHER_TOO_OLD', message: 'Update your dispatcher.' }] } }) };
  const agent = { id: 'agent-1', identity: 'a@', iAddress: 'iA' };
  const state = {
    agents: [agent], available: [agent], reactivationQueue: [], active: new Map(), seen: new Map(), queue: [], pendingPayment: new Map(), agentSessions: new Map(), retries: new Map(),
    _lastSentStatus: new Map(), _testAgentSession: { client }, startupComplete: false,
  };
  const said = [];
  const { log, error, warn } = console;
  Object.assign(console, { log: (line) => said.push(String(line)), error: (line) => said.push(`ERROR ${line}`), warn: () => {} });
  try {
    await pollForJobs(state);
    await pollForJobs(state);
  } finally { Object.assign(console, { log, error, warn }); }
  assert.deepEqual(said.filter((line) => line.includes('[Junction41]')), ['[Junction41] agent-1: Update your dispatcher.'], said.join('\n'));
  // One that this computer runs for somebody else.
  const dir = path.join(HOME, '.j41', 'dispatcher', 'agents', 'letters');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ guest: { owner: 'iPgkwWCcvvDurubJAgDfcBVfji9K6Q45id', agreement: '00000000-0000-4000-8000-000000000001' } }));
  client.getMyJobs = async ({ status }) => ({ data: [], meta: status ? {} : { notices: [{ code: 'COMPLAINTS_UNANSWERED', needs: null, message: 'A complaint waits.' }] } });
  state.agents = [agent, { ...agent, id: 'letters' }];
  said.length = 0;
  Object.assign(console, { log: (line) => said.push(String(line)), error: () => {}, warn: () => {} });
  try { await pollForJobs(state); } finally { Object.assign(console, { log, error, warn }); }
  assert.deepEqual(said.filter((line) => line.includes('[Junction41]')), ['[Junction41] agent-1: A complaint waits.', '[Junction41] letters: A complaint waits. Only its owner can give money back, and sees this at Junction41.'], said.join('\n'));
});

test('once Junction41 says with the poll that nobody can order from one, the owner\'s list has it, with what this dispatcher itself knows of it', async () => {
  const { pollForJobs, listRoutesOf } = require('../src/cli.js');
  const dir = path.join(HOME, '.j41', 'dispatcher', 'agents', 'pics');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ identity: 'pics@', iAddress: 'iPgkwWCcvvDurubJAgDfcBVfji9K6Q45id', address: 'RPics', network: 'verustest' }));
  let notices = [];
  const client = { getMyJobs: async ({ status }) => ({ data: [], meta: status ? {} : { notices } }), getDispute: async () => null };
  const agent = { id: 'pics', identity: 'pics@', iAddress: 'iPgkwWCcvvDurubJAgDfcBVfji9K6Q45id' };
  const is = { code: 'MODEL_AWAY', why: 'It doesn\'t answer', todo: 'Look at it: j41-dispatcher doctor', text: 'Nobody can order its model from pics now. It doesn\'t answer. Look at it: j41-dispatcher doctor' };
  const state = {
    agents: [agent], available: [agent], reactivationQueue: [], active: new Map(), seen: new Map(), queue: [], pendingPayment: new Map(), agentSessions: new Map(), retries: new Map(),
    _lastSentStatus: new Map(), _testAgentSession: { client }, startupComplete: false,
    canTake: { freshen: async () => {}, words: () => [], notNow: () => [], whyNotNow: (id) => (id === 'pics' ? [is] : []) },
  };
  const list = async () => {
    const { handler } = listRoutesOf(state, { door: null }).find(({ path: at }) => at === '/v1/owner/attention');
    return (await handler({ url: new URL('http://x/') })).body.data.items.filter((i) => i.about === 'orders');
  };
  const { log, error, warn } = console;
  Object.assign(console, { log: () => {}, error: () => {}, warn: () => {} });
  try {
    await pollForJobs(state);
    assert.deepEqual(await list(), []);
    notices = [{ code: 'ORDERS_NOT_TAKEN', needs: null, message: 'Nobody can order.' }];
    await pollForJobs(state);
    const [{ agentId, text, do: next, since }, ...others] = await list();
    assert.deepEqual([others, agentId, text, next], [[], 'pics', is.text, 'j41-dispatcher doctor']);
    assert.ok(Date.parse(since) <= Date.now());
  } finally { Object.assign(console, { log, error, warn }); }
});
