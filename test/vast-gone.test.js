'use strict';
/**
 * When a rented machine of Vast is given up (src/providers/vast.js and the look once a minute in src/compute-supply.js): only when Vast's own list says twice, a minute apart,
 * that it is gone. The real provider over a made-up Vast.
 */
process.env.NODE_ENV = 'test';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-vast-gone-'));
os.homedir = () => process.env.HOME;
fs.mkdirSync(path.join(process.env.HOME, '.j41', 'dispatcher'), { recursive: true });
const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const { createSupplyController } = require('../src/compute-supply');
const { registerProvider } = require('../src/providers');
const { VastProvider } = require('../src/providers/vast');

after(() => fs.rmSync(process.env.HOME, { recursive: true, force: true }));

const MINE = { id: 42, actual_status: 'running', ssh_host: '9.9.9.9', ssh_port: 22 };
const ANOTHER = { id: 7, actual_status: 'running', ssh_host: '9.9.9.8', ssh_port: 22 };
const answer = (status, body) => ({ status, ok: status < 400, json: async () => JSON.parse(body), text: async () => body });
const list = (...instances) => () => answer(200, JSON.stringify({ instances, instances_found: instances.length, next_token: null }));
const states = (actual_status, more = {}) => list({ ...MINE, actual_status, ...more });
const HERE = list(MINE);
const NOT_THERE = list(ANOTHER);
const never = (url, { signal }) => new Promise((_, no) => { signal?.addEventListener('abort', () => no(signal.reason)); });
const keepAlive = setInterval(() => {}, 1000); // the time-out of a question holds no process open
after(() => clearInterval(keepAlive));

/** One rented machine, `says` is what Vast answers at each look, one a minute. Gives after which looks it is still there. */
async function looks(t, says, { jobId = 'job-1', everyMs = 60_000 } = {}) {
  let at = Date.now();
  let say = null;
  const deleted = [];
  const said = [];
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => said.push(a.join(' ')));
  const provider = new VastProvider({
    api_key: 'k', __answerMs: 20,
    fetchImpl: async (url, o) => { if (o.method === 'DELETE') { deleted.push(url); return answer(200, '{}'); } return say(url, o); },
  });
  const controller = createSupplyController({ cfg: { compute: { enabled: true, max_usd_per_hour: 5, providers: {} } }, agentConfigs: new Map(), now: () => at });
  controller.recordLease({ id: 'vast:42', provider: 'vast', providerName: 'vast', state: 'ready', jobId, usdPerHour: 0.5, meta: { instanceId: 42 }, expiresAt: at + 3_600_000 }, provider, 'agent-1');
  const there = [];
  for (const next of says) {
    say = next;
    const isDone = await Promise.race([controller.reconcileTick().then(() => true), new Promise((go) => { setTimeout(go, 5000, false); })]);
    assert.equal(isDone, true, 'a question without an answer ends by itself');
    there.push(deleted.length === 0);
    at += everyMs;
  }
  t.mock.restoreAll();
  return { there, deleted, said };
}

const UNSURE = {
  'too many questions': () => answer(429, '{"detail":"API requests too frequent"}'), 'it is down': () => answer(503, 'down'), 'no answer in time': never, 'no connection': () => { throw new Error('ECONNRESET'); },
  'an answer that breaks off': () => answer(200, '{"instances": [{"id"'), 'an answer without a list': () => answer(200, '{"success":true}'), 'another answer than 200': () => answer(202, '{"instances":[]}'),
  'the machine is loading': states('loading'), 'its host is offline': states('offline'), 'no state is known': states(null), 'its way in isn\'t there': states('running', { ssh_host: null }),
};
for (const [what, say] of Object.entries(UNSURE)) {
  test(`${what}: the paid machine stays, however often Vast says that`, async (t) => {
    const { there, said } = await looks(t, [say, say, say, HERE]);
    assert.deepEqual(there, [true, true, true, true], said.join('\n'));
  });
}

test('a machine that isn\'t in the list, or is ended, is given up at the second look that says so, a minute after the first', async (t) => {
  for (const gone of [list(), NOT_THERE, states('exited'), states('stopped')]) {
    assert.deepEqual((await looks(t, [HERE, gone, HERE, HERE])).there, [true, true, true, true]);
    const { there, deleted, said } = await looks(t, [gone, gone, gone]);
    assert.deepEqual([there, deleted.length], [[true, false, false], 1], said.join('\n'));
    assert.equal(said.filter((line) => /vast:42 \(job job-1\) is said to be gone/.test(line)).length, 1);
    assert.deepEqual((await looks(t, [gone, gone, gone], { everyMs: 25_000 })).there, [true, true, true], 'not within a minute');
  }
});

test('only two in a row count: any other answer between them starts anew', async (t) => {
  for (const between of [HERE, UNSURE['it is down'], UNSURE['the machine is loading']]) assert.deepEqual((await looks(t, [NOT_THERE, between, NOT_THERE, HERE])).there, [true, true, true, true]);
});

test('a long list comes in pages, and is read to its end', async (t) => {
  const asked = [];
  const pages = (...rest) => (url) => {
    asked.push(new URL(url).searchParams.get('after_token'));
    const at = Number(asked.at(-1) ?? 0);
    return answer(200, JSON.stringify({ instances: rest[at], next_token: at + 1 < rest.length ? String(at + 1) : null }));
  };
  assert.deepEqual((await looks(t, [pages([ANOTHER], [MINE]), pages([ANOTHER], [MINE])])).there, [true, true]);
  assert.deepEqual(asked, [null, '1', null, '1']);
  assert.deepEqual((await looks(t, [pages([ANOTHER], []), pages([ANOTHER], [])])).there, [true, false]);
  const halfway = (url) => (url.includes('after_token') ? answer(429, '{}') : answer(200, JSON.stringify({ instances: [ANOTHER], next_token: '1' })));
  assert.deepEqual((await looks(t, [halfway, halfway])).there, [true, true]);
  const endless = () => answer(200, JSON.stringify({ instances: [ANOTHER], next_token: 'again' }));
  assert.deepEqual((await looks(t, [endless, endless])).there, [true, true]);
});

test('a machine that is being started is asked about again until its time to start is over, also where Vast doesn\'t answer once', async () => {
  const says = [UNSURE['it is down'], () => { throw new Error('ECONNRESET'); }, HERE];
  const provider = new VastProvider({ api_key: 'k', fetchImpl: async (...o) => says.shift()(...o) });
  const ready = await Promise.race([provider.waitReady({ id: 'vast:42', meta: { instanceId: 42, sshPrivateKey: 'key' } }, { timeoutMs: 400, readyFor: 'ssh' }), new Promise((go) => { setTimeout(go, 3000, 'late'); })]);
  assert.ok(['ready', 'degraded'].includes(ready.state), 'it is no error');
});

test('every other provider too: one answer that the computer is gone takes no paid one down, and a machine that serves this program\'s own model is replaced at once as before', async (t) => {
  const health = [];
  const back = [];
  registerProvider('own', () => ({ capabilities: {}, probe: async () => health.shift(), release: async (lease) => { back.push(lease.id); return lease; } }));
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, () => {});
  let at = Date.now();
  const controller = createSupplyController({ cfg: { compute: { enabled: true, max_usd_per_hour: 5, providers: {} } }, agentConfigs: new Map(), now: () => at });
  controller.recordLease({ id: 'own:1', provider: 'own', state: 'ready', jobId: 'job-2', meta: {}, expiresAt: at + 3_600_000 }, undefined, 'agent-1');
  const look = async (is) => { health.push(is); await controller.reconcileTick(); at += 60_000; return back.length; };
  const gone = { healthy: false, reason: 'container not running' };
  assert.deepEqual([await look(gone), await look({ healthy: true }), await look(gone), await look({ healthy: false, uncertain: true }), await look(gone), await look(gone)], [0, 0, 0, 0, 0, 1]);

  const own = await looks(t, [UNSURE['it is down'], NOT_THERE], { jobId: null });
  assert.deepEqual(own.there, [true, false]);
});
