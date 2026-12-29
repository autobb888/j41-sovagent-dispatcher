'use strict';
/**
 * Host-side signing broker — CONSTRAINED SIGNER (not an oracle).
 *
 * The dispatcher holds the Verus WIF; the job container never does. When the
 * container needs a signature for a job action it sends a sign-request; the
 * broker RECONSTRUCTS the exact message from the dispatcher's OWN authoritative
 * job record (fetched from the platform) and signs that — it never trusts
 * container-supplied amounts, identities, or raw message bytes.
 *
 * Consequence: of these messages a fully-compromised / prompt-injected container
 * can only ever obtain the legitimate action of ITS OWN job at the REAL amount.
 * It cannot:
 *   - inflate the amount (the Amt comes from the authoritative job, not the request),
 *   - sign for a different job (jobId must match the container's assigned job),
 *   - have another protocol message signed (only known types are built),
 *   - request a rogue identity update / payment (those are not broker types).
 *
 * A hire that began with a whole order (signed-order.js) is taken with a text that names that order, and its worker may ask for more time or
 * budget with a signed step. The worker hands that text in, because only it knows what it asks for. It is read here, held against this
 * dispatcher's own record of the hire, and what is signed is made here from both. Nothing else that is signed inside a hire comes from a
 * worker: a yes, and an answer to a dispute, are the owner's.
 *
 * Every other text goes through signGenericMessage below. That one refuses what has
 * the shape of a protocol message, and what is too long.
 */

const {
  buildDeliverMessage,
  buildDisputeRespondMessage,
  buildMoreV1,
  hireFee,
  readDisputeAnswerV1,
  readMoreV1,
  readMoreYesV1,
  readReworkYesV1,
  assertNotProtocolMessage,
} = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { assertSignature } = require('@junction41/sovagent-sdk/dist/identity/signature-form.js');
const { isValidJobId } = require('./job-id');
const { acceptText, isNewHire } = require('./signed-order');

const MAX_TS_SKEW_S = 300;
const HEX64 = /^[0-9a-f]{64}$/i;
/** In a hire with a whole order a delivery names the whole hash in the one way to write it, or says with a dash that there is no file. */
const NEW_DELIVERY = /^(?:[0-9a-f]{64}|-)$/;
/** Hard ceiling on the size of a generic-message signing request. The
 *  legitimate paths (auth challenge ~64 chars, JCS attestation ~500 chars,
 *  status messages ~200 chars, bounty/job/review payloads <2KB) all sit
 *  well under this — but a compromised container shouldn't be able to use
 *  the signer as a bulk-data oracle either. */
const MAX_GENERIC_MESSAGE_BYTES = 4096;

/** Error with a machine-readable code for the broker's policy rejections. */
class BrokerPolicyError extends Error {
  constructor(code, message) { super(message); this.code = code; this.name = 'BrokerPolicyError'; }
}

/** More time or budget for the worker's own job, made here from what it asks for and from the record of the hire. */
function buildMore(job, text, now) {
  if (job.signedSteps !== true) throw new BrokerPolicyError('NO_SIGNED_STEPS', 'This hire has no signed steps');
  let asked;
  try { asked = readMoreV1(text); } catch { throw new BrokerPolicyError('STEP_REFUSED', 'A worker asks for more time or budget, and for nothing else'); }
  if (Math.abs(asked.ts - now) > MAX_TS_SKEW_S) throw new BrokerPolicyError('STEP_REFUSED', 'The time of this step isn\'t now');
  const { what, amount, minutes, wordsHash, ts } = asked;
  const message = buildMoreV1({ ref: job.jobHash, what, amount, fee: hireFee(amount), currency: job.currency, minutes, wordsHash, ts });
  if (message !== text) throw new BrokerPolicyError('STEP_REFUSED', 'This step is for another hire, or its fee or currency isn\'t the hire\'s');
  return { message, timestamp: ts };
}

/**
 * Build the exact message the broker is willing to sign for a request, using
 * ONLY the authoritative job record for any security-bearing field.
 *
 * @param {object} job - Authoritative job record (from the platform). Requires
 *                       { id, jobHash, buyerVerusId, amount, currency }.
 * @param {object} request - Container request: { type, jobId, ...typeFields }.
 * @param {number} now - Unix seconds (timestamp bound into the signature).
 * @returns {{ message: string, timestamp: number }}
 * @throws {BrokerPolicyError} on any policy violation.
 */
function buildBrokeredMessage(job, request, now = Math.floor(Date.now() / 1000)) {
  if (!job || !job.id) throw new BrokerPolicyError('NO_JOB', 'No authoritative job record');
  if (!request || typeof request.type !== 'string') {
    throw new BrokerPolicyError('BAD_REQUEST', 'Malformed sign request');
  }
  // The container may only ever sign for the exact job it was dispatched for.
  if (request.jobId !== job.id) {
    throw new BrokerPolicyError('JOB_MISMATCH', `Request jobId ${request.jobId} != assigned job ${job.id}`);
  }
  if (!job.jobHash) throw new BrokerPolicyError('NO_JOBHASH', 'Authoritative job has no jobHash');

  const timestamp = now;

  switch (request.type) {
    case 'accept': {
      // Amount/buyer/hash ALL come from the authoritative job — never the request.
      try { return { message: acceptText(job, timestamp), timestamp }; } catch (e) { throw new BrokerPolicyError(e.code || 'ERROR', e.message); }
    }
    case 'deliver': {
      // deliveryHash is a SHA-256 commitment to the delivered content — not a
      // fund-bearing field, but it must be a well-formed hash; the job binding
      // (jobHash) is authoritative.
      const deliveryHash = request.deliveryHash;
      if (typeof deliveryHash !== 'string' || !(isNewHire(job) ? NEW_DELIVERY : HEX64).test(deliveryHash)) {
        throw new BrokerPolicyError('BAD_DELIVERY_HASH', 'deliveryHash must be a 64-char hex SHA-256');
      }
      const message = buildDeliverMessage({ jobHash: job.jobHash, deliveryHash, timestamp });
      return { message, timestamp };
    }
    case 'dispute_respond': {
      const action = request.action;
      if (!['refund', 'rework', 'rejected'].includes(action)) {
        throw new BrokerPolicyError('BAD_ACTION', `Invalid dispute action: ${action}`);
      }
      const message = buildDisputeRespondMessage({ jobHash: job.jobHash, action, timestamp, isSealed: !!job.sealed });
      return { message, timestamp };
    }
    case 'step':
      return buildMore(job, request.text, now);
    default:
      // Default-deny: identity updates, payments, and arbitrary strings are NOT
      // brokered here. (Identity-update txs are built+signed by the dispatcher
      // itself from its own data; payments stay dispatcher-initiated and gated.)
      throw new BrokerPolicyError('UNSUPPORTED_TYPE', `Broker will not sign type: ${request.type}`);
  }
}

/** What a worker hears while the key can't sign (our Verus node is off, or behind). It says nothing about the text, so the worker asks again. */
const AWAY = { ok: false, code: 'SIGNER_AWAY', retryable: true, reason: 'The signer is away. Nothing was signed. Ask again in a moment.' };

/**
 * Asks the key (src/signer) for a signature of a text that the policy let through. Only a signature counts as one: a key that
 * fails, or gives something else, is an answer to the container and never a throw. `why`: for the log here, never for the container.
 */
async function signed(key, message) {
  try {
    const signature = await key.signMessage(message);
    assertSignature(signature, 'signing broker');
    return { ok: true, signature };
  } catch (e) {
    if (e.isSignerAway) return { ...AWAY, why: e.message };
    return { ok: false, code: e.code === 'NOT_A_SIGNATURE' ? e.code : 'SIGN_ERROR', reason: e.message };
  }
}

/**
 * Validate + sign a container sign-request. Returns the signature plus the
 * timestamp the broker used (the container must pass that exact timestamp to
 * the platform API alongside the signature).
 *
 * @returns {Promise<{ ok: true, signature: string, timestamp: number, message: string }
 *          | { ok: false, code: string, reason: string }>}
 */
async function signBrokeredRequest({ job, request, key, now }) {
  let built;
  try {
    built = buildBrokeredMessage(job, request, now);
  } catch (e) {
    if (e instanceof BrokerPolicyError) return { ok: false, code: e.code, reason: e.message };
    return { ok: false, code: 'ERROR', reason: e.message };
  }
  const answer = await signed(key, built.message);
  return answer.ok ? { ...answer, timestamp: built.timestamp, message: built.message } : answer;
}

/**
 * Sign an arbitrary container-supplied message under the *generic* policy.
 * Used for the non-broker-gated paths: auth challenge, registerWithJ41
 * payload, status changes, bounty/job/review payloads, deletion attestation
 * (canonical-JSON of the attestation payload).
 *
 * The policy is:
 *   1. Length cap (`MAX_GENERIC_MESSAGE_BYTES`) — no bulk oracle.
 *   2. `assertNotProtocolMessage` (NFKC + zero-width strip + `/^J41-[a-z0-9-]*\|/i`)
 *      — refuse anything shaped like a `J41-<ACTION>|…` protocol message.
 *      Those MUST go through `signBrokeredRequest` so the message is
 *      reconstructed from authoritative state; otherwise a MITM auth
 *      challenge could trick the agent into signing, e.g., a deposit
 *      report or a status change.
 *
 * @returns {Promise<{ ok: true, signature: string }
 *          | { ok: false, code: string, reason: string }>}
 */
async function signGenericMessage({ message, key }) {
  if (typeof message !== 'string') {
    return { ok: false, code: 'BAD_MESSAGE', reason: 'message must be a string' };
  }
  // Byte-length cap (UTF-8). Reject early so an attacker can't tie up the
  // signer with megabyte messages.
  const byteLen = Buffer.byteLength(message, 'utf8');
  if (byteLen > MAX_GENERIC_MESSAGE_BYTES) {
    return {
      ok: false,
      code: 'MESSAGE_TOO_LARGE',
      reason: `message is ${byteLen} bytes; max ${MAX_GENERIC_MESSAGE_BYTES}`,
    };
  }
  // Oracle defense: refuse to sign anything that looks like a J41 protocol
  // message via the generic path. The brokered path is the only way to get
  // a `J41-<ACTION>|…` signature, and it reconstructs the bytes itself.
  try {
    assertNotProtocolMessage(message);
  } catch (e) {
    return { ok: false, code: 'PROTOCOL_SHAPED', reason: e.message };
  }
  return signed(key, message);
}

const I_ADDR = /^i[1-9A-HJ-NP-Za-km-z]{20,60}$/;

/**
 * Stage 1C Task 4: the seller's `signdata` signer for its intake key bindings — CONSTRAINED, like the broker. It signs
 * only two shapes, both naming this seller as owner: an intake binding of j41-seal-v2 (J41-KEY-V2|intake|…) and a
 * freshness statement (J41-FRESH|…). The datahash is sha256 of the exact text; the signature is the CIdentitySignature
 * v2 verusd's `signdata` makes, bound to the chain height `getHeight` returns. The intake code gets this object and
 * never the key.
 */
function createIntakeSigner({ key, seller, getHeight }) {
  if (!key || typeof getHeight !== 'function' || !I_ADDR.test(String(seller || ''))) {
    throw new Error('createIntakeSigner: a key, the seller i-address and getHeight are required');
  }
  const binding = new RegExp(`^J41-KEY-V2\\|intake\\|j41-seal-v2\\|${seller}\\|-\\|[0-9]{1,10}\\|[0-9a-f]{86}\\|[0-9a-f]{64}\\|[a-z0-9-]+(,[a-z0-9-]+)*\\|[0-9]{1,12}\\|[0-9]{1,12}$`);
  const fresh = new RegExp(`^J41-FRESH\\|${seller}\\|[0-9a-f]{64}\\|[0-9]{1,10}\\|[0-9]{1,12}$`);
  return {
    async signdata(text) {
      if (typeof text !== 'string' || !(binding.test(text) || fresh.test(text))) {
        throw new BrokerPolicyError('SIGNDATA_REFUSED', 'Only this seller\'s intake binding and freshness statement are signed here');
      }
      const blockHeight = await getHeight();
      const datahashHex = require('crypto').createHash('sha256').update(text, 'utf8').digest('hex');
      return key.signDatahash({ signerIAddress: seller, datahashHex, blockHeight });
    },
  };
}

/**
 * Stage 1C Task 6: the seller's `signmessage` signer for its answers to contract requests — CONSTRAINED. It signs only
 * a J41-CONTRACT-ACCEPT or a J41-CONTRACT-FULL text, each matched whole, with the key's compact signature (what
 * Junction41 verifies against a primary address). The contract code gets this object and never the key. 1F adds the
 * dispute answer; the 2B final fix wave (I2) the seller's own end (By:seller, Reason:seller_revoked).
 */
function createContractSigner({ key, seller }) {
  if (!key || !I_ADDR.test(String(seller || ''))) throw new Error('createContractSigner: a key and the seller i-address are required');
  const accept = /^J41-CONTRACT-ACCEPT\|v:1\|Nonce:[0-9a-f]{64}\|Ref:[0-9a-f]{64}\|SellerSig:[0-9a-f]{64}\|SWrap:[0-9a-f]{64}\|SG-ToSeller:(on|off)@[0-9]{1,7}\|Ts:[0-9]{1,12}$/;
  const full = /^J41-CONTRACT-FULL\|v:1\|Nonce:[0-9a-f]{64}\|Listing:[^|\r\n]{1,256}\|Ts:[0-9]{1,12}$/;
  // 1F: the seller's answer to a count dispute (the owner's command; nothing answers on its own).
  const answer = /^J41-CONTRACT-DISPUTE-ANSWER\|v:1\|Nonce:[0-9a-f]{64}\|Answer:(?:accept|reject)\|Ts:[0-9]{1,12}$/;
  // 2B final fix wave (I2): the seller's end of a contract it sold, By:seller and only for seller_revoked (a dataset it
  // can no longer serve, or the owner's `contracts end`). Junction41 checks the signer is the contract's seller.
  const end = /^J41-CONTRACT-END\|v:1\|Nonce:[0-9a-f]{64}\|By:seller\|Reason:seller_revoked\|Ts:[0-9]{1,12}$/;
  return {
    async signMessage(text) {
      if (typeof text !== 'string' || !(accept.test(text) || full.test(text) || answer.test(text) || end.test(text))) {
        throw new BrokerPolicyError('CONTRACT_SIGN_REFUSED', 'Only a contract accept, full answer, dispute answer or seller end is signed here');
      }
      return key.signMessage(text);
    },
  };
}

/** What was deleted of a sealed hire's worker, and how. Its folders by the names that the worker knew: no path of this machine. */
const SEALED_BOXES = {
  container: { id: (jobId) => `j41-sealed-${jobId}`, dataVolumes: ['/app/job', '/app/hire'], deletionMethod: 'container-destroy+volume-rm' },
  process: { id: (jobId) => `local-${jobId}`, dataVolumes: ['worker', 'for-worker'], deletionMethod: 'process-end+folder-rm' },
};
/** Is it one of these signed steps (signing/steps-v1), written in the one way that there is? */
function isStep(text, readers) {
  return readers.some((read) => { try { read(text); return true; } catch { return false; } });
}
const isIsoTime = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;

/**
 * The seller's lines of a hire that Junction41 can't read (sealed-hires/): taken, delivered, the answer to a dispute, a dispute
 * taken back, that its keys are lost, and more time or budget, asked for or agreed to. Each names the hire by its whole number. And `attest`: that what its worker had is deleted.
 * Nothing else is signed through this.
 */
function createSealedHireSigner({ key, seller = null }) {
  if (!key) throw new Error('createSealedHireSigner: a key is required');
  const [hash, ts] = ['[0-9a-f]{64}', 'Ts:[0-9]{1,12}'];
  const lines = [
    `J41-ACCEPT\\|v:2\\|${hash}\\|SellerJobSig:${hash}\\|SWrap:${hash}\\|${ts}`, `J41-DELIVER\\|v:2\\|${hash}\\|Delivery:${hash}\\|${ts}`, `J41-KEYS-LOST\\|v:2\\|${hash}\\|${ts}`,
    `J41-DISPUTE-RESPOND\\|Job:${hash}\\|Action:(?:refund|rework|rejected)\\|${ts}`, `J41-DISPUTE-WITHDRAW\\|Job:${hash}\\|${ts}`,
  ].map((l) => new RegExp(`^${l}$`));
  return {
    async signMessage(text) {
      if (typeof text !== 'string' || !(lines.some((l) => l.test(text)) || isStep(text, [readMoreV1, readMoreYesV1, readDisputeAnswerV1]))) throw new BrokerPolicyError('SEALED_SIGN_REFUSED', 'Only a line of a sealed hire is signed here');
      return key.signMessage(text);
    },
    /** The text is made here, out of facts that are checked: nobody hands one in. */
    async attest({ jobId, box, createdAt, destroyedAt, usage = null }) {
      const is = Object.hasOwn(SEALED_BOXES, String(box)) ? SEALED_BOXES[box] : null;
      if (!is || !isValidJobId(jobId) || !I_ADDR.test(String(seller || '')) || !isIsoTime(createdAt) || !isIsoTime(destroyedAt)) throw new BrokerPolicyError('SEALED_SIGN_REFUSED', 'This is no deletion attestation of a sealed hire');
      const { generateAttestationPayload, signAttestationWith } = require('@junction41/sovagent-sdk/dist/privacy/attestation.js');
      const { dataVolumes, deletionMethod } = is;
      const payload = generateAttestationPayload({ jobId, containerId: is.id(jobId), createdAt, destroyedAt, dataVolumes, deletionMethod, attestedBy: seller, ...(usage ? { tokenUsage: usage } : {}) });
      return signAttestationWith(payload, (text) => key.signMessage(text));
    },
  };
}

/**
 * The buyer's lines of a hire that Junction41 can't read (sealed-hires/buyer.js): the order itself, which names this buyer, and what
 * a buyer decides later. Each later one names the hire by its whole number. Nothing else is signed through this.
 */
function createSealedBuyerSigner({ key, buyer }) {
  if (!key || !I_ADDR.test(String(buyer || ''))) throw new Error('createSealedBuyerSigner: a key and the buyer i-address are required');
  const [hash, ts] = ['[0-9a-f]{64}', 'Ts:[0-9]{1,12}'];
  const lines = [
    `J41-DISPUTE\\|v:2\\|${hash}\\|Reason:(?:${hash}|-)\\|${ts}`, `J41-DISPUTE-WITHDRAW\\|Job:${hash}\\|${ts}`, `J41-REWORK-ACCEPT\\|Job:${hash}\\|${ts}`,
    `J41-COMPLETE\\|Job:${hash}\\|${ts}\\|I confirm the work has been delivered satisfactorily\\.`,
  ].map((l) => new RegExp(`^${l}$`));
  const isOrder = (text) => {
    const { parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
    try { return parseHireLine(text).from === buyer; } catch { return false; }
  };
  return {
    async signMessage(text) {
      if (typeof text !== 'string' || !(lines.some((l) => l.test(text)) || isStep(text, [readMoreV1, readMoreYesV1, readReworkYesV1]) || isOrder(text))) throw new BrokerPolicyError('SEALED_SIGN_REFUSED', 'Only a buyer\'s line of a sealed hire is signed here');
      return key.signMessage(text);
    },
  };
}

/**
 * The seller's two texts about a pack (src/orders/): what it is and who is paid what, and what was used of it. The first has to be this
 * seller's own and pay this seller at the VerusID, with nobody else but Junction41 in it. The second has to belong to such an offer. That
 * the pack and its price are those of the listing is looked at before (orders/pack-offer.js). Nothing else is signed through this.
 */
function createPackSigner({ key, seller }) {
  if (!key || !I_ADDR.test(String(seller || ''))) throw new Error('createPackSigner: a key and the seller i-address are required');
  const { readPackOffer, readPackUsed } = require('@junction41/sovagent-sdk/dist/packs/index.js');
  const refused = () => new BrokerPolicyError('PACK_SIGN_REFUSED', 'Only this seller\'s own packs are signed here');
  const read = (reader, text) => { try { return reader(text); } catch { throw refused(); } };
  function ownOffer(text) {
    const offer = read(readPackOffer, text);
    if (offer.seller !== seller || offer.host !== null || offer.pay.some((part) => (part.role === 'seller') !== (part.address === seller))) throw refused();
    return offer;
  }
  return {
    async signOffer(text) {
      ownOffer(text);
      return key.signMessage(text);
    },
    /** `offerText`: the offer that was signed for the same order. */
    async signUsed(text, offerText) {
      const [offer, used] = [ownOffer(offerText), read(readPackUsed, text)];
      if (used.code !== offer.code || used.units !== offer.pack.units) throw refused();
      return key.signMessage(text);
    },
  };
}

/**
 * Stage 1C Task 9: the buyer's constrained signer. It signs only a J41-CONTRACT text matched whole, naming this buyer,
 * the model kind and both SovGuard switches off (I8): the key signs nothing else through it.
 * 2B Task 4: or the data kind, naming one dataset id of the catalog's form (^[a-z0-9-]{1,48}$) that is not `-`, the
 * text's "no dataset" (a data contract always names one). The model form is unchanged.
 */
function createBuyerContractSigner({ key, buyer }) {
  if (!key || !I_ADDR.test(String(buyer || ''))) throw new Error('createBuyerContractSigner: a key and the buyer i-address are required');
  const field = '[^|\\r\\n]';
  const amount = '[0-9]{1,12}(?:\\.[0-9]{1,8})?';
  const contract = new RegExp([
    '^J41-CONTRACT', 'v:1', 'Nonce:[0-9a-f]{64}', `Buyer:${buyer}`, `Seller:${field}{1,128}`, `Listing:${field}{1,256}`,
    `(?:Dataset:${field}{1,256}\\|Kind:model|Dataset:(?!-\\|)[a-z0-9-]{1,48}\\|Kind:data)`,
    'Mode:(?:per_request|metered_term|pass)', 'Term:(?:[0-9]{1,3}|-)', 'Terms:[0-9a-f]{64}',
    `Price:${amount}`, `Currency:${field}{1,64}`, `Pay:${field}{1,128}`, `Fee:${amount}`, `FeePay:${field}{1,128}`,
    'BuyerKey:[0-9a-f]{64}', 'BuyerSig:[0-9a-f]{64}', 'Relay:[0-9a-f]{64}', 'Wrap:[0-9a-f]{64}', 'SG-ToBuyer:off',
    'SG-ToSeller:off@[0-9]{1,7}', 'Pred:(?:[0-9a-f]{64}|-)', 'Carry:(?:all|0)', 'Ts:[0-9]{1,12}$',
  ].join('\\|'));
  // Task 10: the buyer's pause and end of its own contracts (Junction41 checks the signer is the contract's buyer).
  const pause = /^J41-CONTRACT-PAUSE\|v:1\|Nonce:[0-9a-f]{64}\|Paused:(?:on|off)\|Ts:[0-9]{1,12}$/;
  const end = /^J41-CONTRACT-END\|v:1\|Nonce:[0-9a-f]{64}\|By:buyer\|Reason:(?:term|buyer|seller_revoked)\|Ts:[0-9]{1,12}$/;
  // Task 11: the buyer's top-up report (Junction41 checks the contract, the transaction and the signer).
  const topup = /^J41-CONTRACT-TOPUP\|v:1\|Nonce:[0-9a-f]{64}\|Txid:[0-9a-f]{64}\|Amt:[0-9]{1,12}(?:\.[0-9]{1,8})?\|Ts:[0-9]{1,12}$/;
  // 1F: the buyer's dispute of a paused contract (Junction41 checks the contract, the evidence and the signer).
  const dispute = /^J41-CONTRACT-DISPUTE\|v:1\|Nonce:[0-9a-f]{64}\|Basis:(?:proof|count)\|BuyerUnits:[0-9]{1,15}\|SellerUnits:[0-9]{1,15}\|Evidence:[0-9a-f]{64}\|Ts:[0-9]{1,12}$/;
  // Owner round: the buyer's withdrawal of its own open dispute (Junction41 checks the contract and the signer).
  const withdraw = /^J41-CONTRACT-DISPUTE-WITHDRAW\|v:1\|Nonce:[0-9a-f]{64}\|Ts:[0-9]{1,12}$/;
  // 1F: the buyer's measured end-of-contract review (Junction41 checks the contract has ended and the signer).
  const review = /^J41-CONTRACT-REVIEW\|v:1\|Nonce:[0-9a-f]{64}\|Calls:[0-9]{1,9}\|P50ms:[0-9]{1,9}\|P95ms:[0-9]{1,9}\|Errors:[0-9]{1,9}\|Timeouts:[0-9]{1,9}\|Rating:[0-5]\|Ts:[0-9]{1,12}$/;
  return {
    async signMessage(text) {
      if (typeof text !== 'string' || !(contract.test(text) || pause.test(text) || end.test(text) || topup.test(text) || dispute.test(text) || withdraw.test(text) || review.test(text))) {
        throw new BrokerPolicyError('CONTRACT_SIGN_REFUSED', 'Only this buyer\'s model or data contract request, pause, end, top-up, dispute, withdrawal or review is signed here');
      }
      return key.signMessage(text);
    },
  };
}

module.exports = {
  AWAY,
  createBuyerContractSigner,
  createContractSigner,
  createIntakeSigner,
  createPackSigner,
  createSealedHireSigner,
  createSealedBuyerSigner,
  buildBrokeredMessage,
  signBrokeredRequest,
  signGenericMessage,
  BrokerPolicyError,
  MAX_TS_SKEW_S,
  MAX_GENERIC_MESSAGE_BYTES,
};
