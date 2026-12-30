'use strict';
/**
 * Which VerusID somebody means who puts a buyer on a sovagent's list. The Verus node of this computer says it; Junction41 only where none is named, as mainnet
 * allows. A name that nobody has fits no buyer, so it doesn't come onto the list, and neither does one that couldn't be asked about.
 */
const { nodeCalled } = require('./chain-rpc');
const { isIAddress } = require('./job-parties');
const { untrusted } = require('./untrusted');

const OURS = '.agentplatform@';
const refuse = (code, message) => Object.assign(new Error(message), { code });
/** A name as somebody types it: the @ at its end is easy to forget. */
const spelled = (typed) => { const who = String(typed ?? '').trim(); return !who || isIAddress(who) || who.endsWith('@') ? who : `${who}@`; };

/**
 * @param {string} typed
 * @param {{chain: object, junction41: (who: string) => Promise<string|null>}} o - `junction41`: the i-address of a name as it says, null for one that isn't there
 * @returns {Promise<{who: string, iAddress: string}>} `who`: as it was typed, with its @. Throws ALLOWLIST_NOT_FOUND or ALLOWLIST_NOT_CHECKED
 */
async function buyerCalled(typed, { chain, junction41 }) {
  const who = spelled(typed);
  if (isIAddress(who)) return { who, iAddress: who };
  const isOurs = chain.describe().state !== 'not_configured';
  const ofNode = async (name) => {
    if (typeof chain.getIdentityNow !== 'function') throw new Error(chain.describe().reason); // the settings name one that isn't used
    return (await chain.getIdentityNow(name))?.iAddress ?? null;
  };
  const find = isOurs ? ofNode : junction41;
  const shown = JSON.stringify(untrusted(who, 80));
  try {
    const iAddress = await find(who);
    if (iAddress) return { who, iAddress };
    const meant = who.includes('.') ? null : who.replace(/@$/, OURS);
    const isThere = meant && await find(meant);
    throw refuse('ALLOWLIST_NOT_FOUND', `There is no VerusID ${shown}.${isThere ? ` Names from Junction41 end in ${OURS}: did you mean ${untrusted(meant, 100)}?` : ' Is it written right?'}`);
  } catch (e) {
    if (e.code === 'ALLOWLIST_NOT_FOUND') throw e;
    throw refuse('ALLOWLIST_NOT_CHECKED', `Whether there is a VerusID ${shown} couldn't be asked of ${isOurs ? nodeCalled(chain) : 'Junction41'} (${untrusted(e.message, 200)}). Try again in a few minutes.`);
  }
}

module.exports = { buyerCalled, spelled };
