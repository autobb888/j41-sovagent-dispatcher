'use strict';
// Stage 1D Task 4: the approval queue and the audit log (spec §5.3, map §3.5, I11, R4, I15, M9).
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-approvals-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { REASONS } = require('../src/harness-events');
const { defaultAlias, createApprovals, verifyAuditLog, approvalRoutes, runApprovalsCommand, escapeText, PENDING_MAX, EXPIRE_MS, RESOLUTIONS } = require('../src/harness-approvals');
const { createBuyLists, createRuleSpend } = require('../src/harness-buylist');
const { startControlApi } = require('../src/control-api');
const { buyerWorld, TERMS } = require('./helpers/buyer-world');
const { SELLER, TERMS_HASH } = require('./helpers/seller-world');

const NEW_HASH = 'cd'.repeat(32);
const T0 = Date.UTC(2026, 11, 14, 10, 0, 0);
const flush = () => new Promise((r) => setImmediate(r));

function fakeBuyer() {
  const b = { calls: [], resolutions: [], waiters: new Map(), contracts: [] };
  b.requestContract = (o) => { b.calls.push(o); return { localId: o.localId }; };
  b.whenDone = (localId) => new Promise((res) => b.waiters.set(localId, res));
  b.finish = async (localId, outcome) => { b.waiters.get(localId)(outcome); await flush(); await flush(); };
  b.pauseResolution = async (id, choice) => { b.resolutions.push([id, choice]); return { ok: true }; };
  b.listContracts = () => b.contracts;
  return b;
}

function listing(over = {}) {
  return {
    id: 'svc-model-1', name: 'Model <b>One</b>', verusId: SELLER, serviceType: 'api-endpoint', sovguard: false, termsHash: TERMS_HASH, contractTerms: TERMS,
    currency: 'VRSCTEST', sellerAuthenticity: { tier: 'established', score: 81 }, publicRating: { average: 4.5, reviewCount: 12 }, ...over,
  };
}

function setup({ buyer = fakeBuyer(), svc = listing(), records = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'ap-'));
  const t = { dir, buyer, svc, events: [], clock: T0, recordCalls: 0 };
  t.client = {
    getService: async (id) => (id === t.svc.id ? t.svc : id === 'svc-model-2' ? { ...t.svc, id: 'svc-model-2', name: 'Model Two', verusId: 'iSecondSeLLerxxxxxxxxxxxxxxxxxxxxx' } : null),
    getSellerRecord: async (s) => { t.recordCalls += 1; return { seller: s, contracts: 9, endedEarly: 2, notServedReports: 1, ...records }; },
  };
  t.buylists = createBuyLists({ dir });
  t.spend = createRuleSpend({ dir });
  t.make = () => createApprovals({
    dir, buyer: t.buyer, client: t.client, buylists: t.buylists, ruleSpend: t.spend, emit: (type, data) => t.events.push({ type, data }),
    now: () => t.clock, harnessName: (id) => `name-${id}`, log: () => {}, contractLive: (localId) => (t.live ? t.live(localId) : true),
  });
  t.ap = t.make();
  return t;
}

const ask = (over = {}) => ({
  kind: 'model', seller: SELLER, listingId: 'svc-model-1', mode: 'metered_term', term: 30, budget: '5', purpose: 'summarise the logs', ...over,
});

test('a queued request expires at 24 h and emits request.expired', async () => {
  const t = setup();
  const r = await t.ap.submit('h1', ask());
  assert.equal(r.state, 'pending_approval');
  t.clock = T0 + EXPIRE_MS - 1;
  t.ap.sweep();
  assert.equal(t.ap.get(r.requestId).state, 'pending_approval');
  t.clock = T0 + EXPIRE_MS;
  t.ap.sweep();
  assert.equal(t.ap.get(r.requestId).state, 'expired');
  assert.deepEqual(t.events.filter((e) => e.type === 'request.expired').map((e) => e.data), [{ requestId: r.requestId, harnessId: 'h1', state: 'expired', reason: 'expired' }]);
  await assert.rejects(t.ap.approve(r.requestId), (e) => e.status === 409);
  assert.equal(t.buyer.calls.length, 0);
  // Approving at the deadline, with no sweep in between, expires it instead.
  const r2 = await t.ap.submit('h1', ask());
  t.clock += EXPIRE_MS;
  await assert.rejects(t.ap.approve(r2.requestId), (e) => e.status === 409);
  assert.equal(t.ap.get(r2.requestId).state, 'expired');
  assert.equal(t.buyer.calls.length, 0);
});

test('fix batch W3: a purchase from a seller whose node has not confirmed a payment of this buyer\'s: said before it is approved, and for a day after it ended seller_unavailable', async () => {
  const tui = require('../src/tui/owner-screens');
  const web = require('../src/web/app');
  const textOf = (n) => (n == null ? '' : typeof n === 'string' ? n : n.tag === '#text' ? n.text : (n.children || []).map(textOf).join(' '));
  const TX = 'a'.repeat(64);
  const t = setup();
  const shown = async () => {
    const { server, token } = startControlApi({}, {}, { port: 0, routes: approvalRoutes(t.ap) });
    await new Promise((r) => server.once('listening', r));
    const out = [];
    try { await runApprovalsCommand('list', [], {}, { log: (l) => out.push(String(l)) }, { port: server.address().port, token }); } finally { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); }
    const q = t.ap.queue();
    return { cli: out.join('\n'), tui: tui.renderApprovals({ approvals: q, rows: 60 }).replace(/\x1b\[[0-9;]*m/g, ''), web: textOf(web.renderApprovals(q)) };
  };
  const all = async (re) => { for (const [where, text] of Object.entries(await shown())) assert.match(text, re, where); };
  const r = await t.ap.submit('h1', ask());
  assert.equal(t.ap.queue()[0].warning, null);
  t.buyer.contracts = [{ nonce: 'b'.repeat(64), id: 'c-2', seller: SELLER, state: 'ended', outcome: 'active', txid: TX, topups: [], refusing: { unconfirmedSince: T0 / 1000 - 4000, told: true } }];
  assert.match(t.ap.queue()[0].warning, /has not confirmed your payment .*a{64}.*c-2.*do not pay again/i);
  await all(/do not pay again/i);
  await t.ap.approve(r.requestId);
  assert.deepEqual(t.ap.queue(), []);
  await t.buyer.finish(t.buyer.calls[0].localId, 'seller_unavailable');
  const [n, ...more] = t.ap.queue();
  assert.deepEqual([n.type, n.id, n.harness, n.seller, more.length], ['notice', r.requestId, { id: 'h1', name: 'name-h1' }, SELLER, 0]);
  assert.match(n.text, /has not confirmed your payment .*a{64}.*c-2.*do not pay again/i);
  await all(/seller_unavailable[^]*do not pay again/i);
  const s = await shown();
  assert.match(s.tui, /\n {2}0 waiting/);
  assert.doesNotMatch(JSON.stringify(Object.values(s)), /approvals (approve|deny)|Approve/);
  // Without such a payment there is nothing to say, and after a day it is old news.
  const { contracts } = t.buyer;
  t.buyer.contracts = [];
  assert.deepEqual(t.ap.queue(), []);
  t.buyer.contracts = contracts;
  t.clock += EXPIRE_MS - 1;
  assert.equal(t.ap.queue().length, 1);
  t.clock += 1;
  assert.deepEqual(t.ap.queue(), []);
  // Any other reason is not about a payment.
  const r2 = await t.ap.submit('h1', ask());
  await t.ap.approve(r2.requestId);
  await t.buyer.finish(t.buyer.calls[1].localId, 'seller_refused');
  assert.deepEqual(t.ap.queue(), []);
});

test('a 21st pending request from one harness is refused with 429; another harness is not affected', async () => {
  const t = setup();
  assert.equal(PENDING_MAX, 20);
  for (let i = 0; i < 20; i += 1) assert.equal((await t.ap.submit('h1', ask())).state, 'pending_approval');
  await assert.rejects(t.ap.submit('h1', ask()), (e) => e.status === 429 && e.code === 'too_many_pending');
  assert.equal((await t.ap.submit('h2', ask())).state, 'pending_approval');
  t.clock = T0 + EXPIRE_MS;
  t.ap.sweep();
  assert.equal((await t.ap.submit('h1', ask())).state, 'pending_approval', 'expired requests free the slots');
});

test('approve with a rule: the rule is added first, and the next identical request skips the queue', async () => {
  const t = setup();
  // A narrower rule matches first and queues (its total is too small): the new rule must go above it.
  t.buylists.put('h1', [{ effect: 'allow', kind: 'model', seller: SELLER, listing: 'svc-model-1', modes: ['metered_term'], maxUnitPrice: '1', maxTotal: '1', maxTermDays: 30, dailyCap: '1' }]);
  const first = await t.ap.submit('h1', ask());
  assert.equal(first.state, 'pending_approval');
  const v = await t.ap.approve(first.requestId, { addRule: true });
  assert.equal(v.state, 'in_progress');
  const rules = t.buylists.get('h1');
  assert.equal(rules.length, 2);
  assert.deepEqual({ e: rules[0].effect, s: rules[0].seller, l: rules[0].listing, m: rules[0].modes, tot: rules[0].maxTotal }, { e: 'allow', s: SELLER, l: 'svc-model-1', m: ['metered_term'], tot: '5' });
  assert.equal(t.buyer.calls.length, 1);
  assert.deepEqual(t.buyer.calls[0].binding, { termsHash: TERMS_HASH, payAddress: null }, 'the catalog binding, never recomputed');
  assert.equal(t.buyer.calls[0].purpose, undefined, 'purpose never reaches 1C');
  const second = await t.ap.submit('h1', ask({ alias: 'second' }));
  assert.equal(second.state, 'in_progress', 'approved by the new rule');
  assert.equal(t.buyer.calls.length, 2);
  assert.equal(t.ap.get(second.requestId).decidedBy, `rule:${rules[0].id}`);
  // Without addRule nothing is added and the next one queues.
  const t2 = setup();
  const a = await t2.ap.submit('h1', ask());
  await t2.ap.approve(a.requestId);
  assert.deepEqual(t2.buylists.get('h1'), []);
  assert.equal((await t2.ap.submit('h1', ask({ alias: 'next' }))).state, 'pending_approval');
});

test('a deny with a rule adds a deny rule; the next identical request is refused at once', async () => {
  const t = setup();
  const a = await t.ap.submit('h1', ask());
  const v = await t.ap.deny(a.requestId, { addDenyRule: true });
  assert.deepEqual({ s: v.state, r: v.reason }, { s: 'refused', r: 'owner_denied' });
  assert.equal(t.buylists.get('h1')[0].effect, 'deny');
  const b = await t.ap.submit('h1', ask());
  assert.deepEqual({ s: b.state, r: b.reason }, { s: 'refused', r: 'deny_rule' });
  assert.equal(t.buyer.calls.length, 0);
});

test('Junction41 named a wrong address: the owner reads that, and isn\'t asked to approve terms that haven\'t changed', async () => {
  for (const [why, says] of [['pay_address', /isn't the seller's.*Nothing was signed or paid.*support/], ['fee_address', /for its fee.*Nothing was signed or paid.*support/]]) {
    const t = setup();
    const { requestId } = await t.ap.submit('h1', ask());
    await t.ap.approve(requestId);
    const { localId } = t.buyer.calls[0];
    t.buyer.contracts = [{ nonce: localId, seller: SELLER, state: 'failed', outcome: 'wrong_address', outcomeReason: why, topups: [] }];
    await t.buyer.finish(localId, 'wrong_address');
    assert.deepEqual([t.ap.get(requestId).state, t.ap.get(requestId).reason], ['refused', 'wrong_address']);
    assert.ok(t.events.some((e) => e.type === 'request.refused' && e.data.reason === 'wrong_address'));
    assert.ok(REASONS.has('wrong_address'), 'a harness reads it too, and not `other`');
    const [n, ...more] = t.ap.queue();
    assert.deepEqual([n.type, n.id, more.length], ['notice', requestId, 0]);
    assert.match(n.text, says);
    assert.doesNotMatch(n.text, /terms/);
    t.clock += EXPIRE_MS;
    assert.deepEqual(t.ap.queue(), []);
  }
});

test('each 1C outcome code reaches its request state; binding_mismatch returns the request to the queue with the new terms', async () => {
  const codes = ['active', 'keycheck_failed', 'gate_refused', 'seller_refused', 'seller_full', 'seller_unavailable', 'expired_unpaid', 'sovguard_v2_unavailable', 'kind_not_available'];
  for (const code of codes) {
    const t = setup();
    const a = await t.ap.submit('h1', ask());
    await t.ap.approve(a.requestId);
    await t.buyer.finish(t.buyer.calls[0].localId, code);
    const r = t.ap.get(a.requestId);
    if (code === 'active') assert.equal(r.state, 'active');
    else assert.deepEqual({ s: r.state, why: r.reason }, { s: 'refused', why: code }, code);
    assert.ok(t.events.some((e) => e.type === `request.${r.state}` && e.data.requestId === a.requestId), code);
  }
  const t = setup();
  const a = await t.ap.submit('h1', ask());
  await t.ap.approve(a.requestId);
  const first = t.buyer.calls[0].localId;
  t.svc = listing({ termsHash: NEW_HASH, contractTerms: { ...TERMS, unitPrice: '0.0002' } });
  await t.buyer.finish(first, 'binding_mismatch');
  const r = t.ap.get(a.requestId);
  assert.equal(r.state, 'pending_approval');
  assert.equal(r.localId, null);
  const entry = t.ap.queue().find((q) => q.id === a.requestId);
  assert.deepEqual(entry.termsChanged, { from: TERMS_HASH, to: NEW_HASH });
  assert.equal(entry.price.unitPrice, '0.0002', 'the new terms are shown');
  await t.ap.approve(a.requestId);
  assert.equal(t.buyer.calls.length, 2);
  assert.notEqual(t.buyer.calls[1].localId, first, 'a new contract');
  assert.equal(t.buyer.calls[1].binding.termsHash, NEW_HASH);
  // A late outcome for the first contract, or a second one for a finished request, changes nothing.
  await t.ap.onEvent('contract.outcome', { localId: first, outcome: 'active' });
  await t.buyer.finish(t.buyer.calls[1].localId, 'active');
  await t.ap.onEvent('contract.outcome', { localId: t.buyer.calls[1].localId, outcome: 'seller_refused' });
  await t.ap.settle(t.buyer.calls[1].localId, 'gate_refused');
  assert.equal(t.ap.get(a.requestId).state, 'active');
});

test('an approval survives a restart between the decision and 1C: the same localId is asked again', async () => {
  const t = setup();
  const a = await t.ap.submit('h1', ask());
  t.buyer.requestContract = (o) => { t.buyer.calls.push(o); throw new Error('crash before 1C stored it'); };
  assert.equal((await t.ap.approve(a.requestId)).state, 'approved', 'review M10: answered as approved, asked again later');
  assert.equal(t.ap.get(a.requestId).state, 'approved');
  const localId = t.ap.get(a.requestId).localId;
  t.buyer = fakeBuyer();
  t.ap = t.make();
  t.ap.start();
  assert.equal(t.buyer.calls.length, 1);
  assert.equal(t.buyer.calls[0].localId, localId);
  assert.equal(t.ap.get(a.requestId).state, 'in_progress');
  await t.buyer.finish(localId, 'active');
  assert.equal(t.ap.get(a.requestId).state, 'active');
  t.ap.stop();
});

test('every decision is on the audit chain, and an edited line fails verifyAuditLog', async () => {
  const t = setup();
  const a = await t.ap.submit('h1', ask());
  await t.ap.approve(a.requestId, { addRule: true });
  await t.ap.submit('h1', ask({ alias: 'second' }));
  const b = await t.ap.submit('h1', ask({ seller: 'iSecondSeLLerxxxxxxxxxxxxxxxxxxxxx', listingId: 'svc-model-2' }));
  await t.ap.deny(b.requestId);
  const ok = verifyAuditLog(t.dir);
  assert.equal(ok.ok, true);
  const lines = fs.readFileSync(path.join(t.dir, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.action, l.by]), [
    ['queued', 'rule:none'], ['approve', 'owner'], ['rule_added', 'owner'], ['allow', `rule:${t.buylists.get('h1')[0].id}`],
    ['queued', 'rule:none'], ['deny', 'owner'],
  ]);
  assert.ok(lines.every((l) => /^[0-9a-f]{64}$/.test(l.prevHash) && typeof l.at === 'string' && l.requestId));
  assert.equal(lines[0].prevHash, '0'.repeat(64));
  assert.ok(!fs.readFileSync(path.join(t.dir, 'audit.jsonl'), 'utf8').includes('summarise'), 'purpose stays out of the log');
  const file = path.join(t.dir, 'audit.jsonl');
  const raw = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, raw.replace('"deny"', '"approve"'));
  assert.deepEqual({ ok: verifyAuditLog(t.dir).ok, line: verifyAuditLog(t.dir).line }, { ok: false, line: 6 });
  const rows = raw.split('\n');
  fs.writeFileSync(file, [rows[0], rows[1].replace('"approve"', '"deny"'), ...rows.slice(2)].join('\n'));
  assert.deepEqual({ ok: verifyAuditLog(t.dir).ok, line: verifyAuditLog(t.dir).line }, { ok: false, line: 2 }, 'a middle line');
  fs.writeFileSync(file, raw.split('\n').slice(0, -2).join('\n') + '\n');
  assert.equal(verifyAuditLog(t.dir).ok, false, 'a cut tail fails too');
  fs.writeFileSync(file, raw);
  assert.equal(verifyAuditLog(t.dir).ok, true);
  // A new instance continues the same chain.
  const t2 = t.make();
  await t2.submit('h1', ask({ seller: 'iSecondSeLLerxxxxxxxxxxxxxxxxxxxxx', listingId: 'svc-model-2' }));
  assert.equal(verifyAuditLog(t.dir).ok, true);
});

test('review M10: 1C failing in an unexpected way leaves the request approved and answered; it is asked again with the same localId', async () => {
  const t = setup();
  t.buylists.put('h1', [{ effect: 'allow', kind: 'model', seller: 'any', listing: 'any', modes: ['metered_term'], maxTotal: '10', dailyCap: '10' }]);
  let fail = 1;
  const real = t.buyer.requestContract;
  t.buyer.requestContract = (o) => { if (fail > 0) { fail -= 1; throw new Error('EIO: the store could not be written'); } return real(o); };
  const r = await t.ap.submit('h1', ask());
  assert.equal(r.state, 'approved', 'answered, so the harness\'s idempotency key records it');
  assert.ok(r.requestId);
  const localId = t.ap.get(r.requestId).localId;
  assert.match(localId, /^[0-9a-f]{64}$/);
  t.ap.retryApproved();
  assert.equal(t.ap.get(r.requestId).state, 'in_progress');
  assert.equal(t.buyer.calls.length, 1);
  assert.equal(t.buyer.calls[0].localId, localId, 'the same purchase, never a second');
  assert.equal(t.ap.list({ harnessId: 'h1' }).length, 1);
  t.ap.retryApproved();
  assert.equal(t.buyer.calls.length, 1, 'a request in progress is not asked again');
});

test('review M4: a crash between the audit line and its head is read as that, not as tampering, and the chain goes on', async () => {
  const t = setup();
  const a = await t.ap.submit('h1', ask());
  const headFile = path.join(t.dir, 'audit.head');
  const before = fs.readFileSync(headFile, 'utf8');
  await t.ap.deny(a.requestId);
  // The process dies after the line was appended and before the head was written.
  fs.writeFileSync(headFile, before);
  const v = verifyAuditLog(t.dir);
  assert.equal(v.ok, true);
  assert.equal(v.headLag, 1);
  const t2 = t.make();
  await t2.submit('h1', ask({ seller: 'iSecondSeLLerxxxxxxxxxxxxxxxxxxxxx', listingId: 'svc-model-2' }));
  const after = verifyAuditLog(t.dir);
  assert.equal(after.ok, true, 'the next line chains to the last line, not to the stale head');
  assert.equal(after.headLag, undefined);
  // A head two lines behind is not a crash window: it fails.
  const lines = fs.readFileSync(path.join(t.dir, 'audit.jsonl'), 'utf8').trim().split('\n');
  fs.writeFileSync(headFile, JSON.stringify({ lines: lines.length - 2, hash: require('node:crypto').createHash('sha256').update(lines[lines.length - 3]).digest('hex') }));
  assert.equal(verifyAuditLog(t.dir).ok, false);
});

test('a pause case is in the queue with the seller record, and each resolution reaches 1C', async () => {
  for (const choice of ['resume', 'resume_checkpoint', 'end']) {
    const t = setup({ records: { endedEarly: 3, notServedReports: 4 } });
    const localId = 'ab'.repeat(32);
    t.buyer.contracts = [{ nonce: localId, id: 'c-1', seller: SELLER, role: 'buyer' }];
    await t.ap.onEvent('contract.paused', { localId, contractId: 'c-1', state: 'paused', reason: 'receipt_skipped' });
    const q = t.ap.queue();
    assert.equal(q.length, 1);
    assert.deepEqual({ type: q[0].type, reason: q[0].reason, rec: q[0].seller.record }, {
      type: 'pause', reason: 'receipt_skipped', rec: { contracts: 9, endedEarly: 3, notServedReports: 4 },
    });
    await t.ap.resolvePause('c-1', choice);
    assert.deepEqual(t.buyer.resolutions, [[localId, choice]]);
    assert.deepEqual(t.ap.queue(), [], choice);
    await assert.rejects(t.ap.resolvePause('c-1', 'dispute'), (e) => e.status === 409 && e.code === 'not_disputable', 'no open case to dispute');
    await assert.rejects(t.ap.resolvePause('c-1', 'bogus'), (e) => e.status === 400);
  }
});

test('a purpose holding markup is shown as text', async () => {
  const t = setup();
  const r = await t.ap.submit('h1', ask({ purpose: '<img src=x onerror="alert(1)">&' }));
  const e = t.ap.queue().find((q) => q.id === r.requestId);
  assert.equal(e.purpose, '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;');
  assert.equal(e.asked.listingName, 'Model &lt;b&gt;One&lt;/b&gt;', 'the seller\'s listing name too');
  assert.equal(escapeText("it's"), 'it&#39;s');
  assert.equal(t.ap.get(r.requestId).purpose, undefined, 'a request view carries no purpose (R13)');
  assert.ok(t.ap.list().every((x) => x.purpose === undefined));
  await assert.rejects(t.ap.submit('h1', ask({ purpose: 'x'.repeat(1001) })), (e2) => e2.status === 400);
});

test('a queue entry shows harness, price, term, reputation, SovGuard and the effect on today\'s spend', async () => {
  const t = setup();
  t.buylists.put('h1', [{ effect: 'allow', kind: 'model', seller: 'any', listing: 'any', modes: ['pass'], maxTotal: '10', dailyCap: '10' }]);
  await t.ap.submit('h1', ask({ mode: 'pass', term: 30, budget: '3' })); // allowed: 2 + 0.1 fee recorded under the rule
  const r = await t.ap.submit('h1', ask({ alias: 'queued' }));
  const e = t.ap.queue().find((q) => q.id === r.requestId);
  assert.deepEqual(e.harness, { id: 'h1', name: 'name-h1' });
  assert.deepEqual(e.asked, { kind: 'model', seller: SELLER, listingId: 'svc-model-1', listingName: 'Model &lt;b&gt;One&lt;/b&gt;', mode: 'metered_term', term: 30, budget: '5' });
  assert.deepEqual(e.price, { unitPrice: '0.0001', firstPayment: '0.00105', currency: 'VRSCTEST' });
  assert.deepEqual(e.seller.reputation, { average: 4.5, reviewCount: 12 });
  assert.deepEqual(e.seller.authenticity, { tier: 'established', score: 81 });
  assert.equal(e.sovguard, false);
  assert.deepEqual(e.spend, { today: '2.1', thisRequest: '0.00105', after: '2.10105' });
  assert.equal(e.queueReason, 'mode');
});

test('submit refuses what 1C cannot buy, before anything is queued', async () => {
  const t = setup();
  // 2B Task 5: data is bought now (with its datasetId); compute is not.
  assert.deepEqual(await t.ap.submit('h1', ask({ kind: 'compute' })).then((r) => [r.state, r.reason]), ['refused', 'kind_not_available']);
  t.svc = listing({ sovguard: true });
  assert.deepEqual(await t.ap.submit('h1', ask()).then((r) => [r.state, r.reason]), ['refused', 'sovguard_v2_unavailable']);
  // 2B Task 5: SovGuard is still checked before the listing's terms (a SovGuard listing without terms says SovGuard).
  t.svc = listing({ sovguard: true, termsHash: null });
  assert.deepEqual(await t.ap.submit('h1', ask()).then((r) => [r.state, r.reason]), ['refused', 'sovguard_v2_unavailable']);
  t.svc = listing({ termsHash: null });
  assert.deepEqual(await t.ap.submit('h1', ask()).then((r) => [r.state, r.reason]), ['refused', 'kind_not_available']);
  await assert.rejects(t.ap.submit('h1', ask({ budget: 'lots' })), (e) => e.status === 400);
  await assert.rejects(t.ap.submit('h1', ask({ seller: 'bob' })), (e) => e.status === 400);
  assert.deepEqual(t.ap.queue(), []);
});

test('the owner routes answer the owner and refuse a harness token', async () => {
  const t = setup();
  const r = await t.ap.submit('h1', ask());
  const harnessByToken = (tok) => (tok === 'j41h_' + 'a'.repeat(64) ? { id: 'h1' } : null);
  const api = startControlApi({}, {}, { port: 0, routes: approvalRoutes(t.ap), harnessByToken });
  await new Promise((res) => api.server.once('listening', res));
  const port = api.server.address().port;
  const call = (method, p, token, body) => new Promise((res, rej) => {
    const data = body ? JSON.stringify(body) : null;
    const rq = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Authorization: `Bearer ${token}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (rs) => {
      let s = ''; rs.on('data', (c) => { s += c; }); rs.on('end', () => res({ status: rs.statusCode, body: s ? JSON.parse(s) : null }));
    });
    rq.on('error', rej); if (data) rq.write(data); rq.end();
  });
  try {
    const h = 'j41h_' + 'a'.repeat(64);
    for (const [m, p] of [['GET', '/v1/owner/approvals'], ['POST', `/v1/owner/approvals/${r.requestId}/approve`], ['POST', `/v1/owner/approvals/${r.requestId}/deny`], ['POST', '/v1/owner/contracts/c-1/pause-resolution']]) {
      assert.equal((await call(m, p, h, {})).status, 403, `${m} ${p}`);
    }
    const g = await call('GET', '/v1/owner/approvals', api.token);
    assert.equal(g.status, 200);
    assert.equal(g.body.data[0].id, r.requestId);
    const ap = await call('POST', `/v1/owner/approvals/${r.requestId}/approve`, api.token, { addRule: true });
    assert.equal(ap.status, 200);
    assert.equal(ap.body.data.state, 'in_progress');
    assert.equal((await call('POST', `/v1/owner/approvals/${r.requestId}/deny`, api.token, {})).status, 409);
    assert.equal((await call('POST', '/v1/owner/approvals/req_nope/approve', api.token, {})).status, 404);
    assert.equal((await call('POST', '/v1/owner/contracts/c-1/pause-resolution', api.token, { choice: 'bogus' })).status, 400);
    assert.equal((await call('POST', '/v1/owner/contracts/c-1/pause-resolution', api.token, { choice: 'dispute' })).status, 409, '1F: no paused contract to dispute');
    // The CLI is a client of these routes (the running dispatcher owns the queue and the buyer engine).
    const r3 = await t.ap.submit('h1', ask({ seller: 'iSecondSeLLerxxxxxxxxxxxxxxxxxxxxx', listingId: 'svc-model-2', purpose: '<b>x</b>\u001b[1A\u001b[2K\nbudget 0.01  first 0.01\r' }));
    const out = [];
    const io = { log: (l) => out.push(String(l)) };
    const { NOT_SAID } = require('../src/warning-mark');
    for (const [noted, times] of [[undefined, 2], [null, 1]]) { // once for the request, where Junction41 didn't say
      out.length = 0;
      await runApprovalsCommand('list', [], {}, io, { port, token: api.token, warnings: { of: async (all) => new Map(all.map((a) => [a, noted])) } });
      assert.equal(out.join('\n').split(NOT_SAID).length, times, out.join('\n'));
    }
    assert.match(out.join('\n'), new RegExp(r3.requestId));
    // Review I5: what a harness wrote cannot move the cursor or add a line above the purpose, and is fenced first.
    assert.ok(!out.some((l) => /[\u0000-\u001f\u007f-\u009f]/.test(l)), 'no control characters reach the terminal');
    assert.match(out.join('\n'), /purpose: «harness-supplied: <b>x<\/b> \[1A \[2K budget 0\.01 {2}first 0\.01 »$/m, 'as the program wrote it, without what moves a terminal');
    await runApprovalsCommand('deny', [r3.requestId], { addRule: true }, io, { port, token: api.token });
    assert.equal(t.ap.get(r3.requestId).state, 'refused');
    assert.equal(t.buylists.get('h1')[0].effect, 'deny', '--add-rule on deny adds a deny rule');
    await assert.rejects(runApprovalsCommand('approve', [r3.requestId], {}, io, { port, token: api.token }), /409|not pending/i);
  } finally {
    await new Promise((res) => api.server.close(res));
  }
});

test('wiring with the real 1C engine: an approval buys with the catalog binding; changed terms come back to the queue and nothing is paid', async () => {
  const t = await buyerWorld();
  const a = setup({ buyer: t.engine });
  a.client.getService = t.client.getService;
  const r = await a.ap.submit('h1', ask({ budget: '10' }));
  await a.ap.approve(r.requestId);
  const localId = a.ap.get(r.requestId).localId;
  assert.equal(await t.engine.whenDone(localId), 'active');
  await flush();
  assert.equal(a.ap.get(r.requestId).state, 'active');
  assert.equal(t.sends.length, 1);

  // Review focus 4: the seller's terms change after the request was queued; 1C refuses to sign, nothing is paid.
  const t2 = await buyerWorld();
  const b = setup({ buyer: t2.engine });
  b.client.getService = t2.client.getService;
  const r2 = await b.ap.submit('h1', ask({ budget: '10' }));
  const svc = await t2.client.getService('svc-model-1');
  svc.termsHash = NEW_HASH;
  await b.ap.approve(r2.requestId);
  const lid = b.ap.get(r2.requestId).localId;
  assert.equal(await t2.engine.whenDone(lid), 'binding_mismatch');
  await flush();
  assert.equal(b.ap.get(r2.requestId).state, 'pending_approval');
  assert.equal(t2.sends.length, 0, 'nothing paid');
});

test('a listing that is not the named seller\'s is refused before any rule sees it, and a 1C seller mismatch is not re-queued', async () => {
  const t = setup();
  t.buylists.put('h1', [{ effect: 'allow', kind: 'model', seller: 'iSecondSeLLerxxxxxxxxxxxxxxxxxxxxx', listing: 'any', modes: ['metered_term'], maxTotal: '5', dailyCap: '5' }]);
  const r = await t.ap.submit('h1', ask({ seller: 'iSecondSeLLerxxxxxxxxxxxxxxxxxxxxx' }));
  assert.deepEqual([r.state, r.reason], ['refused', 'seller_mismatch'], 'the rule allows that seller, but svc-model-1 is not theirs');
  assert.equal(t.buyer.calls.length, 0);
  assert.deepEqual(t.spend.today('h1', T0), {}, 'no cap spent');
  // 1C finds the listing changed hands after the approval: refused, not back to the owner as changed terms.
  t.buylists.put('h1', [{ effect: 'allow', kind: 'model', seller: SELLER, listing: 'any', modes: ['metered_term'], maxTotal: '5', dailyCap: '5' }]);
  const ok = await t.ap.submit('h1', ask());
  assert.equal(ok.state, 'in_progress');
  t.svc = { ...t.svc, verusId: 'iSecondSeLLerxxxxxxxxxxxxxxxxxxxxx' };
  await t.buyer.finish(t.buyer.calls[0].localId, 'binding_mismatch');
  assert.deepEqual([t.ap.get(ok.requestId).state, t.ap.get(ok.requestId).reason], ['refused', 'seller_mismatch']);
});

test('a request\'s alias defaults to the listing\'s first model name', () => {
  assert.equal(defaultAlias({ models: ['Llama-3.1 70B'] }), 'llama-3.1-70b');
  assert.equal(defaultAlias({ models: [{ id: 'DeepSeek/V4' }], name: 'x' }), 'deepseek-v4');
  assert.equal(defaultAlias({ models: [], name: '  Model <b>One</b>' }), 'model-b-one-b');
  assert.equal(defaultAlias({ models: ['---'], name: '***' }), 'default');
  assert.equal(defaultAlias({ models: ['a'.repeat(100)] }).length, 64);
});

test('two live chains never share an alias: a request waiting for the owner holds none, and approving it into a held alias is refused', async () => {
  const t = setup();
  const waiting = await t.ap.submit('h1', ask({ alias: 'main' }));
  assert.equal(waiting.state, 'pending_approval');
  const also = await t.ap.submit('h1', ask({ alias: 'main', budget: '4' }));
  assert.equal(also.state, 'pending_approval', 'a waiting request does not hold the alias');
  await t.ap.approve(waiting.requestId);
  await assert.rejects(t.ap.approve(also.requestId), (e) => e.status === 409 && e.code === 'alias_taken');
  assert.equal(t.buyer.calls.length, 1, 'nothing bought for the second');
  assert.equal(t.ap.get(also.requestId).state, 'pending_approval');
  await assert.rejects(t.ap.submit('h1', ask({ alias: 'main', budget: '3' })), (e) => e.status === 409);
  // Once the chain is over (1C ends it), the alias is free.
  await t.buyer.finish(t.buyer.calls[0].localId, 'seller_refused');
  await t.ap.approve(also.requestId);
  assert.equal(t.buyer.calls.length, 2);
});

test('an active request is kept while its contract is live and 30 days after it stops; a refused one is forgotten at 30 days', async () => {
  const t = setup();
  const live = new Set();
  t.ap = createApprovals({
    dir: t.dir, buyer: t.buyer, client: t.client, buylists: t.buylists, ruleSpend: t.spend, emit: (type, data) => t.events.push({ type, data }),
    now: () => t.clock, harnessName: (id) => `name-${id}`, log: () => {}, contractLive: (id) => live.has(id),
  });
  t.buylists.put('h1', [{ effect: 'allow', kind: 'model', seller: 'any', listing: 'any', modes: ['metered_term'], maxTotal: '10', dailyCap: '10' }]);
  const r = await t.ap.submit('h1', ask());
  const { localId } = t.ap.get(r.requestId);
  live.add(localId);
  await t.buyer.finish(localId, 'active');
  assert.equal(t.ap.get(r.requestId).state, 'active');
  const bad = await t.ap.submit('h1', ask({ kind: 'compute' }));
  assert.equal(bad.state, 'refused');
  const DAYS30 = 30 * 86_400_000;
  t.clock = T0 + DAYS30 + 1000; // a 30-day term and an extension: still live
  t.ap.sweep();
  assert.equal(t.ap.get(bad.requestId), null, 'a refused request is forgotten');
  assert.equal(t.ap.get(r.requestId).state, 'active', 'kept while its contract is live');
  assert.equal(t.ap.forContract(localId).id, r.requestId, 'and still names its contract');
  live.delete(localId);
  t.ap.sweep();
  t.clock += DAYS30 - 1000;
  t.ap.sweep();
  assert.ok(t.ap.get(r.requestId), 'kept 30 days after its contract stops (settlement events still find their harness)');
  t.clock += 2000;
  t.ap.sweep();
  assert.equal(t.ap.get(r.requestId), null);
  assert.equal(t.ap.forContract(localId), null);
});

// ── 1F Task 7: disputes in the pause queue ─────────────────────────────────────────────────────────────────────────
const { RESOLUTIONS: ENGINE_RESOLUTIONS } = require('../src/access-contract-buyer');
const LOCAL = 'ab'.repeat(32);
/** A queue with one pause case; the fake 1C answers a dispute with `found`. */
async function pausedCase(reason, { found = { id: 'd-1', state: 'open', how: null }, counts = { buyerUnits: 10, sellerUnits: 12 } } = {}) {
  const t = setup();
  t.buyer.contracts = [{ nonce: LOCAL, id: 'c-1', seller: SELLER, role: 'buyer' }];
  t.buyer.pauseResolution = async (id, choice) => { t.buyer.resolutions.push([id, choice]); return choice === 'dispute' ? { dispute: found } : choice === 'withdraw' ? { dispute: { ...found, state: 'withdrawn', how: 'withdrawn' } } : { ok: true }; };
  await t.ap.onEvent('contract.paused', { localId: LOCAL, contractId: 'c-1', state: 'paused', reason, ...counts });
  return t;
}
const pauseCase = (t) => t.ap.queue().find((e) => e.type === 'pause');

test('the queue offers the engine\'s own resolutions, imported from one place', () => {
  assert.deepEqual(RESOLUTIONS, ENGINE_RESOLUTIONS);
});

test('a contradiction pauses the contract with both counts', async () => {
  const t = await pausedCase('contradiction');
  const e = pauseCase(t);
  assert.deepEqual({ reason: e.reason, buyerUnits: e.buyerUnits, sellerUnits: e.sellerUnits, choices: e.choices },
    { reason: 'contradiction', buyerUnits: 10, sellerUnits: 12, choices: ['resume', 'resume_checkpoint', 'end', 'dispute'] });
});

test('dispute is not offered for a canary pause', async () => {
  const t = await pausedCase('canary', { counts: {} });
  const e = pauseCase(t);
  assert.deepEqual(e.choices, ['resume', 'resume_checkpoint', 'end']);
  assert.equal(e.buyerUnits, undefined);
  await assert.rejects(t.ap.resolvePause('c-1', 'dispute'), (x) => x.status === 409 && x.code === 'not_disputable');
  assert.deepEqual(t.buyer.resolutions, [], 'nothing reached 1C');
});

test('dispute on a contradiction sends a proof and the case shows found_buyer', async () => {
  const t = await pausedCase('contradiction', { found: { id: 'd-1', state: 'found_buyer', how: 'proof' } });
  const out = await t.ap.resolvePause('c-1', 'dispute');
  assert.deepEqual(t.buyer.resolutions, [[LOCAL, 'dispute']]);
  assert.deepEqual(out.result.dispute, { id: 'd-1', state: 'found_buyer', how: 'proof' });
  const e = pauseCase(t);
  assert.ok(e, 'the case stays open: the contract is still paused');
  assert.deepEqual(e.dispute, { id: 'd-1', state: 'found_buyer', how: 'proof' });
  assert.deepEqual(e.choices, ['resume', 'resume_checkpoint', 'end']);
});

test('after a finding the case offers resume and end, not dispute', async () => {
  const t = await pausedCase('divergence');
  await t.ap.resolvePause('c-1', 'dispute');
  assert.deepEqual(pauseCase(t).choices, ['end', 'withdraw'], 'while it is open: end (which keeps it) or withdraw');
  await assert.rejects(t.ap.resolvePause('c-1', 'resume'), (x) => x.status === 409 && x.code === 'dispute_open');
  await t.ap.onEvent('contract.dispute_resolved', { localId: LOCAL, contractId: 'c-1', state: 'paused', reason: 'accepted', dispute: { id: 'd-1', state: 'found_buyer', how: 'accepted' } });
  assert.deepEqual(pauseCase(t).choices, ['resume', 'resume_checkpoint', 'end']);
  assert.deepEqual(pauseCase(t).dispute, { id: 'd-1', state: 'found_buyer', how: 'accepted' });
  t.ap = t.make(); // a restart reads the case back from disk
  assert.deepEqual(pauseCase(t).dispute, { id: 'd-1', state: 'found_buyer', how: 'accepted' }, 'kept across a restart');
  await assert.rejects(t.ap.resolvePause('c-1', 'dispute'), (x) => x.status === 409 && x.code === 'not_disputable', 'one dispute per pause');
  await t.ap.resolvePause('c-1', 'resume');
  assert.equal(pauseCase(t), undefined);
});

test('owner round: with a dispute open, end keeps it and withdraw is its own choice (route and CLI)', async () => {
  const t = await pausedCase('divergence');
  await t.ap.resolvePause('c-1', 'dispute');
  await assert.rejects(t.ap.resolvePause('c-1', 'resume_checkpoint'), (x) => x.status === 409 && x.code === 'dispute_open' && /withdraw/.test(x.message));
  const api = startControlApi({}, {}, { port: 0, routes: approvalRoutes(t.ap), harnessByToken: () => null });
  await new Promise((res) => api.server.once('listening', res));
  const port = api.server.address().port;
  try {
    const out = [];
    await runApprovalsCommand('list', [], {}, { log: (l) => out.push(l) }, { port, token: api.token });
    assert.ok(out.some((l) => /end\|withdraw/.test(l)), out.join('\n'));
    await runApprovalsCommand('resolve', ['c-1', 'withdraw'], {}, { log: (l) => out.push(l) }, { port, token: api.token });
    assert.deepEqual(t.buyer.resolutions, [[LOCAL, 'dispute'], [LOCAL, 'withdraw']]);
    assert.ok(pauseCase(t), 'the case stays open: the contract is still paused');
    assert.equal(pauseCase(t).dispute.state, 'withdrawn');
    assert.deepEqual(pauseCase(t).choices, ['resume', 'resume_checkpoint', 'end'], 'and is not disputed again');
  } finally {
    await new Promise((res) => api.server.close(res));
  }
});

test('owner round: withdraw with no dispute open is refused before 1C', async () => {
  const t = await pausedCase('divergence');
  await assert.rejects(t.ap.resolvePause('c-1', 'withdraw'), (x) => x.status === 409 && x.code === 'no_dispute');
  assert.deepEqual(t.buyer.resolutions, [], 'nothing reached 1C');
  assert.ok(pauseCase(t), 'the case is still open');
});

test('owner round: end with a dispute open reaches 1C without any withdraw', async () => {
  const t = await pausedCase('divergence');
  await t.ap.resolvePause('c-1', 'dispute');
  await t.ap.resolvePause('c-1', 'end');
  assert.deepEqual(t.buyer.resolutions, [[LOCAL, 'dispute'], [LOCAL, 'end']]);
  assert.equal(pauseCase(t), undefined);
});

// ── Fable fix A2: a count difference is never resumed by a plain "resume" ──
const GAP_LEDGER = () => ({ acc: { units: 12, priceSats: '1200' }, pending: [], own: { units: 10 } });

test('fix A2: a count difference offers resume_accept_seller_count, labelled with the seller\'s count, in place of plain resume', async () => {
  const t = await pausedCase('divergence');
  t.buyer.contracts[0].ledger = GAP_LEDGER();
  let e = pauseCase(t);
  assert.deepEqual(e.choices, ['resume_accept_seller_count', 'resume_checkpoint', 'end', 'dispute']);
  assert.deepEqual(e.countGap, { ownUnits: 10, sellerUnits: 12, extraUnits: 2 });
  assert.deepEqual(e.labels, {
    resume_accept_seller_count: 'Resume and accept the seller\'s count: 12 units, 2 more than yours',
    resume_checkpoint: 'Resume from the seller\'s checkpoint: 12 units, 2 more than yours',
  });
  // A receipt further on (not yet settled in order) is the seller's count too.
  t.buyer.contracts[0].ledger.pending = [{ cumUnits: 15, per: 3, cumPriceSats: '1500', priceSats: '300' }];
  e = pauseCase(t);
  assert.equal(e.labels.resume_accept_seller_count, 'Resume and accept the seller\'s count: 15 units, 5 more than yours');
  // After a finding for the buyer the count is still the seller's: the choice is still the explicit one.
  await t.ap.resolvePause('c-1', 'dispute');
  await t.ap.onEvent('contract.dispute_resolved', { localId: LOCAL, contractId: 'c-1', state: 'paused', reason: 'accepted', dispute: { id: 'd-1', state: 'found_buyer', how: 'accepted' } });
  assert.deepEqual(pauseCase(t).choices, ['resume_accept_seller_count', 'resume_checkpoint', 'end']);
  await t.ap.resolvePause('c-1', 'resume_accept_seller_count');
  assert.deepEqual(t.buyer.resolutions, [[LOCAL, 'dispute'], [LOCAL, 'resume_accept_seller_count']]);
  assert.equal(pauseCase(t), undefined);
});

test('2B Task 4 fix round 2: a receipt stopped for its answer (kept out of the settled count) is still the seller\'s count', async () => {
  const t = await pausedCase('receipt_result_hash', { counts: { buyerUnits: 10, sellerUnits: 11 } });
  t.buyer.contracts[0].ledger = { acc: { units: 10, priceSats: '1000' }, pending: [], own: { units: 10 }, stopped: { cumUnits: 11, cumPriceSats: '1100' } };
  const e = pauseCase(t);
  assert.deepEqual(e.choices, ['resume_accept_seller_count', 'resume_checkpoint', 'end', 'dispute']);
  assert.deepEqual(e.countGap, { ownUnits: 10, sellerUnits: 11, extraUnits: 1 });
  assert.equal(e.labels.resume_accept_seller_count, 'Resume and accept the seller\'s count: 11 units, 1 more than yours');
});

test('fix A2: no count difference: plain resume, no label', async () => {
  const t = await pausedCase('divergence');
  t.buyer.contracts[0].ledger = { acc: { units: 10, priceSats: '1000' }, pending: [], own: { units: 10 } };
  const e = pauseCase(t);
  assert.deepEqual(e.choices, ['resume', 'resume_checkpoint', 'end', 'dispute']);
  assert.equal(e.countGap, undefined);
  assert.equal(e.labels, undefined);
});

test('fix A2: a resume the engine refuses for a count difference answers 409 confirm_seller_count with the three numbers (route and CLI); acceptSellerCount passes', async () => {
  const t = await pausedCase('receipt_skipped', { counts: {} });
  t.buyer.contracts[0].ledger = GAP_LEDGER();
  const seen = [];
  t.buyer.pauseResolution = async (id, choice, opts) => {
    seen.push([id, choice, opts || null]);
    if (choice === 'resume' && !(opts && opts.acceptSellerCount)) {
      throw Object.assign(new Error('The seller counts 12 units, 2 more than your 10'), { code: 'confirm_seller_count', ownUnits: 10, sellerUnits: 12, extraUnits: 2 });
    }
    return { state: 'active' };
  };
  await assert.rejects(t.ap.resolvePause('c-1', 'resume'), (x) => x.status === 409 && x.code === 'confirm_seller_count' && x.ownUnits === 10 && x.sellerUnits === 12 && x.extraUnits === 2);
  assert.ok(pauseCase(t), 'the case stays open');
  const api = startControlApi({}, {}, { port: 0, routes: approvalRoutes(t.ap), harnessByToken: () => null });
  await new Promise((res) => api.server.once('listening', res));
  const port = api.server.address().port;
  const call = (method, p, token, body) => new Promise((res, rej) => {
    const data = body !== undefined ? JSON.stringify(body) : null;
    const rq = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Authorization: `Bearer ${token}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (rs) => {
      let s = ''; rs.on('data', (c) => { s += c; }); rs.on('end', () => res({ status: rs.statusCode, body: s ? JSON.parse(s) : null }));
    });
    rq.on('error', rej); if (data) rq.write(data); rq.end();
  });
  try {
    const r = await call('POST', '/v1/owner/contracts/c-1/pause-resolution', api.token, { choice: 'resume' });
    assert.equal(r.status, 409);
    assert.deepEqual({ code: r.body.code, ownUnits: r.body.ownUnits, sellerUnits: r.body.sellerUnits, extraUnits: r.body.extraUnits },
      { code: 'confirm_seller_count', ownUnits: 10, sellerUnits: 12, extraUnits: 2 });
    const out = [];
    await runApprovalsCommand('list', [], {}, { log: (l) => out.push(l) }, { port, token: api.token });
    assert.ok(out.some((l) => l.includes('resume_accept_seller_count') && l.includes('Resume and accept the seller\'s count: 12 units, 2 more than yours')), out.join('\n'));
    await assert.rejects(runApprovalsCommand('resolve', ['c-1', 'resume'], {}, { log: () => {} }, { port, token: api.token }), /12 units/);
    const ok = await call('POST', '/v1/owner/contracts/c-1/pause-resolution', api.token, { choice: 'resume', acceptSellerCount: true });
    assert.equal(ok.status, 200);
    assert.deepEqual(seen.at(-1), [LOCAL, 'resume', { acceptSellerCount: true }]);
    assert.equal(pauseCase(t), undefined);
  } finally {
    await new Promise((res) => api.server.close(res));
  }
});

test('fix A5: an unknown payment in the queue names the seller it went to (the web asks before "not sent")', async () => {
  const t = setup();
  t.buyer.contracts = [{ nonce: LOCAL, id: 'c-1', seller: SELLER, role: 'buyer', pay: 'RPay', topups: [{ amount: '1.5', fee: '0.075', txid: null, unknown: true }] }];
  const q = t.ap.queue().filter((e) => e.type === 'payment');
  assert.equal(q.length, 1);
  assert.deepEqual({ kind: q[0].kind, amount: q[0].amount, seller: q[0].seller }, { kind: 'topup', amount: '1.5', seller: SELLER });
});

// ── Fable fix A3: a pause case leaves the queue when its contract ends by any path ──
test('fix A3: the contract\'s ended event closes its open pause case (contract_ended), whoever ended it', async () => {
  for (const reason of ['buyer', 'term', 'seller_revoked']) {
    const t = await pausedCase('divergence');
    assert.ok(pauseCase(t));
    await t.ap.onEvent('contract.ended', { localId: LOCAL, contractId: 'c-1', state: 'ended', reason });
    assert.equal(pauseCase(t), undefined, `${reason}: off the queue`);
    const file = JSON.parse(fs.readFileSync(path.join(t.dir, 'pauses', `pause_${LOCAL.slice(0, 16)}.json`), 'utf8'));
    assert.deepEqual({ state: file.state, resolution: file.resolution }, { state: 'resolved', resolution: 'contract_ended' });
    assert.ok(file.resolvedAt);
    t.ap = t.make();
    assert.equal(pauseCase(t), undefined, 'and after a restart');
    assert.deepEqual(t.buyer.resolutions, [], 'nothing asked of 1C');
  }
  // Another contract's end leaves this case alone.
  const t = await pausedCase('divergence');
  await t.ap.onEvent('contract.ended', { localId: 'cd'.repeat(32), contractId: 'c-2', state: 'ended', reason: 'term' });
  assert.ok(pauseCase(t));
});

test('fix A3: the queue never lists a pause case whose contract is not live', async () => {
  const t = await pausedCase('divergence');
  assert.ok(pauseCase(t));
  t.live = (localId) => localId !== LOCAL;
  assert.equal(pauseCase(t), undefined);
  t.live = null;
  assert.ok(pauseCase(t), 'only hidden: the case itself is untouched');
});

test('fix A2: resume_checkpoint past the buyer\'s count answers 409 confirm_seller_count (route and CLI); --accept-seller-count passes it', async () => {
  const t = await pausedCase('receipt_skipped', { counts: {} });
  t.buyer.contracts[0].ledger = GAP_LEDGER();
  const seen = [];
  t.buyer.pauseResolution = async (id, choice, opts) => {
    seen.push([id, choice, opts || null]);
    if (choice === 'resume_checkpoint' && !(opts && opts.acceptSellerCount)) {
      throw Object.assign(new Error('The seller counts 12 units, 2 more than your 10: its checkpoint signs its count'), { code: 'confirm_seller_count', ownUnits: 10, sellerUnits: 12, extraUnits: 2 });
    }
    return { state: 'active' };
  };
  assert.deepEqual(pauseCase(t).choices, ['resume_accept_seller_count', 'resume_checkpoint', 'end']);
  const api = startControlApi({}, {}, { port: 0, routes: approvalRoutes(t.ap), harnessByToken: () => null });
  await new Promise((res) => api.server.once('listening', res));
  const port = api.server.address().port;
  try {
    const out = [];
    await runApprovalsCommand('list', [], {}, { log: (l) => out.push(l) }, { port, token: api.token });
    assert.ok(out.some((l) => l.includes('resume_checkpoint: Resume from the seller\'s checkpoint: 12 units, 2 more than yours') && l.includes('--accept-seller-count')), out.join('\n'));
    await assert.rejects(runApprovalsCommand('resolve', ['c-1', 'resume_checkpoint'], {}, { log: () => {} }, { port, token: api.token }), /12 units/);
    assert.ok(pauseCase(t), 'the case stays open');
    await runApprovalsCommand('resolve', ['c-1', 'resume_checkpoint'], { acceptSellerCount: true }, { log: () => {} }, { port, token: api.token });
    assert.deepEqual(seen.map((x) => x[2]), [null, { acceptSellerCount: true }]);
    assert.equal(pauseCase(t), undefined);
  } finally {
    await new Promise((res) => api.server.close(res));
  }
});

// ── 2B Task 5: a data contract on one dataset, through the queue ──────────────────────────────────────────────────
// A data request names one dataset of the seller's catalog (datasetId). It is priced and bound by that dataset's record
// at Junction41 (GET /v1/datasets/:seller/:datasetId), never the listing's services row. Data contract terms do not carry
// the dataset id, so two datasets of one seller with the same terms share a termsHash: the approval's binding carries the
// dataset it was read from, and 1C is asked for exactly that dataset, or not at all.
const { parseContractTerms, termsHash: termsHashOf } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
const DATA_RAW = { modes: ['metered_term', 'pass'], unit: 'query', unitPrice: '0.001', minDeposit: '1', termOptions: [{ days: 30, passPrice: '2' }], fairUse: { dailyUnits: 100 }, capacity: { maxContracts: 10, maxConcurrent: 2 } };
const DATA_HASH = termsHashOf(parseContractTerms(DATA_RAW, 'data'));
const OTHER_SELLER = 'iSecondSeLLerxxxxxxxxxxxxxxxxxxxxx';
const dataListing = (over = {}) => ({
  id: 'svc-data-1', name: 'Orchard <i>data</i>', verusId: SELLER, serviceType: 'dataset', sovguard: false, termsHash: null, contractTerms: null, currency: 'VRSCTEST', ...over,
});
const dsRecord = (id, over = {}) => ({
  seller: SELLER, sellerName: 'orchard', datasetId: id, title: id, description: '', rows: 3, bytes: 10, fields: [{ name: 'color', type: 'string' }],
  pricing: { currency: 'VRSCTEST', amount: '0.0001' }, contractTerms: DATA_RAW, contractTermsHash: DATA_HASH, serviceId: 'svc-data-1', catalogState: 'verified', ...over,
});
/** setup() with a dataset listing and Junction41's records for two datasets, `orchard` and `pears`, on the same terms. */
function setupData(o = {}) {
  const t = setup(o);
  t.dataSvc = dataListing();
  t.records = new Map([['orchard', dsRecord('orchard')], ['pears', dsRecord('pears')]]);
  t.datasetCalls = [];
  const getService = t.client.getService;
  t.client.getService = async (id) => (id === t.dataSvc.id ? t.dataSvc : getService(id));
  t.client.getDataset = async (seller, id) => {
    t.datasetCalls.push([seller, id]);
    const r = seller === SELLER ? t.records.get(id) : null;
    if (!r) throw Object.assign(new Error('No such dataset for sale'), { statusCode: 404, code: 'DATASET_NOT_FOUND' });
    return r;
  };
  return t;
}
const dataAsk = (over = {}) => ({
  kind: 'data', datasetId: 'orchard', seller: SELLER, listingId: 'svc-data-1', mode: 'metered_term', term: 30, budget: '5', purpose: 'orchard stats', ...over,
});
const dataRule = (over = {}) => ({ effect: 'allow', kind: 'data', seller: 'any', listing: 'any', modes: ['metered_term', 'pass'], maxTotal: '10', dailyCap: '50', ...over });

test('2B Task 5: a data request names its dataset; one without it, or another kind naming one, is a 400 and queues nothing', async () => {
  const t = setupData();
  for (const [name, body] of [
    ['no datasetId', dataAsk({ datasetId: undefined })],
    ['null', dataAsk({ datasetId: null })],
    ['the text\'s "no dataset"', dataAsk({ datasetId: '-' })],
    ['not a dataset id', dataAsk({ datasetId: 'Orchard 2026' })],
    ['too long', dataAsk({ datasetId: 'a'.repeat(49) })],
    ['not text', dataAsk({ datasetId: 7 })],
    ['a model request naming a dataset', ask({ datasetId: 'orchard' })],
    ['a compute request naming a dataset', ask({ kind: 'compute', datasetId: 'orchard' })],
  ]) {
    await assert.rejects(t.ap.submit('h1', body), (e) => e.status === 400 && e.code === 'bad_request' && /dataset/i.test(e.message), name);
  }
  assert.deepEqual(t.ap.list(), [], 'no request was made');
  assert.deepEqual(t.datasetCalls, [], 'nothing was looked up');
  assert.equal(t.buyer.calls.length, 0);
});

test('2B Task 5: a data request queues like a model request, priced and bound by its dataset\'s record, and begins as data on that dataset', async () => {
  const t = setupData();
  const r = await t.ap.submit('h1', dataAsk());
  assert.equal(r.state, 'pending_approval');
  assert.deepEqual(t.datasetCalls, [[SELLER, 'orchard']], 'the dataset\'s own record is read');
  const e = t.ap.queue()[0];
  assert.deepEqual(e.asked, {
    kind: 'data', datasetId: 'orchard', seller: SELLER, listingId: 'svc-data-1', listingName: 'Orchard &lt;i&gt;data&lt;/i&gt;', mode: 'metered_term', term: 30, budget: '5',
  });
  assert.deepEqual(e.price, { unitPrice: '0.001', firstPayment: '1.05', currency: 'VRSCTEST' }, 'the record\'s terms (minDeposit 1) and its pricing currency');
  assert.equal(e.queueReason, 'no_rule');
  const stored = t.ap.get(r.requestId);
  assert.deepEqual(stored.binding, { termsHash: DATA_HASH, payAddress: null, datasetId: 'orchard' }, 'the binding names the dataset it was read from');
  assert.equal(stored.alias, 'orchard', 'a data chain is named for its dataset unless the harness names it');
  assert.deepEqual(stored.models, []);
  const v = await t.ap.approve(r.requestId);
  assert.equal(v.state, 'in_progress');
  assert.equal(t.buyer.calls.length, 1);
  const c = t.buyer.calls[0];
  assert.deepEqual([c.kind, c.datasetId, c.listingId, c.seller, c.mode, c.term, c.budget], ['data', 'orchard', 'svc-data-1', SELLER, 'metered_term', 30, '5']);
  assert.deepEqual(c.binding, { termsHash: DATA_HASH, payAddress: null }, '1C gets the record\'s own terms hash as its binding');
  assert.equal(c.purpose, undefined, 'purpose never reaches 1C');
  // A model request begins as model, naming no dataset: the kind is passed, never left to 1C's default.
  const m = await t.ap.submit('h1', ask());
  await t.ap.approve(m.requestId);
  assert.equal(t.buyer.calls[1].kind, 'model');
  assert.ok(!('datasetId' in t.buyer.calls[1]), 'a model purchase names no dataset');
  // A pass is priced from the record's term options; a listing's pay address is bound.
  t.dataSvc = dataListing({ payAddress: 'RPayAddressxxxxxxxxxxxxxxxxxxxxxxx' });
  const p = await t.ap.submit('h1', dataAsk({ mode: 'pass', alias: 'orchard-pass' }));
  assert.deepEqual(t.ap.queue().find((x) => x.id === p.requestId).price, { unitPrice: '0.001', firstPayment: '2.1', currency: 'VRSCTEST' });
  assert.deepEqual(t.ap.get(p.requestId).binding, { termsHash: DATA_HASH, payAddress: 'RPayAddressxxxxxxxxxxxxxxxxxxxxxxx', datasetId: 'orchard' });
  // The buy list decides a data request by kind data: an allow rule for data starts it at once.
  t.buylists.put('h1', [dataRule()]);
  const a = await t.ap.submit('h1', dataAsk({ datasetId: 'pears' }));
  assert.equal(a.state, 'in_progress');
  assert.deepEqual([t.buyer.calls[2].kind, t.buyer.calls[2].datasetId], ['data', 'pears']);
  // A rule for model does not cover data.
  t.buylists.put('h1', [{ ...dataRule(), kind: 'model' }]);
  assert.equal((await t.ap.submit('h1', dataAsk({ alias: 'third' }))).state, 'pending_approval');
});

test('2B Task 5: the approval pins its dataset — two datasets on the same terms share a termsHash, and an approval for one never begins the other', async () => {
  const t = setupData();
  assert.equal(t.records.get('orchard').contractTermsHash, t.records.get('pears').contractTermsHash, 'the terms carry no dataset id');
  // (1) Approved for orchard; the record read back names pears (a restart reads it from disk): refused, 1C never asked.
  const r = await t.ap.submit('h1', dataAsk());
  const file = path.join(t.dir, 'requests', `${r.requestId}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), datasetId: 'pears' }));
  t.ap = t.make();
  const v = await t.ap.approve(r.requestId);
  assert.deepEqual([v.state, v.reason], ['refused', 'binding_mismatch']);
  assert.equal(t.buyer.calls.length, 0, 'nothing reached 1C');
  assert.ok(t.events.some((x) => x.type === 'request.refused' && x.data.requestId === r.requestId && x.data.reason === 'binding_mismatch'));
  // (2) Approved for orchard and handed to 1C, which did not take it yet; 1C's record for that localId names pears: the
  // approval is not asked again (refused), and 1C is not asked for it.
  const t2 = setupData();
  const real = t2.buyer.requestContract;
  t2.buyer.requestContract = (o) => { t2.buyer.calls.push(o); throw new Error('1C is starting'); };
  const r2 = await t2.ap.submit('h1', dataAsk());
  const v2 = await t2.ap.approve(r2.requestId);
  assert.equal(v2.state, 'approved');
  assert.deepEqual([t2.buyer.calls.length, t2.buyer.calls[0].datasetId], [1, 'orchard'], 'asked for the approved dataset');
  t2.buyer.requestContract = real;
  t2.buyer.contracts = [{ nonce: v2.localId, role: 'buyer', kind: 'data', datasetId: 'pears', step: 'check' }];
  t2.ap.retryApproved();
  assert.deepEqual([t2.ap.get(r2.requestId).state, t2.ap.get(r2.requestId).reason], ['refused', 'binding_mismatch']);
  assert.equal(t2.buyer.calls.length, 1, '1C was not asked again');
  // The same, with 1C's record on the approved dataset: asked again with the same localId (never a second purchase).
  const t3 = setupData();
  t3.buyer.requestContract = (o) => { t3.buyer.calls.push(o); throw new Error('1C is starting'); };
  const r3 = await t3.ap.submit('h1', dataAsk());
  const v3 = await t3.ap.approve(r3.requestId);
  t3.buyer.requestContract = (o) => { t3.buyer.calls.push(o); return { localId: o.localId }; };
  t3.buyer.contracts = [{ nonce: v3.localId, role: 'buyer', kind: 'data', datasetId: 'orchard', step: 'check' }];
  t3.ap.retryApproved();
  assert.equal(t3.ap.get(r3.requestId).state, 'in_progress');
  assert.deepEqual(t3.buyer.calls.map((c) => [c.localId, c.datasetId]), [[v3.localId, 'orchard'], [v3.localId, 'orchard']]);
  // (3) Each request begins on its own dataset: an allow rule, one request per dataset.
  const t4 = setupData();
  t4.buylists.put('h1', [dataRule()]);
  await t4.ap.submit('h1', dataAsk());
  await t4.ap.submit('h1', dataAsk({ datasetId: 'pears' }));
  assert.deepEqual(t4.buyer.calls.map((c) => [c.kind, c.datasetId, c.binding.termsHash]), [['data', 'orchard', DATA_HASH], ['data', 'pears', DATA_HASH]]);
});

test('2B Task 5: submit refuses a data request it cannot buy as named, before anything is queued', async () => {
  for (const [name, change, over, reason] of [
    ['no such dataset for sale', (t) => t.records.delete('orchard'), {}, 'kind_not_available'],
    ['a dataset with no contract terms', (t) => t.records.set('orchard', dsRecord('orchard', { contractTerms: null, contractTermsHash: null })), {}, 'kind_not_available'],
    ['terms that are not data terms', (t) => t.records.set('orchard', dsRecord('orchard', { contractTerms: { modes: ['per_request'], unit: 'token', unitPrice: '1' } })), {}, 'kind_not_available'],
    ['a data request on a model listing', () => {}, { listingId: 'svc-model-1' }, 'kind_not_available'],
    ['a dataset sold on another listing', (t) => t.records.set('orchard', dsRecord('orchard', { serviceId: 'svc-data-2' })), {}, 'invalid_request'],
    ['a record that is not the dataset asked', (t) => t.records.set('orchard', dsRecord('pears')), {}, 'kind_not_available'],
    ['a listing of another seller', (t) => { t.dataSvc = dataListing({ verusId: OTHER_SELLER }); }, {}, 'seller_mismatch'],
    ['a listing that needs SovGuard', (t) => { t.dataSvc = dataListing({ sovguard: true }); }, {}, 'sovguard_v2_unavailable'],
    ['no price for the mode', () => {}, { mode: 'pass', term: 7 }, 'kind_not_available'],
  ]) {
    const t = setupData();
    change(t);
    const r = await t.ap.submit('h1', dataAsk(over));
    assert.deepEqual([r.state, r.reason], ['refused', reason], name);
    assert.deepEqual(t.ap.queue(), [], name);
    assert.equal(t.buyer.calls.length, 0, name);
  }
  // Compute and agent are still not bought.
  const t = setupData();
  assert.deepEqual(await t.ap.submit('h1', ask({ kind: 'compute' })).then((r) => [r.state, r.reason]), ['refused', 'kind_not_available']);
});

test('2B Task 5: a data contract whose terms changed goes back to the owner with its dataset\'s new terms, still on that dataset', async () => {
  const t = setupData();
  t.buylists.put('h1', [dataRule()]);
  const r = await t.ap.submit('h1', dataAsk());
  const { localId } = t.ap.get(r.requestId);
  const raw = { ...DATA_RAW, unitPrice: '0.002' };
  const hash = termsHashOf(parseContractTerms(raw, 'data'));
  t.records.set('orchard', dsRecord('orchard', { contractTerms: raw, contractTermsHash: hash }));
  t.datasetCalls.length = 0;
  await t.buyer.finish(localId, 'binding_mismatch');
  const back = t.ap.get(r.requestId);
  assert.equal(back.state, 'pending_approval');
  assert.deepEqual(back.termsChanged, { from: DATA_HASH, to: hash });
  assert.deepEqual(back.binding, { termsHash: hash, payAddress: null, datasetId: 'orchard' });
  assert.equal(back.price.unitPrice, '0.002');
  assert.deepEqual(t.datasetCalls, [[SELLER, 'orchard']], 'its own dataset\'s record, not the listing\'s row');
  await t.ap.approve(r.requestId);
  const last = t.buyer.calls[t.buyer.calls.length - 1];
  assert.deepEqual([last.kind, last.datasetId, last.binding.termsHash], ['data', 'orchard', hash]);
  // A dataset withdrawn meanwhile: refused (nothing to show the owner).
  const t2 = setupData();
  t2.buylists.put('h1', [dataRule()]);
  const r2 = await t2.ap.submit('h1', dataAsk());
  t2.records.delete('orchard');
  await t2.buyer.finish(t2.ap.get(r2.requestId).localId, 'binding_mismatch');
  assert.deepEqual([t2.ap.get(r2.requestId).state, t2.ap.get(r2.requestId).reason], ['refused', 'binding_mismatch']);
});

test('2B Task 5: the owner\'s approvals list names the dataset a data request asks for', async () => {
  const t = setupData();
  await t.ap.submit('h1', dataAsk());
  await t.ap.submit('h1', ask());
  const api = startControlApi({}, {}, { port: 0, routes: approvalRoutes(t.ap), harnessByToken: () => null });
  await new Promise((res) => api.server.once('listening', res));
  const port = api.server.address().port;
  try {
    const out = [];
    await runApprovalsCommand('list', [], {}, { log: (l) => out.push(l) }, { port, token: api.token });
    assert.ok(out.some((l) => / data dataset orchard metered_term/.test(l)), out.join('\n'));
    assert.ok(out.some((l) => / model metered_term/.test(l) && !/dataset/.test(l)), out.join('\n'));
  } finally {
    api.server.closeAllConnections?.();
    await new Promise((r) => api.server.close(r));
  }
});

test('2B Task 5 round 1: "Approve and add rule" pins the rule to the approved dataset; an override cannot unpin it; "Deny and add rule" stays listing-wide', async () => {
  const t = setupData();
  const a = await t.ap.submit('h1', dataAsk());
  assert.equal(a.state, 'pending_approval');
  await t.ap.approve(a.requestId, { addRule: true });
  const [added] = t.buylists.get('h1');
  assert.deepEqual([added.effect, added.kind, added.seller, added.listing, added.dataset], ['allow', 'data', SELLER, 'svc-data-1', 'orchard']);
  // Another dataset of the same listing asks again; the same dataset is allowed.
  const pears = await t.ap.submit('h1', dataAsk({ datasetId: 'pears', alias: 'pears' }));
  assert.deepEqual([pears.state, t.ap.get(pears.requestId).queueReason], ['pending_approval', 'no_rule']);
  assert.equal((await t.ap.submit('h1', dataAsk({ alias: 'orchard-2' }))).state, 'in_progress');
  // An override (the owner's rule fields) cannot take the dataset off or move it.
  await t.ap.approve(pears.requestId, { addRule: { dataset: null, maxTotal: '7' } });
  assert.deepEqual([t.buylists.get('h1')[0].dataset, t.buylists.get('h1')[0].maxTotal], ['pears', '7']);
  const t2 = setupData();
  const b = await t2.ap.submit('h1', dataAsk());
  await t2.ap.approve(b.requestId, { addRule: { dataset: 'pears' } });
  assert.equal(t2.buylists.get('h1')[0].dataset, 'orchard');
  // A model request's rule names no dataset.
  const m = await t2.ap.submit('h1', ask());
  await t2.ap.approve(m.requestId, { addRule: true });
  assert.equal(t2.buylists.get('h1')[0].dataset, null);
  // Deny and add rule: the whole listing, every dataset on it.
  const t3 = setupData();
  const c = await t3.ap.submit('h1', dataAsk({ datasetId: 'pears' }));
  await t3.ap.deny(c.requestId, { addDenyRule: true });
  assert.deepEqual([t3.buylists.get('h1')[0].effect, t3.buylists.get('h1')[0].dataset], ['deny', null]);
  assert.deepEqual(await t3.ap.submit('h1', dataAsk()).then((r) => [r.state, r.reason]), ['refused', 'deny_rule']);
});

test('2B Task 5 round 1: a hand-written data rule without a dataset allows every dataset of its listing', async () => {
  const t = setupData();
  t.buylists.put('h1', [dataRule({ seller: SELLER, listing: 'svc-data-1' })]);
  assert.equal((await t.ap.submit('h1', dataAsk())).state, 'in_progress');
  assert.equal((await t.ap.submit('h1', dataAsk({ datasetId: 'pears', alias: 'pears' }))).state, 'in_progress');
  t.buylists.put('h1', [dataRule({ seller: SELLER, dataset: 'orchard' })]);
  assert.equal((await t.ap.submit('h1', dataAsk({ datasetId: 'pears', alias: 'pears-2' }))).state, 'pending_approval', 'a pinned rule does not');
});
