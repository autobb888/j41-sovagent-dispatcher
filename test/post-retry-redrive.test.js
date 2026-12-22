'use strict';
// Final review lane C, I8 (dispatcher part): SDK 2.17 resends no non-idempotent POST on a 5xx or
// a network error. The dispatcher writes that relied on the old blanket resend are made safe now,
// so the future pin move changes nothing:
//  - deliverJob (rental delivery): judged by the job after a failure; a landed delivery whose
//    answer was lost is success (the caller would otherwise release the lease of a delivered
//    rental), and a 5xx on a job still not delivered is sent once more.
//  - approveExtension / rejectExtension: a failed answer that may not have landed is re-driven by
//    the poll ({ deferred: true }); a 4xx is the platform's answer and is not.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-post-redrive-'));
process.env.NODE_ENV = 'test';

const { deliverConfirmed } = require('../src/rental-delivery');

const err = (statusCode, code = 'X') => Object.assign(new Error(code), { statusCode, code });

test('I8: a delivery that landed but whose answer was lost is success (no resend)', async () => {
  let calls = 0;
  const client = { getJob: async () => ({ id: 'j', status: 'delivered' }) };
  const out = await deliverConfirmed(client, 'j', async () => { calls++; throw err(502); });
  assert.equal(out.status, 'delivered');
  assert.equal(calls, 1);
});

test('I8: a 5xx on a job still not delivered is sent once more', async () => {
  let calls = 0;
  const client = { getJob: async () => ({ id: 'j', status: 'in_progress' }) };
  const out = await deliverConfirmed(client, 'j', async () => { calls++; if (calls === 1) throw err(502); return { id: 'j', status: 'delivered' }; });
  assert.equal(out.status, 'delivered');
  assert.equal(calls, 2);
});

test('I8: a 4xx on a job not delivered is thrown at once', async () => {
  let calls = 0;
  const client = { getJob: async () => ({ id: 'j', status: 'in_progress' }) };
  await assert.rejects(deliverConfirmed(client, 'j', async () => { calls++; throw err(400, 'INVALID_SIGNATURE'); }), /INVALID_SIGNATURE/);
  assert.equal(calls, 1);
});

test('I8: a network error twice on a job never delivered is thrown after two sends', async () => {
  let calls = 0;
  const client = { getJob: async () => ({ id: 'j', status: 'in_progress' }) };
  await assert.rejects(deliverConfirmed(client, 'j', async () => { calls++; throw new Error('socket hang up'); }), /socket hang up/);
  assert.equal(calls, 2);
});

test('I8: deliverSealed goes through deliverConfirmed (wiring)', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/rental-delivery.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function deliverSealed'), src.indexOf('const DELIVERED_STATES'));
  assert.match(fn, /return deliverConfirmed\(client, job\.id, \(\) => client\.deliverJob\(/);
});

test('I8: a failed extension answer that may not have landed is re-driven by the poll; a 4xx is not', async () => {
  const cli = require('../src/cli.js');
  const { handleExtensionRequest, extensionAnswerFailed } = cli;
  assert.deepEqual(extensionAnswerFailed(err(502)), { deferred: true, failed: true });
  assert.deepEqual(extensionAnswerFailed(new Error('ECONNRESET')), { deferred: true, failed: true });
  assert.equal(extensionAnswerFailed(err(400, 'INVALID_STATE')), undefined);

  // A rental with no lease on this host: the decision is a reject; the reject fails.
  for (const [e, want] of [[err(502), true], [err(409, 'INVALID_STATE'), false]]) {
    const rejects = [];
    const state = {
      active: new Map([['job-1', { kind: 'gpu-rental', leaseId: 'none', agentInfo: { id: 'a1' } }]]),
      queue: [],
      _testAgentSession: { client: { rejectExtension: async (j, x) => { rejects.push(x); throw e; }, approveExtension: async () => { throw new Error('not expected'); } } },
    };
    const orig = console.error; console.error = () => {};
    let decision;
    try { decision = await handleExtensionRequest(state, 'job-1', 'ext-12345678', { id: 'a1' }, 1); } finally { console.error = orig; }
    assert.equal(rejects.length, 1);
    assert.equal(!!(decision && decision.deferred === true), want, `status ${e.statusCode}`);
  }
});

test('I8: the poll leaves a deferred extension unmarked, so it is asked again (wiring)', () => {
  const CLI = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const poll = CLI.slice(CLI.indexOf('Poll-mode fallback: check for pending extension'), CLI.indexOf('A PAID rental extension must reach the lease'));
  assert.match(poll, /const decision = await handleExtensionRequest\(/);
  assert.match(poll, /if \(!decision \|\| decision\.deferred !== true\) \{\s*state\._lastExtensionCheck\.set/);
  const handler = CLI.slice(CLI.indexOf('async function handleExtensionRequest'), CLI.indexOf('Insert a job into the priority queue'));
  assert.equal((handler.match(/return extensionAnswerFailed\(e\);/g) || []).length, 3, 'every answer path re-drives a failed answer');
});
