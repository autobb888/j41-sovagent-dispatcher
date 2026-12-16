'use strict';
// Stage 1D Task 7: the harness event stream and signed callbacks (spec §5.2, R5; review focus 3).
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-hev-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { createHarnessEvents, postCallback, REASONS, FIELDS, RETRY_MS } = require('../src/harness-events');
const { createFrontDoor } = require('../src/harness-frontdoor');
const { startControlApi } = require('../src/control-api');
const { SELLER, TERMS_HASH } = require('./helpers/seller-world');
const { TERMS } = require('./helpers/buyer-world');

const T0 = new Date(2026, 11, 14, 10, 0, 0).getTime();
const flush = () => new Promise((r) => setImmediate(r));
const L1 = 'a1'.repeat(32);
const L2 = 'b2'.repeat(32);

/** A server that records what reaches it and answers with `status` (and a Location for a redirect). */
async function sink(status = 200, location = null) {
  const got = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      got.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(status, location ? { Location: location } : {});
      res.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { got, port: srv.address().port, close: () => new Promise((r) => srv.close(r)) };
}

function eventsWith({ registry, owners = { [L1]: { id: 'req_1', harnessId: 'h1' }, [L2]: { id: 'req_2', harnessId: 'h2' } }, deliver, clock = { t: T0 } } = {}) {
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'ev-'));
  const ev = createHarnessEvents({
    dir, ownerOf: (l) => owners[l] || null, stateOf: () => 'active', now: () => clock.t, log: () => {},
    registry: registry || { get: () => ({ callbackUrl: null }), callbackSecret: () => null }, ...(deliver ? { deliver } : {}),
  });
  return { ev, dir, clock };
}

test('an event carries IDs and states only: no field outside the allowlist, and every reason from the enum', () => {
  const { ev } = eventsWith();
  const out = [
    ev.record('request.refused', { requestId: 'req_9', harnessId: 'h1', state: 'refused', reason: 'deny_rule', purpose: 'secret', seller_: {} }),
    ev.record('request.pending_approval', { requestId: 'req_9', harnessId: 'h1', state: 'pending_approval' }),
    ev.record('contract.active', { localId: L1, contractId: 'c-1', state: 'active', reason: null }),
    ev.record('contract.ended', { localId: L1, contractId: 'c-1', state: 'ended', reason: 'some <b>free</b> text' }),
    ev.record('contract.low_credit', { localId: L1, contractId: 'c-1', balance: '0.1', deposits: '10', pct: 1 }),
    ev.record('contract.autotopup', { localId: L1, contractId: 'c-1', amount: '1' }),
    ev.record('contract.autotopup_failed', { localId: L1, contractId: 'c-1', reason: 'gate_refused' }),
    ev.record('contract.paused', { localId: L1, contractId: 'c-1', state: 'paused', reason: 'divergence' }),
    // 2B Task 4: a data receipt whose resultHash is not the answer's.
    ev.record('contract.paused', { localId: L1, contractId: 'c-1', state: 'paused', reason: 'receipt_result_hash' }),
    // 2B Task 4 fix round 1: a data receipt that bills other units than the query was.
    ev.record('contract.paused', { localId: L1, contractId: 'c-1', state: 'paused', reason: 'receipt_units' }),
  ];
  for (const e of out) {
    assert.ok(e, 'recorded');
    for (const k of Object.keys(e)) assert.ok(FIELDS.includes(k), `field ${k} in ${e.type}`);
    if ('reason' in e) assert.ok(REASONS.has(e.reason), `reason ${e.reason}`);
    assert.ok('state' in e);
  }
  assert.equal(out[3].reason, 'other', 'free text becomes other');
  assert.equal(out[8].reason, 'receipt_result_hash', 'the resultHash pause is carried as itself, not as other');
  assert.equal(out[9].reason, 'receipt_units', 'a data receipt billing other units is carried as itself');
  assert.equal(out[4].state, 'active');
  assert.equal(out[2].contractId, L1, 'the contract is named by its localId');
  assert.equal(out[2].requestId, 'req_1');
  assert.ok(!JSON.stringify(out).includes('secret') && !JSON.stringify(out).includes('0.1'));
  assert.equal(ev.record('contract.outcome', { localId: L1, outcome: 'active' }), null, 'internal events are not harness events');
  assert.equal(ev.record('contract.active', { localId: 'ff'.repeat(32), state: 'active' }), null, 'a contract no harness bought');
  assert.equal(ev.record('approval.pause', { localId: L1 }), null);
});

/** Open the stream; resolve with the first `n` events, then close. */
function readStream(port, token, n, lastEventId = null) {
  return new Promise((resolve, reject) => {
    const got = [];
    const rq = http.get({ host: '127.0.0.1', port, path: '/v1/harness/events', headers: { Authorization: `Bearer ${token}`, ...(lastEventId != null ? { 'Last-Event-ID': String(lastEventId) } : {}) } }, (rs) => {
      if (rs.statusCode !== 200) { rs.resume(); resolve({ status: rs.statusCode, events: [] }); return; }
      let buf = '';
      rs.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = block.split('\n').find((l) => l.startsWith('data: '));
          const id = block.split('\n').find((l) => l.startsWith('id: '));
          if (data) got.push({ sseId: id && id.slice(4), ...JSON.parse(data.slice(6)) });
          if (got.length >= n) { rq.destroy(); resolve({ status: 200, events: got }); return; }
        }
      });
    });
    rq.on('error', (e) => { if (got.length >= n) return; reject(e); });
  });
}

function door({ clock = { t: T0 } } = {}) {
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'fd-'));
  const svc = { id: 'svc-model-1', name: 'Model One', verusId: SELLER, serviceType: 'api-endpoint', sovguard: false, termsHash: TERMS_HASH, contractTerms: TERMS, currency: 'VRSCTEST', models: ['m'] };
  const fd = createFrontDoor({
    dir, agentIds: () => ['agent-b'], makeEngine: () => null,
    publicClient: { getService: async (id) => (id === svc.id ? svc : null), getSellerRecord: async () => ({}) },
    emit: () => {}, now: () => clock.t, log: () => {},
  });
  fd.start();
  return { fd, dir, clock };
}

async function serve(fd) {
  const api = startControlApi({}, {}, { port: 0, routes: fd.routes, harnessByToken: fd.registry.byToken });
  await new Promise((res) => api.server.once('listening', res));
  return { api, port: api.server.address().port, close: () => new Promise((r) => { api.server.closeAllConnections?.(); api.server.close(r); }) };
}

// 2B Task 5: data is bought now (with a datasetId); compute is refused at once.
const refusedAsk = (alias) => ({ kind: 'compute', seller: SELLER, listingId: 'svc-model-1', mode: 'pass', term: 30, budget: '1', alias });

test('a reconnect with Last-Event-ID gets exactly the missed events; another harness\'s events are never sent', async () => {
  const d = door();
  const a = await d.fd.registry.addHarness({ name: 'alpha' });
  const b = await d.fd.registry.addHarness({ name: 'beta' });
  const s = await serve(d.fd);
  try {
    // Requests refused at once still make events (kind_not_available): two for alpha, one for beta.
    const live = readStream(s.port, a.token, 2);
    await flush();
    await new Promise((r) => setTimeout(r, 50));
    const r1 = await d.fd.approvals.submit(a.harness.id, refusedAsk('one'));
    await d.fd.approvals.submit(b.harness.id, refusedAsk('b'));
    const r2 = await d.fd.approvals.submit(a.harness.id, refusedAsk('two'));
    const first = await live;
    assert.deepEqual(first.events.map((e) => [e.type, e.requestId, e.reason]), [['request.refused', r1.requestId, 'kind_not_available'], ['request.refused', r2.requestId, 'kind_not_available']]);
    const lastSeen = first.events[1].sseId;
    // Missed while disconnected: alpha's third and fourth, and beta's second.
    const r3 = await d.fd.approvals.submit(a.harness.id, refusedAsk('three'));
    await d.fd.approvals.submit(b.harness.id, refusedAsk('b2'));
    const r4 = await d.fd.approvals.submit(a.harness.id, refusedAsk('four'));
    const again = await readStream(s.port, a.token, 2, lastSeen);
    assert.deepEqual(again.events.map((e) => e.requestId), [r3.requestId, r4.requestId], 'exactly the missed ones');
    assert.ok(again.events.every((e) => e.id === e.sseId));
    // Beta, replaying from the start, sees only its own two.
    const bees = await readStream(s.port, b.token, 2, 0);
    assert.ok(bees.events.every((e) => !([r1, r2, r3, r4].map((x) => x.requestId).includes(e.requestId))));
    assert.equal(d.fd.events.list(b.harness.id).length, 2);
    // The owner's token is not a harness.
    assert.equal((await readStream(s.port, s.api.token, 1)).status, 403);
  } finally {
    await s.close();
    d.fd.stop();
  }
});

test('the log keeps 7 days and survives a restart; numbering continues', () => {
  const clock = { t: T0 };
  const { ev, dir } = eventsWith({ clock });
  ev.record('contract.active', { localId: L1, state: 'active' });
  clock.t += 7 * 24 * 3600 * 1000 - 1;
  ev.record('contract.ended', { localId: L1, state: 'ended', reason: 'term' });
  assert.equal(ev.list('h1').length, 2);
  clock.t += 2;
  ev.record('contract.settled', { localId: L1, state: 'settled' });
  assert.deepEqual(ev.list('h1').map((e) => e.type), ['contract.ended', 'contract.settled'], 'the 7-day-old event is gone');
  const again = createHarnessEvents({ dir, ownerOf: () => ({ id: 'req_1', harnessId: 'h1' }), registry: { get: () => ({}) }, now: () => clock.t });
  assert.deepEqual(again.list('h1').map((e) => e.id), ['2', '3']);
  assert.equal(again.record('contract.active', { localId: L1, state: 'active' }).id, '4');
  assert.equal(fs.statSync(path.join(dir, 'harness-events.jsonl')).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(dir, 'events.jsonl')), false, 'the control API\'s file is not touched');
});

/** A log over `dir`, with one harness h1 owning every contract. */
const logOver = (dir) => createHarnessEvents({ dir, ownerOf: () => ({ id: 'req_1', harnessId: 'h1' }), stateOf: () => 'active', now: () => T0, log: () => {}, registry: { get: () => ({ callbackUrl: null }) } });
/** What a reconnect after `last` is sent, before anything live: [[sse id, type], …]. */
function resumed(ev, last) {
  let text = '';
  const res = { writeHead() {}, write: (s) => { text += s; }, on() {}, destroy() {}, writableLength: 0 };
  const h = ev.streamRoute({ harnessOf: () => 'h1' }).handler;
  h({ auth: {}, req: { headers: last === null ? {} : { 'last-event-id': String(last) } }, res, url: new URL('http://x/') });
  return [...text.matchAll(/^id: (\d+)\nevent: (\S+)\ndata: (.*)$/gm)].map((m) => { JSON.parse(m[3]); return [Number(m[1]), m[2]]; });
}
const old = (seq, type) => JSON.stringify({ seq, harnessId: 'h1', at: T0 - 1000, event: { id: String(seq), type, state: 'x', at: 'x' } });
const busLine = (seq) => JSON.stringify({ seq, ts: 1, type: 'job.started', jobId: 'j' });

test('wiring 10: the first start after the upgrade takes the harness events out of the shared file and numbers on above every id in it', () => {
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'ev-old-'));
  const shared = path.join(dir, 'events.jsonl');
  fs.writeFileSync(shared, `${[busLine(1), old(1, 'contract.active'), busLine(2), old(2, 'contract.paused'), busLine(900), old(3, 'contract.active')].join('\n')}\n{"seq":`);
  const before = fs.readFileSync(shared, 'utf8');
  const ev = logOver(dir);
  assert.deepEqual(resumed(ev, 2), [[3, 'contract.active']], 'a harness resuming with its last id gets what it missed');
  assert.deepEqual(resumed(ev, 3), []);
  ev.record('contract.ended', { localId: L1, state: 'ended' });
  assert.deepEqual(resumed(ev, 3), [[901, 'contract.ended']], 'and what comes after, whichever of the two numberings its id came from');
  assert.deepEqual(resumed(ev, 2), [[3, 'contract.active'], [901, 'contract.ended']]);
  assert.equal(fs.readFileSync(shared, 'utf8'), before, 'the control API\'s file is left to it');
  // The control API goes on writing its own file: nothing of it comes in again.
  fs.appendFileSync(shared, `\n${busLine(5000)}\n${old(4000, 'contract.paused')}\n`);
  const again = logOver(dir);
  assert.deepEqual(resumed(again, 3), [[901, 'contract.ended']]);
  again.record('contract.settled', { localId: L1, state: 'settled' });
  assert.deepEqual(resumed(again, 901), [[902, 'contract.settled']]);
  // Restarted before anything was recorded: the number reached in the shared file still counts.
  const quiet = fs.mkdtempSync(path.join(TEST_HOME, 'ev-old-quiet-'));
  fs.writeFileSync(path.join(quiet, 'events.jsonl'), `${old(3, 'contract.active')}\n${busLine(900)}\n`);
  logOver(quiet);
  const later = logOver(quiet);
  later.record('contract.ended', { localId: L1, state: 'ended' });
  assert.deepEqual(resumed(later, 3), [[901, 'contract.ended']]);
});

test('wiring 10: an id the log cannot go on from is answered with a reset, never with silence', () => {
  // The old shared file was cut to the bus's last events: the harness's 1 to 7 are gone.
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'ev-cut-'));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), `${[busLine(1200), old(8, 'contract.ended')].join('\n')}\n`);
  const ev = logOver(dir);
  assert.deepEqual(resumed(ev, 5), [[7, 'stream.reset'], [8, 'contract.ended']], '6 and 7 may have been its own');
  assert.deepEqual(resumed(ev, 7), [[8, 'contract.ended']]);
  assert.deepEqual(resumed(ev, 1201), [[7, 'stream.reset'], [8, 'contract.ended']], 'an id this log never gave');
  assert.deepEqual(resumed(ev, 1200), [], 'the number reached: nothing is later');
  assert.deepEqual(resumed(ev, null), [], 'no id: live events only');
  // Every harness event gone, and a new install.
  const gone = fs.mkdtempSync(path.join(TEST_HOME, 'ev-gone-'));
  fs.writeFileSync(path.join(gone, 'events.jsonl'), `${busLine(1200)}\n`);
  const g = logOver(gone);
  assert.deepEqual(resumed(g, 7), [[1200, 'stream.reset']]);
  assert.deepEqual(resumed(g, 1200), [], 'the reset\'s own id is not reset again');
  const fresh = logOver(fs.mkdtempSync(path.join(TEST_HOME, 'ev-new-')));
  assert.deepEqual(resumed(fresh, 0), []);
});

test('review M5: after a quiet week prunes every event, a restart goes on numbering, never from 1 again', () => {
  const clock = { t: T0 };
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'ev-seq-'));
  let tick = null;
  const make = () => createHarnessEvents({
    dir, ownerOf: () => ({ id: 'req_1', harnessId: 'h1' }), stateOf: () => 'active', now: () => clock.t, log: () => {},
    registry: { get: () => ({ callbackUrl: null }), callbackSecret: () => null },
    setIntervalFn: (fn) => { tick = fn; return { unref() {} }; }, clearIntervalFn: () => {},
  });
  const ev = make();
  ev.record('contract.active', { localId: L1, state: 'active' });
  ev.record('contract.ended', { localId: L1, state: 'ended', reason: 'term' });
  ev.start();
  clock.t += 8 * 24 * 3600 * 1000;
  tick();
  assert.equal(ev.list('h1').length, 0, 'everything pruned');
  ev.stop();
  const again = make();
  assert.equal(again.record('contract.active', { localId: L1, state: 'active' }).id, '3', 'a harness holding Last-Event-ID 2 misses nothing');
});

test('a callback is signed, and a failed one is retried at 10 s, 1 min, 10 min, 1 h and 6 h, then given up', async () => {
  const tries = [];
  let answer = false;
  const registry = { get: () => ({ callbackUrl: 'http://localhost:1/cb', callbackPin: { address: '127.0.0.1', family: 4 } }), callbackSecret: () => 'ab'.repeat(32) };
  const { ev, clock } = eventsWith({ registry, deliver: async (o) => { tries.push({ at: clock.t, ...o }); return answer; } });
  const e = ev.record('contract.active', { localId: L1, state: 'active' });
  await ev.drain();
  assert.equal(tries.length, 1, 'sent at once');
  const t = tries[0];
  assert.equal(t.body, JSON.stringify(e));
  assert.equal(t.headers['X-J41-Event-Id'], e.id);
  const expect = crypto.createHmac('sha256', 'ab'.repeat(32)).update(`${t.headers['X-J41-Timestamp']}.${t.body}`).digest('hex');
  assert.equal(t.headers['X-J41-Signature'], expect);
  let at = T0;
  for (const wait of RETRY_MS) {
    clock.t = at + wait - 1;
    await ev.drain();
    assert.equal(tries.length, RETRY_MS.indexOf(wait) + 1, `not before ${wait} ms`);
    clock.t = at + wait;
    at = clock.t;
    await ev.drain();
    assert.equal(tries.length, RETRY_MS.indexOf(wait) + 2, `retried after ${wait} ms`);
  }
  assert.equal(tries.length, 6);
  assert.deepEqual(ev.pendingCallbacks(), [], 'given up after the last try');
  clock.t += 100 * 3600 * 1000;
  await ev.drain();
  assert.equal(tries.length, 6);
  // A success ends it at once.
  answer = true;
  ev.record('contract.ended', { localId: L1, state: 'ended', reason: 'term' });
  await ev.drain();
  assert.equal(tries.length, 7);
  assert.deepEqual(ev.pendingCallbacks(), []);
});

test('review focus 3: a redirecting callback is not followed, and the pinned address is used, not a fresh lookup', async () => {
  const target = await sink(200);
  const redirector = await sink(302, `http://127.0.0.1:${target.port}/stolen`);
  try {
    const pin = { address: '127.0.0.1', family: 4 };
    assert.equal(await postCallback({ url: `http://127.0.0.1:${redirector.port}/cb`, pin, headers: {}, body: '{}' }), false, 'a redirect is a failure');
    assert.equal(redirector.got.length, 1);
    assert.equal(target.got.length, 0, 'the redirect was not followed');
    // A name that would resolve elsewhere (here: nowhere) still goes to the pinned address.
    assert.equal(await postCallback({ url: `http://callback.invalid:${target.port}/cb`, pin, headers: { 'X-J41-Event-Id': '1' }, body: '{"a":1}' }), true);
    assert.equal(target.got.length, 1);
    assert.equal(target.got[0].headers.host, `callback.invalid:${target.port}`);
    assert.equal(target.got[0].body, '{"a":1}');
    // Wired: a registered loopback callback gets the signed event; a redirect leaves it queued for a retry.
    const d = door();
    const ok = await d.fd.registry.addHarness({ name: 'cb', callbackUrl: `http://localhost:${target.port}/hook` });
    const bad = await d.fd.registry.addHarness({ name: 'cb-bad', callbackUrl: `http://localhost:${redirector.port}/hook` });
    await d.fd.approvals.submit(ok.harness.id, refusedAsk('x'));
    await d.fd.approvals.submit(bad.harness.id, refusedAsk('y'));
    await d.fd.events.drain();
    const hit = target.got.find((g) => g.url === '/hook');
    assert.ok(hit, 'delivered');
    const sig = crypto.createHmac('sha256', ok.callbackSecret).update(`${hit.headers['x-j41-timestamp']}.${hit.body}`).digest('hex');
    assert.equal(hit.headers['x-j41-signature'], sig, 'signed with the secret the owner was given');
    assert.equal(JSON.parse(hit.body).type, 'request.refused');
    assert.deepEqual(d.fd.events.pendingCallbacks().map((p) => [p.harnessId, p.attempt]), [[bad.harness.id, 1]]);
    assert.equal(target.got.filter((g) => g.url === '/stolen').length, 0);
    d.fd.stop();
  } finally {
    await target.close();
    await redirector.close();
  }
});

test('a locked keystore (no secret to sign with) keeps the callback queued; it is not counted as delivered', async () => {
  const tries = [];
  let secret = null;
  const registry = { get: () => ({ callbackUrl: 'http://localhost:1/cb', callbackPin: { address: '127.0.0.1', family: 4 } }), callbackSecret: () => secret };
  const { ev, clock } = eventsWith({ registry, deliver: async (o) => { tries.push(o); return true; } });
  ev.record('contract.active', { localId: L1, state: 'active' });
  await ev.drain();
  assert.equal(tries.length, 0, 'nothing sent unsigned');
  assert.deepEqual(ev.pendingCallbacks().map((p) => p.attempt), [1], 'still owed');
  secret = 'cd'.repeat(32);
  clock.t += RETRY_MS[0];
  await ev.drain();
  assert.equal(tries.length, 1);
  assert.deepEqual(ev.pendingCallbacks(), []);
});

test('a buyer engine\'s contract events reach the harness that bought the contract', async () => {
  const records = [];
  let waiter = null;
  const engine = {
    requestContract: (o) => { records.push({ nonce: o.localId, role: 'buyer', step: 'check' }); return { localId: o.localId }; },
    whenDone: () => new Promise((r) => { waiter = r; }), listContracts: () => records, start: () => {}, stop: () => {},
  };
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'fd-'));
  const svc = { id: 'svc-model-1', name: 'Model One', verusId: SELLER, serviceType: 'api-endpoint', sovguard: false, termsHash: TERMS_HASH, contractTerms: TERMS, currency: 'VRSCTEST', models: ['m'] };
  const fd = createFrontDoor({
    dir, agentIds: () => ['agent-b'], makeEngine: () => engine,
    publicClient: { getService: async (id) => (id === svc.id ? svc : null), getSellerRecord: async () => ({}) }, emit: () => {}, now: () => T0, log: () => {},
  });
  fd.start();
  const { harness } = await fd.registry.addHarness({ name: 'buyer' });
  fd.buylists.put(harness.id, [{ effect: 'allow', kind: 'model', seller: 'any', listing: 'any', modes: ['metered_term'], maxTotal: '10', dailyCap: '10' }]);
  const r = await fd.approvals.submit(harness.id, { kind: 'model', seller: SELLER, listingId: 'svc-model-1', mode: 'metered_term', term: 30, budget: '5' });
  assert.equal(r.state, 'in_progress');
  const localId = records[0].nonce;
  fd.onEvent('contract.low_credit', { localId, contractId: 'c-1', balance: '0.1' });
  const got = fd.events.list(harness.id).filter((e) => e.type.startsWith('contract.'));
  assert.deepEqual(got.map((e) => [e.type, e.contractId, e.requestId]), [['contract.low_credit', localId, r.requestId]]);
  waiter('active');
  fd.stop();
});

/** A stand-in for the stream's response: what it was sent, and whether it was ended. */
function fakeStreamRes() {
  const r = new (require('node:events'))();
  Object.assign(r, { out: [], ended: false, writableLength: 0 });
  r.writeHead = () => {};
  r.write = (s) => { if (!r.ended) r.out.push(String(s)); return true; };
  r.end = () => { if (!r.ended) { r.ended = true; r.emit('close'); } };
  r.destroy = () => r.end();
  return r;
}
const openStream = (ev, harnessId) => {
  const res = fakeStreamRes();
  ev.streamRoute({ harnessOf: (a) => a.h }).handler({ auth: { h: harnessId }, req: { headers: {} }, res, url: new URL('http://127.0.0.1/v1/harness/events') });
  return res;
};
const got = (res) => res.out.filter((s) => s.startsWith('id:') || s.includes('\nid:') || /"type"/.test(s)).length;

test('review M9: a harness holds at most 4 event streams; a fifth closes its oldest', () => {
  const { ev } = eventsWith();
  const streams = [1, 2, 3, 4, 5].map(() => openStream(ev, 'h1'));
  assert.equal(streams[0].ended, true, 'the oldest is closed (a reconnecting harness wins)');
  assert.ok(streams.slice(1).every((s) => !s.ended));
  ev.record('contract.active', { localId: L1, state: 'active' });
  assert.deepEqual(streams.map(got), [0, 1, 1, 1, 1]);
});

test('review M9: a stream whose reader stopped reading is closed, not buffered without end; it reconnects with Last-Event-ID', () => {
  const { ev } = eventsWith();
  const slow = openStream(ev, 'h1');
  const fine = openStream(ev, 'h1');
  slow.writableLength = 2 * 1024 * 1024;
  ev.record('contract.active', { localId: L1, state: 'active' });
  assert.equal(slow.ended, true);
  assert.equal(got(slow), 0, 'nothing more is queued on it');
  assert.equal(got(fine), 1);
});

test('review M9: a revoked harness\'s open stream is closed at its next event, and is sent nothing', () => {
  let revokedAt = null;
  const { ev } = eventsWith({ registry: { get: () => ({ callbackUrl: null, revokedAt }), callbackSecret: () => null } });
  const s = openStream(ev, 'h1');
  ev.record('contract.active', { localId: L1, state: 'active' });
  assert.equal(got(s), 1);
  revokedAt = new Date(T0).toISOString();
  ev.record('contract.ended', { localId: L1, state: 'ended', reason: 'term' });
  assert.equal(s.ended, true);
  assert.equal(got(s), 1, 'the event after the revoke is not sent');
});

test('2B Task 5: contract.no_credit (a data contract\'s balance below one query) is a harness event, carrying IDs and state only', () => {
  const { ev } = eventsWith();
  const e = ev.record('contract.no_credit', { localId: L1, contractId: 'c-1', balance: '0.00005', unitPrice: '0.0001', state: 'active' });
  assert.ok(e, 'recorded');
  assert.deepEqual({ type: e.type, contractId: e.contractId, requestId: e.requestId, state: e.state }, { type: 'contract.no_credit', contractId: L1, requestId: 'req_1', state: 'active' });
  for (const k of Object.keys(e)) assert.ok(FIELDS.includes(k), `field ${k}`);
  assert.ok(!JSON.stringify(e).includes('0.00005'), 'no amounts');
});
