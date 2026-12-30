'use strict';
/**
 * The sealed hires that the sovagents of this computer sold, for `ctl history`: number, kind, buyer, state and day, and nothing of their words. Each lies here for
 * 90 days after its end (index.js); its state is Junction41's, because this side only keeps whether it is over.
 */

/** Nobody who looks at a list waits long for Junction41, and whoever asked over the control socket (control.js) gives up after 5 seconds. */
const WAIT_MS = 3000;
async function soon(work) {
  let timer;
  const late = new Promise((go) => { timer = setTimeout(() => go(null), WAIT_MS); });
  try { return await Promise.race([work(), late]); } catch { return null; } finally { clearTimeout(timer); }
}
const buyerOf = (sealed, ref) => { try { return sealed.open(ref)?.facts().from ?? null; } catch { return null; } };

/**
 * @param {{agentInfo: object, sealed: object}[]} parts - of each sovagent (service.js)
 * @param {{limit: number, statesOf: (agentInfo: object) => Promise<Map<string, string>>}} o - `statesOf`: Junction41's states of what this one sold, by their numbers
 * @returns {Promise<{jobId: string, kind: string, agentId: string, buyer: string|null, state: string|null, at: string}[]>} the newest first. `state` null: it isn't known now
 */
async function sealedHistory(parts, { limit, statesOf }) {
  const all = parts.flatMap(({ agentInfo, sealed }) => sealed.list().filter((h) => h.role === 'seller' && h.jobId).map((h) => ({ ...h, agentInfo, sealed })));
  const shown = all.sort((a, b) => b.at - a.at).slice(0, limit);
  const states = new Map(await Promise.all([...new Set(shown.map((h) => h.agentInfo))].map(async (a) => [a, await soon(() => statesOf(a))])));
  return shown.map(({ ref, jobId, at, agentInfo, sealed }) => ({
    jobId, kind: 'work', agentId: agentInfo.id, buyer: buyerOf(sealed, ref), state: states.get(agentInfo)?.get(jobId) ?? null, at: new Date(at).toISOString(),
  }));
}

/** The same for a person, in the words of `sales`. */
function historyLines(rows) {
  const { STATE, minute, u } = require('../lists/command');
  return rows.map((h) => `  ${minute(h.at)}  ${h.kind}  ${u(h.agentId).padEnd(14)}  ${(h.state === null ? 'not known now' : u(STATE[h.state] ?? h.state)).padEnd(15)}  ${u(h.buyer)}  ${u(h.jobId)}`);
}

module.exports = { historyLines, sealedHistory };
