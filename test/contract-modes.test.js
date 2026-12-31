'use strict';
// Owner ruling 2026-12-16: only passes are sold before launch. The two prepaid modes are switched off where a contract is
// newly sold, bought or renewed (src/contract-modes.js, J41_CONTRACT_MODES); what is already published still loads and
// hashes, and a contract already running goes on as before. Every check here goes through the module that calls the
// switch, so a call that is taken out fails a test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-modes-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { soldModes, modeSold, unsoldModes, soldText, NOT_SOLD, OFF } = require('../src/contract-modes');
const { keyOf } = require('./helpers/key-of');
const { planTerms, termsFromFlags, runListingTerms } = require('../src/access-contract-terms');
const { sellerListing } = require('../src/access-contract-runtime');
const { buildLocalCatalog, runDatasetsPublish, runDatasetsList } = require('../src/datasets-cli');
const { catalogPathFor } = require('../src/data-setup');
const { validateCatalog } = require('../src/dataset-catalog');
const { services: SERVICES_KEY } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js').VDXF_KEYS.agent;
const { matchRule, createBuyLists, createRuleSpend, runBuylistCommand } = require('../src/harness-buylist');
const { createApprovals } = require('../src/harness-approvals');
const { createAutoRenew } = require('../src/harness-renew');
const { createHarnessEvents } = require('../src/harness-events');
const { createFrontDoor } = require('../src/harness-frontdoor');
const { catalogView, datasetCatalogView } = require('../src/harness-api');
const { startControlApi } = require('../src/control-api');
const SP = require('../src/spend-policy');
const { parseContractTerms, termsHash } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
const { makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { world, SELLER, TERMS_HASH, DATA_LISTING, dataTermsOf, dataRecordOf } = require('./helpers/seller-world');
const { buyerWorld, activeWorld, ask, TERMS } = require('./helpers/buyer-world');

const PASSES_ONLY = 'Junction41 sells passes only for now: one set price for a number of days.';
const PREPAID = ['per_request', 'metered_term'];
const ALL = 'per_request,metered_term,pass';
const flush = () => new Promise((r) => setImmediate(r));
const tmp = (name) => fs.mkdtempSync(path.join(TEST_HOME, `${name}-`));

/** The switch, for the length of `fn`: undefined is the default, as when the variable is not set. */
async function withModes(value, fn) {
  const was = process.env.J41_CONTRACT_MODES;
  if (value === undefined) delete process.env.J41_CONTRACT_MODES; else process.env.J41_CONTRACT_MODES = value;
  try { return await fn(); } finally {
    if (was === undefined) delete process.env.J41_CONTRACT_MODES; else process.env.J41_CONTRACT_MODES = was;
  }
}
// Passes are named, unless a test says otherwise. With nothing named there are no contracts: the last part of this file.
test.beforeEach(() => { process.env.J41_CONTRACT_MODES = 'pass'; SP._resetDispatcherRateLimit(false); });

// ── the switch ───────────────────────────────────────────────────────────────────────────────────────────────────
test('only what is named is sold: with nothing named, or no mode by that name, nothing is', async () => {
  for (const [value, sold] of [
    [undefined, []], ['', []], [' , ,', []], ['metered,prepaid', []], ['PASS', []],
    ['pass', ['pass']], ['pass, metered_term', ['metered_term', 'pass']], ['metered_term,nope', ['metered_term']], [ALL, ['per_request', 'metered_term', 'pass']],
  ]) {
    await withModes(value, () => {
      assert.deepEqual(soldModes(), sold, String(value));
      assert.equal(modeSold('pass'), sold.includes('pass'), String(value));
    });
  }
  assert.deepEqual(unsoldModes(['pass', 'metered_term', 'nope', 'per_request']), PREPAID);
  assert.deepEqual([unsoldModes(['pass']), unsoldModes(undefined), unsoldModes('metered_term')], [[], [], []]);
  assert.equal(soldText(), PASSES_ONLY);
  await withModes('pass,metered_term', () => assert.equal(soldText(), 'Contracts are sold only as metered_term or pass for now.'));
});

// ── the seller's terms ───────────────────────────────────────────────────────────────────────────────────────────
const MIXED = {
  modes: ['pass', 'metered_term'], unitPrice: '0.0001', termOptions: [{ days: 30, passPrice: '20' }], fairUse: { dailyUnits: 100000 },
  capacity: { maxContracts: 10, maxConcurrent: 8 }, minDeposit: '5', tokenizer: 'j41-utf8-4',
};
const PASS_TERMS = { modes: ['pass'], termOptions: [{ days: 30, passPrice: '20' }], fairUse: { dailyUnits: 100000 }, capacity: { maxContracts: 10, maxConcurrent: 8 } };
const MODEL = { name: 'duskseek', description: 'A model', serviceType: 'api-endpoint', pricing: [{ currency: 'VRSCTEST', price: '0.1' }], status: 'active' };
const identityWith = (services) => ({ identity: { name: 'seller', parent: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', primaryaddresses: ['RTestOnly'], minimumsignatures: 1,
  contentmultimap: { [SERVICES_KEY]: [makeSubDD(SERVICES_KEY, JSON.stringify(services))] } } });

test('listing terms: a mode that is not sold is refused from the flags, naming it and what to use instead', async () => {
  for (const [modes, named] of [['metered_term', /metered_term/], ['pass,per_request', /per_request/], ['per_request,metered_term', /per_request and metered_term/]]) {
    const t = termsFromFlags({ modes, price: '0.0001', terms: '30:20', capacity: '10/8', dailyUnits: '1000', tokenizer: 'j41-utf8-4' });
    assert.deepEqual([t.ok, t.code], [false, NOT_SOLD], modes);
    assert.match(t.message, named);
    assert.ok(t.message.includes(PASSES_ONLY), t.message);
    assert.match(t.message, /--modes pass .*--terms/);
    await withModes(ALL, () => assert.equal(termsFromFlags({ modes, price: '0.0001', terms: '30:20', capacity: '10/8', dailyUnits: '1000' }).ok, true));
  }
  assert.equal(termsFromFlags({ modes: 'pass', terms: '30:20', capacity: '10/8', dailyUnits: '1000' }).ok, true);
  const none = termsFromFlags({ capacity: '10/8' });
  assert.match(none.message, /--modes is required: pass/);
  assert.doesNotMatch(none.message, /metered_term|per_request/);
});

test('listing terms: the write itself refuses a mode that is not sold, and nothing is built or sent', async () => {
  const calls = [];
  const client = new Proxy({}, { get: (_, name) => async () => { calls.push(name); return name === 'getIdentityRaw' ? { data: identityWith([MODEL]) } : {}; } });
  const r = await runListingTerms({ client, key: keyOf({ wif: 'none' }, { buildIdentityUpdate: async () => { calls.push('build'); return '00'; } }), verusId: 'iSeller', name: 'duskseek', raw: MIXED,
    expiryForIdentity: (t) => t });
  assert.deepEqual([r.ok, r.code], [false, NOT_SOLD]);
  assert.match(r.message, /metered_term.*Nothing was written/);
  assert.deepEqual(calls.filter((c) => c !== 'getIdentityRaw'), []);
  assert.equal(planTerms(identityWith([MODEL]), { name: 'duskseek', raw: PASS_TERMS }).ok, true);
  // Terms already on the listing that name a metered mode are replaced by pass terms like any others.
  const over = planTerms(identityWith([{ ...MODEL, contractTerms: MIXED }]), { name: 'duskseek', raw: PASS_TERMS });
  assert.equal(over.ok, true, over.message);
  assert.deepEqual(over.after.contractTerms, PASS_TERMS);
});

test('terms already published with a metered mode beside pass still load, with the hash they had', async () => {
  const client = { getService: async () => ({ name: 'duskseek' }), getIdentityRaw: async () => ({ data: identityWith([{ ...MODEL, contractTerms: MIXED }]) }) };
  const l = await sellerListing({ client, iAddress: 'iSeller', payAddresses: ['iSeller'], listingId: 'svc-1' });
  assert.deepEqual(l.terms.modes, ['metered_term', 'pass']);
  assert.equal(l.termsHash, await withModes(ALL, () => termsHash(parseContractTerms(MIXED, 'model'))));
});

// ── a dataset's contract_terms ───────────────────────────────────────────────────────────────────────────────────
const DATA_MIXED = { modes: ['pass', 'metered_term'], unit: 'query', unitPrice: '0.001', termOptions: [{ days: 30, passPrice: '1' }], fairUse: { dailyUnits: 10 }, capacity: { maxContracts: 5, maxConcurrent: 2 } };
const { unitPrice: _price, ...DATA_PASS } = { ...DATA_MIXED, modes: ['pass'] };
function dataAgent(...terms) {
  const dir = tmp('data');
  fs.writeFileSync(path.join(dir, 'rows.json'), JSON.stringify({ items: [{ id: 1 }, { id: 2 }] }));
  const datasets = terms.map(([contract_terms, over], i) => ({ id: `set-${i}`, file: 'rows.json', title: `Set ${i}`, edition: 1, fields: [{ name: 'id', type: 'number' }],
    price: { currency: 'VRSCTEST', amount: '0.0001' }, contract_terms, ...over }));
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ kind: 'data', datasets }));
  return dir;
}

test('datasets publish: contract_terms in a mode that is not sold are refused before anything is read or written', async () => {
  const agentDir = dataAgent([DATA_PASS], [DATA_MIXED]);
  const calls = [];
  const client = new Proxy({}, { get: (_, name) => async () => { calls.push(name); return {}; } });
  const publish = () => runDatasetsPublish({ client, key: keyOf({ wif: 'none' }), verusId: 'iSeller', agentDir, listingType: 'dataset', expiryForIdentity: (t) => t });
  const r = await publish();
  assert.deepEqual([r.ok, r.code], [false, NOT_SOLD]);
  assert.match(r.message, /"set-1".*metered_term/);
  assert.ok(r.message.includes(PASSES_ONLY), r.message);
  assert.match(r.message, /"modes": \["pass"\].*Nothing was written/);
  assert.deepEqual(calls, []);
  assert.equal(fs.existsSync(catalogPathFor(agentDir)), false);
  // Switched on, the same terms go on to the identity.
  await withModes(ALL, async () => { assert.notEqual((await publish()).code, NOT_SOLD); assert.ok(calls.includes('getIdentityRaw')); });
  // A retired dataset is sold to nobody: its old terms do not hold up the others.
  assert.equal((await buildLocalCatalog({ agentDir: dataAgent([DATA_PASS], [DATA_MIXED, { status: 'retired' }]), forPublish: true })).ok, true);
});

test('the datasets publish preview (no --yes) refuses them too', () => {
  const id = 'modes-data';
  const agentDir = path.join(TEST_HOME, '.j41', 'dispatcher', 'agents', id);
  fs.mkdirSync(path.dirname(agentDir), { recursive: true });
  fs.renameSync(dataAgent([DATA_MIXED]), agentDir);
  const run = (env) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'datasets', 'publish', id], { env: { PATH: process.env.PATH, HOME: TEST_HOME, ...env }, stdio: 'pipe' }).toString() };
    } catch (e) { return { code: e.status, out: `${e.stdout}${e.stderr}` }; }
  };
  const off = run({ J41_CONTRACT_MODES: 'pass' });
  assert.equal(off.code, 1, off.out);
  assert.match(off.out, /CONTRACT_MODE_NOT_SOLD.*metered_term/);
  const on = run({ J41_CONTRACT_MODES: ALL });
  assert.equal(on.code, 0, on.out);
  assert.match(on.out, /Preview only/);
});

test('a catalog already published with a metered mode beside pass still validates, hashes and lists', async () => {
  const agentDir = dataAgent([DATA_MIXED]);
  const built = await buildLocalCatalog({ agentDir });
  assert.equal(built.ok, true, built.message);
  const v = validateCatalog(built.bytes);
  assert.deepEqual([v.ok, v.hash, v.datasets[0].contractTerms.modes], [true, built.hash, ['pass', 'metered_term']]);
  const l = await runDatasetsList({ client: { getIdentityRaw: async () => ({}), getMyDatasetCatalog: async () => null }, agentDir });
  assert.equal(l.local.hash, built.hash, JSON.stringify(l.local));
});

// ── the seller's answer to a request ─────────────────────────────────────────────────────────────────────────────
test('the seller refuses a request in a mode that is not sold, and accepts a pass on the same published terms', async () => {
  for (const make of ['request', 'dataRequest']) {
    const w = await world({ maxContracts: 5 });
    for (const mode of PREPAID) {
      const r = await w[make]({ mode, term: mode === 'per_request' ? null : 30 });
      assert.deepEqual(await w.engine.onContractRequested(r.record.id), { ok: false, reason: 'mode_not_sold' }, `${make} ${mode}`);
      assert.equal(w.store.get(r.nonce).state, 'refused');
    }
    assert.deepEqual(w.answers, [], 'Junction41 is sent no accept and no "full"');
    assert.ok(w.datasets.terms.modes.includes('metered_term'), 'the terms still name the modes that are off');
    const pass = await w[make]({ mode: 'pass' });
    assert.equal((await w.engine.onContractRequested(pass.record.id)).ok, true, make);
  }
});

test('a request the seller accepted before the modes went off is answered as it was', async () => {
  const w = await world();
  const r = await w.request();
  const accept = w.client.acceptContract;
  w.client.acceptContract = async () => { throw new Error('down'); };
  await withModes(ALL, async () => assert.equal((await w.engine.onContractRequested(r.record.id)).reason, 'send_failed'));
  w.client.acceptContract = accept;
  assert.deepEqual(await w.engine.onContractRequested(r.record.id), { ok: true, action: 'accepted' });
});

// ── the buyer's engine ───────────────────────────────────────────────────────────────────────────────────────────
test('the buyer signs nothing and stores nothing for a mode that is not sold; a pass is bought on the same terms', async () => {
  const t = await buyerWorld();
  for (const mode of PREPAID) {
    assert.throws(() => ask(t, { mode, term: mode === 'per_request' ? undefined : 30 }), (e) => e.code === NOT_SOLD && e.message === PASSES_ONLY, mode);
  }
  assert.deepEqual([t.store.list().length, t.signed.length, t.textCalls.length], [0, 0, 0]);
  const { localId } = ask(t, { mode: 'pass', deposit: undefined });
  assert.equal(await t.engine.whenDone(localId), 'active');
});

test('a purchase begun before the modes went off is stopped before it is signed; one already at Junction41 goes on', async () => {
  const t = await buyerWorld();
  const { localId } = await withModes(ALL, () => ask(t));
  assert.equal(await t.engine.whenDone(localId), 'kind_not_available');
  assert.equal(t.store.get(localId).outcomeReason, 'mode_not_sold');
  assert.deepEqual([t.signed.length, t.posts.length, t.sends.length], [0, 0, 0]);

  // The first post landed and its answer was lost; by the time it is looked up the modes are off.
  const u = await buyerWorld({ sleep: async () => { delete process.env.J41_CONTRACT_MODES; await flush(); } });
  u.losePostResponses = 1;
  process.env.J41_CONTRACT_MODES = ALL;
  const b = ask(u);
  assert.equal(await u.engine.whenDone(b.localId), 'active', u.store.get(b.localId).outcomeReason);
  assert.equal(modeSold('metered_term'), false, 'the modes went off meanwhile');
  assert.equal(u.posts.length, 1);
});

test('Junction41\'s own refusal of the mode is final at once, not tried again for 15 minutes', async () => {
  const refusal = () => { throw Object.assign(new Error(PASSES_ONLY), { statusCode: 400, code: NOT_SOLD }); };
  for (const route of ['getContractText', 'requestContract']) {
    const t = await buyerWorld();
    t.client[route] = async () => refusal();
    const { localId } = await withModes(ALL, async () => { const a = ask(t); await t.engine.whenDone(a.localId); return a; });
    const rec = t.store.get(localId);
    assert.deepEqual([rec.outcome, rec.outcomeReason], ['kind_not_available', 'mode_not_sold'], route);
    assert.equal(rec.finishedAt - rec.createdAt < 60, true, `${route}: ${rec.finishedAt - rec.createdAt} s`);
    assert.equal(t.sends.length, 0);
  }
});

test('a metered contract already running goes on: calls, a top-up, receipts, the end; it is not renewed', async () => {
  const t = await withModes(ALL, () => activeWorld());
  const call = () => t.engine.contractCall(t.localId, { method: 'POST', path: '/v1/chat/completions', headers: {}, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi there' }] }) });
  assert.equal((await call()).status, 200);
  const h = SP.loadSendHistory();
  for (const r of [...(h.global || []), ...Object.values(h.perJob || {}).flat()]) r.timestamp -= 60_000;
  SP.saveSendHistory(h);
  assert.equal((await t.engine.topUp(t.localId, '2')).reported, true);
  assert.equal((await call()).status, 200);
  const { ledger } = t.store.get(t.localId);
  assert.deepEqual([ledger.calls, ledger.deposits], [2, '3'], 'both calls are receipted and the top-up is credited');
  assert.deepEqual(t.bus.filter((e) => e.type === 'contract.paused'), []);
  const signed = t.signed.length;
  assert.throws(() => t.engine.renewContract(t.localId, { carryCredit: true }), (e) => e.code === NOT_SOLD);
  assert.equal(t.signed.length, signed);
  await t.engine.endContract(t.localId);
  assert.equal(t.w.records.get(t.id).state, 'ended');
  assert.ok(t.checkpoints.some((c) => c.id === t.id && /\|Final:1\|/.test(c.text)), 'the closing checkpoint the refund is worked out from');
});

// ── the buy list ─────────────────────────────────────────────────────────────────────────────────────────────────
const rule = (modes, over = {}) => ({ effect: 'allow', kind: 'model', seller: 'any', listing: 'any', modes, maxTotal: '10', dailyCap: '50', ...over });
const buy = (over = {}) => ({ kind: 'model', seller: SELLER, listingId: 'svc-model-1', mode: 'pass', term: 30, budget: '5', firstPayment: '2.1', ...over });

/** A buy list as it was written while every mode was sold. */
async function oldList(dir, rules) {
  const bl = createBuyLists({ dir });
  return withModes(ALL, () => bl.put('h1', rules)) && bl;
}

test('an existing rule naming a mode that is not sold loads, allows nothing in that mode, and says so in one line', async () => {
  const dir = tmp('bl');
  const bl = await oldList(dir, [rule(['metered_term'], { id: 'dead', listing: 'svc-a' }), rule(['metered_term', 'pass'], { id: 'both' })]);
  const rules = bl.get('h1');
  assert.deepEqual(rules.map((r) => r.modes), [['metered_term'], ['metered_term', 'pass']]);
  assert.deepEqual((({ decision, reason }) => [decision, reason])(matchRule(rules, buy({ mode: 'metered_term' }))), ['queue', 'mode_not_sold']);
  assert.equal(matchRule(rules, buy()).decision, 'allow', 'the pass half of the second rule still counts');
  // A rule that only named prepaid modes allowed no pass before, and allows none now: the request waits for the owner.
  assert.equal(matchRule(rules, buy({ listingId: 'svc-a' })).decision, 'queue');

  const out = [];
  await runBuylistCommand('show', ['h1'], {}, { log: (l) => out.push(String(l)) }, { dir });
  const notes = out.filter((l) => l.includes(PASSES_ONLY));
  assert.equal(notes.length, 2, out.join('\n'));
  assert.match(notes[0], /rule dead .*metered_term/i);
  assert.match(notes[1], /rule both .*metered_term/i);
  assert.ok(notes.every((l) => !l.includes('\n')));
});

test('a new rule in a mode that is not sold is refused; the rules already there can still be saved, added to and removed', async () => {
  const dir = tmp('bl');
  const bl = await oldList(dir, [rule(['metered_term'], { id: 'dead' })]);
  const io = { log: () => {} };
  const add = (modes) => runBuylistCommand('add', ['h1'], { kind: 'model', modes, maxTotal: '10', dailyCap: '5' }, io, { dir });
  await assert.rejects(add('metered_term,pass'), (e) => e.code === NOT_SOLD && /metered_term/.test(e.message) && e.message.includes(PASSES_ONLY));
  assert.equal(bl.get('h1').length, 1, 'nothing is saved');
  await add('pass');
  assert.deepEqual(bl.put('h1', bl.get('h1')).map((r) => r.modes), [['metered_term'], ['pass']]);
  assert.throws(() => bl.put('h1', [rule(['metered_term', 'per_request'], { id: 'dead' })]), (e) => e.code === NOT_SOLD && /per_request/.test(e.message));
  await runBuylistCommand('remove', ['h1', 'dead'], {}, io, { dir });
  assert.deepEqual(bl.get('h1').map((r) => r.modes), [['pass']]);
});

// ── the approval queue ───────────────────────────────────────────────────────────────────────────────────────────
function approvals(dir = tmp('ap')) {
  const t = { dir, calls: [], events: [], clock: Date.now(), buyerThrows: null };
  const svc = { id: 'svc-model-1', name: 'Model One', verusId: SELLER, serviceType: 'api-endpoint', sovguard: false, termsHash: TERMS_HASH, contractTerms: TERMS, currency: 'VRSCTEST' };
  t.buylists = createBuyLists({ dir });
  t.make = () => createApprovals({
    dir, buyer: { requestContract: (o) => { if (t.buyerThrows) throw t.buyerThrows; t.calls.push(o); return { localId: o.localId }; }, whenDone: () => new Promise(() => {}), listContracts: () => [] },
    client: { getService: async () => svc, getSellerRecord: async () => null }, buylists: t.buylists, ruleSpend: createRuleSpend({ dir }),
    emit: (type, data) => t.events.push({ type, data }), now: () => t.clock, log: () => {}, contractLive: () => true,
  });
  t.ap = t.make();
  return t;
}
const want = (over = {}) => ({ kind: 'model', seller: SELLER, listingId: 'svc-model-1', mode: 'pass', term: 30, budget: '5', ...over });

test('a harness asking for a mode that is not sold gets 400 and Junction41\'s words; nothing is recorded', async () => {
  const t = approvals();
  for (const mode of PREPAID) {
    await assert.rejects(t.ap.submit('h1', want({ mode })), (e) => e.status === 400 && e.code === NOT_SOLD && e.message === PASSES_ONLY, mode);
  }
  await assert.rejects(t.ap.submit('h1', want({ mode: 'weekly' })), (e) => e.status === 400 && e.message === 'mode is one of pass');
  assert.deepEqual([t.ap.list().length, t.events.length], [0, 0]);
  assert.equal((await t.ap.submit('h1', want())).state, 'pending_approval');
});

test('a request that waited while the modes went off is not approved: no rule, no spend, no purchase', async () => {
  const t = approvals();
  const r = await withModes(ALL, () => t.ap.submit('h1', want({ mode: 'metered_term', deposit: '1' })));
  assert.equal(r.state, 'pending_approval');
  await assert.rejects(t.ap.approve(r.requestId, { addRule: true }), (e) => e.status === 409 && e.code === NOT_SOLD && e.message.includes(PASSES_ONLY));
  assert.deepEqual([t.calls.length, t.buylists.get('h1'), createRuleSpend({ dir: t.dir }).today('h1', t.clock)], [0, [], {}]);
  assert.equal(t.ap.get(r.requestId).state, 'pending_approval', 'the owner can still deny it');
  assert.equal((await t.ap.deny(r.requestId)).state, 'refused');
});

test('a request approved before the modes went off and not yet begun is refused, once, not asked again for ever', async () => {
  const t = approvals();
  await withModes(ALL, async () => {
    const r = await t.ap.submit('h1', want({ mode: 'metered_term', deposit: '1' }));
    t.buyerThrows = new Error('not yet');
    assert.equal((await t.ap.approve(r.requestId)).state, 'approved');
    t.id = r.requestId;
  });
  // What the engine says now (access-contract-buyer.js, the test above).
  t.buyerThrows = Object.assign(new Error(PASSES_ONLY), { code: NOT_SOLD, status: 400 });
  t.ap.start();
  t.ap.stop();
  assert.deepEqual([t.ap.get(t.id).state, t.ap.get(t.id).reason], ['refused', 'mode_not_sold']);
  assert.deepEqual(t.events.filter((e) => e.type === 'request.refused').map((e) => e.data.reason), ['mode_not_sold']);
});

// ── renewals ─────────────────────────────────────────────────────────────────────────────────────────────────────
test('a metered contract is not renewed: the harness hears contract.expiring with mode_not_sold, once', async () => {
  const dir = tmp('rn');
  const T = Math.floor(Date.now() / 1000);
  const c = { nonce: 'a'.repeat(64), id: 'c-1', state: 'active', mode: 'metered_term', termEnd: new Date((T + 3600) * 1000).toISOString() };
  const req = { id: 'req_1', harnessId: 'h1', kind: 'model', seller: SELLER, listingId: 'svc-model-1', mode: 'metered_term', term: 30, budget: '5', alias: 'm', price: {} };
  const events = createHarnessEvents({ dir, registry: { get: () => ({}) }, ownerOf: () => req });
  const submitted = [];
  const logs = [];
  const buylists = await oldList(dir, [rule(['metered_term'], { id: 'dead', autoRenew: true })]);
  const make = () => createAutoRenew({
    dir, buylists, approvals: { submit: async (...a) => { submitted.push(a); return { requestId: 'req_2' }; }, get: () => ({ state: 'in_progress' }), forContract: () => req },
    fleet: { live: () => [c], switchDue: async () => {} }, emit: (type, data) => events.record(type, data), now: () => T * 1000, log: (l) => logs.push(l),
  });
  const renew = make();
  await renew.tick();
  await renew.tick();
  await make().tick(); // after a restart
  assert.deepEqual(submitted, []);
  assert.deepEqual(events.list('h1').map((e) => [e.type, e.reason]), [['contract.expiring', 'mode_not_sold']]);
  assert.equal(logs.length, 1, logs.join('\n'));
  assert.match(logs[0], /not renewed.*metered_term.*passes only/);
  // Switched on, the same contract is renewed.
  fs.rmSync(path.join(dir, 'renew.json'));
  await withModes(ALL, () => make().tick());
  assert.equal(submitted.length, 1);
});

// ── what a harness and the owner are shown ───────────────────────────────────────────────────────────────────────
test('the harness catalog offers only the modes sold; the terms and their hash are Junction41\'s', async () => {
  const svc = (contractTerms) => catalogView({ id: 's', serviceType: 'api-endpoint', verusId: SELLER, contractTerms, termsHash: TERMS_HASH });
  const both = svc(TERMS);
  assert.deepEqual([both.modes, both.available, both.reason, both.terms, both.termsHash], [['pass'], true, undefined, TERMS, TERMS_HASH]);
  const metered = svc({ ...TERMS, modes: ['metered_term'] });
  assert.deepEqual([metered.modes, metered.available, metered.reason], [[], false, 'mode_not_sold']);

  const listing = { id: DATA_LISTING, verusId: SELLER, serviceType: 'dataset', sovguard: false };
  const set = (modes) => datasetCatalogView(dataRecordOf(dataTermsOf({ modes })), listing);
  const d = set(['per_request', 'metered_term', 'pass']);
  assert.deepEqual([d.modes, d.available, d.terms.modes], [['pass'], true, ['per_request', 'metered_term', 'pass']]);
  const whole = datasetCatalogView(dataRecordOf(dataTermsOf({ modes: ['pass'] }), { pricing: null, wholePrice: { currency: 'VRSCTEST', amount: '0.5' } }), listing);
  assert.deepEqual([whole.available, whole.price, whole.currency], [true, null, 'VRSCTEST'], 'priced only as a whole');
  const dm = set(['per_request']);
  assert.deepEqual([dm.modes, dm.available, dm.reason], [[], false, 'mode_not_sold']);
  await withModes(ALL, () => {
    assert.deepEqual([svc({ ...TERMS, modes: ['metered_term'] }).available, set(['per_request']).available], [true, true]);
    assert.deepEqual(svc(TERMS).modes, TERMS.modes);
  });
});

test('the dispatcher starts with such a rule, logs its line once, and the owner\'s buy-list route carries it', async () => {
  const dir = tmp('fd');
  const logs = [];
  const fd = createFrontDoor({ dir, agentIds: () => ['agent-b'], makeEngine: () => null, publicClient: {}, log: (l) => logs.push(String(l)) });
  const { harness } = await fd.registry.addHarness({ name: 'alpha', buyerAgent: 'agent-b' });
  await withModes(ALL, () => fd.buylists.put(harness.id, [rule(['per_request'], { id: 'dead' }), rule(['pass'], { id: 'live' })]));
  const api = startControlApi({}, {}, { port: 0, routes: fd.routes, harnessByToken: fd.registry.byToken });
  await new Promise((r) => api.server.once('listening', r));
  const call = (method, body) => fetch(`http://127.0.0.1:${api.server.address().port}/v1/owner/harnesses/${harness.id}/buylist`, {
    method, headers: { Authorization: `Bearer ${api.token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    fd.start();
    const lines = logs.filter((l) => l.includes(PASSES_ONLY));
    assert.equal(lines.length, 1, logs.join('\n'));
    assert.match(lines[0], /rule dead .*per_request/i);
    const got = (await call('GET')).body.data;
    assert.match(got[0].note, /per_request.*passes only/);
    assert.equal('note' in got[1], false);
    // The page saves the list as it read it: the note is dropped, the rules are kept.
    const put = await call('PUT', { rules: got });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.deepEqual(fd.buylists.get(harness.id).map((r) => [r.id, 'note' in r]), [['dead', false], ['live', false]]);
    const bad = await call('PUT', { rules: [...got, rule(['metered_term'])] });
    assert.deepEqual([bad.status, bad.body.code], [400, NOT_SOLD]);
  } finally {
    fd.stop();
    api.server.closeAllConnections?.();
    await new Promise((r) => api.server.close(r));
  }
});

test('the CLI help offers only the modes sold', () => {
  const help = (args, env = {}) => execFileSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), ...args, '--help'], { env: { PATH: process.env.PATH, HOME: TEST_HOME, J41_CONTRACT_MODES: 'pass', ...env } }).toString();
  for (const args of [['listing', 'terms'], ['buylist']]) {
    const off = help(args);
    assert.match(off, /--modes <list>[^\n]*pass/, args.join(' '));
    assert.doesNotMatch(off, /metered|per_request|deposit/i, args.join(' '));
    const on = help(args, { J41_CONTRACT_MODES: ALL });
    assert.match(on, /per_request/);
    assert.match(on, /metered/);
    const none = help(args, { J41_CONTRACT_MODES: '' });
    assert.match(none, /--modes <list>[^\n]*none now: Junction41 doesn't/, args.join(' '));
    assert.doesNotMatch(none, /metered|per_request|deposit/i, args.join(' '));
  }
});

// ── nothing is named, so nothing is sold ─────────────────────────────────────────────────────────────────────────
const NO_CONTRACTS = 'Junction41 doesn\'t sell contracts right now.';
const off = (run) => withModes(undefined, run);

test('contracts are off: nobody can put one on a listing, buy one or have one renewed, and it is said why', () => off(async () => {
  assert.deepEqual([soldModes(), soldText(), unsoldModes(['pass'])], [[], NO_CONTRACTS, ['pass']]);
  const isOff = (e) => e.code === OFF && e.status === 400 && e.message === NO_CONTRACTS;
  assert.equal(OFF, 'CONTRACTS_OFF');

  for (const flags of [{ modes: 'pass', terms: '30:20', capacity: '10/8', dailyUnits: '1000' }, { capacity: '10/8' }]) {
    const t = termsFromFlags(flags);
    assert.deepEqual([t.ok, t.code, t.message], [false, OFF, `${NO_CONTRACTS} Nothing was written.`]);
  }
  const plan = planTerms(identityWith([MODEL]), { name: 'duskseek', raw: PASS_TERMS });
  assert.deepEqual([plan.ok, plan.code], [false, OFF]);

  const b = await buyerWorld();
  assert.throws(() => ask(b, { mode: 'pass', deposit: undefined }), isOff);
  assert.deepEqual([b.store.list().length, b.signed.length, b.textCalls.length], [0, 0, 0]);

  const t = approvals();
  for (const mode of ['pass', 'metered_term', 'weekly']) await assert.rejects(t.ap.submit('h1', want({ mode })), isOff, mode);
  const bl = createBuyLists({ dir: tmp('bl') });
  assert.throws(() => bl.put('h1', [rule(['pass'])]), (e) => e.code === OFF && e.message === `rule 1 names pass. ${NO_CONTRACTS}`);

  const w = await world();
  const r = await w.request({ mode: 'pass' });
  assert.deepEqual(await w.engine.onContractRequested(r.record.id), { ok: false, reason: 'mode_not_sold' });

  const view = catalogView({ id: 's', serviceType: 'api-endpoint', verusId: SELLER, contractTerms: TERMS, termsHash: TERMS_HASH });
  assert.deepEqual([view.modes, view.available, view.reason], [[], false, 'mode_not_sold']);
}));

test('contracts went off meanwhile: what was accepted, bought or saved before goes on, and what only waited doesn\'t begin', async () => {
  // The seller had accepted it.
  const w = await world();
  const r = await w.request({ mode: 'pass' });
  const accept = w.client.acceptContract;
  w.client.acceptContract = async () => { throw new Error('down'); };
  assert.equal((await w.engine.onContractRequested(r.record.id)).reason, 'send_failed');
  w.client.acceptContract = accept;
  await off(async () => assert.deepEqual(await w.engine.onContractRequested(r.record.id), { ok: true, action: 'accepted' }));

  // The harness's request waits for its owner: it can only be denied.
  const t = approvals();
  const waiting = await t.ap.submit('h1', want());
  await off(async () => {
    await assert.rejects(t.ap.approve(waiting.requestId, { addRule: true }), (e) => e.status === 409 && e.code === OFF && e.message.includes(NO_CONTRACTS));
    assert.equal(t.calls.length, 0);
    assert.equal((await t.ap.deny(waiting.requestId)).state, 'refused');
  });

  // A rule from before stays, and can be saved.
  const bl = createBuyLists({ dir: tmp('bl') });
  bl.put('h1', [rule(['pass'], { id: 'live' })]);
  await off(() => assert.deepEqual(bl.put('h1', bl.get('h1')).map((x) => x.modes), [['pass']]));
});

test('Junction41 says that contracts are off, and this dispatcher didn\'t know: the purchase ends at once', async () => {
  for (const at of ['getContractText', 'requestContract']) {
    const t = await buyerWorld();
    t.client[at] = async () => { throw Object.assign(new Error('off'), { code: 'CONTRACTS_OFF', statusCode: 400 }); };
    const { localId } = ask(t, { mode: 'pass', deposit: undefined });
    await t.engine.whenDone(localId);
    const rec = t.store.get(localId);
    assert.deepEqual([rec.outcome, rec.outcomeReason, t.sends.length], ['kind_not_available', 'mode_not_sold', 0], at);
  }
});

test('contracts are off: a dataset that has contract terms is published all the same, because its rows are sold without them', () => off(async () => {
  const built = await buildLocalCatalog({ agentDir: dataAgent([DATA_PASS]), forPublish: true });
  assert.equal(built.ok, true, built.message);
}));
