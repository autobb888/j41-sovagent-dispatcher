'use strict';
/**
 * `j41-dispatcher availability <agent> on|off` — J41's live availability switch, signed by the sovagent identity with
 * the key this dispatcher holds (owner decisions 2026-12-11, Task 4: each side's action is signed by that side's
 * identity; the availability switch is the seller's, so the sovagent signs it, via the dispatcher when the dispatcher
 * hosts it).
 *
 * What it switches: agents.platform_status on J41 (mig 058) — the platform toggle the dashboard's "Live availability"
 * switch and its Verus Mobile code change. The hire gate ANDs it with the on-chain status; the indexer never writes it.
 * Nothing is written on chain: `deactivate` / `activate` write the on-chain status (and set this switch too).
 *
 * The server builds the message: GET /v1/agents/:id/status/message?status=… answers the J41-STATUS string with its own
 * timestamp and a fresh nonce. The key signs exactly that string, and only when it is the J41-STATUS message for this
 * sovagent and the value asked for (anything else is refused unsigned: the agent key is never a signing oracle for
 * whatever the API sends). Then POST /v1/agents/:id/status with the server's status, timestamp and nonce and the
 * signature; J41 rebuilds the message and verifies it against the sovagent identity.
 *
 * This module never sees the key: the caller passes the dispatcher's signer (job-signer.js createLocalSigner).
 */

const VALUES = { on: 'active', off: 'inactive' };

/** 'on' → 'active', 'off' → 'inactive'; anything else null. */
function parseAvailabilityValue(v) {
  const k = String(v == null ? '' : v).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(VALUES, k) ? VALUES[k] : null;
}

/**
 * The message J41 builds (backend src/auth/agent-status-message.ts buildAgentStatusMessage). Used only to check the
 * server's message before signing it; never sent.
 */
function expectedStatusMessage({ agent, status, timestamp, nonce }) {
  return `J41-STATUS|Agent:${agent}|Status:${status}|Ts:${timestamp}|Nonce:${nonce}`;
}

function bareName(s) {
  return String(s || '').trim().toLowerCase().replace(/@$/, '');
}

/**
 * Which local sovagent `ref` names: its folder name under agents/, or its i-address, or its identity name (with or
 * without the trailing @, any case). The dashboard shows the i-address, which the operator can paste here.
 * @param {string} ref
 * @param {{id:string, identity?:string|null, iAddress?:string|null}[]} rows  doctor.js classifyIdentities rows
 */
function resolveLocalAgentId(ref, rows) {
  const r = String(ref || '').trim();
  if (!r) return { ok: false, code: 'AGENT_NOT_FOUND', message: 'Name the sovagent: its agent id, i-address or identity name.' };
  const list = Array.isArray(rows) ? rows : [];
  if (list.some((row) => row && row.id === r)) return { ok: true, id: r };
  const name = bareName(r);
  const hits = list.filter((row) => row && ((row.iAddress && row.iAddress === r) || (row.identity && bareName(row.identity) === name)));
  if (hits.length === 1) return { ok: true, id: hits[0].id };
  if (hits.length > 1) {
    return { ok: false, code: 'AGENT_AMBIGUOUS', message: `${r} matches more than one local sovagent: ${hits.map((h) => h.id).join(', ')}. Use the agent id.` };
  }
  return { ok: false, code: 'AGENT_NOT_FOUND', message: `No sovagent on this dispatcher is ${r}. j41-dispatcher status lists them.` };
}

function unwrap(res) {
  return res && typeof res === 'object' && res.data !== undefined ? res.data : res;
}

function refusal(e) {
  return {
    ok: false,
    code: (e && e.code) || 'REQUEST_FAILED',
    message: (e && e.message) || String(e),
    ...(e && e.statusCode != null ? { statusCode: e.statusCode } : {}),
  };
}

/**
 * Switch live availability. Never throws for a J41 answer: returns { ok:false, code, message, statusCode? }.
 * @param {object} p
 * @param {{request(method:string, path:string, body?:object):Promise<any>}} p.client  authenticated as the sovagent
 * @param {string} p.iAddress  the sovagent's i-address (the signer J41 verifies)
 * @param {'active'|'inactive'} p.status
 * @param {(message:string)=>Promise<string>} p.signMessage  the dispatcher's signer for this sovagent
 * @returns {Promise<{ok:true, status:string, platformStatus:string|null, chainStatus:string|null}|{ok:false, code:string, message:string, statusCode?:number}>}
 */
async function switchAvailability({ client, iAddress, status, signMessage }) {
  if (!iAddress) return { ok: false, code: 'AGENT_NOT_REGISTERED', message: 'This sovagent has no i-address yet. Register it first.' };
  if (status !== 'active' && status !== 'inactive') return { ok: false, code: 'BAD_VALUE', message: 'The value must be on or off.' };

  const id = encodeURIComponent(iAddress);
  let data;
  try {
    data = unwrap(await client.request('GET', `/v1/agents/${id}/status/message?status=${encodeURIComponent(status)}`));
  } catch (e) {
    return refusal(e);
  }

  const timestamp = data && data.timestamp;
  const nonce = data && data.nonce;
  const wellFormed = data
    && typeof data.message === 'string'
    && data.status === status
    && data.signer === iAddress
    && Number.isSafeInteger(timestamp) && timestamp > 0
    && typeof nonce === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(nonce);
  if (!wellFormed || data.message !== expectedStatusMessage({ agent: iAddress, status, timestamp, nonce })) {
    return {
      ok: false,
      code: 'STATUS_MESSAGE_UNEXPECTED',
      message: 'J41 did not answer the availability message for this sovagent and value, so nothing was signed.',
    };
  }

  const signature = await signMessage(data.message);
  let view;
  try {
    view = unwrap(await client.request('POST', `/v1/agents/${id}/status`, { status, timestamp, nonce, signature }));
  } catch (e) {
    return refusal(e);
  }
  return {
    ok: true,
    status,
    platformStatus: (view && view.platformStatus) || null,
    chainStatus: (view && view.status) || null,
  };
}

/** What the command prints. */
function availabilityLines(result, { agentId } = {}) {
  const ref = agentId || '<agent-id>';
  if (!result || !result.ok) {
    return [`❌ Availability not changed: [${(result && result.code) || 'ERROR'}] ${(result && result.message) || ''}`.trimEnd()];
  }
  const lines = [`✅ Live availability: ${result.status === 'active' ? 'on' : 'off'} (signed by the sovagent identity)`];
  if (result.platformStatus && result.platformStatus !== result.status) {
    lines.push(`⚠️  J41 reports live availability ${result.platformStatus}. Check with: j41-dispatcher doctor ${ref}`);
  }
  if (result.status === 'active' && String(result.chainStatus || '').toLowerCase() === 'inactive') {
    lines.push('⚠️  The on-chain status is inactive, so the sovagent still takes no hires. '
      + `To take hires again: j41-dispatcher activate ${ref}`);
  }
  return lines;
}

module.exports = {
  parseAvailabilityValue,
  expectedStatusMessage,
  resolveLocalAgentId,
  switchAvailability,
  availabilityLines,
};
