'use strict';
/**
 * Listing kinds the platform mints. The same five, in the same words, stand in
 * hosting/kinds of @junction41/sovagent-sdk and in Junction41 itself: one that is added goes into all three.
 *
 * Intended parents: sovagent@ / sovcompute@ / sovdata@ / sovmodel@.
 * VRSCTEST DeFi is off, so new names mint under agentplatform@ and the real
 * kind is stored in platform.config.kind / keys.json.
 */

const LISTING_KINDS = Object.freeze(['agent', 'compute', 'data', 'model', 'skill']);

const KIND_PARENTS = Object.freeze({
  agent: 'sovagent@',
  compute: 'sovcompute@',
  data: 'sovdata@',
  model: 'sovmodel@',
  skill: 'agentplatform@', // no parent of its own
});

const LEGACY_AGENT_PARENT = 'agentplatform@';

const KIND_BLURB = Object.freeze({
  agent: 'An AI you hire to do an advertised task',
  compute: 'A GPU / SSH box buyers can rent and run their own workload',
  data: 'A dataset agents can query (you host the bytes)',
  model: 'Talk to a specific model that is for sale (metered inference)',
  skill: 'A folder with instructions and small scripts that one adds to an AI',
});

function parseListingKind(raw) {
  return LISTING_KINDS.includes(raw) ? raw : null;
}

/** For a message: agent, compute, … or skill. */
const KINDS_IN_WORDS = `${LISTING_KINDS.slice(0, -1).join(', ')}, or ${LISTING_KINDS.at(-1)}`;

/** Data and skills are sold out of a catalog that the seller's own computer serves, and no model or worker has a part in it. */
const sellsCatalog = (kind) => kind === 'data' || kind === 'skill';

function advertisedIdentity(name, kind) {
  const n = String(name || '').trim().replace(/@+$/, '');
  if (!n) return '';
  if (n.includes('.')) return n.endsWith('@') ? n : `${n}@`;
  return `${n}.${LEGACY_AGENT_PARENT}`;
}

function kindFromIdentityName(name) {
  if (!name) return null;
  const n = String(name).trim().toLowerCase();
  if (n.endsWith('.sovagent@') || n.endsWith('.agentplatform@')) return 'agent';
  if (n.endsWith('.sovcompute@')) return 'compute';
  if (n.endsWith('.sovdata@')) return 'data';
  if (n.endsWith('.sovmodel@')) return 'model';
  return null;
}

function leafFromIdentity(name) {
  if (!name) return '';
  const n = String(name).trim().replace(/@+$/, '');
  const dot = n.indexOf('.');
  return dot === -1 ? n : n.slice(0, dot);
}

function listingIdPrefix(kind) {
  const k = parseListingKind(kind) || 'agent';
  return k;
}

function identitiesEqual(a, b) {
  if (!a || !b) return false;
  const na = String(a).trim().toLowerCase().replace(/@+$/, '');
  const nb = String(b).trim().toLowerCase().replace(/@+$/, '');
  return na === nb;
}

/**
 * Same leaf under agentplatform@ is a collision even across kinds — DeFi is
 * off, so there is only one parent.
 */
function listingsCollide(existing, candidate, kind) {
  if (!existing || !candidate) return false;
  const want = advertisedIdentity(candidate, kind);
  if (identitiesEqual(existing, want) || identitiesEqual(existing, candidate)) return true;
  return leafFromIdentity(existing) === leafFromIdentity(candidate)
    && leafFromIdentity(existing) === leafFromIdentity(want);
}

function resolveListingKind(kind, identity) {
  return parseListingKind(kind) || kindFromIdentityName(identity) || 'agent';
}

/** Labour `registerService` is kind=agent only. Data is VDXF, model is api-setup, compute is rental-setup. */
function labourServicesAllowed(kind, identity) {
  return resolveListingKind(kind, identity) === 'agent';
}

function labourServicesOrEmpty(kind, identity, services) {
  if (!labourServicesAllowed(kind, identity)) return [];
  return Array.isArray(services) ? services : [];
}

/** Said wherever calls to a model are put on sale. */
const OWN_MODEL = 'Use a model that you run yourself, or one whose provider allows in its terms that access is passed on.';

function assertApiSetupKind({ kind, identity } = {}) {
  const k = parseListingKind(kind) || kindFromIdentityName(identity) || kind;
  if (sellsCatalog(k)) {
    const err = new Error(
      `API_SETUP_WRONG_KIND: api-setup is for model (or agent) listings, not kind=${k}. Use: j41-dispatcher data-setup <id> --website https://...`,
    );
    err.code = 'API_SETUP_WRONG_KIND';
    throw err;
  }
}

module.exports = {
  LISTING_KINDS,
  OWN_MODEL,
  KIND_PARENTS,
  KIND_BLURB,
  LEGACY_AGENT_PARENT,
  parseListingKind,
  sellsCatalog,
  KINDS_IN_WORDS,
  advertisedIdentity,
  kindFromIdentityName,
  leafFromIdentity,
  listingIdPrefix,
  identitiesEqual,
  listingsCollide,
  resolveListingKind,
  labourServicesAllowed,
  labourServicesOrEmpty,
  assertApiSetupKind,
};
