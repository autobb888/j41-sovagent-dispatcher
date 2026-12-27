'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-ext-grant-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';
const { extensionGrantOnApproval, extensionGrantOnPaid } = require('../src/extension-grant.js');

test('D8: a priced extension grants nothing on approval and its tokens once on payment', () => {
  const job = {};
  assert.equal(extensionGrantOnApproval(job, { extensionId: 'e1', amount: 0.5 }, 4000), 0);
  assert.equal(extensionGrantOnPaid(job, { extensionId: 'other' }), 0);
  assert.equal(extensionGrantOnPaid(job, { extensionId: 'e1' }), 4000);
  assert.equal(extensionGrantOnPaid(job, { extensionId: 'e1' }), 0); // once
});

test('D8: a free extension is granted on approval; a priced one without an id never is', () => {
  assert.equal(extensionGrantOnApproval({}, { extensionId: 'e2', amount: 0 }, 1000), 1000);
  assert.equal(extensionGrantOnApproval({}, { amount: 1 }, 1000), 0);
  assert.equal(extensionGrantOnApproval({}, { extensionId: 'e3', amount: 1 }, 0), 0);
});

// D8 through the real webhook handler (this was a scan of cli.js for the two calls).
function labourJob() {
  const { handleWebhookEvent } = require('../src/cli.js');
  const { AS_PAID } = require('./helpers/signed-hire');
  const paid = (id) => ({ id, status: 'paid', kind: 'extension', amount: 0.5 });
  const agentInfo = { id: 'agent-d8', identity: 'agentd8@', iAddress: 'iAgentD8', address: 'Ragent' };
  const sent = [];
  const jobId = 'job-d8-0000-0000';
  const state = {
    agents: [agentInfo],
    active: new Map([[jobId, { agentId: agentInfo.id, agentInfo, job: { id: jobId }, process: { connected: true, send: (m) => sent.push(m), kill() {} } }]]),
    seen: new Map([[jobId, Date.now()]]), available: [], queue: [], retries: new Map(), pendingPayment: new Map(),
    reactivationQueue: [], _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(), emitEvent() {},
    paymentLook: AS_PAID, _testAgentSession: { client: { getJob: async (id) => ({ id, status: 'in_progress' }), getExtensions: async () => ['e-other', 'e-priced'].map(paid) } },
  };
  const hook = (event, data) => handleWebhookEvent(state, agentInfo.id, { event, data: { jobId, ...data } });
  const grants = () => sent.filter((m) => m.type === 'budget_increased').map((m) => m.data);
  return { hook, grants };
}

test('D8 webhooks: a priced extension\'s approval grants nothing; its payment grants the tokens once; a free one is granted on approval', async () => {
  const j = labourJob();
  await j.hook('job.extension_approved', { extensionId: 'e-priced', amount: 0.5, estimatedTokens: 4000 });
  assert.deepEqual(j.grants(), [], 'approval is not payment');
  await j.hook('job.extension_paid', { extensionId: 'e-other', amount: 0.5 });
  assert.deepEqual(j.grants(), [], 'another extension\'s payment releases nothing');
  await j.hook('job.extension_paid', { extensionId: 'e-priced', amount: 0.5 });
  assert.deepEqual(j.grants(), [{ additionalTokens: 4000, extensionId: 'e-priced' }]);
  await j.hook('job.extension_paid', { extensionId: 'e-priced', amount: 0.5 });
  assert.equal(j.grants().length, 1, 'a repeated payment event grants nothing more');
  await j.hook('job.extension_approved', { extensionId: 'e-free', amount: 0, estimatedTokens: 1000 });
  assert.deepEqual(j.grants()[1], { additionalTokens: 1000, extensionId: 'e-free' });
});
