'use strict';
/**
 * The sealed hires of all sovagents of a running dispatcher: for each its keys, its orders and its hires (seller.js), what it bought
 * (buyer.js), and one loop for the messages (loop.js). The rest of the dispatcher knows three things of it: which jobs are sealed (they never go the way of a
 * hire that Junction41 can read), what it heard of them (`heard`, `poll`), and what a person wants to see or decide.
 *
 * It runs also where sealed hires aren't announced: then no new one is taken, and one that is here goes on to its end.
 */
const { createIntakeStore } = require('../access-contract-intake');
const { j41Source } = require('../access-contract-keycheck');
const { createBountyNotes } = require('../bounty-notes');
const { guestIn } = require('../hosting/guest');
const { createIntakeSigner, createSealedHireSigner } = require('../sign-broker');
const { isBuyer } = require('../buying/role');
const { createAnnouncer, SEALED_HIRES_ANNOUNCED } = require('./announce');
const { buyerFor } = require('./buyer');
const { paidForFailed } = require('./disputes');
const { codeOf, SENTENCES } = require('./errors');
const { TAKEN, createKindsThere, kindOfJob } = require('./kinds');
const { createSealedHires } = require('./index');
const { createLoop } = require('./loop');
const { markFor, noteAnnounced } = require('./mark');
const { createOrdersBook } = require('./orders-book');
const { createPublished } = require('./published');
const { createSeller } = require('./seller');
const { sealedHistory } = require('./history');
const { readBy, standsAt, whyOver } = require('./show');
const { createSovguard, listingFor } = require('./sovguard');
const otherSide = require('./other-side');
const { createSaid } = require('./sovguard-said');
const { OVER } = require('./steps');
const { waitsForPay } = require('../hire-pay');
const { jobPaymentReady } = require('../job-payment');
const { reviewUntil } = require('../review-window');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Trouble with a hire that is paid shows in /health at once, and turns it to `degraded` when it lasts as long as this. */
const PATIENCE_MS = 10 * MINUTE;
/** So many hires are looked at beside each other. */
const AT_ONCE = 6;

const I_ADDRESS = /^i[1-9A-HJ-NP-Za-km-z]{33}$/;
/** Only a sovagent with a VerusID and a key has sealed hires, as the seller or as the buyer. */
const mayHaveSealed = (a) => I_ADDRESS.test(String(a?.iAddress)) && Boolean(a.key && a.address);

const isSealed = (job) => Boolean(job?.sealed) && typeof job.sealed === 'object';
/** In these a sovagent works, so what its buyer writes shouldn't wait for the next round. */
const IN_WORK = new Set(['in_progress', 'paused', 'rework']);
/** Requests for more, on either side. */
const ASKS = /extension|budget/;

/**
 * @param {object} o
 * @param {() => object[]} o.sovagents - { id, iAddress, address, key }, as the dispatcher has them
 * @param {(id: string) => string} o.agentDir
 * @param {object} o.keystore
 * @param {'verus'|'verustest'} o.network
 * @param {(agentInfo: object) => object} o.clientOf - Junction41's client, signed in as that sovagent
 * @param {() => object} o.chain - the Verus node of [chain]
 * @param {() => {ofBuyer: Function, signedBy: Function}} o.checks - hire-signature.js
 * @param {(agentInfo: object, job: object, line: object, kind: string) => Promise<object|null>} o.rules - today's rules for a hire of this kind (kinds.js)
 * @param {Record<string, (agentInfo: object) => Function>} [o.ways] - for each kind but work that is taken here: what is done with its hires (seller.js)
 * @param {(agentInfo: object) => boolean} o.hasRoom
 * @param {(agentInfo: object, hire: object, o: {amount: string}) => 'yes'|'later'|'no'} o.mayExtend
 * @param {(hire: object, sealed: object) => Promise<object>} o.startWork - see desk.js
 * @param {() => Promise<void>} [o.clearOld] - ends the workers that a killed dispatcher left; nothing is done for a hire before
 * @param {(agentInfo: object, o: object) => void} [o.keepPayer]
 * @param {(jobId: string, o: {who: string, amount: number}) => boolean} [o.keepSeller] - whom a sovagent ordered from (seller-address.js)
 * @param {string} [o.sellersIn] - the dispatcher's folder: what is known of sellers who take sealed hires, and of each SovGuard's keys
 * @param {(agentInfo: object, job: object, hire: {buyer: string, price: string, orderedAt: number}) => Promise<{ok: boolean, code?: string, message?: string, isQuiet?: boolean}>} [o.checkPayment] -
 *   is a new hire paid, by the Verus node? (work-payment-check.js)
 * @param {(agentInfo: object, o: {jobId: string, code: string, job: object, seller: object}) => void} [o.onFailed] - a hire was given up: its refund waits for a person
 * @param {(jobId: string) => boolean} [o.goesOnAfterFailing] - that person refused the refund, so it is tried again
 * @param {() => object} [o.settings] - [sovguard] of config.toml (sovguard-choice.js)
 * @param {(agentInfo: object) => boolean} [o.needsContracts] - it sells access by contract, which needs the same key
 * @param {(agentInfo: object) => {joinJob: Function, leaveJob: Function}|null} [o.chatOf] - its connection to Junction41's chat (agent-chat.js), where it has one
 * @param {(id: string) => object|null} [o.helpersOf] - those that a sovagent hires for its hires (src/helpers/host.js, `of`)
 * @param {() => boolean} [o.isStopping]
 */
function createSealedService({
  sovagents, agentDir, keystore, network, clientOf, chain, checks, rules, checkPayment = async () => ({ ok: true }), hasRoom, mayExtend, startWork, clearOld = async () => {}, keepPayer = () => {}, keepSeller = () => true, sellersIn = null, onFailed = () => {}, goesOnAfterFailing = () => false,
  needsContracts = () => false, chatOf = () => null, helpersOf = () => null, ways = {}, takes = TAKEN,
  isStopping = () => false, emit = () => {}, log = (line) => console.log(line), now = Date.now, isOn = SEALED_HIRES_ANNOUNCED, announcedIn, ask, settings, sovguardTimes,
}) {
  const homeless = takes.find((kind) => kind !== 'work' && !Object.hasOwn(ways, kind));
  if (homeless) throw new Error(`Nothing here does a hire of the kind ${homeless}`);
  const kindsThere = createKindsThere({ now });
  const parts = new Map(); // sovagent id -> its parts
  const faults = new Map(); // sovagent id -> why it has none
  const running = new Set();
  const newer = new Map(); // of one that is under way: what the last list said of it
  const waiting = [];
  let isStopped = false;
  let cleared = null;
  let isClearTold = false;

  function make(agentInfo) {
    const { id, iAddress, address, key } = agentInfo;
    const me = { id, iAddress, address };
    const dir = agentDir(id);
    const j41 = clientOf(agentInfo);
    const client = () => j41;
    const { signMessage: sign, attest } = createSealedHireSigner({ key, seller: iAddress });
    const checkSigned = (o) => checks().signedBy(agentInfo, o);
    const published = createPublished({ me: { ...me, get owner() { return guestIn(dir)?.owner ?? null; } }, network, node: chain, client, now, takes, kindsThere });
    const store = createIntakeStore(dir, { keystore });
    const said = createSaid({ dir, epochs: () => store.epochs() });
    const sovguard = createSovguard({ agentId: id, network, client, node: chain, dir: sellersIn ?? dir, published, said, settings, ask, times: sovguardTimes });
    const sealed = createSealedHires({ agentDir: dir, me, keystore, client, sign, checkSigned, lookAt: sovguard.lookAt, log, now });
    const announcer = createAnnouncer({
      me, client, published, store, choice: sovguard.asSeller, isEntered: () => sovguard.entered('selling') !== null, saidBefore: said, log, now, isOn, canKeep: () => sealed.canKeep({ isNew: true }), needsContracts: () => needsContracts(agentInfo),
      signer: createIntakeSigner({ key, seller: iAddress, getHeight: () => j41Source(j41).getHeight() }),
      noteAnnounced: (is) => noteAnnounced(iAddress, is, announcedIn),
    });
    const book = createOrdersBook({ agentDir: dir, now });
    const seller = createSeller({
      helpers: helpersOf(id),
      sealed, book, bounties: createBountyNotes(dir, { now }), announcer, published, client, sign, attest, checkSigned, checkBuyer: (job) => checks().ofBuyer(agentInfo, job), rules: (job, line, kind) => rules(agentInfo, job, line, kind), ways: Object.fromEntries(Object.entries(ways).map(([kind, of]) => [kind, of(agentInfo)])), checkPayment: (job, hire) => checkPayment(agentInfo, job, hire),
      hasRoom: () => !isStopping() && hasRoom(agentInfo), mayExtend: (...o) => mayExtend(agentInfo, ...o), startWork, onFailed: (o) => onFailed(agentInfo, { ...o, seller }), goesOnAfterFailing, notePayer: (o) => keepPayer(agentInfo, o), takesOrders: () => isOn && !isStopping(), refusesOurs: sovguard.refusesOurs, emit, log, now,
    });
    const buyer = buyerFor({ sealed, key, dir, network, node: chain, client, checkSigned, sellersIn: sellersIn ?? dir, noteSeller: keepSeller, sovguard, log, now });
    return { agentInfo, sealed, sign, published, announcer, book, seller, buyer, sovguard, said, known: new Set(sealed.list().map((h) => h.jobId)), followed: new Set(), isMarked: false, markAt: 0, troubles: new Set(), tried: { due: null, until: 0 } };
  }

  /**
   * A sovagent's parts, or null for one without a VerusID or a key: it can't take any hire. Also null when they can't be made, which
   * is said once: the hires that Junction41 can read go through here too, and don't stop for that.
   */
  function of(agentInfo) {
    if (!mayHaveSealed(agentInfo)) return null;
    if (parts.get(agentInfo.id)?.agentInfo === agentInfo) return parts.get(agentInfo.id);
    try { parts.set(agentInfo.id, make(agentInfo)); } catch (e) {
      const code = codeOf(e);
      if (faults.get(agentInfo.id) !== code) log(`[Sealed hire] ${agentInfo.id} ${code}: its sealed hires can't be read, so nothing is done for them. Look at the folder of this sovagent.`);
      faults.set(agentInfo.id, code);
      return null;
    }
    faults.delete(agentInfo.id);
    return parts.get(agentInfo.id);
  }
  const all = () => sovagents().map(of).filter(Boolean);
  const partsOf = (sealed) => parts.get(sealed.me.id);

  /** Two workers must not have one hire, so nothing goes on before those of an earlier run are gone. */
  async function isCleared() {
    try { await (cleared ??= clearOld()); return true; } catch (e) {
      cleared = null;
      if (!isClearTold) log(`[Sealed hire] ${codeOf(e)}: the workers that an earlier run left can't be ended, so no sealed hire goes on. It is tried again.`);
      isClearTold = true;
      return false;
    }
  }

  /** At most so many at once. One that is under way isn't begun again: what a list says of it meanwhile (it is paid) is kept and looked at once, right after. */
  function look(p, job, o = {}) {
    const key = `${p.sealed.me.id} ${job.id}`;
    p.known.add(job.id);
    if (running.has(key) && !o.isForced) { newer.set(key, job); return Promise.resolve(); }
    running.add(key);
    return (async () => {
      if (running.size > AT_ONCE) await new Promise((go) => { waiting.push(go); });
      try { if (await isCleared()) await p.seller.look(job, o); } catch (e) { log(`[HIRE] ${job.id} ${codeOf(e)}`); } finally {
        running.delete(key);
        waiting.shift()?.();
        const next = newer.get(key);
        if (newer.delete(key) && !isStopped) look(p, next);
      }
    })();
  }

  /** In the chat of each sealed hire that is worked on, and of no other: Junction41 says there at once that something new stands in it. `isAll`: these are all its open hires. */
  function follow(p, jobs, { isAll = false } = {}) {
    const chat = p && chatOf(p.agentInfo);
    if (!chat) return;
    const inWork = new Set(jobs.filter((job) => isSealed(job) && job.sellerVerusId === p.sealed.me.iAddress && IN_WORK.has(job.status)).map((job) => job.id));
    for (const id of isAll ? [...p.followed] : jobs.map((job) => job.id)) if (p.followed.has(id) && !inWork.has(id)) { p.followed.delete(id); chat.leaveJob(id); }
    for (const id of inWork) if (!p.followed.has(id)) { p.followed.add(id); chat.joinJob(id); }
  }

  const loop = createLoop({
    sovagents: () => (isStopped ? [] : all().map((p) => p.sealed)),
    handlers: (hire, sealed) => partsOf(sealed)?.[hire.role].handlers(hire) ?? null,
    listed: (sealed, jobs) => { // the open hires of both kinds: one that Junction41 can read is the poll's
      const p = partsOf(sealed);
      follow(p, jobs, { isAll: true });
      for (const job of jobs.filter(isSealed)) { look(p, job); p?.buyer.goOn(job); }
    },
    log, now,
  });

  /** What a person sees of one hire. No text, no key and no name of a file. */
  /** A computer that stopped before its time was over, as long as its hire is open and no other one runs for it: { at, ends, until, isGuest } (gone.js). Else null. */
  function goneOf(p, ref, job) {
    if (job.serviceType !== 'gpu-rental' || OVER.has(job.status)) return null;
    let kept;
    try { kept = p.sealed.open(ref)?.kept(); } catch { return null; } // its keys are lost, and its row says so. One that another dispatcher has isn't here
    const { at, ends } = kept?.computer?.gone ?? {};
    return at ? { at, ends, until: reviewUntil(job), isGuest: Boolean(guestIn(agentDir(p.agentInfo.id))) } : null;
  }
  function shown(p, { job, line, guard, isRunning, ...is }) {
    const sovguard = line && p.sovguard.readsIn({ role: 'seller', line, guard, kind: kindOfJob(job) });
    const timeOf = (s) => (s ? new Date(s * 1000).toISOString() : null);
    const why = is.stage === 'over' ? whyOver(job) : null;
    return {
      ...is, why, sealed: true, buyer: job.buyerVerusId ?? null, status: job.status ?? null, paid: jobPaymentReady(job), amount: job.amount ?? null, currency: job.currency ?? null,
      orderedAt: timeOf(line?.ts), deadline: timeOf(line?.deadline), sovguard, stands: standsAt({ ...is, why }), readBy: readBy(sovguard), gone: goneOf(p, is.ref, job),
    };
  }

  /**
   * What the listing has to say of SovGuard: the choice that a person entered, once the key says it, and once for each choice. Null: nothing.
   * One's own changes nothing in it (listingFor), and is noted all the same: the next choice is a new one.
   * A listing that was changed by hand afterwards stays as it is, and `isListingOther` says that the two differ.
   */
  function dueInListing(p) {
    let kind = null;
    try { kind = p.sovguard.entered('selling')?.kind ?? null; } catch { return null; }
    return kind && kind === p.announcer.said() && kind !== p.said.written() ? kind : null;
  }

  /** Do the offers have to say whether they take a buyer who has Junction41's (other-side.js)? True or false, or null: nothing is due. Looked at once in a run, and again when a listing changed. */
  function dueOfOtherSide(p) {
    let is = null;
    try { is = p.sovguard.refusesOurs(); } catch { return null; }
    return is === p.toldOtherSide || (!is && p.said.writtenOtherSide() !== otherSide.WORD) ? null : is;
  }

  /** What is on the chain isn't ready yet, the mark or the names of the keys: looked for every minute once it was written from here, else every three, because another program may write it. */
  function isMarkDue(p) {
    if (!['MARK_WAITS', 'KEY_NAMES_OLD'].includes(p.announcer.state().code) || p.markAt > now()) return false;
    p.markAt = now() + (p.isMarked ? 0 : 3 * 60_000);
    return true;
  }

  /** The key of the sealed hires was away when this sovagent wanted to say that it takes them, and is here again. */
  const isKeyBack = (p) => /^KEYSTORE_/.test(p.announcer.state().code ?? '') && p.sealed.canKeep({ isNew: true }) === null;

  /** What the listing says was written from here, and the chain doesn't show it yet: looked for every minute, for an hour. Until then the two don't differ by anybody's doing. */
  const isListingOnWay = (p) => p.wroteListing > now() - HOUR && (p.announcer.state().code === 'NOTHING_FOR_SALE' || p.announcer.isListingOther());

  const rows = () => [...parts.values()].flatMap((p) => p.seller.list().map((h) => shown(p, h)));

  return {
    of,
    loop,
    isOn,

    /** Is this job sealed? By its view, or by its number where only that is known. */
    isSealed(agentInfo, jobId, job = null) {
      if (isSealed(job)) return true;
      const p = of(agentInfo);
      return Boolean(p && jobId && p.known.has(jobId));
    },

    /** The sealed ones in a list of jobs. Doesn't wait for them: one may have a hundred megabytes to send. `isAll`: it is the list of all that is open. */
    poll(agentInfo, jobs, { isAll = false } = {}) {
      const p = of(agentInfo);
      if (!p || isStopped) return;
      const mine = jobs.filter(isSealed);
      p.seller.forgetOver();
      follow(p, mine);
      for (const job of [...mine, ...p.seller.lastSteps()]) look(p, job);
      if (isAll) for (const job of p.seller.missing(new Set(mine.map(({ id }) => id)))) look(p, job, { isForced: true });
      if (mine.length) loop.heard(p.sealed, mine).catch((e) => log(`[Sealed hire] ${agentInfo.id} ${codeOf(e)}`));
    },

    /** Something new stands in a sealed hire, as the chat says it. */
    wrote: (jobId) => (isStopped ? Promise.resolve() : loop.news({ jobId })),

    /** News of a job, by a webhook. False when it isn't a sealed hire: then it goes the way of every other. */
    async heard(agentInfo, event, jobId, data) {
      if (!jobId || !(data?.sealed === true || this.isSealed(agentInfo, jobId))) return false;
      const p = of(agentInfo);
      if (!p || isStopped) return true;
      if (event === 'message.new') { await loop.news({ jobId }); return true; }
      if (/^(?:workspace|jailbox)\./.test(event)) { await p.seller.noJailbox(jobId); return true; }
      try {
        const job = await p.sealed.junction41().job(jobId);
        if (!isSealed(job)) return true;
        await look(p, job, { isForced: true, isAsked: ASKS.test(event) });
        if (/end_session/.test(event)) await p.seller.askedToEnd(jobId);
        await loop.heard(p.sealed, [job]);
      } catch (e) { log(`[Sealed hire] ${jobId} ${codeOf(e)}: the next poll asks again.`); }
      return true;
    },

    /** The Verus node of this computer is ready again. */
    nodeIsBack() { for (const p of parts.values()) p.seller.nodeIsBack(); },

    /** Once a minute. A choice about SovGuard that was entered meanwhile is said in the sovagent's key at once, so is the mark that has come, and what couldn't be said before is tried again. */
    async tick() {
      await Promise.all([loop.tick(), ...all().filter((p) => p.announcer.hasFailed() || p.announcer.isStale() || isMarkDue(p) || isListingOnWay(p) || isKeyBack(p)).map((p) => this.announce(p.agentInfo))]);
    },
    /** The keys of all sovagents, brought up to date: at the start, every hour, and when a listing changed. `isListingNew`: this one's was written just now. */
    async announce(agentInfo = null, { isListingNew = false } = {}) {
      for (const p of agentInfo ? [of(agentInfo)].filter(Boolean) : all()) {
        if (isListingNew) p.wroteListing = now();
        if (agentInfo) { p.published.forget(); p.toldOtherSide = null; }
        if ((!isOn && !needsContracts(p.agentInfo)) || isBuyer(p.agentInfo)) continue; // one that only buys has nothing to announce
        try { await p.announcer.tick(); p.troubles.clear(); } catch (e) {
          const code = codeOf(e);
          if (p.troubles.has(code)) continue; // said already, and it is tried every minute
          p.troubles.add(code);
          log(`[Sealed hire] ${p.agentInfo.id} ${code}: its key for orders isn't up to date at Junction41. It is tried again every minute.${SENTENCES[code] ? ` ${SENTENCES[code].replace(/\. It is tried again$/, '')}.` : ''}`);
        }
      }
    },
    /**
     * Puts the mark on the chain where nothing else is written on that identity now (with another write it goes along, mark.js), and
     * what the listing says of SovGuard where a person chose anew: both in one write. `write(plan)`: writeIdentityUpdate with this sovagent's key.
     */
    async putMark(agentInfo, write) {
      const p = parts.get(agentInfo.id);
      if (!p) return null;
      const isTaking = p.announcer.state().isAnnounced || p.announcer.state().code === 'MARK_WAITS';
      const other = dueOfOtherSide(p);
      // A write that never got onto the chain is made once more after an hour.
      if (p.isMarked && p.announcer.state().code === 'MARK_WAITS' && p.tried.until <= now()) p.isMarked = false;
      const kind = isTaking ? dueInListing(p) : null;
      const due = `${p.isMarked || !isTaking ? '' : 'mark'} ${kind ?? ''}${other === null ? '' : ` ${other ? 'not ours' : 'any'}`}`;
      if (due === ' ' || (p.tried.due === due && p.tried.until > now())) return null;
      p.tried = { due, until: now() + HOUR };
      let why = null;
      let listing = null;
      let isOtherWritten = false;
      const { written, txid } = await write((identityData) => {
        const mark = p.isMarked || !isTaking ? { why: null, additions: null } : markFor(identityData);
        ({ why } = mark);
        listing = kind ? listingFor(identityData, kind) : null;
        if (isTaking && !mark.additions && !why) p.isMarked = true;
        const said = other === null ? listing?.additions : otherSide.inAll(identityData, other, listing?.additions);
        isOtherWritten = other !== null && said !== listing?.additions;
        const additions = { ...mark.additions, ...said };
        return { ok: true, vdxfAdditions: Object.keys(additions).length ? additions : null };
      });
      if (kind && !listing.why && (written || !listing.additions)) {
        p.said.note({ written: kind });
        p.published.forget();
        p.wroteListing = now();
      }
      if (other !== null) {
        p.said.note({ otherSide: other ? otherSide.WORD : null });
        p.toldOtherSide = other;
        if (isOtherWritten) { p.published.forget(); log(`[Sealed hire] ${agentInfo.id}: its offers say that it takes ${other ? 'no buyer whose incoming work Junction41\'s SovGuard reads' : 'every buyer, whoever checks what comes in to them'}, as you chose. It is on its way to the chain (${txid}).`); }
      }
      if (written && listing?.additions) log(`[Sealed hire] ${agentInfo.id}: its listing says ${kind === 'j41' ? 'that Junction41\'s SovGuard reads what buyers send' : 'no to Junction41\'s SovGuard'}, as you chose. It is on its way to the chain (${txid}).`);
      if (written && isTaking && !p.isMarked && !why) log(`[Sealed hire] ${agentInfo.id}: the mark that it takes sealed hires is on its way to the chain (${txid}). Once it is there, sealed hires are taken.`);
      if (written && isTaking && !why) p.isMarked = true; // once in a run, whatever the chain is read as afterwards: each one costs
      return written ? txid : null;
    },

    /** How many hires have a worker now. */
    working: () => [...parts.values()].reduce((sum, p) => sum + p.seller.workingOn().length, 0),
    /** Those hires, of all sovagents or of one. */
    workingOn: (agentId = null) => [...parts].filter(([id]) => agentId === null || id === agentId).flatMap(([, p]) => p.seller.workingOn()),
    list: rows,
    /** Computers of these sovagents that are kept for an order which nobody has paid: { jobId, agentId, job }. */
    keptUnpaid: () => [...parts.values()].flatMap((p) => p.seller.list()).filter(({ stage, job }) => stage !== 'elsewhere' && job.serviceType === 'gpu-rental' && waitsForPay(job)).map(({ jobId, agentId, job }) => ({ jobId, agentId, job })),
    /** What the buyer paid for one of these hires, and where it goes back to; null for one that isn't here (disputes.js). */
    paidFor(jobId) {
      for (const { seller } of parts.values()) {
        const is = seller.list().find((h) => h.jobId === jobId);
        if (is) return paidForFailed({ seller, job: is.job });
      }
      return null;
    },
    /** The hires that these sovagents bought, as their folders have them. */
    bought: () => [...parts.values()].flatMap((p) => p.sealed.list().filter((h) => h.role === 'buyer').map(({ jobId, at }) => ({ jobId, agentId: p.agentInfo.id, at, sealed: true }))),
    /** What they sold, for `ctl history` (history.js). */
    history: (o) => sealedHistory([...parts.values()], o),
    /** What each sovagent says about sealed hires. */
    announced: () => [...parts.values()].map((p) => ({ agentId: p.agentInfo.id, ...p.announcer.state(), sovguard: p.announcer.said(), isListingOther: p.announcer.isListingOther() && !isListingOnWay(p)})),
    /** A person says that this dispatcher takes the sealed hires of that sovagent from now on, whoever did before. */
    async takeOver(agentId) {
      const p = of(sovagents().find((a) => a.id === agentId));
      return p ? p.announcer.tick({ isTakeover: true }) : { isAnnounced: false, code: 'AGENT_NOT_FOUND' };
    },
    /** As the loop's, with what holds up a hire. Paid and held for a while: the buyer waits for something that a person has to look at. */
    health() {
      const { isDegraded, troubles } = loop.health();
      const open = rows().filter((h) => !['over', 'elsewhere', 'not_taken', 'declined', 'failed'].includes(h.stage));
      const held = open.filter((h) => h.code);
      const heldPaid = held.filter((h) => h.paid);
      return {
        isDegraded: isDegraded || heldPaid.some((h) => now() - h.since > PATIENCE_MS),
        troubles: [...troubles, ...held.filter((h) => !troubles.some((t) => t.jobId === h.jobId && t.code === h.code)).map(({ agentId, jobId, code, since }) => ({ agentId, jobId, code, no: null, count: 1, at: since }))],
        open: open.length, held: held.length, heldPaid: heldPaid.length,
      };
    },
    /** A sovagent that isn't run here any more: its workers leave, and nobody looks at its hires. They go on where it comes back. */
    async leave(agentId) {
      const p = parts.get(agentId);
      if (!p) return;
      follow(p, [], { isAll: true });
      parts.delete(agentId);
      await p.seller.stop();
    },
    /** @param {{isFinish?: boolean, onWait?: () => void}} [o] - see seller.js */
    async stop(o) {
      isStopped = true;
      for (const go of waiting.splice(0)) go();
      await Promise.all([loop.stop(), ...[...parts.values()].map((p) => p.seller.stop(o))]);
    },
  };
}

module.exports = { createSealedService, isSealed, mayHaveSealed };
