'use strict';
/**
 * Says that a sovagent takes sealed hires, and holds the keys that orders are sealed for.
 *
 * The sovagent's signed key binding says it: `hires-v2` among what it takes, and with it whether a server of Junction41 reads what
 * comes to the sovagent (`sovguard-j41`), one of its own (`sovguard-own`), or none (`sovguard-off`). It is the same binding that access contracts use, so there is one
 * list of keys and one timer for both. One epoch says one thing: when what the sovagent takes changes, a new epoch begins.
 *
 * The mark on the chain comes first (mark.js). Without it, whoever holds the key back at Junction41 makes a buyer order in the open,
 * and nobody can tell. So until it is there no key for sealed hires is given to Junction41, and nothing is announced.
 *
 * Two dispatchers with one identity would take each other's binding away. So a binding that is still good and whose key isn't
 * here is left alone, until a person says that the other dispatcher is gone (`j41-dispatcher sealed take-over`).
 */
const crypto = require('node:crypto');
const { CAPS, currentIntake, intakeKeypair, publishIntake, REFRESH_MS, retireEpochs } = require('../access-contract-intake');
const { computeKeyId } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { HireError, codeOf, sentenceOf } = require('./errors');
const { verifyIdentitySig } = require('../access-contract-keycheck');
const { networkOf } = require('../key-names');
const { markFor } = require('./mark');
const { MARK } = require('./published');

/** Where this is false nothing is announced, and no key is made for it. */
const SEALED_HIRES_ANNOUNCED = true;
/** Are they on here? Never on mainnet. */
const areOn = ({ isMainnet, isBuilt = SEALED_HIRES_ANNOUNCED }) => isBuilt && !isMainnet;

const HOUR = 3600;
/** An order may be sealed for a key as long as its binding is good (7 days), and is taken for a day after that. */
const KEY_KEPT_S = 8 * 24 * HOUR + HOUR;
const BINDING = /^J41-KEY-V2\|intake\|j41-seal-v2\|(i\w+)\|-\|(\d{1,10})\|[0-9a-f]{86}\|([0-9a-f]{64})\|([a-z0-9,-]+)\|(\d{1,12})\|(\d{1,12})$/;
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hex = (b) => Buffer.from(b).toString('hex');

/** `sovguard`: whose, 'off', 'own' or 'j41'. Another word is refused: it would be said to buyers as "nobody". */
function capsFor({ takesHires, sovguard }) {
  if (!takesHires) return CAPS;
  if (!SOVGUARDS.includes(sovguard)) throw new HireError('HIRE_VALUE', { field: 'sovguard' });
  return [CAPS, MARK, `sovguard-${sovguard}`].join(',');
}
const SOVGUARDS = ['off', 'own', 'j41'];

/**
 * @param {object} o
 * @param {{id: string, iAddress: string}} o.me
 * @param {object} o.store - createIntakeStore: the sovagent's intake keys
 * @param {() => object} o.client
 * @param {{signdata: Function}} o.signer - signs only bindings of this sovagent (sign-broker.js)
 * @param {object} o.published - published.js
 * @param {() => ({code: string}|null)} o.canKeep - why no sealed hire can be kept here
 * @param {(o: {last: string|null, isListed: boolean}) => {kind: string}} o.choice - whose SovGuard this sovagent has (sovguard-choice.js). Throws where that can't be
 *   said, or where it can't work: then no sealed hire is announced
 * @param {() => boolean} [o.isEntered] - whether that one is entered here, and not only what the listing gives
 * @param {object} o.saidBefore - sovguard-said.js
 * @param {() => boolean} [o.needsContracts] - whether access contracts need the binding too
 * @param {(is: boolean) => void} [o.noteAnnounced]
 */
function createAnnouncer({ me, store, client, signer, published, canKeep, choice, isEntered = () => false, saidBefore, needsContracts = () => false, noteAnnounced = () => {}, log = console.log, now = Date.now, isOn = SEALED_HIRES_ANNOUNCED }) {
  const pairs = new Map(); // epoch -> its keys: making them takes a while
  let sent = null; // { epoch, at } of the key that is at Junction41, as far as this run knows
  let state = { isAnnounced: false, code: null };
  let told = null;
  let failed = null; // the code of the last try, where it didn't get to its end
  let isListed = null; // does the listing ask for Junction41's? Null: not read yet
  let hasWork = false; // is work listed, where alone that is read?
  const tell = (what, line) => { if (told !== what) { told = what; log(`[Sealed hire] ${me.id} ${line.replaceAll('<sovagent>', me.id)}`); } };
  const seconds = () => Math.floor(now() / 1000);
  const { said } = saidBefore;

  async function pairOf(epoch) {
    if (!pairs.has(epoch)) {
      const pair = await intakeKeypair({ store, seller: me.iAddress, epoch });
      pair.pub.keyId ??= computeKeyId(pair.pub.verusAddress, pair.pub.ek);
      pairs.set(epoch, pair);
    }
    return pairs.get(epoch);
  }

  /** The binding that Junction41 has for this sovagent, or null. `isOurs`: its key is here. */
  async function atJunction41() {
    let served = null;
    try { served = await client().getKeyBinding(me.iAddress); } catch (e) {
      if (e?.statusCode !== 404) throw e;
    }
    const m = BINDING.exec(served?.binding ?? '');
    if (!m || m[1] !== me.iAddress) return null;
    let isOurs = false;
    for (const { epoch } of store.epochs()) isOurs ||= sha256((await pairOf(epoch)).pub.ek) === m[3];
    return { served, epoch: Number(m[2]), caps: m[4], isGood: Number(m[5]) > seconds(), at: Number(m[6]), isOurs };
  }

  /**
   * Did this key arrive with these words, from an earlier run or with an answer that got lost? Then it isn't sent again before its time. A buyer checks its
   * signatures with the keys that the identity has now, so they are checked here too: after a change of keys it goes out anew.
   */
  async function hasArrived(there, { epoch, caps }) {
    if (!there?.isOurs || there.epoch !== epoch || there.caps !== caps || seconds() - there.at >= REFRESH_MS / 1000) return false;
    const identity = await published.identity().catch(() => null);
    if (!identity) return false;
    const { binding, bindingSig, fresh, freshSig } = there.served;
    const state = { primaryaddresses: identity.primaryaddresses, minimumsignatures: identity.minimumsignatures, revoked: (Number(identity.flags) & 0x8000) !== 0 };
    return [[binding, bindingSig], [fresh, freshSig]].every(([text, sig]) => verifyIdentitySig(state, text, sig, 'signdata', { signerIAddress: me.iAddress, network: networkOf(identity) }));
  }

  async function wanted() {
    const isNeeded = needsContracts();
    const no = (code) => ({ caps: isNeeded ? CAPS : null, code });
    if (!isOn) return no('OFF');
    const trouble = canKeep();
    if (trouble) return no(trouble.code);
    if (!await published.sells()) return no('NOTHING_FOR_SALE');
    isListed = await published.sovguard() === 'j41';
    hasWork = await published.sellsWork();
    let mine = null;
    try { mine = choice({ last: said(), isListed }); } catch (e) {
      if (!(e instanceof HireError)) throw e;
      return no(codeOf(e));
    }
    const mark = markFor({ identity: await published.identity() });
    if (mark.why || mark.additions) return no(mark.why ?? 'MARK_WAITS');
    return { caps: capsFor({ takesHires: true, sovguard: mine.kind }), code: null, kind: mine.kind, isEntered: isEntered() };
  }

  /** The key with these words goes to Junction41 when it is due. False: another dispatcher's is there. */
  async function bring(caps, { isTakeover, isSaid }) {
    const latest = store.epochs().at(-1);
    const isSame = latest && (latest.caps ?? CAPS) === caps;
    const t = seconds();
    if (!isSame || sent?.epoch !== latest.epoch || isTakeover || t - sent.at >= REFRESH_MS / 1000) {
      const there = await atJunction41();
      const other = there?.isOurs ? null : there;
      if (other?.isGood && !isTakeover) {
        state = { isAnnounced: false, code: 'HIRE_ELSEWHERE' };
        tell('HIRE_ELSEWHERE', 'has a key at Junction41 that another dispatcher made. It is left as it is, so sealed hires go there. Is that dispatcher gone for good? '
          + `Then run: j41-dispatcher sealed take-over ${me.id}`);
        noteAnnounced(false);
        return false;
      }
      const intake = await currentIntake({ store, seller: me.iAddress, now: t, caps, after: other?.epoch ?? 0, log });
      store.markKey(intake.epoch, hex((await pairOf(intake.epoch)).pub.keyId));
      const isThere = !isTakeover && await hasArrived(there, intake);
      if (!isThere) await publishIntake({ client: client(), signer, seller: me.iAddress, intake, now: t, log });
      sent = { epoch: intake.epoch, at: isThere ? there.at : t };
      store.markPublished(sent.epoch, sent.at);
      if (isSaid) saidBefore.note({ said: said() }); // the older keys are erased one day
      const epochs = store.epochs();
      for (const epoch of retireEpochs({ store, currentEpoch: intake.epoch, log, isPending: (e) => {
        const next = epochs.find((x) => x.epoch > e);
        return next?.publishedAt === undefined || t - next.publishedAt < KEY_KEPT_S;
      } })) pairs.delete(epoch);
    }
    return true;
  }

  /** What is published and what isn't, brought up to date. Throws when Junction41 or the chain doesn't answer, or the two don't say the same: `hasFailed` then says that it is to be tried again. */
  async function publish({ isTakeover = false } = {}) {
    let is;
    try { is = await wanted(); } catch (e) {
      // Contracts don't wait for what is about hires: their key goes out with the words that it had last.
      if (needsContracts()) await bring(store.epochs().at(-1)?.caps ?? CAPS, { isTakeover, isSaid: false });
      throw e;
    }
    const { caps, code } = is;
    if (code && code !== 'OFF') {
      tell(code, code === 'NOTHING_FOR_SALE' ? 'has no listing that is on and is hired sealed, so it takes no sealed hires.' : `${code === 'MARK_WAITS' ? 'takes no sealed hires yet.' : 'doesn\'t announce sealed hires.'} ${sentenceOf({ code })}`);
    }
    state = { isAnnounced: false, code };
    if (!caps) { if (isOn) noteAnnounced(code === 'MARK_WAITS'); return state; }
    const before = said();
    if (!await bring(caps, { isTakeover, isSaid: !code })) return state;
    state = { isAnnounced: !code, code };
    if (code) { if (isOn) noteAnnounced(code === 'MARK_WAITS'); return state; }
    // What is said anew and nobody entered comes from the listing. Where the same is said on, a choice that is gone meanwhile stays noted. One that
    // was taken back while the key was on its way isn't noted again.
    if (is.isEntered ? isEntered() : is.kind !== before) saidBefore.noteEntered(is.isEntered);
    noteAnnounced(true);
    tell(`announced ${caps}`, `takes sealed hires. ${{ j41: 'Junction41\'s SovGuard reads what buyers send it. Not wanted: j41-dispatcher sovguard off', own: 'Your own SovGuard reads what buyers send it', off: 'No SovGuard reads what buyers send it' }[said()]}.`);
    return state;
  }

  let running = Promise.resolve();
  return {
    /** One at a time: contracts and hires share the keys, and each may ask for this. */
    tick(o) {
      const is = running.then(() => publish(o)).then((now) => { failed = null; return now; }, (e) => { failed = codeOf(e); throw e; });
      running = is.catch(() => {});
      return is;
    },
    /** Where nothing else is known yet, the code says why the last try failed. */
    state: () => (failed && !state.isAnnounced && state.code === null ? { isAnnounced: false, code: failed } : state),
    /** The last try didn't get to its end: what is published may not be what it should be. */
    hasFailed: () => failed !== null,
    /** What the signed binding says about SovGuard: a new order has to say the same. */
    sovguard: () => (said() === 'j41' ? 'j41' : null),
    /** Whose it says: 'off', 'own', 'j41', or null before the first. */
    said,
    /** Does the listing say something else about SovGuard than the key? The key counts. False while the listing wasn't read, where no work is listed, and for one's own: no listing says that. */
    isListingOther: () => state.isAnnounced && isListed !== null && hasWork && said() !== 'own' && isListed !== (said() === 'j41'),
    /** Whose SovGuard this sovagent has now. Throws where it can't take a hire for that reason. */
    choice: () => choice({ last: said(), isListed: isListed ?? said() === 'j41' }),
    /** What is entered isn't what the key says, or not any more what kept this sovagent from taking hires. */
    isStale() {
      if (!isOn || !(state.isAnnounced || /^SOVGUARD_/.test(state.code ?? ''))) return false;
      let now = null;
      try { now = this.choice().kind; } catch (e) { now = codeOf(e); }
      return now !== (state.isAnnounced ? said() : state.code);
    },
    /** All keys that orders may be sealed for, the newest first. */
    async keys() {
      const all = [];
      for (const { epoch } of store.epochs().reverse()) all.push(await pairOf(epoch));
      return all;
    },
    /** The ids of these and of the ones that were erased. */
    async keyIds() {
      for (const { epoch, keyId } of store.epochs()) if (!keyId) store.markKey(epoch, hex((await pairOf(epoch)).pub.keyId));
      return store.keyIds();
    },
  };
}

module.exports = { BINDING, SEALED_HIRES_ANNOUNCED, areOn, capsFor, createAnnouncer, KEY_KEPT_S };
