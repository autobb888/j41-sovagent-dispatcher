'use strict';
// Fix batch W3 (I1 a): a payment that the seller's own node does not show, in plain words on both sides: `contracts sold`
// and `contracts list` (CLI), the operator screen (TUI) and the web page. The words are the server's, the same in each.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-unconfirmed-views-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { startControlApi } = require('../src/control-api');
const { buyerView, sellerView, ownerRoutes } = require('../src/harness-owner');
const { runOwnerContractsAction } = require('../src/owner-cli');
const tui = require('../src/tui/owner-screens');
const web = require('../src/web/app');

const TX = 'a'.repeat(64);
const NOW = 1_800_000_000;
const OFF = { approvals: { forContract: () => null }, autoTopUp: { status: () => null } };
const sold = (over = {}, at = {}) => ({ nonce: 'n'.repeat(64), id: 'c-1', role: 'seller', state: 'active', listing: 'svc-1', mode: 'pass', term: 30, buyer: 'iBuyer', price: '5', currency: 'VRSCTEST',
  ledger: { creditedSats: '0', creditedTxids: [] }, unconfirmed: [TX], unconfirmedAt: { [TX]: { since: NOW - 840, told: true, ...at } }, ...over });
const bought = (over = {}) => ({ nonce: 'm'.repeat(64), id: 'c-2', role: 'buyer', agentId: 'a1', state: 'active', step: 'done', outcome: 'active', listing: 'svc-1', mode: 'pass', seller: 'iSeller', budget: '5',
  txid: TX, topups: [], refusing: { since: NOW - 300, unconfirmedSince: NOW - 300, told: true }, ledger: {}, ...over });
const S = (c) => sellerView('a1', c, NOW);
const B = (c) => buyerView(c, { ...OFF, at: NOW });
const textOf = (n) => (n == null ? '' : typeof n === 'string' ? n : n.tag === '#text' ? n.text : (n.children || []).map(textOf).join(' '));
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

test('the seller\'s view: what is wrong, since when, what it holds up, and what the owner can do', () => {
  const v = S(sold()).unconfirmed;
  assert.deepEqual([v.txids, v.since, v.closed], [[TX], NOW - 840, 'buyer']);
  assert.match(v.text, new RegExp(`your own Verus node has not confirmed the payment that Junction41 reports \\(${TX}\\) for 14 minutes`, 'i'));
  assert.match(v.text, /nothing more is accepted from this buyer/i);
  assert.doesNotMatch(v.text, /anyone/i);
  assert.match(v.text, /contracts end --sold c-1/);
  assert.match(v.text, /in sync/);
  // Not ten minutes yet: new contracts still come in.
  const early = S(sold({}, { since: NOW - 240 })).unconfirmed;
  assert.equal(early.closed, null);
  assert.doesNotMatch(early.text, /accepted/i);
  // The short looks still run: nothing is wrong yet.
  assert.equal(S(sold({}, { since: NOW - 60, told: undefined })).unconfirmed, null);
  assert.equal(S(sold({ unconfirmed: undefined, unconfirmedAt: undefined })).unconfirmed, null);
});

test('the seller\'s view of a contract that is over: its refund waits, and the owner can answer for it', () => {
  const v = S(sold({ state: 'ended' }, { since: NOW - 7200 })).unconfirmed;
  assert.match(v.text, /contract is over/i);
  assert.match(v.text, /refund .*held.*refunds list/i);
  assert.match(v.text, /nothing more is accepted from this buyer.*contracts end --sold c-1/i);
  const a = S(sold({ state: 'ended' }, { since: NOW - 7200, ack: true })).unconfirmed;
  assert.equal(a.closed, null);
  assert.doesNotMatch(a.text, /accepted|--sold/i);
  assert.match(a.text, /refund .*held.*refunds list/i);
  // Settled and answered for: nothing is left to say. Settled alone still is.
  const at = { since: NOW - 7200 };
  assert.equal(S(sold({ state: 'ended', settled: true }, { ...at, ack: true })).unconfirmed, null);
  assert.match(S(sold({ state: 'ended', settled: true }, at)).unconfirmed.text, /nothing more is accepted from this buyer/i);
});

test('three buyers\' payments: the owner\'s route says that no new contract is accepted from anyone, the operator screen too', async () => {
  const of = (n, buyer, at = {}) => sold({ nonce: String(n).repeat(64), id: `c-${n}`, buyer }, at);
  const records = [of(1, 'iA'), of(2, 'iB'), of(3, 'iB')];
  const route = ownerRoutes({ registry: {}, buylists: {}, approvals: {}, fleet: {}, autoTopUp: {}, now: () => NOW * 1000, sellerRuntimes: () => new Map([['a1', { store: { list: () => records } }], ['a2', { store: { list: () => [of(4, 'iD')] } }]]) })
    .find((r) => r.method === 'GET' && r.path === '/v1/owner/seller/contracts');
  const two = route.handler({}).body.data;
  assert.deepEqual(two.map((c) => c.unconfirmed.closed), ['buyer', 'buyer', 'buyer', 'buyer']);
  assert.doesNotMatch(plain(tui.renderContracts({ contracts: [], sold: two })), /NO NEW CONTRACTS/);
  records.push(of(5, 'iC'));
  const three = route.handler({}).body.data;
  assert.deepEqual(three.map((c) => c.unconfirmed.closed), ['all', 'all', 'all', 'all', 'buyer'], 'the other sovagent\'s is its own');
  assert.match(three[0].unconfirmed.text, /payments of 3 buyers.*no new contract is accepted from anyone.*contracts end --sold c-1/i);
  assert.match(plain(tui.renderContracts({ contracts: [], sold: three })), /NO NEW CONTRACTS/);
  // The node has confirmed another payment since the first of them: the node is not the cause, and only their buyers wait.
  const paid = of(8, 'iG');
  Object.assign(paid, { unconfirmed: undefined, unconfirmedAt: undefined, nodeShowedAt: NOW - 800 });
  records.push(paid);
  assert.deepEqual(route.handler({}).body.data.map((c) => (c.unconfirmed ? c.unconfirmed.closed : null)), ['buyer', 'buyer', 'buyer', 'buyer', null, 'buyer']);
  records.pop();
  // One that the owner has answered for, or that is not over 10 minutes yet, holds up nothing.
  records.push(of(6, 'iE', { ack: true }), of(7, 'iF', { since: NOW - 300 }));
  assert.deepEqual(route.handler({}).body.data.map((c) => c.unconfirmed.closed), ['all', 'all', 'all', 'all', null, null, 'buyer']);
});

test('the buyer\'s view: the seller\'s node, not a second payment; only while the contract is live and the seller still says so', () => {
  const v = B(bought()).unconfirmed;
  assert.deepEqual([v.txids, v.since], [[TX], NOW - 300]);
  assert.match(v.text, /seller's own Verus node has not confirmed your payment .* 5 minutes/);
  assert.match(v.text, /do not pay again/i);
  assert.match(v.text, /contracts end c-2/);
  for (const over of [{ refusing: null }, { refusing: undefined }, { refusing: { since: NOW - 9, unconfirmedSince: NOW - 9, told: false } }, { refusing: { since: NOW - 900, unconfirmedSince: null, told: true } }, { state: 'ended' }]) {
    assert.equal(B(bought(over)).unconfirmed, null);
  }
});

test('a purchase that ended seller_unavailable says why, while a payment of this buyer\'s is not confirmed by that seller', () => {
  const failed = (over = {}) => ({ nonce: 'f'.repeat(64), id: 'c-9', role: 'buyer', agentId: 'a1', state: 'requested', step: 'failed', outcome: 'seller_unavailable', outcomeReason: 'no_answer', seller: 'iSeller',
    listing: 'svc-2', mode: 'pass', budget: '5', postedAt: NOW - 100, topups: [], ...over });
  const V = (c, ...others) => buyerView(c, { ...OFF, at: NOW, records: [c, ...others] }).unconfirmed;
  for (const state of ['active', 'ended']) {
    const v = V(failed(), bought({ state }));
    assert.deepEqual([v.txids, v.since], [[TX], NOW - 300]);
    assert.match(v.text, /has not confirmed your payment .*c-2.*do not pay again/i);
    assert.match(v.text, /nothing was paid for this one/i);
  }
  const none = [
    [failed(), bought({ seller: 'iOther' })], [failed(), bought({ agentId: 'a2' })], [failed(), bought({ refusing: null })], [failed()],
    [failed(), bought({ refusing: { unconfirmedSince: null, stoppingSince: NOW - 5 } })], [failed({ outcome: 'seller_refused' }), bought()], [failed({ outcome: null }), bought()],
    // It took a request after that payment would have held it up: it was confirmed.
    [failed(), bought({ refusing: { unconfirmedSince: NOW - 5000 } }), bought({ nonce: 'g'.repeat(64), refusing: null, postedAt: NOW - 4000 })],
  ];
  for (const [c, ...others] of none) assert.equal(V(c, ...others), null);
  // One taken in the first 10 minutes says nothing of that.
  assert.ok(V(failed(), bought({ refusing: { unconfirmedSince: NOW - 5000 } }), bought({ nonce: 'g'.repeat(64), refusing: null, postedAt: NOW - 4500 })));
  // The route gives each contract the others, and the three owner views print it.
  const records = [failed(), bought({ state: 'ended' })];
  const route = ownerRoutes({ registry: {}, buylists: {}, ...OFF, fleet: { listContracts: () => records }, sellerRuntimes: () => new Map() }).find((r) => r.method === 'GET' && r.path === '/v1/owner/contracts');
  const data = route.handler({}).body.data;
  assert.match(data[0].unconfirmed.text, /do not pay again/i);
  assert.match(plain(tui.renderContracts({ contracts: data, sold: [] })), /PAYMENT NOT SEEN BY THE SELLER'S NODE/);
  assert.ok(textOf(web.renderContracts(data, [], [])).includes(data[0].unconfirmed.text));
});

test('the seller\'s view counts the payments credited', () => {
  assert.equal(S(sold({ ledger: { creditedTxids: [TX, 'b'.repeat(64)] } })).credited, 2);
  assert.equal(S(sold({ ledger: undefined })).credited, 0);
});

test('the CLI, the operator screen and the web page all say it', async () => {
  const s = S(sold());
  const b = B(bought());
  const routes = [['/v1/owner/contracts', b], ['/v1/owner/seller/contracts', s]].map(([p, d]) => ({ method: 'GET', path: p, handler: () => ({ status: 200, body: { data: [d] } }) }));
  let ended = { state: 'ended', acknowledged: true };
  routes.push({ method: 'POST', path: '/v1/owner/seller/contracts/:id/end', handler: () => ({ status: 200, body: { data: ended } }) });
  const api = startControlApi({}, {}, { port: 0, routes });
  await new Promise((r) => api.server.once('listening', r));
  const opts = { port: api.server.address().port, token: api.token };
  const run = async (...a) => { const out = []; await runOwnerContractsAction(...a, { log: (l) => out.push(String(l)) }, opts); return out.join('\n'); };
  try {
    assert.ok((await run('sold', [], {})).includes(s.unconfirmed.text));
    assert.ok((await run('list', [], {})).includes(b.unconfirmed.text));
    // Ending a sold contract answers for its payment; the refund it makes is still held.
    const said = await run('end', ['c-1'], { sold: true });
    assert.match(said, /holds up no new contract any more/);
    assert.match(said, /refund .*held.*refunds list/i);
    ended = { state: 'ended' };
    assert.doesNotMatch(await run('end', ['c-1'], { sold: true }), /holds up|held/);
  } finally { api.server.closeAllConnections?.(); await new Promise((r) => api.server.close(r)); }
  const screen = plain(tui.renderContracts({ contracts: [b], sold: [s] }));
  assert.match(screen, /PAYMENT NOT SEEN BY THE SELLER'S NODE/);
  assert.match(screen, /PAYMENT NOT SEEN BY YOUR NODE/);
  const page = textOf(web.renderContracts([b], [s], []));
  assert.ok(page.includes(s.unconfirmed.text) && page.includes(b.unconfirmed.text));
});
