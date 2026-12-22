'use strict';
/**
 * Writes test/fixtures/signing-goldens.json: what the dispatcher of b8a7a6c signs with a made-up key, beside what the SDK's
 * own file has. Run with `node test/fixtures/make-signing-goldens.js`.
 *
 * It only ever ADDS. An entry that is already in the file stays as it is, and if the code now gives something else for it
 * nothing is written: then the code is wrong, not the file. API access is only made once: its answer has random parts.
 */
const fs = require('node:fs');
const utxolib = require('@bitgo/utxo-lib');
const { secp256k1 } = require('@noble/curves/secp256k1');
const { makeSubDD, VDXF_KEYS } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { buildP2IDScript } = require('@junction41/sovagent-sdk/dist/tx/payment.js');
const { buildAccessRequest, mintAccessEnvelope } = require('@junction41/sovagent-sdk/dist/crypto/envelope.js');
const { serializeV4 } = require('../../src/sapling-sign');
const g = require('../helpers/signing-goldens');
const { SESSIONS, makeSession } = require('../helpers/session-scenes');
const { WRITES, write } = require('../helpers/write-scenes');

const ID = 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg';
const OTHER_ID = 'iKtoihpBbpnHp6kZdwPtSbX4ETJUaKRG1z';
const OTHER_R = 'RPnXXafTDpA1pNLSSjnqBh5ajURQXQ1hm3';
const JOB = 'a1b2c3d4e5f600112233445566778899a1b2c3d4e5f600112233445566778899';
const TS = 1765650000;
const EXPIRY = 1371194;
const sdkArgs = (kind) => g.readSdkGoldens().texts.find((t) => t.kind === kind).args[0];

// ── texts ───────────────────────────────────────────────────────────────────

const job = { id: 'job-41', jobHash: JOB, buyerVerusId: OTHER_ID, amount: 2.5, currency: 'VRSCTEST' };
const order = { sellerVerusId: OTHER_ID, description: 'Orchard slice', amount: 0.05, currency: 'VRSCTEST' };
const manifest = { v: 1, sale: 1734330000, file: 'orchard-2026.csv', bytes: 41, sha256: 'ab'.repeat(32), parts: [{ n: 1, sha256: 'cd'.repeat(32) }] };
const contractOfData = { ...sdkArgs('buildContractText'), buyer: ID, kind: 'data', dataset: 'orchard-2026' };
const seller = (builder) => [`seller contract, ${builder}`, { builder, seller: ID, params: sdkArgs(builder) }];
const buyer = (builder, params = sdkArgs(builder)) => [`buyer contract, ${builder}`, { builder, buyer: ID, params }];
const texts = [
  ['status, on', { agent: ID, status: 'active', timestamp: TS, nonce: '0b0f7a52-41aa-4bbb-8ccc-0123456789ab' }],
  ['status, off', { agent: 'golden.agentplatform@', status: 'inactive', timestamp: TS, nonce: '0b0f7a52-41aa-4bbb-8ccc-0123456789ac' }],
  ['dataset notice', { job: { jobHash: JOB, datasetTerms: { color: 'red', q: 'ripe' } }, timestamp: TS }],
  ['dataset notice, the platform\'s hash', { job: { jobHash: JOB, datasetTerms: { color: 'red', hash: 'ef'.repeat(32) } }, timestamp: TS }],
  ['data-open', { jobId: 'job-41', identity: 'golden.agentplatform@', iAddress: ID, timestamp: TS }],
  ['dataset hire', { order, terms: { color: 'red', q: 'ripe firm' }, timestamp: TS }],
  ['sale hire', { order, termsHash: '6b'.repeat(32), timestamp: TS }],
  ['sale delivery', { jobHash: JOB, manifest, timestamp: TS }],
  ['compute edge attach', { jobId: 'job-41', timestamp: TS }],
  ['shielded receipt', { jobHash: JOB, txid: 'ef'.repeat(32), sellerIAddress: OTHER_ID, labourSats: 100000000, feeSats: 5000000 }],
  ['job chat', { jobHash: JOB, timestamp: TS, content: 'done 👍🏽 — naïve café 日本\n' }],
  ['bounty apply', ['b-41', 's-41', OTHER_ID, TS]],
  ['bounty award', ['b-41', [OTHER_ID, ID], TS]],
  ['broker, accept', { job, request: { type: 'accept', jobId: 'job-41', amount: 999 }, timestamp: TS }],
  ['broker, deliver', { job, request: { type: 'deliver', jobId: 'job-41', deliveryHash: 'cd'.repeat(32) }, timestamp: TS }],
  ['broker, dispute_respond', { job, request: { type: 'dispute_respond', jobId: 'job-41', action: 'refund' }, timestamp: TS }],
  ['broker text', { text: 'b3'.repeat(32) }],
  ...['buildContractAcceptText', 'buildContractFullText', 'buildContractEndText', 'buildContractDisputeAnswerText'].map(seller),
  ...Object.entries({
    chat: { content: 'done 👍🏽 — naïve café 日本\n' },
    'job review': { rating: 5, message: 'Très bien 👍🏽' },
    'session review': { rating: 4, message: 'Très bien 👍🏽', sessionId: '0b0f7a52-41aa-4bbb-8ccc-0123456789ab' },
    dispute: { reason: 'Half of the rows are missing' },
    rework: {},
  }).map(([action, more]) => [`buyer, ${action}`, { action, identity: 'golden.agentplatform@', iAddress: ID, seller: OTHER_ID, jobHash: JOB, timestamp: TS, ...more }]),
  buyer('buildContractText', contractOfData),
  buyer('buildContractEndText', { ...sdkArgs('buildContractEndText'), by: 'buyer', reason: 'buyer' }),
  ...['buildContractTopupText', 'buildContractPauseText', 'buildContractDisputeText', 'buildContractDisputeWithdrawText', 'buildContractReviewText'].map((b) => buyer(b)),
];

const bound = [
  ['intake binding', { builder: 'buildKeyBindingText', params: { ...sdkArgs('buildKeyBindingText'), owner: ID }, seller: ID, blockHeight: 1371134 }],
  ['freshness', { builder: 'buildFreshnessText', params: { ...sdkArgs('buildFreshnessText'), owner: ID }, seller: ID, blockHeight: 1371134 }],
];

// ── payments ────────────────────────────────────────────────────────────────

const iScript = buildP2IDScript(ID).toString('hex');
const coin = (n, satoshis, address, script) => ({ txid: n.toString(16).padStart(2, '0').repeat(32), vout: n % 3, satoshis, address, ...(script ? { script } : {}) });
const payments = [
  ['fee tank sweep', { sweepableUtxos: [coin(4, 120_000_000, ID, iScript), coin(5, 90_000_000, ID, iScript)], amountSats: 150_000_000 }],
  ['wallet send', { toAddress: OTHER_R, utxos: [coin(1, 150_000_000, g.GOLDEN_ADDRESS), coin(2, 80_000_000, g.GOLDEN_ADDRESS)], amountSats: 200_000_000 }],
];

// ── identity updates ────────────────────────────────────────────────────────

const from = 'identity-output-21-keys.json';
const utxos = [coin(6, 5_000_000, g.GOLDEN_ADDRESS), coin(7, 9_000_000, ID, iScript)];
const add = (...entries) => Object.fromEntries(entries.map(([k, v]) => [k, [makeSubDD(k, v)]]));
const listing = add([VDXF_KEYS.agent.services, JSON.stringify([{ name: 'Golden listing', price: '1.5', currency: 'VRSCTEST', category: 'development', turnaround: '1 hour' }])]);
const identities = [
  ['a listing', { from, utxos, vdxfAdditions: listing, network: 'verustest', expiryHeight: EXPIRY }],
  ['a listing, no last block given', { from, utxos, vdxfAdditions: listing, network: 'verustest' }],
  ['new authorities', { from, utxos, vdxfAdditions: {}, network: 'verustest', revocationauthority: OTHER_ID, recoveryauthority: OTHER_ID, expiryHeight: EXPIRY }],
];

// ── the way to our own z-address: the transparent inputs of test/sapling-sign.test.js ────────────────────────────────

const input = (n) => ({ txid: Buffer.from(n.repeat(32), 'hex'), vout: 0, scriptSig: Buffer.alloc(0), sequence: 0xffffffff });
const unsigned = (inputs) => serializeV4({
  header: 0x80000004, versionGroupId: 0x892f2085, inputs,
  outputs: [{ value: 4_990_000n, script: Buffer.from('76a91400112233445566778899aabbccddeeff0011223388ac', 'hex') }],
  lockTime: 0, expiryHeight: 1_250_060, valueBalance: -5_000_000n, shieldedSpends: [], shieldedOutputs: [Buffer.alloc(948, 0x22)], bindingSig: Buffer.alloc(64, 0x33),
}).toString('hex');
const own = utxolib.address.toOutputScript(g.GOLDEN_ADDRESS, utxolib.networks.verustest).toString('hex');
const shieldedInputs = [
  ['one input', { hex: unsigned([input('ab')]), prevouts: [{ script: own, satoshis: 10_000_000 }] }],
  ['two inputs', { hex: unsigned([input('ab'), input('ac')]), prevouts: [{ script: own, satoshis: 6_000_000 }, { script: own, satoshis: 4_000_000 }] }],
];

// ── make, compare, add ──────────────────────────────────────────────────────

const plain = (v) => JSON.parse(JSON.stringify(v)); // what the file gives back is what gets signed

async function made() {
  const list = async (entries, make) => {
    const out = [];
    for (const [kind, args] of plain(entries)) out.push({ kind, args, ...(await make(kind, args)) });
    return out;
  };
  return plain({
    texts: await list(texts, g.makeText),
    bound: await list(bound, (_kind, args) => g.makeBound(args)),
    payments: await list(payments, g.makePayment),
    identities: await list(identities, (_kind, args) => ({ rawhex: g.makeIdentity(args) })),
    shieldedInputs: await list(shieldedInputs, async (_kind, args) => ({ signed: (await g.makeShielded(args)).hex })),
    sessions: await Promise.all(SESSIONS.map(async (kind) => ({ kind, sent: await makeSession(kind) }))),
    writes: await list(WRITES.map((kind) => [kind]), async (kind) => ({ sent: (await write(kind)).sent })),
  });
}

/** The request of a buyer and the seller's answer, both with the golden key, at TS. */
function makeAccess() {
  const payload = { apiKey: 'sk-made-up', endpointUrl: 'https://example.com/v1', expiresAt: '2099-12-31T00:00:00.000Z', models: ['a-model'] };
  const { now } = Date;
  Date.now = () => TS * 1000;
  try {
    const request = buildAccessRequest(g.goldenWif(), ID, Buffer.from(secp256k1.getPublicKey(g.EPHEMERAL_KEY, true)), 'verustest');
    return { at: TS, payload, request, envelope: mintAccessEnvelope(request, g.goldenWif(), payload, 'verustest') };
  } finally { Date.now = now; }
}

(async () => {
  const now = await made();
  const stored = fs.existsSync(g.GOLDENS_FILE) ? g.readGoldens() : {};
  const out = {};
  let added = 0;
  for (const [group, entries] of Object.entries(now)) {
    const kept = stored[group] || [];
    out[group] = [...kept];
    for (const e of entries) {
      const old = kept.find((k) => k.kind === e.kind);
      if (!old) { out[group].push(e); added += 1; } else if (JSON.stringify(old) !== JSON.stringify(e)) {
        throw new Error(`${group}, ${e.kind}: the code gives something else than what is stored. Nothing was written: the code is wrong.`);
      }
    }
  }
  out.access = stored.access || makeAccess();
  if (!stored.access) added += 1;
  fs.writeFileSync(g.GOLDENS_FILE, `${JSON.stringify(out, null, 1)}\n`);
  console.log(`${added} added, ${Object.values(out).flat().length - added} as they were.`);
})().catch((e) => { console.error(e.message); process.exit(1); });
