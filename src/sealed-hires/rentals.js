'use strict';
/**
 * The rented computers of this program (../rental-worker.js), as the sealed hires of computers see them (computer-way.js). When one is paid for, how it is reached and when its
 * time is over: all of that is the rentals' own business, for every hire alike.
 */
const { PASSWORD_ONLY, assertProviderCanSsh, assertTakesBuyersKey } = require('../rental-job');
const { assertRentalHostPublic } = require('../ssh-host');
const { HireError } = require('./errors');

const codeIn = (e) => e?.code ?? /^[A-Z][A-Z0-9_]{2,59}\b/.exec(e?.message ?? '')?.[0];

/**
 * @param {object} o
 * @param {object} o.state - of the program
 * @param {() => object} o.settings - config.toml, as it is now
 * @param {(agentInfo: object) => object} o.clientOf - Junction41's client, signed in as this sovagent
 * @param {(agentInfo: object) => object} [o.agentCfgOf] - its agent-config.json
 * @param {(agentInfo: object, job: object, e: Error) => Promise<{skipped: string}|null>} [o.refused] - a start that waits for something that may come, or null: it failed
 * @param {object} [o.edge] - for tests: how the relay is reached
 */
function createRentals({ state, settings, clientOf, agentCfgOf = () => ({}), refused = async () => null, edge = {} }) {
  const rentals = require('../rental-worker');

  /** Where the computers of this sovagent come from. Throws where buyers couldn't reach one, or couldn't come in with a key. */
  function sourceOf(agentInfo, cfg) {
    const its = rentals.resolveRentalProvider(cfg, agentInfo.id);
    assertProviderCanSsh(its.provider);
    assertTakesBuyersKey(its.provider);
    if (!state.outboundSshV1) assertRentalHostPublic(agentInfo.id, cfg);
    const trouble = its.provider.trouble?.();
    if (trouble) throw trouble;
    return its;
  }

  /** How many computers this sovagent could give now. Throws where one is missing for more than a moment. */
  async function count(agentInfo) {
    const cfg = settings();
    const { provider, providerName } = sourceOf(agentInfo, cfg);
    const controller = await rentals.ensureComputeController(state, cfg);
    if (controller.getLeases().some((l) => l.providerName === providerName && l.state !== 'released' && !provider.capabilities.isElastic)) return 0;
    let left = Number(cfg.compute.max_usd_per_hour) - controller.committedUsdPerHour();
    return (await provider.discover({ interruptible: false })).filter(({ usdPerHour }) => { left -= Number(usdPerHour) || 0; return left >= 0; }).length;
  }

  return {
    /** Why this sovagent could give nobody a computer now, whether one is free or not: a code, or null. */
    trouble(agentInfo) {
      try { sourceOf(agentInfo, settings()); return null; } catch (e) { return codeIn(e) ?? 'COMPUTER_UNREADY'; }
    },
    async free(agentInfo) {
      try { return await count(agentInfo); } catch (e) { throw new HireError('HIRE_COMPUTER_UNREADY', { why: codeIn(e), laterMs: 60_000, ...(codeIn(e) === 'RENTAL_PASSWORD_ONLY' && { sentence: PASSWORD_ONLY }) }); }
    },

    /** Its time is what the listing says for one payment. What is paid for on top of it the hire adds itself, so what Junction41 has added up counts for nothing here. */
    async start(agentInfo, { leaseHours, ...job }, { renterKey, periodMin, price }) {
      const cfg = settings();
      try {
        await rentals.startRentalJob({
          state, job, agentInfo, ...rentals.resolveRentalProvider(cfg, agentInfo.id), controller: await rentals.ensureComputeController(state, cfg), client: clientOf(agentInfo), renterKey,
          jobTimeoutMin: periodMin, periodPrice: price, signMessage: (text) => agentInfo.key.signMessage(text), outboundSshV1: Boolean(state.outboundSshV1),
          ackPostpayVastRisk: Boolean(agentCfgOf(agentInfo).rentalAckPostpayVastRisk), now: Date.now(), ...edge,
        });
      } catch (e) {
        const is = await refused(agentInfo, job, e);
        if (!is) throw e;
        return is;
      }
      return null;
    },
    isRunning: (jobId) => state.active.has(jobId),
    access: (jobId) => rentals.accessOf(state, jobId),
    isAccessNew: (jobId) => Boolean(state.active.get(jobId)?.isAccessNew),
    told(jobId) { const active = state.active.get(jobId); if (active) active.isAccessNew = false; },
    extend: (jobId, { id, amount }) => rentals.isRentalExtensionApplied({ state, jobId, extensionId: id }) || rentals.applyRentalExtension({ state, jobId, extensionId: id, amount }).extended,
    /** May the buyer have more time for this? It is the lease that says so. No: it buys no whole period, or the computer's time is over. */
    mayExtend(jobId, amount) {
      const lease = rentals.findRentalLease(rentals.resolveComputeController(state), state.active.get(jobId), jobId);
      if (!lease || lease.state === 'pending') return 'later'; // it is being started
      return rentals.decideRentalExtension({ lease, amount }).approve ? 'yes' : 'no';
    },
    stop: (jobId) => rentals.stopRentalJob(state, jobId),
  };
}

module.exports = { codeIn, createRentals };
