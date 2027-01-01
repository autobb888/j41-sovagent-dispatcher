'use strict';
/**
 * Pause / unpause a sovagent (deactivate, activate, deactivate-all, activate-all, the TUI's batch screen).
 *
 * The chain always wins (owner decision 2026-12-11): J41 refuses an API status edit of a chain listing (409
 * CHAIN_SOURCED) and rewrites it from the identity at every index pass. So the services the identity lists are
 * paused ON CHAIN, in the SAME identity update as the agent status (an identity takes one unconfirmed write at a
 * time; two writes would spend the same output). Listings the identity does not list (created through the API) keep
 * the API edit. Then the platform toggle (never a second chain write), then J41 re-reads the identity.
 *
 * The platform toggle is J41's live availability switch, signed through availability.js (Task 4 fix round 1, concern
 * 2): J41 builds the J41-STATUS message and the sovagent's key signs exactly that, for its stored i-address. The SDK
 * helpers (agent.activate/deactivate) built the text themselves, under the identity name when no i-address was stored,
 * which J41 then refused.
 *
 * Nothing is swallowed (Task 2 review M-6): a J41 error is returned per listing, or thrown.
 */

const {
  planPauseWrite,
  writeIdentityUpdate,
  refreshListing,
  notReadYet,
} = require('./onchain-listing');
const { myServices } = require('./my-services');

/** False when the VDXF is already `invite` — `sales-mode open` is the floodgate, not activate. */
function shouldWriteChainActiveOnActivate(chainStatus) {
  return String(chainStatus || '').trim().toLowerCase() !== 'invite';
}

const STATUS_UNREADABLE = 'STATUS_UNREADABLE';
/** What activate says of a sovagent that takes only invited buyers. */
const staysInvite = (agentId) => `Only buyers on its allowlist can hire it, as its status on the chain says (invite), and that stays so. To let everybody hire it: j41-dispatcher sales-mode ${agentId} open`;

function errInfo(e) {
  return { code: (e && e.code) || 'API_EDIT_FAILED', message: (e && e.message) || String(e) };
}

/**
 * @param {object} p
 * @param {boolean} p.paused         true = deactivate, false = activate
 * @param {boolean} p.onChain        false = --platform-only: nothing written on chain
 * @param {boolean} [p.keepServices] deactivate --keep-services: the agent status only, no listing touched
 * @param {boolean} [p.refresh]      false when the caller refreshes J41 itself (activate's confirm loop, spaced batches)
 * @param {Set<string>|null} [p.onlyNames] activate: bring back only these listings (the ones deactivate paused, review
 *                                   m-9); null = every inactive listing (no record, e.g. paused before this release)
 * @returns {Promise<{txid:string|null, statusWritten:boolean, statusSkip:null|'invite',
 *   chainChanged:string[], chainSkipped:string[], chainNotInIdentity:string[], leftPaused:string[], apiChanged:string[],
 *   apiErrors:object[], platform:object, refreshed:boolean|null, refreshError?:string}>}  refreshed null = not attempted
 */
async function runListingPause({
  agent, client, key, verusId, iAddress, paused, onChain, keepServices = false, refresh = true,
  onlyNames = null, expiryForIdentity, inspectChainSalesStatus,
  shouldWriteChainActiveOnActivate: shouldWrite,
}) {
  const only = !paused && onlyNames ? onlyNames : null;
  await agent.authenticate();

  // Every listing first: a failure here is an error, not a silent "0 services".
  let listings = [];
  if (!keepServices) {
    listings = await myServices(client);
  }

  const result = {
    txid: null,
    statusWritten: false,
    isStanding: false,
    statusSkip: null,
    chainChanged: [],
    chainSkipped: [],
    chainNotInIdentity: [],
    leftPaused: [],
    leftOpen: [],
    apiChanged: [],
    apiErrors: [],
    platform: null,
    refreshed: null,
  };

  // Final review C-I2: the platform switch needs J41's status-message route (it ships with the backend release this
  // dispatcher needs). Ask for it BEFORE the chain write: without it the write would land and the switch then fail,
  // leaving the chain paused, the platform not, and no local record. Any failure here refuses with nothing written.
  if (onChain) {
    const { probeStatusRoute } = require('./availability');
    const probe = await probeStatusRoute({ client, iAddress, status: paused ? 'inactive' : 'active' });
    if (!probe.ok) {
      throw Object.assign(new Error(`${probe.code === 'J41_TOO_OLD' ? '' : 'J41 could not prepare the live availability switch: '}`
        + `[${probe.code}] ${probe.message} Nothing was written on chain.`), {
        code: probe.code,
        nothingWritten: true,
        ...(probe.statusCode != null ? { statusCode: probe.statusCode } : {}),
      });
    }
  }

  let onChainNames = new Set();
  if (onChain) {
    const written = await writeIdentityUpdate({
      client,
      key,
      expiryForIdentity,
      plan: (identityData) => {
        let writeStatus = true;
        if (!paused) {
          const inspect = inspectChainSalesStatus(identityData);
          // It may be the word that lets only invited buyers in. Listings that go up beside a status nobody can read take no hire either.
          if (inspect.unread || inspect.unparseable) {
            return { ok: false, code: STATUS_UNREADABLE, message: 'the status that this sovagent has on the chain can\'t be read, so nothing was activated. Nothing was changed.' };
          }
          if (!shouldWrite(inspect.status)) {
            writeStatus = false;
            result.statusSkip = 'invite';
          }
        }
        return planPauseWrite(identityData, { paused, keepServices, writeStatus, onlyNames: only });
      },
    });
    const { planned } = written;
    result.txid = written.written ? written.txid : null;
    result.statusWritten = planned.statusWritten;
    result.isStanding = planned.isStanding;
    result.chainChanged = planned.changed;
    result.leftPaused.push(...planned.leftAsIs);
    result.leftOpen = planned.leftOpen ?? [];
    onChainNames = planned.onChainNames;
  }

  // The platform axis: J41's live availability switch, through the server-built message. Never a chain write; a
  // failure is thrown, with the txid already sent.
  try {
    const { switchAvailability } = require('./availability');
    const sw = await switchAvailability({ client, iAddress, status: paused ? 'inactive' : 'active', signMessage: key.signMessage });
    if (!sw.ok) {
      throw Object.assign(new Error(`Live availability not ${paused ? 'turned off' : 'turned on'}: [${sw.code}] ${sw.message}`), {
        code: sw.code,
        ...(sw.statusCode != null ? { statusCode: sw.statusCode } : {}),
      });
    }
    result.platform = sw;
  } catch (e) {
    if (result.txid) {
      e.txid = result.txid;
      e.message = `${e.message} (the on-chain ${paused ? 'pause' : 'unpause'} was sent: ${result.txid})`;
      // Lane C M-6: the chain is paused although the switch failed. The caller records that (recordPartialPause), so
      // the next start does not repair the chain back to active.
      if (paused) e.partialPause = result;
    }
    throw e;
  }

  if (!keepServices) {
    const from = paused ? 'active' : 'inactive';
    const to = paused ? 'inactive' : 'active';
    for (const row of listings) {
      if (!row || row.status !== from) continue;
      const isChain = row.source === 'chain' || onChainNames.has(row.name);
      if (isChain) {
        // On chain: written above. --platform-only writes nothing on chain, and the API edit would be refused.
        if (!onChain) result.chainSkipped.push(row.name);
        // A chain listing the identity's services no longer list: nothing to write, and the API would refuse (m-3).
        else if (!onChainNames.has(row.name)) result.chainNotInIdentity.push(row.name);
        continue;
      }
      if (!paused && row.chainRemoved === true) continue;
      if (only && !only.has(row.name)) {
        result.leftPaused.push(row.name);
        continue;
      }
      try {
        await client.updateService(row.id, { status: to });
        result.apiChanged.push(row.name);
      } catch (e) {
        result.apiErrors.push({ name: row.name, id: row.id, ...errInfo(e) });
      }
    }
  }

  if (refresh) Object.assign(result, await refreshListing(client, verusId));
  return result;
}

/** The lines every pause/unpause command prints about its listings. Returns true when something failed. */
function printListingPauseResult(result, { paused, agentId, indent = '   ', log = console.log, warn = console.warn } = {}) {
  const verb = paused ? 'paused' : 'reactivated';
  if (result.txid) log(`${indent}On-chain txid: ${result.txid}`);
  if (result.isStanding) log(`${indent}It is ${paused ? 'inactive' : 'active'} on its VerusID already, so nothing was written there, and it cost nothing.`);
  if (result.chainChanged.length > 0) log(`${indent}On-chain services ${verb}: ${result.chainChanged.join(', ')}`);
  if (result.leftOpen?.length > 0) {
    log(`${indent}Its listings stay as they are on its VerusID, because all of them don't fit into one update: ${result.leftOpen.join(', ')}. Its own status closes them, so nobody can hire it.`);
  }
  if (result.apiChanged.length > 0) log(`${indent}Services ${verb}: ${result.apiChanged.length}`);
  if (result.chainSkipped.length > 0) {
    warn(`${indent}Left as they are on chain (--platform-only writes nothing on chain): ${result.chainSkipped.join(', ')}`);
    warn(`${indent}Run without --platform-only to ${paused ? 'pause' : 'reactivate'} them: j41-dispatcher ${paused ? 'deactivate' : 'activate'} ${agentId || '<agent-id>'}`);
  }
  const notInIdentity = result.chainNotInIdentity || [];
  if (notInIdentity.length > 0) {
    warn(`${indent}Left as is (your identity's services don't list it, so there is nothing to write on chain): `
      + `${notInIdentity.join(', ')}`);
  }
  const leftPaused = result.leftPaused || [];
  if (leftPaused.length > 0) {
    log(`${indent}Left paused (they were paused before deactivate ran, so activate does not bring them back): `
      + `${leftPaused.join(', ')}`);
  }
  for (const e of result.apiErrors) warn(`${indent}❌ Service "${e.name}" (${e.id}) not ${verb}: [${e.code}] ${e.message}`);
  if (result.refreshed === false && result.txid) log(`${indent}${notReadYet()}`);
  return result.apiErrors.length > 0;
}

/**
 * Why an identity write failed, for the operator (review m-4): J41 puts the daemon's reason for a rejected
 * transaction in `detail`. An identity takes one unconfirmed write at a time, so a rejection right after another write
 * (a pause, price change or publish) usually clears once that write confirms.
 */
function writeFailureLines(e, { agentId, command, platformOnly = false } = {}) {
  if (e?.code === STATUS_UNREADABLE) {
    const id = agentId || '<agent-id>';
    return [`Write the status anew first, and then activate it again: j41-dispatcher sales-mode ${id} open   (everybody can hire it), or`,
      `j41-dispatcher sales-mode ${id} invite   (only buyers on its allowlist)`];
  }
  const lines = [];
  const isOvertaken = e?.code === 'CHANGED_MEANWHILE'; // that one says itself what to do
  const detail = !isOvertaken && e && e.detail != null ? (typeof e.detail === 'string' ? e.detail : JSON.stringify(e.detail)) : '';
  if (detail) lines.push(`Reason: ${detail.slice(0, 300)}`);
  const text = `${(e && e.code) || ''} ${(e && e.message) || ''} ${detail}`;
  if (!isOvertaken && /TX_REJECTED|reject|spent|conflict|missing ?inputs|bad-txns/i.test(text)) {
    lines.push('If this sovagent has an unconfirmed identity write (a pause, price change or publish in the last few '
      + 'minutes), retry after it confirms.');
  }
  if (e && e.code === 'J41_TOO_OLD') return lines; // --platform-only needs the same route
  const isWaiting = e?.code === 'NODE_WRITE_WAITS';
  if (isWaiting && command) lines.push(`Once it is in a block, mostly within minutes: j41-dispatcher ${command} ${agentId || '<agent-id>'}`);
  // What the chain says of its status gates its hires, so switching it on beside the chain helps nobody while the chain's change is on its way.
  if (!(e && e.txid) && !platformOnly && command && !(isWaiting && command === 'activate')) {
    lines.push(`Nothing was changed. To ${command === 'deactivate' ? 'stop hires' : 'take hires again'} without an `
      + `on-chain write: j41-dispatcher ${command} ${agentId || '<agent-id>'} --platform-only`);
  }
  return lines;
}

/** profile.json, the publish baseline and the deactivate record follow a pause or unpause that went through. */
function applyLocalPauseState(agentDir, { paused, result, keepServices = false }) {
  const { recordStatusChange, addPausedNames, clearPausedNames } = require('./listing-local-state');
  const names = [...result.chainChanged, ...result.apiChanged];
  if (names.length > 0) recordStatusChange(agentDir, names, paused ? 'inactive' : 'active');
  // Always a record on pause, even an empty one (--keep-services pauses no listing): activate then brings back
  // only what a deactivate paused, never a listing the seller paused on purpose (fix round 2, m-c).
  if (paused) addPausedNames(agentDir, keepServices ? [] : names);
  if (!paused && result.apiErrors.length === 0) clearPausedNames(agentDir);
  // I-1: the dispatcher's start leaves a marked sovagent's live availability off. deactivate marks it; activate clears
  // the marker once J41 accepted the switch going on.
  const { writeAvailabilityOff, clearAvailabilityOff } = require('./availability');
  if (paused) writeAvailabilityOff(agentDir);
  else if (result.platform && result.platform.ok) clearAvailabilityOff(agentDir);
}

/**
 * A deactivate whose chain write was sent and whose platform switch then failed (lane C M-6): the chain is paused, so
 * the local state follows it (the off marker and the pause record). Returns the lines to print, or [] when the error
 * is not that case.
 */
function recordPartialPause(agentDir, e, { agentId, keepServices = false } = {}) {
  if (!e || !e.partialPause) return [];
  applyLocalPauseState(agentDir, { paused: true, result: e.partialPause, keepServices });
  return [
    'The on-chain pause was sent, so this sovagent is recorded as switched off here: a dispatcher start leaves it off.',
    `Run the command again to finish (it is safe to repeat), or undo with: j41-dispatcher activate ${agentId || '<agent-id>'}`,
  ];
}

module.exports = {
  staysInvite,
  runListingPause, printListingPauseResult, shouldWriteChainActiveOnActivate, writeFailureLines, applyLocalPauseState,
  recordPartialPause,
};
