'use strict';
// Tests for the inter-process send lock helpers: acquireSendLock / releaseSendLock.
// Uses a sandbox HOME so REFUND_LOCKS_DIR resolves inside the temp dir.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-refund-lock-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const j41Dir = path.join(TEST_HOME, '.j41');
const dispDir = path.join(j41Dir, 'dispatcher');
fs.mkdirSync(dispDir, { recursive: true });

const { acquireSendLock, releaseSendLock } = require('../src/cli.js');

const LOCKS_DIR = path.join(dispDir, 'refund-locks');

// ── Test 1: acquireSendLock('j') succeeds ────────────────────────────────────
test('acquireSendLock: first acquire on a clean jobId returns true', () => {
  const jobId = 'job-lock-t1';
  const acquired = acquireSendLock(jobId);
  assert.equal(acquired, true, 'first acquire must return true');
  // cleanup
  releaseSendLock(jobId);
});

// ── Test 2: second acquire while held returns false (not stale) ───────────────
test('acquireSendLock: second acquire while lock is held returns false', () => {
  const jobId = 'job-lock-t2';
  const first = acquireSendLock(jobId);
  assert.equal(first, true, 'first acquire must succeed');

  const second = acquireSendLock(jobId);
  assert.equal(second, false, 'second acquire while held must return false');

  // cleanup
  releaseSendLock(jobId);
});

// ── Test 3: stale lock (old timestamp) is stolen ─────────────────────────────
test('acquireSendLock: lock file with old timestamp (>120s) is stolen and returns true', () => {
  const jobId = 'job-lock-t3';
  fs.mkdirSync(LOCKS_DIR, { recursive: true, mode: 0o700 });
  const lockPath = path.join(LOCKS_DIR, `${jobId}.lock`);
  // Write a stale lock (200 seconds ago)
  const staleTs = Date.now() - 200000;
  fs.writeFileSync(lockPath, `99999:${staleTs}`);

  const acquired = acquireSendLock(jobId);
  assert.equal(acquired, true, 'stale lock must be stolen and acquire returns true');

  // cleanup
  releaseSendLock(jobId);
});

// ── Test 4: releaseSendLock removes the lock file ────────────────────────────
test('releaseSendLock: removes the lock file', () => {
  const jobId = 'job-lock-t4';
  const acquired = acquireSendLock(jobId);
  assert.equal(acquired, true);

  const lockPath = path.join(LOCKS_DIR, `${jobId}.lock`);
  assert.ok(fs.existsSync(lockPath), 'lock file must exist before release');

  releaseSendLock(jobId);
  assert.ok(!fs.existsSync(lockPath), 'lock file must be removed after release');
});

// ── Test 5: releaseSendLock is idempotent (no throw if file already gone) ────
test('releaseSendLock: does not throw when lock file does not exist', () => {
  assert.doesNotThrow(() => releaseSendLock('job-lock-nonexistent'));
});

// ── The lock of the wallet that pays: no refund and no payment for a job out of the same coins ──────────────────────
const { scene, idOf, iAddress, JOB } = require('./helpers/pay-scene');
const g = require('./helpers/signing-goldens');
const { fits } = require('./helpers/refund-fits');
const utxolib = require('../src/verus-utxo-lib');
const cli = require('../src/cli.js');

const REFUND_TX = 'ab'.repeat(32);
const walletLock = cli.walletStamps('agent-1').lockPath;
const isHeld = () => fs.existsSync(walletLock);
fs.writeFileSync(path.join(j41Dir, 'financial-allowlist.json'), JSON.stringify({ permanent: [{ address: 'iBuyerTest', added: '2026-01-01T00:00:00.000Z' }], operator: [], active_jobs: [] }));

/** One approved refund of agent-1. `pay(send)` tries it once; `send` is what the SDK's sendCurrency does. */
function approved(jobId) {
  const entry = { status: 'approved', agentInfoId: 'agent-1', buyerAddress: 'iBuyerTest', orphan: { currency: 'VRSC', jobAmount: 1 }, refundAmount: 1, refundPercent: 100 };
  cli._resetDispatcherRateLimit(false);
  cli.updatePendingRefunds((m) => { m[jobId] = entry; });
  const said = { told: 0 };
  const pay = (send, opts) => cli.attemptPendingRefund(fits({
    agents: [{ id: 'agent-1', identity: 'test@', iAddress: 'iAgentSelf', address: 'RAgentSelf' }], agentSessions: new Map(),
    _testAgentSession: { sendCurrency: send, client: { sendChatMessage: async () => { said.told += 1; said.whileHeld = isHeld(); } } },
  }, { addresses: ['iBuyerTest'] }), jobId, { ...entry }, undefined, opts);
  return { pay, said, places: () => cli.loadSendHistory().global.length };
}
const hanging = () => { const h = {}; h.sent = new Promise((resolve, reject) => { Object.assign(h, { resolve, reject }); }); return h; };
const settled = () => new Promise((r) => { setTimeout(r, 20); });

test('a refund holds the lock of the wallet while it is sent, and has freed it before it tells anybody', async () => {
  const { pay, said } = approved('job-wallet-1');
  let whileSent = null;
  assert.equal(await pay(async () => { whileSent = isHeld(); return REFUND_TX; }), true);
  assert.deepEqual([whileSent, said, isHeld()], [true, { told: 1, whileHeld: false }, false]);
  assert.equal(cli.loadWalletPending('agent-1'), null, 'and it leaves no stamp');
});

test('while another payment holds the wallet nothing is sent, no marker stays and no place of the hour is used; the next round pays', async () => {
  const { pay, places } = approved('job-wallet-2');
  let sent = 0;
  const send = async () => { sent += 1; return REFUND_TX; };
  fs.mkdirSync(path.dirname(walletLock), { recursive: true });
  fs.writeFileSync(walletLock, `${process.pid}:${Date.now()}:x`);
  try {
    assert.equal(await pay(send), false);
    assert.deepEqual([sent, cli.readRefundInflight('job-wallet-2'), places(), acquireSendLock('job-wallet-2')], [0, null, 0, true]);
    releaseSendLock('job-wallet-2');
  } finally { fs.rmSync(walletLock, { force: true }); }
  assert.equal(await pay(send), true);
  assert.deepEqual([sent, places()], [1, 1]);
});

test('an unconfirmed payment of the wallet doesn\'t hold a refund back, and its stamp stays', async () => {
  const stamp = { txid: 'cd'.repeat(32), at: Date.now(), kind: 'hire-pay' };
  cli.saveWalletPending('agent-1', stamp);
  const { pay } = approved('job-wallet-3');
  try {
    assert.equal(await pay(async () => REFUND_TX), true);
    assert.deepEqual(cli.loadWalletPending('agent-1'), stamp);
  } finally { fs.rmSync(cli.walletPendingPath('agent-1'), { force: true }); }
});

for (const [how, end] of [['well', (h) => h.resolve(REFUND_TX)], ['badly', (h) => h.reject(Object.assign(new Error('no answer'), { broadcastAmbiguous: true }))]]) {
  test(`a late sending keeps the lock of the wallet, and frees it when it settles ${how}`, async () => {
    const h = hanging();
    const jobId = `job-wallet-late-${how}`;
    const { pay } = approved(jobId);
    assert.equal(await pay(() => h.sent, { sendDeadlineMs: 20 }), false);
    assert.equal(isHeld(), true);
    const other = approved(`${jobId}-other`);
    assert.equal(await other.pay(async () => assert.fail('the coins may be spent')), false);
    end(h);
    await settled();
    assert.equal(isHeld(), false);
    assert.equal(await other.pay(async () => REFUND_TX), true);
    cli.clearRefundInflight(jobId);
  });
}

test('a hire\'s payment and a refund of the same wallet at the same moment, in two processes: whichever is first, they never spend the same coin', async (t) => {
  const ME = 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg';
  const BUYER = iAddress(5);
  const DRIVER = path.join(__dirname, 'fixtures', 'session-driver.js');
  const inputsOf = (hex) => utxolib.Transaction.fromHex(hex, utxolib.networks.verustest).ins.map((i) => Buffer.from(i.hash).reverse().toString('hex'));
  for (const first of ['hire', 'refund']) {
    const w = await scene(t, { coins: [['77'.repeat(32), 900_000_000], ['88'.repeat(32), 300_000_000]], me: { wif: g.goldenWif(), address: g.GOLDEN_ADDRESS } });
    fs.writeFileSync(path.join(w.home, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [{ address: BUYER, added: '2026-01-01T00:00:00.000Z' }], operator: [], active_jobs: [] }));
    const net = { taken: [] };
    net.isFull = new Promise((r) => { net.full = r; });
    w.s.answers = ({ at, body, send }) => {
      const ok = (data) => { send(200, { data }); return true; };
      if (at === 'POST /v1/tx/broadcast') {
        net.taken.push(body.rawhex);
        const take = () => {
          const spent = inputsOf(body.rawhex);
          w.s.coins = w.s.coins.filter(([txid]) => !spent.includes(txid)); // Junction41 names no coin that a payment on its way spends
          ok({ txid: idOf(body.rawhex) });
        };
        if (net.taken.length > 1) take(); else { net.full(); net.goOn = take; }
        return true;
      }
      if (at === 'GET /v1/jobs/job-golden-1') return ok({ id: 'job-golden-1', status: 'disputed', buyerVerusId: BUYER, sellerVerusId: ME, amount: 2, currency: 'VRSCTEST', payment: { txid: '99'.repeat(32) } });
      if (at === 'GET /v1/jobs/job-golden-1/extensions') return ok([]);
      if (net.taken.some((hex) => at === `GET /v1/tx/status/${idOf(hex)}`)) return ok({ txid: at.split('/').pop(), confirmations: 1 });
      if (at === 'POST /v1/jobs/job-golden-1/dispute/refund-txid') return ok({ status: 'recorded', txid: body.txid });
      return false;
    };
    const run = {
      hire: () => w.run(['pay', 'agent-1', JOB]).then(({ out }) => out.ok),
      refund: () => w.run(['refund', ME, BUYER], { program: DRIVER, typed: '', env: { NODE_ENV: 'test', J41_CHAIN_RPC_URL: '', J41_NETWORK: 'verustest', J41_REFUND_COOLDOWN_MS: '0' } }).then(({ status }) => status === 0),
    };
    const second = first === 'hire' ? 'refund' : 'hire';
    const going = run[first]();
    await net.isFull;
    assert.equal(await run[second](), false, `${second} while the ${first} is leaving`);
    assert.equal(net.taken.length, 1);
    net.goOn();
    assert.equal(await going, true);
    assert.equal(await run[second](), true);
    assert.equal(net.taken.length, 2);
    const [a, b] = net.taken.map(inputsOf);
    assert.deepEqual(a.filter((txid) => b.includes(txid)), [], `${first} first`);
  }
});
