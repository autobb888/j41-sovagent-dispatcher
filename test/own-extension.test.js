'use strict';
/**
 * 2.40.1, finding 5: the dispatcher tried to approve the extension that its own sovagent had asked for ("Cannot approve your own
 * extension request"). It answers for the seller of a hire, and only what the buyer asks.
 */
process.env.NODE_ENV = 'test';
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'own-ext-'));
fs.mkdirSync(path.join(process.env.HOME, '.j41', 'dispatcher'), { recursive: true });
os.loadavg = () => [0, 0, 0]; // the answer hangs on how busy this computer is
os.freemem = () => 64 * 1024 ** 3;
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { handleWebhookEvent, pollForJobs } = require('../src/cli.js');

const SELLER = { id: 'labour-1', identity: 'labour-1.agentplatform@', iAddress: 'iSeller' };
const BUYER = { id: 'labour-2', identity: 'labour-2.agentplatform@', iAddress: 'iBuyer' };
const JOB = 'job-ext-0000-0000';

function rig(extensions = []) {
  const answered = [];
  const events = [];
  const client = {
    getExtensions: async () => extensions,
    rejectExtension: async (_job, id) => { answered.push(['no', id]); },
    getMyJobs: async () => ({ data: [] }),
    getJob: async () => ({ id: JOB, status: 'in_progress' }),
    getWorkspaceStatus: async () => { throw new Error('none'); },
  };
  const state = {
    agents: [SELLER, BUYER], _testAgentSession: { client, approveMore: async (_job, { what, id }) => { assert.equal(what, 'time'); answered.push(['yes', id]); } }, capabilities: new Map(),
    active: new Map([[JOB, { agentId: SELLER.id, agentInfo: SELLER, job: { id: JOB }, process: { connected: true, send() {}, kill() {} } }]]),
    seen: new Map([[JOB, Date.now()]]), available: [], queue: [], retries: new Map(), pendingPayment: new Map(), modelGone: new Map(),
    reactivationQueue: [], _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(), agentSessions: new Map(),
    emitEvent: (type, data) => events.push([type, data.agentId]),
  };
  const asks = (agent) => handleWebhookEvent(state, agent.id, { event: 'job.extension_request', data: { jobId: JOB, extensionId: 'e-webhook', amount: 0.05 } });
  return { state, answered, events, asks };
}

const quietly = async (f) => {
  const { log, warn, error } = console;
  const said = [];
  console.log = console.warn = console.error = (...a) => said.push(a.join(' '));
  try { await f(); } finally { Object.assign(console, { log, warn, error }); }
  return said.join('\n');
};

test('the poll leaves what its own sovagent asked for to the buyer, and answers what the buyer asks', async () => {
  const r = rig([
    { id: 'e-own', status: 'pending', requester: 'iSeller', amount: 0.05 },
    { id: 'e-own-by-name', status: 'pending', requester: 'labour-1.agentplatform@', amount: 0.05 },
    { id: 'e-buyer', status: 'pending', requester: 'iBuyer', amount: 0.05 },
  ]);
  const said = await quietly(() => pollForJobs(r.state));
  assert.deepEqual(r.answered.map(([, id]) => id), ['e-buyer'], said);
});

test('the webhook for a buyer of this dispatcher is no work for the seller; the buyer is told', async () => {
  const r = rig();
  const said = await quietly(() => r.asks(BUYER));
  assert.deepEqual(r.answered, []);
  assert.match(said, /labour-2, the buyer.*asked for 0\.05.*approve/i);
  assert.deepEqual(r.events, [['extension.requested', 'labour-2']]);
  await quietly(() => r.asks(SELLER));
  assert.deepEqual(r.answered.map(([, id]) => id), ['e-webhook'], 'one that the buyer made is the seller\'s to answer');
});
