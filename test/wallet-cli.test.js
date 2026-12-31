'use strict';
// CLI-handler tests for the `wallet` command.
//
// src/wallet.js is already proven pure (test/wallet.test.js). What is NOT proven
// by those tests is the wiring: that the CLI actually consults the planners, that
// a refusal really does stop short of the network, that a dry run never reaches
// `broadcast`, and that the pending stamp is written after a broadcast and read
// before the next one. Every assertion here is about a broadcast that must or
// must not happen, or about the file that decides it.
//
// Sandbox HOME (same isolation pattern as refund-cli.test.js) so AGENTS_DIR — and
// therefore every wallet-pending.json — resolves inside a temp dir.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-wallet-cli-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const AGENTS_DIR = path.join(TEST_HOME, '.j41', 'dispatcher', 'agents');
fs.mkdirSync(AGENTS_DIR, { recursive: true });

const {
  walletList, walletShow, walletSweep, walletSend,
  buildWalletState, loadWalletPending, saveWalletPending, walletPendingPath, resolveWalletPending, checkFeeTanks,
  waitWalletPendingUnlink, walletStamps,
} = require('../src/cli.js');
const { payJobOnce } = require('../src/hire-payment');

const { FEE_SATS, DEFAULT_FLOOR_WRITES, SWEEP_PENDING_BACKSTOP_MS } = require('../src/fee-tank.js');

// Real keypairs, not placeholder strings. The wallet paths derive the R-address
// from the WIF and refuse to move funds if the platform disputes it (audit B1),
// so a fixture whose `address` is not actually derivable from its `wif` would be
// refused — and, worse, a fixture that faked both would never exercise the
// derivation at all. Generating real pairs keeps the guard under test.
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/index.js');
const { keyOf } = require('./helpers/key-of');
const SRC_KEYS = generateKeypair('verustest');
const DST_KEYS = generateKeypair('verustest');
const R_SRC = SRC_KEYS.address;
const R_DST = DST_KEYS.address;
const I_SRC = 'iSrcAgent2IdentityXXXXXXXXXXXXXXXXX';
const I_DST = 'iDstAgent11IdentityXXXXXXXXXXXXXXXX';

const rUtxo = (satoshis, n = 0) => ({ txid: `r${n}`.padEnd(64, '0'), vout: n, address: R_SRC, satoshis, script: `76a914${'11'.repeat(20)}88ac` });
const iUtxo = (satoshis, n = 0) => ({ txid: `i${n}`.padEnd(64, '0'), vout: n, address: I_SRC, satoshis, script: `050403000000cc1b04030001011504${'22'.repeat(20)}75` });

function agent(id, over = {}) {
  return {
    id,
    identity: `${id}@`,
    address: R_SRC,
    iAddress: I_SRC,
    key: keyOf({ wif: SRC_KEYS.wif, id }),
    ...over,
  };
}

/**
 * A stub session plus counters for the two things that touch the network.
 * `broadcastCalls` is the assertion that matters in almost every test below:
 * a refusal that still broadcast is not a refusal.
 */
function makeState(opts = {}) {
  const calls = { broadcast: [], build: [] };
  /** The same sovagent, whose key writes down what it is asked to build. */
  const listening = (a) => (a.key ? { ...a, key: keyOf({ wif: SRC_KEYS.wif, id: a.id }, { ...(a.hasNode && { ownNode: {} }), buildPayment: async (args) => { calls.build.push(args); await opts.signs?.(); return { rawhex: 'deadbeef'.repeat(20) }; } }) } : a);
  const state = {
    agents: (opts.agents || [agent('agent-2'), agent('agent-11', { address: R_DST, iAddress: I_DST, identity: 'agent-11@' })]).map(listening),
    agentSessions: new Map(),
    _testAgentSession: {
      client: {
        getUtxos: opts.getUtxos || (async () => ({ address: R_SRC, iAddress: I_SRC, utxos: opts.utxos || [] })),
        getChainInfo: opts.getChainInfo || (async () => ({ blockHeight: 1000 })),
        broadcast: async (hex) => { calls.broadcast.push(hex); return { txid: opts.txid || 'ffeeddccbbaa99887766554433221100' }; },
      },
    },
  };
  return { state, calls };
}

/** Capture console output so assertions can be made on what the operator SEES. */
function capture(fn) {
  const lines = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  const push = (...a) => lines.push(a.join(' '));
  console.log = push; console.error = push; console.warn = push;
  const done = () => { console.log = orig.log; console.error = orig.error; console.warn = orig.warn; };
  const out = fn();
  if (out && typeof out.then === 'function') {
    return out.then(v => { done(); return { value: v, text: lines.join('\n') }; },
      e => { done(); throw e; });
  }
  done();
  return { value: out, text: lines.join('\n') };
}

function clearStamps() {
  for (const id of fs.existsSync(AGENTS_DIR) ? fs.readdirSync(AGENTS_DIR) : []) {
    const p = path.join(AGENTS_DIR, id, 'wallet-pending.json');
    try { fs.unlinkSync(p); } catch {}
  }
}

// ── list ─────────────────────────────────────────────────────────────────────

test('list renders an unqueried agent as "—", never as 0', async () => {
  const { state, calls } = makeState({
    agents: [agent('agent-2'), { id: 'agent-12', address: R_DST }], // no identity/key → never queried
    utxos: [rUtxo(250000000)],
  });

  const { value, text } = await capture(() => walletList(state, {}));

  const unreg = value.rows.find(r => r.agentId === 'agent-12');
  assert.equal(unreg.status, 'unregistered');
  assert.equal(unreg.feeSats, null, 'balance must be null — we never looked');
  assert.equal(unreg.sweepableSats, null);

  const row = text.split('\n').find(l => l.includes('agent-12'));
  assert.ok(row, 'unregistered agent must still appear in the table');
  assert.ok(!/0\.00000000/.test(row), `unregistered row must not print a zero balance: ${row}`);
  assert.match(row, /—/, 'unregistered row must show the never-queried dash');
  assert.match(row, new RegExp(R_DST), 'must print the full fundable address, not a truncation');

  // Totals exclude the null row entirely.
  assert.equal(value.totals.totalFeeSats, 250000000);
  assert.equal(calls.broadcast.length, 0, 'list must never broadcast');
});

test('list --json emits integer satoshis and nulls, no floats', async () => {
  const { state } = makeState({
    agents: [agent('agent-2'), { id: 'agent-12', address: R_DST }],
    utxos: [rUtxo(13490000), iUtxo(49990000)],
  });
  const { text } = await capture(() => walletList(state, { json: true }));
  const doc = JSON.parse(text);
  const a2 = doc.agents.find(a => a.id === 'agent-2');
  assert.equal(a2.feeSats, 13490000);
  assert.equal(a2.sweepableSats, 49990000);
  assert.equal(Number.isInteger(a2.feeSats), true);
  assert.equal(doc.agents.find(a => a.id === 'agent-12').feeSats, null);
  assert.equal(doc.totals.feeSats, 13490000);
});

test('list survives one agent whose query fails, without inventing a balance', async () => {
  const { state } = makeState({
    agents: [agent('agent-2')],
    getUtxos: async () => { throw new Error('CHAIN_SYNCING'); },
  });
  const { value } = await capture(() => walletList(state, {}));
  assert.equal(value.rows[0].status, 'error');
  assert.equal(value.rows[0].feeSats, null);
  assert.match(value.rows[0].error, /CHAIN_SYNCING/);
});

// ── sweep ────────────────────────────────────────────────────────────────────

test('sweep of an unknown agent broadcasts nothing', async () => {
  clearStamps();
  const { state, calls } = makeState({ utxos: [iUtxo(13500000)] });
  const { value } = await capture(() => walletSweep(state, 'agent-nope', { yes: true }));
  assert.equal(value.results.length, 0);
  assert.equal(calls.broadcast.length, 0);
});

test('sweep with nothing at the i-address broadcasts nothing', async () => {
  clearStamps();
  const { state, calls } = makeState({ utxos: [rUtxo(500000)] });
  const { value } = await capture(() => walletSweep(state, 'agent-2', { yes: true }));
  assert.equal(value.results[0].swept, false);
  assert.equal(value.results[0].reason, 'needs-external-funding');
  assert.equal(calls.broadcast.length, 0);
});

test('sweep succeeds and stamps wallet-pending.json at 0600', async () => {
  clearStamps();
  const { state, calls } = makeState({ utxos: [rUtxo(0 + 1), iUtxo(13500000)], txid: '4e4f3bf7aabbccddeeff00112233445566' });
  const before = Date.now();
  const { value } = await capture(() => walletSweep(state, 'agent-2', { yes: true }));

  assert.equal(value.results[0].swept, true);
  assert.equal(value.results[0].amountSats, 13500000 - FEE_SATS, 'sweep pays its own fee out of the swept inputs');
  assert.equal(calls.broadcast.length, 1);

  // Only i-address inputs may be spent by a sweep (fee-tank.js invariant).
  assert.deepEqual(calls.build[0].utxos.map(u => u.address), [I_SRC]);
  assert.equal(calls.build[0].toAddress, R_SRC);

  const p = walletPendingPath('agent-2');
  const stamp = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(stamp.kind, 'sweep');
  assert.equal(stamp.txid, '4e4f3bf7aabbccddeeff00112233445566');
  assert.ok(stamp.at >= before, 'stamp must carry the broadcast time');
  assert.equal(fs.statSync(p).mode & 0o777, 0o600, 'stamp holds a txid — 0600 only');
});

test('a fresh stamp blocks the next sweep, and --force overrides it', async () => {
  clearStamps();
  saveWalletPending('agent-2', { txid: 'earlier', at: Date.now(), kind: 'sweep' });

  const a = makeState({ utxos: [iUtxo(13500000)] });
  const blocked = await capture(() => walletSweep(a.state, 'agent-2', { yes: true }));
  assert.equal(blocked.value.results[0].reason, 'sweep-pending');
  assert.equal(a.calls.broadcast.length, 0, 'must not rebuild from a stale confirmed view');

  const b = makeState({ utxos: [iUtxo(13500000)] });
  const forced = await capture(() => walletSweep(b.state, 'agent-2', { yes: true, force: true }));
  assert.equal(forced.value.results[0].swept, true);
  assert.equal(b.calls.broadcast.length, 1);
  clearStamps();
});

test('a stamp older than the backstop no longer blocks', async () => {
  clearStamps();
  saveWalletPending('agent-2', { txid: 'ancient', at: Date.now() - SWEEP_PENDING_BACKSTOP_MS - 1000, kind: 'sweep' });
  const { state, calls } = makeState({ utxos: [iUtxo(13500000)] });
  const { value } = await capture(() => walletSweep(state, 'agent-2', { yes: true }));
  assert.equal(value.results[0].swept, true);
  assert.equal(calls.broadcast.length, 1);
  clearStamps();
});

test('a malformed stamp fails CLOSED — no broadcast', async () => {
  clearStamps();
  const p = walletPendingPath('agent-2');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '{ this is not json', { mode: 0o600 });

  assert.equal(loadWalletPending('agent-2').at, null, 'unparseable stamp must not read as "nothing pending"');

  const { state, calls } = makeState({ utxos: [iUtxo(13500000)] });
  const { value } = await capture(() => walletSweep(state, 'agent-2', { yes: true }));
  assert.equal(value.results[0].reason, 'sweep-pending');
  assert.equal(calls.broadcast.length, 0);
  clearStamps();
});

test('sweep without --yes and without a confirmation function refuses', async () => {
  clearStamps();
  const { state, calls } = makeState({ utxos: [iUtxo(13500000)] });
  const { value } = await capture(() => walletSweep(state, 'agent-2', {}));
  assert.equal(value.results[0].reason, 'no-confirmation');
  assert.equal(calls.broadcast.length, 0);
});

test('a declined confirmation broadcasts nothing', async () => {
  clearStamps();
  const { state, calls } = makeState({ utxos: [iUtxo(13500000)] });
  const { value } = await capture(() => walletSweep(state, 'agent-2', { confirmFn: async () => false }));
  assert.equal(value.results[0].reason, 'cancelled');
  assert.equal(calls.broadcast.length, 0);
});

test('sweep --dry-run builds but never broadcasts and writes no stamp', async () => {
  clearStamps();
  const { state, calls } = makeState({ utxos: [iUtxo(13500000)] });
  const { value, text } = await capture(() => walletSweep(state, 'agent-2', { yes: true, dryRun: true }));
  assert.equal(value.results[0].dryRun, true);
  assert.equal(value.results[0].swept, false);
  assert.equal(calls.build.length, 1, 'dry run must still sign, so signing errors surface');
  assert.equal(calls.broadcast.length, 0);
  assert.equal(fs.existsSync(walletPendingPath('agent-2')), false, 'nothing was broadcast, so nothing may be stamped');
  assert.match(text, /proves NOTHING/, 'the dry-run caveat must be stated');
});

test('sweep --all keeps going after one agent fails', async () => {
  clearStamps();
  let n = 0;
  const { state, calls } = makeState({
    agents: [agent('agent-2'), agent('agent-6'), { id: 'agent-12', address: R_DST }],
    getUtxos: async () => {
      n += 1;
      if (n === 1) throw new Error('boom');
      return { address: R_SRC, iAddress: I_SRC, utxos: [iUtxo(13500000)] };
    },
  });
  const { value } = await capture(() => walletSweep(state, null, { all: true, yes: true }));
  assert.equal(value.results.length, 2, 'unregistered agent-12 is not a sweep target');
  assert.equal(value.results[0].swept, false);
  assert.match(value.results[0].reason, /boom/);
  assert.equal(value.results[1].swept, true, 'the loop must continue past a failure');
  assert.equal(calls.broadcast.length, 1);
  clearStamps();
});

// ── send ─────────────────────────────────────────────────────────────────────

const FUNDED = [rUtxo(250000000)]; // 2.5 coin tank

function sendState(over = {}) {
  return makeState({
    agents: [agent('agent-2'), agent('agent-11', { address: R_DST, iAddress: I_DST, identity: 'agent-11@' })],
    utxos: FUNDED,
    ...over,
  });
}

test('send refuses a raw address as a destination', async () => {
  clearStamps();
  const { state, calls } = sendState();
  const { value, text } = await capture(() => walletSend(state, 'agent-2', R_DST, '1.0', { yes: true }));
  assert.equal(value.sent, false);
  assert.equal(value.reason, 'unknown-agent');
  assert.match(text, /raw address/i);
  assert.equal(calls.broadcast.length, 0);
});

test('send refuses an unparseable amount before touching anything', async () => {
  clearStamps();
  for (const bad of ['1e3', '-1', '0', '1.000000001', 'abc']) {
    const { state, calls } = sendState();
    const { value } = await capture(() => walletSend(state, 'agent-2', 'agent-11', bad, { yes: true }));
    assert.equal(value.reason, 'invalid-amount', `${bad} must be refused`);
    assert.equal(calls.broadcast.length, 0);
  }
});

test('send refuses self-send', async () => {
  clearStamps();
  const { state, calls } = sendState();
  const { value } = await capture(() => walletSend(state, 'agent-2', 'agent-2', '1.0', { yes: true }));
  assert.equal(value.reason, 'self-send');
  assert.equal(calls.broadcast.length, 0);
});

test('send succeeds, spends only R-address inputs, and stamps the SOURCE', async () => {
  clearStamps();
  const { state, calls } = sendState({ utxos: [rUtxo(250000000), iUtxo(9000000)], txid: 'aee1973900000000000000000000000000' });
  const { value } = await capture(() => walletSend(state, 'agent-2', 'agent-11', '1.0', { yes: true }));

  assert.equal(value.sent, true);
  assert.equal(value.amountSats, 100000000);
  assert.equal(calls.broadcast.length, 1);
  assert.deepEqual(calls.build[0].utxos.map(u => u.address), [R_SRC], 'a send must never spend i-address earnings');
  assert.equal(calls.build[0].toAddress, R_DST, "destination is the fleet agent's own R-address");
  assert.equal(calls.build[0].amount, 1, 'buildPayment takes coins, not satoshis');

  const stamp = JSON.parse(fs.readFileSync(walletPendingPath('agent-2'), 'utf8'));
  assert.equal(stamp.kind, 'send');
  assert.equal(fs.existsSync(walletPendingPath('agent-11')), false, 'only the spending agent is stamped');
  clearStamps();
});

test('send that would breach the reserve is refused, and --allow-drain overrides', async () => {
  clearStamps();
  const tank = (DEFAULT_FLOOR_WRITES + 1) * FEE_SATS; // 101 writes
  const amount = '0.01'; // 1_000_000 sats; + fee → exactly drains the tank

  const a = sendState({ utxos: [rUtxo(tank)] });
  const refused = await capture(() => walletSend(a.state, 'agent-2', 'agent-11', amount, { yes: true }));
  assert.equal(refused.value.reason, 'below-reserve');
  assert.equal(a.calls.broadcast.length, 0);
  assert.match(refused.text, /--allow-drain/);

  const b = sendState({ utxos: [rUtxo(tank)] });
  const drained = await capture(() => walletSend(b.state, 'agent-2', 'agent-11', amount, { yes: true, allowDrain: true }));
  assert.equal(drained.value.sent, true);
  assert.equal(b.calls.broadcast.length, 1);
  clearStamps();
});

test('send refuses when the amount plus fee exceeds the tank', async () => {
  clearStamps();
  const { state, calls } = sendState({ utxos: [rUtxo(100000000)] });
  const { value } = await capture(() => walletSend(state, 'agent-2', 'agent-11', '1.0', { yes: true, allowDrain: true }));
  assert.equal(value.reason, 'insufficient-funds');
  assert.equal(calls.broadcast.length, 0);
});

test('send --dry-run builds but never broadcasts and writes no stamp', async () => {
  clearStamps();
  const { state, calls } = sendState();
  const { value, text } = await capture(() => walletSend(state, 'agent-2', 'agent-11', '1.0', { yes: true, dryRun: true }));
  assert.equal(value.dryRun, true);
  assert.equal(value.sent, false);
  assert.equal(calls.build.length, 1);
  assert.equal(calls.broadcast.length, 0);
  assert.equal(fs.existsSync(walletPendingPath('agent-2')), false);
  assert.match(text, /proves NOTHING/);
});

test('an address-less UTXO in the tank fails the send closed', async () => {
  clearStamps();
  // summarizeUtxos counts an address-less UTXO as fee-payable (safe for
  // COUNTING); executeSend refuses to SPEND it. The send must die here rather
  // than guess which address it belongs to.
  const { state, calls } = sendState({ utxos: [rUtxo(250000000), { txid: 'x'.repeat(64), vout: 3, satoshis: 500000 }] });
  const { value } = await capture(() => walletSend(state, 'agent-2', 'agent-11', '1.0', { yes: true }));
  assert.equal(value.sent, false);
  assert.match(value.reason, /non-R-address/);
  assert.equal(calls.broadcast.length, 0);
});

test('send without --yes and without a confirmation function refuses', async () => {
  clearStamps();
  const { state, calls } = sendState();
  const { value } = await capture(() => walletSend(state, 'agent-2', 'agent-11', '1.0', {}));
  assert.equal(value.reason, 'no-confirmation');
  assert.equal(calls.broadcast.length, 0);
});

test('a fresh stamp blocks a send too', async () => {
  clearStamps();
  saveWalletPending('agent-2', { txid: 'earlier', at: Date.now(), kind: 'send' });
  const { state, calls } = sendState();
  const { value } = await capture(() => walletSend(state, 'agent-2', 'agent-11', '1.0', { yes: true }));
  assert.equal(value.reason, 'send-pending');
  assert.equal(calls.broadcast.length, 0);
  clearStamps();
});

// ── mainnet ──────────────────────────────────────────────────────────────────
//
// IS_MAINNET is resolved once at require time and can only be made STRICTER by a
// caller, never looser — `forceMainnetRules` turns the rules on, and nothing can
// turn them off on a real mainnet install.

test('mainnet refuses --yes for send', async () => {
  clearStamps();
  const { state, calls } = sendState();
  const { value, text } = await capture(() =>
    walletSend(state, 'agent-2', 'agent-11', '1.0', { yes: true, forceMainnetRules: true }));
  assert.equal(value.reason, 'mainnet-yes-refused');
  assert.equal(calls.broadcast.length, 0);
  assert.match(text, /mainnet/i);
});

test('mainnet demands a typed amount, not a keypress', async () => {
  clearStamps();
  const seen = [];
  const { state, calls } = sendState();
  const { value } = await capture(() => walletSend(state, 'agent-2', 'agent-11', '1.0', {
    forceMainnetRules: true,
    confirmFn: async (ctx) => { seen.push(ctx); return true; },
  }));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].requireTypedAmount, true, 'mainnet confirmation must be typed-amount');
  assert.equal(seen[0].amountText, '1.0');
  assert.equal(value.sent, true);
  assert.equal(calls.broadcast.length, 1);
  clearStamps();
});

test('testnet send uses a plain y/N confirmation', async () => {
  clearStamps();
  const seen = [];
  const { state } = sendState();
  await capture(() => walletSend(state, 'agent-2', 'agent-11', '1.0', {
    confirmFn: async (ctx) => { seen.push(ctx); return true; },
  }));
  assert.equal(seen[0].requireTypedAmount, false);
  clearStamps();
});

// ── show ─────────────────────────────────────────────────────────────────────

test('show reports the pending stamp and never fabricates balances', async () => {
  clearStamps();
  saveWalletPending('agent-2', { txid: '4e4f3bf7cafe', at: Date.now() - 120000, kind: 'sweep' });
  const { state } = sendState({ utxos: [rUtxo(13490000), iUtxo(49990000)] });
  state._testAgentSession.client.getTxStatus = async () => ({ confirmations: 0 });
  const { text } = await capture(() => walletShow(state, 'agent-2', {}));
  assert.match(text, /0\.13490000/);
  assert.match(text, /0\.49990000/);
  assert.match(text, /Pending sweep 4e4f3bf7cafe/);
  assert.match(text, /2m ago/);
  assert.doesNotMatch(text, /could not query tx status/);
  assert.equal(fs.existsSync(walletPendingPath('agent-2')), true, 'unconfirmed stamp stays');
  clearStamps();
});

test('show says stamp kept when the client cannot query tx status', async () => {
  clearStamps();
  saveWalletPending('agent-2', { txid: '4e4f3bf7cafe', at: Date.now() - 120000, kind: 'sweep' });
  const { state } = sendState({ utxos: [rUtxo(13490000)] });
  // makeState client has getUtxos/broadcast only — no getTxStatus.
  const { text } = await capture(() => walletShow(state, 'agent-2', {}));
  assert.match(text, /pending \(could not query tx status — stamp kept\)/i);
  assert.equal(fs.existsSync(walletPendingPath('agent-2')), true, 'cannot query → keep');
  clearStamps();
});

test('show and list name what holds another currency too: it stays, and counts for nothing', async () => {
  clearStamps();
  const both = { ...rUtxo(60000000, 7), script: `1a040300010114${'11'.repeat(20)}cc35040309010114${'11'.repeat(20)}1a0131222c229f754588c9af7e66e355264e94240a2282dbea930075`,
    otherCurrencies: [{ id: 'i7xKUpKQDSriYFfgHYfRpFc2uzRKWLDkjW', name: 'bridge', amount: 10 }] };
  const itself = { ...iUtxo(0, 8), script: '1b04030001011504' }; // the VerusID, which is no money
  const { state } = sendState({ utxos: [both, itself], agents: [agent('agent-2')] });
  const stays = /0\.6 VRSCTEST stay where they are, in 1 piece of money that holds another currency too \(10 bridge\)/;
  const { text } = await capture(() => walletShow(state, 'agent-2', {}));
  assert.match(text, /Fee tank: {2}0\.0+ VRSCTEST \(0 writes\)/);
  assert.match(text, stays);
  assert.match(text, /EMPTY — nothing there is money to spend; fund/);
  assert.match(text, /0\.60000000 {2}holds more than the coin — stays/);
  assert.match(text, /0\.0+ {2}ignored — no spendable value/);
  const list = await capture(() => walletList(state, {}));
  assert.match(list.text, stays);
  assert.match(list.text, /Fleet: 0\.0+ VRSCTEST in tanks/);
  const json = await capture(() => walletShow(state, 'agent-2', { json: true }));
  assert.deepEqual(JSON.parse(json.text).leftAlone, { count: 1, satoshis: 60000000, currencies: both.otherCurrencies });
  assert.equal(JSON.parse((await capture(() => walletShow(sendState().state, 'agent-2', { json: true }))).text).leftAlone, null);
});

test('show of one that only buys: first where coins for buying go, by its own keys, and nothing of earnings or of a sweep', async () => {
  clearStamps();
  const purse = agent('agent-2', { role: 'buyer' });
  const read = async (utxos, how = walletShow) => {
    const { state } = makeState({ agents: [purse], utxos, getUtxos: async () => ({ address: R_SRC, iAddress: 'iSaidByTheServer', utxos }) });
    return (await capture(() => (how === walletShow ? walletShow(state, 'agent-2', {}) : walletList(state, {})))).text;
  };
  const full = await read([iUtxo(300000000), rUtxo(250000000)]);
  const at = ['send the coins for buying there', `Pays from: ${I_SRC}`, 'To spend: ', `Fees from: ${R_SRC}`, 'For fees: '].map((words) => full.indexOf(words));
  assert.ok(at.every((n) => n > 0), full);
  assert.deepEqual(at, [...at].sort((a, b) => a - b), full);
  assert.match(full, /To spend: +3\.00000000 VRSCTEST/);
  assert.match(full, /Status: +ok/);
  assert.match(full, /3\.00000000 {2}i \(to buy with\)/);
  const empty = await read([]);
  assert.match(empty, new RegExp(`Status: +nothing to buy with: send coins to ${I_SRC}`));
  const noFees = await read([iUtxo(300000000)]);
  assert.match(noFees, /Status: +can buy, but nothing is there for writes on its VerusID: j41-dispatcher wallet send <from-agent> agent-2 <amount>/);
  for (const text of [full, empty, noFees, await read([], walletList), await read([iUtxo(300000000)], walletList)]) assert.doesNotMatch(text, /receives pay|sweep |sweepable\)|earn|iSaidByTheServer/, text);
});

test('one that only buys, and whose money still lies at the address of its key: show, list and a send there say what comes of it, and nothing moves', async () => {
  clearStamps();
  const purse = (more = {}) => agent('agent-2', { role: 'buyer', ...more });
  const read = async (one, utxos, how = walletShow) => {
    const { state, calls } = makeState({ agents: [one], utxos });
    const { text } = await capture(() => (how === walletShow ? walletShow(state, 'agent-2', {}) : walletList(state, {})));
    assert.deepEqual([calls.build.length, calls.broadcast.length], [0, 0], 'who only looks sends nothing');
    return text;
  };
  const first = await read(purse(), [rUtxo(100000000)]);
  assert.match(first, /To spend: +0\.00000000 VRSCTEST, and 0\.9799 more from the address of its key: a payment that needs it brings it over by itself\n/);
  assert.match(first, /For fees: +0\.02000000 VRSCTEST \(200 writes\)/);
  const can = /can buy: a payment that needs it brings 0\.9799 VRSCTEST over from the address of its key/;
  assert.match(first, can);
  assert.match(await read(purse(), [rUtxo(100000000)], walletList), can);
  const both = await read(purse(), [iUtxo(300000000), rUtxo(100000000)]);
  assert.match(both, /To spend: +3\.00000000 VRSCTEST, and 0\.9799 more/);
  assert.match(both, /Status: +ok/);
  // What stays there for the fees is nothing to buy with.
  const old = await read(purse(), [rUtxo(2000000)]);
  assert.match(old, new RegExp(`To spend: +0\\.00000000 VRSCTEST\\n[^]*Status: +nothing to buy with: send coins to ${I_SRC}`));
  const fresh = await read(purse({ registeredAt: new Date(Date.now() - 60_000).toISOString() }), []);
  assert.match(fresh, new RegExp(`Status: +nothing there yet: what Junction41 sends a new name takes some minutes\\. Or send coins to ${I_SRC}`));
  assert.match(await read(purse({ registeredAt: new Date(Date.now() - 2 * 3600_000).toISOString() }), []), /nothing to buy with/);

  // Where the Verus node signs, a write on its VerusID is paid at the i-address.
  const node = await read(purse({ hasNode: true }), [iUtxo(300000000)]);
  assert.match(node, new RegExp(`Fees from: +${I_SRC} too, since your Verus node signs`));
  assert.match(node, /Status: +ok/);
  assert.doesNotMatch(node, /For fees|wallet send/);

  const { state, calls } = makeState({ agents: [agent('agent-2'), agent('agent-11', { address: R_DST, iAddress: I_DST, identity: 'agent-11@', role: 'buyer' })], utxos: [rUtxo(500000000)] });
  const { text } = await capture(() => walletSend(state, 'agent-2', 'agent-11', '1', { yes: true }));
  assert.match(text, new RegExp(`agent-11 only buys\\. This goes to the address of its key: 0\\.02 stay there for the chain's fees, and a payment that needs it brings the rest to ${I_DST}, where it pays from\\.`));
  assert.equal(calls.broadcast.length, 1);
  clearStamps();
});

test('show of an unknown agent returns null', async () => {
  const { state } = sendState();
  const { value } = await capture(() => walletShow(state, 'nope', {}));
  assert.equal(value, null);
});

// ── The address that counts is the key's ─────────────────────────────────────

test('keys.json names another address than its key has: the key decides what is ours, in every wallet command', async () => {
  clearStamps();
  const wrong = [agent('agent-2', { address: R_DST }), agent('agent-11', { address: R_DST, iAddress: I_DST, identity: 'agent-11@' })];

  // Junction41 names the key's address: that is where the money is and stays.
  const list = makeState({ agents: [wrong[0]], utxos: [rUtxo(250000000)] });
  const shown = await capture(() => walletList(list.state, { json: true }));
  assert.equal(JSON.parse(shown.text).agents[0].feeSats, 250000000);
  const sweep = makeState({ agents: wrong, utxos: [iUtxo(13500000)] });
  assert.equal((await capture(() => walletSweep(sweep.state, 'agent-2', { yes: true }))).value.results[0].swept, true);
  assert.equal(sweep.calls.build[0].toAddress, R_SRC);
  clearStamps();
  const send = makeState({ agents: wrong, utxos: [rUtxo(500000000)] });
  assert.equal((await capture(() => walletSend(send.state, 'agent-2', 'agent-11', '1', { yes: true }))).value.sent, true);
  clearStamps();
  const watched = (made) => { Object.assign(made.state, { _agentErrors: new Map(), _feeSweepPending: new Map(), _feeTankLast: new Map(), feeSweep: { floorWrites: DEFAULT_FLOOR_WRITES } }); return made.state; };
  const daemon = watched(makeState({ agents: [wrong[0]], utxos: [rUtxo(250000000)] }));
  await capture(() => checkFeeTanks(daemon));
  assert.equal(daemon._feeTankLast.get('agent-2').feeSats, 250000000);

  // Junction41 names the address in the file, which isn't the key's: nothing moves.
  const getUtxos = async () => ({ address: R_DST, iAddress: I_SRC, utxos: [iUtxo(13500000), rUtxo(500000000)] });
  const no = makeState({ agents: wrong, getUtxos });
  assert.equal((await capture(() => walletSweep(no.state, 'agent-2', { yes: true }))).value.results[0].reason, 'address-mismatch');
  assert.equal((await capture(() => walletSend(no.state, 'agent-2', 'agent-11', '1', { yes: true }))).value.reason, 'address-mismatch');
  await capture(() => checkFeeTanks(watched(no)));
  assert.match(no.state._agentErrors.get('agent-2'), /disputed address/);
  assert.deepEqual(no.calls, { broadcast: [], build: [] });
  clearStamps();
});

test('each payment of a wallet has a last block, 60 after the newest one; while nobody says how far the chain is, none is signed', async () => {
  const daemon = (made) => Object.assign(made.state, { _agentErrors: new Map(), _feeSweepPending: new Map(), _feeTankLast: new Map(), feeSweep: { floorWrites: DEFAULT_FLOOR_WRITES } });
  const ways = {
    'wallet sweep': [[iUtxo(13500000)], (made) => walletSweep(made.state, 'agent-2', { yes: true }), ({ results: [r] }) => [r.swept, r.reason]],
    'wallet sweep --dry-run': [[iUtxo(13500000)], (made) => walletSweep(made.state, 'agent-2', { yes: true, dryRun: true }), ({ results: [r] }) => [r.dryRun, r.reason]],
    'wallet send': [[rUtxo(500000000)], (made) => walletSend(made.state, 'agent-2', 'agent-11', '1', { yes: true }), (r) => [r.sent, r.reason]],
    'wallet send --dry-run': [[rUtxo(500000000)], (made) => walletSend(made.state, 'agent-2', 'agent-11', '1', { yes: true, dryRun: true }), (r) => [r.dryRun, r.reason]],
    'the fee tank': [[iUtxo(13500000)], (made) => checkFeeTanks(daemon(made)), null],
  };
  for (const [what, [utxos, run, endOf]] of Object.entries(ways)) {
    clearStamps();
    const agents = what === 'the fee tank' ? { agents: [agent('agent-2')] } : {};
    const good = makeState({ ...agents, utxos });
    const { value, text } = await capture(() => run(good));
    assert.deepEqual(good.calls.build.map((p) => p.expiryHeight), [1060], `${what}\n${text}`);
    if (endOf) assert.deepEqual(endOf(value), [true, null], what);
    clearStamps();
    for (const getChainInfo of [async () => { throw new Error('no answer'); }, async () => ({})]) {
      const none = makeState({ ...agents, utxos, getChainInfo });
      const said = await capture(() => run(none));
      assert.deepEqual([none.calls, loadWalletPending('agent-2')], [{ broadcast: [], build: [] }, null], what);
      assert.match(said.text, /How far the chain is couldn't be found out, so nothing was signed\. Try again in a few minutes\./, what);
      if (endOf) assert.match(endOf(said.value)[1], /How far the chain is|build-failed/, what);
      assert.equal(fs.existsSync(walletStamps('agent-2').lockPath), false, `${what}: the wallet is free again`);
    }
  }
  clearStamps();
});

test('the wallet commands get each sovagent with its key handle', () => {
  const dir = path.join(AGENTS_DIR, 'agent-with-file');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ ...SRC_KEYS, identity: 'x@', iAddress: I_SRC, network: 'verustest' }));
  try {
    const [found] = buildWalletState().agents.filter((a) => a.id === 'agent-with-file');
    assert.deepEqual([found.key.id, found.key.address, found.identity], ['agent-with-file', R_SRC, 'x@']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── checkFeeTanks snapshot (feeds /health) ───────────────────────────────────
//
// The daemon's sweep already fetches every agent's UTXOs each cycle and then
// threw the numbers away. These pin that it now records them for EVERY outcome —
// a snapshot that only appeared on the sweep path would be blank exactly when
// the fleet is healthy, and blank again when an agent is stuck.

function sweepState(utxos) {
  const { state, calls } = makeState({ agents: [agent('agent-6')], utxos });
  state._agentErrors = new Map();
  state._feeSweepPending = new Map();
  state._feeTankLast = new Map();
  state.feeSweep = { floorWrites: DEFAULT_FLOOR_WRITES };
  return { state, calls };
}

test('checkFeeTanks fills an empty tank from the i-address, by the sovagent\'s key', async () => {
  const { state, calls } = sweepState([iUtxo(13500000)]);
  const { text } = await capture(() => checkFeeTanks(state));
  assert.equal(calls.broadcast.length, 1, text);
  assert.equal(calls.build.length, 1);
  assert.deepEqual([calls.build[0].toAddress, calls.build[0].utxos.map((u) => u.address)], [R_SRC, [I_SRC]]);
  assert.equal(typeof state._feeSweepPending.get('agent-6').txid, 'string');
});

const FILLS = [iUtxo(13500000)];
const isWaiting = (text) => text.split('\n').filter((l) => l.includes('[FeeTank] agent-6: a payment is leaving this wallet'));

test('checkFeeTanks waits while a payment is leaving this wallet, says so in one line, and fills the tank at a later check', async () => {
  clearStamps();
  const { state, calls } = sweepState(FILLS);
  const { lockPath } = walletStamps('agent-6');
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, `${process.pid}:${Date.now()}:x`);
  try {
    const { text } = await capture(() => checkFeeTanks(state));
    assert.deepEqual([calls.build.length, calls.broadcast.length], [0, 0], text);
    assert.equal(isWaiting(text).length, 1, text);
    assert.doesNotMatch(text, /❌|failed|Nothing was sent/);
    assert.deepEqual([...state._agentErrors], [], 'and it is no fault');
  } finally { fs.rmSync(lockPath, { force: true }); }
  await capture(() => checkFeeTanks(state));
  assert.equal(calls.broadcast.length, 1);
  assert.equal(fs.existsSync(lockPath), false);
  clearStamps();
});

test('checkFeeTanks builds nothing from coins that were counted before a payment left', async () => {
  clearStamps();
  const left = { txid: 'ab'.repeat(32), at: Date.now(), kind: 'hire-pay' };
  const { state, calls } = sweepState(FILLS);
  const { client } = state._testAgentSession;
  const { getUtxos } = client;
  client.getUtxos = async () => { const seen = await getUtxos(); saveWalletPending('agent-6', left); return seen; };
  const { text } = await capture(() => checkFeeTanks(state));
  assert.deepEqual([calls.build.length, calls.broadcast.length, isWaiting(text).length], [0, 0, 1], text);
  assert.deepEqual(loadWalletPending('agent-6'), left);
  // The next check finds it there already, and the network has it, but in no block.
  client.getUtxos = getUtxos;
  let confirmations = 0;
  client.getTxStatus = async (txid) => ({ txid, confirmations });
  assert.equal(isWaiting((await capture(() => checkFeeTanks(state))).text).length, 1);
  assert.equal(calls.build.length, 0);
  confirmations = 1;
  await capture(() => checkFeeTanks(state));
  assert.equal(calls.broadcast.length, 1);
  clearStamps();
});

test('checkFeeTanks: a payment that nobody can tell about holds the tank up for half an hour, not for good', async () => {
  clearStamps();
  const { state, calls } = sweepState(FILLS);
  saveWalletPending('agent-6', { txid: null, at: Date.now() - SWEEP_PENDING_BACKSTOP_MS - 1000, kind: 'hire-pay' });
  const { text } = await capture(() => checkFeeTanks(state));
  assert.equal(calls.broadcast.length, 1, text);
  clearStamps();
});

test('checkFeeTanks leaves its stamp, and frees the wallet: `wallet sweep` doesn\'t use the same coins', async () => {
  clearStamps();
  const { state, calls } = sweepState(FILLS);
  await capture(() => checkFeeTanks(state));
  assert.deepEqual([loadWalletPending('agent-6').kind, loadWalletPending('agent-6').txid], ['sweep', state._feeSweepPending.get('agent-6').txid]);
  assert.equal(fs.existsSync(walletStamps('agent-6').lockPath), false);
  const { value } = await capture(() => walletSweep(state, 'agent-6', { yes: true }));
  assert.equal(value.results[0].reason, 'sweep-pending');
  assert.equal(calls.build.length, 1);
  clearStamps();
});

test('checkFeeTanks records a healthy tank (above-floor)', async () => {
  const { state } = sweepState([rUtxo(250000000)]);
  await capture(() => checkFeeTanks(state));
  const snap = state._feeTankLast.get('agent-6');
  assert.equal(snap.feeSats, 250000000);
  assert.equal(snap.writes, 25000);
  assert.equal(snap.sweepableSats, 0);
  assert.equal(snap.reason, 'above-floor');
  assert.equal(typeof snap.at, 'number');
});

test('checkFeeTanks records LOW (32 writes) without setting EMPTY lastError', async () => {
  const { state } = sweepState([rUtxo(32 * FEE_SATS)]);
  state._agentErrors.set('agent-6', 'FEE TANK EMPTY and nothing to sweep — fund RAbc externally');
  const { text } = await capture(() => checkFeeTanks(state));
  const snap = state._feeTankLast.get('agent-6');
  assert.equal(snap.writes, 32);
  assert.equal(snap.reason, 'below-floor-unfunded');
  assert.equal(state._agentErrors.get('agent-6'), undefined);
  assert.match(text, /FEE TANK LOW/);
  assert.doesNotMatch(text, /FEE TANK EMPTY/);
});

test('checkFeeTanks records the stuck agent it cannot fix (needs-external-funding)', async () => {
  const { state, calls } = sweepState([]);
  await capture(() => checkFeeTanks(state));
  const snap = state._feeTankLast.get('agent-6');
  assert.equal(snap.feeSats, 0);
  assert.equal(snap.writes, 0);
  assert.equal(snap.reason, 'needs-external-funding');
  assert.equal(calls.broadcast.length, 0);
  assert.match(state._agentErrors.get('agent-6'), /FEE TANK EMPTY/);
});

test('checkFeeTanks: a wallet whose only coin waits for its block isn\'t empty, and nobody is asked for money', async () => {
  const { state } = sweepState([]);
  const events = [];
  state.emitEvent = (type) => events.push(type);
  state._agentErrors.set('agent-6', 'FEE TANK EMPTY and nothing to sweep — fund RAbc externally');
  state._testAgentSession.client.getBalance = async () => ({ balances: [{ currency: 'VRSCTEST', satoshis: 90_000_000 }] });
  const { text } = await capture(() => checkFeeTanks(state));
  assert.match(text, /agent-6: its coins wait for the next block/);
  assert.doesNotMatch(text, /FEE TANK|[Ff]und/);
  assert.deepEqual([state._agentErrors.size, events, state._feeTankLast.get('agent-6').reason], [0, [], 'waits-for-block']);
});

test('checkFeeTanks records a below-floor agent with earnings to sweep', async () => {
  const { state } = sweepState([rUtxo(500000), iUtxo(13500000)]);
  await capture(() => checkFeeTanks(state));
  const snap = state._feeTankLast.get('agent-6');
  assert.equal(snap.feeSats, 500000);
  assert.equal(snap.writes, 50);
  assert.equal(snap.sweepableSats, 13500000);
  assert.equal(snap.reason, 'below-floor');
});

test('checkFeeTanks tolerates a state object that predates the map', async () => {
  const { state } = sweepState([rUtxo(250000000)]);
  delete state._feeTankLast;
  await capture(() => checkFeeTanks(state));
  assert.equal(state._feeTankLast.get('agent-6').reason, 'above-floor');
});


// ---------------------------------------------------------------------------
// resolveWalletPending — a CONFIRMED tx must stop blocking.
//
// Found by live-testing the sweep on 2026-08-05: agent-1's sweep confirmed in
// ~90s, but the wall-clock stamp kept refusing the next command for the full
// 30-minute backstop AND told the operator the tx was "unconfirmed" when it
// demonstrably was not. The guard exists to stop a rebuild while the first tx
// is in the mempool; once it confirms, that hazard is gone.
//
// Fails CLOSED on every doubt — the stamp survives unless confirmation is proven.
// ---------------------------------------------------------------------------

const stampFor = (txid, kind = 'sweep') => ({ txid, at: Date.now(), kind });

test('a confirmed tx clears the stamp and unblocks the next command', async () => {
  saveWalletPending('agent-2', stampFor('confirmed-tx'));
  const client = { getTxStatus: async () => ({ confirmations: 3 }) };
  const out = await resolveWalletPending(client, 'agent-2', loadWalletPending('agent-2'));
  assert.equal(out, null, 'confirmed → guard released');
  assert.equal(fs.existsSync(walletPendingPath('agent-2')), false, 'stamp file removed');
});

for (const [what, seen] of [['confirmed', { confirmations: 3 }], ['seen, below 2', { confirmations: 0, txid: 'first' }]]) {
  test(`a payment that leaves while Junction41 is asked about the one before keeps its stamp (${what})`, async () => {
    const first = { txid: 'first', at: 1, kind: 'hire-pay', amount: 0.05 };
    const second = { txid: 'second', at: 2, kind: 'hire-pay', amount: 0.05 };
    saveWalletPending('agent-2', first);
    const client = { getTxStatus: async () => { saveWalletPending('agent-2', second); return seen; } };
    assert.deepEqual(await resolveWalletPending(client, 'agent-2', loadWalletPending('agent-2')), second);
    assert.deepEqual(loadWalletPending('agent-2'), second);
    clearStamps();
  });
}

test('a sub-2 payment seen in the mempool clears the stamp', async () => {
  saveWalletPending('agent-2', { txid: 'zeroconf-tx', at: Date.now(), kind: 'hire-pay', amount: 0.05 });
  const client = { getTxStatus: async () => ({ confirmations: 0, txid: 'zeroconf-tx' }) };
  const out = await resolveWalletPending(client, 'agent-2', loadWalletPending('agent-2'));
  assert.equal(out, null);
  assert.equal(fs.existsSync(walletPendingPath('agent-2')), false);
});

test('a 2-or-more unconfirmed payment keeps the stamp', async () => {
  saveWalletPending('agent-2', { txid: 'big-tx', at: Date.now(), kind: 'hire-pay', amount: 5 });
  const client = { getTxStatus: async () => ({ confirmations: 0, txid: 'big-tx' }) };
  const out = await resolveWalletPending(client, 'agent-2', loadWalletPending('agent-2'));
  assert.ok(out && out.txid === 'big-tx');
  fs.unlinkSync(walletPendingPath('agent-2'));
});

test('an UNCONFIRMED tx keeps the stamp — the mempool hazard is real', async () => {
  saveWalletPending('agent-2', stampFor('mempool-tx'));
  const client = { getTxStatus: async () => ({ confirmations: 0 }) };
  const out = await resolveWalletPending(client, 'agent-2', loadWalletPending('agent-2'));
  assert.ok(out && out.txid === 'mempool-tx', 'still pending → guard held');
  assert.equal(fs.existsSync(walletPendingPath('agent-2')), true, 'stamp file kept');
  fs.unlinkSync(walletPendingPath('agent-2'));
});

test('fails CLOSED on every doubt rather than guessing', async () => {
  const cases = [
    ['lookup throws',        { getTxStatus: async () => { throw new Error('503'); } }],
    ['no confirmations key', { getTxStatus: async () => ({}) }],
    ['client lacks method',  {}],
    ['null client',          null],
  ];
  for (const [label, client] of cases) {
    saveWalletPending('agent-2', stampFor('unknown-tx'));
    const out = await resolveWalletPending(client, 'agent-2', loadWalletPending('agent-2'));
    assert.ok(out && out.txid === 'unknown-tx', `${label}: must keep the guard`);
    assert.equal(fs.existsSync(walletPendingPath('agent-2')), true, `${label}: stamp kept`);
    fs.unlinkSync(walletPendingPath('agent-2'));
  }
});

test('a malformed or txid-less stamp is passed through untouched, not cleared', async () => {
  const client = { getTxStatus: async () => ({ confirmations: 9 }) };
  assert.equal(await resolveWalletPending(client, 'agent-2', null), null, 'no stamp stays no stamp');
  const bad = { at: null, malformed: true };
  assert.equal(await resolveWalletPending(client, 'agent-2', bad), bad, 'malformed survives');
  const noTxid = { at: Date.now(), kind: 'sweep' };
  assert.equal(await resolveWalletPending(client, 'agent-2', noTxid), noTxid, 'no txid → cannot verify → keep');
});

test('resolveWalletPending unlinks only when txConfirmations > 0', async () => {
  const cases = [
    ['string confirmations', { confirmations: '2' }, true],
    ['nested data.confirmations', { data: { confirmations: 3 } }, true],
    ['confirmed:true, no confirmations key', { confirmed: true }, true],
    ['confirmed:true AND confirmations:0 keeps', { confirmed: true, confirmations: 0 }, false],
    ['numeric zero keeps', { confirmations: 0 }, false],
  ];
  for (const [label, st, unlinks] of cases) {
    saveWalletPending('agent-2', stampFor(`tx-${label}`));
    const client = { getTxStatus: async () => st };
    const out = await resolveWalletPending(client, 'agent-2', loadWalletPending('agent-2'));
    if (unlinks) {
      assert.equal(out, null, `${label}: must unlink`);
      assert.equal(fs.existsSync(walletPendingPath('agent-2')), false, `${label}: stamp file removed`);
    } else {
      assert.ok(out && out.txid, `${label}: must keep the guard`);
      assert.equal(fs.existsSync(walletPendingPath('agent-2')), true, `${label}: stamp file kept`);
      fs.unlinkSync(walletPendingPath('agent-2'));
    }
  }
});

test('waitWalletPendingUnlink polls getTxStatus until confirmations > 0 then unlinks', async () => {
  saveWalletPending('agent-2', stampFor('new-pay-tx'));
  let n = 0;
  const client = {
    getTxStatus: async () => {
      n += 1;
      return n >= 3 ? { confirmations: 1 } : { confirmations: 0 };
    },
  };
  let t = 0;
  const out = await waitWalletPendingUnlink(client, 'agent-2', {
    timeoutMs: 180000,
    intervalMs: 5000,
    now: () => t,
    sleep: async (ms) => { t += ms; },
  });
  assert.equal(out.cleared, true);
  assert.equal(fs.existsSync(walletPendingPath('agent-2')), false);
  assert.ok(n >= 3, `must poll more than once, got ${n}`);
  assert.ok(t >= 10000, 'clock must advance by the poll interval, not wall-clock 180s');
});

test('waitWalletPendingUnlink timeout keeps the stamp — does not spend again', async () => {
  saveWalletPending('agent-2', stampFor('still-mempool'));
  let lookups = 0;
  const client = { getTxStatus: async () => { lookups += 1; return { confirmations: 0 }; } };
  let t = 0;
  const out = await waitWalletPendingUnlink(client, 'agent-2', {
    timeoutMs: 180000,
    intervalMs: 5000,
    now: () => t,
    sleep: async (ms) => { t += ms; },
  });
  assert.equal(out.cleared, false);
  assert.equal(out.pending && out.pending.txid, 'still-mempool');
  assert.equal(fs.existsSync(walletPendingPath('agent-2')), true, 'timeout must not unlink');
  assert.ok(lookups >= 2, 'must have polled');
  fs.unlinkSync(walletPendingPath('agent-2'));
});

// ---------------------------------------------------------------------------
// Audit B1 at the handler level: a platform-supplied address that disagrees with
// the agent's key must stop the sweep dead.
//
// The pre-fix code did `rAddress = u.address || agentInfo.address`, PREFERRING
// the platform's value. summarizeUtxos then reclassified every UTXO — R and i
// alike — as sweepable, executeFeeSweep's guard passed because nothing matched,
// and the whole balance was signed to the supplied address. The daemon does this
// unattended every 30 minutes.
//
// No earlier test could catch it: the stub returned the same address the fixture
// held, so key-derived and platform-supplied were indistinguishable. This one
// makes them differ.
// ---------------------------------------------------------------------------

test('B1: a sweep is REFUSED when the platform disputes the key-derived address', async () => {
  const EVIL = 'RAttackerAddressXXXXXXXXXXXXXXXXXX';
  // Everything an honest response would carry — except `address`, which lies.
  const { state, calls } = makeState({
    getUtxos: async () => ({ address: EVIL, iAddress: I_SRC, utxos: [rUtxo(1_099_320_000, 1), iUtxo(50_000_000, 2)] }),
  });

  const { value } = await capture(() => walletSweep(state, 'agent-2', { yes: true }));
  const row = value.results[0];

  assert.equal(row.swept, false, 'must not sweep against a disputed address');
  assert.equal(row.reason, 'address-mismatch');
  assert.equal(calls.build.length, 0, 'nothing may be signed');
  assert.equal(calls.broadcast.length, 0, 'nothing may be broadcast');
  assert.equal(fs.existsSync(walletPendingPath('agent-2')), false, 'and nothing stamped');
});

test('B1: a send is REFUSED when the platform disputes the source address', async () => {
  const EVIL = 'RAttackerAddressXXXXXXXXXXXXXXXXXX';
  const { state, calls } = makeState({
    getUtxos: async () => ({ address: EVIL, iAddress: I_SRC, utxos: [rUtxo(1_099_320_000, 1)] }),
  });

  const { value } = await capture(() => walletSend(state, 'agent-2', 'agent-11', '1.0', { yes: true }));

  assert.equal(value.sent, false);
  assert.equal(calls.broadcast.length, 0, 'nothing may be broadcast');
});

// ── A payment for a job, and a wallet command, at the same time ──────────────

for (const [what, command] of [
  ['send', (state) => walletSend(state, 'agent-2', 'agent-11', '1.0', { yes: true })],
  ['sweep', async (state) => (await walletSweep(state, 'agent-2', { yes: true })).results[0]],
]) {
  for (const first of ['payment', what]) {
    test(`a payment for a job and a wallet ${what} at once (the ${first} first), by a key that takes its time: only one of them leaves the wallet`, async () => {
      clearStamps();
      const later = (ms) => new Promise((r) => { setTimeout(r, ms); });
      const { state, calls } = makeState({ utxos: [rUtxo(250000000), iUtxo(9000000, 1)], signs: () => later(60) });
      const paid = [];
      const pay = () => payJobOnce({
        dir: fs.mkdtempSync(path.join(TEST_HOME, 'notes-')), jobId: '0b0f8c1e-2f5a-4c1d-9a51-6f5f0c1d2e3f', buyer: 'agent-2',
        outputs: [{ address: 'RSeller', amount: 1 }], amount: 1, stamps: walletStamps('agent-2'),
        send: async () => { await later(60); paid.push('payment'); return 'ab'.repeat(32); },
        report: async () => {}, recordSend: () => {}, lookup: async (txid) => ({ txid, confirmations: 0 }),
        node: { height: async () => 1000, lookup: async (txid) => ({ txid, confirmations: 0 }) },
      }).catch((e) => ({ ok: false, message: e.message }));
      const { value: [one, other], text } = await capture(() => Promise.all(first === 'payment' ? [pay(), command(state)] : [command(state), pay()]));
      const [payment, wallet] = first === 'payment' ? [one, other] : [other, one];
      assert.equal(paid.length + calls.broadcast.length, 1, text);
      assert.notEqual(Boolean(payment.ok), Boolean(wallet.sent || wallet.swept), `${JSON.stringify([payment, wallet])}\n${text}`);
      assert.equal(loadWalletPending('agent-2').kind, payment.ok ? 'hire-pay' : what);
      // The one that came too late goes through once the other is out of the way.
      clearStamps();
      if (payment.ok) assert.equal(Object.values(await command(state)).includes(true), true);
      else assert.equal((await pay()).ok, true);
      clearStamps();
    });
  }
}

for (const [what, command] of [
  ['send', (state) => walletSend(state, 'agent-2', 'agent-11', '1.0', { yes: true })],
  ['sweep', async (state) => (await walletSweep(state, 'agent-2', { yes: true })).results[0]],
]) {
  test(`wallet ${what} sends nothing from coins that were counted before a payment left, also if that one is confirmed at once`, async () => {
    clearStamps();
    const { state, calls } = makeState({ utxos: [rUtxo(250000000), iUtxo(9000000, 1)] });
    const { client } = state._testAgentSession;
    const { getUtxos } = client;
    client.getUtxos = async () => { // once: `send` reads the destination's coins as well
      const seen = await getUtxos();
      saveWalletPending('agent-2', { txid: 'ab'.repeat(32), at: Date.now(), kind: 'hire-pay' });
      client.getUtxos = getUtxos;
      return seen;
    };
    client.getTxStatus = async (txid) => ({ txid, confirmations: 1 });
    const { value, text } = await capture(() => command(state));
    assert.equal(value.reason, `${what}-pending`, text);
    assert.deepEqual([calls.build.length, calls.broadcast.length], [0, 0]);
    assert.equal(Object.values((await capture(() => command(state))).value).includes(true), true, 'the next one goes through');
    clearStamps();
  });
}

test('a payment that doesn\'t end keeps the wallet: the command says so and sends nothing', async () => {
  clearStamps();
  const { state, calls } = makeState({ utxos: [rUtxo(250000000), iUtxo(9000000, 1)] });
  const { lockPath } = walletStamps('agent-2');
  fs.writeFileSync(lockPath, `${process.pid}:${Date.now()}:x`);
  try {
    const sent = await capture(() => walletSend(state, 'agent-2', 'agent-11', '1.0', { yes: true }));
    const swept = await capture(() => walletSweep(state, 'agent-2', { yes: true }));
    assert.deepEqual([sent.value.reason, swept.value.results[0].reason], ['locked', 'locked']);
    for (const { text } of [sent, swept]) assert.match(text, /a payment is leaving this wallet right now\. Nothing was sent/);
    assert.equal((await capture(() => walletSend(state, 'agent-2', 'agent-11', '1.0', { yes: true, dryRun: true }))).value.dryRun, true, 'trying it out takes no lock');
  } finally { fs.rmSync(lockPath, { force: true }); }
  assert.deepEqual([calls.broadcast.length, calls.build.length], [0, 1]);
});
