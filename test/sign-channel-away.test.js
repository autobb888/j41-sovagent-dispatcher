'use strict';
/**
 * The key of a sovagent can't sign for a while (our Verus node is off), and a worker needs a signature: it asks again, and what it did isn't lost. The channel
 * is the real one, and so is the worker of the last tests. The key is a stand-in that is away as often as a test says.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { spawn } = require('node:child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-away-'));
Object.assign(process.env, { HOME, NODE_ENV: 'test', J41_JOB_DIR: path.join(HOME, 'job'), J41_SIGN_AGAIN_MS: '1100', J41_SIGN_WAIT_MS: '10000' });
fs.mkdirSync(path.join(HOME, 'job'));
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const docker = { inspect: async () => { throw new Error('not here'); }, killed: 0 };
const load = Module._load;
Module._load = function standIn(name, ...rest) {
  if (name !== 'dockerode') return load.call(this, name, ...rest);
  return class { createContainer(o) { return docker.create(o); } getContainer() { return { inspect: () => docker.inspect(), kill: async () => { docker.killed += 1; }, remove: async () => {} }; } };
};

const { SignChannelHost } = require('../src/sign-channel-host.js');
const { SignChannelClient, whenSignerIsBack, LEFT_SIGNER_AWAY } = require('../src/sign-channel-client.js');
const { createBrokerSigner } = require('../src/job-signer.js');
const { tell: tellWorker } = require('../src/worker-messages.js');
const { publishFinishedJob, workerClockHoldUntil } = require('../src/job-agent.js');
const { generateKeypair } = require('../src/keygen');
const { verifyMessage } = require('@junction41/sovagent-sdk/dist/index.js');
const { keyOf } = require('./helpers/key-of');

const JOB = { id: 'aaaaaaaa-1111-4111-8111-333333333333', jobHash: 'ab'.repeat(32), buyerVerusId: 'iBuyer', amount: 5, currency: 'VRSCTEST' };
const PAIR = generateKeypair('verustest');
const nodeIsOff = () => Object.assign(new Error('Your Verus node isn\'t running (/home/me/node).'), { code: 'NODE_AWAY', isSignerAway: true, retryable: true });
const seconds = () => Math.floor(Date.now() / 1000);

/** A channel whose key is away for the next `key.away` requests, or for good once it has signed `key.left` times. */
async function channel(t, { getJob = async () => JOB, executors, name = 'sign' } = {}) {
  const [real, signed, log] = [keyOf(PAIR), [], []];
  const key = { away: 0, left: Infinity, async signMessage(text) { if (key.away-- > 0 || key.left-- <= 0) throw nodeIsOff(); signed.push(text); return real.signMessage(text); } };
  const dir = path.join(HOME, `${name}-${Math.random().toString(16).slice(2)}`);
  const host = new SignChannelHost({ channelDir: dir, jobId: JOB.id, key, getJob, executors, log: (line) => log.push(line) });
  await host.start();
  t.after(() => host.destroy());
  return { dir, host, key, signed, log, client: new SignChannelClient({ channelDir: dir, timeoutMs: 5000 }) };
}

test('a key that is away is an answer of its own: ask again, and nothing about why', async (t) => {
  const c = await channel(t, { executors: { write: async () => { throw nodeIsOff(); }, broken: async () => { throw new Error('no'); } } });
  c.key.away = 2;
  const isAway = { code: 'SIGNER_AWAY', isSignerAway: true, message: 'The signer is away. Nothing was signed. Ask again in a moment.' };
  assert.equal(c.host.awaySince, null);
  await assert.rejects(c.client.signMessage('hello'), isAway);
  const since = c.host.awaySince;
  assert.ok(Math.abs(since - Date.now()) < 5000);
  await assert.rejects(c.client.signBrokered({ type: 'deliver', jobId: JOB.id, deliveryHash: 'cd'.repeat(32) }), isAway);
  await assert.rejects(c.client.executeOnChain('write'), isAway);
  assert.equal(c.host.awaySince, since, 'since the first time');
  assert.deepEqual(c.log.filter((line) => line.includes('Your Verus node')).length, 1, 'its owner reads why, once');
  await assert.rejects(c.client.executeOnChain('broken'), { code: 'EXECUTOR_ERROR', message: 'no' });
  assert.ok(await c.client.signMessage('hello'));
  assert.equal(c.host.awaySince, null);

  const other = await channel(t, { getJob: async () => { throw nodeIsOff(); } }); // it signs in to read the hire
  await assert.rejects(other.client.signBrokered({ type: 'deliver', jobId: JOB.id, deliveryHash: 'cd'.repeat(32) }), isAway);
});

test('it is asked again until the key is back, or for so long, or until the worker has to leave', async () => {
  const quick = { againMs: 5, waitMs: 60 };
  let n = 0;
  const waits = [];
  assert.equal(await whenSignerIsBack(async () => { n += 1; if (n < 4) throw nodeIsOff(); return 'signed'; }, { ...quick, onWait: (until) => waits.push(until) }), 'signed');
  assert.deepEqual([n, waits.length, new Set(waits).size], [4, 3, 1]);

  const ended = await whenSignerIsBack(async () => { throw nodeIsOff(); }, quick).catch((e) => e);
  assert.deepEqual([ended.isSignerAway, ended.code], [true, 'NODE_AWAY']);
  n = 0;
  await assert.rejects(whenSignerIsBack(async () => { n += 1; throw ended; }, quick), ended); // one inside another doesn't wait twice
  assert.equal(n, 1);

  await assert.rejects(whenSignerIsBack(async () => { n += 1; throw nodeIsOff(); }, { ...quick, isLeaving: () => true }), { isSignerAway: true });
  assert.equal(n, 2);
  for (const e of [new Error('no'), Object.assign(new Error('Unauthorized'), { statusCode: 401 })]) {
    n = 0;
    await assert.rejects(whenSignerIsBack(async () => { n += 1; throw e; }, quick), e);
    assert.deepEqual([n, e.isSignerAway], [1, undefined]);
  }
});

/** A finished hire that is handed in over the channel. `delivered`: what Junction41 took. */
function finished(c, deliverJob = () => {}) {
  const w = { delivered: [], tried: [], said: [], held: [] };
  const agent = {
    client: {
      getChatMessages: async () => ({ data: [] }), getJob: async () => JOB,
      deliverJob: async (id, hash, signature, time) => {
        w.tried.push({ hash, signature, time });
        await deliverJob(w.tried.length);
        w.delivered.push({ hash, signature, time, at: seconds() });
      },
    },
    uploadFileData: async () => ({ id: 'f-1' }), sendChatMessage: async (id, text) => { w.said.push(text); },
  };
  w.run = () => publishFinishedJob({ agent, signer: createBrokerSigner({ channelClient: c.client }), job: JOB, fullJob: JOB, content: 'The work.', canary: null });
  return w;
}
const isSigned = (d) => verifyMessage(`J41-DELIVER|Job:${JOB.jobHash}|Delivery:${d.hash}|Ts:${d.time}|I have delivered the work for this job.`, PAIR.address, d.signature, 'verustest');

test('away for three rounds as the work is handed in: it is delivered once, and the buyer hears nothing of the wait', async (t) => {
  const c = await channel(t);
  c.key.away = 3;
  const w = finished(c);
  const began = seconds();
  const run = w.run();
  await new Promise((done) => { setTimeout(done, 1500); });
  assert.ok(workerClockHoldUntil() > Date.now() + 60_000, 'the job clock stands still meanwhile');
  await run;
  assert.deepEqual([w.tried.length, w.delivered.length, c.signed.length, w.said], [1, 1, 1, []]);
  assert.ok(w.delivered[0].time >= began + 3, 'signed with the time of its own round');
  assert.ok(isSigned(w.delivered[0]), c.signed[0]);
  assert.equal(workerClockHoldUntil(), 0);
});

test('the login has run out, and signing in again waits for the key: the work is signed anew, with a new time', async (t) => {
  const c = await channel(t);
  // As the SDK does it: a 401, then a sign-in of its own, and without that the 401 goes on.
  const w = finished(c, async (n) => {
    if (n > 5) return;
    c.key.away = 1;
    await assert.rejects(c.client.signMessage('c5'.repeat(32)));
    throw Object.assign(new Error('Unauthorized'), { statusCode: 401 });
  });
  const { setTimeout: real } = globalThis;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...a) => real(fn, ms >= 2000 && ms <= 16_000 ? 1 : ms, ...a)); // between the tries of one round
  await w.run();
  assert.deepEqual([w.tried.length, w.delivered.length], [6, 1]);
  const [first, last] = [w.tried[0], w.tried[5]];
  assert.ok(last.time > first.time, 'a signature with the time of the first round would be too old by then');
  assert.equal(new Set(w.tried.slice(0, 5).map((d) => d.time)).size, 1);
  assert.ok(isSigned(w.delivered[0]));
});

// ── a real worker ──

const { createStandin, until } = require('./helpers/standin-j41');
const SRC = path.join(__dirname, '..', 'src');

/** A hire at a stand-in Junction41, and `work()`: a real worker for it, over a channel of ours. */
async function hire(t, more = {}) {
  const s = await createStandin();
  t.after(() => s.close());
  const job = s.addJob(JOB.id, more);
  const jobDir = path.join(s.dir, 'jobs', job.id);
  fs.mkdirSync(jobDir, { recursive: true });
  for (const [name, text] of Object.entries({ description: job.description, buyer: job.buyerVerusId, amount: '5', currency: 'VRSCTEST' })) fs.writeFileSync(path.join(jobDir, `${name}.txt`), text);
  const c = await channel(t, { getJob: async () => job });
  const work = (env = {}) => {
    const child = spawn(path.join(s.home, 'bin', 'node'), [path.join(SRC, 'job-agent.js')], { cwd: s.home, env: {
      PATH: '/usr/bin:/bin', HOME: s.home, TMPDIR: s.home, J41_API_URL: s.url, J41_NETWORK: 'verustest', J41_AGENT_ID: 'agent-1', J41_IDENTITY: s.recs[0].identity, J41_IADDRESS: s.recs[0].iAddress,
      J41_JOB_ID: job.id, J41_JOB_DIR: jobDir, J41_KEYS_FILE: path.join(s.home, 'none.json'), J41_SOUL_FILE: path.join(s.dir, 'agents', 'agent-1', 'SOUL.md'),
      J41_LLM_BASE_URL: `${s.url}/v1`, J41_LLM_MODEL: 'stand-in', J41_LLM_API_KEY: 'none', J41_SIGNING_BROKER: '1', J41_SIGNING_CHANNEL_DIR: c.dir, J41_SIGN_REQ_PREFIX: c.host.reqPrefix,
      ...(job.session && { SESSION_ENDS_AT: job.session.endsAt }), J41_SIGN_AGAIN_MS: '300', J41_SIGN_WAIT_MS: '2000', ...env,
    }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { child.kill('SIGKILL'); });
    const w = { out: '', code: null };
    for (const x of [child.stdout, child.stderr]) x.on('data', (b) => { w.out += b; });
    child.on('exit', (code) => { w.code = code; });
    w.until = (what, is) => until(what, is, 40_000).catch((e) => { throw new Error(`${e.message}\n${w.out}`); });
    w.leaves = () => w.until('the worker to leave', () => w.code !== null);
    return w;
  };
  return { s, job, jobDir, c, work, delivered: () => s.calls('deliverJob', job.id).length, isWork: (line) => line === `Answer to: ${job.description}` };
}

test('away for longer: the worker leaves with its work on the disk, and the next one delivers that, once', async (t) => {
  const { s, job, jobDir, c, work, delivered, isWork } = await hire(t, { session: { minutes: 1, endsAt: new Date(Date.now() + 4000).toISOString() } });
  const first = work();
  await first.until('the first work', () => s.seller(job.id).some(isWork));
  c.key.away = Infinity;
  await first.leaves();
  assert.equal(first.code, LEFT_SIGNER_AWAY, first.out);
  assert.equal(delivered(), 0);
  assert.ok(c.host.awaySince !== null);
  assert.match(fs.readFileSync(path.join(jobDir, 'answers.jsonl'), 'utf8'), /Answer to: Write a haiku/);
  assert.match(s.seller(job.id).at(-1), /^The seller is restarting their service\. Your hire is not over/);
  assert.equal(s.calls('submitAttestation').length, 0, 'nothing says that its data is gone');
  assert.equal(s.seller(job.id).filter((x) => x.startsWith('The seller is restarting')).length, 1);

  // As the dispatcher does it: the same folder, once the key signs again.
  c.key.away = 0;
  const asked = s.st.prompts.length;
  const next = work({ J41_SET_ASIDE_AT: String(c.host.awaySince) });
  await next.until('the delivery', () => delivered() > 0);
  await new Promise((done) => { setTimeout(done, 1500); });
  assert.deepEqual([delivered(), s.st.prompts.length], [1, asked], 'the model isn\'t asked for the same once more');
  assert.equal(s.seller(job.id).filter(isWork).length, 1);
});

test('away as it starts: it does no work that nobody could hand in', async (t) => {
  const { s, c, work } = await hire(t);
  c.key.left = 0;
  const w = work();
  await w.leaves();
  assert.deepEqual([w.code, s.st.prompts.length], [LEFT_SIGNER_AWAY, 0], w.out);
});

test('away for a moment as it signs in, at the start or later: it waits, and goes on', async (t) => {
  const { s, job, c, work, isWork } = await hire(t);
  c.key.away = 2;
  const w = work({ J41_SIGN_WAIT_MS: '30000' }); // a busy computer takes longer than the two seconds of the others
  await w.until('the work', () => w.code !== null || s.seller(job.id).some(isWork));
  assert.equal(w.code, null, w.out);
  c.key.away = 2;
  tellWorker(c.dir, { type: 'reconnect', jobId: job.id, data: {} });
  await w.until('the chat to be back', () => /Reconnect(?:ed chat for job| failed)/.test(w.out));
  assert.doesNotMatch(w.out, /Reconnect failed/);
});

const DONE = { delivery: { hash: 'ef'.repeat(32), message: 'the first haiku' }, timestamps: { delivered: '2026-12-28 10:00:00.000000+00' } };
for (const [what, more, begins] of [
  ['work that was sent back', DONE, () => {}],
  ['a rework after a dispute', { ...DONE, status: 'rework' }, (c) => tellWorker(c.dir, { type: 'dispute.rework_accepted', data: {} })],
]) {
  test(`${what}, and the key is away as it is handed in: the worker leaves as one that waits, not as one that failed`, async (t) => {
    const { s, c, work, delivered } = await hire(t, more);
    c.key.left = 1; // the sign-in
    const w = work();
    await w.until('the worker to wait', () => w.out.includes('post-delivery review window'));
    begins(c);
    await w.leaves();
    assert.deepEqual([w.code, delivered(), s.st.prompts.length], [LEFT_SIGNER_AWAY, 0, 1], w.out);
  });
}

// ── what the dispatcher does with it ──

const cli = require('../src/cli.js');

/** A dispatcher with one hire whose worker is a container that ended with `code`. */
function dispatcher(t, { code, since = null, more = {} }) {
  const said = [];
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => said.push(a.join(' ')));
  const agentInfo = { id: 'agent-1', iAddress: 'iSeller', key: { away: true, async signMessage() { if (this.away) throw nodeIsOff(); return 's'; } } };
  const jobDir = path.join(HOME, '.j41', 'dispatcher', 'jobs', JOB.id);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(path.join(jobDir, 'answers.jsonl'), 'the work');
  const w = { said, agentInfo, asked: 0, ended: 0, hasFolder: () => fs.existsSync(path.join(jobDir, 'answers.jsonl')) };
  docker.killed = 0;
  docker.inspect = async () => ({ State: { Running: false, ExitCode: code } });
  const active = { agentId: 'agent-1', agentInfo, agentInfoId: 'agent-1', job: JOB, container: { kill: async () => { docker.killed += 1; }, remove: async () => {} }, startedAt: 1000, _exitCode: code, _signerHost: { awaySince: since, destroy: async () => { w.ended += 1; } }, ...more };
  w.state = {
    active: new Map([[JOB.id, active]]), agents: [agentInfo], available: [], reactivationQueue: [], retries: new Map(), seen: new Map(), _lastSentStatus: new Map(), _containerCrashes: new Map(), _agentErrors: new Map(),
    _startingJobs: new Set(), emitEvent: (name) => said.push(`event ${name}`), hireChecks: require('./helpers/signed-hire').AS_SIGNED, paymentLook: require('./helpers/signed-hire').AS_PAID,
    _testAgentSession: { client: { getJob: async () => { w.asked += 1; return { ...JOB, status: 'completed' }; } } },
  };
  w.queued = () => w.state.reactivationQueue.map((e) => [e.job.id, e.setAside, e.setAsideAt]);
  return w;
}

for (const [what, o] of [
  ['a worker that says so', { code: LEFT_SIGNER_AWAY, since: 7000 }],
  ['an old image that doesn\'t know this answer, and fails', { code: 1, since: 7000 }],
  ['one whose code was never seen', { code: undefined, since: 7000 }],
]) {
  test(`${what}: its hire is set aside, not tried again and not given up`, async (t) => {
    const w = dispatcher(t, o);
    if (o.code === undefined) docker.inspect = async () => { throw Object.assign(new Error('no such container'), { statusCode: 404 }); };
    await cli._cleanupCompletedJobs(w.state);
    assert.deepEqual(w.queued(), [[JOB.id, true, 7000]], w.said.join('\n'));
    assert.deepEqual([w.state.active.size, w.state.retries.size, w.hasFolder(), w.ended, w.state.available.map((a) => a.id)], [0, 0, true, 1, ['agent-1']]);
    assert.doesNotMatch(w.said.join('\n'), /Retrying|failed after|container\.died/);
    assert.match(w.said.join('\n'), /is set aside with all that was done, and goes on by itself/);
    const onDisk = JSON.parse(fs.readFileSync(path.join(HOME, '.j41', 'dispatcher', 'reactivation-queue.json'), 'utf8'));
    assert.deepEqual(onDisk.map((e) => [e.job.id, e.setAside]), [[JOB.id, true]]);

    // It goes on once the key signs, and not before: a worker would only wait for it.
    await cli.continueSetAsideHires(w.state);
    await cli.continueSetAsideHires(w.state);
    assert.deepEqual([w.asked, w.queued().length], [0, 1]);
    assert.equal(w.said.filter((line) => /your Verus node can't sign for it yet/.test(line)).length, 1);
    assert.deepEqual(require('../src/set-aside').listSetAside(w.state.reactivationQueue, w.state).map((e) => e.waitsFor), ['your Verus node']);
    w.agentInfo.key.away = false;
    await cli.continueSetAsideHires(w.state);
    assert.equal(w.asked, 1);
  });
}

test('the key is back while the worker is still being ended: the hire keeps its place among those that wait, and goes on after that', async (t) => {
  const w = dispatcher(t, { code: LEFT_SIGNER_AWAY, since: 7000 });
  const active = w.state.active.get(JOB.id);
  w.state._testAgentSession.client.getJob = async () => ({ ...JOB, status: 'in_progress', payment: { verified: true } });
  let during;
  active._signerHost.destroy = async () => {
    w.agentInfo.key.away = false;
    await cli.continueSetAsideHires(w.state); // a round of the poll, just now
    during = [w.state.active.has(JOB.id), w.queued().length];
  };
  await cli._cleanupCompletedJobs(w.state);
  assert.deepEqual([during, w.state.active.size, w.queued()], [[true, 1], 0, [[JOB.id, true, 7000]]], w.said.join('\n'));
});

test('a worker that is done, or fails while the key signs, goes the way it always did', async (t) => {
  const done = dispatcher(t, { code: 0, since: 7000 });
  await cli._cleanupCompletedJobs(done.state);
  assert.deepEqual([done.queued(), done.state.active.size], [[], 0]);
  const broken = dispatcher(t, { code: 1 });
  await cli._cleanupCompletedJobs(broken.state);
  assert.deepEqual(broken.queued(), []);
  assert.match(broken.said.join('\n'), /Retrying job/);
});

test('the job clock runs out while its key is away: the worker is ended, and its hire set aside', async (t) => {
  const dir = path.join(HOME, '.j41', 'dispatcher', 'agents', 'agent-1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ ...PAIR, network: 'verustest', identity: 'mine@', iAddress: 'iSeller' }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'SOUL.md'), 'x');
  Object.assign(process.env, { J41_FORCE_BRIDGE: '1', PATH: HOME }); // no docker command to be found
  const job = { ...JOB, status: 'in_progress', description: 'x', payment: { verified: true }, createdAt: new Date().toISOString() };
  const w = dispatcher(t, { code: 1 });
  w.state.active.clear();
  w.state._testAgentSession = { client: { getJob: async () => job, getExtensions: async () => [] } };
  const order = [];
  docker.create = async () => ({ start: async () => {}, wait: () => new Promise(() => {}), logs: async () => { throw new Error('none'); }, remove: async () => {}, kill: async () => { order.push(`killed, ${w.queued().length} set aside`); } });
  const clocks = [];
  const { setTimeout: real } = globalThis;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...a) => { if (ms < 30 * 60_000) return real(fn, ms, ...a); clocks.push(fn); return 0; });
  await cli.startJob(w.state, job, w.agentInfo);
  const active = w.state.active.get(job.id);
  assert.ok(active && clocks.length === 1, w.said.join('\n'));
  t.after(() => active._signerHost.destroy());
  active._signerHost._saysAway('the node is off');
  await clocks[0]();
  assert.deepEqual([order, w.state.active.size, w.queued().length], [['killed, 1 set aside'], 0, 1], w.said.join('\n'));
});
