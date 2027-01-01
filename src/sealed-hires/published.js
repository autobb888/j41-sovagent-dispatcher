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
const { inspectChainSalesStatus } = require('../buyer-allowlist');
const { HireError } = require('./errors');
const { TAKEN, isHiredSealed } = require('./kinds');

const KEPT_MS = 60_000;
/**
 * Junction41 gives only some such answers a minute, and many sovagents may ask from behind one address. So what it showed holds as long as the node shows what it showed
 * then, for this long. Where the two don't say the same it is asked again, but not more often than this.
 */
const SHOWN_KEPT_MS = 10 * 60_000;
const SHOWN_AGAIN_MS = 15_000;
/** A listing that was changed just now is asked about once more, but not with every order. */
const AGAIN_MS = 5000;
const MARK = 'hires-v2';

/** Junction41's SovGuard only reads in hires of work, so only a listing of work can ask for it. */
const isOfWork = isHiredSealed(['work']);
/** What a list of services says of SovGuard: 'yes', 'no', or 'none' where nothing that is hired sealed is on. One that says yes is enough. */
function says(services) {
  const its = services.filter(isHiredSealed());
  return its.some((s) => isOfWork(s) && sovguardOn(s)) ? 'yes' : its.length ? 'no' : 'none';
}

/**
 * @param {object} o
 * @param {{iAddress: string, address?: string, owner?: string|null}} o.me - `address`: of the key that this dispatcher holds. `owner`: of a sovagent of this
 *   dispatcher, for whom it is run here by their agreement, null for one's own. Left out for the sovagent of somebody else
 * @param {'verus'|'verustest'} o.network
 * @param {() => object} o.node - the chain source of the config
 * @param {() => object} o.client - Junction41's, signed in as this sovagent
 * @param {string[]} [o.takes] - the kinds of hire whose listings count (kinds.js)
 * @param {(types: string[], client: object) => Promise<(type: string) => boolean>} [o.kindsThere] - what Junction41 takes sealed (kinds.js): for one's own listings, where a kind counts
 *   only once it does. Left out: it isn't asked
 * @param {(entry: object) => boolean} [o.isOn] - which listings count, in the place of both
 */
function createPublished({ me, network, node, client, now = Date.now, takes = TAKEN, kindsThere = null, isOn = isHiredSealed(takes) }) {
  let kept = null;
  let running = null; // the question that is under way
  let shown = null; // what Junction41 showed last: { at, answer, beside } with what the node had then. `isDoubted`: the two didn't say the same

  const holds = (is) => Boolean(is) && now() >= is.at && now() - is.at <= (is.isDoubted ? SHOWN_AGAIN_MS : SHOWN_KEPT_MS);

  async function askJunction41() {
    const is = await client().getIdentityRaw();
    return is?.data ?? is ?? {};
  }

  async function ask(isCurrent) {
    const source = node();
    const isAlone = source.describe().state === 'not_configured';
    const before = !isAlone && holds(shown) ? shown : null;
    const [ours, first] = await Promise.all([isAlone ? null : source.getIdentityNow(me.iAddress), before ? null : askJunction41()]);
    const beside = JSON.stringify(ours?.identity ?? null);
    const isSame = before?.beside === beside;
    const theirs = first ?? (isSame ? before.answer : await askJunction41());
    if (!isSame && theirs.identity && isCurrent()) shown = { at: now(), answer: theirs, beside };
    const { identity, content } = theirs;
    if (!identity || (!isAlone && !ours?.identity)) throw new HireError('HIRE_LISTING_UNREAD', { laterMs: AGAIN_MS });
    if (identity.identityaddress && identity.identityaddress !== me.iAddress) throw new HireError('HIRE_LISTING_UNSURE', { laterMs: KEPT_MS });
    const hasIt = { identity, content };
    if (isAlone) return { at: now(), ...await counted([hasIt]) };
    const isMoved = hasMoved(hasIt) || hasMoved(ours);
    return { at: now(), ...await counted([{ identity: ours.identity, content: (isMoved && await source.getContentNow(me.iAddress)) || undefined }, hasIt]) };
  }

  /** The sources, and which kinds of what they have Junction41 takes: `isThere`. */
  async function counted(sources) {
    if (!kindsThere) return { sources };
    const types = sources.flatMap((i) => { const { ok, services = [] } = readOnChainServices(i); return ok ? services.filter(isOn).map((entry) => serviceTypeOf(entry, null)) : []; });
    const isThere = await kindsThere(types, client());
    return { sources: sources.map((i) => ({ ...i, isThere })) };
  }

  /** One question for all who come while it runs. Its answer is kept, a failure isn't; after `forget` neither counts for whoever comes then. */
  function question() {
    const its = ask(() => running === its).then((is) => { if (running === its) kept = is; return is; }).finally(() => { if (running === its) running = null; });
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
    if (all.some((x) => JSON.stringify(x) !== JSON.stringify(all[0]))) {
      if (shown) shown.isDoubted = true; // one of the two is behind, and the node may show then what it shows now
      throw new HireError('HIRE_LISTING_UNSURE', { laterMs: KEPT_MS });
    }
    return all[0];
  }

  const allOf = (source) => {
    const services = readOnChainServices(source);
    if (!services.ok) throw new HireError('HIRE_LISTING_UNREAD', { why: services.code, laterMs: KEPT_MS });
    return services.services;
  };
  const servicesOf = (source) => allOf(source).filter((entry) => isOn(entry) && (source.isThere?.(serviceTypeOf(entry, null)) ?? true));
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
    /** Are its listings offers? Then Junction41 reads them from the chain alone. */
    hasMoved: async () => agreed(await read(), (i) => hasMoved(i)),
    payTo: async () => payToOf(await read()),
    /** Does a server of Junction41 read what comes to this sovagent where its work is hired? It is one answer for all its listings of work: one that asks for it is enough. */
    async sovguard() {
      return agreed(await read(), (i) => servicesOf(i).some((s) => isOfWork(s) && sovguardOn(s))) ? 'j41' : null;
    },
    /** Does it sell its work? */
    sellsWork: async () => agreed(await read(), (i) => servicesOf(i).some(isOfWork)),
    /** What its account says of who checks what comes in when it buys (account-word.js), asked anew each time. */
    accountWord: () => accountWord({ iAddress: me.iAddress, network, node: node(), client: client() }),
    /** By the node alone: is nothing on that is hired sealed? False where the node doesn't answer. For what this sovagent buys: nobody who lists nothing waits for Junction41's word on it. */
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
    /**
     * Whom it takes hires from, as the chain says it: { status, unparseable } of buyer-allowlist.js. A seller may just have changed it, so the node is asked for
     * each order. Junction41 is only where the node shows something else than before, or where there is none.
     */
    salesStatus: async () => agreed(await read(node().describe().state === 'not_configured' ? KEPT_MS : 0), ({ identity }) => inspectChainSalesStatus({ identity }, network)),
    /** Does it sell anything that is hired sealed? */
    sells: async () => agreed(await read(), (i) => servicesOf(i).length > 0),
    forget() { kept = null; running = null; shown = null; },
  };
}

/** The text of the mark under `listing.sealkeys`. */
function isMarked(identity, network) {
  const values = valuesOf(identity, 'listing.sealkeys', network) ?? [];
  return values.length > 0 && (valueText(values.at(-1)) ?? '').split(' ').includes(MARK); // a later mark can stand beside it
}

module.exports = { createPublished, isMarked, says, MARK };
