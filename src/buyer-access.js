'use strict';
/**
 * Buyer ECDH access + OpenAI-compatible chat. hire POST /v1/jobs is labour;
 * models mint a grant via POST /v1/proxy/access/:seller then /v1/chat/completions.
 *
 * SDK verifyAccessEnvelope swallows getIdentityKeys errors into an empty
 * address list ("Could not resolve seller primary R-addresses"). This module
 * calls getIdentityKeys first and surfaces PLATFORM_SIGNER_REQUIRED /
 * KEYS_BAD_SIGNATURE / KEYS_UNSIGNED / KEYS_TOO_OLD / IDENTITY_MISMATCH.
 */
const fs = require('fs');
const path = require('path');
const { planPlatformSigner, applyPlatformSigner } = require('./platform-signer');
const { assertAccessAllowed } = require('./hire');
const {
  isDispatcherProxyBase,
  resolveListingDispatcherBase,
  refreshStaleDispatcherBase,
  callProxiedPath,
} = require('./buyer-proxy-url');
const { callModel } = require('./sealed-model-call');
const { doorOf } = require('./seller-door');

const GRANT_UPSTREAM_MESSAGE = 'Grant endpointUrl is the upstream, not the seller proxy. Re-run: j41-dispatcher access <buyer> <seller>';

function httpUrlString(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const u = new URL(value);
    if (!/^https?:$/i.test(u.protocol)) return null;
    return value;
  } catch {
    return null;
  }
}

function listingPublicUrlHint(listing) {
  if (!listing || typeof listing !== 'object') return null;
  if (doorOf(listing)) return doorOf(listing);
  const endpoints = listing.networkEndpoints
    || (listing.network && listing.network.endpoints)
    || (listing.profile && listing.profile.network && listing.profile.network.endpoints);
  if (Array.isArray(endpoints) && endpoints[0]) return String(endpoints[0]);
  if (Array.isArray(listing.endpoints)) {
    for (const ep of listing.endpoints) {
      const url = ep && httpUrlString(ep.url);
      if (url) return url;
    }
  }
  const website = listing.website
    || (listing.profile && listing.profile.website)
    || (listing.profile && listing.profile.profile && listing.profile.profile.website);
  return website ? String(website) : null;
}

function errorCode(err) {
  if (!err) return 'ACCESS_FAILED';
  const code = (typeof err.code === 'string' && err.code)
    || (err.error && typeof err.error.code === 'string' && err.error.code)
    || '';
  const msg = String(err.message || (err.error && err.error.message) || '');
  // Platform may return bare "Nonce already used" without a structured code.
  if (code === 'NONCE_REPLAY' || /Nonce already used/i.test(msg)) return 'NONCE_REPLAY';
  if (code) return code;
  return 'ACCESS_FAILED';
}

function grantPath(agentsDir, buyerId, seller) {
  const safe = String(seller || '').replace(/[^A-Za-z0-9._-]+/g, '_');
  return path.join(agentsDir, buyerId, 'access', `${safe}.json`);
}

function saveAccessGrant(agentsDir, buyerId, seller, payload) {
  const p = grantPath(agentsDir, buyerId, seller);
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const rec = {
    seller,
    apiKey: payload.apiKey,
    endpointUrl: payload.endpointUrl,
    expiresAt: payload.expiresAt,
    models: payload.models || [],
    savedAt: new Date().toISOString(),
  };
  if (payload.askedBy) rec.askedBy = String(payload.askedBy);
  if (payload.sessionId) rec.sessionId = String(payload.sessionId);
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
  return rec;
}

function loadAccessGrant(agentsDir, buyerId, seller, now = Date.now()) {
  const p = grantPath(agentsDir, buyerId, seller);
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch { return null; }
  let rec;
  try { rec = JSON.parse(raw); } catch { return null; }
  if (!rec || !rec.apiKey || !rec.endpointUrl) return null;
  if (rec.expiresAt) {
    const exp = Date.parse(rec.expiresAt);
    if (Number.isFinite(exp) && exp <= now) return null;
  }
  return rec;
}

/**
 * Was this key asked for as `iAddress`, the VerusID that the buyer's hires name? The ones from before were asked for as the address that signs, and a
 * seller's program doesn't let a hire be used with such a key.
 */
const isAskedAs = (grant, iAddress) => !iAddress || grant.askedBy === iAddress;

function persistGrantSession(agentsDir, buyerId, seller, sessionId) {
  if (!sessionId) return loadAccessGrant(agentsDir, buyerId, seller);
  const rec = loadAccessGrant(agentsDir, buyerId, seller);
  if (!rec) return null;
  return saveAccessGrant(agentsDir, buyerId, seller, { ...rec, sessionId: String(sessionId) });
}

function redactApiKey(key) {
  const s = String(key || '');
  if (s.length <= 8) return '(redacted)';
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

/**
 * Rewrite a saved non-dispatcher grant (e.g. stale NVIDIA /v1) from listing
 * website/endpoints after GET /j41/health service===dispatcher. Never mints a
 * new ECDH grant — callers must not invoke requestApiAccess on this path.
 * Failure: ACCESS_GRANT_UPSTREAM, grant file unchanged.
 */
async function refreshGrantFromListing({
  grant,
  listing,
  publicUrlHint,
  agentsDir,
  buyerId,
  seller,
  fetchImpl,
} = {}) {
  if (!grant || !grant.apiKey || !grant.endpointUrl) {
    return { ok: false, code: 'ACCESS_GRANT_MISSING', message: 'No decrypted access grant. Run access first.' };
  }
  if (isDispatcherProxyBase(grant.endpointUrl)) {
    return { ok: true, grant, refreshed: false };
  }
  const hint = publicUrlHint || listingPublicUrlHint(listing);
  if (!hint) {
    return { ok: false, code: 'ACCESS_GRANT_UPSTREAM', message: GRANT_UPSTREAM_MESSAGE };
  }
  let minted;
  try {
    minted = await resolveListingDispatcherBase(hint, {
      grant,
      fetchImpl,
      failCode: 'ACCESS_GRANT_UPSTREAM',
    });
  } catch {
    return { ok: false, code: 'ACCESS_GRANT_UPSTREAM', message: GRANT_UPSTREAM_MESSAGE };
  }
  const working = { ...grant, endpointUrl: minted };
  if (agentsDir && buyerId && seller) {
    try { saveAccessGrant(agentsDir, buyerId, seller, working); } catch { /* proceed in memory */ }
  }
  return { ok: true, grant: working, refreshed: true };
}

async function requestAndOpenAccess({
  agent,
  keys,
  key,
  seller,
  network = 'verustest',
  apiUrl,
  signer,
  sdk,
  services,
  sellerKind,
  serviceType,
  keyState = null,
} = {}) {
  // Sticky v2 (stage 1C Task 5; map §5 ruling 9): a seller whose v2 intake binding has passed a key check is reached
  // by contract only. A legacy grant to it would be a downgrade.
  if (keyState && keyState.isV2(seller)) {
    return { ok: false, code: 'use_contract', message: `${seller} sells by standing-access contract; a legacy grant is refused. Use the contract path.` };
  }
  const plan = applyPlatformSigner(planPlatformSigner({
    apiUrl,
    network,
    signer: signer || process.env.J41_PLATFORM_SIGNER,
  }));
  if (!plan.ok) {
    return { ok: false, code: plan.code, message: plan.message, testnetSigner: plan.testnetSigner };
  }

  const generateEphemeralKeypair = sdk && sdk.generateEphemeralKeypair;
  const openAccessEnvelope = sdk && sdk.openAccessEnvelope;
  if (typeof generateEphemeralKeypair !== 'function'
      || typeof openAccessEnvelope !== 'function') {
    return { ok: false, code: 'ACCESS_SDK_MISSING', message: 'SDK access helpers are not loaded.' };
  }
  if (!agent || !agent.client || typeof agent.client.requestApiAccess !== 'function') {
    return { ok: false, code: 'ACCESS_CLIENT_MISSING', message: 'Authenticated client is required.' };
  }
  if (!keys || !key) {
    return { ok: false, code: 'BUYER_NOT_REGISTERED', message: 'Buyer WIF is required to sign the access request.' };
  }

  const gate = assertAccessAllowed({ sellerKind, services, serviceType });
  if (!gate.ok) return gate;

  const eph = generateEphemeralKeypair();
  const request = await key.requestAccess({ sellerVerusId: seller, ephPub: eph.publicKey });

  let envelope;
  try {
    envelope = await agent.client.requestApiAccess(seller, request);
  } catch (e) {
    return { ok: false, code: errorCode(e), message: e.message || String(e) };
  }

  // Fail loud *before* openAccessEnvelope, which swallows getIdentityKeys errors.
  if (typeof agent.client.getIdentityKeys === 'function') {
    try {
      const idKeys = await agent.client.getIdentityKeys(seller);
      const addrs = idKeys && Array.isArray(idKeys.primaryAddresses) ? idKeys.primaryAddresses : [];
      if (!addrs.length) {
        return {
          ok: false,
          code: 'SELLER_KEYS_EMPTY',
          message: 'Platform returned no seller primary R-addresses after keys-endpoint verification.',
        };
      }
    } catch (e) {
      return {
        ok: false,
        code: errorCode(e),
        message: e.message || String(e),
        testnetSigner: plan.testnetSigner,
      };
    }
  }

  try {
    const payload = await openAccessEnvelope(envelope, eph.privateKey, request.nonce, {
      client: agent.client,
      sellerVerusId: seller,
      network,
    });
    return {
      ok: true,
      payload,
      expiresAt: (payload && payload.expiresAt) || (envelope && envelope.expiresAt) || null,
      signerDefaulted: !!plan.defaulted,
      signerMessage: plan.message,
    };
  } catch (e) {
    return { ok: false, code: 'ACCESS_DECRYPT_FAILED', message: e.message || String(e) };
  }
}

/** This key with an address of the seller's program that answers now: { ok, grant }, or why there is none. The address may be another one than when the key was given. */
async function reachableGrant({ grant, publicUrlHint, listing, agentsDir, buyerId, seller, fetchImpl }) {
  let working = grant;
  if (!isDispatcherProxyBase(working.endpointUrl)) {
    const rewritten = await refreshGrantFromListing({
      grant: working,
      listing,
      publicUrlHint,
      agentsDir,
      buyerId,
      seller,
      fetchImpl,
    });
    if (!rewritten.ok) return rewritten;
    working = rewritten.grant;
  } else {
    const hint = publicUrlHint || listingPublicUrlHint(listing);
    let nextUrl;
    try {
      nextUrl = await refreshStaleDispatcherBase(working.endpointUrl, hint, {
        grant: working,
        fetchImpl,
        failCode: 'ACCESS_GRANT_STALE',
      });
    } catch (e) {
      return {
        ok: false,
        code: (e && e.code) || 'ACCESS_GRANT_STALE',
        message: (e && e.message) || 'Saved grant origin failed /j41/health.',
      };
    }
    if (nextUrl !== working.endpointUrl) {
      working = { ...working, endpointUrl: nextUrl };
      if (agentsDir && buyerId && seller) {
        try { saveAccessGrant(agentsDir, buyerId, seller, working); } catch { /* proceed in memory */ }
      }
    }
  }
  return { ok: true, grant: working };
}

async function chatCompletions({
  client,
  grant,
  message,
  model,
  jobId,
  timeoutMs,
  publicUrlHint,
  listing,
  agentsDir,
  buyerId,
  seller,
  fetchImpl,
  callId = null, // a sealed hire: the name of this call, with which it can be asked again and is paid once
} = {}) {
  if (!grant || !grant.apiKey || !grant.endpointUrl) {
    return { ok: false, code: 'ACCESS_GRANT_MISSING', message: 'No decrypted access grant. Run access first.' };
  }
  if (!message) {
    return { ok: false, code: 'CHAT_NO_MESSAGE', message: '--message is required.' };
  }
  const { assertSessionJobId } = require('./session-allowance');
  const jobCheck = assertSessionJobId(typeof jobId === 'string' ? jobId.trim() : '');
  if (!jobCheck.ok) {
    return { ok: false, code: 'SESSION_JOB_ID', message: '--job must be the paid job id (36-character id).' };
  }
  if (!client || typeof client.callProxied !== 'function') {
    return { ok: false, code: 'ACCESS_CLIENT_MISSING', message: 'Authenticated client is required.' };
  }

  const is = await reachableGrant({ grant, publicUrlHint, listing, agentsDir, buyerId, seller, fetchImpl });
  if (!is.ok) return is;
  const working = is.grant;

  const useModel = model || (working.models && working.models[0]) || 'default';
  const body = { model: useModel, messages: [{ role: 'user', content: String(message) }], j41JobId: jobCheck.jobId };
  const at = callProxiedPath(working.endpointUrl);
  try {
    const result = callId ? await callModel({ url: `${working.endpointUrl.replace(/\/$/, '')}${at}`, apiKey: working.apiKey, body, callId, timeoutMs })
      : await client.callProxied({ endpointUrl: working.endpointUrl, apiKey: working.apiKey, path: at, body, timeoutMs });
    return { ok: true, model: useModel, result };
  } catch (e) {
    const body = (e && e.responseBody && typeof e.responseBody === 'object') ? e.responseBody : {};
    const code = body.code || (e && e.statusCode === 402 ? 'SESSION_EXHAUSTED' : e?.code === 'CHAT_NO_ANSWER' ? e.code : 'CHAT_FAILED');
    const status = body.status || null;
    const extend = code === 'SESSION_EXHAUSTED' && (status === 'in_progress' || status === 'paused');
    const base = (body.message && typeof body.message === 'string') ? body.message : (e.message || String(e));
    return {
      ok: false,
      code,
      message: extend
        ? `${base} Extend this job: j41-dispatcher extend ${buyerId || '<buyer-id>'} ${jobCheck.jobId} --amount <n>`
        : base,
      status,
      jobId: jobCheck.jobId,
      ...(code === 'CHAT_NO_ANSWER' && { requestId: callId, retryable: true }),
    };
  }
}

module.exports = {
  grantPath,
  saveAccessGrant,
  loadAccessGrant,
  isAskedAs,
  persistGrantSession,
  redactApiKey,
  listingPublicUrlHint,
  refreshGrantFromListing,
  requestAndOpenAccess,
  reachableGrant,
  chatCompletions,
};
