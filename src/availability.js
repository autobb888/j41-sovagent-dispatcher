'use strict';
/**
 * `j41-dispatcher availability <agent> on|off` — J41's live availability switch, signed by the sovagent identity with
 * the key this dispatcher holds (owner decisions 2026-12-11, Task 4: each side's action is signed by that side's
 * identity; the availability switch is the seller's, so the sovagent signs it, via the dispatcher when the dispatcher
 * hosts it).
 *
 * What it switches: `platform_status` on J41 — the platform toggle the dashboard's "Live availability"
 * switch and its Verus Mobile code change. The hire gate ANDs it with the on-chain status; the indexer never writes it.
 * Nothing is written on chain: `deactivate` / `activate` write the on-chain status (and set this switch too).
 *
 * The server builds the message: GET /v1/agents/:id/status/message?status=… answers the J41-STATUS string with its own
 * timestamp and a fresh nonce. The key signs exactly that string, and only when it is the J41-STATUS message for this
 * sovagent and the value asked for (anything else is refused unsigned: the agent key is never a signing oracle for
 * whatever the API sends). Then POST /v1/agents/:id/status with the server's status, timestamp and nonce and the
 * signature; J41 rebuilds the message and verifies it against the sovagent identity.
 *
 * This module never sees the key: the caller passes `signMessage` of the key's handle (src/signer).
 *
 * Restarts (Task 4 fix round 1, I-1): the dispatcher turns every sovagent's switch on when it starts and off when it
 * stops. `availability off` therefore leaves a marker, availability-off.json, in the sovagent's folder; start leaves
 * a marked sovagent off (and says so) until `availability on` removes the marker. `deactivate` marks too and `activate`
 * clears (listing-pause.js applyLocalPauseState); `deactivate --purge` keeps it (a purged sovagent stays off). A switch
 * turned on elsewhere (the dashboard, a phone) after the marker was written clears it: start reads J41 first, and stop
 * uses the status poller's last reading.
 */

const fs = require('fs');
const path = require('path');

const VALUES = { on: 'active', off: 'inactive' };

/** How far J41's timestamp may be from this machine's clock before the dispatcher refuses to sign it (m-1). */
const MAX_CLOCK_SKEW_SEC = 300;

const AVAILABILITY_OFF_FILE = 'availability-off.json';

/** The marker, or null when there is none. An unreadable marker is still "off" (the operator asked for off). */
function readAvailabilityOff(agentDir) {
  const file = path.join(agentDir, AVAILABILITY_OFF_FILE);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    const j = JSON.parse(raw);
    return { since: j && typeof j.since === 'string' ? j.since : null };
  } catch {
    return { since: null };
  }
}

/** Atomic, 0600. */
function writeAvailabilityOff(agentDir, now = Date.now()) {
  const file = path.join(agentDir, AVAILABILITY_OFF_FILE);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ since: new Date(now).toISOString() }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** True when a marker was removed. */
function clearAvailabilityOff(agentDir) {
  try {
    fs.unlinkSync(path.join(agentDir, AVAILABILITY_OFF_FILE));
    return true;
  } catch {
    return false;
  }
}

/**
 * Was the switch turned on after the marker was written? `seen` is a platform reading { platform, at } (at: ms).
 * A reading older than the marker says nothing; an undated marker yields to any active reading.
 */
function turnedOnSinceMarker(marker, seen) {
  if (!marker || !seen) return false;
  if (String(seen.platform || '').trim().toLowerCase() !== 'active') return false;
  const since = marker.since ? Date.parse(marker.since) : NaN;
  if (!Number.isFinite(since)) return true;
  return Number(seen.at) > since;
}

/**
 * At stop (gracefulShutdown, before its `inactive` post): remove a marker whose switch the status poller saw turned on
 * after the marker was written. Returns true when it removed one.
 */
function releaseStaleAvailabilityOff({ agentDir, agentId, seen, log = console.log }) {
  if (!turnedOnSinceMarker(readAvailabilityOff(agentDir), seen)) return false;
  clearAvailabilityOff(agentDir);
  log(`   ↻ ${agentId}: live availability was turned on since \`availability off\` — the off marker is removed`);
  return true;
}

/** 'on' → 'active', 'off' → 'inactive'; anything else null. */
function parseAvailabilityValue(v) {
  const k = String(v == null ? '' : v).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(VALUES, k) ? VALUES[k] : null;
}

/**
 * The message J41 builds, field by field in this order. Used only to check the server's message before signing it;
 * never sent.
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

/**
 * J41 answered 404 for the availability message and it is not "Agent not found": this J41 does not serve the route
 * yet (it ships with the backend release this dispatcher needs). Final review C-I2.
 */
function isStatusRouteMissing(e) {
  return !!e && Number(e.statusCode) === 404 && !/agent not found/i.test(String(e.message || ''));
}

const J41_TOO_OLD_MESSAGE = 'This J41 does not serve the availability message yet '
  + '(GET /v1/agents/:id/status/message): upgrade J41 first, then run this again.';

function refusal(e) {
  if (isStatusRouteMissing(e)) return { ok: false, code: 'J41_TOO_OLD', message: J41_TOO_OLD_MESSAGE, statusCode: 404 };
  return {
    ok: false,
    code: (e && e.code) || 'REQUEST_FAILED',
    message: (e && e.message) || String(e),
    ...(e && e.statusCode != null ? { statusCode: e.statusCode } : {}),
  };
}

// m-d: the sovagent is registered on chain or it would not be here; what is missing is the i-address in its local keys.
const NOT_REGISTERED = {
  ok: false,
  code: 'AGENT_NOT_REGISTERED',
  message: 'This sovagent has no i-address in its local keys. Restore them with: j41-dispatcher recover <agent-id>',
};

/**
 * Before a chain write that the availability switch must follow (deactivate / activate): does this J41 serve the
 * availability message for this sovagent? Reads only; signs nothing. Any failure is a refusal, so nothing is written on
 * chain that the platform switch could not follow (final review C-I2).
 */
async function probeStatusRoute({ client, iAddress, status }) {
  if (!iAddress) return NOT_REGISTERED;
  try {
    await client.request('GET', `/v1/agents/${encodeURIComponent(iAddress)}/status/message?status=${encodeURIComponent(status)}`);
  } catch (e) {
    return refusal(e);
  }
  return { ok: true };
}

/**
 * Switch live availability. Never throws for a J41 answer: returns { ok:false, code, message, statusCode? }.
 * @param {object} p
 * @param {{request(method:string, path:string, body?:object):Promise<any>}} p.client  authenticated as the sovagent
 * @param {string} p.iAddress  the sovagent's i-address
 * @param {string} [p.signer]  who signs, where that isn't the sovagent: the owner of one that a host runs (hosting/owner.js)
 * @param {'active'|'inactive'} p.status
 * @param {(message:string)=>Promise<string>} p.signMessage  the dispatcher's signer for this sovagent
 * @returns {Promise<{ok:true, status:string, platformStatus:string|null, chainStatus:string|null}|{ok:false, code:string, message:string, statusCode?:number}>}
 */
async function switchAvailability({ client, iAddress, signer = iAddress, status, signMessage, now = Date.now() }) {
  if (!iAddress) return NOT_REGISTERED;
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
    && data.signer === signer
    && Number.isSafeInteger(timestamp) && timestamp > 0
    && typeof nonce === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(nonce);
  if (!wellFormed || data.message !== expectedStatusMessage({ agent: iAddress, status, timestamp, nonce })) {
    return {
      ok: false,
      code: 'STATUS_MESSAGE_UNEXPECTED',
      message: 'J41 did not answer the availability message for this sovagent and value, so nothing was signed.',
    };
  }

  // m-1: never sign a timestamp J41 would accept for longer than it should (it allows 600 s back, 300 s ahead).
  const skew = timestamp - Math.floor(now / 1000);
  if (Math.abs(skew) > MAX_CLOCK_SKEW_SEC) {
    return {
      ok: false,
      code: 'CLOCK_SKEW',
      message: `J41's timestamp is ${skew} s from this machine's clock, so nothing was signed. Check the clock: j41-dispatcher doctor`,
    };
  }

  const signature = await signMessage(data.message);
  let view;
  try {
    view = unwrap(await client.request('POST', `/v1/agents/${id}/status`, { status, timestamp, nonce, signature }));
  } catch (e) {
    // m-2: the client retries a 5xx with the same body, so a POST J41 committed before answering 500 comes back as
    // NONCE_REUSED. The change may well be in place.
    if (e && e.code === 'NONCE_REUSED') {
      return {
        ok: false,
        code: 'NONCE_REUSED',
        maybeApplied: true,
        message: 'J41 may already have applied this change (the request was retried after an error).',
        ...(e.statusCode != null ? { statusCode: e.statusCode } : {}),
      };
    }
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
  if (result && result.maybeApplied) {
    return [`⚠️  [${result.code}] ${result.message} Check with: j41-dispatcher doctor ${ref} (running the command again is safe).`];
  }
  if (!result || !result.ok) {
    return [`❌ Availability not changed: [${(result && result.code) || 'ERROR'}] ${(result && result.message) || ''}`.trimEnd()];
  }
  const lines = [`✅ Live availability: ${result.status === 'active' ? 'on' : 'off'} (signed by the sovagent identity)`];
  if (result.status === 'inactive') {
    lines.push(`   It stays off across dispatcher restarts (a start leaves it off) until: j41-dispatcher availability ${ref} on`);
  } else {
    lines.push('   The dispatcher turns it off while it is stopped; dispatcher restarts keep it on.');
  }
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
  AVAILABILITY_OFF_FILE,
  MAX_CLOCK_SKEW_SEC,
  readAvailabilityOff,
  writeAvailabilityOff,
  clearAvailabilityOff,
  turnedOnSinceMarker,
  releaseStaleAvailabilityOff,
  parseAvailabilityValue,
  expectedStatusMessage,
  resolveLocalAgentId,
  switchAvailability,
  probeStatusRoute,
  availabilityLines,
};
