'use strict';
/**
 * "The data of this job is deleted" is a statement of fact that a sovagent signs. At a SIGTERM a worker says it only if the dispatcher has said that the hire is
 * over; whatever nobody signed, the dispatcher signs once the folder is really gone. Real dispatcher and real workers against a stand-in Junction41, then
 * the way with containers in this process.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-deletion-'));
Object.assign(process.env, { HOME, NODE_ENV: 'test' });
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const load = Module._load;
Module._load = function standIn(name, ...rest) { return name === 'dockerode' ? class { getContainer() { return { remove: async () => {} }; } } : load.call(this, name, ...rest); };

const { createStandin, until } = require('./helpers/standin-j41');
const { PAYMENT_FAILURE_REASONS } = require('../src/payment-signal');
const { OVER_MARK, SET_ASIDE_MARK } = require('../src/answer-journal');
const { attestGone, isAttested } = require('../src/attest-gone');
const { signAndSubmitDeletionAttestation } = require('../src/job-agent-teardown');
const { generateKeypair } = require('../src/keygen');
const { verifyAttestationSignature } = require('@junction41/sovagent-sdk/dist/privacy/attestation.js');
const { keyOf } = require('./helpers/key-of');

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const RESTART = /The seller is restarting their service/;
const answered = (s, text) => until(`an answer to "${text}"`, () => s.seller(A).includes(`Answer to: ${text}`), 45_000);

const logsOf = (jobs) => ['_live', '_logs'].flatMap((d) => { try { return fs.readdirSync(path.join(jobs, d)).map((f) => `${d}/${f}`); } catch { return []; } });

async function live(t, { webhook = false, env = {} } = {}) {
  const s = await createStandin({ webhook });
  t.after(() => s.close());
  Object.assign(s.st.env, env);
  const job = s.addJob(A);
  const d = await s.start();
  s.buyerSays(A, 'one');
  await answered(s, 'one');
  const folder = path.join(s.dir, 'jobs', A);
  return { s, d, job, folder, signed: () => s.calls('submitAttestation').map((c) => [c.role, c.args[0].containerId]), isThere: () => fs.existsSync(folder) };
}

// ── what a worker does ──

test('over: the dispatcher says so before the signal, the worker signs once, and the folder goes', async (t) => {
  const { s, d, job, signed, isThere } = await live(t);
  Object.assign(job, { status: 'failed', failureReason: PAYMENT_FAILURE_REASONS[0] });
  await until('the folder to go', () => !isThere(), 45_000);
  await until('the hire to be done with', () => /complete, agent returned to pool/.test(d.out));
  assert.deepEqual(signed().map(([role]) => role), ['worker'], d.out.slice(-3000));
  assert.match(d.out, /SIGTERM attestation submitted/);
  assert.match(d.out, /\[CHAT\] \S+: a message of 3 letters\n[\s\S]*\[CHAT\] Agent: an answer of 14 letters\n/);
  const its = d.out.split('\n').filter((line) => line.startsWith(`  [${A.slice(0, 8)}]`)).join('\n'); // what its worker said
  assert.doesNotMatch(its, new RegExp(`\\bone\\b|${job.description.slice(0, 20)}`), 'nothing that the buyer wrote is in a log');
  assert.deepEqual(logsOf(path.join(s.dir, 'jobs')), []);
  assert.equal(s.seller(A).filter((x) => RESTART.test(x)).length, 0, 'nobody restarts anything');
});

for (const webhook of [false, true]) {
  test(`no word, because the computer is too busy${webhook ? ', own backend' : ''}: nothing is signed or ended, and the hire goes on at the next start`, async (t) => {
    const { s, d, signed, isThere } = await live(t, { webhook });
    process.kill(d.child.pid, 'SIGSTOP'); // the dispatcher gets no time
    process.kill(-d.child.pid, 'SIGTERM');
    await until('the worker to leave', () => s.workers().length === 0, 30_000);
    assert.deepEqual([signed(), isThere(), fs.existsSync(path.join(s.dir, 'jobs', A, SET_ASIDE_MARK))], [[], true, false]);
    assert.equal(s.seller(A).filter((x) => RESTART.test(x)).length, 0, 'it doesn\'t know that anybody restarts');
    process.kill(d.child.pid, 'SIGCONT');
    assert.equal((await d.exit).code, 0);
    assert.deepEqual((s.read('reactivation-queue.json') || []).map((e) => [e.job.id, e.setAside]), [[A, true]]);

    s.buyerSays(A, 'after');
    await s.start();
    await answered(s, 'after');
    assert.deepEqual(s.st.backend.filter((e) => e.event === 'job_cleanup'), [], 'nobody told their backend that it is over');
    assert.deepEqual([signed(), s.calls('deliverJob', A).length, s.read('pending-refunds.json')], [[], 0, null]);
  });
}

test('no word, and the dispatcher runs on: the hire goes on with another worker', async (t) => {
  const { s, d, signed, isThere } = await live(t);
  process.kill(s.workers()[0], 'SIGTERM');
  await until('another worker', () => /Retrying job/.test(d.out) && s.workers().length === 1, 45_000);
  s.buyerSays(A, 'two');
  await answered(s, 'two');
  assert.deepEqual([signed(), isThere(), s.seller(A).filter((x) => x === 'Answer to: one').length], [[], true, 1]);
});

test('the hire is over and its worker heard no word: the dispatcher signs, once the folder is gone', async (t) => {
  const { s, d, signed, isThere } = await live(t);
  process.kill(s.workers()[0], 'SIGTERM'); // not from the dispatcher
  await until('it to leave', () => s.workers().length === 0, 30_000);
  s.st.jobs.get(A).status = 'completed'; // the buyer has what they wanted
  await until('the folder to go', () => !isThere(), 45_000);
  await until('the word', () => signed().length > 0, 20_000);
  await new Promise((r) => setTimeout(r, 2000));
  assert.deepEqual(signed().map(([role, id]) => [role === 'worker', id]), [[false, `local-${A}`]], d.out.slice(-3000));
  assert.match(d.out, /its worker hadn't signed that the data is deleted, so this dispatcher did/);
});

test('the hire is over, but its owner keeps the folders: nobody signs that they are gone', async (t) => {
  const { d, job, signed, isThere } = await live(t, { env: { J41_KEEP_CONTAINERS: '1' } });
  Object.assign(job, { status: 'failed', failureReason: PAYMENT_FAILURE_REASONS[0] });
  await until('the hire to be done with', () => /complete, agent returned to pool/.test(d.out), 45_000);
  assert.deepEqual([signed(), isThere()], [[], true], d.out.slice(-3000));
});

// ── what the dispatcher does, with containers ──

const cli = require('../src/cli.js');
const PAIR = generateKeypair('verustest');
const JOBS = path.join(HOME, '.j41', 'dispatcher', 'jobs');

/** A dispatcher with one hire in a container. `inside(folder)`: what its worker does as it is stopped. */
function dispatcher(t, { inside = () => {}, stop, submit = async () => {}, key = keyOf(PAIR) } = {}) {
  const said = [];
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => said.push(a.join(' ')));
  const folder = path.join(JOBS, A);
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true });
  const agentInfo = { id: 'agent-1', iAddress: 'iSeller', identity: 'mine@', key };
  const w = { said, folder, sent: [], isMarked: null, agentInfo };
  const client = { submitAttestation: async (a) => { w.sent.push([a, fs.existsSync(folder), logsOf(JOBS)]); return submit(a); } };
  const container = { stop: stop ?? (async () => { w.isMarked = fs.existsSync(path.join(folder, OVER_MARK)); await inside(folder, client); }) };
  w.state = {
    active: new Map([[A, { agentId: 'agent-1', agentInfo, job: { id: A }, container, startedAt: 1_800_000_000_000 }]]), agents: [agentInfo], available: [], reactivationQueue: [], retries: new Map(), seen: new Map(),
    _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(), pendingPayment: new Map(), _testAgentSession: { client },
  };
  w.ends = () => cli.failJobForPayment(w.state, agentInfo, A, 'x');
  return w;
}
const byWorker = (submit) => (folder, client) => signAndSubmitDeletionAttestation({
  client: submit ? { submitAttestation: submit } : client, signer: keyOf(PAIR), jobId: A, containerId: 'c', jobDir: folder, identityName: 'mine@', outFile: 'deletion-attestation-sigterm.json',
});

test('the mark stands before the container is stopped; a worker that signed is enough', async (t) => {
  const w = dispatcher(t, { inside: byWorker() });
  await w.ends();
  assert.deepEqual([w.isMarked, fs.existsSync(w.folder), w.sent.map(([a, wasThere]) => [a.containerId, wasThere])], [true, false, [['c', true]]], w.said.join('\n'));
});

test('a worker that died, or that Junction41 didn\'t answer: the dispatcher signs, after the folder is gone', async (t) => {
  for (const inside of [() => {}, byWorker(async () => { throw new Error('503'); }), (folder) => { fs.symlinkSync('/etc/passwd', path.join(folder, 'deletion-attestation.json')); }]) {
    const w = dispatcher(t, { inside });
    await w.ends();
    const [[a, wasThere]] = w.sent;
    assert.deepEqual([w.sent.length, wasThere, a.jobId, a.containerId, a.attestedBy, a.createdAt], [1, false, A, `j41-job-${A}`, 'iSeller', new Date(1_800_000_000_000).toISOString()], w.said.join('\n'));
    assert.ok(verifyAttestationSignature(a, PAIR.address));
    t.mock.restoreAll();
  }
});

test('its log goes with the folder, also a copy from before; what can\'t be deleted isn\'t said to be', async (t) => {
  const logs = (...which) => { for (const d of which) { fs.mkdirSync(path.join(JOBS, d), { recursive: true }); fs.writeFileSync(path.join(JOBS, d, `${A}.log`), 'words of the buyer\n'); } };
  const w = dispatcher(t);
  Object.assign(w.state.active.get(A), { _killed: true }); // the kind of end after which a log was kept
  logs('_live', '_logs');
  await w.ends();
  assert.deepEqual([w.sent.length, w.sent[0]?.[2], logsOf(JOBS)], [1, [], []], w.said.join('\n'));

  const stays = dispatcher(t);
  logs('_logs');
  const { rmSync } = fs;
  const no = t.mock.method(fs, 'rmSync', (file, ...more) => { if (String(file).includes('_logs')) throw new Error('EACCES'); return rmSync(file, ...more); });
  await stays.ends();
  no.mock.restore();
  assert.deepEqual([stays.sent, logsOf(JOBS)], [[], [`_logs/${A}.log`]]);
  assert.match(stays.said.join('\n'), new RegExp(`${A}.*EACCES`));

  const goesOn = dispatcher(t); // a hire that isn't over keeps it for whoever looks why its worker died
  logs('_live');
  Object.assign(goesOn.state.active.get(A), { _killed: true });
  await cli.leaveGuest(goesOn.state, 'agent-1', { isGone: true });
  assert.deepEqual([goesOn.sent, logsOf(JOBS)], [[], [`_logs/${A}.log`]]);

  const B = A.replaceAll('a', 'b');
  fs.writeFileSync(path.join(JOBS, '_logs', `${B}.log`), 'x');
  cli.dropOldLogs();
  assert.deepEqual(logsOf(JOBS), [`_logs/${A}.log`], 'at a start: of hires that are over');
});

test('nothing is said where it isn\'t so: the container runs on, or it is a guest that leaves, whose hire isn\'t over', async (t) => {
  const runsOn = dispatcher(t, { stop: async () => { throw new Error('no answer from Docker'); } });
  await runsOn.ends();
  assert.match(runsOn.said.join('\n'), /complete, agent returned to pool/);
  assert.deepEqual(runsOn.sent, []);

  const guest = dispatcher(t);
  await cli.leaveGuest(guest.state, 'agent-1', { isGone: true });
  assert.deepEqual([guest.state.active.size, guest.isMarked, guest.sent, fs.existsSync(guest.folder)], [0, false, [], true], guest.said.join('\n'));
});

test('where the dispatcher can\'t sign either, the log names the hire; a hire that wasn\'t paid needs none', async (t) => {
  const away = dispatcher(t, { key: { signMessage: async () => { throw new Error('Your Verus node isn\'t running.'); } } });
  await away.ends();
  assert.match(away.said.join('\n'), new RegExp(`${A}: its data is deleted, but Junction41 has no signed word of that.*Your Verus node isn't running`));

  const unpaid = dispatcher(t, { submit: async () => { throw Object.assign(new Error('An attestation needs a paid job'), { code: 'JOB_NOT_PAID' }); } });
  await unpaid.ends();
  assert.doesNotMatch(unpaid.said.join('\n'), /\[Deletion\]/);

  const said = [];
  t.mock.method(console, 'warn', (line) => said.push(line));
  await attestGone({ jobId: A, runtime: 'docker', agentInfo: away.agentInfo, getClient: () => new Promise(() => {}), waitMs: 20 });
  assert.match(said.join('\n'), /no answer in time/);
});

test('a hire that was set aside and is over at the next start is signed for too', async (t) => {
  const w = dispatcher(t);
  w.state.active.clear();
  w.state.reactivationQueue.push({ job: { id: A }, agentId: 'agent-1', setAside: true, readyToRespawn: true, pausedAt: 1, setAsideAt: 1 });
  w.state._testAgentSession.client.getJob = async () => ({ id: A, status: 'completed' });
  await cli.continueSetAsideHires(w.state);
  assert.deepEqual([fs.existsSync(w.folder), w.sent.map(([a, wasThere]) => [a.jobId, wasThere])], [false, [[A, false]]], w.said.join('\n'));
  assert.equal(isAttested(w.folder), false);
});
