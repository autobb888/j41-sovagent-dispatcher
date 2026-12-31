'use strict';
/**
 * What this sovagent publishes on the chain now, as a sealed order is held against it: its listings, the addresses that are its
 * own, and the mark that says it takes sealed hires.
 *
 * Two sources give it: the Verus node of [chain], and Junction41 (GET /v1/me/identity/raw). Both are asked, and what counts has to
 * be the same in both. Junction41 alone could show an old listing with a lower price, to the buyer and here. Where no node is
 * set, which only mainnet allows, Junction41's answer counts, as for a hire that it can read (hire-signature.js).
 *
 * The offers of a seller who has moved to them (offers.js) stand in more than one update, so an identity alone doesn't show them. Each source
 * says which ones count (`content`). If only one of the two says that this seller has moved, they don't say the same, and nothing counts.
 */
const { listingOnChain, listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { sovguardOn } = require('../access-contract-terms');
const { payeesOf } = require('../hosting/runner');
const { hasMoved, valuesOf } = require('../key-names');
const { offerNamed } = require('../offers');
const { readOnChainServices, serviceTypeOf, valueText } = require('../onchain-listing');
const { accountWord } = require('../account-word');
const { HireError } = require('./errors');

const KEPT_MS = 60_000;
/** A listing that was changed just now is asked about once more, but not with every order. */
const AGAIN_MS = 5000;
const MARK = 'hires-v2';

const isWorkThatIsOn = (entry) => (entry.status ?? 'active') === 'active' && serviceTypeOf(entry, null) === 'agent';
/** What a list of services says of SovGuard: 'yes', 'no', or 'none' where no listing for its work is on. One that says yes is enough. */
function says(services) {
  const its = services.filter(isWorkThatIsOn);
  return its.some(sovguardOn) ? 'yes' : its.length ? 'no' : 'none';
}

/**
 * @param {object} o
 * @param {{iAddress: string, address?: string, owner?: string|null}} o.me - `address`: of the key that this dispatcher holds. `owner`: of a sovagent of this
 *   dispatcher, for whom it is run here by their agreement, null for one's own. Left out for the sovagent of somebody else
 * @param {'verus'|'verustest'} o.network
 * @param {() => object} o.node - the chain source of the config
 * @param {() => object} o.client - Junction41's, signed in as this sovagent
 * @param {(entry: object) => boolean} [o.isOn] - which listings count. Sealed hires are for work only; what else is sold is for hires that Junction41 can read
 */
function createPublished({ me, network, node, client, now = Date.now, isOn = isWorkThatIsOn }) {
  let kept = null;
  let running = null; // the question that is under way

  async function ask() {
    const source = node();
    const isAlone = source.describe().state === 'not_configured';
    const [ours, theirs] = await Promise.all([
      isAlone ? null : source.getIdentityNow(me.iAddress),
      client().getIdentityRaw(),
    ]);
    const { identity, content } = theirs?.data ?? theirs ?? {};
    if (!identity || (!isAlone && !ours?.identity)) throw new HireError('HIRE_LISTING_UNREAD', { laterMs: AGAIN_MS });
    if (identity.identityaddress && identity.identityaddress !== me.iAddress) throw new HireError('HIRE_LISTING_UNSURE', { laterMs: KEPT_MS });
    const shown = { identity, content };
    if (isAlone) return { at: now(), sources: [shown] };
    const isMoved = hasMoved(shown) || hasMoved(ours);
    return { at: now(), sources: [{ identity: ours.identity, content: (isMoved && await source.getContentNow(me.iAddress)) || undefined }, shown] };
  }

  /** One question for all who come while it runs. Its answer is kept, a failure isn't; after `forget` neither counts for whoever comes then. */
  function question() {
    const its = ask().then((is) => { if (running === its) kept = is; return is; }).finally(() => { if (running === its) running = null; });
    running = its;
    return its;
  }

  /** { identity, content } by each source, the node's first. */
  async function read(maxAgeMs = KEPT_MS) {
    if (kept && now() - kept.at <= maxAgeMs) return kept.sources;
    try { return (await (running ?? question())).sources; } catch (e) {
      if (e instanceof HireError) throw e;
      throw new HireError('HIRE_LISTING_UNREAD', { why: /^[A-Z][A-Z0-9_]{1,59}$/.test(String(e?.code)) ? e.code : undefined, laterMs: AGAIN_MS });
    }
  }

  /** The same from every source, or it doesn't count. */
  function agreed(sources, look) {
    const all = sources.map(look);
    if (all.some((x) => JSON.stringify(x) !== JSON.stringify(all[0]))) throw new HireError('HIRE_LISTING_UNSURE', { laterMs: KEPT_MS });
    return all[0];
  }

  const allOf = (source) => {
    const services = readOnChainServices(source);
    if (!services.ok) throw new HireError('HIRE_LISTING_UNREAD', { why: services.code, laterMs: KEPT_MS });
    return services.services;
  };
  const servicesOf = (source) => allOf(source).filter(isOn);
  /**
   * The addresses that count as paying it, the best one first: its own identity's, and that of its keys where one of them is enough to spend. One that
   * somebody runs for its owner: the owner's alone. None where that isn't clear, or isn't what was agreed here.
   */
  const payToOf = (sources) => agreed(sources, ({ identity }) => {
    const { primaryaddresses = [], minimumsignatures, flags = 0 } = identity;
    const { pay: [first, ...keys], runs } = payeesOf({
      state: { revoked: (Number(flags) & 0x8000) !== 0, minimumsignatures }, identity: { ...identity, primaryaddresses, identityaddress: me.iAddress },
    }, network);
    const isAgreed = me.owner === undefined || (runs || me.owner ? first === me.owner : true);
    return first && isAgreed ? [first, ...keys.sort()] : [];
  });

  /**
   * The listing with that name, or the offer with that id, if it is on; else null. `form`, `termsHash`: what an order of it says. `value`: what the
   * hash is made of, the entry as text or the offer's bytes as hex.
   */
  function listingIn(source, name) {
    if (hasMoved(source)) {
      const its = servicesOf(source).some((x) => x.offerId === name) && offerNamed(source, name);
      return its ? { form: 'offer', termsHash: its.termsHash, value: its.hex, entry: its.entry } : null;
    }
    let entry = null;
    try { entry = listingOnChain(source.identity.contentmultimap, network, name); } catch (e) {
      if (e?.code !== 'HIRE_LISTING') throw e;
    }
    const termsHash = entry && listingTermsHash(entry);
    return entry && servicesOf(source).some((x) => listingTermsHash(x) === termsHash) ? { form: 'entry', termsHash, value: JSON.stringify(entry), entry } : null;
  }

  return {
    /** { form, termsHash, value, entry, payTo } of a listing that is on, or null. `payTo` is empty where nobody can be paid. `termsHash`: the one that the order names; another one is asked about once more. */
    async listing(name, { termsHash } = {}) {
      const look = (sources) => {
        const its = agreed(sources, (i) => listingIn(i, name));
        const payTo = payToOf(sources);
        return its && { ...its, payTo };
      };
      const isFit = (found) => !termsHash || found?.termsHash === termsHash;
      let found = null;
      try { found = look(await read()); } catch (e) {
        if (e.code !== 'HIRE_LISTING_UNSURE') throw e;
      }
      return found && isFit(found) ? found : look(await read(AGAIN_MS));
    },
    /** The offer with that id, on or off, as every source has it: { value, termsHash, … }. Null where it is gone, or this seller has listings of the form before. */
    offer: async (id) => agreed(await read(), (i) => {
      const its = hasMoved(i) ? offerNamed(i, id) : null;
      return its && { value: its.hex, termsHash: its.termsHash };
    }),
    /** Does the chain have a listing with that name at all, on or off? By the newest that can be had: nothing is kept long for a no. */
    isNamed: async (name) => agreed(await read(AGAIN_MS), (i) => allOf(i).some((entry) => entry.name === name)),
    payTo: async () => payToOf(await read()),
    /** Does a server of Junction41 read what comes to this sovagent? It is one answer for all its listings: one that asks for it is enough. */
    async sovguard() {
      return agreed(await read(), (i) => servicesOf(i).some(sovguardOn)) ? 'j41' : null;
    },
    /** What its account says of who checks what comes in when it buys (account-word.js), asked anew each time. */
    accountWord: () => accountWord({ iAddress: me.iAddress, network, node: node(), client: client() }),
    /** By the node alone: is no listing of its work on? False where the node doesn't answer. For what this sovagent buys: nobody who lists nothing waits for Junction41's word on it. */
    async isUnlistedAtNode() {
      try {
        const is = await node().getIdentityNow(me.iAddress);
        if (!is?.identity) return false;
        const content = hasMoved(is) ? await node().getContentNow(me.iAddress) : undefined;
        return servicesOf({ identity: is.identity, content }).length === 0;
      } catch { return false; }
    },
    /** Whether each source shows the mark for sealed hires, the node's answer first. */
    marks: async () => (await read()).map((i) => isMarked(i.identity, network)),
    /** The identity as the node of [chain] has it, or Junction41 where there is no node. */
    identity: async () => (await read())[0].identity,
    /** Does it sell its work at all? */
    sellsWork: async () => agreed(await read(), (i) => servicesOf(i).length > 0),
    forget() { kept = null; running = null; },
  };
}

/** The text of the mark under `listing.sealkeys`. */
function isMarked(identity, network) {
  const values = valuesOf(identity, 'listing.sealkeys', network) ?? [];
  return values.length > 0 && (valueText(values.at(-1)) ?? '').split(' ').includes(MARK); // a later mark can stand beside it
}

module.exports = { createPublished, isMarked, says, MARK };
