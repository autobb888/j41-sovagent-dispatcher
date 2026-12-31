'use strict';
// Stage 1C Task 3: a seller's standing-access terms, written inside its existing on-chain listing entry (VDXF schema
// locked) in the shape the SDK's parseContractTerms reads (I7). The whole services set is read, merged and written
// (updateidentity replaces it); the entry is measured (R14); a SovGuard listing is refused (I8).
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered

const { services: SERVICES_KEY } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js').VDXF_KEYS.agent;
const { planTerms, termsFromFlags, TERMS_ENTRY_MAX_BYTES } = require('../src/access-contract-terms');
const { parseContractTerms, termsHash } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
const { makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');

// SDK test/fixtures/contract-terms-goldens.json, case "model, metered and pass, full" (1B Task 1).
const GOLDEN_RAW = {
  modes: ['pass', 'metered_term'], unitPrice: 0.0001, termOptions: [{ days: 30, passPrice: '20' }, { days: 1, passPrice: 1.0 }],
  fairUse: { dailyUnits: 100000 }, capacity: { maxContracts: 10, maxConcurrent: 8 }, uptimeTarget: 95, minDeposit: '5.00',
  tokenizer: 'j41-utf8-4', extra: 'ignored',
};
const GOLDEN_HASH = '62ef3155652ec7e2d0f51e264f6acfc4467e09e33b6819416f7f3308f892f59e';

const MODEL = { name: 'duskseek', description: 'DeepSeek V4 Pro', serviceType: 'api-endpoint', pricing: [{ currency: 'VRSCTEST', price: '0.1' }], status: 'active' };
const OTHER = { name: 'helper', description: 'Another listing', serviceType: 'agent', pricing: [{ currency: 'VRSCTEST', price: '1' }], status: 'active', sovguard: true };

function identityWith(services) {
  return { identity: { name: 'seller', parent: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', primaryaddresses: ['RTestOnly'], minimumsignatures: 1,
    contentmultimap: { [SERVICES_KEY]: [makeSubDD(SERVICES_KEY, JSON.stringify(services))] } } };
}
function readDD(dd) {
  const v = Object.values(dd)[0];
  if (v && typeof v.objectdata === 'object' && typeof v.objectdata.message === 'string') return v.objectdata.message;
  if (v && typeof v.objectdata === 'string') return Buffer.from(v.objectdata, 'hex').toString('utf8');
  throw new Error('unreadable additions');
}

test('the written entry parses with the SDK and gives the golden termsHash', () => {
  const plan = planTerms(identityWith([MODEL, OTHER]), { name: 'duskseek', raw: GOLDEN_RAW });
  assert.equal(plan.ok, true, plan.message);
  const services = JSON.parse(readDD(plan.vdxfAdditions[SERVICES_KEY][0]));
  const entry = services.find((s) => s.name === 'duskseek');
  assert.equal(termsHash(parseContractTerms(entry.contractTerms, 'model')), GOLDEN_HASH);
  assert.equal(plan.termsHash, GOLDEN_HASH);
});

test('other listings and the rest of this entry are unchanged', () => {
  const plan = planTerms(identityWith([OTHER, MODEL]), { name: 'duskseek', raw: GOLDEN_RAW });
  const services = JSON.parse(readDD(plan.vdxfAdditions[SERVICES_KEY][0]));
  assert.deepEqual(services[0], OTHER);
  const { contractTerms, ...rest } = services[1];
  assert.deepEqual(rest, MODEL);
  assert.deepEqual(contractTerms, GOLDEN_RAW);
});

test('an entry past 5,120 bytes is refused with its size; 5,120 is written', () => {
  assert.equal(TERMS_ENTRY_MAX_BYTES, 5120);
  // Padded with 4-byte characters so the description stays inside J41's 2,000-character limit.
  const sized = (n) => {
    const probe = { ...MODEL, description: '', contractTerms: GOLDEN_RAW };
    const pad = n - Buffer.byteLength(JSON.stringify(probe));
    const description = '\u{1F916}'.repeat(Math.floor(pad / 4)) + 'x'.repeat(pad % 4);
    assert.ok([...description].length <= 2000);
    return { ...MODEL, description };
  };
  const over = planTerms(identityWith([sized(5121)]), { name: 'duskseek', raw: GOLDEN_RAW });
  assert.equal(over.ok, false);
  assert.equal(over.code, 'LISTING_TOO_LARGE');
  assert.match(over.message, /5121 bytes/);
  assert.equal(planTerms(identityWith([sized(5120)]), { name: 'duskseek', raw: GOLDEN_RAW }).ok, true);
});

test('a model listing with metered or per-request modes and no supported tokenizer is refused', () => {
  for (const tokenizer of [undefined, 'cl100k']) {
    for (const modes of [['per_request'], ['metered_term'], ['pass', 'metered_term']]) {
      const plan = planTerms(identityWith([MODEL]), { name: 'duskseek', raw: { ...GOLDEN_RAW, modes, tokenizer } });
      assert.equal(plan.code, 'TERMS_TOKENIZER', `${modes} ${tokenizer}`);
    }
  }
  const passOnly = planTerms(identityWith([MODEL]), { name: 'duskseek', raw: { ...GOLDEN_RAW, modes: ['pass'], tokenizer: undefined } });
  assert.equal(passOnly.ok, true, passOnly.message);
});

test('terms the SDK cannot parse are refused before anything is written', () => {
  const plan = planTerms(identityWith([MODEL]), { name: 'duskseek', raw: { ...GOLDEN_RAW, capacity: undefined } });
  assert.equal(plan.code, 'TERMS_INVALID');
});

test('a listing with SovGuard on is refused with sovguard_v2_unavailable', () => {
  for (const sovguard of [true, 'true']) {
    const plan = planTerms(identityWith([{ ...MODEL, sovguard }]), { name: 'duskseek', raw: GOLDEN_RAW });
    assert.equal(plan.code, 'sovguard_v2_unavailable');
  }
  assert.equal(planTerms(identityWith([{ ...MODEL, sovguard: false }]), { name: 'duskseek', raw: GOLDEN_RAW }).ok, true);
});

test('a listing the identity does not list is refused; the same terms again write nothing', () => {
  assert.equal(planTerms(identityWith([MODEL]), { name: 'nope', raw: GOLDEN_RAW }).code, 'NOT_ON_CHAIN');
  const again = planTerms(identityWith([{ ...MODEL, contractTerms: GOLDEN_RAW }]), { name: 'duskseek', raw: GOLDEN_RAW });
  assert.equal(again.ok, true);
  assert.equal(again.vdxfAdditions, null);
});

test('the CLI flags build the terms object', () => {
  const t = termsFromFlags({ modes: 'pass,metered_term', unit: 'token', price: '0.0001', terms: '1:0.5,5:2', capacity: '10/8', tokenizer: 'j41-utf8-4', dailyUnits: '100000' });
  assert.equal(t.ok, true, t.message);
  assert.deepEqual(t.raw, {
    modes: ['pass', 'metered_term'], unit: 'token', unitPrice: '0.0001', termOptions: [{ days: 1, passPrice: '0.5' }, { days: 5, passPrice: '2' }],
    capacity: { maxContracts: 10, maxConcurrent: 8 }, tokenizer: 'j41-utf8-4', fairUse: { dailyUnits: 100000 },
  });
  assert.equal(termsFromFlags({ modes: 'pass', terms: '1-0.5', capacity: '10/8' }).code, 'TERMS_FLAGS');
  assert.equal(termsFromFlags({ modes: 'pass', terms: '1:0.5', capacity: '10' }).code, 'TERMS_FLAGS');
});

test('a later profile publish carries the on-chain terms (profile.json does not hold them)', () => {
  const { planPublishWrite } = require('../src/onchain-listing');
  const { buildAgentContentMultimap } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  const fileSvc = { name: 'duskseek', description: 'DeepSeek V4 Pro, now faster', price: 0.1, currency: 'VRSCTEST', serviceType: 'api-endpoint' };
  const chain = identityWith([{ ...MODEL, contractTerms: GOLDEN_RAW }]);
  const additions = buildAgentContentMultimap({ name: 'seller', type: 'autonomous', description: 'd' }, [fileSvc]);
  for (const baseline of [null, [{ ...fileSvc, description: 'DeepSeek V4 Pro' }]]) {
    const plan = planPublishWrite(chain, { additions, baseline });
    assert.equal(plan.ok, true, plan.message);
    const entry = JSON.parse(readDD(plan.vdxfAdditions[SERVICES_KEY][0])).find((s) => s.name === 'duskseek');
    assert.deepEqual(entry.contractTerms, GOLDEN_RAW);
    assert.equal(termsHash(parseContractTerms(entry.contractTerms, 'model')), GOLDEN_HASH);
  }
});

// ── the write, with a real identity and the real guarded builder (keys generated here, never stored) ──
const fs = require('node:fs');
const { runListingTerms } = require('../src/access-contract-terms');
const { keyOf } = require('./helpers/key-of');
const { testKey, realIdentityData, utxosFor } = require('./helpers/real-identity');

function writeHarness(services, over = {}) {
  const calls = [];
  const key = testKey();
  const client = {
    getIdentityRaw: async () => { calls.push('getIdentityRaw'); return { data: realIdentityData({ [SERVICES_KEY]: [makeSubDD(SERVICES_KEY, JSON.stringify(services))] }, key) }; },
    getUtxos: async () => { calls.push('getUtxos'); return utxosFor(key); },
    getChainInfo: async () => { calls.push('getChainInfo'); return { blockHeight: 10 }; },
    broadcast: async () => { calls.push('broadcast'); return { txid: 'cd'.repeat(32) }; },
    refreshAgent: async (id) => { calls.push(`refreshAgent:${id}`); return {}; },
    ...over,
  };
  let built = null;
  const run = (name, raw) => runListingTerms({
    client, verusId: 'iSellerForTests', name, raw,
    key: keyOf(key, { buildIdentityUpdate: (args) => { built = args; calls.push('build'); return keyOf(key).buildIdentityUpdate(args); } }),
    expiryForIdentity: (tip) => tip + 200,
  });
  return { calls, run, built: () => built };
}

test('runListingTerms writes the whole set once through the guarded builder, then J41 refreshes', async () => {
  const h = writeHarness([OTHER, MODEL]);
  const r = await h.run('duskseek', GOLDEN_RAW);
  assert.equal(r.ok, true, r.message);
  assert.equal(r.txid, 'cd'.repeat(32));
  assert.equal(r.termsHash, GOLDEN_HASH);
  assert.equal(r.refreshed, true);
  assert.deepEqual(h.calls, ['getIdentityRaw', 'getUtxos', 'getChainInfo', 'build', 'broadcast', 'refreshAgent:iSellerForTests']);
  const written = JSON.parse(readDD(h.built().vdxfAdditions[SERVICES_KEY][0]));
  assert.deepEqual(written, [OTHER, { ...MODEL, contractTerms: GOLDEN_RAW }]);
});

test('runListingTerms refuses before any UTXO is read, and writes nothing for the same terms', async () => {
  const refused = writeHarness([{ ...MODEL, sovguard: true }]);
  const r = await refused.run('duskseek', GOLDEN_RAW);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'sovguard_v2_unavailable');
  assert.deepEqual(refused.calls, ['getIdentityRaw']);
  const same = writeHarness([{ ...MODEL, contractTerms: GOLDEN_RAW }]);
  const again = await same.run('duskseek', GOLDEN_RAW);
  assert.equal(again.ok, true);
  assert.equal(again.unchanged, true);
  assert.deepEqual(same.calls, ['getIdentityRaw']);
});

test('the CLI command checks the flags before --yes and goes through runListingTerms', () => {
  const cli = fs.readFileSync(require('node:path').join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const start = cli.indexOf(".command('terms <agent-id> <listing>')");
  const end = cli.indexOf('if (failed) process.exit(1);', start);
  assert.ok(start > 0 && end > start);
  const block = cli.slice(start, end);
  const check = block.indexOf('termsFromFlags(options)');
  const preview = block.indexOf('if (!options.yes)');
  const run = block.indexOf('runListingTerms(');
  assert.ok(check > 0 && preview > check && run > preview);
  assert.match(block, /key: keys\.key,.*\n.*expiryForIdentity/);
});

test('a name listed twice, an unreadable services entry, or a field outside J41\'s limits is refused', () => {
  assert.equal(planTerms(identityWith([MODEL, { ...MODEL, description: 'twin' }]), { name: 'duskseek', raw: GOLDEN_RAW }).code, 'SERVICE_NAME_AMBIGUOUS');
  const unreadable = { identity: { name: 'seller', contentmultimap: { [SERVICES_KEY]: [makeSubDD(SERVICES_KEY, 'not json')] } } };
  assert.equal(planTerms(unreadable, { name: 'duskseek', raw: GOLDEN_RAW }).code, 'SERVICES_UNREADABLE');
  const tooLong = planTerms(identityWith([{ ...MODEL, description: 'd'.repeat(2001) }]), { name: 'duskseek', raw: GOLDEN_RAW });
  assert.equal(tooLong.code, 'SERVICE_OUTSIDE_LIMITS');
  assert.match(tooLong.message, /description must be at most 2000/);
});
