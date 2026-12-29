'use strict';
// Side task CS: the key check's second source (D5) is a Verus node over JSON-RPC 1.0. Before it is used, getinfo must
// say the node is on the dispatcher's chain; a node for another chain, an unreachable one, or any malformed answer
// fails closed. "Identity not found" is null, exactly as Junction41's source answers for no entry. Every test runs on
// a fake fetch; nothing here touches the network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const kc = require('../src/access-contract-keycheck');
const rpc = require('../src/chain-rpc');

const SELLER = 'iL8d9bavSDDCMTm8UDY2NrkbWCo5DDvvvH';
const OTHER = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';
const H = 1361778;
const ENTRY = 1255119;
const USER = 'rpcuser-7f3a';
const PASS = 'pw-SECRET-91c2e';

// As the public testnet node answered on 2026-12-15 (trimmed), and as api.verus.services/testnet answered: mainnet.
const TESTNET_INFO = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', VRSCversion: '1.3.0-1', blocks: H };
const MAINNET_INFO = { name: 'VRSC', testnet: false, chainid: 'i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV', VRSCversion: '1.3.0-1', blocks: 4365802 };

function identity(over = {}) {
  return {
    contentmap: {}, contentmultimap: {}, flags: 0, identityaddress: SELLER, minimumsignatures: 1, name: 'seller',
    parent: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', primaryaddresses: ['RKZoTNUUFqWHRuiCaeQAgdWTBFHgnY7KGP'],
    recoveryauthority: SELLER, revocationauthority: SELLER, systemid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', timelock: 0, version: 3,
    ...over,
  };
}

const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers });

/**
 * A fake Verus node. `info` is what getinfo answers; `ids` maps i-address → { identity, blockheight, status } or
 * 'missing' (-5). `reply(body)` may answer a call itself (a Response, or a promise of one).
 */
function fakeNode({ info = TESTNET_INFO, height = H, ids = { [SELLER]: { identity: identity(), blockheight: ENTRY, status: 'active' } }, reply = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    if (reply) {
      const r = await reply(body, init);
      if (r) return r;
    }
    if (body.method === 'getinfo') return json({ result: info });
    if (body.method === 'getblockcount') return json({ result: height });
    if (body.method === 'getidentity') {
      const rec = ids[body.params[0]];
      if (!rec || rec === 'missing') return json({ error: { code: -5, message: 'Identity not found' } });
      return json({ result: { ...rec, friendlyname: 'seller.VRSCTEST@', txid: 'aa', vout: 0, cansignfor: false, canspendfor: false } });
    }
    return json({ error: { code: -32601, message: 'Method not found' } });
  };
  const methods = () => calls.map((c) => c.body.method);
  return { fetchImpl, calls, methods };
}

function source(node, over = {}) {
  return kc.rpcChainSource({ url: 'https://api.verustest.net', network: 'verustest', fetchImpl: node.fetchImpl, ...over });
}

/** Junction41's source over a fake client whose history holds `entries`. */
function j41Of(entries, tip = H) {
  return kc.j41Source({
    getChainInfo: async () => ({ blockHeight: tip }),
    getIdentityHistory: async () => ({ data: { history: entries } }),
  });
}

function checker(j41, chainvue) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-'));
  return kc.createKeyChecker({ j41, chainvue: kc.chainvueSource(chainvue), client: null, state: kc.createKeyCheckState(dir), network: 'verustest' });
}

async function rejectsCode(p, code) {
  await assert.rejects(p, (e) => { assert.equal(e.code, code, `${e.code}: ${e.message}`); return true; });
}

// ── the chain check ──────────────────────────────────────────────────────────────────────────────────────────────

test('a testnet node on a testnet dispatcher: getinfo is checked once, then cached', async () => {
  const node = fakeNode();
  const src = source(node);
  assert.equal(await src.getHeight(), H);
  assert.equal(await src.getHeight(), H);
  assert.deepEqual(node.methods(), ['getinfo', 'getblockcount', 'getblockcount']);
  const req = node.calls[1];
  assert.equal(req.url, 'https://api.verustest.net/');
  assert.equal(req.init.method, 'POST');
  assert.equal(req.body.jsonrpc, '1.0');
  assert.deepEqual(req.body.params, []);
  assert.equal(req.init.redirect, 'error', 'a redirect is never followed');
});

test('the mainnet node api.verus.services/testnet answers on a testnet dispatcher: every call is refused, no data is read', async () => {
  const node = fakeNode({ info: MAINNET_INFO });
  const src = source(node, { url: 'https://api.verus.services/testnet' });
  await rejectsCode(src.getHeight(), 'CHAIN_RPC_WRONG_CHAIN');
  await rejectsCode(src.getIdentityAt(SELLER, H), 'CHAIN_RPC_WRONG_CHAIN');
  assert.deepEqual(node.methods(), ['getinfo', 'getinfo'], 'nothing but getinfo is asked of a node on another chain');
  await assert.rejects(src.getHeight(), /VRSC\b.*VRSCTEST|VRSCTEST.*VRSC\b/);
  const d = src.describe();
  assert.equal(d.expect, 'VRSCTEST');
  assert.equal(d.seen.name, 'VRSC');
  assert.equal(d.seen.testnet, false);
});

for (const [label, info] of [
  ['another chain name with the testnet flag', { ...TESTNET_INFO, name: 'vARRR' }],
  ['no testnet flag', (() => { const i = { ...TESTNET_INFO }; delete i.testnet; return i; })()],
  ['testnet flag as a string', { ...TESTNET_INFO, testnet: 'true' }],
  ['the testnet name with testnet false', { ...TESTNET_INFO, testnet: false }],
  ['the testnet name on another chain id', { ...TESTNET_INFO, chainid: MAINNET_INFO.chainid }],
  ['no getinfo result', null],
]) {
  test(`chain check refuses ${label}`, async () => {
    const node = fakeNode({ info });
    await rejectsCode(source(node).getHeight(), 'CHAIN_RPC_WRONG_CHAIN');
    assert.deepEqual(node.methods(), ['getinfo']);
  });
}

test('a mainnet dispatcher wants VRSC: a testnet node is refused, a mainnet node is used', async () => {
  await rejectsCode(source(fakeNode(), { network: 'verus', url: 'https://node.example' }).getHeight(), 'CHAIN_RPC_WRONG_CHAIN');
  const main = fakeNode({ info: MAINNET_INFO, height: 4365802 });
  assert.equal(await source(main, { network: 'verus', url: 'https://node.example' }).getHeight(), 4365802);
});

test('an unknown network is refused when the source is made', () => {
  assert.throws(() => source(fakeNode(), { network: 'vrsc' }), (e) => e.code === 'CHAIN_RPC_CONFIG');
});

test('after a failed call the chain is checked again before the next one', async () => {
  let info = TESTNET_INFO;
  let fail = false;
  const node = fakeNode({ reply: (b) => (b.method === 'getinfo' ? json({ result: info }) : fail ? new Response('<html>bad gateway</html>', { status: 502 }) : null) });
  const src = source(node);
  assert.equal(await src.getHeight(), H);
  fail = true;
  await rejectsCode(src.getHeight(), 'CHAIN_RPC_HTTP');
  // The address now answers for mainnet (a swapped node): the re-check refuses it.
  fail = false;
  info = MAINNET_INFO;
  await rejectsCode(src.getHeight(), 'CHAIN_RPC_WRONG_CHAIN');
  assert.deepEqual(node.methods(), ['getinfo', 'getblockcount', 'getblockcount', 'getinfo']);
});

test('the chain is checked again after the recheck interval', async () => {
  let t = 0;
  const node = fakeNode();
  const src = source(node, { now: () => t });
  await src.getHeight();
  t += 9 * 60_000;
  await src.getHeight();
  t += 2 * 60_000;
  await src.getHeight();
  assert.deepEqual(node.methods(), ['getinfo', 'getblockcount', 'getblockcount', 'getinfo', 'getblockcount']);
});

test('concurrent first calls share one getinfo', async () => {
  const node = fakeNode();
  const src = source(node);
  await Promise.all([src.getHeight(), src.getHeight(), src.getIdentityAt(SELLER, H)]);
  assert.equal(node.methods().filter((m) => m === 'getinfo').length, 1);
});

// ── getHeight, getIdentityAt ─────────────────────────────────────────────────────────────────────────────────────

test('getHeight is a positive integer, else the call fails', async () => {
  for (const bad of [0, -1, 1.5, '1361778', null]) {
    await rejectsCode(source(fakeNode({ height: bad })).getHeight(), 'CHAIN_RPC_BAD_RESPONSE');
  }
});

test('getIdentityAt asks for [iaddr, height] and gives the same state as Junction41 for the same entry', async () => {
  const node = fakeNode();
  const ours = await source(node).getIdentityAt(SELLER, H);
  const req = node.calls.find((c) => c.body.method === 'getidentity');
  assert.deepEqual(req.body.params, [SELLER, H]);
  const theirs = await j41Of([{ height: ENTRY, identity: identity() }]).getIdentityAt(SELLER, H);
  assert.deepEqual(ours, theirs);
  assert.deepEqual(ours, {
    atHeight: H, height: ENTRY, primaryaddresses: ['RKZoTNUUFqWHRuiCaeQAgdWTBFHgnY7KGP'], minimumsignatures: 1,
    revocationauthority: SELLER, recoveryauthority: SELLER, revoked: false,
  });
});

test('"Identity not found" is null, as Junction41 gives null for no entry; other node errors fail', async () => {
  const node = fakeNode({ ids: { [SELLER]: 'missing' } });
  assert.equal(await source(node).getIdentityAt(SELLER, H), null);
  assert.equal(await j41Of([]).getIdentityAt(SELLER, H), null, 'the Junction41 side of the same answer');
  // verusd itself answers an RPC error with HTTP 500 and the error in the body
  const daemon = fakeNode({ reply: (b) => (b.method === 'getidentity' ? json({ result: null, error: { code: -5, message: 'Identity not found' }, id: b.id }, 500) : null) });
  assert.equal(await source(daemon).getIdentityAt(SELLER, H), null);
  for (const err of [{ code: -8, message: 'Identity parameter must be valid friendly name or identity address' }, { code: -32601, message: 'Method not found' }, { code: -28, message: 'Loading block index...' }]) {
    const n = fakeNode({ reply: (b) => (b.method === 'getidentity' ? json({ error: err }) : null) });
    await rejectsCode(source(n).getIdentityAt(SELLER, H), 'CHAIN_RPC_ERROR');
  }
});

test('whether a coin is unspent, by the blocks alone: null means spent, and an error is no answer', async () => {
  const [spent, there] = ['aa'.repeat(32), 'bb'.repeat(32)];
  const node = fakeNode({ reply: ({ id, method, params }) => (method !== 'gettxout' ? null : params[0] === spent ? json({ id, result: null, error: null }) : params[0] === there ? json({ id, result: { value: 1, confirmations: 3 }, error: null }) : json({ id, error: { code: -8, message: 'no' } })) });
  const s = source(node);
  assert.deepEqual([await s.isUnspent(spent, 1), await s.isUnspent(there, 0)], [false, true]);
  await assert.rejects(s.isUnspent('x', 0), /./);
  assert.deepEqual(node.calls.filter((c) => c.body.method === 'gettxout').map((c) => c.body.params), [[spent, 1, false], [there, 0, false], ['x', 0, false]]);
});

test('the revoked flag and a revoked status both read as revoked', async () => {
  const flagged = fakeNode({ ids: { [SELLER]: { identity: identity({ flags: 0x8000 }), blockheight: ENTRY, status: 'revoked' } } });
  assert.equal((await source(flagged).getIdentityAt(SELLER, H)).revoked, true);
  const statusOnly = fakeNode({ ids: { [SELLER]: { identity: identity(), blockheight: ENTRY, status: 'revoked' } } });
  assert.equal((await source(statusOnly).getIdentityAt(SELLER, H)).revoked, true);
  const active = fakeNode({ ids: { [SELLER]: { identity: identity({ flags: 1 }), blockheight: ENTRY, status: 'active' } } });
  assert.equal((await source(active).getIdentityAt(SELLER, H)).revoked, false);
});

test('an answer for another identity, or an entry above the height asked, fails', async () => {
  const wrongId = fakeNode({ ids: { [SELLER]: { identity: identity({ identityaddress: OTHER }), blockheight: ENTRY, status: 'active' } } });
  await rejectsCode(source(wrongId).getIdentityAt(SELLER, H), 'CHAIN_RPC_BAD_RESPONSE');
  // A node that ignored the height gives today's entry: refused rather than read as the state at H.
  const above = fakeNode({ ids: { [SELLER]: { identity: identity(), blockheight: H + 5, status: 'active' } } });
  await rejectsCode(source(above).getIdentityAt(SELLER, H), 'CHAIN_RPC_BAD_RESPONSE');
  for (const rec of [{ blockheight: ENTRY, status: 'active' }, { identity: identity(), status: 'active' }, { identity: 'x', blockheight: ENTRY }]) {
    await rejectsCode(source(fakeNode({ ids: { [SELLER]: rec } })).getIdentityAt(SELLER, H), 'CHAIN_RPC_BAD_RESPONSE');
  }
  await rejectsCode(source(fakeNode()).getIdentityAt(SELLER, 0), 'CHAIN_RPC_BAD_RESPONSE');
});

// ── bounded transport: every failure is a thrown, coded error (fail closed) ──────────────────────────────────────

test('no answer within the timeout fails', async () => {
  const node = fakeNode({ reply: (b, init) => (b.method === 'getinfo' ? null : new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  })) });
  const t0 = Date.now();
  await rejectsCode(source(node, { timeoutMs: 60 }).getHeight(), 'CHAIN_RPC_UNREACHABLE');
  assert.ok(Date.now() - t0 < 2000);
});

test('a body that never ends is bounded by the same timeout', async () => {
  const node = fakeNode({ reply: (b) => (b.method === 'getinfo' ? null : new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"result":')); } }), { status: 200 })) });
  await rejectsCode(source(node, { timeoutMs: 60 }).getHeight(), 'CHAIN_RPC_UNREACHABLE');
});

test('an oversized answer fails (declared or streamed)', async () => {
  const big = JSON.stringify({ result: 'x'.repeat(2048) });
  const streamed = fakeNode({ reply: (b) => (b.method === 'getinfo' ? null : new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } }))) });
  await rejectsCode(source(streamed, { maxBytes: 1024 }).getHeight(), 'CHAIN_RPC_TOO_LARGE');
  const declared = fakeNode({ reply: (b) => (b.method === 'getinfo' ? null : new Response('{"result":1}', { headers: { 'content-length': '5000000' } })) });
  await rejectsCode(source(declared).getHeight(), 'CHAIN_RPC_TOO_LARGE');
  // the default cap is 1 MB
  const huge = fakeNode({ reply: (b) => (b.method === 'getinfo' ? null : json({ result: 'y'.repeat(1024 * 1024 + 10) })) });
  await rejectsCode(source(huge).getHeight(), 'CHAIN_RPC_TOO_LARGE');
});

test('non-JSON, an HTTP error, a redirect, a refused connection, a mismatched id: each fails', async () => {
  const cases = [
    [() => new Response('<html>hello</html>'), 'CHAIN_RPC_BAD_RESPONSE'],
    [() => new Response('<html>Internal Server Error</html>', { status: 500 }), 'CHAIN_RPC_HTTP'],
    [() => json({ oops: true }, 500), 'CHAIN_RPC_HTTP'],
    [() => new Response('', { status: 401 }), 'CHAIN_RPC_HTTP'],
    [() => new Response('', { status: 302, headers: { location: 'https://elsewhere.example' } }), 'CHAIN_RPC_HTTP'],
    [() => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }, 'CHAIN_RPC_UNREACHABLE'],
    [(b) => json({ result: H, id: b.id + 1 }), 'CHAIN_RPC_BAD_RESPONSE'],
    [() => json([{ result: H }]), 'CHAIN_RPC_BAD_RESPONSE'],
    [() => json({ error: 'string error' }), 'CHAIN_RPC_BAD_RESPONSE'],
    [() => json({}), 'CHAIN_RPC_BAD_RESPONSE'],
  ];
  for (const [answer, code] of cases) {
    const node = fakeNode({ reply: async (b) => (b.method === 'getinfo' ? null : answer(b)) });
    await rejectsCode(source(node).getHeight(), code);
  }
  // A JSON-RPC error on getinfo itself fails as an error, not as a pass
  const noInfo = fakeNode({ reply: (b) => (b.method === 'getinfo' ? json({ error: { code: -28, message: 'Loading block index...' } }) : null) });
  await rejectsCode(source(noInfo).getHeight(), 'CHAIN_RPC_ERROR');
});

// ── URLs and credentials ─────────────────────────────────────────────────────────────────────────────────────────

test('https anywhere, plain http only to 127.0.0.1 or [::1]; other URLs are refused with a clear message', () => {
  for (const ok of ['https://api.verustest.net', 'https://node.example:8443/rpc', 'http://127.0.0.1:18843', 'http://[::1]:18843/']) {
    assert.equal(rpc.checkRpcUrl(ok).ok, true, ok);
  }
  // Fix round 1: localhost is a name (resolved, and redefinable in /etc/hosts), not an address: refused for http.
  for (const bad of ['http://localhost:27486', 'http://api.verustest.net', 'http://10.0.0.5:18843', 'http://verusd:18843', 'http://127.0.0.2:18843', 'http://localhost.evil.example', 'ftp://127.0.0.1', 'not a url', '']) {
    const r = rpc.checkRpcUrl(bad);
    assert.equal(r.ok, false, bad);
    assert.ok(r.reason && r.reason.length > 20, bad);
  }
  assert.match(rpc.checkRpcUrl('http://10.0.0.5:18843').reason, /https/);
  assert.throws(() => source(fakeNode(), { url: 'http://api.verustest.net' }), (e) => e.code === 'CHAIN_RPC_CONFIG');
  assert.doesNotThrow(() => source(fakeNode(), { url: 'http://127.0.0.1:18843' }));
});

test('a URL with a user or password in it is refused, and the refusal does not repeat them', () => {
  const r = rpc.checkRpcUrl(`https://${USER}:${PASS}@node.example/`);
  assert.equal(r.ok, false);
  assert.match(r.reason, /rpc_user/);
  assert.ok(!r.reason.includes(PASS) && !r.reason.includes(USER), r.reason);
});

test('redactUrl shows the scheme, host and port only: userinfo dropped, a path or query masked', () => {
  assert.equal(rpc.redactUrl(`https://${USER}:${PASS}@node.example:8443/rpc?apikey=abc`), 'https://node.example:8443/…?…');
  assert.equal(rpc.redactUrl('https://api.verustest.net'), 'https://api.verustest.net');
  assert.equal(rpc.redactUrl('http://127.0.0.1:18843/'), 'http://127.0.0.1:18843');
  // Fix round 1: hosted endpoints put the API key in the path.
  assert.equal(rpc.redactUrl('https://node.example/v2/KEY-0123456789abcdef'), 'https://node.example/…');
  assert.equal(rpc.redactUrl('::bad::'), '(not a URL)');
});

test('credentials go as HTTP basic auth, and never appear in errors or the description', async () => {
  const node = fakeNode();
  const src = source(node, { url: 'http://127.0.0.1:18843', user: USER, password: PASS });
  await src.getHeight();
  const auth = node.calls[0].init.headers.Authorization;
  assert.equal(auth, `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}`);
  const plain = fakeNode();
  await source(plain).getHeight();
  assert.equal(plain.calls[0].init.headers.Authorization, undefined, 'no credentials, no header');

  const texts = [JSON.stringify(src.describe())];
  const failing = [
    () => new Response('', { status: 401 }),
    () => new Response('nope', { status: 500 }),
    () => { throw Object.assign(new TypeError(`fetch failed for http://${USER}:${PASS}@127.0.0.1`), { cause: { code: 'ECONNREFUSED' } }); },
    () => json({ error: { code: -1, message: 'boom' } }),
  ];
  for (const answer of failing) {
    const n = fakeNode({ reply: (b) => (b.method === 'getinfo' ? null : answer(b)) });
    const s = source(n, { url: 'http://127.0.0.1:18843', user: USER, password: PASS });
    await s.getHeight().catch((e) => texts.push(e.message, String(e.stack), JSON.stringify(e)));
    texts.push(JSON.stringify(s.describe()));
  }
  const wrong = source(fakeNode({ info: MAINNET_INFO }), { url: 'http://127.0.0.1:18843', user: USER, password: PASS });
  await wrong.getHeight().catch((e) => texts.push(e.message, JSON.stringify(e)));
  texts.push(JSON.stringify(wrong.describe()));
  for (const t of texts) {
    assert.ok(!t.includes(PASS), t);
    assert.ok(!t.includes(USER), t);
    assert.ok(!t.includes(Buffer.from(`${USER}:${PASS}`).toString('base64')), t);
  }
  assert.match(texts.find((t) => /401/.test(t)) || '', /rpc_user|rpc_password/, 'a 401 names the settings to check');
});

test('an rpc_user with a colon is refused (basic auth cannot carry it)', () => {
  assert.throws(() => source(fakeNode(), { user: 'a:b', password: 'x' }), (e) => e.code === 'CHAIN_RPC_CONFIG' && !e.message.includes('a:b'));
});

// ── config ───────────────────────────────────────────────────────────────────────────────────────────────────────

const cfgOf = (network, chain = {}) => ({ platform: { network }, chain: { rpc_url: '', rpc_user: '', rpc_password: '', ...chain } });

test('fix round 1: an rpc user or password with no rpc_url is refused, never sent to the default node', async () => {
  for (const network of ['verustest', 'verus']) {
    for (const chain of [{ rpc_user: USER }, { rpc_password: PASS }, { rpc_user: USER, rpc_password: PASS }, { rpc_url: '   ', rpc_password: PASS }]) {
      const r = rpc.resolveChainRpc(cfgOf(network, chain));
      assert.equal(r.state, 'refused', `${network} ${JSON.stringify(chain)}`);
      assert.equal(r.reason, 'rpc_user/rpc_password are set but rpc_url is empty: name the node they belong to');
    }
  }
  // Through the source the dispatcher builds: no request is made at all.
  const node = fakeNode();
  const src = kc.chainSourceFromConfig(cfgOf('verustest', { rpc_user: USER, rpc_password: PASS }), { fetchImpl: node.fetchImpl });
  await rejectsCode(src.getHeight(), 'CHAIN_RPC_CONFIG');
  assert.equal(node.calls.length, 0, 'nothing is sent to the public node');
});

test('fix round 1: a present rpc_url, rpc_user or rpc_password that is not a string is refused, not read as unset', () => {
  for (const bad of [18843, ['https://node.example'], { url: 'https://node.example' }, true]) {
    const r = rpc.resolveChainRpc(cfgOf('verustest', { rpc_url: bad }));
    assert.equal(r.state, 'refused', JSON.stringify(bad));
    assert.match(r.reason, /\[chain\] rpc_url must be a string/);
  }
  for (const key of ['rpc_user', 'rpc_password']) {
    const r = rpc.resolveChainRpc(cfgOf('verustest', { rpc_url: 'https://node.example', [key]: 12345 }));
    assert.equal(r.state, 'refused', key);
    assert.match(r.reason, new RegExp(`\\[chain\\] ${key} must be a string`));
  }
  // Absent keys (no [chain] table at all) are still unset.
  assert.equal(rpc.resolveChainRpc({ platform: { network: 'verustest' } }).state, 'configured');
});

test('fix round 1: a getinfo testnet value that is not a boolean is kept only in a sanitized, bounded form', async () => {
  const hostile = '\u001b[2J\u001b]0;pwned\u0007' + 'x'.repeat(200);
  const node = fakeNode({ info: { ...TESTNET_INFO, testnet: hostile, name: 'VRSCTEST' } });
  const src = source(node);
  const err = await src.getHeight().catch((e) => e);
  assert.equal(err.code, 'CHAIN_RPC_WRONG_CHAIN');
  const seen = src.describe().seen.testnet;
  assert.equal(typeof seen, 'string');
  assert.ok(seen.length <= 20, seen);
  for (const t of [seen, err.message, JSON.stringify(src.describe())]) assert.ok(!/[\u0000-\u001f\u007f]/.test(t), JSON.stringify(t));
  const ok = source(fakeNode());
  await ok.getHeight();
  assert.equal(ok.describe().seen.testnet, true, 'a boolean is kept as it is');
});

test('resolveChainRpc: testnet defaults to the public testnet node; mainnet has no default', () => {
  const t = rpc.resolveChainRpc(cfgOf('verustest'));
  assert.equal(t.state, 'configured');
  assert.equal(t.url, 'https://api.verustest.net');
  assert.equal(t.defaulted, true);
  assert.equal(t.network, 'verustest');
  const m = rpc.resolveChainRpc(cfgOf('verus'));
  assert.equal(m.state, 'not_configured');
  assert.match(m.reason, /\[chain\] rpc_url/);
  const mSet = rpc.resolveChainRpc(cfgOf('verus', { rpc_url: 'http://127.0.0.1:27486', rpc_user: USER, rpc_password: PASS }));
  assert.equal(mSet.state, 'configured');
  assert.equal(mSet.user, USER);
  assert.equal(mSet.password, PASS);
  assert.equal(mSet.defaulted, false);
  // A mainnet deployment whose network an env var turned to testnet gets no testnet default.
  assert.equal(rpc.resolveChainRpc(cfgOf('verustest'), { mainnet: true }).state, 'not_configured');
  assert.equal(rpc.resolveChainRpc(cfgOf('verustest'), { mainnet: true }).network, 'verus');
});

test('resolveChainRpc refuses an http URL off loopback, a URL with credentials, and an unknown network', () => {
  const r = rpc.resolveChainRpc(cfgOf('verustest', { rpc_url: 'http://api.verustest.net' }));
  assert.equal(r.state, 'refused');
  assert.match(r.reason, /\[chain\] rpc_url/);
  assert.match(r.reason, /https/);
  const u = rpc.resolveChainRpc(cfgOf('verustest', { rpc_url: `https://${USER}:${PASS}@node.example` }));
  assert.equal(u.state, 'refused');
  assert.ok(!JSON.stringify(u).includes(PASS));
  assert.equal(rpc.resolveChainRpc(cfgOf('regtest')).state, 'refused');
});

test('chainSourceFromConfig: a refused or missing setting gives a source that fails closed, and says why', async () => {
  const logs = [];
  const refused = kc.chainSourceFromConfig(cfgOf('verustest', { rpc_url: 'http://10.1.1.1:18843', rpc_password: PASS }), { log: (l) => logs.push(l) });
  await rejectsCode(refused.getHeight(), 'CHAIN_RPC_CONFIG');
  await rejectsCode(refused.getIdentityAt(SELLER, H), 'CHAIN_RPC_CONFIG');
  assert.equal(refused.describe().state, 'refused');
  const none = kc.chainSourceFromConfig(cfgOf('verus'), { log: (l) => logs.push(l) });
  assert.equal(typeof none.getIdentityAt, 'undefined', 'not configured: the key checker sees no source (not_configured)');
  assert.equal(none.describe().state, 'not_configured');
  const ok = kc.chainSourceFromConfig(cfgOf('verustest'), { fetchImpl: fakeNode().fetchImpl, log: (l) => logs.push(l) });
  assert.equal(await ok.getHeight(), H);
  assert.equal(ok.describe().url, 'https://api.verustest.net');
  assert.ok(logs.length >= 3);
  for (const l of logs) assert.ok(!l.includes(PASS), l);
});

// ── the checker end to end ───────────────────────────────────────────────────────────────────────────────────────

test('checker: the node and Junction41 agree → pass; disagree → chain_mismatch; another chain → wrong_chain', async () => {
  const j41 = j41Of([{ height: 1200000, identity: identity({ primaryaddresses: ['ROld'] }) }, { height: ENTRY, identity: identity() }]);
  const ok = await checker(j41, source(fakeNode())).checkIdentity(SELLER);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.state.height, ENTRY);
  const keys = fakeNode({ ids: { [SELLER]: { identity: identity({ primaryaddresses: ['RAttacker'] }), blockheight: ENTRY, status: 'active' } } });
  assert.deepEqual(await checker(j41, source(keys)).checkIdentity(SELLER), { ok: false, reason: 'chain_mismatch' });
  const older = fakeNode({ ids: { [SELLER]: { identity: identity(), blockheight: 1200000, status: 'active' } } });
  assert.deepEqual(await checker(j41, source(older)).checkIdentity(SELLER), { ok: false, reason: 'chain_mismatch' });
  assert.deepEqual(await checker(j41, source(fakeNode({ info: MAINNET_INFO }))).checkIdentity(SELLER), { ok: false, reason: 'wrong_chain' });
  const down = fakeNode({ reply: () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } });
  assert.deepEqual(await checker(j41, source(down)).checkIdentity(SELLER), { ok: false, reason: 'chainvue_unreachable' });
  const far = fakeNode({ height: H + 4 });
  assert.deepEqual(await checker(j41, source(far)).checkIdentity(SELLER), { ok: false, reason: 'height_mismatch' });
});

test('checker: not found on either side, or both, is never a pass', async () => {
  const missing = () => fakeNode({ ids: { [SELLER]: 'missing' } });
  const has = j41Of([{ height: ENTRY, identity: identity() }]);
  const none = j41Of([]);
  assert.deepEqual(await checker(has, source(missing())).checkIdentity(SELLER), { ok: false, reason: 'chain_mismatch' });
  assert.deepEqual(await checker(none, source(fakeNode())).checkIdentity(SELLER), { ok: false, reason: 'chain_mismatch' });
  assert.deepEqual(await checker(none, source(missing())).checkIdentity(SELLER), { ok: false, reason: 'chain_mismatch' });
});

test('checker: an identity both sides see revoked is refused as revoked', async () => {
  const j41 = j41Of([{ height: ENTRY, identity: identity({ flags: 0x8000 }) }]);
  const node = fakeNode({ ids: { [SELLER]: { identity: identity({ flags: 0x8000 }), blockheight: ENTRY, status: 'revoked' } } });
  const { ok, reason, state } = await checker(j41, source(node)).checkIdentity(SELLER);
  assert.deepEqual([ok, reason, state.revoked], [false, 'revoked', true]);
});
