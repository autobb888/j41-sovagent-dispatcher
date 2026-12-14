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
 */
function createContractRuntime({
  iAddress, address, wif, network, agentDir, keystore, client, chainvue = {}, txCheck = null,
  now = () => Math.floor(Date.now() / 1000), log = () => {}, setIntervalFn = setInterval, clearIntervalFn = clearInterval,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, upstreamConfig = () => null, upstream = null,
}) {
  const intakeStore = createIntakeStore(agentDir, { keystore });
  const store = createContractStore(agentDir, { keystore, setIntervalFn, clearIntervalFn });
  const j41 = j41Source(client);
  const keyChecker = createKeyChecker({
    j41, chainvue: chainvueSource(chainvue), client, state: createKeyCheckState(agentDir), network, now,
  });
  const engine = createSellerEngine({
    seller: iAddress, network, client, intakeStore, store, keyChecker, txCheck, now, log,
    signer: createContractSigner({ wif, network, seller: iAddress }),
    listing: (listingId) => sellerListing({ client, iAddress, payAddresses: [iAddress, address], listingId }),
    random: crypto.randomBytes,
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
        .then((n) => { if (n.answered || n.failed) log(`contracts: reconcile answered ${n.answered}, synced ${n.synced}, failed ${n.failed}`); })
        .catch((e) => log(`contracts: reconcile failed: ${String((e && e.message) || e).slice(0, 200)}`))
        .finally(() => { reconciling = null; });
    }
    return reconciling;
  };

  store.start();
  const serving = createServeEngine({ seller: iAddress, store, client, upstreamConfig, upstream, log });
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
    /** Task 8: a sealed call, after the route has checked the relay's HMAC. The engine keeps its own clock (ms). */
    serve: (nonce, body, res) => serving.serve(nonce, body, res),
    stop() {
      timer.stop();
      clearIntervalFn(every);
      store.stop();
    },
  };
}

module.exports = { createContractRuntime, sellsByContract, sellerListing, RETIRE_AFTER_SECONDS };
