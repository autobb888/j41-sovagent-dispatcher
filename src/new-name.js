'use strict';
/**
 * The whole name of a new listing, before there is one: `alice` below the parent of its kind, as `alice.sovagent@`. Which parent that is, Junction41 says, and
 * only it: a kind can have moved to a parent of its own since yesterday, and buyers stand below agentplatform@. So no whole name is put together here that
 * wasn't asked for. `alice` below two parents is two names, and they may belong to two people.
 */
const { PARENTS } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { FIRST_PARENT, KIND_BLURB, leafFromIdentity, parentOfKind } = require('./listing-kind');

const PARENT = /^[a-z0-9][a-z0-9-]{0,63}@$/;

/** Below which parent Junction41 makes the next name of each kind for this program: { agent: 'sovagent@', … }. Empty where it doesn't say now. */
async function parentsNow(client) {
  const said = await client.request('GET', '/v1/version').catch(() => null);
  const kinds = (said?.data ?? said)?.hosting?.kinds ?? {};
  return Object.fromEntries(Object.entries(kinds).filter(([, is]) => PARENT.test(is?.parent ?? '')).map(([kind, is]) => [kind, is.parent]));
}

const below = (name, parent) => `${leafFromIdentity(name).toLowerCase()}.${parent}`;

/** The whole name that Junction41 would make of this one now, or null while it doesn't say. A buyer is of the kind `general`. */
async function nameNow(client, name, kind) {
  const parent = (await parentsNow(client))[kind];
  return parent ? below(name, parent) : null;
}

/** Every whole name that a name of one's own can have, where only its first part is known: below the parent of its kind and below the one from before. Without a kind, below each. */
function maybeNames(name, kind) {
  if (String(name).includes('.')) return [`${String(name).replace(/@+$/, '')}@`];
  const own = kind ? [parentOfKind(kind)].filter(Boolean) : PARENTS.map((row) => `${row.name}@`);
  return [...own, FIRST_PARENT].map((parent) => below(name, parent));
}

/** The kinds for whoever chooses one, each with the ending of its names. */
const kindLines = (kinds, parents) => kinds.map((kind) => `${kind.padEnd(8)} ${KIND_BLURB[kind]}${parents[kind] ? ` (name.${parents[kind]})` : ''}`);
/** What stands behind the question for a name. */
const becomes = (parent) => (parent ? `lowercase, no spaces: becomes <name>.${parent}` : 'lowercase, no spaces');

module.exports = { becomes, kindLines, maybeNames, nameNow, parentsNow };
