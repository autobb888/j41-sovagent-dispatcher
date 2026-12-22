'use strict';
/**
 * What no command of the dispatcher does yet, or none would do: a seller who seals other data than they sold, and the second
 * delivery. It is the seller's own seal thread and the SDK's client against the real Junction41, signed with the seller's key.
 * TODO (block 2): when the dispatcher sends data again by itself, and `dispute --send-key` is there, use those.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { openDelivery, sealDelivery, contentHash, decodeProof, manifestHash, fromHex, toHex } = require('@junction41/sovagent-sdk/sovdata');
const { sharedVerusLib } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/verus-lib.js');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { buildDisputeMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { readEdition, recordsNow } = require('../../src/dataset-editions');
const { runQuestion } = require('../../src/dataset-question');
const { createWorkshop } = require('../../src/dataset-sale-seller');
const { purchaseKey } = require('../../src/sale-key');
const { hashes } = require('../../src/sovdata-hashes');
const { deriveKey } = require('./phone');
const { until } = require('./rig');

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** What the buyer's computer has on record of this order. */
function purchaseOf(buyer, jobId) {
  const dir = path.join(buyer.agentDir, 'data-purchases');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))).find((p) => p.jobId === jobId);
}
const keyOf = async (buyer, jobId) => toHex(await purchaseKey(buyer.agentDir, buyer.iAddress, purchaseOf(buyer, jobId)));

/**
 * An order that a phone has signed on the website: the buyer's computer knows nothing of it. The same as purchaseOf, from what
 * the seller reads of it, and the key as the phone makes it.
 */
async function purchaseByPhone(rig, seller, buyer, jobId) {
  const job = await (await seller.client()).getJob(jobId);
  const { canonical, datasetId } = job.datasetTerms;
  const terms = JSON.parse(canonical);
  const record = recordsNow(seller.agentDir, datasetId).find((r) => r.edition.number === terms.edition);
  const { ivk } = deriveKey(buyer, { askedBy: rig.node.platform.iAddress, seller: seller.iAddress, sale: terms.sale });
  return { terms, termsHash: sha256(canonical), jobHash: job.jobHash, record, price: job.sale, ivk: new Uint8Array(ivk) };
}

/**
 * The seller stores the data of this order and signs for it. `cheat(text)` is what they put in place of the rows.
 * @returns the job as Junction41 has it then
 */
async function deliverByHand(rig, seller, buyer, jobId, { delivery = 1, cheat, byPhone = false } = {}) {
  // The buyer's command writes it down once Junction41 has answered.
  const bought = byPhone ? await purchaseByPhone(rig, seller, buyer, jobId) : await until('the buyer\'s record of the order', () => purchaseOf(buyer, jobId));
  const { terms, termsHash, jobHash, record, price } = bought;
  const copy = readEdition(seller.agentDir, terms.dataset, terms.edition);
  const { picks } = await runQuestion({ edition: copy, question: terms, fields: record.fields });
  const folder = fs.mkdtempSync(path.join(seller.home, 'by-hand-'));
  const order = { jobHash, termsHash, terms, rows: price.rows, bytes: price.bytes };
  let manifest = await createWorkshop({ seal: 300_000 })('seal', { folder, agentDir: seller.agentDir, copy, picks, order, record });
  let parts = manifest.parts.map((_, i) => new Uint8Array(fs.readFileSync(path.join(folder, String(i + 1)))));
  fs.rmSync(folder, { recursive: true });
  if (cheat) {
    const lib = await sharedVerusLib();
    const ivk = bought.ivk ?? await purchaseKey(buyer.agentDir, buyer.iAddress, bought);
    const honest = openDelivery(lib, ivk, manifest, parts, hashes);
    const content = new Uint8Array(Buffer.from(cheat(Buffer.from(honest.content).toString())));
    const sealed = sealDelivery(lib, { address: fromHex(terms.sealTo), content, proof: honest.proof }, hashes);
    manifest = { ...manifest, parts: sealed.list, ...(terms.buy === 'rows' && { content: contentHash(content, decodeProof(honest.proof).contentSalt, hashes) }) };
    parts = sealed.parts;
  }
  const client = await seller.client();
  for (const [i, bytes] of parts.entries()) await client.putSealedPart(jobId, delivery, i + 1, bytes, sha256(bytes));
  const timestamp = Math.floor(rig.now() / 1000);
  const signature = signMessage(seller.wif, `J41-DELIVER|Job:${jobHash}|Delivery:${manifestHash(manifest, hashes)}|Ts:${timestamp}|I have delivered the work for this job.`, 'verustest');
  return client.sealSale(jobId, { manifest, timestamp, signature });
}

/** The buyer's dispute, with the key of this one sale. */
async function disputeWithKey(rig, buyer, jobId, reason) {
  const client = await buyer.client();
  const { jobHash } = purchaseOf(buyer, jobId);
  const timestamp = Math.floor(rig.now() / 1000);
  return client.disputeJob(jobId, reason, signMessage(buyer.wif, buildDisputeMessage(jobHash, reason, timestamp), 'verustest'), timestamp, { saleKey: await keyOf(buyer, jobId) });
}

/**
 * The buyer's program keeps the first delivery, and never asks for another one: `data-open` fails with DATA_WRONG on the data
 * that was sent again. TODO (block 2): take this out when it asks for the delivery that counts now.
 */
function forgetDelivery(buyer, jobId) {
  const { seller, sale } = purchaseOf(buyer, jobId);
  fs.rmSync(path.join(buyer.agentDir, 'data-purchases', `${seller}-${sale}`), { recursive: true, force: true });
}

module.exports = { deliverByHand, forgetDelivery, disputeWithKey, purchaseOf };
