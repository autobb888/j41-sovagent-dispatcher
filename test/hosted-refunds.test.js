'use strict';
/** A guest's hires are paid to its owner. So nothing goes back from this computer: not by a yes, not by itself, and not by any other command that has the key. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-guest-refunds-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
const dir = path.join(HOME, '.j41', 'dispatcher');
const agentsDir = path.join(dir, 'agents');
fs.mkdirSync(agentsDir, { recursive: true });

const cli = require('../src/cli.js');
const { createLists } = require('../src/lists');
const { createDoor } = require('../src/signer');
const { judgeEntry } = require('../src/hire-or-refund');
const { fits } = require('./helpers/refund-fits');

const OWNER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const GUEST = 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D';
const BUYER = 'i3sFLdgQdcSonsXzhaZBmd6TCktZaaQTk9';
const PENDING = path.join(dir, 'pending-refunds.json');
const JOB = '1111111a-2222-4333-8444-000000000010';
const calls = [];
const entry = (over = {}) => ({
  agentInfoId: 'guest', orphan: { currency: 'VRSCTEST', jobAmount: 1 }, refundAmount: 1, refundPercent: 100, buyerAddress: BUYER, status: 'pending_approval', enqueuedAt: new Date().toISOString(), reason: 'crash-recovery: job interrupted', ...over,
});
const put = (entries) => fs.writeFileSync(PENDING, JSON.stringify(entries));
const onFile = () => JSON.parse(fs.readFileSync(PENDING, 'utf8'));

const door = createDoor({ agentsDir, network: 'verustest', config: { signing: { mode: 'light' } } });
const events = [];
let state;
test.before(async () => {
  for (const id of ['guest', 'mine']) {
    await door.create(id);
    door.saveFacts(id, { iAddress: GUEST, identity: `${id}.agentplatform@` });
  }
  fs.writeFileSync(path.join(agentsDir, 'guest', 'agent-config.json'), JSON.stringify({ guest: { owner: OWNER, agreement: 'agreement-1' } }));
  const watched = (name, answer) => async (...a) => { calls.push([name, ...a]); return answer; };
  state = fits({
    agents: [{ ...door.facts('guest') }], agentSessions: new Map(), emitEvent: (type, d) => events.push([type, d.jobId]),
    _testAgentSession: {
      sendCurrency: watched('sendCurrency', 'ab'.repeat(32)),
      respondToDispute: watched('respondToDispute', {}),
      client: {
        getJob: watched('getJob', { id: JOB, buyerVerusId: BUYER, amount: 1, currency: 'VRSCTEST', status: 'in_progress' }), getDispute: watched('getDispute', { id: 'd', raised_by: BUYER, action: 'refund', refund_percent: 100 }),
        resolveNames: async () => ({}), submitRefundTxid: watched('submitRefundTxid', {}), request: watched('request', {}), sendChatMessage: async () => {},
      },
    },
  }, { addresses: [BUYER] });
});
test.beforeEach(() => { calls.length = 0; events.length = 0; put({}); });
const sent = () => calls.filter(([name]) => name !== 'getJob' && name !== 'getDispute');

test('what waits for a yes of a guest\'s hire is the owner\'s to pay, whoever files it', () => {
  for (const status of ['pending_approval', 'needs_review', 'approved']) {
    put({});
    assert.equal(cli.updatePendingRefunds((m) => { m[JOB] = entry({ status }); m.other = entry({ agentInfoId: 'mine', status }); }), true);
    assert.deepEqual([onFile()[JOB].status, onFile()[JOB].owner, onFile().other.status, onFile().other.owner], ['owner_pays', OWNER, status, undefined], status);
  }
  put({});
  cli.updatePendingRefunds((m) => { m[JOB] = entry({ status: 'rejected' }); m.sent = entry({ status: 'approved', refundTxid: 'ab'.repeat(32) }); });
  assert.deepEqual([onFile()[JOB].status, onFile().sent.status], ['rejected', 'approved'], 'what is over stays as it is');
});

test('a hire that can\'t go on: its refund is filed as the owner\'s, and nobody is told that it waits for a yes', async () => {
  assert.equal(cli.fileHireForRefund(state, { job: { id: JOB, amount: 1, currency: 'VRSCTEST', buyerVerusId: BUYER, buyerPayAddress: BUYER }, agentId: 'guest' }, 'it stopped'), true);
  assert.deepEqual([onFile()[JOB].status, events], ['owner_pays', []]);
  put({});
  await cli.refundAbandonedJob(state, JOB, { jobAmount: 1, buyerPayAddress: BUYER, currency: 'VRSCTEST', agentInfoId: 'guest' });
  assert.deepEqual([onFile()[JOB].status, events], ['owner_pays', []]);
  assert.deepEqual(judgeEntry(entry({ status: 'owner_pays' })), { ok: true, withdraw: true }, 'the hire can still go on');
});

test('its owner hears of a hire that three workers gave up on: the sovagent says it at Junction41, once', async () => {
  const { client } = state._testAgentSession;
  state.agents[0].key = door.load('guest').key;
  client.disputeJob = async (...a) => { calls.push(['disputeJob', ...a]); return {}; };
  cli.fileHireForRefund(state, { job: { id: JOB, amount: 1, currency: 'VRSCTEST', buyerVerusId: BUYER, buyerPayAddress: BUYER }, agentId: 'guest' }, 'no worker stayed with it', { abandoned: true });
  state.active = new Map([[JOB, {}]]);
  await cli.tellGuestOwners(state);
  assert.deepEqual(sent(), [], 'a worker has it');
  state.active = new Map();
  await cli.tellGuestOwners(state);
  assert.deepEqual(sent().map((c) => c.slice(0, 2)), [['disputeJob', JOB]]);
  assert.deepEqual([onFile()[JOB].status, onFile()[JOB].isOwnerTold], ['owner_pays', true]);
  await cli.tellGuestOwners(state);
  assert.equal(sent().length, 1);
});

test('refunds approve: "OWNER pays this one", and nothing leaves, whatever the file says', async () => {
  for (const status of ['owner_pays', 'pending_approval', 'approved']) {
    put({ [JOB]: entry({ status, owner: OWNER }) });
    await assert.rejects(cli.refundsApprove(state, JOB, { yes: true, payUnconfirmed: true }), (e) => /pays this one/.test(e.message) && e.message.includes(OWNER) && e.code === 'OWNER_PAYS', status);
    assert.deepEqual(await cli.refundsApproveAll(state, { yes: true }), [], status);
    assert.equal(await cli.attemptPendingRefund(state, JOB, onFile()[JOB]), false, status);
    await cli.drainPendingRefunds(state);
    await cli.bootRefundDrain?.(state);
    assert.deepEqual(sent(), [], status);
  }
  await assert.rejects(cli.refundsReport(state, JOB, 'cd'.repeat(32)), { code: 'OWNER_PAYS' });
  assert.deepEqual(sent(), []);
  assert.equal(cli.refundsReject(state, JOB, {}).status, 'rejected', 'the host takes it off the list');
});

test('a complaint and money that came for nothing: the host\'s program answers and files none of it', async () => {
  await cli.sweepDisputesForRefund(state);
  await cli.sweepStrandedRefunds(state);
  assert.deepEqual([calls, onFile()], [[], {}]);
});

test('warnings pay: the owner\'s too', async () => {
  const asked = [];
  await assert.rejects(cli.payBackForWarning(state, 'w-1', { agentId: 'guest', confirm: async (q) => { asked.push(q); return true; } }), { code: 'OWNER_PAYS' });
  assert.deepEqual([asked, sent()], [[], []]);
});

test('the list says who pays it, and offers no yes', async () => {
  put({ [JOB]: entry({ status: 'owner_pays', owner: OWNER, ownerName: 'maria.VRSCTEST@' }) });
  const { items: [one] } = await createLists({ dir }).refunds({});
  assert.deepEqual([one.state, one.isYours], ['owner_pays', false]);
  assert.match(one.text, /^maria\.VRSCTEST@ pays this one/);
  assert.ok(!JSON.stringify(one).includes('approve'), JSON.stringify(one));
  const said = [];
  const { log } = console;
  console.log = (line) => said.push(String(line));
  try { assert.equal(cli.refundsList(state).length, 1); } finally { console.log = log; }
  assert.match(said.join('\n'), /maria\.VRSCTEST@ pays this one/);
});

test('the key of a guest builds a payment to nobody but its owner and itself', async () => {
  const OTHER = 'RWMeVnqW1XqKgVmXWVFbSDFvQHoKkF7Kz4';
  const { key, address } = door.load('guest');
  const coins = [{ txid: '11'.repeat(32), vout: 0, satoshis: 10e8, address }];
  for (const [by, purpose, to] of [['typed', 'hire', OTHER], ['gate', 'refund', BUYER], ['own', 'own', OTHER], ['gate', 'contract', OTHER], ['typed', 'order', OTHER], ['typed', 'owner', BUYER], ['typed', 'hire', OWNER]]) {
    assert.throws(() => key.permit({ by, purpose, outputs: [{ address: to, amount: 1 }] }), { code: 'NO_PERMIT' }, `${purpose} to ${to}`);
  }
  assert.throws(() => key.permit({ by: 'typed', purpose: 'owner', outputs: [{ address: OWNER, amount: 1 }, { address: OTHER, amount: 1 }] }), { code: 'NO_PERMIT' });
  await assert.rejects(key.buildPayment({ toAddress: OWNER, amount: 1, utxos: coins, expiryHeight: 100 }), { code: 'NO_PERMIT' }, 'without a yes');
  key.permit({ by: 'typed', purpose: 'owner', outputs: [{ address: OWNER, amount: 1 }] });
  assert.match((await key.buildPayment({ toAddress: OWNER, amount: 1, utxos: coins, expiryHeight: 100 })).rawhex, /^[0-9a-f]+$/);
  assert.match((await key.buildPayment({ toAddress: address, amount: 1, utxos: coins, expiryHeight: 100 })).rawhex, /^[0-9a-f]+$/, 'to itself, as ever');
  // One's own sovagent, as before; and nothing of it goes to an owner, as it has none.
  const own = door.load('mine').key;
  own.permit({ by: 'gate', purpose: 'refund', outputs: [{ address: BUYER, amount: 1 }] });
  assert.throws(() => own.permit({ by: 'typed', purpose: 'owner', outputs: [{ address: OWNER, amount: 1 }] }), { code: 'NO_PERMIT' });
  // A guest whose owner can't be read pays nobody.
  fs.writeFileSync(path.join(agentsDir, 'guest', 'agent-config.json'), '{"guest": {}}');
  assert.throws(() => door.load('guest').key.permit({ by: 'typed', purpose: 'owner', outputs: [{ address: OWNER, amount: 1 }] }), { code: 'NO_PERMIT' });
});
