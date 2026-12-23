'use strict';
/**
 * 2.40.1, finding 6: one old dispute kept a sovagent `busy` until its refund was sent. A worker that waits on a dispute does
 * nothing, so it takes no place from a new hire. A rework that was agreed is work again.
 */
process.env.NODE_ENV = 'test';
process.env.J41_MAX_CONCURRENT = '1';
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'disputed-place-'));
fs.mkdirSync(path.join(process.env.HOME, '.j41', 'dispatcher'), { recursive: true });
os.freemem = () => 64 * 1024 ** 3;
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pollForJobs } = require('../src/cli.js');
const { buildAgents, buildStatus } = require('../src/control.js');
const setAside = require('../src/set-aside.js');

const A = { id: 'labour-1', identity: 'labour-1.agentplatform@', iAddress: 'iA' };
const B = { id: 'labour-2', identity: 'labour-2.agentplatform@', iAddress: 'iB' };
const OLD = 'old-dispute-0000';
const NEW = 'new hire'; // no id that a worker gets: its start is refused where the worker would begin
const paid = (id, seller) => ({ id, status: 'in_progress', sellerVerusId: seller, buyerVerusId: 'iBuyer', amount: 5, currency: 'VRSCTEST', payment: { verified: true }, createdAt: new Date().toISOString() });

function rig({ old = 'disputed', kind, listed = [] } = {}) {
  const sent = [];
  const jobs = { [OLD]: { ...paid(OLD, 'iA'), status: old, dispute: { action: old === 'rework' ? 'rework' : null } } };
  const client = {
    getJob: async (id) => jobs[id] || listed.find((j) => j.id === id),
    getMyJobs: async ({ status } = {}) => ({ data: listed.filter((j) => !status || j.status === status) }),
    getExtensions: async () => [], getWorkspaceStatus: async () => { throw new Error('none'); },
  };
  const state = {
    agents: [A, B], _testAgentSession: { client }, capabilities: new Map(), modelGone: new Map(), network: 'verustest',
    active: new Map([[OLD, { agentId: A.id, agentInfo: A, kind, job: jobs[OLD], startedAt: Date.now(), process: { connected: true, send: (m) => sent.push(m.type), kill() {} } }]]),
    seen: new Map([[OLD, Date.now()]]), available: [B], queue: [], retries: new Map(), pendingPayment: new Map(), platformStatus: new Map(),
    reactivationQueue: [], _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(), agentSessions: new Map(), emitEvent() {},
  };
  return { state, sent, jobs, listed };
}

/** With which sovagents the hire was to start. */
const startsWith = (said) => [...said.matchAll(/(?:Starting job|Processing queued job new hire) with (\S+)/g)].map((m) => m[1]);

const quietly = async (f) => {
  const { log, warn, error } = console;
  const said = [];
  console.log = console.warn = console.error = (...a) => said.push(a.join(' '));
  try { await f(); } finally { Object.assign(console, { log, warn, error }); }
  return said.join('\n');
};

test('a disputed job takes no place once its worker knows of the dispute; a rental and an agreed rework do', async () => {
  const r = rig();
  assert.equal(setAside.fullForNewHires(r.state, 1), true, 'not known yet: as any other job');
  await quietly(() => pollForJobs(r.state));
  assert.deepEqual(r.sent, ['dispute.filed']);
  assert.equal(setAside.fullForNewHires(r.state, 1), false);
  r.jobs[OLD].status = 'rework';
  await quietly(() => pollForJobs(r.state));
  assert.deepEqual(r.sent, ['dispute.filed', 'dispute.rework_accepted'], 'the rework starts in the worker it has');
  assert.equal(setAside.fullForNewHires(r.state, 1), true, 'and is work again');
  const rental = rig({ kind: 'gpu-rental' });
  rental.state._lastSentStatus.set(OLD, 'disputed');
  assert.equal(setAside.fullForNewHires(rental.state, 1), true, 'its machine runs');
});

test('a new hire of the same sovagent starts beside its dispute', async () => {
  const r = rig();
  await quietly(() => pollForJobs(r.state));
  r.state.agents = [A]; // Junction41 lists it to its seller only
  r.listed.push(paid(NEW, 'iA'));
  const said = await quietly(() => pollForJobs(r.state));
  assert.deepEqual(startsWith(said), ['labour-1'], said);
});

test('a hire that waited for a place gets it when the dispute comes, and with the sovagent that sold it', async () => {
  const r = rig({ old: 'in_progress' });
  r.state.seen.set(NEW, Date.now());
  r.state.queue.push({ ...paid(NEW, 'iA'), assignedAgent: A });
  assert.deepEqual(startsWith(await quietly(() => pollForJobs(r.state))), [], 'no place yet');
  r.jobs[OLD].status = 'disputed';
  const said = await quietly(() => pollForJobs(r.state)); // the dispute reaches the worker, and the place is free
  assert.deepEqual(startsWith(said), ['labour-1'], `labour-2 is free, and it isn't its hire\n${said}`);
});

test('busy is who works: the views say available, and name the dispute', () => {
  const r = rig();
  r.state._lastSentStatus.set(OLD, 'disputed');
  const [row] = buildAgents(r.state).agents;
  assert.deepEqual([row.status, row.currentJob, row.disputedJobs], ['available', null, [OLD.slice(0, 8)]]);
  assert.deepEqual(buildStatus(r.state, Date.now()).agents, { total: 2, available: 2, busy: 0 });
  r.state._lastSentStatus.set(OLD, 'rework');
  const [again] = buildAgents(r.state).agents;
  assert.deepEqual([again.status, again.currentJob, again.disputedJobs], ['busy', OLD.slice(0, 8), []]);
  assert.deepEqual(buildStatus(r.state, Date.now()).agents, { total: 2, available: 1, busy: 1 });
});
