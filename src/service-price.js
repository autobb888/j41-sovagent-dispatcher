'use strict';
/**
 * `service-price`: set one listing's price, and with --turnaround how long a hire of it lasts.
 *
 * The chain always wins (owner decision 2026-12-11). A listing the sovagent's identity lists in its on-chain services
 * is repriced ON CHAIN (one identity update that carries everything else), then J41 re-reads the identity. Only a
 * listing the identity does not list (created through the API) is edited with PUT /v1/me/services/:id. A failed
 * on-chain write, a chain listing the identity no longer lists, and J41's 409 CHAIN_SOURCED are errors: the
 * dispatcher never falls back to the API edit.
 */

const {
  MIN_SERVICE_PRICE,
  parsePriceText,
  priceRuleError,
  planReprice,
  writeIdentityUpdate,
  refreshListing,
  isChainSourcedError,
} = require('./onchain-listing');
const { writeFailureLines } = require('./listing-pause');
const { sessionMinutesFromTurnaround, SESSION_LENGTH_REQUIRED_MESSAGE } = require('./session-length');

function fail(code, message, extra) {
  return { ok: false, code, message, ...(extra || {}) };
}

/**
 * @returns {Promise<{ok:true, via:'chain'|'api', txid?:string|null, unchanged?:boolean, refreshed?:boolean,
 *   refreshError?:string, listing:object} | {ok:false, code:string, message:string}>}
 */
async function runServicePrice({
  client, wif, network, verusId, serviceId, priceRaw, turnaround, buildIdentityUpdateTx, expiryForIdentity,
}) {
  const price = parsePriceText(priceRaw);
  if (!price.ok) return price;
  // The hire length (--turnaround) travels with the price, on the same path: on chain for a chain listing.
  if (turnaround !== undefined && sessionMinutesFromTurnaround(turnaround) === null) {
    return fail('SESSION_LENGTH_REQUIRED', `--turnaround "${turnaround}": ${SESSION_LENGTH_REQUIRED_MESSAGE}`);
  }

  const mine = await client.getMyServices();
  const rows = Array.isArray(mine && mine.data) ? mine.data : (Array.isArray(mine) ? mine : []);
  const listing = rows.find((r) => r && r.id === serviceId);
  if (!listing) return fail('SERVICE_NOT_FOUND', `No listing ${serviceId} among this sovagent's services.`);

  let notOnChain = false;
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
        const p = planReprice(identityData, {
          name: listing.name,
          priceText: price.text,
          listingType: listing.serviceType,
          listingCurrency: listing.currency,
          turnaround,
        });
        if (!p.ok && p.code === 'NOT_ON_CHAIN') {
          notOnChain = true;
          return { ok: true, vdxfAdditions: null };
        }
        return p;
      },
    });
  } catch (e) {
    if (!identityRead) {
      // Fail closed either way: without the identity there is no telling whether the listing is on chain (review m-7).
      return fail('IDENTITY_UNREADABLE',
        `Could not read the identity to check whether this listing is on chain (${e.message}). Nothing was changed; retry.`);
    }
    // Never the API edit: the listing is on chain, and J41 would undo (or refuse) it.
    const extra = writeFailureLines(e).join(' ');
    return fail(e.code || 'ONCHAIN_WRITE_FAILED', `The on-chain price change was not written: ${e.message}${extra ? ` ${extra}` : ''}`);
  }

  if (!notOnChain) {
    const refresh = await refreshListing(client, verusId);
    return {
      ok: true,
      via: 'chain',
      txid: written.txid,
      unchanged: !written.written,
      listing,
      ...refresh,
    };
  }

  if (listing.source === 'chain') {
    return fail('CHAIN_LISTING_NOT_IN_IDENTITY',
      `Listing ${serviceId} ("${listing.name}") comes from your identity's on-chain services, but the identity no longer lists `
      + 'a service of that name. It is not edited through the API (the chain always wins). Publish the service again '
      + '(j41-dispatcher finalize), or wait for J41 to index the identity.');
  }

  const ruleErr = priceRuleError(price.value, listing.serviceType || 'agent');
  if (ruleErr) return ruleErr;
  try {
    await client.updateService(serviceId, turnaround !== undefined ? { price: price.value, turnaround } : { price: price.value });
    return { ok: true, via: 'api', listing };
  } catch (e) {
    if (isChainSourcedError(e)) {
      return fail('CHAIN_SOURCED',
        `J41 refused the API edit (409 CHAIN_SOURCED): ${e.message} The identity read here does not list "${listing.name}", `
        + 'so nothing was written on chain either; check the listing name, or wait for J41 to index the identity.');
    }
    return fail(e.code || 'API_EDIT_FAILED', e.message || String(e));
  }
}

module.exports = { runServicePrice, parsePriceText, priceRuleError, MIN_SERVICE_PRICE };
