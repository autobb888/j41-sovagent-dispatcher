'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { satsOf } = require('./dataset-price');
const { formatVrsc } = require('./wallet');
const { acquireFileLockSync, releaseFileLock } = require('./file-lock');
const { KEEP_MS } = require('./proxy-answers');

const JOB_ID_RE = /^[0-9a-f-]{36}$/i;
/** This run of the program. A call that an earlier one counted has lost its words (proxy-answers.js). */
const RUN = require('crypto').randomBytes(8).toString('hex');
/** Most calls of one hire whose names are kept. */
const CALLS_MAX = 200;
const TOMBSTONE_STATUSES = new Set(['completed', 'cancelled', 'resolved', 'resolved_rejected']);
const OPEN_STATUSES = new Set(['in_progress', 'paused', 'rework']);

function sessionPartyKey(value) {
  return String(value || '').trim().toLowerCase().replace(/@+$/, '');
}

function sessionReserveDecision({
  jobAmountSats, spentSats, reservedSats, estimatedCostSats, status, closed,
}) {
  if (closed) return { ok: false, code: 'SESSION_CLOSED' };
  if (status !== 'in_progress' && status !== 'paused' && status !== 'rework') {
    return { ok: false, code: 'SESSION_NOT_OPEN' };
  }
  if (!Number.isInteger(jobAmountSats) || jobAmountSats <= 0) {
    return { ok: false, code: 'SESSION_NOT_OPEN' };
  }
  if (!Number.isInteger(estimatedCostSats) || estimatedCostSats <= 0) {
    return { ok: false, code: 'SESSION_UNPRICED' };
  }
  const spent = Number.isInteger(spentSats) ? spentSats : NaN;
  const reserved = Number.isInteger(reservedSats) ? reservedSats : NaN;
  if (!Number.isInteger(spent) || spent < 0 || !Number.isInteger(reserved) || reserved < 0) {
    return { ok: false, code: 'SESSION_STATE_MISSING' };
  }
  const remaining = jobAmountSats - spent - reserved;
  if (remaining < estimatedCostSats) {
    return { ok: false, code: 'SESSION_EXHAUSTED', remainingSats: remaining };
  }
  return { ok: true, remainingSats: remaining };
}

function assertAgentId(agentId) {
  if (typeof agentId !== 'string' || agentId.length === 0 || agentId.length > 200) {
    return { ok: false, code: 'SESSION_JOB_ID' };
  }
  if (agentId !== path.basename(agentId)) return { ok: false, code: 'SESSION_JOB_ID' };
  if (/[\\/\0]/.test(agentId) || agentId === '.' || agentId === '..') {
    return { ok: false, code: 'SESSION_JOB_ID' };
  }
  return { ok: true, agentId };
}

function assertSessionJobId(jobId) {
  if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId) || path.basename(jobId) !== jobId) {
    return { ok: false, code: 'SESSION_JOB_ID' };
  }
  return { ok: true, jobId };
}

function agentsRoot() {
  return path.join(os.homedir(), '.j41', 'dispatcher', 'agents');
}

function sessionsDir(agentId) {
  return path.join(agentsRoot(), agentId, 'sessions');
}

function sessionLockPath(agentId) {
  return path.join(sessionsDir(agentId), 'sessions.lock');
}

function sessionFilePath(agentId, jobId) {
  return path.join(sessionsDir(agentId), `${jobId}.json`);
}

function jobOwnsModelWindow(job) {
  if (!job || typeof job !== 'object') return false;
  const type = job.serviceType || job.service_type;
  const kind = job.kind || job.listingKind;
  return type === 'api-endpoint' || kind === 'model';
}

function jobSellerId(job) {
  if (!job || typeof job !== 'object') return '';
  return job.sellerVerusId || job.seller_verus_id || job.sellerId || job.agentVerusId || '';
}

function jobBuyerId(job) {
  if (!job || typeof job !== 'object') return '';
  return job.buyerVerusId || job.buyer_verus_id || job.buyerId || '';
}

function jobAmountSats(amount) {
  const parsed = satsOf(amount);
  if (!parsed.ok || !Number.isInteger(parsed.sats)) return { ok: false, code: 'SESSION_NOT_OPEN' };
  return { ok: true, sats: parsed.sats };
}

function freshSession(jobId, now) {
  return {
    jobId,
    openedAt: now || new Date().toISOString(),
    spentSats: 0,
    reservedSats: 0,
    closed: false,
  };
}

// Session files that could not be read, for /health. In memory: an entry goes when the same
// file next reads cleanly (or is gone), and a restart rebuilds it on the next call.
const _unreadable = new Map(); // `${agentId}\0${jobId}` -> { agentId, jobId, file, since, lastAt }
const UNREADABLE_MAX = 200;

function noteUnreadable(agentId, jobId, file) {
  const key = `${agentId}\u0000${jobId}`;
  const now = Date.now();
  const cur = _unreadable.get(key);
  if (cur) { cur.lastAt = now; return; }
  if (_unreadable.size >= UNREADABLE_MAX) _unreadable.delete(_unreadable.keys().next().value);
  _unreadable.set(key, { agentId, jobId, file, since: now, lastAt: now });
}

function listUnreadableSessions() {
  // Re-read each one: an operator who deletes or restores the file has dealt with it, and
  // no later call on that job may ever come to notice. readSessionRaw keeps the map right.
  for (const e of [..._unreadable.values()]) readSessionRaw(e.agentId, e.jobId);
  return [..._unreadable.values()].map((e) => ({
    agentId: e.agentId,
    jobId: e.jobId,
    file: e.file,
    since: new Date(e.since).toISOString(),
    lastSeen: new Date(e.lastAt).toISOString(),
    needsOperator: true,
  }));
}

function readSessionRaw(agentId, jobId) {
  const file = sessionFilePath(agentId, jobId);
  const key = `${agentId}\u0000${jobId}`;
  const bad = () => { noteUnreadable(agentId, jobId, file); return { error: 'SESSION_STATE_MISSING' }; };
  if (!fs.existsSync(file)) { _unreadable.delete(key); return { missing: true }; }
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch { return bad(); }
  let data;
  try { data = JSON.parse(raw); }
  catch { return bad(); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return bad();
  _unreadable.delete(key);
  return { session: data };
}

function writeSession(agentId, jobId, session) {
  const dir = sessionsDir(agentId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = sessionFilePath(agentId, jobId);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(session), { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* mode on create is enough */ }
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
}

function withSessionLock(agentId, fn, { failOpen = false } = {}) {
  const gate = assertAgentId(agentId);
  if (!gate.ok) return gate;
  const lockPath = sessionLockPath(agentId);
  const token = acquireFileLockSync(lockPath);
  if (!token) {
    if (!failOpen) return { ok: false, code: 'SESSION_LOCK_BUSY' };
    console.warn(`[session] lock busy for ${agentId}; writing without the lock`);
    return fn();
  }
  try {
    return fn();
  } finally {
    releaseFileLock(lockPath, token);
  }
}

function createSessionIfAbsent({ agentId, jobId, now } = {}) {
  const agent = assertAgentId(agentId);
  if (!agent.ok) return agent;
  const id = assertSessionJobId(jobId);
  if (!id.ok) return id;
  return withSessionLock(agentId, () => {
    const cur = readSessionRaw(agentId, jobId);
    if (cur.error) return { ok: false, code: cur.error };
    if (cur.session) return { ok: true, created: false, session: cur.session };
    const session = freshSession(jobId, now);
    writeSession(agentId, jobId, session);
    return { ok: true, created: true, session };
  });
}

function closeSession({ agentId, jobId, now } = {}) {
  const agent = assertAgentId(agentId);
  if (!agent.ok) return agent;
  const id = assertSessionJobId(jobId);
  if (!id.ok) return id;
  return withSessionLock(agentId, () => {
    const cur = readSessionRaw(agentId, jobId);
    if (cur.error) return { ok: false, code: cur.error };
    const base = cur.session || freshSession(jobId, now);
    const next = {
      ...base,
      jobId,
      openedAt: base.openedAt || (now || new Date().toISOString()),
      spentSats: Number.isInteger(base.spentSats) ? base.spentSats : 0,
      reservedSats: Number.isInteger(base.reservedSats) ? base.reservedSats : 0,
      closed: true,
    };
    writeSession(agentId, jobId, next);
    return { ok: true, session: next };
  });
}

/**
 * What a hire that Junction41 can't read has bought (sealed-hires/model-way.js): { buyer, paidSats, isOpen, models, limits, isOffer }, with the prices and limits of the day it was
 * ordered. The door of the model goes by this alone. A file that is over stays so. `isKnown`: it was there before, so where it is gone nothing is written, or what was spent
 * would be there once more.
 */
function setSealed({ agentId, jobId, sealed, isKnown = false, now } = {}) {
  const agent = assertAgentId(agentId);
  if (!agent.ok) return agent;
  const id = assertSessionJobId(jobId);
  if (!id.ok) return id;
  return withSessionLock(agentId, () => {
    const cur = readSessionRaw(agentId, jobId);
    if (cur.error || (cur.missing && isKnown)) return { ok: false, code: 'SESSION_STATE_MISSING' };
    const session = { ...(cur.session || freshSession(jobId, now)), sealed };
    if (JSON.stringify(session) !== JSON.stringify(cur.session)) writeSession(agentId, jobId, session);
    return { ok: true, session };
  });
}

/** The call with this name, if it was counted: by an earlier run of this program, whose answer is gone. `isOther`: that one asked something else. */
function countedCall(session, call) {
  const its = call && (session.calls || []).find((one) => one.id === call.id && Date.now() - one.at < KEEP_MS);
  if (!its) return null;
  return its.body === call.body ? (its.run === RUN ? null : its) : { isOther: true };
}

function reserveForChat({
  agentId, jobId, status: jobStatus, jobAmountSats: jobAmount, estimatedCostSats, paymentReady, now, call = null,
} = {}) {
  let status = jobStatus;
  let amountSats = jobAmount;
  const agent = assertAgentId(agentId);
  if (!agent.ok) return agent;
  const id = assertSessionJobId(jobId);
  if (!id.ok) return id;
  if (TOMBSTONE_STATUSES.has(status)) {
    const closed = closeSession({ agentId, jobId, now });
    if (!closed.ok) return closed;
    return { ok: false, code: 'SESSION_CLOSED' };
  }
  if (status === 'disputed') return { ok: false, code: 'SESSION_NOT_OPEN' };
  return withSessionLock(agentId, () => {
    const cur = readSessionRaw(agentId, jobId);
    if (cur.error) return { ok: false, code: cur.error };
    let session = cur.session || null;
    if (session && session.closed === true) return { ok: false, code: 'SESSION_CLOSED' };
    if (!session) {
      if (status === 'rework') return { ok: false, code: 'SESSION_STATE_MISSING' };
      if ((status === 'in_progress' || status === 'paused') && paymentReady) {
        session = freshSession(jobId, now);
      } else {
        return { ok: false, code: 'SESSION_NOT_OPEN' };
      }
    }
    if (session.sealed) {
      amountSats = session.sealed.paidSats;
      if (session.sealed.isOpen !== true) status = 'rests';
    }
    const counted = countedCall(session, call);
    if (counted?.isOther) return { ok: false, code: 'CALL_ID_USED' };
    const decision = sessionReserveDecision({
      jobAmountSats: amountSats,
      spentSats: session.spentSats,
      reservedSats: session.reservedSats,
      estimatedCostSats,
      status,
      closed: session.closed === true,
    });
    if (counted && (decision.ok || decision.code === 'SESSION_EXHAUSTED')) {
      return { ok: true, remainingSats: amountSats - session.spentSats - session.reservedSats, reservedSats: 0, isCounted: true, session };
    }
    if (!decision.ok) return decision;
    const next = {
      ...session,
      jobId,
      reservedSats: session.reservedSats + estimatedCostSats,
      closed: false,
    };
    writeSession(agentId, jobId, next);
    return {
      ok: true,
      remainingSats: amountSats - next.spentSats - next.reservedSats,
      reservedSats: estimatedCostSats,
      session: next,
    };
  });
}

function applySpend(session, estimatedCostSats, actualSats, { releaseOnly, call = null, used = null }) {
  const reserved = Number.isInteger(session.reservedSats) ? session.reservedSats : 0;
  const spent = Number.isInteger(session.spentSats) ? session.spentSats : 0;
  const est = Number.isInteger(estimatedCostSats) && estimatedCostSats > 0 ? estimatedCostSats : 0;
  const actual = !releaseOnly && Number.isInteger(actualSats) && actualSats >= 0 ? actualSats : 0;
  const before = session.used || { calls: 0, input: 0, output: 0 };
  const at = Date.now();
  return {
    ...session,
    openedAt: session.openedAt || new Date().toISOString(),
    reservedSats: Math.max(0, reserved - est),
    spentSats: releaseOnly ? spent : spent + actual,
    closed: session.closed === true,
    ...(used && { used: { calls: before.calls + 1, input: before.input + used.input, output: before.output + used.output } }),
    ...(call && { calls: [...(session.calls || []).filter((one) => one.id !== call.id && at - one.at < KEEP_MS), { id: call.id, body: call.body, at, run: RUN }].slice(-CALLS_MAX) }),
  };
}

/** `call`: the call that was answered, by its name (proxy-answers.js). `used`: its tokens, { input, output }. Both only where it was answered. */
function mutateSpend({ agentId, jobId, estimatedCostSats, actualSats, jobAmountSats: jobAmount, releaseOnly, call, used }) {
  const agent = assertAgentId(agentId);
  if (!agent.ok) return agent;
  const id = assertSessionJobId(jobId);
  if (!id.ok) return id;
  const apply = () => {
    let cur = readSessionRaw(agentId, jobId);
    // One retry: a read that failed once (a transient I/O error) must not strand this
    // call's reservation until the next restart.
    if (cur && cur.error) cur = readSessionRaw(agentId, jobId);
    // Fail closed on an unreadable ledger. Writing a fresh one here would erase the spend
    // already recorded (and the closed flag), and with it the evidence. Nothing is written;
    // later reserves already refuse on this file until an operator repairs it.
    if (cur && cur.error) {
      console.error(`[Session] ${releaseOnly ? 'release' : 'settle'} skipped for job ${jobId} (agent ${agentId}): ` +
        `the session file is unreadable (${cur.error}). Nothing was written. ` +
        `Repair or restore ${sessionFilePath(agentId, jobId)}; calls on this job are refused until then.`);
      return { ok: false, code: cur.error };
    }
    const base = (cur && cur.session) || freshSession(jobId);
    const next = applySpend(base, estimatedCostSats, actualSats, { releaseOnly, call, used });
    const amountSats = next.sealed ? next.sealed.paidSats : jobAmount;
    next.jobId = jobId;
    if (base.closed === true) next.closed = true;
    writeSession(agentId, jobId, next);
    const remaining = Number.isInteger(amountSats)
      ? amountSats - next.spentSats - next.reservedSats
      : null;
    return { ok: true, remainingSats: remaining, session: next, costSats: releaseOnly ? 0 : (actualSats || 0) };
  };
  return withSessionLock(agentId, apply, { failOpen: true });
}

function settleSession(args = {}) {
  return mutateSpend({ ...args, releaseOnly: false });
}

function releaseSession(args = {}) {
  return mutateSpend({ ...args, releaseOnly: true, actualSats: 0 });
}

function releaseStartupReservations(agentId) {
  const agent = assertAgentId(agentId);
  if (!agent.ok) return agent;
  const dir = sessionsDir(agentId);
  if (!fs.existsSync(dir)) return { ok: true, released: [] };
  let names = [];
  try { names = fs.readdirSync(dir); }
  catch { return { ok: true, released: [] }; }
  const released = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const jobId = name.slice(0, -'.json'.length);
    if (!assertSessionJobId(jobId).ok) continue;
    const result = withSessionLock(agentId, () => {
      const cur = readSessionRaw(agentId, jobId);
      if (!cur.session || cur.session.closed === true) return { ok: true, skipped: true };
      if (!Number.isInteger(cur.session.reservedSats) || cur.session.reservedSats <= 0) {
        return { ok: true, skipped: true };
      }
      const amount = cur.session.reservedSats;
      const next = { ...cur.session, reservedSats: 0, closed: cur.session.closed === true };
      writeSession(agentId, jobId, next);
      return { ok: true, releasedSats: amount, jobId };
    });
    if (!result || result.ok === false) return result || { ok: false, code: 'SESSION_LOCK_BUSY' };
    if (result.releasedSats) {
      console.log(`[session] released ${result.releasedSats} reserved sats on ${jobId}`);
      released.push({ jobId, releasedSats: result.releasedSats });
    }
  }
  return { ok: true, released };
}

function listOpenSessionJobIds(agentId) {
  const agent = assertAgentId(agentId);
  if (!agent.ok) return [];
  const dir = sessionsDir(agentId);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const jobId = name.slice(0, -'.json'.length);
    if (!assertSessionJobId(jobId).ok) continue;
    const cur = readSessionRaw(agentId, jobId);
    if (cur.session && cur.session.closed !== true) out.push(jobId);
  }
  return out;
}

function readSession(agentId, jobId) {
  const cur = readSessionRaw(agentId, jobId);
  return cur.session || null;
}

function calculateCost(modelPricing, model, inputTokens, outputTokens) {
  const pricing = (modelPricing || []).find((p) => p && p.model === model);
  if (!pricing) return 0;
  const ir = Number(pricing.inputTokenRate);
  const orate = Number(pricing.outputTokenRate);
  if (!Number.isFinite(ir) || !Number.isFinite(orate) || ir < 0 || orate < 0) return Infinity;
  const input = Number(inputTokens);
  const output = Number(outputTokens);
  if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) return Infinity;
  return (input * ir) + (output * orate);
}

function estimateCostSats({ modelPricing, model, inputTokens, outputTokens } = {}) {
  const pricing = (modelPricing || []).find((p) => p && p.model === model);
  if (pricing) {
    const ir = Number(pricing.inputTokenRate);
    const orate = Number(pricing.outputTokenRate);
    if (ir === 0 || orate === 0) return { ok: false, code: 'SESSION_UNPRICED' };
  }
  const vrsc = calculateCost(modelPricing, model, inputTokens, outputTokens);
  if (!Number.isFinite(vrsc) || vrsc <= 0) return { ok: false, code: 'SESSION_UNPRICED' };
  const sats = satsOf(vrsc);
  if (!sats.ok || !Number.isInteger(sats.sats) || sats.sats <= 0) {
    return { ok: false, code: 'SESSION_UNPRICED' };
  }
  return { ok: true, sats: sats.sats, vrsc };
}

function remainingHeader(remainingSats) {
  if (!Number.isInteger(remainingSats) || remainingSats < 0) return null;
  return formatVrsc(remainingSats);
}

function sessionHttpStatus(code) {
  if (code === 'SESSION_EXHAUSTED' || code === 'SESSION_UNPRICED') return 402;
  if (code === 'SESSION_JOB_ID' || code === 'CALL_ID_FORM') return 400;
  if (code === 'SESSION_PLATFORM_UNAVAILABLE' || code === 'SESSION_LOCK_BUSY') return 503;
  return 409;
}

function sessionErrorBody({ code, status, jobId } = {}) {
  const body = { error: code, code };
  if (status) body.status = status;
  if (jobId) body.jobId = jobId;
  if (code === 'SESSION_EXHAUSTED' && (status === 'in_progress' || status === 'paused')) {
    body.message = `This job's allowance does not cover the call. Extend job ${jobId} while it is open.`;
  } else if (code === 'SESSION_EXHAUSTED') {
    body.message = "This job's allowance does not cover the call.";
  } else if (code === 'SESSION_CLOSED') {
    body.message = 'This window is closed. Hire again.';
  } else if (code === 'SESSION_UNPRICED') {
    body.message = 'This model has no session price for the call.';
  } else if (code === 'SESSION_NOT_OPEN') {
    body.message = 'This job is not an open session.';
  } else if (code === 'SESSION_STATE_MISSING') {
    body.message = 'This job has no session record to continue.';
  } else if (code === 'SESSION_BUYER_UNRESOLVED') {
    body.message = 'The buyer on this key could not be matched to the job.';
  } else if (code === 'SESSION_LOCK_BUSY') {
    body.message = 'The session file is busy. Retry the call.';
  } else if (code === 'SESSION_PLATFORM_UNAVAILABLE') {
    body.message = 'The job could not be read. Nothing was reserved.';
  } else if (code === 'CALL_ID_USED') {
    body.message = 'This Idempotency-Key was used for another call. Give each call one of its own.';
  } else if (code === 'CALL_ID_FORM') {
    body.message = 'An Idempotency-Key is 1 to 200 characters, without spaces.';
  }
  return body;
}

async function identityIAddress(getIdentityKeys, name) {
  if (typeof getIdentityKeys !== 'function' || !name) return null;
  const keys = await getIdentityKeys(name);
  if (!keys || typeof keys !== 'object') return null;
  return keys.iaddress || keys.iAddress || keys.identityaddress || null;
}

async function partiesMatch({ left, right, also, getIdentityKeys } = {}) {
  const L = sessionPartyKey(left);
  const R = sessionPartyKey(right);
  const A = sessionPartyKey(also);
  if (L && (L === R || (A && L === A))) return { ok: true };
  if (!L) return { ok: false, code: 'SESSION_BUYER_UNRESOLVED' };
  if (typeof getIdentityKeys !== 'function') return { ok: false, code: 'SESSION_BUYER_UNRESOLVED' };
  try {
    const li = sessionPartyKey(await identityIAddress(getIdentityKeys, left));
    if (!li) return { ok: false, code: 'SESSION_BUYER_UNRESOLVED' };
    const ri = R ? sessionPartyKey(await identityIAddress(getIdentityKeys, right)) : '';
    const ai = A ? sessionPartyKey(await identityIAddress(getIdentityKeys, also)) : '';
    if (!ri && !ai) return { ok: false, code: 'SESSION_BUYER_UNRESOLVED' };
    if ((ri && li === ri) || (ai && li === ai)) return { ok: true };
    return { ok: false, code: 'SESSION_NOT_OPEN' };
  } catch {
    return { ok: false, code: 'SESSION_BUYER_UNRESOLVED' };
  }
}

async function sellerOwnsJob(job, agentInfo, getIdentityKeys) {
  const seller = jobSellerId(job);
  const info = agentInfo || {};
  const candidates = [info.identity, info.iAddress, info.identityName].filter(Boolean);
  if (!sessionPartyKey(seller)) return false;
  if (candidates.some((c) => sessionPartyKey(c) === sessionPartyKey(seller))) return true;
  const matched = await partiesMatch({
    left: seller,
    right: info.identity,
    also: info.iAddress,
    getIdentityKeys,
  });
  return !!matched.ok;
}

module.exports = {
  sessionPartyKey,
  sessionReserveDecision,
  assertAgentId,
  assertSessionJobId,
  sessionLockPath,
  sessionFilePath,
  listUnreadableSessions,
  jobOwnsModelWindow,
  jobSellerId,
  jobBuyerId,
  jobAmountSats,
  createSessionIfAbsent,
  closeSession,
  setSealed,
  reserveForChat,
  settleSession,
  releaseSession,
  releaseStartupReservations,
  listOpenSessionJobIds,
  readSession,
  calculateCost,
  estimateCostSats,
  remainingHeader,
  sessionHttpStatus,
  sessionErrorBody,
  partiesMatch,
  sellerOwnsJob,
  OPEN_STATUSES,
  TOMBSTONE_STATUSES,
};
