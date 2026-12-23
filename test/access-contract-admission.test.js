'use strict';
// Stage 1C Task 7: one pool per upstream shared by every path (R7), round robin across buyers then holders, a bounded
// queue, and per-contract limits before the pool. Simulations run on fake time.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const adm = require('../src/access-contract-admission');

const flush = () => new Promise((r) => setImmediate(r));

/** A discrete-event simulation: callers arrive on schedule, each admitted call holds its slot for `serviceMs`. */
async function simulate({ pool, callers, seconds, serviceMs }) {
  const events = [];
  const at = (t, fn) => events.push({ t, fn });
  const served = new Map(callers.map((c) => [c.name, 0]));
  let maxQueued = 0;
  for (const c of callers) {
    for (let t = c.phaseMs; t < seconds * 1000; t += 1000 / c.rps) {
      at(t, () => {
        const r = pool.admit(c.holder, c.buyer);
        if (!(r instanceof Promise)) return;
        r.then((release) => {
          if (typeof release !== 'function') return; // pushed out: a 429
          at(now + serviceMs, () => { served.set(c.name, served.get(c.name) + 1); release(); });
        });
      });
    }
  }
  let now = 0;
  while (events.length) {
    events.sort((a, b) => a.t - b.t);
    const e = events.shift();
    now = e.t;
    e.fn();
    await flush();
    maxQueued = Math.max(maxQueued, pool.stats().queued);
  }
  return { served, maxQueued };
}

test('review focus 1: 50 contracts at 5 rps on a pool of 4, with legacy proxy traffic, all served fairly within the bound', async () => {
  const pool = adm.createPool({ upstreamId: 'https://up.example', maxConcurrent: 4, queueBound: 100 });
  const callers = [];
  for (let i = 0; i < 50; i += 1) callers.push({ name: `c${i}`, holder: `contract:${i}`, buyer: `buyer${i}`, rps: 5, phaseMs: i * 4 });
  for (let i = 0; i < 5; i += 1) callers.push({ name: `legacy${i}`, holder: `proxy:${i}`, buyer: `lbuyer${i}`, rps: 2, phaseMs: 1 + i * 37 });
  const { served, maxQueued } = await simulate({ pool, callers, seconds: 60, serviceMs: 200 });
  const total = [...served.values()].reduce((a, b) => a + b, 0);
  const fair = total / callers.length;
  for (let i = 0; i < 50; i += 1) {
    const n = served.get(`c${i}`);
    assert.ok(n > 0, `contract ${i} got nothing`);
    assert.ok(n >= fair / 2 && n <= fair * 2, `contract ${i}: ${n} against a fair share of ${fair.toFixed(1)}`);
  }
  assert.ok(maxQueued <= 100, `the queue reached ${maxQueued}`);
  assert.ok(total >= 60 * 4 * (1000 / 200) * 0.95, `the pool stayed busy (${total})`);
});

test('a buyer with 5 contracts does not get 5x the share of a buyer with 1', async () => {
  const pool = adm.createPool({ upstreamId: 'u', maxConcurrent: 1, queueBound: 50 });
  const callers = [];
  for (let i = 0; i < 5; i += 1) callers.push({ name: `a${i}`, holder: `contract:a${i}`, buyer: 'A', rps: 5, phaseMs: i * 7 });
  callers.push({ name: 'b', holder: 'contract:b', buyer: 'B', rps: 5, phaseMs: 3 });
  const { served } = await simulate({ pool, callers, seconds: 60, serviceMs: 100 });
  const a = [0, 1, 2, 3, 4].reduce((s, i) => s + served.get(`a${i}`), 0);
  const b = served.get('b');
  assert.ok(b > 0 && a / b < 1.3, `buyer A ${a} against buyer B ${b}`);
  for (let i = 0; i < 5; i += 1) assert.ok(served.get(`a${i}`) > 0, 'round robin reaches each of A\'s contracts');
});

test('a full queue returns 429 with a Retry-After; a buyer with fewer waiting calls pushes out the longest queue\'s newest', async () => {
  const pool = adm.createPool({ upstreamId: 'u', maxConcurrent: 1, queueBound: 3 });
  assert.ok(pool.admit('h1', 'A') instanceof Promise, 'a free slot');
  const b = [pool.admit('hb', 'B'), pool.admit('hb', 'B'), pool.admit('hb', 'B')];
  for (const q of b) assert.ok(q instanceof Promise);
  const sameBuyer = pool.admit('hb2', 'B');
  assert.equal(sameBuyer.reject, 429, 'the longest queue cannot push itself out');
  assert.ok(Number.isInteger(sameBuyer.retryAfterSec) && sameBuyer.retryAfterSec >= 1);
  const c1 = pool.admit('hc', 'C');
  assert.ok(c1 instanceof Promise, 'C has fewer waiting calls than B');
  assert.deepEqual(await b[2], { reject: 429, retryAfterSec: 3 }, 'B\'s newest call is pushed out');
  assert.deepEqual(pool.stats(), { active: 1, queued: 3, buyers: 2, held: 0 });
  assert.equal(pool.admit('hc', 'C').reject, 429, 'C (1 waiting, then 2) does not push out B (2)');
});

test('releasing in any order never leaks a slot (1,000 random sequences)', async () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let run = 0; run < 1000; run += 1) {
    const max = 1 + rnd(4);
    const pool = adm.createPool({ upstreamId: 'u', maxConcurrent: max, queueBound: 1 + rnd(8) });
    const releases = [];
    let holds = 0;
    for (let step = 0; step < 30; step += 1) {
      const k = rnd(10);
      if (k < 5) {
        const r = pool.admit(`h${rnd(4)}`, `b${rnd(3)}`);
        if (r instanceof Promise) r.then((rel) => { if (typeof rel === 'function') releases.push(rel); });
      } else if (k < 6) {
        releases.push(pool.hold(`job${step}`));
        holds += 1;
      } else if (releases.length) {
        const rel = releases.splice(rnd(releases.length), 1)[0];
        rel();
        if (rnd(2)) rel();
      }
      await Promise.resolve();
      const s = pool.stats();
      assert.ok(s.active >= 0 && s.queued >= 0);
      assert.ok(s.active <= max + holds, 'only a hold may go past the pool');
    }
    for (let i = 0; i < 200 && (releases.length || pool.stats().queued); i += 1) {
      while (releases.length) releases.pop()();
      await Promise.resolve();
      await Promise.resolve();
    }
    assert.deepEqual(pool.stats(), { active: 0, queued: 0, buyers: 0, held: 0 }, `run ${run}`);
  }
});

test('perContractLimits: the contract\'s rps and concurrency, and a pass\'s daily unit cap', () => {
  let t = Date.UTC(2026, 11, 14, 23, 59, 0);
  const lim = adm.perContractLimits({ mode: 'metered_term', fairUse: { rps: 2, concurrent: 1, dailyUnits: 10 } }, { now: () => t });
  const a = lim.admit();
  assert.equal(a.ok, true);
  assert.equal(lim.admit().reason, 'concurrency');
  a.done();
  a.done();
  const b = lim.admit();
  assert.equal(b.ok, true);
  assert.equal(lim.admit().reason, 'concurrency', 'a second done() frees nothing');
  b.done();
  const c = lim.admit();
  assert.equal(c.reject, 429);
  assert.equal(c.reason, 'rps');
  t += 500;
  const d = lim.admit();
  assert.equal(d.ok, true, 'the bucket refills at rps');
  d.done();
  lim.charge(1000);
  t += 1000;
  assert.equal(lim.admit().ok, true, 'a metered contract has no daily cap');
  const pass = adm.perContractLimits({ mode: 'pass', fairUse: { rps: 100, concurrent: 5, dailyUnits: 10 } }, { now: () => t });
  pass.charge(10);
  const capped = pass.admit();
  assert.equal(capped.reason, 'daily_cap');
  assert.equal(capped.retryAfterSec, 59, 'until UTC midnight');
  t += 60_000;
  assert.equal(pass.admit().ok, true, 'a new UTC day starts the count again');
});

test('a legacy proxy call and a per-job model call take slots from the same pool as a contract call', async () => {
  adm._resetPools();
  const pool = adm.poolFor('https://API.example.com:443/v1', { maxConcurrent: 3 });
  assert.equal(adm.poolFor('https://api.example.com/v1/chat/completions'), pool, 'one pool per upstream origin');
  const contract = await pool.admit('contract:n1', 'B1');
  const legacy = await adm.admitCall({ upstreamUrl: 'https://api.example.com/v1/chat/completions', holder: 'proxy:agent:B2', buyer: 'B2' });
  assert.equal(adm.holdJob('job-1', 'https://api.example.com/v1', 'B3'), true);
  assert.equal(adm.holdJob('job-1', 'https://api.example.com/v1', 'B3'), false, 'one hold per job');
  assert.deepEqual([pool.stats().active, pool.stats().held], [2, 1]);
  const waiting = pool.admit('contract:n2', 'B4');
  assert.ok(waiting instanceof Promise, 'the pool is full: the next contract call waits');
  adm.releaseJob('job-1');
  adm.releaseJob('job-1');
  const r = await waiting;
  assert.equal(pool.stats().active, 3);
  adm.holdJob('job-2', 'https://api.example.com/v1', 'B5');
  adm.sweepJobHolds(new Set(['job-3']));
  assert.equal(pool.stats().active, 3, 'a hold whose job is gone is released by the sweep');
  for (const rel of [contract, legacy, r]) rel();
  assert.equal(pool.stats().active, 0);
  assert.equal(adm.holdJob('job-4', '', 'B6'), false, 'no model upstream, no hold');
  assert.equal(adm.holdJob('job-1', 'https://api.example.com/v1', 'B3'), true, 'a released job id may hold again');
  adm.releaseJob('job-1');
  const small = adm.poolFor('https://small.example', { maxConcurrent: 1 });
  await small.admit('h', 'A');
  assert.ok(small.admit('h', 'A') instanceof Promise);
  assert.equal(small.stats().queued, 1);
  adm.poolFor('https://small.example', { maxConcurrent: 2 });
  assert.equal(small.stats().queued, 0, 'a seller\'s terms raise the pool, and the waiting call is served');
});

const tick = () => new Promise((r) => setImmediate(r));

/** Records each served call (or its push-out) and releases slots one at a time, on demand. */
function tracker() {
  const served = [];
  let current = null;
  return {
    served,
    track(name, p) {
      p.then((rel) => {
        if (typeof rel === 'function') { served.push(name); current = rel; } else served.push(`${name}:429`);
      });
    },
    async next() { const r = current; current = null; r(); await tick(); },
  };
}

test('within a buyer its holders take turns, and a new holder joins at the back', async () => {
  const pool = adm.createPool({ upstreamId: 'u', maxConcurrent: 1, queueBound: 20 });
  const first = await pool.admit('x', 'X');
  const t = tracker();
  t.track('h1', pool.admit('h1', 'A'));
  t.track('h1', pool.admit('h1', 'A'));
  t.track('h2', pool.admit('h2', 'A'));
  first();
  await tick();
  assert.deepEqual(t.served, ['h1']);
  t.track('h3', pool.admit('h3', 'A')); // h2 and h1 were waiting: h3 goes after both
  for (let i = 0; i < 3; i += 1) await t.next();
  assert.deepEqual(t.served, ['h1', 'h2', 'h1', 'h3']);
});

test('a push-out that removes a holder ahead of the pointer keeps the turn order', async () => {
  const pool = adm.createPool({ upstreamId: 'u', maxConcurrent: 1, queueBound: 3 });
  const first = await pool.admit('x', 'X');
  const t = tracker();
  t.track('h1', pool.admit('h1', 'A'));
  t.track('h1', pool.admit('h1', 'A'));
  t.track('h2', pool.admit('h2', 'A'));
  first();
  await tick(); // h1 served; A's next turn is h2
  t.track('h3', pool.admit('h3', 'A')); // A waits with h1, h3, h2: the queue is full
  t.track('c', pool.admit('c', 'C')); // C pushes out A's h1 call (ahead of the pointer)
  await tick();
  assert.deepEqual(t.served, ['h1', 'h1:429']);
  for (let i = 0; i < 3; i += 1) await t.next();
  assert.deepEqual(t.served, ['h1', 'h1:429', 'h2', 'c', 'h3']);
});

test('the proxy handler and the CLI take and release slots', () => {
  const proxy = fs.readFileSync(path.join(__dirname, '..', 'src', 'proxy-handler.js'), 'utf8');
  assert.match(proxy, /admitCall\(\{ upstreamUrl: upstreamUrl\.href/);
  assert.match(proxy, /if \(typeof slot !== 'function'\) \{\n    refundOnce\(\);\n    releaseOnce\(\);\n    res\.writeHead\(429, \{ 'Content-Type': 'application\/json', 'Retry-After': String\(slot\.retryAfterSec\) \}\)/);
  assert.match(proxy, /\}\)\.finally\(slot\);\n\}\n/, 'the slot is released when the gated call ends, however it ends');
  const cli = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  assert.equal((cli.match(/holdJob\(job\.id, /g) || []).length, 2, 'both spawn paths hold a slot');
  assert.equal((cli.match(/releaseJob\(jobId\)/g) || []).length, 4, 'every active.delete releases it, and so does the end of a sealed hire\'s worker');
  assert.match(cli, /sweepJobHolds\(new Set\(\[\.\.\.state\.active\.keys\(\), \.\.\.\(state\.sealedHires\?\.workingOn\(\) \?\? \[\]\)\]\)\)/);
});

test('review 2: running jobs never take the last slot, so proxy and contract calls are still served', async () => {
  const pool = adm.createPool({ upstreamId: 'u', maxConcurrent: 2 });
  const holds = [pool.hold(), pool.hold(), pool.hold()];
  const slot = pool.admit('c1', 'B1');
  assert.equal(typeof (await slot), 'function', 'one slot is always left for calls');
  assert.deepEqual(pool.stats(), { active: 1, queued: 0, buyers: 0, held: 3 });
  const waiting = pool.admit('c2', 'B2');
  assert.equal(pool.stats().queued, 1);
  holds.forEach((h) => h());
  await flush();
  assert.equal(typeof (await waiting), 'function', 'released holds give their slots back');
});

test('review 2: a queued call waits at most 30 s, then is refused with Retry-After; the line keeps its order', async () => {
  const timers = [];
  const pool = adm.createPool({ upstreamId: 'u', maxConcurrent: 1,
    setTimeoutFn: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { t.cleared = true; } });
  const first = await pool.admit('x', 'X');
  const order = [];
  const track = (name, p) => p.then((r) => { order.push(typeof r === 'function' ? name : `${name}:${r.reject}`); if (typeof r === 'function') r(); });
  track('a', pool.admit('a', 'A'));
  track('b', pool.admit('b', 'B'));
  track('c', pool.admit('c', 'C'));
  assert.deepEqual(timers.map((t) => t.ms), [30_000, 30_000, 30_000]);
  timers[1].fn(); // B has waited 30 s
  await flush();
  assert.deepEqual(order, ['b:429']);
  assert.deepEqual(pool.stats(), { active: 1, queued: 2, buyers: 2, held: 0 });
  first();
  await flush(); await flush();
  assert.deepEqual(order, ['b:429', 'a', 'c']);
  assert.equal(timers[0].cleared && timers[2].cleared, true, 'a served call\'s timer is cleared');
});

test('review 2: the default pool size comes from J41_UPSTREAM_MAX_CONCURRENT', () => {
  adm._resetPools();
  const was = process.env.J41_UPSTREAM_MAX_CONCURRENT;
  try {
    process.env.J41_UPSTREAM_MAX_CONCURRENT = '9';
    const pool = adm.poolFor('https://big.example/v1');
    for (let i = 0; i < 9; i += 1) pool.admit(`h${i}`, `B${i}`);
    assert.deepEqual(pool.stats(), { active: 9, queued: 0, buyers: 0, held: 0 });
    for (const bad of ['lots', '-3', '2.5', '0']) {
      process.env.J41_UPSTREAM_MAX_CONCURRENT = bad;
      const fallback = adm.poolFor(`https://other-${bad.replace(/\W/g, '')}.example/v1`);
      for (let i = 0; i < 5; i += 1) fallback.admit(`h${i}`, `B${i}`);
      assert.equal(fallback.stats().active, 4, `${bad}: not a whole number ≥ 1, so the default 4`);
    }
  } finally {
    if (was === undefined) delete process.env.J41_UPSTREAM_MAX_CONCURRENT; else process.env.J41_UPSTREAM_MAX_CONCURRENT = was;
    adm._resetPools();
  }
});

test('review 2: a timed-out buyer ahead of the pointer leaves the next turn where it was', async () => {
  const timers = [];
  const pool = adm.createPool({ upstreamId: 'u', maxConcurrent: 1,
    setTimeoutFn: (fn, ms) => { const t = { fn, ms, unref() {} }; timers.push(t); return t; }, clearTimeoutFn: () => {} });
  const first = await pool.admit('x', 'X');
  const order = [];
  let current = null;
  const track = (name, p) => p.then((r) => { if (typeof r === 'function') { order.push(name); current = r; } else order.push(`${name}:429`); });
  track('a1', pool.admit('a', 'A'));
  track('a2', pool.admit('a', 'A'));
  track('b1', pool.admit('b', 'B'));
  track('c1', pool.admit('c', 'C'));
  first();
  await flush();
  assert.deepEqual(order, ['a1'], 'A served; B has the next turn');
  timers[1].fn(); // a2 times out: A leaves the line from ahead of the pointer
  await flush();
  for (let i = 0; i < 2; i += 1) { current(); await flush(); }
  assert.deepEqual(order, ['a1', 'a2:429', 'b1', 'c1']);
});
