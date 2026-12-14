'use strict';
// The seller's world for contract-engine tests: a seller engine over a fake Junction41, with a buyer that can request.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSellerEngine } = require('../../src/access-contract-seller');
const { createContractStore } = require('../../src/access-contract-store');
const { createContractSigner } = require('../../src/sign-broker');
const intake = require('../../src/access-contract-intake');
const { testKey } = require('./real-identity');
const { makeContractRequest } = require('./contract-fixtures');

const SELLER = 'iL8d9bavSDDCMTm8UDY2NrkbWCo5DDvvvH';
const BUYER = 'iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km';
const OTHER_BUYER = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';
const PAY = 'RKZoTNUUFqWHRuiCaeQAgdWTBFHgnY7KGP';
const FEE = 'RFgbPkbeFADR2tMk6sAW9teTKtzTbWnTMT';
const TERMS_HASH = 'ab'.repeat(32);
const NOW = Math.floor(Date.now() / 1000);

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'accept-')); }
const plainKeystore = { isUnlocked: () => false };

async function world({ maxContracts = 2, listingOver = {}, txCheck = null, storeDir = null } = {}) {
  const sellerKey = testKey();
  const buyerKey = testKey();
  const intakeStore = intake.createIntakeStore(tmpDir(), { keystore: plainKeystore });
  const sellerIntake = await intake.currentIntake({ store: intakeStore, seller: SELLER, now: NOW });
  const dir = storeDir || tmpDir();
  const store = createContractStore(dir, { keystore: plainKeystore });
  const records = new Map();
  const answers = [];
  const logs = [];
  // 1F Task 8: what the engine emits, Junction41's latest dispute per contract, and the answers posted.
  const events = [];
  const disputes = new Map();
  const disputeAnswers = [];
  const client = {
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
  const engine = createSellerEngine({
    seller: SELLER, network: 'verustest', client, intakeStore, store,
    keyChecker: { checkIdentity: async (iaddr) => (iaddr === BUYER
      ? { ok: true, state: { primaryaddresses: [buyerKey.address], minimumsignatures: 1 } }
      : { ok: false, reason: 'chain_mismatch' }) },
    signer: createContractSigner({ wif: sellerKey.wif, network: 'verustest', seller: SELLER }),
    listing: async (id) => (id === 'svc-model-1' ? { termsHash: TERMS_HASH, terms: { capacity: { maxContracts, maxConcurrent: 2 } }, payAddresses: [PAY], sovguard: false, ...listingOver } : null),
    now: () => NOW, log: (l) => logs.push(l), txCheck, emit: (type, data) => events.push({ type, data }),
  });
  const request = async (over = {}) => {
    const req = await makeContractRequest({ buyer: BUYER, buyerKey, seller: SELLER, sellerIntakePub: sellerIntake.keypair.pub,
      termsHash: TERMS_HASH, pay: PAY, feePay: FEE, ts: NOW, ...over });
    records.set(req.record.id, req.record);
    return req;
  };
  return { sellerKey, buyerKey, sellerIntake, store, dir, records, answers, logs, engine, request, client, events, disputes, disputeAnswers };
}

module.exports = { world, SELLER, BUYER, OTHER_BUYER, PAY, FEE, TERMS_HASH, NOW, tmpDir, plainKeystore };
