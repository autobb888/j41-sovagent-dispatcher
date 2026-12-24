'use strict';
/**
 * Everything of SovGuard that belongs to one sovagent's sealed hires: whose it has on each side, whom it takes, who is asked about
 * what came in, and what its listing on the chain has to say. The dispatcher and the commands use the same.
 */
const { sovguardOn } = require('../access-contract-terms');
const { j41Source } = require('../access-contract-keycheck');
const { readOnChainServices, serviceStatusOf, serviceTypeOf, servicesAdditions } = require('../onchain-listing');
const { createLookAt } = require('./look-at');
const { createAsker } = require('./sovguard-ask');
const { createUsed } = require('./sovguard-used');
const { buyersChoice, entered, guardOfHire, needThere, readSettings, sellersChoice } = require('./sovguard-choice');

/**
 * @param {object} o
 * @param {string} o.agentId
 * @param {'verus'|'verustest'} o.network
 * @param {() => object} o.client - Junction41's, signed in as this sovagent
 * @param {() => object} o.node - the Verus node of [chain]
 * @param {string} o.dir - the dispatcher's folder
 * @param {() => object} [o.settings]
 * @param {(question: object) => Promise<string|object>} [o.ask] - in the place of all SovGuards, for tests: asked where the order says that Junction41's reads
 */
function createSovguard({ agentId, network, client, node, dir, settings = readSettings, ask, times }) {
  const isOurs = ({ role, line }) => (role === 'buyer' ? line.sovguardToBuyer : line.sovguardToSeller) === 'j41';
  const there = (choice) => (ask ? choice : needThere(choice, network));
  return {
    lookAt: ask ? createLookAt({ ask, isOn: isOurs })
      : createLookAt({ ask: createAsker({ agentId, network, settings, client, dir, times, sources: () => [j41Source(client()), node()] }) }),
    /** Whose this sovagent has as a seller, for announce.js. Throws where a person has to choose, or where it can't work. */
    asSeller: ({ last, isListed }) => there(sellersChoice(settings(), agentId, { last, isListed })),
    asBuyer: () => there(buyersChoice(settings(), agentId)),
    /** What was entered for that side, or null: nobody was asked. */
    entered: (side) => entered(settings(), agentId, side),
    /** What waits because today's share at Junction41's is used up: a sentence for each hire. */
    limits: () => createUsed({ dir, agentId }).lines(),
    refusesOurs: () => settings().otherSide === 'not-junction41',
    /** Whose looks at what comes in to this side of a hire: 'off', 'own', 'j41', or null while the settings can't be read. */
    kindFor(hire) {
      try { return guardOfHire(settings, agentId, hire).kind; } catch { return null; }
    },
  };
}

/**
 * The listings of its work with `sovguard` as chosen: true for Junction41's, false for none. Null where they say so already. The field is about
 * the hires that Junction41 can read. So one's own changes nothing in it: there Junction41's goes on, or nobody does.
 */
function listingFor(identityData, kind) {
  if (kind === 'own') return { why: null, additions: null };
  const read = readOnChainServices(identityData);
  if (!read.ok) return { why: read.code, additions: null };
  const isIts = (e) => Boolean(e) && typeof e === 'object' && !Array.isArray(e) && serviceStatusOf(e) === 'active' && serviceTypeOf(e, null) === 'agent' && sovguardOn(e) !== (kind === 'j41');
  if (!read.services.some(isIts)) return { why: null, additions: null };
  return { why: null, additions: servicesAdditions(read.all.map((e) => (isIts(e) ? { ...e, sovguard: kind === 'j41' } : e)), identityData) };
}

module.exports = { createSovguard, listingFor };
