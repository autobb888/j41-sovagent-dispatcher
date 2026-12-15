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
const { createSellerEngine } = require('./access-contract-seller');
const { readOnChainServices, findOne, serviceTypeOf } = require('./onchain-listing');
const { TERMS_KIND, sovguardOn } = require('./access-contract-terms');
const { parseContractTerms, termsHash } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
const { createDataHandler, agentDatasets, sellsDataByContract, unservableReason } = require('./contract-data-handler');

const RETIRE_AFTER_SECONDS = 2 * 3600;
const RECONCILE_MS = 5 * 60_000;

const identityOf = (raw) => (raw && raw.data) || raw;

/** True when the identity's services list one with contract terms. */
function sellsByContract(identityData) {
  const read = readOnChainServices(identityData);
  return Boolean(read.ok && read.present && read.all.some((e) => e && typeof e === 'object' && e.contractTerms !== undefined));
}

/**
 * The seller's own view of a listing: Junction41 names it (listingId → name), the seller's identity on chain gives
 * its terms and SovGuard switch (the chain wins). Null when the listing is not on chain with terms that parse.
 */
async function sellerListing({ client, iAddress, payAddresses, listingId }) {
  const svc = await client.getService(listingId);
  const name = svc && typeof svc.name === 'string' ? svc.name : null;
  if (!name) return null;
  const read = readOnChainServices(identityOf(await client.getIdentityRaw(iAddress)));
  if (!read.ok || !read.present) return null;
  const found = findOne(read.all, name);
  if (!found.ok || found.index < 0) return null;
  const entry = read.all[found.index];
  const kind = TERMS_KIND[serviceTypeOf(entry, null)];
  const terms = kind && entry.contractTerms !== undefined ? parseContractTerms(entry.contractTerms, kind) : null;
  if (!terms) return null;
  return { termsHash: termsHash(terms), terms, payAddresses: [...payAddresses], sovguard: sovguardOn(entry), sgEpoch: 0 };
}

/**
 * @param {object} o
 * @param {string} o.iAddress - the seller's i-address
 * @param {string} o.address - the R-address of the agent's key (a primary address, so a pay address)
 * @param {string} o.wif - the agent's key; it goes only to the constrained signers
 * @param {object} o.client - the agent's signed-in Junction41 client (getContract, acceptContract, putKeyBinding, …)
 * @param {{getIdentityAt?: Function}} o.chainvue - chainvue, when configured (unconfigured: every key check fails closed)
 * @param {object} [o.scanGate] - 2B Task 3: the dispatcher's one dataset scan gate (the door's); none, no data contract
 *   is served (its queries are refused 503, never read through a second gate)
 * @param {object} [o.docCache] - 2B Task 3: the door's parsed-document cache, shared
 * @param {object} [o.countCache] - 2B Task 3 fix round 1 (M1): the dispatcher's count cache, shared with the door
 */
function createContractRuntime({
  iAddress, address, wif, network, agentDir, keystore, client, chainvue = {}, txCheck = null,
  now = () => Math.floor(Date.now() / 1000), log = () => {}, setIntervalFn = setInterval, clearIntervalFn = clearInterval,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, upstreamConfig = () => null, upstream = null,
  // 1D Task 5: the agent's one contract context (createContractContexts), shared with its buyer engine. Without it the
  // runtime makes its own, as before.
  context = null,
  // 1F Task 8: the dispatcher's bus (contract.disputed, contract.dispute_resolved for the seller's owner).
  emit = () => {},
  scanGate = null, docCache = null, countCache = null,
}) {
  const intakeStore = createIntakeStore(agentDir, { keystore });
  const store = context ? context.store : createContractStore(agentDir, { keystore, setIntervalFn, clearIntervalFn });
  const j41 = j41Source(client);
  const keyChecker = context ? context.keyChecker : createKeyChecker({
    j41, chainvue: chainvueSource(chainvue), client, state: createKeyCheckState(agentDir), network, now,
  });
  // 2B Task 3: the agent's datasets (its published catalog and agent-config.json), for accept and for queries.
  const datasets = agentDatasets(agentDir);
  const engine = createSellerEngine({
    seller: iAddress, network, client, intakeStore, store, keyChecker, txCheck, now, log,
    signer: createContractSigner({ wif, network, seller: iAddress }),
    listing: (listingId) => sellerListing({ client, iAddress, payAddresses: [iAddress, address], listingId }),
    localDataset: (id) => datasets.local(id), payAddresses: [iAddress, address],
    random: crypto.randomBytes, emit,
    // 2B final fix wave (I1, I2): a dataset retired, dropped or over the cap is refused at accept and ends its contracts.
    unservable: (id) => unservableReason(datasets.resolve(id)),
  });
  const intakeSigner = createIntakeSigner({ wif, network, seller: iAddress, getHeight: () => j41.getHeight() });

  async function tick() {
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
  const data = scanGate ? createDataHandler({ datasets: (id) => datasets.resolve(id), scanGate, docCache, countCache, onUnservable }) : null;
  const serving = createServeEngine({ seller: iAddress, store, client, upstreamConfig, upstream, data, log });
  const timer = startIntakeTimer({ tick, log, setIntervalFn, clearIntervalFn, setTimeoutFn, clearTimeoutFn });
  const first = timer.first.then(reconcile);
  const every = setIntervalFn(reconcile, RECONCILE_MS);
  if (every && typeof every.unref === 'function') every.unref();
  return {
    intakeStore,
    store,
    first,
    onContractEvent: (type, id) => engine.onContractEvent(type, id),
    reconcile,
    /** 1F: the open disputes, and the owner's answer to one. */
    disputes: () => engine.disputes(),
    answerDispute: (id, answer) => engine.answerDispute(id, answer),
    /** 2B final fix wave (I2): the owner's end of a contract this agent sold. */
    endSold: (id) => engine.endSoldById(id),
    /** Task 8: a sealed call, after the route has checked the relay's HMAC. The engine keeps its own clock (ms). */
    serve: (nonce, body, res) => serving.serve(nonce, body, res),
    stop() {
      timer.stop();
      clearIntervalFn(every);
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
    stop() {
      for (const cx of made.values()) cx.store.stop();
    },
  };
}

module.exports = { createContractRuntime, createContractContexts, sellsByContract, sellsDataByContract, sellerListing, RETIRE_AFTER_SECONDS };
