'use strict';
/**
 * Says that a sovagent takes sealed hires, and holds the keys that orders are sealed for.
 *
 * The sovagent's signed key binding says it: `hires-v2` among what it takes, and with it whether a server of Junction41 reads what
 * comes to the sovagent (`sovguard-j41` or `sovguard-off`). It is the same binding that access contracts use, so there is one
 * list of keys and one timer for both. One epoch says one thing: when what the sovagent takes changes, a new epoch begins.
 *
 * Two dispatchers with one identity would take each other's binding away. So a binding that is still good and whose key isn't
 * here is left alone, until a person says that the other dispatcher is gone (`j41-dispatcher sealed take-over`).
 */
const crypto = require('node:crypto');
const { CAPS, currentIntake, intakeKeypair, publishIntake, REFRESH_MS, retireEpochs } = require('../access-contract-intake');
const { computeKeyId } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { sentenceOf } = require('./errors');
const { MARK } = require('./published');

/** Off until the worker gets a sealed hire's text, files and answers through the dispatcher (task 4c). Nothing is announced, and no key is made for it. */
const SEALED_HIRES_ANNOUNCED = false;

const HOUR = 3600;
/** An order may be sealed for a key as long as its binding is good (7 days), and is taken for a day after that. */
const KEY_KEPT_S = 8 * 24 * HOUR + HOUR;
const BINDING = /^J41-KEY-V2\|intake\|j41-seal-v2\|(i\w+)\|-\|(\d{1,10})\|[0-9a-f]{86}\|([0-9a-f]{64})\|([a-z0-9,-]+)\|(\d{1,12})\|\d{1,12}$/;
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hex = (b) => Buffer.from(b).toString('hex');

const capsFor = ({ takesHires, sovguard }) => [CAPS, ...(takesHires ? [MARK, sovguard === 'j41' ? 'sovguard-j41' : 'sovguard-off'] : [])].join(',');

/**
 * @param {object} o
 * @param {{id: string, iAddress: string}} o.me
 * @param {object} o.store - createIntakeStore: the sovagent's intake keys
 * @param {() => object} o.client
 * @param {{signdata: Function}} o.signer - signs only bindings of this sovagent (sign-broker.js)
 * @param {object} o.published - published.js
 * @param {() => ({code: string}|null)} o.canKeep - why no sealed hire can be kept here
 * @param {() => boolean} [o.needsContracts] - whether access contracts need the binding too
 * @param {(is: boolean) => void} [o.noteAnnounced]
 * @param {() => Promise<string>} [o.writeMark] - puts the mark on the identity; gives one word for what became of it
 */
function createAnnouncer({ me, store, client, signer, published, canKeep, needsContracts = () => false, noteAnnounced = () => {}, writeMark = async () => 'there', log = console.log, now = Date.now, isOn = SEALED_HIRES_ANNOUNCED }) {
  const pairs = new Map(); // epoch -> its keys: making them takes a while
  let publishedAt = null; // by this run
  let state = { isAnnounced: false, code: null };
  let told = null;
  const tell = (what, line) => { if (told !== what) { told = what; log(`[Sealed hire] ${me.id} ${line}`); } };
  const seconds = () => Math.floor(now() / 1000);

  async function pairOf(epoch) {
    if (!pairs.has(epoch)) {
      const pair = await intakeKeypair({ store, seller: me.iAddress, epoch });
      pair.pub.keyId ??= computeKeyId(pair.pub.verusAddress, pair.pub.ek);
      pairs.set(epoch, pair);
    }
    return pairs.get(epoch);
  }

  /** The binding that Junction41 has for this sovagent, if it is good and its key isn't here. */
  async function foreign() {
    let served = null;
    try { served = await client().getKeyBinding(me.iAddress); } catch (e) {
      if (e?.statusCode !== 404) throw e;
    }
    const m = BINDING.exec(served?.binding ?? '');
    if (!m || m[1] !== me.iAddress) return null;
    for (const { epoch } of store.epochs()) if (sha256((await pairOf(epoch)).pub.ek) === m[3]) return null;
    return { epoch: Number(m[2]), isGood: Number(m[5]) > seconds() };
  }

  async function wanted() {
    const isNeeded = needsContracts();
    const no = (code) => ({ caps: isNeeded ? CAPS : null, code });
    if (!isOn) return no('OFF');
    const trouble = canKeep();
    if (trouble) return no(trouble.code);
    if (!await published.sellsWork()) return no('NOTHING_FOR_SALE');
    return { caps: capsFor({ takesHires: true, sovguard: await published.sovguard() }), code: null };
  }

  /** What is published and what isn't, brought up to date. Throws when Junction41 or the chain doesn't answer: the timer comes again. */
  async function publish({ isTakeover = false } = {}) {
    const { caps, code } = await wanted();
    if (code && code !== 'OFF') {
      tell(code, code === 'NOTHING_FOR_SALE' ? 'has no listing for its work that is on, so it takes no sealed hires.' : `doesn't announce sealed hires. ${sentenceOf({ code })}`);
    }
    state = { isAnnounced: false, code };
    if (!caps) { if (isOn) noteAnnounced(false); return state; }
    const latest = store.epochs().at(-1);
    const isSame = latest && (latest.caps ?? CAPS) === caps;
    const t = seconds();
    if (!isSame || publishedAt === null || isTakeover || t - publishedAt >= REFRESH_MS / 1000) {
      const other = await foreign();
      if (other?.isGood && !isTakeover) {
        state = { isAnnounced: false, code: 'HIRE_ELSEWHERE' };
        tell('HIRE_ELSEWHERE', 'has a key at Junction41 that another dispatcher made. It is left as it is, so sealed hires go there. Is that dispatcher gone for good? '
          + `Then run: j41-dispatcher sealed take-over ${me.id}`);
        noteAnnounced(false);
        return state;
      }
      const intake = await currentIntake({ store, seller: me.iAddress, now: t, caps, after: other?.epoch ?? 0, log });
      store.markKey(intake.epoch, hex((await pairOf(intake.epoch)).pub.keyId));
      await publishIntake({ client: client(), signer, seller: me.iAddress, intake, now: t, log });
      store.markPublished(intake.epoch, t);
      publishedAt = t;
      const epochs = store.epochs();
      for (const epoch of retireEpochs({ store, currentEpoch: intake.epoch, log, isPending: (e) => {
        const next = epochs.find((x) => x.epoch > e);
        return next?.publishedAt === undefined || t - next.publishedAt < KEY_KEPT_S;
      } })) pairs.delete(epoch);
    }
    state = { isAnnounced: !code, code };
    if (code) { if (isOn) noteAnnounced(false); return state; }
    noteAnnounced(true);
    tell('announced', `takes sealed hires${caps.includes('sovguard-j41') ? '. Junction41\'s SovGuard reads what buyers send it' : ''}.`);
    const mark = await writeMark();
    if (mark === 'KEY_NAMES_OLD') log(`[Sealed hire] ${me.id} can't carry the mark for sealed hires on the chain: its keys still have the old names. Run: j41-dispatcher keys move ${me.id}`);
    return state;
  }

  let running = Promise.resolve();
  return {
    /** One at a time: contracts and hires share the keys, and each may ask for this. */
    tick(o) {
      const is = running.then(() => publish(o));
      running = is.catch(() => {});
      return is;
    },
    state: () => state,
    /** What the signed binding says about SovGuard: a new order has to say the same. */
    sovguard: () => ((store.epochs().at(-1)?.caps ?? '').split(',').includes('sovguard-j41') ? 'j41' : null),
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

module.exports = { SEALED_HIRES_ANNOUNCED, capsFor, createAnnouncer, KEY_KEPT_S };
