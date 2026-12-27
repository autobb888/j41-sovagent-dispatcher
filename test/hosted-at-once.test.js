'use strict';
/** A guest has so many hires at once as [guests] says. The next one waits, however many places are free, and holds nobody else up. */
process.env.J41_MAX_CONCURRENT = '9';
const os = require('node:os');
os.freemem = () => 64 * 1024 ** 3;
const test = require('node:test');
const assert = require('node:assert/strict');
const { layOut, OWNER, GUEST, MINE } = require('./helpers/guest-home');
const cli = require('../src/cli.js');

const hire = (id, seller) => ({ id, status: 'in_progress', sellerVerusId: seller, buyerVerusId: 'iBuyer', amount: 5, currency: 'VRSCTEST', payment: { verified: true, address: seller === GUEST ? OWNER : seller }, createdAt: new Date().toISOString() });
const works = (agentId) => ({ agentId, agentInfo: { id: agentId }, job: hire('w', GUEST), startedAt: Date.now(), process: { connected: true, send() {}, kill() {} } });

function stateWith({ jobs = {}, active = [], queue = [], events = {} }) {
  const agents = [['mine', MINE], ['guest', GUEST]].map(([id, iAddress]) => ({ id, iAddress, identity: `${id}.agentplatform@` }));
  const client = {
    getJob: async (id) => Object.values(jobs).flat().find((j) => j.id === id),
    getMyJobs: async ({ status } = {}) => ({ data: !status || status === 'in_progress' ? Object.values(jobs).flat() : [], meta: {} }),
    getExtensions: async () => [], getWorkspaceStatus: async () => { throw new Error('none'); }, ...events,
  };
  return {
    agents, _testAgentSession: { client }, capabilities: new Map(), modelGone: new Map(), network: 'verustest', active: new Map(active), seen: new Map(), available: [...agents], queue, retries: new Map(), pendingPayment: new Map(), platformStatus: new Map(),
    reactivationQueue: [], _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(), agentSessions: new Map(), emitEvent() {},
    sealedHires: { working: () => 0, workingOn: () => [], poll() {}, isSealed: () => false, heard: async () => false },
  };
}
async function quietly(fn) {
  const { log, warn, error } = console;
  const said = [];
  console.log = console.warn = console.error = (...a) => said.push(a.join(' '));
  try { await fn(); } finally { Object.assign(console, { log, warn, error }); }
  return said.join('\n');
}

test.before(() => layOut());

test('the third hire of a guest waits in the line while two are worked on, and one\'s own goes past it', async () => {
  const state = stateWith({ active: [['a-1', works('guest')], ['a-2', works('guest')]], queue: [{ ...hire('waits', GUEST), assignedAgent: { id: 'guest' } }, { ...hire('own', MINE), assignedAgent: { id: 'mine' } }] });
  const said = await quietly(() => cli.pollForJobs(state));
  assert.match(said, /Processing queued job own with mine/);
  assert.doesNotMatch(said, /Processing queued job waits/);
  assert.ok(state.queue.some((j) => j.id === 'waits'));
});

test('a paid one that a poll finds, or that Junction41 tells of, is put in the line', async () => {
  const full = [['a-1', works('guest')], ['a-2', works('guest')]];
  const polled = stateWith({ jobs: { guest: [hire('new-1', GUEST)] }, active: full });
  polled.agents = polled.agents.slice(1);
  const said = await quietly(() => cli.pollForJobs(polled));
  assert.deepEqual(polled.queue.map((j) => j.id), ['new-1'], said.slice(-1500));
  const told = stateWith({ jobs: { guest: [hire('new-2', GUEST)] }, active: full });
  const heard = await quietly(() => cli.handleWebhookEvent(told, 'guest', { event: 'job.started', data: { jobId: 'new-2' } }));
  assert.deepEqual(told.queue.map((j) => j.id), ['new-2'], heard.slice(-1500));
});

test('Junction41 says that an owner said yes: it is looked at once', async () => {
  const state = stateWith({});
  const looks = [];
  state.guests = { look: async (isNow) => { looks.push(isNow); } };
  await quietly(() => cli.handleWebhookEvent(state, 'mine', { event: 'guest.agreed', data: { guestId: 'g' } }));
  assert.deepEqual(looks, [true]);
});
