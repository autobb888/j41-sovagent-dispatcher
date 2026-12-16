'use strict';
/**
 * Stage 2A Task 8, fix round 1 (M1, M3): the real `hire --json --yes` (no --pay) against a fake Junction41 and a fake
 * seller door, in a child process with a throwaway HOME. When the door refuses the quote (409), asks for a wait past
 * the bound (429, Retry-After 60), or quotes a per-row price Junction41 does not list, the hire stops there: no
 * J41-JOB line is signed, the job message is never fetched and nothing is posted to /v1/jobs. A control run with a
 * good quote shows the same harness sees the signing and the POST when they do happen.
 *
 * The child signs through the SDK as always; test/fixtures/sign-spy.js (NODE_OPTIONS=--require) logs each message.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');
const goldens = require('./fixtures/dataset-terms-goldens-before-sales.json');

const SELLER = 'iGo1denSe11erAAAAAAAAAAAAAAAAAAAA';
const SPY = path.join(__dirname, 'fixtures', 'sign-spy.js');
const CLI = path.join(__dirname, '..', 'src', 'cli.js');

const DATASET = {
  seller: SELLER,
  sellerName: 'orchard.sovdata@',
  datasetId: 'orchard-2026',
  title: 'Orchard 2026',
  description: 'Apples weighed at picking',
  rows: 1200,
  bytes: 50000,
  fields: goldens.records['orchard-2026'].fields,
  pricing: { currency: 'VRSCTEST', amount: '0.0001' },
  contractTerms: null,
  contractTermsHash: null,
  serviceId: 'svc-orchard',
  catalogState: 'verified',
};
const GOOD_QUOTE = { quote: true, dataset: 'orchard-2026', unit: 'row', unitPrice: '0.00010000', currency: 'VRSCTEST', matchCount: 2, units: 2, amount: '0.00020000' };

function listen(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
      handler(req, res, raw);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, hits, url: `http://127.0.0.1:${server.address().port}` })));
}

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

/** The seller's door: every quote gets `answer` ({status, body, headers}). */
const fakeDoor = (answer) => listen((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && u.pathname === `/j41/datasets/${SELLER}/orchard-2026` && u.searchParams.get('quote') === '1') {
    send(res, answer.status, answer.body, answer.headers || {});
    return;
  }
  send(res, 404, { error: 'not found' });
});

const fakeJ41 = (doorUrl, dataset) => listen((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && u.pathname === '/auth/consent/challenge') {
    send(res, 200, { data: { challengeId: 'c1', challengeHash: 'ab'.repeat(32), expiresAt: new Date(Date.now() + 60_000).toISOString() } });
    return;
  }
  if (req.method === 'POST' && u.pathname === '/auth/consent/verify') {
    send(res, 200, { data: { success: true } }, { 'Set-Cookie': 'verus_session=sess1; Path=/' });
    return;
  }
  if (req.method === 'GET' && u.pathname === `/v1/agents/${SELLER}`) {
    send(res, 200, { data: { id: SELLER, name: 'orchard', qualifiedName: 'orchard.sovdata@', kind: 'data', status: 'active', website: doorUrl } });
    return;
  }
  if (req.method === 'GET' && u.pathname === `/v1/datasets/${SELLER}/orchard-2026`) {
    send(res, 200, { data: dataset });
    return;
  }
  if (req.method === 'GET' && u.pathname === '/v1/jobs/message/request') {
    const p = u.searchParams;
    const message = `J41-JOB|Buyer:buyer.agentplatform@|Seller:${p.get('sellerVerusId')}|Amount:${p.get('amount')} ${p.get('currency')}|Ts:${p.get('timestamp')}|DelAttest:yes|Deadline:none`;
    send(res, 200, { data: { message } });
    return;
  }
  if (req.method === 'POST' && u.pathname === '/v1/jobs') {
    send(res, 201, { data: { id: 'job-1', status: 'requested', sellerVerusId: SELLER } });
    return;
  }
  send(res, 404, { error: { code: 'NOT_FOUND', message: req.url } });
});

function homeWithBuyer() {
  const kp = generateKeypair('verustest');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-dataset-hire-'));
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'agent-1');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({
    address: kp.address, pubkey: kp.pubkey, wif: kp.wif, identity: 'buyer.agentplatform@', iAddress: 'iBuyerTest111111111111111111111111',
  }), { mode: 0o600 });
  return home;
}

function runHire(args, { home, apiUrl, signLog }) {
  // NODE_ENV=test makes cli.js a module (no parse): the child runs as the command line does.
  const { NODE_ENV: _testEnv, ...parent } = process.env;
  const env = {
    ...parent, HOME: home, J41_API_URL: apiUrl, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1', SIGN_SPY_LOG: signLog,
    NODE_OPTIONS: `${parent.NODE_OPTIONS ? `${parent.NODE_OPTIONS} ` : ''}--require ${SPY}`,
  };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'hire', 'agent-1', SELLER, ...args, '--json', '--yes'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 45_000);
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

const signedLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

async function hireAgainst(answer, args, dataset = DATASET) {
  const door = await fakeDoor(answer);
  const j41 = await fakeJ41(door.url, dataset);
  const home = homeWithBuyer();
  const signLog = path.join(home, 'signed.log');
  try {
    const r = await runHire(args, { home, apiUrl: j41.url, signLog });
    const t = r.stdout.trim();
    assert.ok(t.startsWith('{'), `one JSON object on stdout, got: ${t.slice(0, 300)}\nstderr=${r.stderr.slice(0, 600)}`);
    return { r, out: JSON.parse(t), j41Hits: j41.hits, doorHits: door.hits, signed: signedLines(signLog) };
  } finally {
    j41.server.close();
    door.server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const HIRE_ARGS = ['--dataset', 'orchard-2026', '--where', 'color:eq:red', '--amount', '0.0002'];

function assertNothingSignedOrPosted(run) {
  assert.equal(run.j41Hits.some((h) => h.method === 'POST' && h.url.startsWith('/v1/jobs')), false, 'no POST /v1/jobs');
  assert.equal(run.j41Hits.some((h) => h.url.startsWith('/v1/jobs/message')), false, 'the job message is never fetched');
  assert.deepEqual(run.signed.filter((m) => m.startsWith('J41-JOB')), [], 'no hire line is signed');
}

test('control: a good quote is signed (J41-JOB with its DataFilter) and posted, so the harness sees both', async () => {
  const run = await hireAgainst({ status: 200, body: GOOD_QUOTE }, HIRE_ARGS);
  assert.equal(run.r.status, 0, run.r.stderr);
  assert.equal(run.out.ok, true, JSON.stringify(run.out));
  const jobLines = run.signed.filter((m) => m.startsWith('J41-JOB'));
  assert.equal(jobLines.length, 1);
  const post = run.j41Hits.find((h) => h.method === 'POST' && h.url === '/v1/jobs');
  assert.ok(post, 'POST /v1/jobs');
  assert.equal(post.body.datasetTerms.v, 2);
  assert.equal(post.body.datasetTerms.dataset, 'orchard-2026');
  assert.match(jobLines[0], new RegExp(`\\|DelAttest:yes\\|DataFilter:${run.out.termsHash}\\|`));
  assert.equal(run.doorHits.length, 1);
});

test('a 409 from the door: no hire line signed, nothing posted', async () => {
  const run = await hireAgainst({ status: 409, body: { error: 'DATASET_CURRENCY_MISMATCH', message: 'This dataset is priced in VRSC.' } }, HIRE_ARGS);
  assert.equal(run.r.status, 1);
  assert.equal(run.out.code, 'DATASET_CURRENCY_MISMATCH');
  assertNothingSignedOrPosted(run);
});

test('a 429 with Retry-After 60: one ask, the wait is said, no hire line signed, nothing posted', async () => {
  const run = await hireAgainst({ status: 429, body: { error: 'DATASET_RATE_LIMITED', message: 'Too many questions.' }, headers: { 'Retry-After': '60' } }, HIRE_ARGS);
  assert.equal(run.r.status, 1);
  assert.equal(run.out.code, 'DATASET_RATE_LIMITED');
  assert.equal(run.out.retryAfter, 60);
  assert.equal(run.doorHits.length, 1, 'a wait past the bound is not taken');
  assertNothingSignedOrPosted(run);
});

test('a per-row price Junction41 does not list: no hire line signed, nothing posted', async () => {
  const run = await hireAgainst({ status: 200, body: { ...GOOD_QUOTE, unitPrice: '0.00020000', amount: '0.00040000' } }, ['--dataset', 'orchard-2026', '--where', 'color:eq:red', '--amount', '0.0004']);
  assert.equal(run.r.status, 1);
  assert.equal(run.out.code, 'DATASET_QUOTE');
  assert.match(run.out.message, /Junction41 lists this dataset at 0\.0001/);
  assertNothingSignedOrPosted(run);
});

test('a dataset priced only as a whole: no price per row to hire at; the seller is not asked, nothing signed or posted', async () => {
  const run = await hireAgainst({ status: 200, body: GOOD_QUOTE }, HIRE_ARGS, { ...DATASET, pricing: null, wholePrice: { currency: 'VRSCTEST', amount: '0.5' } });
  assert.equal(run.r.status, 1);
  assert.equal(run.out.code, 'DATASET_UNIT_PRICE');
  assert.match(run.out.message, /no price per row/);
  assert.equal(run.doorHits.length, 0);
  assertNothingSignedOrPosted(run);
});

test('M3: a filter in --description of a catalog hire is told to use --where and --q (not --color/--kind/--taste)', async () => {
  const run = await hireAgainst({ status: 200, body: GOOD_QUOTE }, [...HIRE_ARGS, '--description', 'apples color=red']);
  assert.equal(run.r.status, 1);
  assert.equal(run.out.code, 'DATASET_TERMS_USE_FLAGS');
  assert.match(run.out.message, /--where field:op:value/);
  assert.match(run.out.message, /--q/);
  assert.doesNotMatch(run.out.message, /--color/);
  assert.equal(run.doorHits.length, 0, 'refused before the quote');
  assertNothingSignedOrPosted(run);
});
