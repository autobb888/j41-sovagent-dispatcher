'use strict';
/**
 * The hire of a `default` dataset, with the real `hire --json --yes` (no --pay) against a fake Junction41 and a fake
 * seller door, in a child process with a throwaway HOME. When the door refuses the quote (409) or asks for a wait past
 * the bound (429, Retry-After 60), the hire stops there: no J41-JOB line is signed, the job message is never fetched and
 * nothing is posted to /v1/jobs. A control run with a good quote shows what is signed and posted otherwise.
 *
 * The child signs through the SDK as always; test/fixtures/sign-spy.js (NODE_OPTIONS=--require) logs each message.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');
const { buildJobRequestMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { loginAnswer } = require('./helpers/signed-login');
const { writeAccountSovguard } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { textAdditions } = require('../src/onchain-listing');

const SELLER = 'iGo1denSe11erAAAAAAAAAAAAAAAAAAAA';
const BUYER = 'iBuyerTest111111111111111111111111';
const SPY = path.join(__dirname, 'fixtures', 'sign-spy.js');
const CLI = path.join(__dirname, '..', 'src', 'cli.js');

const DATASET = {
  seller: SELLER,
  sellerName: 'orchard.sovdata@',
  datasetId: 'default',
  title: 'Orchard apples',
  pricing: { currency: 'VRSCTEST', amount: '0.0001' },
  serviceId: 'svc-orchard',
  catalogState: 'verified',
};
const GOOD_QUOTE = { quote: true, unit: 'row', unitPrice: '0.00010000', matchCount: 2, units: 2, amount: '0.00020000' };
const RED_HASH = crypto.createHash('sha256').update('{"color":"red","v":1}').digest('hex');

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
  if (req.method === 'GET' && u.pathname === '/j41/datasets/orchard-apples.json' && u.searchParams.get('quote') === '1') {
    send(res, answer.status, answer.body, answer.headers || {});
    return;
  }
  send(res, 404, { error: 'not found' });
});

const TYPES = { agent: 'agent', model: 'api-endpoint', compute: 'gpu-rental', data: 'dataset' };
const onChainAs = (kind) => ({ identityaddress: SELLER, primaryaddresses: ['RKey'], minimumsignatures: 1, flags: 0,
  contentmultimap: textAdditions('agent.services', JSON.stringify(Object.entries(typeof kind === 'string' ? { Orchard: kind } : kind)
    .map(([name, is]) => ({ name, serviceType: TYPES[is], price: 1, currency: 'VRSCTEST' }))), { network: 'verustest', form: 'new' }) });
/** `onChain`: what the seller sells by the chain, where that is something else than Junction41 says: one kind, or { name: kind } of each listing. */
const fakeJ41 = (doorUrl, kind = 'data', onChain = kind, word = null) => listen((req, res, raw) => {
  const BUYER_IS = { identityaddress: BUYER, name: 'buyer', contentmultimap: word ? { [keyAddress('account.sovguard', 'verustest')]: [writeAccountSovguard(word)] } : {} };
  const ON_CHAIN = onChainAs(onChain);
  const u = new URL(req.url, 'http://127.0.0.1');
  // The Verus node that this computer asks.
  if (u.pathname === '/chain') {
    const { id, method, params } = JSON.parse(raw);
    const result = { getinfo: { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' }, getblockcount: 1000,
      getidentity: { status: 'active', blockheight: 900, identity: params?.[0] === BUYER ? BUYER_IS : ON_CHAIN } }[method];
    send(res, 200, { id, result, error: null });
    return;
  }
  if (u.pathname === '/v1/me/identity/raw') { send(res, 200, { data: { identity: { ...BUYER_IS, contentmultimap: {} } } }); return; }
  // The seller doesn't take sealed hires: the chain says so, from both sources.
  if (u.pathname === `/v1/identity/${SELLER}/history`) { send(res, 200, { data: { history: [{ height: 900, identity: ON_CHAIN }] } }); return; }
  if (u.pathname === '/v1/tx/info') { send(res, 200, { data: { blockHeight: 1000, longestChain: 1000, connections: 8 } }); return; }
  const login = loginAnswer(req);
  if (login) { send(res, 200, { data: login }); return; }
  if (req.method === 'POST' && u.pathname === '/auth/consent/verify') {
    send(res, 200, { data: { success: true } }, { 'Set-Cookie': 'verus_session=sess1; Path=/' });
    return;
  }
  if (req.method === 'GET' && u.pathname === `/v1/agents/${SELLER}`) {
    send(res, 200, { data: { id: SELLER, name: 'orchard', qualifiedName: 'orchard.sovdata@', kind, status: 'active', website: doorUrl } });
    return;
  }
  if (req.method === 'GET' && u.pathname === '/v1/services/svc-1') {
    send(res, 200, { data: { id: 'svc-1', name: 'Orchard', serviceType: TYPES[kind], price: 1, currency: 'VRSCTEST' } });
    return;
  }
  if (req.method === 'GET' && u.pathname === '/v1/services/svc-orchard') {
    send(res, 200, { data: { id: 'svc-orchard', name: 'Orchard', serviceType: 'dataset', sovguard: false } });
    return;
  }
  if (req.method === 'GET' && u.pathname === `/v1/datasets/${SELLER}/default`) {
    send(res, 200, { data: DATASET });
    return;
  }
  if (req.method === 'GET' && u.pathname === '/v1/jobs/message/request') {
    const p = u.searchParams;
    send(res, 200, { data: { message: buildJobRequestMessage({ ...Object.fromEntries(p), sovguardEnabled: p.get('sovguardEnabled') !== 'false' }) } }); // as Junction41 reads it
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
    address: kp.address, pubkey: kp.pubkey, wif: kp.wif, identity: 'buyer.agentplatform@', iAddress: BUYER,
  }), { mode: 0o600 });
  return home;
}

function runHire(args, { home, apiUrl, signLog, answer }) {
  // NODE_ENV=test makes cli.js a module (no parse): the child runs as the command line does.
  const { NODE_ENV: _testEnv, ...parent } = process.env;
  const env = {
    ...parent, HOME: home, J41_API_URL: apiUrl, J41_CHAIN_RPC_URL: `${apiUrl}/chain`, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1', SIGN_SPY_LOG: signLog,
    NODE_OPTIONS: `${parent.NODE_OPTIONS ? `${parent.NODE_OPTIONS} ` : ''}--require ${SPY}`,
  };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'hire', 'agent-1', SELLER, ...args, ...(answer === undefined ? ['--json', '--yes'] : [])], { env, stdio: [answer ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    if (answer) child.stdin.end(answer);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 45_000);
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

const signedLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

async function hireAgainst(answer, args, { kind, onChain, word } = {}) {
  const door = await fakeDoor(answer);
  const j41 = await fakeJ41(door.url, kind, onChain, word);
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

const HIRE_ARGS = ['--dataset', 'default', '--color', 'red', '--amount', '0.0002'];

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
  const { signature, timestamp, ...body } = post.body;
  assert.deepEqual(body, { sellerVerusId: SELLER, description: 'Dataset hire', amount: 0.0002, currency: 'VRSCTEST', serviceId: 'svc-orchard', sovguardEnabled: false, datasetTerms: { color: 'red' } });
  assert.equal(typeof signature, 'string');
  assert.equal(jobLines[0], buildJobRequestMessage({ ...body, timestamp, datasetTermsHash: RED_HASH }));
  assert.deepEqual([run.out.code, run.out.datasetId, run.out.termsHash, run.out.amount], ['HIRED', 'default', RED_HASH, 0.0002]);
  assert.deepEqual(run.doorHits.map((h) => h.url), [`/j41/datasets/orchard-apples.json?quote=1&color=red&seller=${SELLER}`]);
});

test('a 409 from the door: no hire line signed, nothing posted', async () => {
  const run = await hireAgainst({ status: 409, body: { error: 'DATASET_CURRENCY_MISMATCH', message: 'This dataset is priced in VRSC.' } }, HIRE_ARGS);
  assert.equal(run.r.status, 1);
  assert.equal(run.out.code, 'DATASET_CURRENCY_MISMATCH');
  assertNothingSignedOrPosted(run);
});

test('--sovguard on data: nothing signed, nothing posted, and it says why', async () => {
  const run = await hireAgainst({ status: 200, body: GOOD_QUOTE }, [...HIRE_ARGS, '--sovguard']);
  assert.deepEqual([run.r.status, run.out.code, run.out.ordered], [1, 'SOVGUARD_NOT_HERE', false]);
  assert.match(run.out.message, /^Data .*listing.*Nothing was ordered/);
  assertNothingSignedOrPosted(run);
});

test('an account that asks for Junction41\'s SovGuard on its VerusID buys no data: the node of this computer says so, and nothing is signed', async () => {
  const run = await hireAgainst({ status: 200, body: GOOD_QUOTE }, HIRE_ARGS, { word: 'junction41' });
  assert.deepEqual([run.r.status, run.out.code, run.out.ordered], [1, 'ACCOUNT_ASKS_FOR_SOVGUARD', false]);
  assert.match(run.out.message, /can't look into data\. Nothing was ordered\./);
  assertNothingSignedOrPosted(run);
});

test('Junction41 calls work data, a model or a computer: nothing is signed or sent, and the buyer\'s words stay here', async () => {
  for (const [kind, args] of [['data', HIRE_ARGS], ['model', ['--service', 'svc-1', '--amount', '1']], ['compute', ['--service', 'svc-1', '--amount', '1']]]) {
    const run = await hireAgainst({ status: 200, body: GOOD_QUOTE }, [...args, '--description', 'my secret plan'], { kind, onChain: 'agent' });
    assert.deepEqual([run.r.status, run.out.code, run.out.ordered, run.doorHits.length], [1, 'LISTING_KIND_DIFFERS', false, 0], kind);
    assertNothingSignedOrPosted(run);
    assert.doesNotMatch(JSON.stringify(run.j41Hits), /secret/);
  }
});

test('data of a seller who sells work too is ordered, by the name of its listing; under the name of the work nothing is', async () => {
  const both = await hireAgainst({ status: 200, body: GOOD_QUOTE }, HIRE_ARGS, { onChain: { Orchard: 'data', Writer: 'agent' } });
  assert.deepEqual([both.r.status, both.out.code], [0, 'HIRED'], JSON.stringify(both.out));
  const swapped = await hireAgainst({ status: 200, body: GOOD_QUOTE }, HIRE_ARGS, { onChain: { Orchard: 'agent', Rows: 'data' } });
  assert.deepEqual([swapped.out.code, swapped.doorHits.length], ['LISTING_KIND_DIFFERS', 0]);
  assert.match(swapped.out.message, /shows Orchard as data/);
  assertNothingSignedOrPosted(swapped);
});

test('a 429 with Retry-After 60: one ask, the wait is said, no hire line signed, nothing posted', async () => {
  const run = await hireAgainst({ status: 429, body: { error: 'DATASET_RATE_LIMITED', message: 'Too many questions.' }, headers: { 'Retry-After': '60' } }, HIRE_ARGS);
  assert.equal(run.r.status, 1);
  assert.equal(run.out.code, 'DATASET_RATE_LIMITED');
  assert.equal(run.out.retryAfter, 60);
  assert.equal(run.doorHits.length, 1, 'a wait past the bound is not taken');
  assertNothingSignedOrPosted(run);
});

test('a filter in --description is told to use the flags', async () => {
  const run = await hireAgainst({ status: 200, body: GOOD_QUOTE }, [...HIRE_ARGS, '--description', 'apples color=red']);
  assert.equal(run.r.status, 1);
  assert.equal(run.out.code, 'DATASET_TERMS_USE_FLAGS');
  assert.equal(run.out.message, 'Put color, kind, taste, and q on --color/--kind/--taste/--q. --description is only a label.');
  assert.equal(run.doorHits.length, 0, 'refused before the quote');
  assertNothingSignedOrPosted(run);
});

test('a hire that nobody confirms, for lack of a terminal: exit code 1, nothing ordered, and it names --yes', async () => {
  const door = await fakeDoor({ status: 200, body: GOOD_QUOTE });
  const home = homeWithBuyer();
  const signLog = path.join(home, 'signed.log');
  const SERVICE_ARGS = ['--service', 'svc-1', '--amount', '1'];
  const kinds = [['data', HIRE_ARGS], ['model', SERVICE_ARGS], ['model', [...SERVICE_ARGS, '--pay']], ['compute', SERVICE_ARGS]];
  let j41;
  try {
    for (const [kind, args] of kinds) {
      j41 = await fakeJ41(door.url, kind);
      const hire = (answer) => runHire(args, { home, apiUrl: j41.url, signLog, answer });
      const none = await hire(null);
      assert.deepEqual([none.status, none.stderr.trim().split('\n').at(-1)], [1, '❌ Nobody answered, so nothing was ordered. Without a terminal, pass --yes.'], `${kind} ${none.stdout}`);
      assert.match(none.stdout, /\(y\/N\)/, kind);
      // A no stays a no, also one that a program types, and Enter alone.
      for (const no of ['n\n', '\n']) {
        const said = await hire(no);
        assert.deepEqual([said.status, /Cancelled\./.test(said.stdout)], [0, true], `${kind} ${said.stderr}`);
      }
      const goesOn = () => j41.hits.some((h) => h.url.startsWith('/v1/jobs'));
      assert.equal(goesOn(), false, kind);
      // And a yes a yes.
      if (!args.includes('--pay')) {
        await hire('y\n');
        assert.equal(goesOn(), true, kind);
      }
      j41.server.close();
    }
  } finally {
    j41.server.close();
    door.server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
