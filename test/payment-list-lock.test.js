'use strict';
/**
 * The payment list (~/.j41/financial-allowlist.json) belongs to the dispatcher's programs and to the MCP server together: one at a
 * time changes it, nobody loses what another wrote, and what can't be noted there is not paid. The MCP server's side has its own
 * tests (its test/servers-at-once.test.ts); the lock file as it makes it is written down here.
 */
const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'payment-list-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
const DIR = path.join(HOME, '.j41');
fs.mkdirSync(path.join(DIR, 'dispatcher'), { recursive: true });
const LIST = path.join(DIR, 'financial-allowlist.json');
const LOCK = path.join(DIR, 'mcp-payments.lock');

const { fits } = require('./helpers/refund-fits');
const { refundsApprove, drainPendingRefunds } = require('../src/cli.js');
const policy = require('../src/spend-policy');

const EMPTY = { permanent: [], operator: [], active_jobs: [] };
const put = (list) => fs.writeFileSync(LIST, typeof list === 'string' ? list : JSON.stringify(list));
const list = () => JSON.parse(fs.readFileSync(LIST, 'utf8'));
const jobs = () => list().active_jobs.map((e) => e.jobId);
/** When this program was started, and in which container it runs: a mark names both. */
const START = fs.readFileSync('/proc/self/stat', 'utf8').replace(/^.*\) /, '').split(' ')[19];
const CONTAINER = /\d+/.exec(fs.readlinkSync('/proc/self/ns/pid'))[0];
const BOOT = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const markOf = ({ pid = process.pid, start = START, container = CONTAINER, boot = BOOT } = {}) => [pid, start, container, randomBytes(8).toString('hex'), ...(boot === null ? [] : [boot])].join(':');
const lockIs = (mark, file = LOCK) => { fs.writeFileSync(file, mark); return mark; };
const files = () => fs.readdirSync(DIR).filter((f) => f !== 'dispatcher').sort();

test.beforeEach(() => { for (const f of files()) fs.rmSync(path.join(DIR, f)); put(EMPTY); });
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

/** Runs `code` in a program of its own, with the policy as `p`. */
function program(code) {
  const child = spawn(process.execPath, ['-e', `const p = require(${JSON.stringify(require.resolve('../src/spend-policy'))}); console.log = () => {}; ${code}`], { env: process.env, stdio: ['ignore', 'ignore', 'inherit'] });
  return new Promise((resolve) => { child.once('exit', resolve); });
}

test('programs that write at the same time lose nothing of each other', async () => {
  put({ ...EMPTY, operator: [{ address: 'RFriend', label: 'mine' }], contracts: [{ nonce: 'n' }] });
  const codes = await Promise.all(['a', 'b', 'c', 'd'].map((who) => program(`
    for (let i = 0; i < 40; i++) { p.addActiveJobToAllowlist('${who}' + i, 'R${who}'); if (i % 2) p.removeActiveJobFromAllowlist('${who}' + i); }
    p.addToRefundAllowlist('Rbuyer-${who}', '${who}'); p.allowContractRecipient('nonce-${who}', 'Rpay');`)));
  assert.deepEqual(codes, [0, 0, 0, 0]);
  assert.deepEqual(jobs().sort(), ['a', 'b', 'c', 'd'].flatMap((who) => Array.from({ length: 20 }, (_, i) => `${who}${i * 2}`)).sort());
  assert.deepEqual(list().permanent.map((e) => e.address).sort(), ['Rbuyer-a', 'Rbuyer-b', 'Rbuyer-c', 'Rbuyer-d']);
  assert.deepEqual(list().contracts.map((e) => e.nonce).sort(), ['n', 'nonce-a', 'nonce-b', 'nonce-c', 'nonce-d']);
  assert.deepEqual(list().operator, [{ address: 'RFriend', label: 'mine' }]);
  assert.deepEqual(files(), ['financial-allowlist.json'], 'nothing is left behind');
});

const BUYER = 'RBUYER000000000000000000000000000000';
/** A refund that waits for the owner's yes, and what is sent of it. */
function refund(id, status = 'pending_approval') {
  const sent = [];
  const state = fits({
    agents: [{ id: 'agent-1', identity: 'test@', iAddress: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', address: 'RSELF', wif: 'made-up' }],
    agentSessions: new Map(),
    _testAgentSession: {
      sendCurrency: async (to) => { sent.push(to); return createHash('sha256').update(id).digest('hex'); },
      client: { getJob: async (jobId) => ({ id: jobId, amount: 1, currency: 'VRSCTEST' }), resolveNames: async () => [], sendChatMessage: async () => {} },
    },
  }, { addresses: [BUYER] });
  const ledger = path.join(DIR, 'dispatcher', `${id}.json`);
  fs.writeFileSync(ledger, JSON.stringify({ [id]: { agentInfoId: 'agent-1', orphan: { currency: 'VRSCTEST' }, refundAmount: 0.5, refundPercent: 100, buyerAddress: BUYER, status, enqueuedAt: new Date().toISOString(), reason: 'crash-recovery: job interrupted' } }));
  return { sent, state, ledger, entry: () => JSON.parse(fs.readFileSync(ledger, 'utf8'))[id], approve: () => refundsApprove(state, id, { yes: true }, ledger) };
}

test('while the MCP server is in the middle of a payment, nothing is written, and no refund is sent that needs it; afterwards it is', async () => {
  const mark = lockIs(markOf());
  const r = refund('job-busy');
  const before = fs.readFileSync(LIST, 'utf8');
  await assert.rejects(r.approve(), (e) => e.code === 'PAYMENT_LIST_BUSY' && e.message.includes(`process ${process.pid}`) && e.message.includes(LOCK));
  assert.deepEqual([r.sent, r.entry().status], [[], 'pending_approval']);
  const since = Date.now();
  assert.throws(() => policy.allowContractRecipient('n-1', 'Rpay'), { code: 'PAYMENT_LIST_BUSY' });
  assert.equal(policy.addActiveJobToAllowlist('job-1', 'Rbuyer'), false);
  assert.doesNotThrow(() => policy.removeActiveJobFromAllowlist('job-1'));
  assert.doesNotThrow(() => policy.removeContractRecipient('n-1'));
  assert.ok(Date.now() - since < 2000, 'the same payment is waited for only once: nothing else goes on meanwhile');
  assert.equal(fs.readFileSync(LIST, 'utf8'), before);
  assert.equal(fs.readFileSync(LOCK, 'utf8'), mark, 'the lock of somebody else stays');

  fs.rmSync(LOCK);
  assert.equal((await r.approve()).status, 'refunded');
  assert.deepEqual(r.sent, [BUYER]);
  assert.deepEqual(files(), ['financial-allowlist.json']);
});

test('what a dead program left is passed; what can\'t be known from here holds, and the file is named', () => {
  const ended = { pid: 2 ** 22 + 1 }; // no system has so many
  lockIs(markOf(ended));
  assert.equal(policy.addActiveJobToAllowlist('after-dead', 'R1'), true);
  assert.deepEqual(files(), ['financial-allowlist.json'], 'what it left is gone');
  lockIs(markOf({ start: '1' }));
  assert.equal(policy.addActiveJobToAllowlist('its-number-is-another-program', 'R1'), true);

  // The next lock has a name that follows from the dead one. The MCP server has it now.
  const dead = lockIs(markOf(ended));
  const next = `${LOCK}.${createHash('sha256').update(`${LOCK}\0${dead}`).digest('hex').slice(0, 16)}`;
  lockIs(markOf(), next);
  assert.throws(() => policy.addToRefundAllowlist('R2', 'x'), (e) => e.code === 'PAYMENT_LIST_BUSY' && e.message.includes(next));
  fs.rmSync(next);
  policy.addToRefundAllowlist('R2', 'x');

  // The number of the container is the same on every computer, so a home folder that two of them use needs the last part.
  const elsewhere = '00000000-1111-4222-8333-444444444444';
  for (const unknown of [markOf({ ...ended, container: '1' }), '', markOf({ ...ended, boot: elsewhere }), markOf({ start: '1', boot: elsewhere }), markOf({ ...ended, boot: '' })]) {
    lockIs(unknown);
    assert.throws(() => policy.addToRefundAllowlist('R3', 'x'), (e) => e.message.includes(`delete that file`) && e.message.includes(LOCK));
    fs.rmSync(LOCK);
  }
  assert.deepEqual([jobs(), list().permanent.map((e) => e.address)], [['after-dead', 'its-number-is-another-program'], ['R2']]);
});

test('a lock of the version before, whose mark doesn\'t name the computer\'s start, is understood', () => {
  lockIs(markOf({ pid: 2 ** 22 + 1, boot: null }));
  assert.equal(policy.addActiveJobToAllowlist('after-dead', 'R1'), true);
  const mark = lockIs(markOf({ boot: null }));
  assert.throws(() => policy.addToRefundAllowlist('R2', 'x'), (e) => e.message.includes(`process ${process.pid}`));
  assert.equal(fs.readFileSync(LOCK, 'utf8'), mark);
});

test('its mark is one that the MCP server understands', async () => {
  const { locked } = require('../src/payment-lock');
  const mark = locked(DIR, () => locked(DIR, () => fs.readFileSync(LOCK, 'utf8')));
  assert.match(mark, new RegExp(`^${process.pid}:${START}:${CONTAINER}:[0-9a-f]{16}:${BOOT}$`));
  assert.equal(fs.existsSync(LOCK), false);
  assert.throws(() => locked(DIR, () => { throw new Error('mine'); }), /mine/);
  assert.equal(fs.existsSync(LOCK), false, 'also after a failure');
});

test('a list that can\'t be read isn\'t written over, and a refund waits for it', async () => {
  const broken = '{"permanent":[{"address":"RFriend"}],';
  put(broken);
  await assert.rejects(refund('job-broken').approve(), /financial-allowlist\.json can't be read/);
  assert.equal(policy.addActiveJobToAllowlist('job-2', 'Rbuyer'), false);
  assert.equal(fs.readFileSync(LIST, 'utf8'), broken);
  // Approved before: it isn't given up because of a file that can be mended.
  const r = refund('job-approved', 'approved');
  await drainPendingRefunds(r.state, { ledgerPath: r.ledger });
  assert.deepEqual([r.sent, r.entry()?.status], [[], 'approved']);
  put({ ...EMPTY, permanent: [{ address: BUYER }] });
  await drainPendingRefunds(r.state, { ledgerPath: r.ledger });
  assert.deepEqual(r.sent, [BUYER]);
});

test('a hire between two sovagents of this computer: the entry of the buyer\'s MCP server and the seller\'s own stand side by side', () => {
  const theirs = { address: 'Rseller', jobId: 'job-3', added: 'x', amount: 5, sent: 2 };
  put({ ...EMPTY, active_jobs: [theirs] });
  assert.equal(policy.addActiveJobToAllowlist('job-3', 'Rbuyer'), true);
  assert.equal(policy.addActiveJobToAllowlist('job-3', 'Rbuyer'), true);
  assert.deepEqual(list().active_jobs.map((e) => e.address), ['Rseller', 'Rbuyer']);
  policy.removeActiveJobFromAllowlist('job-3');
  assert.deepEqual(list().active_jobs, [theirs], 'its server may still pay an extension');
});
