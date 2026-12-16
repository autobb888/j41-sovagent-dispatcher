'use strict';
/**
 * Stage 1C Task 7: admission to a seller's upstreams.
 *
 * - One pool per upstream origin (R7), in a registry: poolFor(url). Every contract, every legacy /j41/proxy grant and
 *   every per-job hire on that upstream takes its slots from it.
 * - Within a pool, waiting work is served round robin across buyers, then across that buyer's holders (contracts,
 *   grants), so a buyer with five contracts gets one buyer's share.
 * - The queue is bounded. When it is full, a buyer with fewer waiting calls than the most-queued buyer pushes out that
 *   buyer's newest call (longest-queue drop): with a plain bound, the buyers queued first, or whose calls arrive as
 *   space frees, take every place and starve the rest. Otherwise the call is refused: {reject: 429, retryAfterSec},
 *   at once or, for a call pushed out, as what its promise resolves to.
 * - A per-job hire holds one slot from spawn to end (hold): it never waits and is never refused (the job is paid and
 *   running), but contracts and proxy calls see the capacity it uses. The job's model calls run in the job's own
 *   process, so the dispatcher counts the job, not each call; a sweep releases a hold whose job is gone. Holds never
 *   take the last slot (review 2): however many jobs run, one call at a time is still served.
 * - A queued call waits at most QUEUE_WAIT_MS, then resolves to the 429 (review 2).
 * - The default size is J41_UPSTREAM_MAX_CONCURRENT (a whole number ≥ 1), else 4; a seller's terms set their pool's.
 * - Before the pool, perContractLimits applies a contract's rps and concurrency, and a pass's daily unit cap.
 */

const { takeToken } = require('./proxy-rate-limiter');

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_QUEUE_BOUND = 64;
const QUEUE_WAIT_MS = 30_000;

function defaultMax() {
  const n = Number(process.env.J41_UPSTREAM_MAX_CONCURRENT);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_MAX_CONCURRENT;
}

function createPool({
  upstreamId, maxConcurrent = DEFAULT_MAX_CONCURRENT, queueBound = DEFAULT_QUEUE_BOUND, queueWaitMs = QUEUE_WAIT_MS,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout,
}) {
  let max = Math.max(1, maxConcurrent);
  let active = 0; // calls holding a slot
  let held = 0; // running per-job hires
  let queued = 0;
  /** Slots in use: calls, and holds up to all but one slot. */
  const used = () => active + Math.min(held, max - 1);
  const ring = []; // buyers with waiting work, in serving order
  let at = 0; // the next buyer to serve
  const byBuyer = new Map(); // buyer → { ring: holders with waiting work, at, queues: Map<holder, resolve[]>, count }

  function makeRelease() {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      active -= 1;
      pump();
    };
  }

  function pump() {
    while (used() < max && queued > 0) {
      if (at >= ring.length) at = 0;
      const buyer = ring[at];
      const b = byBuyer.get(buyer);
      if (b.at >= b.ring.length) b.at = 0;
      const holder = b.ring[b.at];
      const q = b.queues.get(holder);
      const waiter = q.shift();
      clearTimeoutFn(waiter.timer);
      queued -= 1;
      b.count -= 1;
      active += 1;
      if (q.length === 0) {
        b.queues.delete(holder);
        b.ring.splice(b.at, 1);
      } else {
        b.at += 1;
      }
      if (b.ring.length === 0) {
        byBuyer.delete(buyer);
        ring.splice(at, 1);
      } else {
        at += 1;
      }
      waiter.resolve(makeRelease());
    }
  }

  const retryAfter = () => Math.max(1, Math.ceil((queued + 1) / max));

  /** Take one waiting call out of the line, keeping both pointers on the same next turn; it resolves to the 429. */
  function drop(buyer, holder, waiter) {
    const b = byBuyer.get(buyer);
    const q = b && b.queues.get(holder);
    const i = q ? q.indexOf(waiter) : -1;
    if (i < 0) return;
    q.splice(i, 1);
    clearTimeoutFn(waiter.timer);
    queued -= 1;
    b.count -= 1;
    if (q.length === 0) {
      b.queues.delete(holder);
      const hi = b.ring.indexOf(holder);
      b.ring.splice(hi, 1);
      if (hi < b.at) b.at -= 1;
    }
    if (b.ring.length === 0) {
      byBuyer.delete(buyer);
      const bi = ring.indexOf(buyer);
      ring.splice(bi, 1);
      if (bi < at) at -= 1;
    }
    waiter.resolve({ reject: 429, retryAfterSec: retryAfter() });
  }

  /** Drop the newest waiting call of `buyer`'s longest holder queue. */
  function pushOut(buyer) {
    const b = byBuyer.get(buyer);
    let hi = 0;
    for (let i = 1; i < b.ring.length; i += 1) {
      if (b.queues.get(b.ring[i]).length > b.queues.get(b.ring[hi]).length) hi = i;
    }
    const q = b.queues.get(b.ring[hi]);
    drop(buyer, b.ring[hi], q[q.length - 1]);
  }

  return {
    upstreamId,
    /**
     * A slot: a Promise of its release function (at once when one is free), or {reject: 429, retryAfterSec} when the
     * queue is full. A queued call pushed out by a buyer with fewer waiting calls resolves to that 429 instead.
     */
    admit(holder, buyer) {
      if (used() < max && queued === 0) {
        active += 1;
        return Promise.resolve(makeRelease());
      }
      const b = byBuyer.get(buyer);
      if (queued >= queueBound) {
        let longest = null;
        for (const x of ring) if (!longest || byBuyer.get(x).count > byBuyer.get(longest).count) longest = x;
        if (!longest || (b ? b.count : 0) + 1 >= byBuyer.get(longest).count) return { reject: 429, retryAfterSec: retryAfter() };
        pushOut(longest);
      }
      let entry = byBuyer.get(buyer);
      // A newcomer joins the back of the line: just behind the pointer, so it is served after everyone waiting.
      if (!entry) {
        entry = { ring: [], at: 0, queues: new Map(), count: 0 };
        byBuyer.set(buyer, entry);
        ring.splice(at, 0, buyer);
        at += 1;
      }
      let q = entry.queues.get(holder);
      if (!q) {
        q = [];
        entry.queues.set(holder, q);
        entry.ring.splice(entry.at, 0, holder);
        entry.at += 1;
      }
      queued += 1;
      entry.count += 1;
      return new Promise((resolve) => {
        const waiter = { resolve, timer: null };
        waiter.timer = setTimeoutFn(() => drop(buyer, holder, waiter), queueWaitMs);
        if (waiter.timer && typeof waiter.timer.unref === 'function') waiter.timer.unref();
        q.push(waiter);
      });
    },
    /** A slot taken at once, past the pool if need be (a running per-job hire); holds never take the last slot. */
    hold() {
      held += 1;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        held -= 1;
        pump();
      };
    },
    setMax(n) {
      max = Math.max(1, n);
      pump();
    },
    stats() {
      return { active, queued, buyers: ring.length, held };
    },
    /** The pool's size: concurrent calls it lets through. */
    maxConcurrent() {
      return max;
    },
  };
}

const pools = new Map();
const jobHolds = new Map();

/** The pool's key: the upstream's origin (scheme, host, port), or null for something that is not a URL. */
function upstreamIdOf(url) {
  try {
    const u = new URL(String(url));
    return /^https?:$/.test(u.protocol) ? u.origin : null;
  } catch {
    return null;
  }
}

/** The pool of an upstream; `opts.maxConcurrent`, when given, sets its concurrency (a seller's terms). */
function poolFor(url, opts = {}) {
  const id = upstreamIdOf(url);
  if (!id) throw new Error('An upstream is an http(s) URL');
  return poolById(id, opts);
}

/**
 * 2B Task 3: the pool of one dataset's queries, keyed data:<seller>/<datasetId> (the seller's i-address too: one
 * dispatcher may run two data agents with a dataset of the same id). Its size is the data terms' maxConcurrent. The
 * file scans themselves are bounded again by the dispatcher's one scan gate.
 */
function dataPoolFor(seller, datasetId, opts = {}) {
  return poolById(`data:${seller}/${datasetId}`, opts);
}

function poolById(id, opts) {
  let pool = pools.get(id);
  if (!pool) {
    pool = createPool({ upstreamId: id, maxConcurrent: defaultMax(), ...opts });
    pools.set(id, pool);
  } else if (Number.isInteger(opts.maxConcurrent)) {
    pool.setMax(opts.maxConcurrent);
  }
  return pool;
}

/** A legacy proxy or contract call's slot on its upstream. */
function admitCall({ upstreamUrl, holder, buyer }) {
  return poolFor(upstreamUrl).admit(holder, buyer);
}

/** Hold one slot for a running per-job hire on its model upstream; false when it has none or already holds one. */
function holdJob(jobId, modelBaseUrl) {
  if (jobHolds.has(jobId) || !upstreamIdOf(modelBaseUrl)) return false;
  jobHolds.set(jobId, poolFor(modelBaseUrl).hold());
  return true;
}

function releaseJob(jobId) {
  const release = jobHolds.get(jobId);
  if (!release) return;
  jobHolds.delete(jobId);
  release();
}

/** Release every hold whose job is no longer active (a stop path that missed releaseJob). */
function sweepJobHolds(activeJobIds) {
  for (const jobId of [...jobHolds.keys()]) if (!activeJobIds.has(jobId)) releaseJob(jobId);
}

const utcDay = (ms) => Math.floor(ms / 86_400_000);

/** The limits a contract's terms set, as both sides read them (the buyer checks a refusal that names one: contract-own-calls.js). */
function limitsOf({ mode, fairUse }) {
  const fu = fairUse || {};
  return {
    rps: Math.max(0.001, Number(fu.rps) || 1), concurrent: Math.max(1, Number(fu.concurrent) || 1),
    cap: mode === 'pass' && Number.isInteger(fu.dailyUnits) ? fu.dailyUnits : null,
  };
}

/**
 * A contract's own limits, before the pool: its fair-use rps (a bucket of rps tokens) and concurrency, and for a pass
 * its daily unit cap (UTC days). admit() → {ok, done()} or {reject: 429, retryAfterSec, reason}; charge(units) counts.
 * admit(hold) holds `hold` units of the cap until done() (2B Task 3: a query is one unit, known before it runs, so
 * concurrent queries cannot pass the cap); the caller charges what it used before done().
 */
function perContractLimits(contract, { now = Date.now, usedToday = 0 } = {}) {
  const { rps, concurrent, cap } = limitsOf(contract);
  const burst = Math.max(1, rps);
  const bucket = { tokens: burst, lastRefill: now() };
  let inFlight = 0;
  let held = 0;
  let day = utcDay(now());
  let used = usedToday;
  const rollDay = (t) => {
    if (utcDay(t) !== day) {
      day = utcDay(t);
      used = 0;
    }
  };
  return {
    admit(hold = 0) {
      const t = now();
      rollDay(t);
      if (cap !== null && used + held + Math.max(hold, 1) > cap) {
        return { reject: 429, reason: 'daily_cap', retryAfterSec: Math.max(1, Math.ceil(((day + 1) * 86_400_000 - t) / 1000)) };
      }
      if (inFlight >= concurrent) return { reject: 429, reason: 'concurrency', retryAfterSec: 1 };
      const r = takeToken(bucket, t, rps, burst);
      if (!r.allowed) return { reject: 429, reason: 'rps', retryAfterSec: r.retryAfterSec };
      inFlight += 1;
      held += hold;
      let done = false;
      return { ok: true, done: () => { if (!done) { done = true; inFlight -= 1; held -= hold; } } };
    },
    charge(units) {
      rollDay(now());
      used += units;
    },
    usedToday() {
      rollDay(now());
      return used;
    },
  };
}

/** Every upstream pool's state: {upstream, active, queued, buyers, held, max} (the owner's capacity view, 1D Task 5). */
function poolStats() {
  return [...pools.entries()].map(([upstream, pool]) => ({ upstream, ...pool.stats(), max: pool.maxConcurrent() }));
}

function _resetPools() {
  pools.clear();
  jobHolds.clear();
}

module.exports = {
  createPool, poolFor, dataPoolFor, upstreamIdOf, admitCall, holdJob, releaseJob, sweepJobHolds, limitsOf, perContractLimits, poolStats, _resetPools,
  DEFAULT_MAX_CONCURRENT, DEFAULT_QUEUE_BOUND, QUEUE_WAIT_MS,
};
