'use strict';
/**
 * Who is paid for a job, and at which address. Junction41 names both, and may be wrong or broken into, so neither is taken
 * from it:
 *
 *  - who the seller is, is settled when the person orders: they typed an i-address, or a name that the Verus node which this
 *    computer asks knows. It is noted here (job-parties.js), and every later payment for the job is held against that note.
 *    Without one (ordered on the website, or with an older version) the person is shown who it is and decides, or names
 *    the seller with --seller;
 *  - an address is the seller's if it is their identity's own one, or a primary address of it as long as one key alone
 *    controls it. With several keys each address is one co-signer's, and the keys of a revoked identity may be stolen.
 *    Another one isn't paid: Junction41 keeps the address of the day of the order, and a seller may have changed their key
 *    since. The coins go to the identity's own address then, which it counts for every job.
 *
 * A `payaddress` that the seller has published isn't looked up: Junction41 takes one only if it is among these
 * (its src/identity/verified-payaddress.ts), so it could allow nothing more.
 */
const { TIP_SLACK } = require('./access-contract-keycheck');
const { oneSpelling } = require('./job-id');
const { partyOf, keepParty, isIAddress } = require('./job-parties');
const { feeAddressProblem } = require('./platform-fee');
const { untrusted } = require('./untrusted');

const SIDE = 'hired';

const payableAddresses = (iAddress, { primaryaddresses, minimumsignatures, revoked }) => [
  iAddress, ...(revoked || minimumsignatures !== 1 ? [] : primaryaddresses),
];

/** The chain source of config.toml. One for the whole run: it asks once which chain it is on. */
let kept = null;
const ownChain = () => { kept ??= openChain(); return kept; };
function openChain() {
  const { loadDispatcherConfig, fileConfiguredNetwork } = require('./config-loader');
  const { resolveIsMainnet } = require('./mainnet-guard');
  const cfg = loadDispatcherConfig();
  return require('./access-contract-keycheck').chainSourceFromConfig(cfg, { mainnet: resolveIsMainnet(fileConfiguredNetwork(), cfg.platform.network) });
}

/**
 * What a payment asks that node (hire-payment.js): how far the chain is, and what became of a transaction. Where no node is
 * named, which only mainnet allows, Junction41 (`client`) is all there is to ask, and `isJunction41` says so. `refused`: why a named one isn't used.
 */
function ownNode(client, chain = ownChain()) {
  const { state, reason } = chain.describe();
  if (state === 'not_configured') return { refused: null, isJunction41: true, height: async () => (await client.getChainInfo()).blockHeight, lookup: (txid) => client.getTxStatus(txid) };
  return {
    refused: state === 'refused' ? reason : null,
    height: async () => chain.getHeight(),
    async lookup(txid) {
      const tx = await chain.getTransaction(txid);
      if (!tx) throw Object.assign(new Error('The Verus node doesn\'t know this transaction'), { code: 'TX_NOT_FOUND' });
      if (tx.txid !== txid) throw new Error('The Verus node answered with another transaction');
      const confirmations = Number(tx.confirmations) || 0;
      // One whose block was replaced still names that block, with height -1 and no confirmations. One in the mempool names none.
      return { confirmations, orphaned: Boolean(tx.blockhash) && confirmations < 1 };
    },
  };
}

const no = (code, message, more = {}) => ({ ok: false, code, message, ...more });
const NOTHING = 'Nothing was paid.';
/** An identity as a person reads it: its name, if it is known, and always its i-address. */
const shown = ({ who, name }) => (name ? `${untrusted(name, 80)} (${who})` : who);

/**
 * An identity as the node has it now: {ok, who, name, state}, or why it can't be said. A node that is far behind may know a key
 * that the seller doesn't have any more, so where money follows `height` gives the height that Junction41 has.
 */
async function askNode(chain, who, what, height) {
  const notChecked = (why, more) => no('PAY_NOT_CHECKED', `${what} couldn't be checked: ${why}. ${NOTHING}${more ? ` ${more}` : ''}`);
  if (typeof chain.getIdentityNow !== 'function') return notChecked(chain.describe().reason);
  let found;
  try {
    found = await chain.getIdentityNow(who);
    if (height) {
      const [tip, theirs] = [await chain.getHeight(), await height()];
      if (!Number.isInteger(theirs)) throw new Error('Junction41 didn\'t say how far the chain is');
      if (tip < theirs - TIP_SLACK) throw new Error(`the Verus node is ${theirs - tip} blocks behind`);
    }
    if (!found && isIAddress(who)) throw new Error('the Verus node doesn\'t know this identity');
  } catch (e) {
    return { ...notChecked(e.message, 'Try again in a few minutes. If it stays like this, look at rpc_url under [chain] in config.toml.'), retryable: true };
  }
  if (!found) return no('SELLER_NOT_FOUND', `The Verus node knows no identity called ${untrusted(who, 80)}. ${NOTHING} Type the full name, like shop.agentplatform@, or the i-address.`);
  const is = { who: found.iAddress, name: found.name || null };
  if (found.state.revoked) return no('PAY_SELLER_REVOKED', `The identity ${shown(is)} is revoked, so somebody else may have its keys. ${NOTHING} Ask support.`);
  return { ok: true, ...is, state: found.state };
}

/**
 * Who an i-address or a name is, as somebody typed it. An i-address says it by itself, so the node is only asked where its keys
 * are needed too (`withKeys`).
 */
async function sellerTyped({ typed, withKeys = false, height = null, chain = ownChain() }) {
  const text = String(typed || '').trim();
  if (isIAddress(text) && !withKeys) return { ok: true, who: text, name: null, state: null };
  return askNode(chain, isIAddress(text) || text.endsWith('@') ? text : `${text}@`, `Who ${untrusted(text, 80)} is`, height);
}

const DIFFERS = 'Don\'t pay for it in another way either, and tell support.';

/**
 * Who is paid for a job, and where. Asks the node one question at most, and none if the seller is known and their identity's own
 * address is to be paid. `pay`, `hire --pay`, `extend`, `pay-rework`, `pay-shielded` and scripts/pay-jobs.js all ask here.
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder, with the notes
 * @param {string} o.jobId - the job that the person named
 * @param {object} o.job - Junction41's answer about it
 * @param {string} [o.named] - what the person gave with --seller
 * @param {boolean} [o.mayAsk] - somebody is there who is shown the seller and says yes before anything is paid
 * @param {boolean} [o.isWhole] - the payment is the job's own price, which was agreed to when it was ordered
 * @param {string} [o.most] - what the person agreed to pay for it, with --amount
 * @param {boolean} [o.onlyKeys] - only an address of a key will do (a shielded payment)
 * @param {object} [o.who] - whom `hire` has just settled, {who, name, state}
 * @param {() => Promise<number>} [o.height] - the chain's height by Junction41
 * @returns {Promise<{ok: true, who, name, address, job, text: string, note: string|null, keep: () => void} | {ok: false, code, message, retryable?: true}>}
 *   `job` has the address to pay in it, and `note` says if that is another one than Junction41's. `keep` is for after the yes, before the
 *   money: from then on this seller is the job's. It throws if that can't be written. The rest never throws
 */
async function payeeOf({ dir, jobId, job, named, mayAsk = false, isWhole = false, most, onlyKeys = false, who: settled = null, height = null, chain = ownChain() }) {
  if (oneSpelling(job.id) !== oneSpelling(jobId)) return no('PAY_OTHER_JOB', `Junction41 answered with another job than the one you named. ${NOTHING} ${DIFFERS}`);
  let noted;
  try { noted = settled ? null : partyOf(dir, SIDE, job.id); } catch (e) { return no('PAY_OTHER_JOB', `${e.message}. ${NOTHING}`); }
  if (noted && noted.broken) noted = null; // as if it had none: the person says who it is
  let said = null;
  if (named !== undefined) {
    said = await sellerTyped({ typed: named, chain });
    if (!said.ok) return said;
    if (noted && noted.who !== said.who) return no('PAY_SELLER_DIFFERS', `This job was ordered from ${shown(noted)}, and --seller names ${shown(said)}. ${NOTHING}`);
  }
  let seller = settled || noted || said;
  const says = job.sellerVerusId || job.seller;
  if (seller && says !== seller.who) return no('PAY_SELLER_DIFFERS', `Junction41 names another seller for this job than ${shown(seller)}, ${noted ? 'whom you ordered it from' : 'whom you named'}. ${NOTHING} ${DIFFERS}`);
  if (!seller && !mayAsk) {
    return no('PAY_SELLER_UNKNOWN', `This computer has no note of whom you ordered this job from: it was ordered on the website, or with an older version. ${NOTHING} `
      + 'Run it without --yes and --json to see who the seller is and decide, or add --seller with the name or i-address of the seller you ordered from.');
  }
  if (!isIAddress(says)) return no('PAY_NOT_CHECKED', `Junction41 names no identity as the seller of this job. ${NOTHING}`);
  if (most !== undefined && !(Number(most) > 0)) return no('BAD_AMOUNT', `--amount is a number of coins. ${NOTHING}`);
  if (isWhole && !settled) {
    const asks = untrusted(job.amount, 30);
    const agreed = [noted?.amount, most === undefined ? null : Number(most)].filter((n) => n !== null && n !== undefined);
    if (!agreed.length && !mayAsk) {
      return no('PAY_AMOUNT_UNKNOWN', `This computer has no note of what you agreed to pay for this job, and Junction41 asks for ${asks}. ${NOTHING} `
        + 'Run it without --yes and --json to see it and decide, or add --amount with what you agreed to.');
    }
    if (agreed.length && !(Number(job.amount) <= Math.min(...agreed))) {
      return no('PAY_AMOUNT_DIFFERS', `Junction41 asks for ${asks} for this job, and you agreed to ${Math.min(...agreed)}. ${NOTHING} ${DIFFERS}`);
    }
  }
  const { address: payTo, platformFeeAddress } = job.payment || {};
  const badFee = platformFeeAddress == null ? null : feeAddressProblem(platformFeeAddress);
  if (badFee) return no('PAY_FEE_ADDRESS', `${badFee} ${NOTHING}`);

  let address = payTo;
  let note = null;
  if (!seller || onlyKeys || payTo !== seller.who) {
    const is = seller && seller.state ? seller : await askNode(chain, says, seller ? 'Whether this address is the seller\'s' : 'Who the seller of this job is', height);
    if (is.ok === false) return is;
    seller = { who: is.who, name: is.name || (seller && seller.name) || null };
    const mine = payableAddresses(is.who, is.state).filter((a) => !onlyKeys || a !== is.who);
    if (!mine.includes(payTo)) {
      [address] = mine;
      if (!address) return no('PAY_ADDRESS_MISMATCH', `No single key controls the seller's identity ${shown(is)}, so a shielded payment can't reach it. ${NOTHING} Pay it with: j41-dispatcher pay`);
      if (payTo !== is.who) note = `The address that Junction41 names isn't the seller's, or not any more. The payment goes to their ${onlyKeys ? 'key\'s' : 'identity\'s own'} address instead: ${address}.`;
    }
  }
  const { who, name } = seller;
  return {
    ok: true, who, name, address, job: { ...job, payment: { ...job.payment, address } }, text: shown({ who, name }), note,
    keep: () => {
      if (settled || noted) return;
      if (!keepParty(dir, SIDE, job.id, { who, name, amount: isWhole ? Number(job.amount) : null }, { isSaid: true })) throw new Error('whom this job was ordered from was settled by another command just now');
    },
  };
}

/** Notes whom `hire` ordered from. False if this job id was somebody else's order. */
const keepSeller = (dir, jobId, { who, name, amount }) => keepParty(dir, SIDE, jobId, { who, name, amount });

module.exports = { payableAddresses, ownChain, ownNode, sellerTyped, payeeOf, keepSeller, shownIdentity: shown };
