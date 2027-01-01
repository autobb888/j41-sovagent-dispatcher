'use strict';
/**
 * What an account says on its VerusID of who checks what comes in when it buys: `account.sovguard`, `none` or `junction41`. An order can ask for more
 * than that, never for less, and a word that can't be read asks for as much as `junction41` does. What somebody enters on their computer ([sovguard] in
 * config.toml) is for their orders, and changes nothing on the VerusID.
 *
 * It is looked at before anything is ordered and before any money moves. Junction41 refuses such an order too, from the same VerusID.
 */
const { keepsAccountSovguard, readAccountContent } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { HireError } = require('./sealed-hires/errors');

/** The word that asks for the most comes last. */
const ORDER = [null, 'none', 'junction41', 'unreadable'];
/** The same out of an identity as it stands now. */
const wordIn = (identity, network) => readAccountContent(identity.contentmultimap ?? {}, network).sovguard;

/**
 * The word now: 'none', 'junction41', 'unreadable', or null for nothing. The Verus node of [chain] says it, and so does Junction41, which can be a block
 * behind: of two answers the one counts that asks for more. Without the node's answer nobody knows it, and that is an error.
 * @param {{iAddress: string, network: string, client: object, node?: object|null}} o - no `node`: Junction41 alone
 */
async function accountWord({ iAddress, network, client, node = null }) {
  const isAlone = !node || node.describe().state === 'not_configured';
  const [ours, theirs] = await Promise.allSettled([(async () => (isAlone ? null : node.getIdentityNow(iAddress)))(), client.getIdentityRaw()]); // a node whose settings are wrong can't be asked
  const answers = [ours.value?.identity, (theirs.value?.data ?? theirs.value)?.identity].map((is) => (is && (!is.identityaddress || is.identityaddress === iAddress) ? is : null));
  if (!answers[isAlone ? 1 : 0]) throw new HireError('ACCOUNT_UNREAD', { laterMs: 60_000 });
  return answers.filter(Boolean).map((is) => wordIn(is, network)).sort((a, b) => ORDER.indexOf(b) - ORDER.indexOf(a))[0];
}

/** Null, or the code because of which an order isn't made. `isRead`: Junction41's SovGuard reads in it what comes in to the buyer. */
function whyNotKept(word, isRead) {
  if (keepsAccountSovguard(word, isRead ? 'junction41' : 'none')) return null;
  return word === 'unreadable' ? 'ACCOUNT_SOVGUARD_UNREADABLE' : 'ACCOUNT_ASKS_FOR_SOVGUARD';
}

/** The error for that code, of a purchase that Junction41's SovGuard never looks into: `what`, as `data`. */
function notKept(code, what) {
  return new HireError(code, code !== 'ACCOUNT_ASKS_FOR_SOVGUARD' ? {} : { sentence: `Your account says on its VerusID that Junction41's SovGuard reads all that comes in when it buys, and it can't look into ${what}. Nothing was ordered. Buy it with another account, or change what this one says: j41-dispatcher account sovguard <account> none` });
}

/** Throws where such a purchase would leave out what the account asks for. */
async function assertKept(o, what) {
  const code = whyNotKept(await accountWord(o), false);
  if (code) throw notKept(code, what);
}

module.exports = { accountWord, assertKept, notKept, whyNotKept, wordIn };
