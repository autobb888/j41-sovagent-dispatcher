'use strict';
/**
 * Who runs a sovagent, and who is paid for it. Somebody may run a sovagent for its owner (`listing.host` on its VerusID). Then the owner is paid, at
 * their own i-address, and never the sovagent: whoever runs it can spend what lands there. The chain says who that is, not Junction41, and where
 * it doesn't say it clearly, nobody is paid. The reading itself is the SDK's (its `guests`), the same for every program.
 */
const { GuestError, payAddressesOf, readRunner, runByLine } = require('@junction41/sovagent-sdk/dist/guests/index.js');
const { untrusted } = require('../untrusted');

/**
 * What an identity says, as the node has it now.
 * @param {{state: {revoked: boolean}, identity: object}} found - of getIdentityNow
 * @param {'verus'|'verustest'} network
 * @returns {{pay: string[], runs?: {host: string, owner: string|null}}} `pay`: the addresses that count as paying it, the best one first; none where it can't
 *   be said who owns it. `runs` is only there when somebody runs it
 */
function payeesOf({ state, identity }, network) {
  const is = { status: state.revoked ? 'revoked' : 'active', identity };
  let runs = null;
  try { runs = readRunner(is, network); } catch (e) { if (!(e instanceof GuestError)) throw e; }
  const pay = payAddressesOf(is, network);
  // The address of a key only counts where the node says that one key is enough. One that says nothing about it hasn't said so.
  return { pay: runs || state.minimumsignatures === 1 ? pay : pay.slice(0, 1), ...(runs && { runs }) };
}

/** The same with names, for a person: { host, hostName, owner, ownerName, says }. A name is as the node gives it, or the i-address. */
function runByOf({ host, hostName, owner, ownerName }) {
  const names = { hostName: hostName ? untrusted(hostName, 80) : host, ownerName: ownerName ? untrusted(ownerName, 80) : owner };
  return { host, hostName: names.hostName, owner, ownerName: names.ownerName, says: runByLine(names) };
}

module.exports = { payeesOf, runByOf };
