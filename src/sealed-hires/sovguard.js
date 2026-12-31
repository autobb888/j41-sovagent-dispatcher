'use strict';
/**
 * Everything of SovGuard that belongs to one sovagent's sealed hires: whose it has on each side, whom it takes, who is asked about
 * what came in, and what its listing on the chain has to say. The dispatcher and the commands use the same.
 */
const { sovguardOn } = require('../access-contract-terms');
const { whyNotKept } = require('../account-word');
const { j41Source } = require('../access-contract-keycheck');
const { readOnChainServices, serviceStatusOf, servicesAdditions } = require('../onchain-listing');
const { isHiredSealed } = require('./kinds');
const { createLookAt } = require('./look-at');
const { createAsker } = require('./sovguard-ask');
const { createUsed } = require('./sovguard-used');
const { OFF, buyersChoice, countsOn, entered, guardOfHire, needThere, oursOn, readSettings, sellersChoice } = require('./sovguard-choice');

/**
 * @param {object} o
 * @param {string} o.agentId
 * @param {'verus'|'verustest'} o.network
 * @param {() => object} o.client - Junction41's, signed in as this sovagent
 * @param {() => object} o.node - the Verus node of [chain]
 * @param {string} o.dir - the dispatcher's folder
 * @param {object} o.published - published.js: what this sovagent's own listing says
 * @param {object} o.said - sovguard-said.js, of this sovagent
 * @param {() => object} [o.settings]
 * @param {(question: object) => Promise<string|object>} [o.ask] - in the place of all SovGuards, for tests: asked where the order says that Junction41's reads
 */
function createSovguard({ agentId, network, client, node, dir, published, said, settings = readSettings, ask, times }) {
  const isOurs = ({ role, line }) => (role === 'buyer' ? line.sovguardToBuyer : line.sovguardToSeller) === 'j41';
  const there = (choice) => (ask ? choice : needThere(choice, network));
  return {
    lookAt: ask ? createLookAt({ ask, isOn: isOurs })
      : createLookAt({ ask: createAsker({ agentId, network, settings, client, dir, times, sources: () => [j41Source(client()), node()] }) }),
    /** Whose this sovagent has as a seller, for announce.js. Throws where a person has to choose, or where what they entered can't work. */
    asSeller: ({ last, isListed }) => there(sellersChoice(settings(), agentId, { last, wasEntered: said.wasEntered(), isListed: ask ? isListed : countsOn(isListed, network) })),
    /**
     * The same for the next order: { guard, why, isListedOnly }. The account says it on its VerusID, and what is entered here can be more than that, never
     * less: `why` is the code because of which nothing is ordered then (account-word.js). `isNeverRead`: this order goes without Junction41's, whatever is chosen.
     * `isListedOnly`: a listing of theirs asks for Junction41's, for what they sell, and nobody checks what they buy. That is said, and stops nothing.
     */
    async asBuyer({ isNeverRead = false } = {}) {
      const is = settings();
      const isOurs = entered(is, agentId, 'buying')?.kind === 'j41';
      const word = isOurs && !isNeverRead ? null : await published.accountWord();
      const isThere = Boolean(ask || oursOn(network));
      const chosen = there(buyersChoice(is, agentId, { last: said.bought(), isAsked: word === 'junction41' && isThere }));
      const guard = isNeverRead && chosen.kind === 'j41' ? OFF : chosen;
      const why = whyNotKept(word, guard.kind === 'j41');
      const isListedOnly = !why && word === null && guard.kind === 'off' && !entered(is, agentId, 'buying') && await published.sovguard().then((its) => its === 'j41', () => false);
      return { guard, why, isListedOnly };
    },
    /** With an order: what was entered for it, or null. If it is gone from the file one day, that is noticed. */
    noteBought: (kind) => said.noteBought(kind),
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
 * The listings that are hired sealed, with `sovguard` as chosen: true for Junction41's, false for none. Null where they say so already. The field has
 * no word for one's own, so that changes nothing in it.
 */
function listingFor(identityData, kind) {
  if (kind === 'own') return { why: null, additions: null };
  const read = readOnChainServices(identityData);
  if (!read.ok) return { why: read.code, additions: null };
  const isSealed = isHiredSealed();
  const isIts = (e) => Boolean(e) && typeof e === 'object' && !Array.isArray(e) && isSealed({ ...e, status: serviceStatusOf(e) }) && sovguardOn(e) !== (kind === 'j41');
  if (!read.services.some(isIts)) return { why: null, additions: null };
  return { why: null, additions: servicesAdditions(read.all.map((e) => (isIts(e) ? { ...e, sovguard: kind === 'j41' } : e)), identityData) };
}

module.exports = { createSovguard, listingFor };
