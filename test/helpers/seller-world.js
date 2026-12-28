'use strict';
// The seller's world for contract-engine tests: a seller engine over a fake Junction41, with a buyer that can request.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { keyOf } = require('./key-of');
const { createSellerEngine } = require('../../src/access-contract-seller');
const { createContractStore } = require('../../src/access-contract-store');
const { createContractSigner } = require('../../src/sign-broker');
const intake = require('../../src/access-contract-intake');
const { testKey } = require('./real-identity');
const { makeContractRequest } = require('./contract-fixtures');
const { parseContractTerms, termsHash } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');

const SELLER = 'iL8d9bavSDDCMTm8UDY2NrkbWCo5DDvvvH';
const BUYER = 'iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km';
const OTHER_BUYER = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';
const PAY = 'RKZoTNUUFqWHRuiCaeQAgdWTBFHgnY7KGP';
const { TESTNET_FEE_ADDRESS: FEE } = require('../../src/platform-fee');
const TERMS_HASH = 'ab'.repeat(32);
const NOW = Math.floor(Date.now() / 1000);

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'accept-')); }
const plainKeystore = { isUnlocked: () => false };

// 2B Task 3: a data seller's dataset `apples`: its terms (as a catalog record carries them), the record Junction41 serves
// for it (GET /v1/datasets/:seller/:datasetId), and its entry in the seller's own agent-config.json `datasets`.
const DATASET = 'apples';
const DATA_LISTING = 'svc-data-1';
function dataTermsOf(over = {}) {
  return parseContractTerms({ modes: ['per_request', 'metered_term', 'pass'], unit: 'query', unitPrice: '0.0001', minDeposit: '0',
    termOptions: [{ days: 30, passPrice: '1' }], fairUse: { rps: 1000, concurrent: 64, dailyUnits: 10 },
    capacity: { maxContracts: 5, maxConcurrent: 2 }, ...over }, 'data');
}
function dataRecordOf(terms, over = {}) {
  return { seller: SELLER, sellerName: 'seller', datasetId: DATASET, title: 'Apples', description: 'Apples by colour', rows: 3, bytes: 100,
    fields: [{ name: 'id', type: 'number' }, { name: 'color', type: 'string' }, { name: 'name', type: 'string' }],
    pricing: { currency: 'VRSCTEST', amount: '0.0001' }, contractTerms: terms, contractTermsHash: termsHash(terms), serviceId: DATA_LISTING,
    catalogState: 'verified', ...over };
}

async function world({ maxContracts = 2, listingOver = {}, txCheck = null, nodeLag = null, storeDir = null, dataTerms = {}, keys = null, now = () => NOW, j41 = null, whyNotNow = null } = {}) {
  // `keys`: another world's keys, for a restart over the same store (storeDir).
  const sellerKey = keys ? keys.sellerKey : testKey();
  const buyerKey = keys ? keys.buyerKey : testKey();
  const intakeStore = intake.createIntakeStore(tmpDir(), { keystore: plainKeystore });
  const sellerIntake = await intake.currentIntake({ store: intakeStore, seller: SELLER, now: NOW });
  const dir = storeDir || tmpDir();
  const store = createContractStore(dir, { keystore: plainKeystore });
  const records = j41 || new Map(); // `j41`: Junction41's records, kept across a restart
  const answers = [];
  const logs = [];
  // 1F Task 8: what the engine emits, Junction41's latest dispute per contract, and the answers posted.
  const events = [];
  const disputes = new Map();
  const disputeAnswers = [];
  // 2B final fix wave (I2): the seller's ends posted, and `endHook(id, body)`, when set, answers instead (a failing end).
  const ends = [];
  const endWith = { hook: null };
  // 2B Task 3: Junction41's published dataset records by `seller/datasetId` (absent: 404), and the seller's local
  // datasets config by id. `datasets.lookup`, when set, answers getDataset instead (a failing lookup).
  const terms = dataTermsOf(dataTerms);
  const datasets = {
    terms,
    termsHash: termsHash(terms),
    records: new Map([[`${SELLER}/${DATASET}`, dataRecordOf(terms)]]),
    local: new Map([[DATASET, { id: DATASET, status: 'active' }]]),
    lookup: null,
    asked: [],
    // 2B final fix wave (I2): why a dataset can no longer be served (the runtime's unservableReason), by id; none: null.
    unservable: new Map(),
  };
  const client = {
    getDataset: async (seller, id) => {
      datasets.asked.push([seller, id]);
      if (datasets.lookup) return datasets.lookup(seller, id);
      const r = datasets.records.get(`${seller}/${id}`);
      if (!r) throw Object.assign(new Error('No such dataset for sale'), { statusCode: 404, code: 'DATASET_NOT_FOUND' });
      return r;
    },
    getContract: async (id) => records.get(id),
    listContracts: async (q = {}) => [...records.values()].filter((r) => r.seller === SELLER && (!q.state || r.state === q.state)),
    acceptContract: async (id, body) => {
      answers.push({ id, body });
      // Junction41 records an accept; a full answer leaves the request to the next seller-side event.
      if (body.text && records.has(id)) records.set(id, { ...records.get(id), state: 'accepted' });
      return { id };
    },
    getContractDispute: async (id) => {
      const d = disputes.get(id);
      if (!d) throw Object.assign(new Error('This contract has no dispute'), { statusCode: 404, code: 'CONTRACT_DISPUTE_NONE' });
      return d;
    },
    endContract: async (id, body) => {
      ends.push({ id, body });
      if (endWith.hook) return endWith.hook(id, body);
      const r = records.get(id);
      if (!r) throw Object.assign(new Error('Not found'), { statusCode: 404, code: 'NOT_FOUND' });
      if (!['active', 'paused', 'suspended'].includes(r.state)) {
        throw Object.assign(new Error(`The contract is ${r.state}`), { statusCode: 409, code: 'CONTRACT_STATE' });
      }
      records.set(id, { ...r, state: 'ended', endReason: 'seller_revoked' });
      return records.get(id);
    },
    answerContractDispute: async (id, body) => {
      disputeAnswers.push({ id, body });
      const d = disputes.get(id);
      if (!d || d.state !== 'open') throw Object.assign(new Error('No open dispute'), { statusCode: 409, code: 'CONTRACT_DISPUTE_NONE' });
      const accept = /\|Answer:accept\|/.test(body.text);
      const next = { ...d, state: accept ? 'found_buyer' : 'found_seller', how: accept ? 'accepted' : 'rejected' };
      disputes.set(id, next);
      return next;
    },
  };
  /** Fix batch W3: whose identity checks out. `buyers.set(iaddr, key)`: another buyer. */
  const buyers = keys && keys.buyers ? keys.buyers : new Map([[BUYER, buyerKey]]);
  const engine = createSellerEngine({
    seller: SELLER, network: 'verustest', client, intakeStore, store,
    keyChecker: { checkIdentity: async (iaddr) => (buyers.has(iaddr)
      ? { ok: true, state: { primaryaddresses: [buyers.get(iaddr).address], minimumsignatures: 1 } }
      : { ok: false, reason: 'chain_mismatch' }) },
    signer: createContractSigner({ key: keyOf({ wif: sellerKey.wif }), seller: SELLER }),
    listing: async (id) => (id === 'svc-model-1' ? { termsHash: TERMS_HASH, terms: { capacity: { maxContracts, maxConcurrent: 2 } }, payAddresses: [PAY], sovguard: false, ...listingOver } : null),
    localDataset: (id) => datasets.local.get(id) || null, payAddresses: [PAY],
    now, log: (l) => logs.push(l), txCheck, ...(nodeLag ? { nodeLag } : {}), emit: (type, data) => events.push({ type, data }), ...(whyNotNow ? { whyNotNow } : {}),
    // As the runtime's (unservableReason over what resolve finds): an id that is no declared dataset is unservable too, so
    // a model contract (no dataset) asked about by mistake is not excused here.
    unservable: (id) => datasets.unservable.get(id) || (datasets.local.has(id) ? null : 'dataset_undeclared'),
  });
  const request = async (over = {}) => {
    const req = await makeContractRequest({ buyer: BUYER, buyerKey, seller: SELLER, sellerIntakePub: sellerIntake.keypair.pub,
      termsHash: TERMS_HASH, pay: PAY, feePay: FEE, ts: NOW, ...over });
    records.set(req.record.id, req.record);
    return req;
  };
  /** A data contract request on `apples` at its published terms (2B Task 3). */
  const dataRequest = (over = {}) => request({ kind: 'data', dataset: DATASET, listing: DATA_LISTING, termsHash: datasets.termsHash, ...over });
  return { sellerKey, buyerKey, buyers, sellerIntake, store, dir, records, answers, logs, engine, request, dataRequest, datasets, client, events, disputes, disputeAnswers, ends, endWith };
}

module.exports = { world, SELLER, BUYER, OTHER_BUYER, PAY, FEE, TERMS_HASH, NOW, tmpDir, plainKeystore, DATASET, DATA_LISTING, dataTermsOf, dataRecordOf };
