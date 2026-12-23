'use strict';
/**
 * The dispatcher's clock for a hire's worker spares one that has a dispute or a rework, in both runtimes: up to twelve times,
 * for a deadline is days away. The real poll starts the local worker; its clock is run by hand.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'local-clock-'));
process.env.HOME = HOME;
process.env.NODE_ENV = 'test';
const dispatcherDir = path.join(HOME, '.j41', 'dispatcher');
fs.mkdirSync(path.join(dispatcherDir, 'agents', 'agent-1'), { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(dispatcherDir, 'agents', 'agent-1', 'agent-config.json'), JSON.stringify({ executor: 'webhook' }));
fs.writeFileSync(path.join(dispatcherDir, 'config.json'), JSON.stringify({ runtime: 'local' }));
test.after(async () => {
  await new Promise((r) => { setTimeout(r, 100); });
  fs.rmSync(HOME, { recursive: true, force: true });
});

const signals = [];
const childProcess = require('node:child_process');
const { spawn } = childProcess;
childProcess.spawn = (command, args, options) => {
  if (!String(args?.[0]).endsWith('job-agent.js')) return spawn(command, args, options);
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 1, exitCode: null, send: () => true });
  child.kill = (signal) => { signals.push(signal); child.exitCode = 0; child.emit('exit', 0, null); return true; };
  return child;
};
/** The clock that was set last, and for how long. */
let clock;
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => {
  if (!/JobTimeout$/.test(fn.name)) return realSetTimeout(fn, ms, ...rest);
  clock = { fn, ms };
  return realSetTimeout(() => {}, 0);
};

const cli = require('../src/cli.js');
const { clearJobTimeout } = require('../src/job-lifetime');
const { keyOf } = require('./helpers/key-of');
const { newBuyer, signedJob, chainOf, SELLER } = require('./helpers/signed-hire');
const g = require('./helpers/signing-goldens');

for (const status of ['disputed', 'rework']) {
  test(`a local worker with a ${status} job isn't ended by the job clock`, async (t) => {
    const buyer = newBuyer();
    const chain = chainOf(buyer);
    signals.length = 0;
    clock = null;
    const agentInfo = { id: 'agent-1', identity: 'shop.agentplatform@', address: g.GOLDEN_ADDRESS, iAddress: SELLER, key: keyOf({ wif: g.goldenWif(), id: 'agent-1', iAddress: SELLER, identity: 'shop.agentplatform@' }) };
    const job = signedJob({ buyer, id: `1111111a-2222-4333-8444-00000000000${status.length}`, serviceType: 'agent', serviceId: 'svc-1', status: 'accepted', payment: { verified: true, txid: 'ab'.repeat(32) } });
    const state = {
      agents: [agentInfo], active: new Map(), seen: new Map(), queue: [], available: [agentInfo], pendingPayment: new Map(), retries: new Map(),
      capabilities: new Map([['agent-1', { services: [{ id: 'svc-1', serviceType: 'agent', price: 2, verusId: SELLER }] }]]),
      emitEvent: () => {}, chainSource: chain.node, _lastSentStatus: new Map(), _pendingWorkspace: new Map(), reactivationQueue: [],
      computeSupply: { getLeases: () => [] }, _devUnsafe: true, _containerCrashes: new Map(), _agentErrors: new Map(), _lastExtensionCheck: new Map(),
      _testAgentSession: { client: {
        ...chain.client, getJob: async () => structuredClone(job), getMyJobs: async () => ({ data: [structuredClone(job)] }), acceptJob: async () => {},
        getIdentityRaw: async () => ({ identity: { contentmultimap: {} } }), getService: async () => null, getJobExtensions: async () => ({ data: [] }),
      } },
    };
    t.after(() => state.active.forEach(clearJobTimeout));
    const said = [];
    for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => said.push(a.join(' ')));
    await cli.pollForJobs(state);
    for (let i = 0; i < 100 && !clock; i += 1) await new Promise((r) => { realSetTimeout(r, 20); });
    assert.equal(clock?.fn.name, '_onLocalJobTimeout', said.join('\n'));
    const { ms } = clock;

    state._lastSentStatus.set(job.id, status);
    job.status = status;
    for (let i = 1; i <= 12; i += 1) {
      const { fn } = clock;
      clock = null;
      await fn();
      assert.deepEqual([signals, clock?.ms], [[], ms], `time ${i}: ${said.slice(-2).join('\n')}`);
    }
    await clock.fn();
    assert.equal(signals.length > 0, true, 'but not for ever');
  });
}

test('the clock of the Docker workers has the same rule', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  for (const [fn, killer] of [['_onJobTimeout', 'stopJobContainer(state, job.id)'], ['_onLocalJobTimeout', 'stopJobLocal(state, job.id)']]) {
    const body = src.slice(src.indexOf(`async function ${fn}()`), src.indexOf(killer, src.indexOf(`async function ${fn}()`)));
    assert.match(body, new RegExp(`if \\(sparesDispute\\(state, \\w+, job\\.id\\)\\) \\{\\s*\\w+\\._timeoutTimer = setTimeout\\(${fn}, JOB_TIMEOUT_MS \\+ 60000\\);\\s*return;`), fn);
  }
});
