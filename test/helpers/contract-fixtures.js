'use strict';
// Stage 1C: a test buyer that makes a real contract request the way the buyer dispatcher will (Task 9): a
// per-contract seal key, K_grant wrapped to the seller's intake key, a per-contract Ed25519 key, the J41-CONTRACT text
// signed with the buyer's key, and the record Junction41 serves for it (contractRecord's fields).
const crypto = require('node:crypto');
const { generateSealKeys, wrapSecret } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { encodeWrap, wrapHash, encodeSealPublicKey } = require('@junction41/sovagent-sdk/dist/contracts/wire.js');
const { buildContractText, contractRef } = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');

const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hex = (u8) => Buffer.from(u8).toString('hex');

async function makeContractRequest({
  buyer, buyerKey, seller, sellerIntakePub, sgEpoch = 0, listing = 'svc-model-1', kind = 'model', mode = 'metered_term', term = 30,
  termsHash, price = '0.0001', currency = 'VRSCTEST', pay, fee = '0', feePay, pred = null, carry = '0', sgToBuyer = false,
  sgToSeller = false, ts = Math.floor(Date.now() / 1000), wrapTo = null, dataset = null,
}) {
  const nonce = crypto.randomBytes(32).toString('hex');
  const buyerSeal = await generateSealKeys(new Uint8Array(crypto.randomBytes(32)), { fromIAddr: buyer, toIAddr: seller, index: 0 });
  const kGrant = new Uint8Array(crypto.randomBytes(32));
  const to = wrapTo || sellerIntakePub;
  const intakeWrap = encodeWrap(await wrapSecret(kGrant, to, {
    jobRef: nonce, senderIAddr: buyer, recipientIAddr: seller, recipientKeyId: to.keyId, purpose: 'contract-intake',
  }));
  const ed = crypto.generateKeyPairSync('ed25519');
  const edPriv = ed.privateKey;
  const edPub = Buffer.from(ed.publicKey.export({ format: 'jwk' }).x, 'base64url');
  const relayToken = crypto.randomBytes(32);
  const fields = {
    nonce, buyer, seller, listing, dataset, kind, mode, term, termsHash, price, currency, pay, fee, feePay,
    buyerKey: hex(buyerSeal.pub.keyId), buyerSig: sha256Hex(edPub), relay: sha256Hex(relayToken), wrap: wrapHash(intakeWrap),
    sgToBuyer, sgToSeller, sgEpoch, pred, carry, ts,
  };
  const text = buildContractText(fields);
  const record = {
    id: crypto.randomUUID(), nonce, buyer, seller, listingId: listing, datasetId: dataset, kind, mode, termDays: term, termsHash,
    price, currency, payAddress: pay, fee, feeAddress: feePay, buyerKey: encodeSealPublicKey(buyerSeal.pub), buyerKeyId: hex(buyerSeal.pub.keyId),
    buyerSigPk: hex(edPub), sellerSigPk: null, intakeWrap, intakeWrapHash: wrapHash(intakeWrap), acceptWrap: null, acceptWrapHash: null,
    ref: contractRef(text), sgBuyer: sgToBuyer, sgSeller: sgToSeller, sgEpoch, predecessorId: null, carry,
    buyerText: text, buyerSignature: signMessage(buyerKey.wif, text, 'verustest'), state: 'requested',
  };
  return { record, fields, kGrant, buyerSeal, edPriv, edPub, relayToken, nonce, text };
}

/** Rebuild and re-sign a request after changing its fields (a tampered or different request). */
function resign(req, buyerKey, over) {
  const fields = { ...req.fields, ...over };
  const text = buildContractText(fields);
  return { ...req.record, buyerText: text, buyerSignature: signMessage(buyerKey.wif, text, 'verustest'), ref: contractRef(text) };
}

module.exports = { makeContractRequest, resign, sha256Hex, hex };
