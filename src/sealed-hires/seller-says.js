'use strict';
/**
 * Does this seller take sealed hires, and with which key? Asked before every order, because Junction41 could say that they don't,
 * and get a hire that it can read.
 *
 * A seller says it in two places: with the mark on their identity, which the Verus node of [chain] and Junction41 both show, and
 * with their signed key binding, which Junction41 keeps. Whoever has said it once in a way that proves it is remembered in
 * sealed-sellers.json. If one of these says yes, the seller is only ever hired sealed: with a key that checks, or not at all. "They
 * don't take them" counts only when every source that was asked says so. A source that doesn't answer has said nothing.
 */
const fs = require('node:fs');
const path = require('node:path');
const { READS_HIRE, READS_JOB_4, READS_ORDERS } = require('@junction41/sovagent-sdk/dist/hires/order.js');
const { ifThere, makeFolder, ownTmp, replace } = require('../disk-files');
const { holdFile } = require('../file-lock');
const { contentIn } = require('../offers');
const { HireError, codeOf } = require('./errors');
const { isObject } = require('./folder');
const { TAKEN, kindOf } = require('./kinds');
const { createPublished, MARK } = require('./published');

const FILE = 'sealed-sellers.json';
const SOON_MS = 60_000;
/** A binding that only ran out, or is ahead of this computer's clock, was signed by the seller all the same. */
const RAN_OUT = new Set(['expired', 'stale', 'clock']);
const SOVGUARD = { 'sovguard-off': 'off', 'sovguard-own': 'own', 'sovguard-j41': 'j41' };
/** What a key check refuses, as a buyer has to hear it. */
const REFUSED = {
  expired: 'SELLER_KEY_OLD', stale: 'SELLER_KEY_OLD', clock: 'CLOCK_WRONG', bad_signature: 'SELLER_KEY_WRONG', epoch_rollback: 'SELLER_KEY_WRONG', revoked: 'SELLER_REVOKED',
};

/** The sellers that are known to take sealed hires, and the newest key of each, for all sovagents of this computer. */
function createKnownSellers({ dir }) {
  const file = path.join(dir, FILE);
  function read() {
    const text = ifThere(() => fs.readFileSync(file, 'utf8'));
    if (text === null) return {};
    let doc = null;
    try { doc = JSON.parse(text); } catch { /* below */ }
    if (doc?.v !== 1 || !isObject(doc.sellers)) throw new HireError('SEALED_SELLERS_DAMAGED');
    return doc.sellers;
  }
  const epochOf = (seller) => { const e = read()[seller]?.epoch; return Number.isSafeInteger(e) ? e : 0; };
  return {
    has: (seller) => Object.hasOwn(read(), seller),
    floor: epochOf,
    async note(seller, epoch = 0) {
      if (Object.hasOwn(read(), seller) && epochOf(seller) >= epoch) return;
      makeFolder(dir);
      const letGo = await holdFile(`${file}.lock`, { timeoutMs: 5000, staleMs: 2000 });
      if (!letGo) throw new HireError('HIRE_BUSY');
      try {
        const sellers = read();
        sellers[seller] = { at: sellers[seller]?.at ?? new Date().toISOString(), epoch: Math.max(epochOf(seller), epoch) };
        replace(file, JSON.stringify({ v: 1, sellers }), { tmp: ownTmp(file) });
      } finally { letGo(); }
    },
  };
}

/** The identity as Junction41 has it now, the newest entry of its history, and the offers that count by all of it. */
async function shownIdentity(client, seller) {
  const history = (await client.getIdentityHistory({ identity: seller, heightStart: 0 }))?.data?.history;
  const updates = (Array.isArray(history) ? history : []).filter((e) => Number.isInteger(e?.height) && e.identity).sort((a, b) => a.height - b.height);
  return { data: { identity: updates.at(-1)?.identity ?? null, content: contentIn(updates) } };
}

/** published.js speaks to a sovagent about its own listing. */
const FOR_BUYER = { HIRE_LISTING_UNREAD: 'SELLER_UNREAD', HIRE_LISTING_UNSURE: 'SELLER_UNSURE' };
async function forBuyer(call) {
  try { return await call(); } catch (e) {
    throw FOR_BUYER[e?.code] ? new HireError(FOR_BUYER[e.code], { why: e.why, laterMs: e.laterMs }) : e;
  }
}

/**
 * @param {object} o
 * @param {'verus'|'verustest'} o.network
 * @param {() => object} o.node - the chain source of the config
 * @param {() => object} o.client - Junction41's, signed in as the buyer
 * @param {object} o.known - createKnownSellers
 * @param {(state: object) => object} o.checkerFor - createKeyChecker with these notes about the sellers
 */
function createSellerSays({ network, node, client, known, checkerFor, now = Date.now }) {
  /**
   * { isSealed: false } when every source says that this seller takes no sealed hires, else { isSealed: true, key, … }. Throws a
   * HireError when that can't be said, or when they take them and no good key is there. `kind`: what is hired from them (kinds.js).
   */
  return async function ask(seller, { kind = 'work' } = {}) {
    const isKnown = known.has(seller);
    const published = createPublished({ me: { iAddress: seller }, network, node, now, takes: [...new Set([...TAKEN, kind])], client: () => ({ getIdentityRaw: () => shownIdentity(client(), seller) }) });
    const marks = await forBuyer(() => published.marks());
    let is;
    const checker = checkerFor({ floor: known.floor, raiseFloor() {}, markV2() {} }); // a new one: it remembers an answer for an hour
    try { is = await checker.checkSellerIntake(seller); } catch (e) { throw new HireError('SELLER_UNREAD', { why: codeOf(e), laterMs: SOON_MS }); }
    const takesHires = is.caps?.includes(MARK) ?? false;
    const saysNo = is.reason === 'no_binding' || (Boolean(is.caps) && !takesHires && (is.ok || RAN_OUT.has(is.reason)));
    if (saysNo && !isKnown && !marks.some(Boolean)) return { isSealed: false };
    // Only what somebody has proven is kept: Junction41 alone could make a seller unhirable here for good.
    if (marks[0] || (is.ok && takesHires)) await known.note(seller, is.ok && takesHires ? is.epoch : 0);
    if (saysNo) throw new HireError('SELLER_KEY_HIDDEN', { laterMs: SOON_MS });
    if (!is.ok) throw new HireError(REFUSED[is.reason] ?? 'SELLER_UNREAD', { why: REFUSED[is.reason] ? undefined : is.reason.toUpperCase(), laterMs: SOON_MS });
    const sovguards = is.caps.filter((c) => c.startsWith('sovguard-'));
    if (sovguards.length !== 1 || !Object.hasOwn(SOVGUARD, sovguards[0])) throw new HireError('SELLER_KEY_WRONG');
    const guard = kind !== 'work' && SOVGUARD[sovguards[0]] === 'j41' ? 'off' : SOVGUARD[sovguards[0]]; // it reads nothing in such a hire
    async function reads(word) {
      try {
        const said = (await client().getAgent(seller)).reads;
        return Array.isArray(said) && said.includes(word);
      } catch { return false; }
    }
    const sovguard = guard === 'j41' ? 'j41' : null;
    return {
      isSealed: true,
      key: is.pub,
      keysSince: is.keysSince,
      sovguard,
      /** Whose they have: 'off', 'own' or 'j41'. In the order there is no word for one of their own. */
      guard,
      /** Their listing on the chain says something else about SovGuard than their key. The key counts. No listing can say that they have their own. */
      isSovguardOther: kind === 'work' && guard !== 'own' && await published.sovguard().catch(() => sovguard) !== sovguard,
      /** The listing with that name or offer with that id, as both sources have it (published.js). One of another kind isn't it. */
      async listing(name) {
        const found = await forBuyer(() => published.listing(name));
        if (!found) throw new HireError(kind === 'work' ? 'SELLER_LISTING' : 'SELLER_LISTING_KIND');
        if (kindOf(found.entry) !== kind) throw new HireError(kind === 'work' ? 'SELLER_LISTING_NOT_WORK' : 'SELLER_LISTING_KIND');
        return found;
      },
      /**
       * Does their program read an order that says what its terms are made of (`J41-JOB|v:3`)? Only Junction41 knows, and where it doesn't
       * say so the answer is no: then they get the order of before. A wrong yes or no ends in a refusal, never in a hire on other terms.
       */
      readsForm: () => reads(READS_HIRE),
      /** The same for the award of a bounty (`J41-JOB|v:4`). There is no other order for one, so with a no they can't be hired for it. */
      readsAward: () => reads(READS_JOB_4),
      /** And for a sealed order of another kind than work. There is no other order for one either. */
      readsKind: async () => kind === 'work' || reads(READS_ORDERS[kind]),
    };
  };
}

module.exports = { createSellerSays, createKnownSellers, shownIdentity };
