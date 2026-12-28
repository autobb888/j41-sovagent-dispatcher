'use strict';
/** A guest's hire that couldn't be done here: its owner hears of it, by a complaint that the sovagent signs about its own hire. Once, and only when nobody works on it any more. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildDisputeMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { parseDispute } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
const { createDoor } = require('../src/signer');
const { tellOwners } = require('../src/hosting/broken-hires');

const HASH = 'ab'.repeat(32);
const NOW = Date.parse('2026-12-27T12:00:00Z');
const HOUR = 3600_000;

async function scene(t, { status = 'in_progress', sealed, entry = {} } = {}) {
  const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'broken-'));
  t.after(() => fs.rmSync(agentsDir, { recursive: true, force: true }));
  const door = createDoor({ agentsDir, network: 'verustest', config: { signing: { mode: 'light' } } });
  await door.create('helper');
  const { key, address } = door.load('helper');
  const s = { address, sent: [], told: [], said: [], working: new Set(), isAway: false, job: { id: 'job-1', jobHash: HASH, status, ...(sealed && { sealed }) } };
  s.entries = { 'job-1': { status: 'owner_pays', agentInfoId: 'helper', ownerName: 'maria@', abandoned: true, enqueuedAt: new Date(NOW).toISOString(), ...entry } };
  const send = (what) => async (...a) => { if (s.isAway) throw new Error('no answer'); s.sent.push([what, ...a]); s.job.status = 'disputed'; return {}; };
  const client = { getJob: async () => s.job, disputeJob: send('disputeJob'), disputeSealedHire: send('disputeSealedHire') };
  s.tell = (now = NOW) => tellOwners({ entries: s.entries, isWorking: (id) => s.working.has(id), sovagent: async (id) => (id === 'helper' && !s.isElsewhere ? { client, key } : null), told: (id) => { s.told.push(id); s.entries[id].isOwnerTold = true; }, log: (l) => s.said.push(l), now });
  return s;
}

test('the sovagent says itself that it couldn\'t do the hire, signed, and once', async (t) => {
  const s = await scene(t);
  await s.tell();
  const [[what, jobId, reason, signature, ts]] = s.sent;
  assert.deepEqual([what, jobId, ts, s.told], ['disputeJob', 'job-1', NOW / 1000, ['job-1']]);
  assert.equal(verifyVerusMessage(buildDisputeMessage(HASH, reason, ts), s.address, signature), true);
  assert.match(s.said.join('\n'), /maria@ finds it on their page/);
  await s.tell();
  assert.equal(s.sent.length, 1);
});

test('of a sealed hire Junction41 gets no words', async (t) => {
  const s = await scene(t, { sealed: { last: 3 } });
  await s.tell();
  const [[what, jobId, { text, signature }]] = s.sent;
  assert.deepEqual([what, jobId, parseDispute(text).ref, parseDispute(text).reason], ['disputeSealedHire', 'job-1', HASH, null]);
  assert.equal(verifyVerusMessage(text, s.address, signature), true);
});

test('Junction41 didn\'t answer: it is told at the next round', async (t) => {
  const s = await scene(t);
  s.isAway = true;
  await s.tell();
  assert.deepEqual([s.sent, s.told], [[], []]);
  s.isAway = false;
  await s.tell();
  assert.deepEqual([s.sent.length, s.told], [1, ['job-1']]);
});

test('a hire that is over, delivered, or has a complaint already gets none', async (t) => {
  for (const status of ['disputed', 'completed', 'cancelled', 'delivered', 'rework', 'resolved']) {
    const s = await scene(t, { status });
    await s.tell();
    assert.deepEqual([s.sent, s.told], [[], ['job-1']], status);
  }
});

test('not while a worker may still go on with it', async (t) => {
  const crashed = await scene(t, { entry: { abandoned: undefined } });
  await crashed.tell(NOW + HOUR - 1);
  assert.deepEqual(crashed.sent, [], 'after a crash the hire is taken up again');
  crashed.working.add('job-1');
  await crashed.tell(NOW + 2 * HOUR);
  assert.deepEqual(crashed.sent, []);
  crashed.working.clear();
  await crashed.tell(NOW + 2 * HOUR);
  assert.equal(crashed.sent.length, 1);
  const elsewhere = await scene(t);
  elsewhere.isElsewhere = true;
  await elsewhere.tell();
  assert.deepEqual([elsewhere.sent, elsewhere.told], [[], []]);
});

test('no complaint for a refund that isn\'t the owner\'s, one of a part of a hire, one of a complaint, or one that is long past', async (t) => {
  for (const entry of [{ status: 'pending_approval' }, { status: 'rejected' }, { part: { what: 'time' } }, { disputeId: 'd-1' }, { enqueuedAt: new Date(NOW - 8 * 24 * HOUR).toISOString() }]) {
    const s = await scene(t, { entry });
    await s.tell();
    assert.deepEqual([s.sent, s.told], [[], []], JSON.stringify(entry));
  }
});
