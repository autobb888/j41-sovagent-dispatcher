'use strict';
/**
 * `warnings`: a seller reads what is noted about them, says a sentence beside it, and pays back for a hire that is over. The money goes through
 * the queue of the refunds: only what Junction41 takes now, only to the buyer of that hire, once, and after a yes.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-warnings-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
const DIR = path.join(HOME, '.j41', 'dispatcher');
fs.mkdirSync(DIR, { recursive: true });
fs.writeFileSync(path.join(HOME, '.j41', 'financial-allowlist.json'), JSON.stringify({ permanent: [], operator: [], active_jobs: [] }));

const { fits } = require('./helpers/refund-fits');
const { payments } = require('./helpers/node-answers');
const { idOf } = require('../src/signer/ask-node');
const cli = require('../src/cli.js');
const W = require('../src/warnings');

const BUYER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const SELLER = 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D';
const JOB = '0b6f1c1e-52b1-4c0e-9c3e-5a1b2c3d4e5f';
const ID = 'a3b1c2d4-0000-4000-8000-000000000001';
const hexTx = (tag) => createHash('sha256').update(tag).digest('hex');
const warning = (more = {}) => ({
  id: ID, kind: 'not_delivered', jobId: JOB, orderCode: null, notedAt: '2026-12-20T10:00:00.000Z', what: 'The buyer paid and no work was delivered.',
  goesWhen: 'It goes when you pay back 50% of the price and name the transaction, or when the buyer says that it is settled. Else it goes 90 days after the last one of its kind.',
  payBack: 5, sellerSays: null, ...more,
});

let turn = 0;
/** A seller here with these warnings, and what was asked, sent and reported. */
function seller({ warnings = [warning()], job = {}, send, submit, ledger = {}, client: more = {} } = {}) {
  const w = { sent: [], reported: [], asked: [], chats: [], warnings, ledgerPath: path.join(DIR, `ledger-${turn += 1}.json`) };
  fs.writeFileSync(w.ledgerPath, JSON.stringify(ledger));
  for (const name of ['refunded-jobs.json', 'dispute-refund-reports.json', 'send-history.json', 'spend-ledger.jsonl']) fs.rmSync(path.join(DIR, name), { force: true });
  const client = {
    request: async (method, url, body) => {
      w.asked.push([method, url, body]);
      if (method === 'GET') return { data: w.warnings };
      const found = w.warnings.find((x) => url.endsWith(x.id));
      return { data: { ...found, sellerSays: body.says } };
    },
    getJob: async (id) => ({ id, status: 'completed', buyerVerusId: BUYER, sellerVerusId: SELLER, amount: 10, currency: 'VRSCTEST', ...job }),
    getDispute: async () => { throw Object.assign(new Error('No dispute found for this job'), { code: 'NO_DISPUTE', statusCode: 404 }); },
    submitRefundTxid: async (id, txid) => { w.reported.push([id, txid]); return submit?.(); },
    resolveNames: async () => ({ [BUYER]: 'buyer.agentplatform@' }),
    sendChatMessage: async (...a) => { w.chats.push(a); },
    ...more,
  };
  w.state = fits({
    agents: [{ id: 'agent-1', identity: 'seller@', iAddress: SELLER, address: 'RSELLERADDRESSXXXXXXXXXXXXXXXXXXXX', wif: 'wif' }],
    agentSessions: new Map(),
    _testAgentSession: { sendCurrency: async (to, amount, o) => { w.sent.push({ to, amount }); return send ? send(o) : hexTx(`sent ${turn}`); }, client },
  });
  w.drain = async () => {
    const real = { log: console.log, error: console.error };
    console.log = console.error = () => {};
    try { await cli.drainPendingRefunds(w.state, { ledgerPath: w.ledgerPath }); } finally { Object.assign(console, real); }
  };
  w.entry = () => JSON.parse(fs.readFileSync(w.ledgerPath, 'utf8'))[JOB];
  w.pay = async (o = {}) => {
    const lines = [];
    const real = { log: console.log, error: console.error, warn: console.warn };
    for (const k of Object.keys(real)) console[k] = (...a) => lines.push(a.join(' '));
    try { w.answer = await cli.payBackForWarning(w.state, ID, { confirm: async (q) => { lines.push(q); return true; }, ...o }, w.ledgerPath); } catch (e) { w.error = e; } finally { Object.assign(console, real); }
    w.said = lines.join('\n');
    return w;
  };
  return w;
}

test('the list says what happened, what makes it go, and the command for each thing that a seller can do', () => {
  const said = W.warningLines('agent-1', [warning(), warning({ id: 'x2', payBack: null, sellerSays: 'My computer \u001b[31mbroke' })], 'VRSCTEST').join('\n');
  assert.match(said, /^2 warnings about agent-1\./);
  assert.match(said, /The buyer paid and no work was delivered\./);
  assert.match(said, /It goes when you pay back 50% of the price/);
  assert.equal(said.match(/warnings pay/g).length, 1, 'only where Junction41 takes money for it now');
  assert.match(said, new RegExp(`Pay back 5 VRSCTEST: j41-dispatcher warnings pay ${ID} --agent agent-1`));
  assert.match(said, new RegExp(`warnings answer ${ID} "…" --agent agent-1`));
  assert.ok(!said.includes('\u001b'));
  assert.match(W.warningLines('agent-1', [], 'VRSCTEST')[0], /Nothing is noted about agent-1/);
});

test('one about the account as a whole has no number: it says what it is and when it goes, and no command that needs a number', async () => {
  const whole = warning({ id: null, kind: 'stopped', jobId: null, what: 'Junction41 stopped this account', goesWhen: 'It goes when Junction41 lets it go on.', payBack: null });
  const rows = await W.warningsOf({ request: async () => ({ data: [whole, warning(), { what: 'no id' }] }) });
  assert.deepEqual(rows, [whole, warning()]);
  const said = W.warningLines('agent-1', [whole], 'VRSCTEST').join('\n');
  assert.match(said, /2026-12-20 {2}Junction41 stopped this account\n {2}It goes when Junction41 lets it go on\.$/);
  assert.doesNotMatch(said, /null|warnings (?:pay|answer)/);
});

test('a Junction41 that has no warnings yet is named, and nothing is made up', async () => {
  const no = (message) => ({ request: async () => { throw Object.assign(new Error(message), { statusCode: 404, code: 'NOT_FOUND' }); } });
  await assert.rejects(W.warningsOf(no('Route GET:/v1/me/warnings not found')), { code: 'WARNINGS_NOT_THERE' });
  await assert.rejects(W.warningsOf(no('No sovagent is registered with this identity.')), { code: 'NOT_FOUND', message: 'No sovagent is registered with this identity.' }, 'another 404 is not an older Junction41');
  await assert.rejects(W.warningsOf({ request: async () => ({ data: 'soon' }) }), { code: 'WARNINGS_UNREAD' });
});

test('the sentence has 280 characters at most, and an empty one takes it away', async () => {
  assert.equal(W.sentence(` ${'a'.repeat(280)} `).length, 280);
  assert.throws(() => W.sentence('a'.repeat(281)), { code: 'SAYS_TOO_LONG' });
  assert.equal(W.sentence('  '), null);
});

test('a warning is looked for with each sovagent here, and one that can\'t sign in is named', async () => {
  const clientOf = async ({ id }) => {
    if (id === 'agent-1') throw new Error('no');
    return { request: async () => ({ data: id === 'agent-3' ? [warning()] : [] }) };
  };
  const agents = [{ id: 'agent-1' }, { id: 'agent-2' }, { id: 'agent-3' }];
  assert.equal((await W.findWarning({ agents, id: ID, clientOf })).agent.id, 'agent-3');
  await assert.rejects(W.findWarning({ agents, id: 'other', clientOf }), (e) => e.code === 'NO_SUCH_WARNING' && /agent-1/.test(e.message));
  await assert.rejects(W.findWarning({ agents, agentId: 'agent-9', id: ID, clientOf }), { code: 'NOT_REGISTERED' });
});

test('which sovagent has a warning is noted, so that only that one signs in; by its i-address, and it can go', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-seen-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = W.seenIn(dir);
  const has = { i2: [warning(), { id: null, kind: 'stopped' }] };
  let asked = [];
  const clientOf = async ({ id, iAddress }) => { asked.push(id); return { request: async () => ({ data: has[iAddress] ?? [] }) }; };
  const agents = [1, 2, 3].map((n) => ({ id: `agent-${n}`, iAddress: `i${n}` }));
  const find = async (o) => { asked = []; const is = await W.findWarning({ agents, id: ID, clientOf, seen, ...o }).catch((e) => e); return [is.agent?.id ?? is.message, asked]; };

  assert.deepEqual(await find(), ['agent-2', ['agent-1', 'agent-2']], 'nobody knows it yet');
  assert.deepEqual(await find(), ['agent-2', ['agent-2']]);
  assert.deepEqual(await find({ agents: [{ id: 'agent-2', iAddress: 'i1' }, { id: 'other', iAddress: 'i2' }] }), ['other', ['other']], 'the folders go by other names');
  assert.deepEqual(await find({ agentId: 'agent-3' }), [`There is no warning ${ID} about agent-3, or it has gone.`, ['agent-3']]);

  seen.note(agents[2], [warning({ id: 'w-9' })]);
  assert.equal(seen.of('w-9', agents).id, 'agent-3');
  seen.note(agents[2], []);
  assert.equal(seen.of('w-9', agents), null);
  fs.writeFileSync(path.join(dir, 'warnings-seen.json'), 'x');
  assert.deepEqual(await find(), ['agent-2', ['agent-1', 'agent-2']], 'a file that can\'t be read costs only questions');
  assert.deepEqual(await find(), ['agent-2', ['agent-2']]);
});

test('paying back: the seller reads how much and to whom, then it is sent once and Junction41 gets the transaction', async () => {
  const w = await seller().pay();
  assert.equal(w.error, undefined);
  assert.match(w.said, /5 VRSCTEST/);
  assert.match(w.said, new RegExp(BUYER));
  assert.deepEqual(w.sent, [{ to: BUYER, amount: 5 }]);
  assert.deepEqual(w.reported.map(([id]) => id), [JOB]);
  assert.equal(w.reported[0][1], hexTx(`sent ${turn}`));
  assert.deepEqual(w.chats, [], 'Junction41 tells the buyer');
  const again = await w.pay();
  assert.equal(w.sent.length, 1, 'a second time nothing leaves');
  assert.match(again.said + (again.error?.message ?? ''), /already/);
});

test('what was paid back waits for a block: that is no failure, and Junction41 is told once one has it', async (t) => {
  const { rawhex } = payments()['one and change'].result;
  const txid = idOf(rawhex);
  let confirmations = 0;
  const w = await seller({
    send: async ({ onBuilt }) => { await onBuilt(txid, { rawhex, expiryHeight: 9000 }); return txid; },
    client: { getTxStatus: async () => ({ txid, confirmations, orphaned: false }), broadcast: async () => ({ txid }) },
  }).pay();
  t.after(() => cli.clearRefundInflight(JOB));
  assert.deepEqual([w.error, w.sent.length, w.reported, w.answer.status, w.answer.isOnItsWay], [undefined, 1, [], 'approved', true], w.said);
  assert.match(w.said, /waits for a block now/);
  confirmations = 1;
  await w.drain();
  assert.deepEqual([w.sent.length, w.reported, w.entry().status], [1, [[JOB, txid]], 'refunded']);
});

test('without a yes nothing is sent, and nothing waits in the queue', async () => {
  const w = await seller().pay({ confirm: async () => false });
  assert.deepEqual([w.sent, w.entry()], [[], undefined]);
});

test('what Junction41 takes no money for is not paid', async () => {
  const w = await seller({ warnings: [warning({ payBack: null })] }).pay();
  assert.equal(w.error.code, 'NOTHING_TO_PAY_BACK');
  assert.match(w.error.message, /It goes when/);
  assert.deepEqual([w.sent, w.entry()], [[], undefined]);
});

test('a hire that Junction41 says is somebody else\'s, or whose buyer is this seller, is not paid', async () => {
  for (const job of [{ sellerVerusId: BUYER }, { buyerVerusId: SELLER }]) {
    const w = await seller({ job }).pay();
    assert.equal(w.error.code, 'PAY_BACK_UNSURE');
    assert.deepEqual([w.sent, w.entry()], [[], undefined]);
  }
});

test('more than the hire cost is not paid, and neither is a hire in another coin', async () => {
  const more = await seller({ warnings: [warning({ payBack: 10.5 })] }).pay();
  assert.equal(more.error.code, 'PAY_BACK_UNSURE');
  const other = await seller({ job: { currency: 'iExBJfZYK7KREDpuhj6PzZBzqMAKaFg7d2' } }).pay();
  assert.deepEqual([more.sent, other.sent], [[], []]);
});

test('a refund of the hire that waits in the queue is the one to approve: no second one is written', async () => {
  const waiting = { agentInfoId: 'agent-1', orphan: { jobAmount: 10, currency: 'VRSCTEST' }, refundAmount: 10, refundPercent: 100, buyerAddress: BUYER, status: 'pending_approval', reason: 'crash-recovery: x' };
  const w = await seller({ ledger: { [JOB]: waiting } }).pay();
  assert.equal(w.error.code, 'REFUND_WAITS');
  assert.match(w.error.message, new RegExp(`refunds approve ${JOB}`));
  assert.deepEqual([w.sent, w.entry()], [[], waiting]);
});

test('one that left this computer long ago is told to Junction41, and nothing is sent again', async () => {
  const w = seller();
  fs.writeFileSync(path.join(DIR, 'refunded-jobs.json'), JSON.stringify([JOB]));
  fs.writeFileSync(path.join(DIR, 'spend-ledger.jsonl'), `${JSON.stringify({ event: 'broadcast_outcome', kind: 'refund', jobId: JOB, txid: hexTx('long ago') })}\n`);
  await w.pay();
  assert.deepEqual(w.sent, []);
  assert.deepEqual(w.reported, [[JOB, hexTx('long ago')]]);
  const lost = seller();
  fs.writeFileSync(path.join(DIR, 'refunded-jobs.json'), JSON.stringify([JOB]));
  await lost.pay();
  assert.equal(lost.error.code, 'REFUND_SENT');
  assert.match(lost.error.message, new RegExp(`refunds report ${JOB} <txid>`));
  assert.deepEqual([lost.sent, lost.reported], [[], []]);
});

test('an approved one that waits is held against Junction41 again before it goes: the warning may have gone meanwhile', async () => {
  const w = seller();
  const entry = { ...W.payBackEntry({ warning: warning(), job: { amount: 10 }, target: { address: BUYER, checks: {} }, agentInfoId: 'agent-1', coin: 'VRSCTEST', now: '2026-12-21T00:00:00.000Z' }), status: 'approved' };
  for (const [now, is] of [[[], 'rejected'], [[warning({ payBack: 2 })], 'rejected']]) {
    fs.writeFileSync(w.ledgerPath, JSON.stringify({ [JOB]: entry }));
    w.warnings = now;
    const real = console.error; console.error = () => {};
    try { await cli.drainPendingRefunds(w.state, { ledgerPath: w.ledgerPath }); } finally { console.error = real; }
    assert.deepEqual([w.sent, w.entry().status], [[], is]);
  }
});

test('a crash can\'t take it for a refund of its own: the hire is over, and a new worker takes nothing out of the queue', () => {
  const { judgeEntry } = require('../src/hire-or-refund');
  assert.deepEqual(judgeEntry({ kind: W.KIND, status: 'pending_approval' }), { ok: true, withdraw: false });
});

test('Junction41 hasn\'t seen the transaction yet: it is kept and told again, and an owner can report it by hand', async () => {
  let isSeen = false;
  const w = await seller({ submit: () => { if (!isSeen) throw Object.assign(new Error('Refund transaction not yet confirmed'), { code: 'REFUND_UNCONFIRMED', statusCode: 400 }); } }).pay();
  const reports = () => JSON.parse(fs.readFileSync(path.join(DIR, 'dispute-refund-reports.json'), 'utf8'));
  assert.equal(reports()[JOB].txid, hexTx(`sent ${turn}`));
  assert.equal(w.sent.length, 1);
  isSeen = true;
  const real = console.log; console.log = () => {};
  try { await cli.resubmitDisputeRefunds(w.state.agents[0], w.state._testAgentSession, w.ledgerPath); } finally { console.log = real; }
  assert.equal(reports()[JOB], undefined);
  assert.equal(w.sent.length, 1);
});

test('settled: the buyer\'s word for one hire, and an older Junction41 is named', async () => {
  const asked = [];
  assert.equal(await W.settle({ request: async (...a) => { asked.push(a); return { data: { jobId: JOB, settledAt: '2026-12-26T00:00:00.000Z' } }; } }, JOB), '2026-12-26T00:00:00.000Z');
  assert.deepEqual(asked, [['POST', `/v1/jobs/${JOB}/settled`]]);
  const old = (message) => ({ request: async () => { throw Object.assign(new Error(message), { statusCode: 404, code: 'NOT_FOUND' }); } });
  await assert.rejects(W.settle(old(`Route POST:/v1/jobs/${JOB}/settled not found`), JOB), { code: 'SETTLED_NOT_THERE' });
  await assert.rejects(W.settle(old('Job not found'), JOB), { code: 'NOT_FOUND' });
});
