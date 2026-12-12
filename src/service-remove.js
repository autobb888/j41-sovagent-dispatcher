'use strict';
/**
 * `j41-dispatcher service-remove <agent-id> <service-name>`: take one service off the sovagent's identity (fix round 3
 * I-1 ruling). A publish removes only what the last publish record says the operator removed; a service kept on chain
 * by an earlier publish (or added elsewhere) is removed here, by name, whatever the record holds.
 *
 * One identity update through the guarded writer (every other service and key carried as it is), then J41 re-reads the
 * identity and retires the listing. profile.json and the publish record forget the service, so a later publish does
 * not add it back.
 */

const { planRemoveService, writeIdentityUpdate, refreshListing, readOnChainServices } = require('./onchain-listing');
const { writeFailureLines } = require('./listing-pause');

function fail(code, message) {
  return { ok: false, code, message };
}

/** @returns {Promise<{ok:true, txid:string|null, refreshed:boolean, refreshError?:string} | {ok:false, code, message}>} */
async function runServiceRemove({ client, wif, network, verusId, name, buildIdentityUpdateTx, expiryForIdentity }) {
  let identityRead = false;
  let written;
  try {
    written = await writeIdentityUpdate({
      client,
      wif,
      network,
      buildIdentityUpdateTx,
      expiryForIdentity,
      plan: (identityData) => {
        identityRead = !!(identityData && identityData.identity);
        return planRemoveService(identityData, { name });
      },
    });
  } catch (e) {
    if (!identityRead) {
      return fail('IDENTITY_UNREADABLE', `Could not read the identity (${e.message}). Nothing was changed; retry.`);
    }
    const extra = writeFailureLines(e).join(' ');
    return fail(e.code || 'ONCHAIN_WRITE_FAILED', `The service was not removed: ${e.message}${extra ? ` ${extra}` : ''}`);
  }
  const refresh = await refreshListing(client, verusId);
  return { ok: true, txid: written.txid, ...refresh };
}

/**
 * What `service-remove` without --yes shows (m3-d): the identity is read and the removal planned, nothing is written.
 * @returns {Promise<{ok:true, remaining:string[]}|{ok:false, code:string, message:string}>}
 */
async function previewServiceRemove({ client, name }) {
  let identityData;
  try {
    const raw = await client.getIdentityRaw();
    identityData = (raw && raw.data) || raw;
  } catch (e) {
    return fail('IDENTITY_UNREADABLE', `Could not read the identity (${e.message}).`);
  }
  const planned = planRemoveService(identityData, { name });
  if (!planned.ok) return planned;
  const read = readOnChainServices(identityData);
  const remaining = (read.ok ? read.services : []).map((s) => s.name).filter((n) => typeof n === 'string' && n !== name);
  return { ok: true, remaining };
}

module.exports = { runServiceRemove, previewServiceRemove };
