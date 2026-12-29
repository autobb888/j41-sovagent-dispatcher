'use strict';
/**
 * What goes out through an SDK session of this program, from its beginning to the broadcast: real cli.js, real SDK, each in a
 * process of its own, against a stand-in Junction41, with the golden key and fixed inputs. The transactions are stored in
 * test/fixtures/signing-goldens.json (`sessions`), made on 3579aab, before sessions got a key holder.
 */
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const utxolib = require('@bitgo/utxo-lib');
const { VDXF_KEYS } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const g = require('./signing-goldens');
const { scene, idOf, iAddress, JOB } = require('./pay-scene');
const { loginAnswer } = require('./signed-login');

const ME = 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg'; // the identity in identity-output-21-keys.json
const BUYER = iAddress(5);
const OTHERS = 'RPnXXafTDpA1pNLSSjnqBh5ajURQXQ1hm3';
const FEES = utxolib.address.toBase58Check(Buffer.alloc(20, 8), utxolib.networks.verustest.pubKeyHash);
const COINS = [['77'.repeat(32), 900_000_000], ['88'.repeat(32), 300_000_000]];

/** Runs `fn(t)` as a test would, and cleans up after it. */
async function inScene(fn) {
  const later = [];
  try { return await fn({ after: (f) => later.push(f) }); } finally { for (const f of later.reverse()) await f(); }
}

/** `pay` for one job, with `more` as what the stand-in knows; `then` goes on with the scene. Gives what was broadcast. */
const paying = (then = async () => {}) => inScene(async (t) => {
  const w = await scene(t, { coins: COINS, me: { wif: g.goldenWif(), address: g.GOLDEN_ADDRESS }, payTo: OTHERS, feesTo: FEES });
  const paid = (r) => { if (!r.out.ok) throw new Error(JSON.stringify(r.out)); };
  await then({ ...w, paid });
  return [...new Set(w.s.broadcasts)];
});

const scenes = {
  'a hire payment': () => paying(async ({ run, paid }) => paid(await run(['pay', 'agent-1', JOB]))),
  // The second one takes the largest coin that is there, unless it has to spend the first one's.
  'a hire payment, and one in its place': () => paying(async ({ s, run, paid }) => {
    s.coins = [COINS[1]];
    await run(['pay', 'agent-1', JOB], { kill: true });
    Object.assign(s, { coins: COINS, onBroadcast: 'refused' });
    for (s.height = 1070; s.height <= 1072; s.height += 1) await run(['pay', 'agent-1', JOB]);
    Object.assign(s, { onBroadcast: null, expired: idOf(s.broadcasts[0]) });
    paid(await run(['pay', 'agent-1', JOB, '--pay-again']));
  }),
  'a refund': () => running('refund'),
  'an inbox batch': () => running('inbox'),
};

/** A running dispatcher (fixtures/session-driver.js), against the few answers that it needs. */
async function running(what) {
  const broadcasts = [];
  const wasAsked = [];
  const items = [
    { id: 'in-1', type: 'review', status: 'pending', vdxfData: { [VDXF_KEYS.review.record]: '7b22726174696e67223a357d' } },
    { id: 'in-2', type: 'attestation', status: 'pending', vdxfData: { [VDXF_KEYS.review.attestation]: '7b226f6b223a317d' } },
  ];
  const answers = {
    'POST /auth/consent/verify': () => ({ success: true }),
    'GET /v1/tx/utxos': () => ({ utxos: COINS.map(([txid, satoshis]) => ({ txid, vout: 0, satoshis, height: 10, address: g.GOLDEN_ADDRESS })) }),
    'GET /v1/tx/info': () => ({ blockHeight: 1000, longestChain: 1000, connections: 8 }),
    'GET /v1/me/inbox': () => items,
    'GET /v1/me/inbox/in-1': () => items[0],
    'GET /v1/me/inbox/in-2': () => items[1],
    'POST /v1/me/inbox/in-1/accept': () => ({ success: true, status: 'accepted' }),
    'POST /v1/me/inbox/in-2/accept': () => ({ success: true, status: 'accepted' }),
    'GET /v1/me/identity/raw': () => g.identityParams({ from: 'identity-output-21-keys.json' }).identityData,
    'POST /v1/tx/broadcast': ({ rawhex }) => {
      const txid = idOf(rawhex);
      broadcasts.push(rawhex);
      answers[`GET /v1/tx/status/${txid}`] = () => ({ txid, confirmations: 1 }); // a block has it at once
      return { txid };
    },
    'GET /v1/jobs/job-golden-1': () => ({ id: 'job-golden-1', status: 'disputed', buyerVerusId: BUYER, sellerVerusId: ME, amount: 2, currency: 'VRSCTEST', payment: { txid: '99'.repeat(32) } }),
    'GET /v1/jobs/job-golden-1/extensions': () => [],
    'POST /v1/jobs/job-golden-1/dispute/refund-txid': ({ txid }) => ({ status: 'recorded', txid }),
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const at = `${req.method} ${new URL(req.url, 'http://x').pathname}`;
      wasAsked.push(at);
      const login = loginAnswer(req);
      const answer = login ? () => login : answers[at];
      const headers = { 'Content-Type': 'application/json', ...(at.endsWith('/verify') && { 'Set-Cookie': 'verus_session=s1; Path=/' }) };
      res.writeHead(answer ? 200 : 404, headers);
      res.end(JSON.stringify(answer ? { data: answer(raw ? JSON.parse(raw) : {}) } : { error: { code: 'NOT_FOUND', message: at } }));
    });
  });
  server.keepAliveTimeout = 600_000; // else a request of a busy machine meets a connection that is just being closed
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-session-'));
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(home, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [{ address: BUYER, added: '2026-01-01T00:00:00.000Z' }], operator: [], active_jobs: [] }));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    await new Promise((resolve, reject) => {
      execFile(process.execPath, ['--require', path.join(__dirname, 'no-network.js'), path.join(__dirname, '..', 'fixtures', 'session-driver.js'), what, ME, BUYER], {
        env: { ...process.env, HOME: home, NODE_ENV: 'test', J41_API_URL: url, J41_NETWORK: 'verustest', J41_CHAIN_RPC_URL: '', J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1' }, timeout: 60_000,
      }, (e, out, err) => (e ? reject(new Error(`${what}: ${e.message}\n${out}\n${err}`)) : resolve()));
    });
    if (broadcasts.length === 0) throw new Error(`${what}: nothing was sent. Asked: ${wasAsked.join(', ')}`);
    return broadcasts;
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** What one scene broadcasts, each transaction once: [{ rawhex, txid }]. */
const makeSession = async (kind) => (await scenes[kind]()).map((rawhex) => ({ rawhex, txid: idOf(rawhex) }));

module.exports = { SESSIONS: Object.keys(scenes), makeSession };
