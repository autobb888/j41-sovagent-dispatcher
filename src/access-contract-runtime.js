'use strict';
/**
 * Stage 1C Task 6: one seller agent's contract runtime, as the running dispatcher starts it for an agent whose
 * identity lists a service with contract terms. It assembles the intake keys (Task 4), the key checks (Task 5), the
 * contract store and the seller engine (Task 6), publishes the intake binding at start and every 3 days, and retires
 * an old intake epoch once its successor is 2 hours old (a buyer's cached binding passes for 1 hour, a request lives
 * 15 minutes). Every contract.* webhook goes to onContractEvent.
 */

const { createServeEngine } = require('./access-contract-serve');
const crypto = require('crypto');
const { createIntakeStore, currentIntake, publishIntake, retireEpochs, startIntakeTimer } = require('./access-contract-intake');
const { createContractStore } = require('./access-contract-store');
const { createKeyCheckState, createKeyChecker, j41Source, chainvueSource } = require('./access-contract-keycheck');
const { createContractSigner, createIntakeSigner } = require('./sign-broker');
const { createSellerEngine, LIVE } = require('./access-contract-seller');
const { createNodeLag } = require('./contract-tx-check');
const { hasMoved } = require('./key-names');
const { readOnChainServices, findOne, serviceTypeOf } = require('./onchain-listing');
const { TERMS_KIND, sovguardOn } = require('./access-contract-terms');
const { parseContractTerms, termsHash } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
const { createDataHandler, agentDatasets, sellsDataByContract, unservableReason } = require('./contract-data-handler');

const RETIRE_AFTER_SECONDS = 2 * 3600;
const RECONCILE_MS = 5 * 60_000;
/** A payment this dispatcher's node has not seen yet is looked up again after these waits; then at each reconcile. */
const RECHECK_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
/** W3 (M3): a call on a contract that is not active here reads it from Junction41 again, at most this often (seconds). */
const CALL_READ_S = 5;
/** A sold contract that is over: refused, never paid, or the request was answered "full". */
const OVER = new Set(['refused', 'expired_unpaid', 'full']);

const identityOf = (raw) => (raw && raw.data) || raw;

/** True when the identity's services list one with contract terms. */
function sellsByContract(identityData) {
  const read = readOnChainServices(identityData);
  return Boolean(read.ok && read.present && read.all.some((e) => e && typeof e === 'object' && e.contractTerms !== undefined));
}

/** Wiring fix wave (7): true when the store holds a contract this agent sold that is not over or not settled yet. */
function holdsOpenSold(store) {
  return store.list().some((r) => r.role === 'seller' && !r.settled && !OVER.has(r.state));
}

/** The one entry of that name on this identity, or null. */
function entryOn(identityData, name) {
  const read = readOnChainServices(identityData);
  const found = read.ok && read.present ? findOne(read.all, name) : { ok: false };
  return found.ok && found.index >= 0 ? read.all[found.index] : null;
}

/**
 * The seller's own view of a listing: Junction41 names it (listingId → name), the seller's identity on chain gives
 * its terms and SovGuard switch (the chain wins). Null when the listing is not on chain with terms that parse.
 *
 * What is accepted is signed, so Junction41 alone doesn't say what is on that identity: it could show a listing of before, with a lower price. `source`: the
 * chain source of the config. If it has another one, or doesn't answer, there is only `fail`, and the request is looked at again later.
 */
async function sellerListing({ client, iAddress, payAddresses, listingId, source = null }) {
  const svc = await client.getService(listingId);
  const name = svc && typeof svc.name === 'string' ? svc.name : null;
  if (!name) return null;
  const entry = entryOn(identityOf(await client.getIdentityRaw(iAddress)), name);
  if ((source?.describe?.().state ?? 'not_configured') !== 'not_configured') {
    let ours;
    try {
      const is = await source.getIdentityNow(iAddress);
      if (!is?.identity) return { fail: 'listing_unchecked' };
      ours = entryOn({ identity: is.identity, content: hasMoved(is) ? await source.getContentNow(iAddress) : undefined }, name);
    } catch { return { fail: 'listing_unchecked' }; }
    if (JSON.stringify(ours) !== JSON.stringify(entry)) return { fail: 'listing_differs' };
  }
  if (!entry) return null;
  const kind = TERMS_KIND[serviceTypeOf(entry, null)];
  const terms = kind && entry.contractTerms !== undefined ? parseContractTerms(entry.contractTerms, kind) : null;
  if (!terms) return null;
  return { termsHash: termsHash(terms), terms, payAddresses: [...payAddresses], sovguard: sovguardOn(entry), sgEpoch: 0 };
}

/**
 * @param {object} o
 * @param {string} o.iAddress - the seller's i-address
 * @param {string} o.address - the R-address of the agent's key (a primary address, so a pay address)
 * @param {object} o.key - the agent's key handle (src/signer); it goes only to the constrained signers
 * @param {object} o.client - the agent's signed-in Junction41 client (getContract, acceptContract, putKeyBinding, …)
 * @param {{getIdentityAt?: Function}} o.chainvue - chainvue, when configured (unconfigured: every key check fails closed)
 * @param {object} [o.scanGate] - 2B Task 3: the dispatcher's one dataset scan gate (the door's); none, no data contract
 *   is served (its queries are refused 503, never read through a second gate)
 * @param {object} [o.gate] - the dispatcher's contract gate (contract-gate.js): calls are counted in and out of it, and
 *   content is refused once it is closed
 * @param {object} [o.countCache] - 2B Task 3 fix round 1 (M1): the dispatcher's count cache, shared with the door
 */
function createContractRuntime({
  iAddress, address, key, agentDir, keystore, client, chainvue = {}, txCheck = null,
  now = () => Math.floor(Date.now() / 1000), log = () => {}, setIntervalFn = setInterval, clearIntervalFn = clearInterval,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, upstreamConfig = () => null, upstream = null,
  // 1D Task 5: the agent's one contract context (createContractContexts), shared with its buyer engine. Without it the
  // runtime makes its own, as before.
  context = null,
  // 1F Task 8: the dispatcher's bus (contract.disputed, contract.dispute_resolved for the seller's owner).
  emit = () => {},
  scanGate = null, countCache = null, gate = null,
  // Where this sovagent takes sealed hires, those publish the keys for both (sealed-hires/announce.js): one binding, one timer.
  intake: shared = null, whyNotNow = () => null,
}) {
  const { network } = key;
  const intakeStore = createIntakeStore(agentDir, { keystore });
  const store = context ? context.store : createContractStore(agentDir, { keystore, setIntervalFn, clearIntervalFn });
  const j41 = j41Source(client);
  const keyChecker = context ? context.keyChecker : createKeyChecker({
    j41, chainvue: chainvueSource(chainvue), client, state: createKeyCheckState(agentDir), network, now,
  });
  // 2B Task 3: the agent's datasets (its published catalog and agent-config.json), for accept and for queries.
  const datasets = agentDatasets(agentDir);
  const nodeLag = createNodeLag({ source: chainvue, j41, now });
  const engine = createSellerEngine({
    seller: iAddress, network, client, intakeStore, store, keyChecker, txCheck, nodeLag, now, log,
    signer: createContractSigner({ key, seller: iAddress }),
    listing: (listingId) => sellerListing({ client, iAddress, payAddresses: [iAddress, address], listingId, source: chainvue }),
    localDataset: (id) => datasets.local(id), payAddresses: [iAddress, address],
    random: crypto.randomBytes, emit,
    // 2B final fix wave (I1, I2): a dataset retired, dropped or over the cap is refused at accept and ends its contracts.
    unservable: (id) => unservableReason(datasets.resolve(id)), whyNotNow,
    onUncredited: recheckLater, tellAfterS: RECHECK_MS.reduce((a, b) => a + b, 0) / 1000,
  });
  // A stop: no more accepts and no more timers; what the stores hold is written by stop(), later.
  let quiet = false;
  const rechecks = new Map(); // contract id → {n, timer}
  function recheckLater(id) {
    const w = rechecks.get(id) || { n: 0, timer: null };
    if (quiet || w.timer || w.n >= RECHECK_MS.length) return;
    rechecks.set(id, w);
    w.timer = setTimeoutFn(() => {
      w.timer = null;
      engine.onContractEvent('contract.recheck', id).catch((e) => log(`contracts: payment recheck failed: ${String((e && e.message) || e).slice(0, 200)}`));
    }, RECHECK_MS[w.n]);
    if (w.timer && typeof w.timer.unref === 'function') w.timer.unref();
    w.n += 1;
  }
  const readAt = new Map(); // contract id → when a call last had it read again
  /** M3: the buyer's call came in before Junction41's news of the contract (or the news was missed): read it now. */
  function readAgain(rec) {
    if (quiet || !LIVE.includes(rec.state) || now() - (readAt.get(rec.id) ?? -Infinity) < CALL_READ_S) return; // one that is over stays so
    readAt.set(rec.id, now());
    engine.onContractEvent('contract.recheck', rec.id)
      .then(() => { const r = store.get(rec.nonce); if (r && r.state === 'active') readAt.delete(rec.id); })
      .catch((e) => log(`contracts: reading contract ${rec.id} again failed: ${String((e && e.message) || e).slice(0, 200)}`));
  }
  const intakeSigner = createIntakeSigner({ key, seller: iAddress, getHeight: () => j41.getHeight() });

  async function tick() {
    if (shared) { await shared.tick(); return; }
    const t = now();
    const intake = await currentIntake({ store: intakeStore, seller: iAddress, now: t, log });
    await publishIntake({ client, signer: intakeSigner, seller: iAddress, intake, now: t, log });
    intakeStore.markPublished(intake.epoch, t);
    const epochs = intakeStore.epochs();
    retireEpochs({
      store: intakeStore, currentEpoch: intake.epoch, log,
      isPending: (e) => {
        const next = epochs.find((x) => x.epoch === e + 1);
        // Review 9: from the successor's first publish; until then no buyer can know it.
        return !next || next.publishedAt === undefined || t - next.publishedAt < RETIRE_AFTER_SECONDS;
      },
    });
  }

  // Review 7: missed webhooks are recovered by reading Junction41 again, at start and every 5 minutes.
  let reconciling = null;
  const reconcile = () => {
    if (!reconciling) {
      reconciling = engine.reconcile()
        .then((n) => { if (n.answered || n.failed || n.ended) log(`contracts: reconcile answered ${n.answered}, synced ${n.synced}, ended ${n.ended || 0}, failed ${n.failed}`); })
        .catch((e) => log(`contracts: reconcile failed: ${String((e && e.message) || e).slice(0, 200)}`))
        .finally(() => { reconciling = null; });
    }
    return reconciling;
  };

  store.start();
  // 2B final fix wave (I2): a query that finds its dataset unservable ends the contract at once (once: endSold).
  const onUnservable = (rec, why) => {
    if (!rec || typeof rec.nonce !== 'string') return;
    engine.endSold(rec.nonce, why).catch((e) => log(`contracts: the seller end failed: ${String((e && e.message) || e).slice(0, 200)}`));
  };
  const data = scanGate ? createDataHandler({ datasets: (id) => datasets.resolve(id), scanGate, countCache, onUnservable }) : null;
  const serving = createServeEngine({ seller: iAddress, store, client, upstreamConfig, upstream, data, log, gate, crediting: (n) => engine.crediting(n), onNotActive: readAgain });
  const timer = startIntakeTimer({ tick, log, setIntervalFn, clearIntervalFn, setTimeoutFn, clearTimeoutFn });
  const first = timer.first.then(reconcile);
  const every = setIntervalFn(reconcile, RECONCILE_MS);
  if (every && typeof every.unref === 'function') every.unref();
  function quiesce() {
    quiet = true;
    timer.stop();
    clearIntervalFn(every);
    for (const w of rechecks.values()) if (w.timer) clearTimeoutFn(w.timer);
  }
  return {
    intakeStore,
    store,
    nodeLag,
    first,
    async onContractEvent(type, id) {
      // Answered by the next start's reconcile, which lists the requests still waiting.
      if (quiet && type === 'contract.requested') return { ok: false, reason: 'stopping' };
      const w = rechecks.get(id);
      if (w && !w.timer) rechecks.delete(id); // news of the contract: its payments are looked up at the short waits again
      return engine.onContractEvent(type, id);
    },
    reconcile,
    /** Wiring fix wave (3): the first half of a stop. Calls in progress go on; the contract gate refuses new ones. */
    quiesce,
    /** 1F: the open disputes, and the owner's answer to one. */
    disputes: () => engine.disputes(),
    answerDispute: (id, answer) => engine.answerDispute(id, answer),
    /** 2B final fix wave (I2): the owner's end of a contract this agent sold. */
    endSold: (id) => engine.endSoldById(id),
    /** Task 8: a sealed call, after the route has checked the relay's HMAC. The engine keeps its own clock (ms). */
    serve: (nonce, body, res) => serving.serve(nonce, body, res),
    stop() {
      quiesce();
      // A shared store is stopped by its context's owner; a flush is always safe.
      if (context) store.flush(); else store.stop();
    },
  };
}

/**
 * 1D Task 5: one contract context per agent — its contract store and its key checker — made once and handed to both
 * its seller runtime and its buyer engine. Two stores over one directory would overwrite each other's records, and two
 * key-check states would each think the other's epoch floors were unseen.
 */
function createContractContexts({ agentDir, keystore, network, client, chainvue = () => ({}) }) {
  const made = new Map();
  return {
    for(agentId) {
      if (made.has(agentId)) return made.get(agentId);
      const dir = agentDir(agentId);
      const c = client(agentId);
      const store = createContractStore(dir, { keystore });
      store.start();
      const keyChecker = createKeyChecker({
        j41: j41Source(c), chainvue: chainvueSource(chainvue(agentId) || {}), client: c, state: createKeyCheckState(dir), network,
      });
      const cx = { agentId, store, keyChecker };
      made.set(agentId, cx);
      return cx;
    },
    /** The agent's context if it is open here, or null: never opens one. */
    peek(agentId) {
      return made.get(agentId) || null;
    },
    /** Who holds a contract here: [{agentId, role}], at most its buyer and its seller. */
    holders(nonce) {
      const out = [];
      for (const cx of made.values()) if (cx.store.has(nonce)) out.push({ agentId: cx.agentId, role: cx.store.get(nonce).role });
      return out;
    },
    stop() {
      for (const cx of made.values()) cx.store.stop();
    },
  };
}

module.exports = { createContractRuntime, createContractContexts, holdsOpenSold, sellsByContract, sellsDataByContract, sellerListing, RETIRE_AFTER_SECONDS };
