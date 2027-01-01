'use strict';

/**
 * Prepare, prove, and submit one shielded hire payment.
 * prepareShieldedHire does not prove and does not broadcast.
 * Broadcast goes to lightwalletd, never POST /v1/tx/broadcast.
 */

const crypto = require('crypto');
const {
  MINER_FEE_SATS,
  planHireSpend,
  selectCoveringNote,
  shieldedPayLine,
  payShieldedGate,
  assertHexOmitsSeed,
} = require('./hire-shield');
const { outputScriptFor, loadLibrary, readParams, lightwalletdTarget } = require('./shield-live');
const { COIN_TYPE } = require('./shield-proof');
const { feeOf } = require('./platform-fee');
const { noteOfPayment } = require('./hire-payment');

/** A payment that isn't in a block by then never will be: after that a new one is possible. As the library does it by itself. */
const EXPIRES_AFTER_BLOCKS = 40;

function satsFromCoins(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return null;
  const sats = Math.round(n * 1e8);
  if (!Number.isSafeInteger(sats) || sats < 0) return null;
  return sats;
}

/** What a job costs, in satoshis. The fee is Junction41's own number: both stand in the line that it checks the signature of. */
function costOf(job) {
  const labourSats = satsFromCoins(job.amount);
  return { labourSats, feeSats: labourSats === null ? null : Number(feeOf(BigInt(labourSats))) };
}

function prepareShieldedHire(input) {
  const src = input && typeof input === 'object' ? input : {};
  const job = src.job && typeof src.job === 'object' ? src.job : {};
  const gate = payShieldedGate({
    features: src.features,
    registeredHex: src.registeredHex,
    localHex: src.localHex,
    status: job.status,
    paymentVerified: !!(job.payment && job.payment.verified === true),
  });
  if (!gate.ok) return gate;

  const tag = src.qr && src.qr.shieldPayTag;
  if (typeof tag !== 'string' || !/^[0-9a-fA-F]{32}$/.test(tag)) {
    return { ok: false, code: 'TAG_NOT_ISSUED' };
  }
  const agentPay = src.qr && src.qr.agentPayment;
  const feePay = src.qr && src.qr.feePayment;
  const labourSats = satsFromCoins(agentPay && agentPay.amount);
  const platformFeeSats = satsFromCoins(feePay && feePay.amount);
  const { labourSats: expectedLabour, feeSats: expectedFee } = costOf(job);
  if (labourSats == null || platformFeeSats == null || expectedLabour == null || expectedFee == null
    || labourSats !== expectedLabour || platformFeeSats !== expectedFee) {
    return { ok: false, code: 'AMOUNT_MISMATCH' };
  }
  let sellerScriptHex;
  let feeScriptHex;
  try {
    sellerScriptHex = outputScriptFor(agentPay.address, src.networkName);
    feeScriptHex = outputScriptFor(feePay.address, src.networkName);
  } catch {
    return { ok: false, code: 'BAD_SCRIPT' };
  }
  const need = labourSats + platformFeeSats + MINER_FEE_SATS;
  if (!Number.isSafeInteger(need)) return { ok: false, code: 'BAD_AMOUNT' };
  const note = selectCoveringNote(src.notes, need);
  if (!note) return { ok: false, code: 'NOTE_TOO_SMALL' };
  const plan = planHireSpend({
    noteValueSats: note.valueSats,
    labourSats,
    platformFeeSats,
    minerFeeSats: MINER_FEE_SATS,
    sellerScriptHex,
    feeScriptHex,
    tagHex: tag,
    changeAddress: src.changeAddress,
  });
  if (!plan.ok) return { ok: false, code: plan.code };
  return {
    ok: true,
    linePreview: null,
    note: { txid: note.txid, outputIndex: note.outputIndex, valueSats: note.valueSats },
    plan,
  };
}

function txidOfRawHex(hex) {
  const text = String(hex || '');
  if (!/^[0-9a-fA-F]+$/.test(text) || text.length % 2 !== 0) {
    const error = new Error('The shielded spend hex is not valid.');
    error.code = 'SHIELD_SPEND';
    throw error;
  }
  const raw = Buffer.from(text, 'hex');
  const hash = crypto.createHash('sha256').update(crypto.createHash('sha256').update(raw).digest()).digest();
  return Buffer.from(hash).reverse().toString('hex');
}

const noteId = (note) => `${note.txid}:${note.outputIndex}`;
/**
 * The notes that this payment may be taken from. One that takes the place of an earlier one spends the same note, so that only one
 * of them can ever be mined. If that note isn't there, payJobOnce says what that means, and what the person can do.
 */
function notesFor(notes, { dir, jobId }) {
  const from = noteOfPayment({ dir, jobId });
  const same = from ? notes.filter((note) => noteId(note) === from) : [];
  return same.length ? same : notes;
}

/** Is this plan the payment to these receivers with these amounts, and does what is left come back to `changeAddress`? */
function isPlanOf(plan, { outputs, networkName, changeAddress }) {
  const [paid, rest] = [plan.transparentOutputs.slice(0, outputs.length), plan.transparentOutputs.slice(outputs.length)];
  return paid.length === outputs.length
    && outputs.every(({ address, amount }, i) => paid[i].scriptHex === outputScriptFor(address, networkName) && Number(paid[i].valueSats) === satsFromCoins(amount))
    && rest.every((out) => Number(out.valueSats) === 0) // the job's mark
    && (plan.shieldedOutputs || []).every((out) => out.address === changeAddress);
}

/**
 * Proves the spend, and gives the signed transaction: {txid, rawhex, expiryHeight}. Nothing has left by then. As with every payment
 * it needs a permit for `outputs` (signer/permits.js, `usePermit`), and the plan has to be the payment that it is for.
 */
async function buildPreparedHire({ buildSpend, seedHex, plan, note, usePermit, outputs, networkName, changeAddress }) {
  if (!isPlanOf(plan, { outputs, networkName, changeAddress })) throw Object.assign(new Error('This payment isn\'t the one that was allowed. Nothing was signed.'), { code: 'NO_PERMIT' });
  const giveBack = usePermit(outputs);
  try {
    const { hex: rawhex, expiryHeight } = await buildSpend({ plan, note }) || {};
    if (typeof rawhex !== 'string' || !rawhex) {
      const error = new Error('The shielded spend did not produce a transaction.');
      error.code = 'SHIELD_SPEND';
      throw error;
    }
    assertHexOmitsSeed(rawhex, seedHex);
    return { txid: txidOfRawHex(rawhex), rawhex, expiryHeight };
  } catch (e) { giveBack(); throw e; }
}

/**
 * What payJobOnce (hire-payment.js) needs to pay this job from a shielded note. The note of the payment is on disk before it
 * leaves, as with every other one, so that neither this command nor `pay` can pay the job a second time.
 * @param {object} o
 * @param {(hex: string) => Promise<*>} o.broadcast - hands a signed transaction to lightwalletd
 * @param {(line: string) => string} o.sign, @param {(body: {txid, signature}) => Promise<*>} o.post - the report to Junction41
 * @param {Function} o.recordSend, @param {Function} o.unsent - for the limits of the spend gate: it went out, or surely nothing did
 */
function shieldedParts({ dir, buyer, job, client, node, askPlatform, seenNow, broadcast, sign, post, more = '', mayPayTwice = false, recordSend, unsent }) {
  const { labourSats, feeSats } = costOf(job);
  const run = `j41-dispatcher pay-shielded ${buyer} ${job.id} --yes${more}`;
  return {
    dir, jobId: job.id, buyer, isShielded: true, mayPayTwice, amount: (labourSats + feeSats) / 1e8,
    platformTxid: (job.payment && job.payment.txid) || null,
    stamps: { load: () => null, save: () => {}, clear: () => {} }, // it spends no output of the wallet
    askPlatform,
    seenNow,
    lookup: (txid) => client.getTxStatus(txid),
    node,
    resend: broadcast,
    recordSend,
    unsent,
    report: async (txid) => {
      const signature = await sign(shieldedPayLine({ jobHash: job.jobHash, txid, sellerIAddress: job.sellerVerusId, labourSats, feeSats }));
      if (typeof signature !== 'string' || !signature) throw Object.assign(new Error('The payment line was not signed.'), { code: 'SHIELD_SIGN' });
      return post({ txid, signature });
    },
    hint: { report: run, again: `${run} --pay-again` },
  };
}

/** `send` of payJobOnce for a transaction that is built already: proving takes a minute, and no lock is held for that. */
const sendBuilt = ({ txid, rawhex, expiryHeight }, broadcast) => async (onBuilt) => {
  onBuilt(txid, { rawhex, expiryHeight });
  // It has been handed over, so no answer says for sure that it didn't arrive.
  try { await broadcast(rawhex); } catch (e) { throw Object.assign(new Error(e.message || String(e)), { broadcastAmbiguous: true, txid }); }
  return txid;
};

async function proveHireSpend({ seedHex, paramsDir, lightwalletdUrl, plan, note }) {
  const target = lightwalletdTarget(lightwalletdUrl);
  if (!target) {
    const error = new Error('A lightwalletd host:port is required.');
    error.code = 'SHIELD_LIGHTWALLETD';
    throw error;
  }
  const params = readParams(paramsDir);
  if (!params) {
    const error = new Error('The Sapling parameters are not available.');
    error.code = 'SHIELD_PARAMS';
    throw error;
  }
  const lib = await loadLibrary();
  await lib.sapling.verifyCanonicalParams(params);
  const derived = await lib.sapling.deriveSaplingAccount({ seedHex, coinType: COIN_TYPE, account: 0 });
  const lwd = new lib.LightwalletdClient(target.address, { insecure: target.insecure });
  try {
    const spendArg = {
      note: {
        txid: note.txid,
        outputIndex: note.outputIndex,
        valueSats: BigInt(note.valueSats),
        extskHex: derived.extskHex,
      },
      transparentOutputs: plan.transparentOutputs.map((out) => ({
        scriptHex: out.scriptHex,
        valueSats: BigInt(out.valueSats),
      })),
      shieldedOutputs: (plan.shieldedOutputs || []).map((out) => ({
        address: out.address,
        valueSats: BigInt(out.valueSats),
      })),
      feeSats: BigInt(plan.feeSats),
      expiryHeight: (await lwd.getLatestHeight()) + EXPIRES_AFTER_BLOCKS,
    };
    const built = await lib.sapling.buildShieldedSpend(
      lwd,
      (spec) => lib.sapling.spendShielded(spec, params),
      spendArg,
    );
    return { hex: built.hex, expiryHeight: spendArg.expiryHeight };
  } finally {
    try { lwd.close(); } catch { /* the client may already be closed */ }
  }
}

async function broadcastShieldedHex({ lightwalletdUrl, hex }) {
  const target = lightwalletdTarget(lightwalletdUrl);
  if (!target) {
    const error = new Error('A lightwalletd host:port is required.');
    error.code = 'SHIELD_LIGHTWALLETD';
    throw error;
  }
  const lib = await loadLibrary();
  const lwd = new lib.LightwalletdClient(target.address, { insecure: target.insecure });
  try {
    const sent = await lwd.sendTransaction(hex);
    const code = sent && sent.errorCode != null ? Number(sent.errorCode) : 0;
    if (code !== 0) {
      const error = new Error((sent && sent.errorMessage) || 'The spend was rejected.');
      error.code = 'SHIELD_BROADCAST';
      throw error;
    }
  } finally {
    try { lwd.close(); } catch { /* the client may already be closed */ }
  }
  return { txid: txidOfRawHex(hex) };
}

function versionFeatures(version) {
  if (!version) return [];
  if (Array.isArray(version.features)) return version.features.map(String);
  if (version.data && Array.isArray(version.data.features)) return version.data.features.map(String);
  return [];
}

module.exports = {
  prepareShieldedHire,
  buildPreparedHire,
  shieldedParts,
  notesFor,
  noteId,
  sendBuilt,
  proveHireSpend,
  broadcastShieldedHex,
  versionFeatures,
  shieldedPayLine,
};
