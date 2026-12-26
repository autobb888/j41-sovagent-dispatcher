'use strict';
/**
 * Stage 1D Task 7: the harness's events — a server-sent stream and signed callbacks (spec §5.2, R5).
 *
 * Bus events about a harness's requests, contracts and purchases (src/door) are turned into harness events and written to an event log
 * (harness-events.jsonl, 0600) with a sequence number and a time; the log keeps 7 days. A harness event carries IDs and
 * states only, never content: {id, type, requestId?, contractId?, purchaseId?, state, reason?, at}, and `reason` is one of
 * REASONS (anything else is `other`). `contractId` is the contract's localId, which the harness API answers to.
 *
 * GET /v1/harness/events streams the caller's own events; a reconnect with Last-Event-ID gets exactly the ones it
 * missed. An id the log cannot go on from (events after it are gone from the log, or the log never reached it) is
 * answered with a `stream.reset` event first, then every event kept: never with silence.
 *
 * Wiring fix wave (10): the log was in events.jsonl, the control API's own file, which that rewrites to its last 1,000
 * events. The first start without harness-events.jsonl takes the harness events still there, with their ids, and numbers
 * on above every id in that file, so a harness resuming with the last id it saw gets everything after it.
 *
 * A harness with a callback URL gets every event POSTed to it as well, with X-J41-Event-Id, X-J41-Timestamp and
 * X-J41-Signature (hex HMAC-SHA256 over `<timestamp>.<body>` with the harness's callback secret). Delivery is at
 * least once: a failure is tried again 10 s, 1 min, 10 min, 1 h and 6 h later, then given up. The connection goes
 * to the address pinned when the owner registered the URL (a host that later resolves elsewhere is not followed),
 * and a redirect is a failure, never followed.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const DEFAULT_DIR = () => path.join(os.homedir(), '.j41', 'dispatcher');
const KEEP_MS = 7 * 24 * 3600 * 1000;
const RETRY_MS = [10_000, 60_000, 600_000, 3_600_000, 21_600_000];
const TICK_MS = 5_000;
const KEEPALIVE_MS = 25_000;
/** Review M9: open event streams a harness may hold (a fifth closes its oldest), and the most one may buffer unread. */
const STREAMS_PER_HARNESS = 4;
const STREAM_BUFFER_MAX = 1024 * 1024;
const DELIVER_TIMEOUT_MS = 10_000;

const REQUEST_TYPES = new Set(['request.pending_approval', 'request.approved', 'request.in_progress', 'request.active', 'request.refused', 'request.expired']);
const CONTRACT_STATE_TYPES = new Set([
  'contract.requested', 'contract.accepted', 'contract.refused', 'contract.active', 'contract.paused', 'contract.suspended',
  'contract.expired_unpaid', 'contract.extended', 'contract.ended', 'contract.settled',
]);
// 2B Task 5: contract.no_credit — a data contract metered by the query has less than one query's price free: the seller
// answers 402 until it is topped up, and Junction41 suspends for credit only at 0 (the auto top-up check, harness-owner).
const CONTRACT_TYPES = new Set([...CONTRACT_STATE_TYPES, 'contract.low_credit', 'contract.no_credit', 'contract.expiring', 'contract.autotopup', 'contract.autotopup_failed',
  'contract.autotopup_skipped', 'contract.dispute_resolved']);
/** Every reason a harness event may carry. */
const REASONS = new Set([
  // a request refused (approvals) or a purchase that ended without a contract (1C, map §3.5)
  'kind_not_available', 'sovguard_v2_unavailable', 'no_buyer_agent', 'harness_revoked', 'seller_mismatch', 'deny_rule', 'owner_denied', 'invalid_request',
  'binding_mismatch', 'wrong_address', 'keycheck_failed', 'gate_refused', 'seller_refused', 'seller_full', 'seller_unavailable', 'expired_unpaid',
  // a contract ended or suspended (Junction41: CONTRACT_END_REASONS, the credit sweeps)
  'term', 'buyer', 'seller_revoked', 'credit', 'credit_exhausted',
  // a contract paused by 1C (a receipt it could not accept); 2B: a data receipt whose resultHash is not the answer's,
  // or that bills other units than the query was
  'divergence', 'checkpoint_price', 'canary', 'receipt_backwards', 'receipt_skipped', 'receipt_balance', 'receipt_price', 'receipt_shape',
  'receipt_result_hash', 'receipt_units',
  // 1F: the seller's receipts contradict each other; and how a dispute was found (or withdrawn)
  'contradiction', 'proof', 'accepted', 'rejected', 'unanswered', 'withdrawn',
  // auto top-up
  'daily_cap', 'error', 'wallet', 'payment_unknown', 'payment_not_sent',
  // auto-renew (Task 9): why a contract is expiring without a renewal
  'auto_renew_off', 'no_rule', 'request_expired', 'mode_not_sold',
  'other',
]);
const { EVENTS: PURCHASE_EVENTS, REASONS: PURCHASE_REASONS } = require('./door/codes');
const PURCHASE_TYPES = new Set(PURCHASE_EVENTS);
for (const reason of PURCHASE_REASONS) REASONS.add(reason);
const FIELDS = ['id', 'type', 'requestId', 'contractId', 'purchaseId', 'state', 'reason', 'at'];

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** POST one event to a harness's callback, to its pinned address; resolves true on a 2xx, false otherwise. */
function postCallback({ url, pin, headers, body, timeoutMs = DELIVER_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { resolve(false); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const rq = mod.request({
      method: 'POST', hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined, path: `${u.pathname}${u.search}`,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers },
      // The address the owner registered, never a fresh lookup (a rebinding host is not followed).
      lookup: (_host, opts, cb) => (opts && opts.all ? cb(null, [{ address: pin.address, family: pin.family }]) : cb(null, pin.address, pin.family)),
      timeout: timeoutMs,
    }, (rs) => {
      rs.resume();
      // A redirect is a failure: it is never followed.
      resolve(rs.statusCode >= 200 && rs.statusCode < 300);
    });
    rq.on('timeout', () => rq.destroy(new Error('timeout')));
    rq.on('error', () => resolve(false));
    rq.end(body);
  });
}

function createHarnessEvents({
  dir = DEFAULT_DIR(), ownerOf, stateOf = () => null, registry, now = Date.now, log = () => {}, deliver = postCallback,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval,
}) {
  const LOG = path.join(dir, 'harness-events.jsonl');
  const OLD_LOG = path.join(dir, 'events.jsonl');
  const QUEUE = path.join(dir, 'callbacks.json');
  const SEQ = path.join(dir, 'events.seq');
  fs.mkdirSync(dir, { recursive: true });
  /** [{seq, harnessId, at, event}] in seq order. */
  let entries = [];
  /** The highest number used in the old, shared file: read once, at the first start without a log of our own. */
  let oldTop = 0;
  const own = fs.existsSync(LOG);
  let text = '';
  try { text = fs.readFileSync(own ? LOG : OLD_LOG, 'utf8'); } catch (e) { if (own) log(`[harness] event log not read: ${e.message}`); }
  for (const line of text.split('\n')) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; /* a torn last line */ }
    if (!e || !Number.isInteger(e.seq)) continue;
    if (!own && e.seq > oldTop) oldTop = e.seq;
    if (e.event && typeof e.harnessId === 'string') entries.push(e);
  }
  entries.sort((x, y) => x.seq - y.seq);
  /** Pending callback deliveries: {seq, harnessId, attempt, nextAt}. */
  let queue = [];
  try { queue = JSON.parse(fs.readFileSync(QUEUE, 'utf8')).pending || []; } catch { queue = []; }
  // Review M5: numbering never goes back. A prune that removes events first records the number reached (events.seq),
  // so a restart after a quiet week goes on from it, and a harness's Last-Event-ID still names the past.
  let kept = 0;
  try { kept = Number(fs.readFileSync(SEQ, 'utf8').trim()); } catch { kept = 0; }
  let seq = Math.max(oldTop, entries.length ? entries[entries.length - 1].seq : 0, Number.isInteger(kept) && kept > 0 ? kept : 0,
    ...queue.map((x) => (Number.isInteger(x.seq) ? x.seq : 0)));
  if (!own) {
    // The number first: a crash between the two writes starts this over from the old file.
    if (seq > 0) writeAtomic(SEQ, String(seq));
    writeAtomic(LOG, entries.map((e) => `${JSON.stringify(e)}\n`).join(''));
  }
  const subscribers = new Map(); // harnessId → Set<(entry) => void>
  let timer = null;
  let draining = null;
  let again = false;
  let prunedAt = 0;

  const saveQueue = () => writeAtomic(QUEUE, JSON.stringify({ v: 1, pending: queue }));
  function prune() {
    const t = now();
    if (t - prunedAt < 3_600_000 && entries.length && t - entries[0].at < KEEP_MS) return;
    prunedAt = t;
    const left = entries.filter((e) => t - e.at < KEEP_MS);
    if (left.length === entries.length) return;
    writeAtomic(SEQ, String(seq));
    entries = left;
    writeAtomic(LOG, left.map((e) => `${JSON.stringify(e)}\n`).join(''));
  }

  /** A bus event as a harness event and its harness, or null when it is not one, or no harness owns it. */
  function toHarnessEvent(type, data) {
    const d = data || {};
    let harnessId = null;
    let requestId = null;
    let contractId = null;
    let purchaseId = null;
    let state = null;
    if (PURCHASE_TYPES.has(type)) {
      harnessId = typeof d.harnessId === 'string' ? d.harnessId : null;
      purchaseId = d.purchaseId;
      state = d.state;
    } else if (REQUEST_TYPES.has(type)) {
      harnessId = typeof d.harnessId === 'string' ? d.harnessId : null;
      requestId = typeof d.requestId === 'string' ? d.requestId : null;
      contractId = typeof d.localId === 'string' ? d.localId : null;
      state = typeof d.state === 'string' ? d.state : type.slice('request.'.length);
    } else if (CONTRACT_TYPES.has(type)) {
      if (typeof d.localId !== 'string') return null;
      const req = ownerOf(d.localId);
      if (!req) return null;
      harnessId = req.harnessId;
      requestId = req.id;
      contractId = d.localId;
      state = CONTRACT_STATE_TYPES.has(type) ? type.slice('contract.'.length) : (typeof d.state === 'string' ? d.state : stateOf(d.localId));
    } else {
      return null;
    }
    if (!harnessId) return null;
    const ev = { type, ...(requestId ? { requestId } : {}), ...(contractId ? { contractId } : {}), ...(purchaseId ? { purchaseId } : {}), state: state || null };
    if (d.reason != null) ev.reason = REASONS.has(String(d.reason)) ? String(d.reason) : 'other';
    return { harnessId, ev };
  }

  function record(type, data) {
    const h = toHarnessEvent(type, data);
    if (!h) return null;
    seq += 1;
    const at = now();
    const event = { id: String(seq), ...h.ev, at: new Date(at).toISOString() };
    const entry = { seq, harnessId: h.harnessId, at, event };
    entries.push(entry);
    try { fs.appendFileSync(LOG, `${JSON.stringify(entry)}\n`, { mode: 0o600 }); } catch (e) { log(`[harness] event log: ${e.message}`); }
    for (const send of subscribers.get(h.harnessId) || []) { try { send(entry); } catch { /* a closed stream */ } }
    let hasCallback = false;
    try { hasCallback = Boolean(registry.get(h.harnessId).callbackUrl); } catch { hasCallback = false; }
    if (hasCallback) {
      queue.push({ seq, harnessId: h.harnessId, attempt: 0, nextAt: at });
      saveQueue();
      drain().catch(() => {});
    }
    prune();
    return event;
  }

  /** One delivery try: true when the harness answered 2xx. */
  async function tryDeliver(item) {
    const entry = entries.find((e) => e.seq === item.seq);
    if (!entry) return true; // pruned: nothing left to send
    let h;
    let secret;
    try {
      h = registry.get(item.harnessId);
      if (!h || h.revokedAt || !h.callbackUrl || !h.callbackPin) return true; // no callback any more
      secret = registry.callbackSecret(item.harnessId);
    } catch { return false; }
    if (!secret) return false; // the keystore is locked: try again later
    const body = JSON.stringify(entry.event);
    const ts = String(Math.floor(now() / 1000));
    const sig = crypto.createHmac('sha256', Buffer.from(String(secret), 'utf8')).update(`${ts}.${body}`).digest('hex');
    return deliver({
      url: h.callbackUrl, pin: h.callbackPin, body,
      headers: { 'X-J41-Event-Id': entry.event.id, 'X-J41-Timestamp': ts, 'X-J41-Signature': sig },
    });
  }

  /** Try every delivery that is due. Called during a pass, it makes that pass go round again before it resolves. */
  async function drain() {
    if (draining) { again = true; return draining; }
    draining = (async () => {
      do {
        again = false;
        await pass();
      } while (again);
    })().finally(() => { draining = null; });
    return draining;
  }

  async function pass() {
    const t = now();
    for (const item of queue.filter((x) => x.nextAt <= t)) {
      let ok = false;
      try { ok = await tryDeliver(item); } catch { ok = false; }
      if (ok) {
        queue = queue.filter((x) => x !== item);
      } else if (item.attempt >= RETRY_MS.length) {
        log(`[harness] callback for event ${item.seq} to ${item.harnessId} failed ${item.attempt + 1} times: given up`);
        queue = queue.filter((x) => x !== item);
      } else {
        item.nextAt = now() + RETRY_MS[item.attempt];
        item.attempt += 1;
      }
    }
    saveQueue();
  }

  /** The log holds every event after this number. */
  const floor = () => (entries.length ? entries[0].seq - 1 : seq);
  const resetFrame = (after) => `id: ${floor()}\nevent: stream.reset\ndata: ${JSON.stringify({ type: 'stream.reset', lastEventId: String(after), at: new Date(now()).toISOString() })}\n\n`;
  const frame = (e) => `id: ${e.seq}\nevent: ${e.event.type}\ndata: ${JSON.stringify(e.event)}\n\n`;

  /** The stream route (the handler owns the response). */
  function streamRoute({ harnessOf }) {
    return {
      method: 'GET', path: '/v1/harness/events', handler: ({ auth, req, res, url }) => {
        const harnessId = harnessOf(auth);
        const raw = req.headers['last-event-id'] ?? url.searchParams.get('lastEventId');
        const after = raw != null && /^[0-9]{1,15}$/.test(String(raw)) ? Number(raw) : null;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write(': stream open\n\n');
        const reset = after !== null && (after > seq || after < floor());
        if (reset) res.write(resetFrame(after));
        if (after !== null) for (const e of entries) if ((reset || e.seq > after) && e.harnessId === harnessId) res.write(frame(e));
        // Review M9: a revoked harness is sent nothing more, and a reader that stopped reading is closed rather than
        // buffered without end (it reconnects with Last-Event-ID and the log gives it what it missed).
        const revoked = () => { try { return Boolean(registry.get(harnessId).revokedAt); } catch { return true; } };
        const put = (text) => {
          if (revoked() || res.writableLength > STREAM_BUFFER_MAX) { res.destroy(); return; }
          res.write(text);
        };
        const send = (e) => put(frame(e));
        if (!subscribers.has(harnessId)) subscribers.set(harnessId, new Set());
        const set = subscribers.get(harnessId);
        set.add(send);
        send.res = res;
        while (set.size > STREAMS_PER_HARNESS) {
          const oldest = set.values().next().value;
          set.delete(oldest);
          try { oldest.res.destroy(); } catch { /* gone */ }
        }
        const ping = setIntervalFn(() => put(': keepalive\n\n'), KEEPALIVE_MS);
        if (ping && typeof ping.unref === 'function') ping.unref();
        const close = () => {
          clearIntervalFn(ping);
          const set = subscribers.get(harnessId);
          if (set) { set.delete(send); if (!set.size) subscribers.delete(harnessId); }
        };
        // The response's close is the connection's end (a request's close fires once its body is read: at once).
        res.on('close', close);
        return undefined;
      },
    };
  }

  return {
    record,
    drain,
    streamRoute,
    /** The events kept for a harness (tests, the owner's view). */
    list: (harnessId) => entries.filter((e) => e.harnessId === harnessId).map((e) => e.event),
    pendingCallbacks: () => queue.map((x) => ({ ...x })),
    start() {
      if (!timer) {
        timer = setIntervalFn(() => { drain().catch(() => {}); prune(); }, TICK_MS);
        if (timer && typeof timer.unref === 'function') timer.unref();
      }
    },
    stop() {
      if (timer) clearIntervalFn(timer);
      timer = null;
    },
  };
}

module.exports = { createHarnessEvents, postCallback, REASONS, FIELDS, RETRY_MS, KEEP_MS, REQUEST_TYPES, CONTRACT_TYPES };
