'use strict';
/**
 * What `hire --json --yes` looks at before it orders data, a model or a computer, against a fake Junction41 in a child process with a throwaway HOME: whether the listing is
 * what Junction41 calls it, by the chain, and whether somebody said yes. Where something is in the way no J41-JOB line is signed and nothing is posted to /v1/jobs. How
 * data is ordered then is in sealed-purchase-order.test.js.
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
const { buildJobRequestMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { loginAnswer } = require('./helpers/signed-login');
const { createPurchaseScene, SELLER: SHOP } = require('./helpers/sealed-purchase-scene');
const { writeAccountSovguard } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { textAdditions } = require('../src/onchain-listing');

const SELLER = 'iGo1denSe11erAAAAAAAAAAAAAAAAAAAA';
const BUYER = 'iBuyerTest111111111111111111111111';
const SPY = path.join(__dirname, 'fixtures', 'sign-spy.js');
const CLI = path.join(__dirname, '..', 'src', 'cli.js');

const DATASET = {
  seller: SELLER, sellerName: 'orchard.sovdata@', datasetId: 'apples', title: 'Orchard apples', description: '', kind: 'rows', rows: 20, bytes: 2000, fields: [{ name: 'color', type: 'string' }],
  pricing: { currency: 'VRSCTEST', amount: '0.0001' }, wholePrice: null, edition: { number: 1, date: '2026-12-20T10:00:00.000Z', sha256: 'ab'.repeat(32), rowsRoot: null },
  serviceId: 'svc-orchard', catalogState: 'verified',
};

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

const TYPES = { agent: 'agent', model: 'api-endpoint', compute: 'gpu-rental', data: 'dataset' };
const onChainAs = (kind) => ({ identityaddress: SELLER, primaryaddresses: ['RKey'], minimumsignatures: 1, flags: 0,
  contentmultimap: textAdditions('agent.services', JSON.stringify(Object.entries(typeof kind === 'string' ? { Orchard: kind } : kind)
    .map(([name, is]) => ({ name, serviceType: TYPES[is], price: 1, currency: 'VRSCTEST' }))), { network: 'verustest', form: 'new' }) });
/** `onChain`: what the seller sells by the chain, where that is something else than Junction41 says: one kind, or { name: kind } of each listing. */
const fakeJ41 = (kind = 'data', onChain = kind) => listen((req, res, raw) => {
  const BUYER_IS = { identityaddress: BUYER, name: 'buyer', contentmultimap: {} };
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
    send(res, 200, { data: { id: SELLER, name: 'orchard', qualifiedName: 'orchard.sovdata@', kind, status: 'active' } });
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
  if (req.method === 'GET' && u.pathname === '/v1/datasets') {
    send(res, 200, { data: [DATASET, { ...DATASET, datasetId: 'default', edition: null }], nextCursor: null, sellerCatalogState: 'verified' });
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

async function hireAgainst(args, { kind, onChain } = {}) {
  const j41 = await fakeJ41(kind, onChain);
  const home = homeWithBuyer();
  const signLog = path.join(home, 'signed.log');
  try {
    const r = await runHire(args, { home, apiUrl: j41.url, signLog });
    const t = r.stdout.trim();
    assert.ok(t.startsWith('{'), `one JSON object on stdout, got: ${t.slice(0, 300)}\nstderr=${r.stderr.slice(0, 600)}`);
    return { r, out: JSON.parse(t), j41Hits: j41.hits, signed: signedLines(signLog) };
  } finally {
    j41.server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const HIRE_ARGS = ['--dataset', 'apples', '--where', 'color:eq:red'];

function assertNothingSignedOrPosted(run) {
  assert.equal(run.j41Hits.some((h) => h.method === 'POST' && h.url.startsWith('/v1/jobs')), false, 'no POST /v1/jobs');
  assert.equal(run.j41Hits.some((h) => h.url.startsWith('/v1/jobs/message')), false, 'the job message is never fetched');
  assert.deepEqual(run.signed.filter((m) => m.startsWith('J41-JOB')), [], 'no hire line is signed');
}

test('the `default` dataset of before: it can only be ordered in the open, so it isn\'t', async () => {
  for (const args of [['--dataset', 'default', '--color', 'red', '--amount', '0.0002'], ['--color', 'red']]) {
    const run = await hireAgainst(args);
    assert.deepEqual([run.r.status, run.out.code, run.out.ordered], [1, 'DATASET_OLD_FORM', false], JSON.stringify(run.out));
    assert.match(run.out.message, /Every order is sealed now, so nothing was ordered/);
    assertNothingSignedOrPosted(run);
  }
});

test('--sovguard on data: nothing signed, nothing posted, and it says why', async () => {
  const run = await hireAgainst([...HIRE_ARGS, '--sovguard']);
  assert.deepEqual([run.r.status, run.out.code], [1, 'SOVGUARD_NOT_HERE']);
  assert.match(run.out.message, /SovGuard can't look into data.*Nothing was ordered/);
  assertNothingSignedOrPosted(run);
});

test('an account that asks for Junction41\'s SovGuard on its VerusID buys no data: the node of this computer says so, and nothing is signed', async (t) => {
  const x = await createPurchaseScene(t);
  x.buyerIs.contentmultimap = { [keyAddress('account.sovguard', 'verustest')]: [writeAccountSovguard('junction41')] };
  const { status, out } = await x.run(['hire', 'one', SHOP, ...HIRE_ARGS]);
  assert.deepEqual([status, out.code], [1, 'ACCOUNT_ASKS_FOR_SOVGUARD'], JSON.stringify(out));
  assert.match(out.message, /can't look into data\. Nothing was ordered\./);
  assert.deepEqual([x.j41.jobs.size, x.files()], [0, []]);
});

test('Junction41 calls work data, a model or a computer: nothing is signed or sent, and the buyer\'s words stay here', async () => {
  for (const [kind, args] of [['data', HIRE_ARGS], ['model', ['--service', 'svc-1', '--amount', '1']], ['compute', ['--service', 'svc-1', '--amount', '1']]]) {
    const run = await hireAgainst([...args, '--description', 'my secret plan'], { kind, onChain: 'agent' });
    assert.deepEqual([run.r.status, run.out.code, run.out.ordered], [1, 'LISTING_KIND_DIFFERS', kind === 'data' ? undefined : false], kind);
    assertNothingSignedOrPosted(run);
    assert.doesNotMatch(JSON.stringify(run.j41Hits), /secret/);
  }
});

test('data of a seller who sells work too is looked at by the name of its listing; under the name of the work nothing is asked', async () => {
  const both = await hireAgainst(HIRE_ARGS, { onChain: { Orchard: 'data', Writer: 'agent' } });
  assert.deepEqual([both.r.status, both.out.code], [1, 'NOT_SEALED'], `what is in the way is the next thing: ${JSON.stringify(both.out)}`);
  assertNothingSignedOrPosted(both);
  const swapped = await hireAgainst(HIRE_ARGS, { onChain: { Orchard: 'agent', Rows: 'data' } });
  assert.equal(swapped.out.code, 'LISTING_KIND_DIFFERS');
  assert.match(swapped.out.message, /shows Orchard as data/);
  assertNothingSignedOrPosted(swapped);
});

const NOBODY = '❌ Nobody answered, so nothing was ordered. Without a terminal, pass --yes.';

test('data that nobody says yes to: exit code 1 and nothing ordered; a no stays a no, and a yes a yes', async (t) => {
  const x = await createPurchaseScene(t);
  const hire = (typed) => x.run(['hire', 'one', SHOP, ...HIRE_ARGS], { typed });
  const none = await hire('');
  assert.deepEqual([none.status, none.stderr.trim().split('\n').at(-1)], [1, NOBODY], none.stdout);
  assert.match(none.stdout, /\(y\/N\)/);
  for (const no of ['n\n', '\n']) {
    const said = await hire(no);
    assert.deepEqual([said.status, /Cancelled\.|Nothing was ordered/.test(said.stdout)], [0, true], said.stdout + said.stderr);
  }
  assert.deepEqual([x.j41.jobs.size, x.files()], [0, []]);
  assert.equal((await hire('y\n')).status, 0);
  assert.equal(x.j41.jobs.size, 1);
});

test('a hire that nobody confirms, for lack of a terminal: exit code 1, nothing ordered, and it names --yes', async () => {
  const home = homeWithBuyer();
  const signLog = path.join(home, 'signed.log');
  const SERVICE_ARGS = ['--service', 'svc-1', '--amount', '1'];
  const kinds = [['model', SERVICE_ARGS], ['model', [...SERVICE_ARGS, '--pay']], ['compute', SERVICE_ARGS]];
  let j41;
  try {
    for (const [kind, args] of kinds) {
      j41 = await fakeJ41(kind);
      const hire = (answer) => runHire(args, { home, apiUrl: j41.url, signLog, answer });
      const none = await hire(null);
      assert.deepEqual([none.status, none.stderr.trim().split('\n').at(-1)], [1, NOBODY], `${kind} ${none.stdout}`);
      assert.match(none.stdout, /\(y\/N\)/, kind);
      // A no stays a no, also one that a program types, and Enter alone.
      for (const no of ['n\n', '\n']) {
        const said = await hire(no);
        assert.deepEqual([said.status, /Cancelled\./.test(said.stdout)], [0, true], `${kind} ${said.stderr}`);
      }
      assert.equal(j41.hits.some((h) => h.url.startsWith('/v1/jobs')), false, kind);
      // And a yes a yes.
      if (!args.includes('--pay')) assert.doesNotMatch((await hire('y\n')).stdout, /Cancelled\./, kind);
      j41.server.close();
    }
  } finally {
    j41.server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
