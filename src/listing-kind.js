'use strict';
/**
 * The five kinds of listing. The same five, in the same words, stand in the SDK and in Junction41 itself: one that is added goes into all three.
 *
 * Each kind has a parent of its own (`PARENTS` in the SDK's keys): what stands below sovdata@ sells data, whatever it writes. Buyers and the names from
 * before stand below agentplatform@, and there the kind is in keys.json and in the content of the name. Below which parent a new name is made, Junction41
 * says (new-name.js).
 */
const { PARENTS, kindOfParent } = require('@junction41/sovagent-sdk/dist/keys/index.js');

const LISTING_KINDS = Object.freeze(['agent', 'compute', 'data', 'model', 'skill']);

/** Where buyers stand, and all names from before the five parents. */
const FIRST_PARENT = 'agentplatform@';
/** The parent that a kind has for itself. */
const parentOfKind = (kind) => { const row = PARENTS.find((one) => one.kind === kind); return row ? `${row.name}@` : null; };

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

/** By the words of the name alone. Whoever has the identity before them asks the SDK, with its parent and its network. */
const kindByName = (name) => kindOfParent(name, 'verustest');

/** What a name sells, by its parent. Below agentplatform@ there can be any kind: `agent` is only the guess for a name that says nothing. Null: neither. */
function kindFromIdentityName(name) {
  const said = String(name ?? '').trim().toLowerCase();
  return said.endsWith(`.${FIRST_PARENT}`) ? 'agent' : kindByName(said);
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
 * Whether a new name would be one that a listing here has already. `other`: its keys.json. `whole`: the whole new name, or null while Junction41 doesn't say it.
 * alice.sovagent@ and alice.sovdata@ are two names. Where one of the two isn't known whole, the same first part counts, unless the two are of different
 * kinds and the new one stands below the parent of its own.
 */
function listingsCollide(other, { name, whole, kind }) {
  const theirs = other.identity ?? other.registeringAs;
  if (theirs && whole) return identitiesEqual(theirs, whole);
  const said = theirs ?? other.pendingName;
  if (!said || leafFromIdentity(said).toLowerCase() !== leafFromIdentity(name).toLowerCase()) return false;
  return !kindByName(whole) || resolveListingKind(other.kind, theirs) === kind;
}

/** The parent speaks first. Below agentplatform@ what was noted when it was set up. */
function resolveListingKind(kind, identity) {
  return kindByName(identity) || parseListingKind(kind) || kindFromIdentityName(identity) || 'agent';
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
  const k = kindByName(identity) || parseListingKind(kind) || kindFromIdentityName(identity) || kind;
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
  KIND_BLURB,
  FIRST_PARENT,
  parentOfKind,
  kindByName,
  parseListingKind,
  sellsCatalog,
  KINDS_IN_WORDS,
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
