'use strict';
/** A job that ended (a dispute, a default, a failed attach) while its worker was still working: nobody runs it again. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-job-over-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
fs.mkdirSync(path.join(HOME, '.j41', 'dispatcher'), { recursive: true });
fs.writeFileSync(path.join(HOME, '.j41', 'dispatcher', 'config.json'), JSON.stringify({ runtime: 'local' }));
const { _cleanupCompletedJobs } = require('../src/cli.js');
const { takesNoDelivery } = require('../src/job-agent.js');
const { AS_PAID, AS_SIGNED } = require('./helpers/signed-hire');

const JOB = '11111111-1111-4111-8111-111111111111';

test('the platform\'s two ways to say that a job takes no delivery: at the upload and at the delivery itself', () => {
  assert.equal(takesNoDelivery({ code: 'JOB_CLOSED', message: 'Cannot upload files to a job that is over' }), true);
  assert.equal(takesNoDelivery({ code: 'INVALID_STATUS', message: 'x' }), true);
  assert.equal(takesNoDelivery({ message: 'Cannot deliver job in status paused' }), true);
  assert.equal(takesNoDelivery({ code: 'FILE_LIMIT', message: 'Maximum 50 files per job' }), false);
  assert.equal(takesNoDelivery(new Error('fetch failed')), false);
  // main() runs only as a process of its own, so this is how far a test gets: the catch around the delivery asks it.
  assert.match(fs.readFileSync(path.join(__dirname, '../src/job-agent.js'), 'utf8'), /await publishFinishedJob\([\s\S]{0,900}?\} catch \(e\) \{[\s\S]{0,300}?if \(takesNoDelivery\(e\)\) \{/);
});

test('a worker that died is started again only while its job is still open', async () => {
  const after = async (status) => {
    const agentInfo = { id: 'a-1', identity: 'a-1@' };
    const state = {
      hireChecks: AS_SIGNED, paymentLook: AS_PAID,
      agents: [agentInfo], available: [], queue: [], seen: new Map(), retries: new Map(), pendingPayment: new Map(), emitEvent() {},
      _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(),
      active: new Map([[JOB, { agentId: 'a-1', agentInfo, process: { exitCode: 1 } }]]),
      _testAgentSession: { client: { getJob: async () => ({ id: JOB, status }) } },
    };
    try {
      await _cleanupCompletedJobs(state);
    } catch (e) { // without --dev-unsafe no worker starts here: this is the start
      assert.match(e.message, /Local mode blocked/);
      return 'started';
    }
    return state.active.has(JOB) ? 'kept' : 'ended';
  };
  for (const status of ['delivered', 'completed', 'cancelled', 'resolved', 'resolved_rejected', 'defaulted', 'attach_failed']) {
    assert.equal(await after(status), 'ended', status);
  }
  assert.equal(await after('in_progress'), 'started');
});
