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
 *    since. The coins go to the identity's own address then, which it counts for every job;
 *  - somebody may run the seller for its owner. Then only the owner's i-address is paid (hosting/runner.js), and nothing is put right: a job that
 *    names another address isn't paid. Who the owner was when it was ordered is noted, and stays so for this job. Where the node says that
 *    nobody runs the seller, and Junction41 says somebody does or names another identity to pay, whom to pay isn't sure, and nobody is.
 *
 * A `payaddress` that the seller has published isn't looked up: Junction41 takes one only if it is among these,
 * so it could allow nothing more.
 */
const { TIP_SLACK } = require('./access-contract-keycheck');
const { lookAt } = require('./chain-rpc');
const { oneSpelling } = require('./job-id');
const { partyOf, keepParty, isIAddress } = require('./job-parties');
const { payeesOf, runByOf } = require('./hosting/runner');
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
 * named, which only mainnet allows, Junction41 (`client`) is all there is to ask, and `isJunction41` says so. `refused`: why a named one isn't used. `lookAt`: what to do where it stays silent.
 */
function ownNode(client, chain = ownChain()) {
  const { state, reason } = chain.describe();
  if (state === 'not_configured') return { refused: null, isJunction41: true, height: async () => (await client.getChainInfo()).blockHeight, lookup: (txid) => client.getTxStatus(txid) };
  return {
    refused: state === 'refused' ? reason : null,
    lookAt: lookAt(chain),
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
 * An identity as the node has it now: {ok, who, name, state, pay, runs?}, or why it can't be said. `pay` and `runs`: hosting/runner.js. A node that is far behind may know a key
 * that the seller doesn't have any more, so where money follows `height` gives the height that Junction41 has.
 */
async function askNode(chain, who, what, height) {
  const notChecked = (why, more) => no('PAY_NOT_CHECKED', `${what} couldn't be checked: ${why}. ${NOTHING}${more ? ` ${more}` : ''}`);
  if (typeof chain.getIdentityNow !== 'function') return notChecked(chain.describe().reason);
  let found;
  let paid;
  try {
    found = await chain.getIdentityNow(who);
    if (height) {
      const [tip, theirs] = [await chain.getHeight(), await height()];
      if (!Number.isInteger(theirs)) throw new Error('Junction41 didn\'t say how far the chain is');
      if (tip < theirs - TIP_SLACK) throw new Error(`the Verus node is ${theirs - tip} blocks behind`);
    }
    if (!found && isIAddress(who)) throw new Error('the Verus node doesn\'t know this identity');
    paid = found && payeesOf(found, chain.describe().network);
  } catch (e) {
    return { ...notChecked(e.message, `Try again in a few minutes. If it stays like this, ${lookAt(chain)}.`), retryable: true };
  }
  if (!found) return no('SELLER_NOT_FOUND', `The Verus node knows no identity called ${untrusted(who, 80)}. ${NOTHING} Type the whole name up to the @, like shop.sovagent@ or shop.agentplatform@, or the i-address.`);
  const is = { who: found.iAddress, name: found.name || null };
  if (found.state.revoked) return no('PAY_SELLER_REVOKED', `The identity ${shown(is)} is revoked, so somebody else may have its keys. ${NOTHING} Ask support.`);
  return { ok: true, ...is, state: found.state, ...paid };
}

/**
 * Who an i-address or a name is, as somebody typed it. An i-address says it by itself, so the node is only asked where its keys
 * are needed too (`withKeys`). Then `runBy` says who runs it for whom, if somebody does, and one whose owner can't be told is refused.
 */
async function sellerTyped({ typed, withKeys = false, height = null, chain = ownChain() }) {
  const text = String(typed || '').trim();
  if (isIAddress(text) && !withKeys) return { ok: true, who: text, name: null, state: null };
  const is = await askNode(chain, isIAddress(text) || text.endsWith('@') ? text : `${text}@`, `Who ${untrusted(text, 80)} is`, height);
  if (!withKeys || !is.ok || (!is.runs && is.pay.length)) return is;
  const [owner] = is.pay;
  if (!owner) return nobody(is);
  const ownerIs = await askOwner(chain, owner, is, height);
  if (!ownerIs.ok) return { ...ownerIs, runs: is.runs };
  return { ...is, runBy: await runnerNamed(chain, is, owner, ownerIs) };
}
/** `runBy` of one that somebody runs. A host that the node can't name now stands there as an i-address. */
async function runnerNamed(chain, is, owner, ownerIs) {
  const hostIs = await askNode(chain, is.runs.host, `Who runs ${shown(is)}`);
  return runByOf({ host: is.runs.host, hostName: hostIs.name, owner, ownerName: ownerIs.name });
}

/** It can't be told who is to be paid for this one. */
const nobody = (is, why = 'somebody runs this sovagent for its owner, and its identity doesn\'t say clearly who that is') => no('PAY_NOBODY', `Nobody can be paid for ${shown(is)}: ${why}. ${NOTHING}`);
/** The owner of a sovagent that somebody runs, as the node has them. One whose identity is revoked isn't paid: somebody else may have its keys. */
async function askOwner(chain, owner, seller, height) {
  const is = await askNode(chain, owner, `Who owns ${shown(seller)}`, height);
  return is.code === 'PAY_SELLER_REVOKED' ? nobody(seller, `the identity of its owner, ${owner}, is revoked`) : is;
}

const DIFFERS = 'Don\'t pay for it in another way either, and tell support.';
/**
 * Why a seller whom nobody runs, by the node, isn't paid all the same, or null: Junction41 says that somebody runs them, or names another identity to pay. Only
 * a key that was changed is put right to the seller's own address.
 */
function notSure(is, job) {
  if (job.runBy) return no('PAY_NOT_CHECKED', `Junction41 says that somebody runs ${shown(is)} for its owner, and the Verus node doesn't say so, so whom to pay isn't sure. ${NOTHING} Try again in a few minutes. If it stays like this, ask support.`, { retryable: true });
  const to = job.payment?.address;
  return isIAddress(to) && to !== is.who ? no('PAY_ADDRESS_MISMATCH', `Junction41 names another identity to pay for ${shown(is)}: ${to}. ${NOTHING} ${DIFFERS}`) : null;
}

/**
 * Who is paid for a job, and where. Asks the node one question at most, and none if the seller is known and their identity's own
 * address is to be paid. One more, for a seller that somebody runs for its owner. `pay`, `hire --pay`, `extend`, `pay-rework`, `pay-shielded` and scripts/pay-jobs.js all ask here.
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder, with the notes
 * @param {string} o.jobId - the job that the person named
 * @param {object} o.job - Junction41's answer about it
 * @param {string} [o.named] - what the person gave with --seller
 * @param {boolean} [o.mayAsk] - somebody is there who is shown the seller and says yes before anything is paid
 * @param {boolean} [o.isWhole] - the payment is the job's own price, which was agreed to when it was ordered
 * @param {string} [o.most] - what the person agreed to pay for it, with --amount
 * @param {boolean} [o.onlyKeys] - only an address of a key will do (a shielded payment)
 * @param {object} [o.who] - whom `hire` has just settled: sellerTyped's answer with their keys
 * @param {() => Promise<number>} [o.height] - the chain's height by Junction41
 * @returns {Promise<{ok: true, who, name, address, job, text: string, note: string|null, isOwner?: true, runBy?: object, keep: () => void} | {ok: false, code, message, retryable?: true}>}
 *   `job` has the address to pay in it, and `note` says if that is another one than Junction41's. `isOwner`: the address is that of the seller's
 *   owner, and no other one will do. `keep` is for after the yes, before the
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
  let owner = null;
  let runBy = null;
  const isAsked = !seller || onlyKeys || payTo !== seller.who;
  // Somebody may run this seller for its owner. That is only known to be otherwise where the node was asked when it was ordered.
  const isUnseen = Boolean(settled ? settled.runs : noted ? noted.payTo || noted.isUnseen : said);
  // Without a node of one's own, which only mainnet allows, a seller's own address is paid as ever, unless Junction41 itself says that somebody runs it.
  if (isAsked || job.runBy || (isUnseen && chain.describe().state !== 'not_configured')) {
    const is = seller && seller.state ? seller : await askNode(chain, says, seller ? 'Whether this address is the seller\'s' : 'Who the seller of this job is', height);
    if (is.ok === false) return is;
    seller = { who: is.who, name: is.name || (seller && seller.name) || null };
    if (noted?.payTo || is.runs || !is.pay.length) {
      const to = noted?.payTo ?? is.pay[0];
      if (!to) return nobody(is);
      owner = settled?.runBy ? { who: to, name: settled.runBy.ownerName } : await askOwner(chain, to, is, height);
      if (owner.ok === false) return owner;
      if (onlyKeys) return no('PAY_OWNER_OPENLY', `Somebody runs ${shown(is)} for its owner, who is paid at their own identity ${to}. A payment from a private address can't reach it. ${NOTHING} Pay it with: j41-dispatcher pay`);
      if (payTo !== to) return no('PAY_ADDRESS_MISMATCH', `Somebody runs ${shown(is)} for its owner, and only the owner is paid for it, at ${to}. Junction41 names another address. ${NOTHING} ${DIFFERS}`);
      runBy = settled?.runBy ?? (is.runs ? await runnerNamed(chain, is, to, owner) : null);
    } else {
      const unsure = notSure(is, job);
      if (unsure) return unsure;
      const mine = is.pay.filter((a) => !onlyKeys || a !== is.who);
      if (!mine.includes(payTo)) {
        [address] = mine;
        if (!address) return no('PAY_ADDRESS_MISMATCH', `No single key controls the seller's identity ${shown(is)}, so a shielded payment can't reach it. ${NOTHING} Pay it with: j41-dispatcher pay`);
        if (payTo !== is.who) note = `The address that Junction41 names isn't the seller's, or not any more. The payment goes to their ${onlyKeys ? 'key\'s' : 'identity\'s own'} address instead: ${address}.`;
      }
    }
  }
  const { who, name } = seller;
  return {
    ok: true, who, name, address, job: { ...job, payment: { ...job.payment, address } }, note, ...(owner && { isOwner: true }), ...(runBy && { runBy }),
    text: owner ? `${shown({ who: address, name: owner.name === address ? null : owner.name })}, who owns ${shown({ who, name })}` : shown({ who, name }),
    keep: () => {
      if (settled || noted) return;
      if (!keepParty(dir, SIDE, job.id, { who, name, amount: isWhole ? Number(job.amount) : null, ...(owner && { payTo: address }) }, { isSaid: true })) throw new Error('whom this job was ordered from was settled by another command just now');
    },
  };
}

/**
 * Notes whom `hire` ordered from. False if this job id was somebody else's order. `payTo`: the owner, where somebody runs the seller. `isUnseen`: the
 * node couldn't be asked about the seller, so a payment asks it.
 */
const keepSeller = (dir, jobId, { who, name, amount, payTo, isUnseen }) => keepParty(dir, SIDE, jobId, { who, name, amount, payTo, isUnseen });

module.exports = { payableAddresses, ownChain, ownNode, sellerTyped, payeeOf, keepSeller, shownIdentity: shown };
