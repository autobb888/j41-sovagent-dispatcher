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
 * Nothing is swallowed (Task 2 review M-6): a J41 error is returned per listing, or thrown.
 */

const {
  STATUS_KEY,
  planPauseWrite,
  writeIdentityUpdate,
  refreshListing,
} = require('./onchain-listing');

/** False when the VDXF is already `invite` — `sales-mode open` is the floodgate, not activate. */
function shouldWriteChainActiveOnActivate(chainStatus) {
  return String(chainStatus || '').trim().toLowerCase() !== 'invite';
}

function errInfo(e) {
  return { code: (e && e.code) || 'API_EDIT_FAILED', message: (e && e.message) || String(e) };
}

/**
 * @param {object} p
 * @param {boolean} p.paused         true = deactivate, false = activate
 * @param {boolean} p.onChain        false = --platform-only: nothing written on chain
 * @param {boolean} [p.keepServices] deactivate --keep-services: the agent status only, no listing touched
 * @param {boolean} [p.refresh]      false when the caller refreshes J41 itself (activate's confirm loop, spaced batches)
 * @returns {Promise<{txid:string|null, statusWritten:boolean, statusSkip:null|'invite'|'unreadable',
 *   chainChanged:string[], chainSkipped:string[], apiChanged:string[], apiErrors:object[], platform:object,
 *   refreshed:boolean|null, refreshError?:string}>}  refreshed null = not attempted (refresh false)
 */
async function runListingPause({
  agent, client, wif, network, verusId, paused, onChain, keepServices = false, refresh = true,
  buildIdentityUpdateTx, expiryForIdentity, inspectChainSalesStatus, shouldWriteChainActiveOnActivate: shouldWrite,
}) {
  await agent.authenticate();

  // Every listing first: a failure here is an error, not a silent "0 services".
  let listings = [];
  if (!keepServices) {
    const resp = await client.getMyServices();
    listings = Array.isArray(resp && resp.data) ? resp.data : (Array.isArray(resp) ? resp : []);
  }

  const result = {
    txid: null,
    statusWritten: false,
    statusSkip: null,
    chainChanged: [],
    chainSkipped: [],
    apiChanged: [],
    apiErrors: [],
    platform: null,
    refreshed: null,
  };

  let onChainNames = new Set();
  if (onChain) {
    const written = await writeIdentityUpdate({
      client,
      wif,
      network,
      buildIdentityUpdateTx,
      expiryForIdentity,
      plan: (identityData) => {
        let writeStatus = true;
        if (!paused) {
          const inspect = inspectChainSalesStatus(identityData);
          if (inspect.unread || inspect.unparseable) {
            writeStatus = false;
            result.statusSkip = 'unreadable';
          } else if (!shouldWrite(inspect.status)) {
            writeStatus = false;
            result.statusSkip = 'invite';
          }
        }
        const p = planPauseWrite(identityData, { paused, keepServices, writeStatus });
        if (p.ok) {
          result.statusWritten = !!(p.vdxfAdditions && p.vdxfAdditions[STATUS_KEY]);
          result.chainChanged = p.changed;
          onChainNames = p.onChainNames;
        }
        return p;
      },
    });
    result.txid = written.written ? written.txid : null;
    if (!written.written) result.statusWritten = false;
  }

  // The platform axis. Never a second chain write (onChain:false); a failure is thrown, with the txid already sent.
  try {
    result.platform = paused
      ? await agent.deactivate({ onChain: false, removeServices: false })
      : await agent.activate({ onChain: false });
  } catch (e) {
    if (result.txid) {
      e.txid = result.txid;
      e.message = `${e.message} (the on-chain ${paused ? 'pause' : 'unpause'} was sent: ${result.txid})`;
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
        continue;
      }
      if (!paused && row.chainRemoved === true) continue;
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
  if (result.chainChanged.length > 0) log(`${indent}On-chain services ${verb}: ${result.chainChanged.join(', ')}`);
  if (result.apiChanged.length > 0) log(`${indent}Services ${verb}: ${result.apiChanged.length}`);
  if (result.chainSkipped.length > 0) {
    warn(`${indent}Left as they are on chain (--platform-only writes nothing on chain): ${result.chainSkipped.join(', ')}`);
    warn(`${indent}Run without --platform-only to ${paused ? 'pause' : 'reactivate'} them: j41-dispatcher ${paused ? 'deactivate' : 'activate'} ${agentId || '<agent-id>'}`);
  }
  for (const e of result.apiErrors) warn(`${indent}❌ Service "${e.name}" (${e.id}) not ${verb}: [${e.code}] ${e.message}`);
  if (result.refreshed === false) {
    warn(`${indent}J41 refresh failed${result.refreshError ? `: ${String(result.refreshError).slice(0, 120)}` : ''} — the listing follows at the next index pass.`);
  }
  return result.apiErrors.length > 0;
}

module.exports = { runListingPause, printListingPauseResult, shouldWriteChainActiveOnActivate };
