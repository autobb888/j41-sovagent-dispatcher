'use strict';
/** A sovagent with more hires than one page of Junction41's lists: after a restart each paid one is found, however old its order is. */
process.env.NODE_ENV = 'test';
process.env.J41_MAX_CONCURRENT = '1';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-pages-'));
fs.mkdirSync(path.join(process.env.HOME, '.j41', 'dispatcher'), { recursive: true });
os.freemem = () => 64 * 1024 ** 3;
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { pollForJobs } = require('../src/cli.js');
const { jobsOfPoll } = require('../src/job-pages');

after(() => fs.rmSync(process.env.HOME, { recursive: true, force: true }));

const A = { id: 'labour-1', identity: 'labour-1.agentplatform@', iAddress: 'iA' };
const hire = (id, status, more = {}) => ({ id, status, sellerVerusId: 'iA', buyerVerusId: 'iBuyer', amount: 5, currency: 'VRSCTEST', payment: { verified: true }, createdAt: new Date().toISOString(), ...more });
const many = (n, name, status, more) => Array.from({ length: n }, (_, i) => hire(`${name}-${i}`, status, more));
/** As Junction41 answers: the newest first, 20 without a number and never more than 100. */
const junction41 = (all, asked = []) => ({
  getJob: async (id) => all.find((j) => j.id === id),
  getMyJobs: async ({ status, limit = 20, offset = 0 } = {}) => {
    asked.push(status ?? 'any');
    return { data: all.filter((j) => !status || j.status === status).slice(offset, offset + Math.min(limit, 100)), meta: {} };
  },
  getExtensions: async () => [], getWorkspaceStatus: async () => { throw new Error('none'); },
});

test('a poll with every place taken puts each paid hire in the line, also those behind the newest 20', async () => {
  const all = [...many(30, 'done', 'completed'), ...many(130, 'paid', 'in_progress'), ...many(3, 'free', 'accepted', { amount: 0 }), hire('sealed-old', 'in_progress', { sealed: { suite: 2 } })];
  const toSealed = [];
  const busy = hire('busy', 'in_progress');
  const state = {
    agents: [A], _testAgentSession: { client: junction41(all) }, capabilities: new Map(), modelGone: new Map(), network: 'verustest',
    active: new Map([['busy', { agentId: 'other', agentInfo: { id: 'other' }, job: busy, startedAt: Date.now(), process: { connected: true, send() {}, kill() {} } }]]),
    seen: new Map([['busy', Date.now()]]), available: [], queue: [], retries: new Map(), pendingPayment: new Map(), platformStatus: new Map(),
    reactivationQueue: [], _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(), agentSessions: new Map(), emitEvent() {},
    sealedHires: { working: () => 0, poll: (agent, jobs) => toSealed.push(...jobs.filter((j) => j.sealed).map((j) => j.id)), isSealed: (agent, id, job) => Boolean(job?.sealed) },
  };
  const { log, warn, error } = console;
  const said = [];
  console.log = console.warn = console.error = (...a) => said.push(a.join(' '));
  try { await pollForJobs(state); } finally { Object.assign(console, { log, warn, error }); }
  assert.deepEqual([state.queue.filter((j) => j.id.startsWith('paid-')).length, state.queue.filter((j) => j.id.startsWith('free-')).length], [130, 3], said.slice(-5).join('\n'));
  assert.deepEqual(toSealed, ['sealed-old'], 'the sealed ones are looked for in the same list');
});

test('a seller with few jobs costs three questions, and a list that doesn\'t come whole is said', async () => {
  const asked = [];
  const few = await jobsOfPoll(junction41([hire('a', 'accepted'), hire('b', 'in_progress')], asked), { most: 200 });
  assert.deepEqual([few.jobs.map((j) => j.id), few.troubles, asked.sort()], [['a', 'b'], [], ['any', 'in_progress', 'requested']]);
  const all = many(150, 'paid', 'in_progress');
  const client = junction41(all);
  const cut = { getMyJobs: async (q) => { if (q.offset === 100) throw new Error('Too many\u001b[2J requests'); return client.getMyJobs(q); } };
  const { jobs, troubles } = await jobsOfPoll(cut, { most: 200 });
  assert.equal(jobs.length, 100);
  assert.deepEqual(troubles, ['the list of running hires didn\'t come whole (Too many [2J requests). The next poll asks again.']);
});

test('a hire that moves on while the lists come counts as the later of the two says', async () => {
  const answers = { any: [hire('a', 'accepted'), hire('b', 'accepted')], in_progress: [hire('a', 'in_progress')], requested: [hire('b', 'requested')] };
  const { jobs } = await jobsOfPoll({ getMyJobs: async ({ status = 'any' }) => ({ data: answers[status] }) }, { most: 200 });
  assert.deepEqual(jobs.map((j) => [j.id, j.status]), [['a', 'in_progress'], ['b', 'accepted']]);
});
