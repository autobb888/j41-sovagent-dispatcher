'use strict';
/**
 * The models that this program sells the calls of, as the sealed hires of models see them (model-way.js): can somebody call them now, and the file of each hire that the door
 * goes by (../proxy-handler.js, ../session-allowance.js).
 */
const { assertDispatcherHealth, hostsEqual, mintBuyerProxyBase } = require('../buyer-proxy-url');
const { closeSession, readSession, setSealed } = require('../session-allowance');
const { getHealth } = require('../upstream-health');

/** So long a look at the own address counts. */
const LOOK_MS = 5 * 60_000;
const LOOK_FOR_MS = 8_000;

/**
 * @param {object} o
 * @param {(agentId: string) => {endpointUrl?: string, publicUrl?: string}|null} o.doorOf - what the door has of this sovagent (proxyContext in cli.js), or null
 * @param {(agentId: string) => {healthy: boolean}|undefined} [o.health] - of the model behind it, by the last look
 * @param {(url: string, o: object) => Promise<object>} [o.fetch]
 */
function createModels({ doorOf, health = getHealth, fetch = globalThis.fetch, now = Date.now }) {
  const looks = new Map(); // address → { at, isDead, running }

  /** Is it sure that nobody gets here by this address? Not where this computer can't reach its own address from inside: others may. */
  async function isDead(address) {
    let status = 0;
    try {
      await assertDispatcherHealth(new URL(address).origin, async (url) => {
        const res = await fetch(url, { signal: AbortSignal.timeout(LOOK_FOR_MS), redirect: 'manual' }).catch((e) => { if (e?.cause?.code === 'ENOTFOUND') status = 1; throw e; });
        status = res.status;
        return res;
      });
      return false;
    } catch { return status !== 0; }
  }
  function lookAt(address) {
    const its = looks.get(address);
    if (its?.running || (its && now() - its.at < LOOK_MS)) return its.running;
    const running = isDead(address).then((is) => { looks.set(address, { at: now(), isDead: is }); });
    looks.set(address, { ...its, running });
    return running;
  }

  /** By what is known now: a code, or null. */
  function known(agentId) {
    const door = doorOf(agentId);
    if (!door?.endpointUrl) return 'MODEL_NOT_SET';
    let address = null;
    try { address = mintBuyerProxyBase(door.publicUrl); } catch { return 'MODEL_NO_ADDRESS'; }
    if (hostsEqual(address, door.endpointUrl)) return 'MODEL_NO_ADDRESS';
    if (looks.get(address)?.isDead) return 'MODEL_ADDRESS_DEAD';
    return health(agentId)?.healthy === false ? 'MODEL_AWAY' : null;
  }

  return {
    known,
    /** The same, after a look at the address where the last one is a while ago. */
    async trouble({ id }) {
      const door = doorOf(id);
      if (door?.endpointUrl && known(id) !== 'MODEL_NO_ADDRESS') await lookAt(mintBuyerProxyBase(door.publicUrl));
      return known(id);
    },
    open: setSealed,
    close: closeSession,
    used: (agentId, jobId) => readSession(agentId, jobId)?.used ?? null,
  };
}

module.exports = { createModels };
