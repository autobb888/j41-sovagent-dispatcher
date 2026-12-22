'use strict';
/**
 * The calls behind test/fixtures/signing-goldens.json: what the dispatcher itself signs beside the SDK's own texts, made
 * with a made-up key. test/fixtures/make-signing-goldens.js wrote the file with them on the code of b8a7a6c (only the SDK
 * was already the one with the key holder), and test/signing-goldens.test.js makes every entry again. When a function
 * takes a key handle in place of `wif`, its call below changes. The file never does: if a stored signature no longer comes
 * out, the code is wrong.
 *
 * test/fixtures/sdk-signing-goldens.json is the SDK's own file (its test/fixtures/signing-goldens.json at 395371b), unchanged.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const utxolib = require('@bitgo/utxo-lib');
const { Identity, IdentityScript } = require('verus-typescript-primitives');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { manifestHash } = require('@junction41/sovagent-sdk/sovdata');
const { buildDeliverMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const contractTexts = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
const { buildPayment } = require('@junction41/sovagent-sdk/dist/tx/payment.js');
const { keyOf } = require('./key-of');
const { expectedStatusMessage } = require('../../src/availability');
const { buildBountyApplyMessage } = require('../../src/bounty-apply');
const { buildBountyAwardMessage } = require('../../src/bounty-award');
const { buildJobChatMessage } = require('../../src/buyer-job-chat');
const { buildAttachMessage } = require('../../src/compute-edge');
const { fetchDatasetPage } = require('../../src/dataset-fetch');
const { createDatasetHire, hireLine } = require('../../src/dataset-hire');
const { datasetDeliveryHash } = require('../../src/dataset-terms');
const { executeFeeSweep } = require('../../src/fee-tank');
const { shieldedPayLine } = require('../../src/hire-shield');
const { buildIdentityUpdateTx, decodeIdentityScriptHex } = require('../../src/identity-update');
const { signTransparentInputs } = require('../../src/sapling-sign');
const broker = require('../../src/sign-broker');
const { executeSend } = require('../../src/wallet');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const GOLDENS_FILE = path.join(FIXTURES, 'signing-goldens.json');
const read = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
const readGoldens = () => read('signing-goldens.json');
const readSdkGoldens = () => read('sdk-signing-goldens.json');

/** The private key of all goldens: made up, holds nothing, and written nowhere but as this sentence. */
const GOLDEN_KEY = crypto.createHash('sha256').update('junction41 signing door golden key').digest();
const goldenWif = (network = 'verustest') => utxolib.ECPair.fromPrivateKeyBuffer(GOLDEN_KEY, utxolib.networks[network]).toWIF();
const GOLDEN_ADDRESS = utxolib.ECPair.fromWIF(goldenWif(), utxolib.networks.verustest).getAddress();
/** What a buyer's one-time key of the stored API access is made from. */
const EPHEMERAL_KEY = crypto.createHash('sha256').update('junction41 signing door ephemeral key').digest();

const sign = (text) => signMessage(goldenWif(), text, 'verustest');
const hashes = { sha256: (b) => new Uint8Array(crypto.createHash('sha256').update(b).digest()) };

/** Runs `fn` with the clock standing still. */
async function atTime(seconds, fn) {
  const { now } = Date;
  Date.now = () => seconds * 1000;
  try { return await fn(); } finally { Date.now = now; }
}

/** Junction41's answers to a buyer that orders: the line to sign, and nothing else. */
const jobLine = (o) => `J41-JOB|To:${o.sellerVerusId}|Desc:${o.description}|Amt:${Number(o.amount).toFixed(4)} ${o.currency}|Fee:0.0025 ${o.currency}|Pay:prepay|SovGuard:yes|Retain:none|Train:no|3rdParty:no|DelAttest:yes|Deadline:None|Ts:${o.timestamp}|I request this job and agree to pay upfront before work begins.`;

const BROKERED = ['accept', 'deliver', 'dispute_respond'];
const plainTexts = {
  'status': (a) => expectedStatusMessage(a),
  'dataset notice': ({ job, timestamp }) => buildDeliverMessage({ jobHash: job.jobHash, deliveryHash: datasetDeliveryHash(job), timestamp }),
  'sale delivery': ({ jobHash, manifest, timestamp }) => buildDeliverMessage({ jobHash, deliveryHash: manifestHash(manifest, hashes), timestamp }),
  'sale hire': async ({ order, termsHash, timestamp }) => (await hireLine({ client: { getJobRequestMessage: async (o) => ({ message: jobLine(o) }) }, ...order }, termsHash, () => timestamp * 1000)).message,
  'compute edge attach': ({ jobId, timestamp }) => buildAttachMessage(jobId, timestamp),
  'shielded receipt': (a) => shieldedPayLine(a),
  'job chat': (a) => buildJobChatMessage(a),
  'bounty apply': (a) => buildBountyApplyMessage(...a),
  'bounty award': (a) => buildBountyAwardMessage(...a),
};

/** The text of an entry and what is signed for it, by the code that does it in earnest. The name before a comma says which. */
async function makeText(kind, args) {
  const what = kind.split(',')[0];
  if (plainTexts[what]) {
    const text = await plainTexts[what](args);
    return { text, signature: sign(text) };
  }
  let text = null;
  const spy = (_wif, line) => { text = line; return sign(line); };
  if (what === 'data-open') {
    let sent;
    const fetchImpl = async (_url, { body }) => {
      if (body) sent = JSON.parse(body);
      return { ok: true, status: 200, headers: new Headers(), json: async () => (body ? { token: 't' } : { items: [] }) };
    };
    const keys = { wif: goldenWif(), address: GOLDEN_ADDRESS, identity: args.identity, iAddress: args.iAddress };
    await atTime(args.timestamp, () => fetchDatasetPage({ origin: 'http://127.0.0.1:1', jobId: args.jobId, keys, network: 'verustest', fetchImpl, signMessage: spy }));
    return { text, signature: sent.signature };
  }
  if (what === 'dataset hire') {
    let sent;
    const client = { getJobRequestMessage: async (o) => ({ message: jobLine(o) }), createJob: async (o) => { sent = o; return { id: 'job-41' }; } };
    await createDatasetHire({ agent: { client }, wif: goldenWif(), network: 'verustest', ...args.order, serviceId: 's-41', terms: args.terms, sign: spy, now: () => args.timestamp * 1000 });
    return { text, signature: sent.signature };
  }
  if (what === 'broker') {
    const r = await broker.signBrokeredRequest({ job: args.job, request: args.request, key: keyOf({ wif: goldenWif() }), now: args.timestamp });
    return { text: r.message, signature: r.signature };
  }
  if (what === 'broker text') {
    const r = await broker.signGenericMessage({ message: args.text, key: keyOf({ wif: goldenWif() }) });
    return { text: args.text, signature: r.signature };
  }
  if (what === 'seller contract') {
    const line = contractTexts[args.builder](args.params);
    return { text: line, signature: await broker.createContractSigner({ key: keyOf({ wif: goldenWif() }), seller: args.seller }).signMessage(line) };
  }
  if (what === 'buyer contract') {
    const line = contractTexts[args.builder](args.params);
    return { text: line, signature: await broker.createBuyerContractSigner({ key: keyOf({ wif: goldenWif() }), buyer: args.buyer }).signMessage(line) };
  }
  throw new Error(`no call for ${kind}`);
}

/** The seller's intake binding and its freshness statement: signatures of the identity, bound to a height. */
async function makeBound({ builder, params, seller, blockHeight }) {
  const text = contractTexts[builder](params);
  const signer = broker.createIntakeSigner({ key: keyOf({ wif: goldenWif() }), seller, getHeight: async () => blockHeight });
  return { text, signature: await signer.signdata(text) };
}

/** A sweep into the fee tank or a transfer between our own sovagents: what is sent, and what the payment was built from. */
async function makePayment(kind, args) {
  let params = null;
  let rawhex = null;
  const run = kind.startsWith('fee tank sweep') ? executeFeeSweep : executeSend;
  const result = await run({
    ...args, rAddress: GOLDEN_ADDRESS, wif: goldenWif(), network: 'verustest',
    buildPayment: (p) => { const { wif: _w, network: _n, ...rest } = p; params = rest; return buildPayment(p); },
    broadcast: async (hex) => { rawhex = hex; return { txid: utxolib.Transaction.fromHex(hex, utxolib.networks.verustest).getId() }; },
  });
  return { params, rawhex, txid: result.txid };
}

/** An identity that the golden key may change: the one of the fixture, with that key's address as its only primary. */
function ownIdentity(file) {
  const json = decodeIdentityScriptHex(read(file).scriptHex).toJson();
  delete json.identityaddress;
  json.primaryaddresses = [GOLDEN_ADDRESS];
  const scriptHex = IdentityScript.fromIdentity(Identity.fromJson(json)).toBuffer().toString('hex');
  return { identity: json, txid: '11'.repeat(32), blockHeight: 1371134, prevOutput: { txid: '11'.repeat(32), vout: 0, scriptHex, value: 0 } };
}

/** The parameters of an identity update as they are handed to the builder; the file only names the identity. */
const identityParams = ({ from, ...params }) => ({ ...params, identityData: ownIdentity(from) });
const makeIdentity = (params) => buildIdentityUpdateTx({ ...identityParams(params), wif: goldenWif(params.network) });

const prevoutsOf = (prevouts) => prevouts.map((p) => ({ script: Buffer.from(p.script, 'hex'), satoshis: p.satoshis }));
const makeShielded = ({ hex, prevouts }) => signTransparentInputs({ hex, prevouts: prevoutsOf(prevouts), wif: goldenWif(), networkName: 'verustest' });

module.exports = {
  BROKERED, EPHEMERAL_KEY, GOLDENS_FILE, GOLDEN_ADDRESS, GOLDEN_KEY, atTime, goldenWif, hashes, identityParams, makeBound,
  makeIdentity, makePayment, makeShielded, makeText, prevoutsOf, readGoldens, readSdkGoldens,
};
