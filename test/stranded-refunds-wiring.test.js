'use strict';
// Stranded payments → the manual approval queue, through the real cli.js functions.
// J41 is a fake behind client.request; the wallet is a stub (no money moves).
//
//   one stranded leg → at most one refund record, ever (re-poll, restart, two dispatchers);
//   nothing is sent by the sweep; only `refunds approve` sends, exactly the leg's amount,
//   to the leg's pay address, after J41 confirms the leg is still owed by this dispatcher;
//   the txid is reported to J41 until J41 records it.
const test = require('node:test');
const { nodeOf, HEIGHT, pays } = require('./helpers/refund-fits');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-stranded-wiring-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const j41Dir = path.join(TEST_HOME, '.j41');
const dispDir = path.join(j41Dir, 'dispatcher');
fs.mkdirSync(dispDir, { recursive: true });

const {
  sweepStrandedRefunds, sweepDisputesForRefund, refundsList, refundsApprove, refundsApproveAll, refundsReject, refundsReport, refundsUnblockRefusal, drainPendingRefunds,
  markRefundInflight, clearRefundInflight, readRefundInflight, acquireSendLock, releaseSendLock,
  _resetDispatcherRateLimit, STRANDED_REPORTS_PATH, DISPATCHER_INSTANCE_PATH, NATIVE_COIN,
} = require('../src/cli.js');

const BUYER_I = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const SELF_I = 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D';
const PAYER_R = 'RBUYER000000000000000000000000000000';
const LEDGER = path.join(dispDir, 'pending-refunds.json');
const REFUNDED = path.join(dispDir, 'refunded-jobs.json');
const ALLOWLIST = path.join(j41Dir, 'financial-allowlist.json');
const TX = (c) => c.repeat(64).slice(0, 64);

function j41Error(statusCode, code, message = code) {
  const e = new Error(message); e.statusCode = statusCode; e.code = code; return e;
}

/** A J41 that holds stranded legs for one seller, with the real routes' answers. */
function fakeJ41(legs) {
  const j = {
    legs: new Map(legs.map((l) => [l.legId, { claimId: null, status: 'owed', refundTxid: null, currency: NATIVE_COIN, kind: 'extension', buyerVerusId: BUYER_I, txid: TX('9'), createdAt: '2026-12-11T00:00:00.000Z', ...l }])),
    calls: [], chat: [], asked: [], down: false, reportAnswer: null, pageSizes: [],
    staleList: false,
    view(l) { return { legId: l.legId, kind: l.kind, jobId: l.jobId, contractId: l.contractId ?? null, buyerVerusId: l.buyerVerusId, payAddress: l.payAddress, amount: l.amount, currency: l.currency, txid: l.txid, createdAt: l.createdAt, ...(l.why && { why: l.why }), claimId: l.claimId, paymentAmbiguities: l.paymentAmbiguities, paymentsSeen: l.paymentsSeen }; },
    client: {
      request: async (method, p, body) => {
        j.calls.push({ method, path: p, body });
        if (j.down) throw new Error('fetch failed');
        const url = new URL(p, 'http://j41');
        if (method === 'GET' && url.pathname === '/v1/me/stranded-refunds') {
          if (j.onList) { const hooked = j.onList(url); if (hooked) throw hooked; }
          const after = url.searchParams.get('after') || '';
          const limit = Number(url.searchParams.get('limit'));
          j.pageSizes.push(limit);
          const owed = [...j.legs.values()].filter((l) => l.status === 'owed' && l.legId > after).sort((a, b) => (a.legId < b.legId ? -1 : 1));
          const page = owed.slice(0, limit);
          return { data: page.map((l) => ({ ...j.view(l), ...(j.staleList ? { claimId: null } : {}) })), meta: { nextCursor: owed.length > limit ? page[page.length - 1].legId : null } };
        }
        if (method === 'POST' && url.pathname === '/v1/me/stranded-refunds/claim') {
          if (j.onClaim) { const hooked = j.onClaim(body); if (hooked) throw hooked; }
          const l = j.legs.get(body.legId);
          if (!l) throw j41Error(404, 'NOT_FOUND');
          if (l.status === 'refunded') throw j41Error(409, 'ALREADY_REFUNDED');
          if (l.claimId && l.claimId !== body.claimId) throw j41Error(409, 'CLAIMED_ELSEWHERE');
          l.claimId = body.claimId;
          return { data: j.view(l) };
        }
        if (method === 'POST' && url.pathname === '/v1/me/stranded-refunds/refund-txid') {
          const refusal = typeof j.reportAnswer === 'function' ? j.reportAnswer(body) : j.reportAnswer;
          if (refusal) throw refusal;
          const l = j.legs.get(body.legId);
          if (!l) throw j41Error(404, 'NOT_FOUND');
          if (l.status === 'refunded' && l.refundTxid !== body.txid) throw j41Error(409, 'ALREADY_REFUNDED');
          l.status = 'refunded'; l.refundTxid = body.txid;
          return { data: { legId: l.legId, refunded: true, refundTxid: body.txid } };
        }
        throw j41Error(404, 'NO_ROUTE');
      },
      sendChatMessage: async (jobId, text) => { j.chat.push({ jobId, text }); },
      getTxStatus: async (txid) => ({ txid, confirmations: 1 }), // a block has each at once: refund-sent-again.test.js has what comes before
      submitRefundTxid: async () => { throw new Error('the dispute route must not be used for a stranded payment'); },
      getJob: async (id) => { if (!j.jobs) throw new Error('getJob must not be needed'); j.asked.push(id); if (!j.jobs[id]) throw new Error('fetch failed'); return j.jobs[id]; },
      getDispute: async () => { throw j.jobs ? Object.assign(new Error('No dispute found for this job'), { statusCode: 404 }) : new Error('getDispute must not be needed'); },
      resolveNames: async () => ({}),
      getChainInfo: async () => ({ blockHeight: HEIGHT }),
    },
  };
  return j;
}

function makeState(j41, sends, sendImpl) {
  const events = [];
  return {
    events,
    chainSource: nodeOf({ own: SELF_I, addresses: [PAYER_R] }), // what holds a refund: test/refund-payee.test.js and contract-refund-hold.test.js
    agents: [{ id: 'agent-1', identity: 'test@', iAddress: SELF_I, address: 'RSELFAGENTADDRESSXXXXXXXXXXXXXXXXXX', wif: 'wif-test' }],
    agentSessions: new Map(),
    emitEvent: (t, d) => events.push({ t, d }),
    _testAgentSession: {
      sendCurrency: sendImpl || (async (addr, amt) => { sends.push({ addr, amt }); return TX(String(sends.length)); }),
      client: j41.client,
    },
  };
}

function reset(opts = {}) {
  for (const f of [LEDGER, REFUNDED, STRANDED_REPORTS_PATH]) if (fs.existsSync(f)) fs.unlinkSync(f);
  if (!opts.keepInstance && fs.existsSync(DISPATCHER_INSTANCE_PATH)) fs.unlinkSync(DISPATCHER_INSTANCE_PATH);
  fs.writeFileSync(ALLOWLIST, JSON.stringify({ permanent: [], operator: [], active_jobs: [] }, null, 2));
  fs.rmSync(path.join(dispDir, 'refund-locks'), { recursive: true, force: true });
  fs.rmSync(path.join(dispDir, 'paid-back'), { recursive: true, force: true });
  _resetDispatcherRateLimit(false);
}
const ledger = () => (fs.existsSync(LEDGER) ? JSON.parse(fs.readFileSync(LEDGER, 'utf8')) : {});
const reports = () => (fs.existsSync(STRANDED_REPORTS_PATH) ? JSON.parse(fs.readFileSync(STRANDED_REPORTS_PATH, 'utf8')) : {});
const refunded = () => (fs.existsSync(REFUNDED) ? fs.readFileSync(REFUNDED, 'utf8') : '');
async function quiet(fn) {
  const said = []; const err = console.error; const log = console.log;
  console.error = (...a) => said.push(a.join(' ')); console.log = (...a) => said.push(a.join(' '));
  try { const out = await fn(); return { out, text: said.join('\n') }; } finally { console.error = err; console.log = log; }
}
const LEG_A = { legId: 'ext:aaaa1111-0000-4000-8000-000000000001', jobId: 'job-aaaa', payAddress: PAYER_R, amount: 2.5 };
const KEY_A = `stranded:${LEG_A.legId}`;

test('W1: a stranded leg is filed pending_approval under stranded:<legId>; nothing is sent', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  const l = ledger();
  assert.deepEqual(Object.keys(l), [KEY_A]);
  assert.equal(l[KEY_A].status, 'pending_approval');
  assert.equal(l[KEY_A].kind, 'stranded');
  assert.equal(l[KEY_A].legId, LEG_A.legId);
  assert.equal(l[KEY_A].refundAmount, 2.5);
  assert.equal(l[KEY_A].refundAmountSats, 250000000);
  assert.equal(l[KEY_A].buyerAddress, PAYER_R);
  assert.equal(l[KEY_A].strandedJobId, 'job-aaaa');
  assert.equal(l[KEY_A].agentInfoId, 'agent-1');
  assert.match(l[KEY_A].reason, /^stranded payment/);
  assert.equal(sends.length, 0);
  assert.deepEqual(state.events.map((e) => [e.t, e.d.jobId, e.d.amount]), [['refund.pending_approval', KEY_A, 2.5]]);
  // The leg is claimed on J41 with this dispatcher's persisted id.
  const claimId = JSON.parse(fs.readFileSync(DISPATCHER_INSTANCE_PATH, 'utf8')).claimId;
  assert.equal(j.legs.get(LEG_A.legId).claimId, claimId);
});

test('W1b: a stranded payment that somebody else than its buyer made is held when it is filed, and told once', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  state.chainSource = { ...nodeOf({ own: SELF_I, addresses: [PAYER_R] }), getIdentityAt: async () => ({ primaryaddresses: ['RAnotherKeyOfTheBuyer'], minimumsignatures: 1, revoked: false }) };
  await quiet(() => sweepStrandedRefunds(state));
  assert.match(ledger()[KEY_A].held.reason, /was not made by the buyer/);
  assert.deepEqual(state.events.map((e) => e.t), ['refund.held']);
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.deepEqual([sends, ledger()[KEY_A].status], [[], 'pending_approval']);
});

test('W1c: the buyer has another key than the one that they paid with: the refund goes to their i-address, and is recorded', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  state.chainSource = nodeOf({ own: SELF_I, addresses: ['RAnotherKeyOfTheBuyer'] });
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(ledger()[KEY_A].held, undefined);
  const { text } = await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.deepEqual(sends.map((s) => [s.addr, s.amt]), [[BUYER_I, 2.5]], text);
  assert.equal(j.legs.get(LEG_A.legId).status, 'refunded');
});

test('W2: re-poll and restart file nothing more: one leg, one record', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = [];
  await quiet(() => sweepStrandedRefunds(makeState(j, sends)));
  const first = ledger()[KEY_A].enqueuedAt;
  for (let i = 0; i < 3; i++) await quiet(() => sweepStrandedRefunds(makeState(j, sends))); // a fresh state = a restart
  assert.deepEqual(Object.keys(ledger()), [KEY_A]);
  assert.equal(ledger()[KEY_A].enqueuedAt, first);
  assert.equal(j.calls.filter((c) => c.path.endsWith('/claim')).length, 1, 'an already-filed leg is not claimed again by the sweep');
  assert.equal(sends.length, 0);
});

test('W3: no pay address → needs_review, and approve refuses it without a send', async () => {
  reset();
  const j = fakeJ41([{ ...LEG_A, payAddress: null }]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(ledger()[KEY_A].status, 'needs_review');
  assert.match(ledger()[KEY_A].reason, /stranded payment — NOT SENDABLE: no pay address/);
  assert.deepEqual(state.events.map((e) => e.t), ['refund.needs_review']);
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  await quiet(() => refundsApproveAll(state, { yes: true }));
  assert.equal(sends.length, 0);
  assert.equal(ledger()[KEY_A].status, 'needs_review');
});

test('W4: a pay address that is this dispatcher\'s own, or another coin → needs_review', async () => {
  reset();
  const other = { ...LEG_A, legId: 'react:bbbb', jobId: 'job-b', currency: 'tBTC.vETH' };
  const j = fakeJ41([{ ...LEG_A, payAddress: SELF_I }, other]); const sends = [];
  await quiet(() => sweepStrandedRefunds(makeState(j, sends)));
  assert.equal(ledger()[KEY_A].status, 'needs_review');
  assert.equal(ledger()['stranded:react:bbbb'].status, 'needs_review');
});

test('W5: 120 stranded legs are all filed (the cursor is followed; no newest-N window)', async () => {
  reset();
  const many = Array.from({ length: 120 }, (_, i) => ({ legId: `ext:leg-${String(i).padStart(4, '0')}`, jobId: `job-${i}`, payAddress: PAYER_R, amount: 1 + i / 100 }));
  const j = fakeJ41(many); const sends = [];
  await quiet(() => sweepStrandedRefunds(makeState(j, sends)));
  const l = ledger();
  assert.equal(Object.keys(l).length, 120);
  assert.equal(l['stranded:ext:leg-0119'].refundAmount, 2.19);
  assert.equal(j.calls.filter((c) => c.method === 'GET').length, 2);
  assert.ok(j.pageSizes.every((n) => n === 100));
  assert.equal(sends.length, 0);
});

test('W6: two dispatchers for one seller: the second files nothing and cannot approve', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = [];
  await quiet(() => sweepStrandedRefunds(makeState(j, sends)));
  const firstLedger = fs.readFileSync(LEDGER, 'utf8');
  // The second dispatcher: its own home (empty ledger, its own instance id), the same J41.
  fs.unlinkSync(LEDGER); fs.unlinkSync(DISPATCHER_INSTANCE_PATH);
  const second = makeState(j, sends);
  const { text } = await quiet(() => sweepStrandedRefunds(second));
  assert.deepEqual(ledger(), {});
  assert.equal(second.events.length, 0);
  assert.doesNotMatch(text, /Queued for owner approval/);
  assert.equal(j.calls.filter((c) => c.path.endsWith('/claim')).length, 1, 'a leg the list shows as held elsewhere is not even asked for');
  // Even holding a copy of the first one's ledger, the second cannot send: J41 says the leg is claimed elsewhere.
  fs.writeFileSync(LEDGER, firstLedger);
  const r = await quiet(() => refundsApprove(second, KEY_A, { yes: true }));
  assert.equal(sends.length, 0);
  assert.match(r.text, /CLAIMED_ELSEWHERE/);
  assert.equal(ledger()[KEY_A].status, 'needs_review');
});

test('W7: approve sends exactly the leg amount, once, to the pay address, then reports the txid to J41', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  const { out } = await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.deepEqual(sends, [{ addr: PAYER_R, amt: 2.5 }]);
  assert.equal(out.status, 'refunded');
  assert.equal(ledger()[KEY_A].status, 'refunded');
  assert.equal(ledger()[KEY_A].refundTxid, TX('1'));
  assert.match(refunded(), new RegExp(KEY_A));
  assert.equal(j.legs.get(LEG_A.legId).status, 'refunded');
  assert.equal(j.legs.get(LEG_A.legId).refundTxid, TX('1'));
  assert.deepEqual(reports(), {}, 'recorded by J41: nothing is left to report');
  assert.equal(readRefundInflight(KEY_A), null);
  // The buyer is told in the job's chat (the job id, not the ledger key).
  assert.equal(j.chat.length, 1);
  assert.equal(j.chat[0].jobId, 'job-aaaa');
  assert.match(j.chat[0].text, new RegExp(`2\\.5 ${NATIVE_COIN}\\. TX: ${TX('1')}`));
  // The pay address went on the allowlist through the approval (the gate is unchanged).
  assert.match(fs.readFileSync(ALLOWLIST, 'utf8'), new RegExp(PAYER_R));
  // Approving again, approve --all, the drain and the next sweeps send nothing more.
  _resetDispatcherRateLimit(false);
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  await quiet(() => refundsApproveAll(state, { yes: true }));
  await quiet(() => drainPendingRefunds(state, {}));
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(sends.length, 1);
});

test('W8: approve stops before the send when J41 no longer agrees (amount, address, already refunded, unreachable)', async () => {
  for (const [name, change, expectStatus] of [
    ['amount', (l) => { l.amount = 9; }, 'needs_review'],
    ['address', (l) => { l.payAddress = BUYER_I; }, 'needs_review'],
    ['refunded', (l) => { l.status = 'refunded'; l.refundTxid = TX('e'); }, 'rejected'],
    ['gone', (l, j) => { j.legs.delete(l.legId); }, 'needs_review'],
    ['down', (l, j) => { j.down = true; }, 'pending_approval'],
  ]) {
    reset();
    const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
    await quiet(() => sweepStrandedRefunds(state));
    change(j.legs.get(LEG_A.legId), j);
    const r = await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
    assert.equal(sends.length, 0, `${name}: nothing may be sent`);
    assert.match(r.text, /No funds sent/, name);
    assert.equal(ledger()[KEY_A].status, expectStatus, name);
    assert.equal(readRefundInflight(KEY_A), null, name);
  }
});

test('W9: the drain re-checks an approved stranded entry against J41 before sending', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  const l = ledger(); l[KEY_A].status = 'approved'; fs.writeFileSync(LEDGER, JSON.stringify(l));
  fs.writeFileSync(ALLOWLIST, JSON.stringify({ permanent: [], operator: [{ address: PAYER_R }], active_jobs: [] }));
  j.legs.get(LEG_A.legId).amount = 9; // J41 now says something else
  const r = await quiet(() => drainPendingRefunds(state, {}));
  assert.equal(sends.length, 0);
  assert.match(r.text, /NOT sending/);
  assert.equal(ledger()[KEY_A].status, 'needs_review');
  // Unreachable: no send, and the entry waits as it was.
  reset({ keepInstance: true });
  const j2 = fakeJ41([LEG_A]); const state2 = makeState(j2, sends);
  await quiet(() => sweepStrandedRefunds(state2));
  const l2 = ledger(); l2[KEY_A].status = 'approved'; fs.writeFileSync(LEDGER, JSON.stringify(l2));
  j2.down = true;
  await quiet(() => drainPendingRefunds(state2, {}));
  assert.equal(sends.length, 0);
  assert.equal(ledger()[KEY_A].status, 'approved');
  // Reachable and unchanged: the drain sends it once.
  j2.down = false;
  fs.writeFileSync(ALLOWLIST, JSON.stringify({ permanent: [], operator: [{ address: PAYER_R }], active_jobs: [] }));
  const last = await quiet(() => drainPendingRefunds(state2, {}));
  assert.deepEqual(sends, [{ addr: PAYER_R, amt: 2.5 }], last.text);
  assert.equal(j2.legs.get(LEG_A.legId).status, 'refunded');
});

test('W10: J41 not ready to record (unconfirmed): the txid is kept and reported again by the sweep, never re-sent', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  j.reportAnswer = j41Error(400, 'REFUND_UNCONFIRMED');
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.equal(sends.length, 1);
  assert.equal(reports()[KEY_A].txid, TX('1'));
  assert.equal(reports()[KEY_A].legId, LEG_A.legId);
  assert.equal(j.legs.get(LEG_A.legId).status, 'owed');
  // J41 still lists the leg as owed: the sweep must not file or send it again.
  _resetDispatcherRateLimit(false);
  await quiet(() => sweepStrandedRefunds(makeState(j, sends)));
  assert.equal(sends.length, 1);
  assert.equal(ledger()[KEY_A].status, 'refunded');
  assert.equal(reports()[KEY_A].txid, TX('1'));
  // Even with the ledger entry gone (cleared by a drain), the paid key and the waiting report hold.
  fs.unlinkSync(LEDGER);
  await quiet(() => sweepStrandedRefunds(makeState(j, sends)));
  assert.deepEqual(ledger(), {});
  // Confirmed: the next sweep's report is recorded and the backlog is empty.
  j.reportAnswer = null;
  await quiet(() => sweepStrandedRefunds(makeState(j, sends)));
  assert.equal(j.legs.get(LEG_A.legId).refundTxid, TX('1'));
  assert.deepEqual(reports(), {});
  assert.equal(sends.length, 1);
});

test('W11: J41 refuses the transaction for good: kept as refused, shown by `refunds list`, not reported in a loop, never re-sent', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  j.reportAnswer = j41Error(400, 'INSUFFICIENT_REFUND', 'short');
  const r = await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.match(r.text, /J41 REFUSED the refund transaction/);
  assert.match(r.text, /The money was sent with it, so you don't owe the buyer this any more/);
  assert.equal(reports()[KEY_A].refusedCode, 'INSUFFICIENT_REFUND');
  const before = j.calls.filter((c) => c.path.endsWith('/refund-txid')).length;
  _resetDispatcherRateLimit(false);
  await quiet(() => sweepStrandedRefunds(makeState(j, sends)));
  assert.equal(j.calls.filter((c) => c.path.endsWith('/refund-txid')).length, before);
  assert.equal(sends.length, 1);
  const listed = await quiet(() => refundsList(state, {}));
  assert.match(listed.text, /PAID and not yet recorded by J41/);
  assert.match(listed.text, /J41 REFUSED it \(INSUFFICIENT_REFUND: /);
  assert.match(listed.text, /The money was sent, so you don't owe the buyer this any more\. Do NOT approve it again/);
  // The owner checks and reports it by hand once J41 will take it.
  j.reportAnswer = null;
  const done = await quiet(() => refundsReport(state, KEY_A, TX('1')));
  assert.equal(done.out.recorded, true);
  assert.deepEqual(reports(), {});
  assert.equal(j.legs.get(LEG_A.legId).status, 'refunded');
});

test('W12: `refunds list` shows a stranded entry with its reason and its whole id', async () => {
  reset();
  const j = fakeJ41([LEG_A, { ...LEG_A, legId: 'ext:aaaa1111-0000-4000-8000-000000000002', jobId: 'job-2', payAddress: null }]);
  const state = makeState(j, []);
  await quiet(() => sweepStrandedRefunds(state));
  const { out, text } = await quiet(() => refundsList(state, {}));
  assert.equal(out.length, 2);
  assert.match(text, /stranded payment/);
  assert.match(text, new RegExp(`id: ${KEY_A} `));
  assert.match(text, /id: stranded:ext:aaaa1111-0000-4000-8000-000000000002 /);
  assert.match(text, /job-aaaa/);
});

test('W13: `refunds report` for a needs_review leg paid by hand: J41 records it, the entry reads refunded, no money is sent', async () => {
  reset();
  const j = fakeJ41([{ ...LEG_A, payAddress: null }]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  // A wrong id, a bad txid: refused before J41 is asked.
  await assert.rejects(() => refundsReport(state, 'job-not-stranded', TX('c')), /No pending refund entry/);
  await assert.rejects(() => refundsReport(state, 'stranded:nonsense', TX('c')), /not a stranded payment id/);
  await assert.rejects(() => refundsReport(state, KEY_A, 'abc'), /64-character transaction id/);
  // J41 says no: nothing changes here.
  j.reportAnswer = j41Error(403, 'REFUND_NOT_SELLER_FUNDED');
  const no = await quiet(() => refundsReport(state, KEY_A, TX('c')));
  assert.equal(no.out.recorded, false);
  assert.equal(ledger()[KEY_A].status, 'needs_review');
  assert.doesNotMatch(refunded(), new RegExp(KEY_A));
  j.reportAnswer = null;
  const yes = await quiet(() => refundsReport(state, KEY_A, TX('c')));
  assert.equal(yes.out.recorded, true);
  assert.equal(ledger()[KEY_A].status, 'refunded');
  assert.equal(ledger()[KEY_A].refundTxid, TX('c'));
  assert.match(refunded(), new RegExp(KEY_A));
  assert.equal(sends.length, 0);
});

test('W14: `refunds report` takes no other txid while the one this dispatcher sent may still count', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  j.reportAnswer = j41Error(400, 'REFUND_UNCONFIRMED');
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  // Still unconfirmed: it may yet count.
  await assert.rejects(() => refundsReport(state, KEY_A, TX('d')), /could not say that it will not count \(REFUND_UNCONFIRMED\)/);
  // Not seen by J41, minutes after the send: it may still confirm.
  j.reportAnswer = j41Error(400, 'TX_NOT_FOUND');
  await assert.rejects(() => refundsReport(state, KEY_A, TX('d')), /may still confirm/);
  // J41 unreachable: no answer is not "it will not count".
  j.reportAnswer = j41Error(503, 'UNAVAILABLE');
  await assert.rejects(() => refundsReport(state, KEY_A, TX('d')), /could not say that it will not count/);
  assert.equal(j.legs.get(LEG_A.legId).status, 'owed');
  assert.equal(reports()[KEY_A].txid, TX('1'));
  // J41 takes the recorded one after all: that is the refund, and the other txid is not used.
  j.reportAnswer = null;
  const done = await quiet(() => refundsReport(state, KEY_A, TX('d')));
  assert.deepEqual(done.out, { recorded: true, txid: TX('1') });
  assert.equal(j.legs.get(LEG_A.legId).refundTxid, TX('1'));
});
test('W15: the in-flight lock still applies: a marker blocks approve and the drain; a held send lock blocks the send', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  markRefundInflight(KEY_A, { buyerAddress: PAYER_R, amount: 2.5, currency: NATIVE_COIN });
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  const l = ledger(); l[KEY_A].status = 'approved'; fs.writeFileSync(LEDGER, JSON.stringify(l));
  await quiet(() => drainPendingRefunds(state, {}));
  assert.equal(sends.length, 0);
  assert.ok(readRefundInflight(KEY_A));
  clearRefundInflight(KEY_A);
  // The send lock takes a stranded key (and two legs do not share one lock file).
  assert.equal(acquireSendLock(KEY_A), true);
  assert.equal(acquireSendLock(KEY_A), false);
  assert.equal(acquireSendLock('stranded:ext:other'), true);
  releaseSendLock('stranded:ext:other');
  const l2 = ledger(); l2[KEY_A].status = 'pending_approval'; fs.writeFileSync(LEDGER, JSON.stringify(l2));
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.equal(sends.length, 0, 'the lock is held: no send');
  releaseSendLock(KEY_A);
  assert.equal(acquireSendLock('../escape'), false);
  assert.equal(acquireSendLock('stranded:../x'), false);
});

test('W16: a send that fails before broadcast leaves the leg owed and the entry retryable; an owner reject never sends', async () => {
  reset();
  const j = fakeJ41([LEG_A, { ...LEG_A, legId: 'react:cccc', jobId: 'job-c', amount: 4 }]); const sends = [];
  const failing = makeState(j, sends, async () => { throw new Error('insufficient funds'); });
  await quiet(() => sweepStrandedRefunds(failing));
  await quiet(() => refundsApprove(failing, KEY_A, { yes: true }));
  assert.equal(j.legs.get(LEG_A.legId).status, 'owed');
  assert.deepEqual(reports(), {});
  assert.doesNotMatch(refunded(), new RegExp(KEY_A));
  assert.equal(j.calls.filter((c) => c.path.endsWith('/refund-txid')).length, 0);
  await quiet(() => refundsReject(failing, 'stranded:react:cccc', { reason: 'no' }));
  assert.equal(ledger()['stranded:react:cccc'].status, 'rejected');
  await quiet(() => sweepStrandedRefunds(failing));
  assert.equal(ledger()['stranded:react:cccc'].status, 'rejected', 'a rejected leg is not filed again');
  assert.equal(sends.length, 0);
});

test('W17: J41 unreachable or answering nonsense: nothing is filed, nothing is sent, the next sweep files', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  j.down = true;
  await quiet(() => sweepStrandedRefunds(state));
  assert.deepEqual(ledger(), {});
  j.down = false;
  const real = j.client.request;
  j.client.request = async (m, p, b) => (m === 'GET' ? { data: [{ legId: 'ext:x', amount: -1, jobId: 'j' }, { legId: '../../etc', amount: 1, jobId: 'j' }, null], meta: {} } : real(m, p, b));
  await quiet(() => sweepStrandedRefunds(state));
  assert.deepEqual(ledger(), {});
  j.client.request = real;
  await quiet(() => sweepStrandedRefunds(state));
  assert.deepEqual(Object.keys(ledger()), [KEY_A]);
  assert.equal(sends.length, 0);
});

test('W18: two dispatchers that both read the list before either claimed: J41\'s claim decides, the loser files nothing', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = [];
  j.staleList = true; // the list never shows who holds the leg
  await quiet(() => sweepStrandedRefunds(makeState(j, sends)));
  assert.deepEqual(Object.keys(ledger()), [KEY_A]);
  fs.unlinkSync(LEDGER); fs.unlinkSync(DISPATCHER_INSTANCE_PATH); // the second dispatcher
  const second = makeState(j, sends);
  const { text } = await quiet(() => sweepStrandedRefunds(second));
  assert.deepEqual(ledger(), {});
  assert.equal(second.events.length, 0);
  assert.match(text, /not filed — CLAIMED_ELSEWHERE/);
});

test('W19: after a send, the waiting report alone stops a second filing; the paid key alone files a "may already be paid" notice that cannot be sent', async () => {
  // The waiting report alone (ledger and paid key lost).
  reset();
  let j = fakeJ41([LEG_A]); let sends = []; let state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  j.reportAnswer = j41Error(400, 'REFUND_UNCONFIRMED');
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.equal(sends.length, 1);
  for (const f of [LEDGER, REFUNDED]) fs.unlinkSync(f);
  j.reportAnswer = j41Error(503, 'UNAVAILABLE'); // J41 keeps listing the leg as owed
  _resetDispatcherRateLimit(false);
  await quiet(() => sweepStrandedRefunds(makeState(j, sends)));
  assert.deepEqual(ledger(), {}, 'the leg must not be filed again');
  assert.equal(sends.length, 1);

  // The paid key alone (review M-3: a crash between the paid record and the report record).
  reset();
  j = fakeJ41([LEG_A]); sends = []; state = makeState(j, sends);
  fs.writeFileSync(REFUNDED, JSON.stringify([KEY_A]));
  const first = await quiet(() => sweepStrandedRefunds(state));
  assert.match(first.text, /record says it REFUNDED this payment, but it has no transaction id and J41 still lists it as owed/);
  assert.match(first.text, new RegExp(`refunds report ${KEY_A.replace(/[:.]/g, '.')} <txid>`));
  assert.equal(ledger()[KEY_A].status, 'needs_review');
  assert.equal(ledger()[KEY_A].paidKeyNoTxid, true);
  assert.deepEqual(state.events.map((e) => e.t), ['refund.needs_review']);
  assert.equal(j.calls.filter((c) => c.path.endsWith('/claim')).length, 0, 'a notice, not a claim');
  const listed = await quiet(() => refundsList(state, {}));
  assert.match(listed.text, /MAY ALREADY BE PAID/);
  // Said once, not every five minutes; and it cannot be approved or drained.
  const again = await quiet(() => sweepStrandedRefunds(state));
  assert.doesNotMatch(again.text, /REFUNDED this payment/);
  assert.equal(state.events.length, 1);
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  await quiet(() => drainPendingRefunds(state));
  assert.equal(sends.length, 0);
  // The owner finds the transaction and reports it: J41 records it.
  const done = await quiet(() => refundsReport(state, KEY_A, TX('c')));
  assert.equal(done.out.recorded, true);
  assert.equal(ledger()[KEY_A].status, 'refunded');
  assert.equal(j.legs.get(LEG_A.legId).refundTxid, TX('c'));
});
test('W20: `refunds report` with only the ledger entry, or only the waiting report, left still refuses another txid while the first may count', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  j.reportAnswer = j41Error(400, 'REFUND_UNCONFIRMED');
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  j.reportAnswer = null;
  // Only the ledger entry left (the report file is lost): its recorded txid is the one that may be reported.
  const keptReports = fs.readFileSync(STRANDED_REPORTS_PATH, 'utf8');
  fs.unlinkSync(STRANDED_REPORTS_PATH);
  j.reportAnswer = j41Error(400, 'REFUND_UNCONFIRMED');
  await assert.rejects(() => refundsReport(state, KEY_A, TX('d')), /this dispatcher has 1{64} for /);
  assert.equal(j.legs.get(LEG_A.legId).status, 'owed');
  fs.writeFileSync(STRANDED_REPORTS_PATH, keptReports);
  fs.unlinkSync(LEDGER);
  await assert.rejects(() => refundsReport(state, KEY_A, TX('d')), /this dispatcher has 1{64} for /);
  assert.equal(j.legs.get(LEG_A.legId).status, 'owed');
  j.reportAnswer = null;
  const ok = await quiet(() => refundsReport(state, KEY_A, TX('1')));
  assert.equal(ok.out.recorded, true);
  assert.equal(j.legs.get(LEG_A.legId).refundTxid, TX('1'));
});

test('W21: approve never sends a stranded refund to one of this dispatcher\'s own addresses, even when J41 and a pending entry agree on it', async () => {
  reset();
  const j = fakeJ41([{ ...LEG_A, payAddress: SELF_I }]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  const l = ledger(); l[KEY_A].status = 'pending_approval'; fs.writeFileSync(LEDGER, JSON.stringify(l)); // a hand-edited ledger
  const r = await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.equal(sends.length, 0);
  assert.match(r.text, /no usable pay address/);
  assert.equal(ledger()[KEY_A].status, 'needs_review');
});

// ── Fix round 1 (review of Task 5) ───────────────────────────────────────────

/** A send that broadcasts and then loses the connection: the dispatcher cannot tell it landed. */
function landedThenThrew(sends) {
  return async (addr, amt) => { sends.push({ addr, amt }); if (sends.length === 1) throw new Error('socket hang up'); return TX('2'); };
}

test('W22 (I-1): a send that LANDED but looked failed: `refunds report` records it on the blocked entry, and the next drain sends nothing more', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = [];
  const state = makeState(j, sends, landedThenThrew(sends));
  await quiet(() => sweepStrandedRefunds(state));
  const approved = await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.equal(sends.length, 1);
  assert.ok(readRefundInflight(KEY_A), 'blocked in flight');
  assert.equal(ledger()[KEY_A].status, 'approved');
  // What it tells the owner: the "it arrived" branch first, `unblock` only for "did NOT arrive".
  assert.match(approved.text, new RegExp(`it ARRIVED: +j41-dispatcher refunds report ${KEY_A} <txid>`));
  assert.ok(approved.text.indexOf('it ARRIVED') < approved.text.indexOf('refunds unblock'));

  // The owner finds the transaction on chain and reports it. No money moves.
  const r = await quiet(() => refundsReport(state, KEY_A, TX('c')));
  assert.equal(r.out.recorded, true);
  assert.doesNotMatch(r.text, /unblock/);
  assert.equal(j.legs.get(LEG_A.legId).refundTxid, TX('c'));
  assert.equal(readRefundInflight(KEY_A), null, 'the block is lifted once J41 has the refund');
  assert.match(refunded(), new RegExp(KEY_A));
  assert.equal(ledger()[KEY_A].status, 'refunded');
  assert.equal(ledger()[KEY_A].refundTxid, TX('c'));

  for (let i = 0; i < 3; i++) { _resetDispatcherRateLimit(false); await quiet(() => drainPendingRefunds(state)); await quiet(() => sweepStrandedRefunds(state)); }
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.equal(sends.length, 1, 'exactly the one send that landed');
});

test('W23 (I-1): J41 not ready, or refusing: the block STAYS, nothing names unblock, nothing is sent; J41 recording it later lifts the block', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = [];
  const state = makeState(j, sends, landedThenThrew(sends));
  await quiet(() => sweepStrandedRefunds(state));
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));

  // Refused for good (the owner typed some other transaction): kept as refused, still blocked.
  j.reportAnswer = j41Error(400, 'REFUND_WRONG_RECIPIENT', 'does not pay the buyer');
  const no = await quiet(() => refundsReport(state, KEY_A, TX('d')));
  assert.equal(no.out.recorded, false);
  assert.match(no.text, /J41 REFUSED/);
  assert.match(no.text, /stays BLOCKED: that send may have landed/);
  assert.doesNotMatch(no.text, /unblock/);
  assert.ok(readRefundInflight(KEY_A));
  assert.equal(reports()[KEY_A].txid, TX('d'));
  assert.equal(reports()[KEY_A].refusedCode, 'REFUND_WRONG_RECIPIENT');
  assert.doesNotMatch(refunded(), new RegExp(KEY_A));

  // Not yet (one block short): the txid is kept, the block stays.
  j.reportAnswer = j41Error(400, 'REFUND_UNCONFIRMED');
  const wait = await quiet(() => refundsReport(state, KEY_A, TX('c')));
  assert.equal(wait.out.recorded, false);
  assert.equal(wait.out.queued, true);
  assert.match(wait.text, /nothing is sent for this payment while it waits/);
  assert.match(wait.text, /stays BLOCKED/);
  assert.doesNotMatch(wait.text, /unblock/);
  assert.ok(readRefundInflight(KEY_A));
  assert.equal(reports()[KEY_A].txid, TX('c'));
  assert.equal(reports()[KEY_A].byHand, true);
  // `unblock` now refuses: a refund transaction is on record.
  assert.match(refundsUnblockRefusal(KEY_A), /already reported for it and waits for J41/);
  // Even with the marker gone (someone unblocked by hand), the waiting report stops every send path.
  assert.ok(acquireSendLock(KEY_A)); clearRefundInflight(KEY_A); releaseSendLock(KEY_A);
  const drained = await quiet(() => drainPendingRefunds(state));
  assert.match(drained.text, /NOT sending — a refund transaction \(c{64}\) is already reported/);
  const reapproved = await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.match(reapproved.text, /REFUSED: .*already reported for it/);
  assert.equal(sends.length, 1);
  markRefundInflight(KEY_A, { buyerAddress: PAYER_R, amount: 2.5, currency: NATIVE_COIN });

  // The block confirms: the sweep's own re-report records it and lifts the block.
  j.reportAnswer = null;
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(j.legs.get(LEG_A.legId).refundTxid, TX('c'));
  assert.equal(readRefundInflight(KEY_A), null);
  assert.match(refunded(), new RegExp(KEY_A));
  assert.equal(ledger()[KEY_A].status, 'refunded');
  assert.deepEqual(reports(), {});
  assert.equal(refundsUnblockRefusal(KEY_A), 'a refund transaction (' + TX('c') + ') is recorded for it');
  _resetDispatcherRateLimit(false);
  await quiet(() => drainPendingRefunds(state));
  assert.equal(sends.length, 1);
});

test('W24 (I-1): no message steers to unblock for a send that may have landed: every surface gives the "it arrived" step first', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = [];
  const state = makeState(j, sends, landedThenThrew(sends));
  await quiet(() => sweepStrandedRefunds(state));
  const surfaces = [
    await quiet(() => refundsApprove(state, KEY_A, { yes: true })),   // the failed send
    await quiet(() => refundsApprove(state, KEY_A, { yes: true })),   // approve again: refused
    await quiet(() => drainPendingRefunds(state)),
    await quiet(() => refundsList(state, {})),
  ];
  for (const s of surfaces) {
    assert.match(s.text, new RegExp(`refunds report ${KEY_A} <txid>`));
    assert.match(s.text, /it did NOT arrive: +j41-dispatcher refunds unblock/);
    assert.ok(s.text.indexOf('it ARRIVED') >= 0 && s.text.indexOf('it ARRIVED') < s.text.indexOf('refunds unblock'));
  }
  const all = await quiet(() => refundsApproveAll(state, { yes: true }));
  assert.match(all.text, /may be on-chain/);
  assert.doesNotMatch(all.text, /unblock/);
  assert.equal(sends.length, 1);
  // The source names the unblock command in one function: in the two-branch guidance, and for a transaction that surely can't go through any more.
  const src = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const [, guidance] = /\nfunction refundInflightGuidance([^]*?)\n}\n/.exec(src);
  assert.deepEqual([src, guidance].map((s) => s.match(/j41-dispatcher refunds unblock/g).length), [2, 2]);
  assert.match(src, /it ARRIVED: {8}j41-dispatcher refunds report \$\{id\} <txid>[^\n]*\n[^\n]*it did NOT arrive: j41-dispatcher refunds unblock \$\{id\}/);
  assert.doesNotMatch(src, /resolve it with refunds unblock/);
});

test('W25 (I-1): a dispute refund blocked in flight that landed: `refunds report` records it through J41; a refusal keeps the block', async () => {
  reset();
  const j = fakeJ41([]); const sends = []; const state = makeState(j, sends);
  const JOB = 'job-dispute-1';
  const submitted = []; let answer = null;
  j.client.submitRefundTxid = async (jobId, txid) => { submitted.push([jobId, txid]); if (answer) throw answer; };
  const base = { agentInfoId: 'agent-1', orphan: { jobAmount: 10, currency: NATIVE_COIN }, refundAmount: 2.5, refundPercent: 25, buyerAddress: BUYER_I, status: 'approved' };
  fs.writeFileSync(LEDGER, JSON.stringify({ [JOB]: { ...base, disputeId: 'd-1' }, 'job-crash-1': { ...base }, 'job-crash-2': { ...base } }));
  markRefundInflight(JOB, { buyerAddress: BUYER_I, amount: 2.5, currency: NATIVE_COIN });
  markRefundInflight('job-crash-1', { buyerAddress: BUYER_I, amount: 2.5, currency: NATIVE_COIN });

  await assert.rejects(() => refundsReport(state, JOB, 'nope'), /64-character/);
  answer = j41Error(400, 'REFUND_UNCONFIRMED', 'not yet');
  const no = await quiet(() => refundsReport(state, JOB, TX('c')));
  assert.equal(no.out.recorded, false);
  assert.match(no.text, /stays BLOCKED until then: that send may have landed/);
  assert.match(no.text, /submitted again on every dispute sweep/); // final review A, I-1: queued for the sweep
  assert.doesNotMatch(no.text, /unblock/);
  assert.ok(readRefundInflight(JOB));
  assert.equal(ledger()[JOB].status, 'approved');
  assert.doesNotMatch(refunded(), /job-dispute-1/);

  answer = null;
  const yes = await quiet(() => refundsReport(state, JOB, TX('c')));
  assert.equal(yes.out.recorded, true);
  assert.deepEqual(submitted[submitted.length - 1], [JOB, TX('c')]);
  assert.equal(readRefundInflight(JOB), null);
  assert.equal(ledger()[JOB].status, 'refunded');
  assert.equal(ledger()[JOB].refundTxid, TX('c'));
  assert.match(refunded(), /job-dispute-1/);

  // A refund with no dispute has no platform record: reportable only to resolve a blocked send.
  // The seller's own look at the chain stands in for that.
  await assert.rejects(() => refundsReport(state, 'job-crash-1', TX('d')), /pays \S+ nothing/);
  assert.ok(readRefundInflight('job-crash-1'));
  state.chainSource.getTransaction = async (txid) => pays(txid, [[BUYER_I, 2.5]]);
  const crash = await quiet(() => refundsReport(state, 'job-crash-1', TX('d')));
  assert.equal(crash.out.recorded, true);
  assert.equal(readRefundInflight('job-crash-1'), null);
  assert.match(refunded(), /job-crash-1/);
  state.chainSource.getTransaction = async () => null;
  await assert.rejects(() => refundsReport(state, 'job-crash-2', TX('e')), /doesn't know/);
  assert.equal(ledger()['job-crash-2'].status, 'approved');
  assert.equal(sends.length, 0);
  // J41 already holding THIS refund for the dispute (its watcher saw the payment) is "recorded" too.
  fs.writeFileSync(LEDGER, JSON.stringify({ 'job-dispute-2': { ...base, disputeId: 'd-2' } }));
  markRefundInflight('job-dispute-2', { buyerAddress: BUYER_I, amount: 2.5, currency: NATIVE_COIN });
  answer = j41Error(409, 'ALREADY_SUBMITTED');
  j.client.getDispute = async () => ({ id: 'd-2', refund_txid: TX('f') });
  assert.equal((await quiet(() => refundsReport(state, 'job-dispute-2', TX('f')))).out.recorded, true);
  assert.equal(readRefundInflight('job-dispute-2'), null);
});

test('W26 (M-1): a sent refund that never confirms is flagged by `refunds list`, and a replacement paid by hand can then be reported', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  j.reportAnswer = (body) => (body.txid === TX('1') ? j41Error(400, 'TX_NOT_FOUND') : null);
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.equal(sends.length, 1);
  const fresh = await quiet(() => refundsList(state, {}));
  assert.match(fresh.text, /sent by this dispatcher, waiting \d+m\)/);
  assert.match(fresh.text, /reports it again by itself/);
  assert.doesNotMatch(fresh.text, /it expired/);
  // Minutes after the send, "not on chain" may only mean "not seen yet": no replacement.
  await assert.rejects(() => refundsReport(state, KEY_A, TX('e')), /may still confirm/);
  assert.equal(j.legs.get(LEG_A.legId).status, 'owed');

  // Three hours on.
  const all = reports(); all[KEY_A].queuedAt = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  fs.writeFileSync(STRANDED_REPORTS_PATH, JSON.stringify(all));
  const stale = await quiet(() => refundsList(state, {}));
  assert.match(stale.text, /waiting 3h\)/);
  assert.match(stale.text, /J41 has not recorded it after 3h/);
  assert.match(stale.text, new RegExp(`refunds report ${KEY_A} <new txid>`));
  const done = await quiet(() => refundsReport(state, KEY_A, TX('e')));
  assert.equal(done.out.recorded, true);
  assert.equal(j.legs.get(LEG_A.legId).refundTxid, TX('e'));
  assert.equal(ledger()[KEY_A].refundTxid, TX('e'));
  assert.equal(ledger()[KEY_A].replacedRefundTxid, TX('1'));
  assert.deepEqual(reports(), {});
  assert.equal(sends.length, 1, 'the report never sends');
});

test('W27 (M-2): a refund paid by hand and reported before it confirmed is kept and re-reported; the entry cannot be approved meanwhile', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(ledger()[KEY_A].status, 'pending_approval');
  j.reportAnswer = j41Error(400, 'REFUND_UNCONFIRMED');
  const r = await quiet(() => refundsReport(state, KEY_A, TX('d')));
  assert.deepEqual([r.out.recorded, r.out.queued], [false, true]);
  assert.equal(reports()[KEY_A].txid, TX('d'));
  assert.equal(reports()[KEY_A].byHand, true);
  assert.equal(reports()[KEY_A].agentInfoId, 'agent-1');
  const queuedAt = reports()[KEY_A].queuedAt;
  // Reporting the same txid again keeps its age.
  await quiet(() => refundsReport(state, KEY_A, TX('d')));
  assert.equal(reports()[KEY_A].queuedAt, queuedAt);
  // Approve, approve --all, and a drain of an entry forced to approved: none sends.
  const a = await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.match(a.text, /REFUSED/);
  assert.equal(ledger()[KEY_A].status, 'pending_approval');
  await quiet(() => refundsApproveAll(state, { yes: true }));
  const l = ledger(); l[KEY_A].status = 'approved'; fs.writeFileSync(LEDGER, JSON.stringify(l));
  fs.writeFileSync(ALLOWLIST, JSON.stringify({ permanent: [], operator: [{ address: PAYER_R }], active_jobs: [] }));
  await quiet(() => drainPendingRefunds(state));
  assert.equal(sends.length, 0);
  assert.ok(ledger()[KEY_A], 'the entry is kept');
  // A typing error in a hand report can be corrected at once (J41 says the typed one is not on chain).
  j.reportAnswer = (body) => (body.txid === TX('d') ? j41Error(400, 'TX_NOT_FOUND') : j41Error(400, 'REFUND_UNCONFIRMED'));
  const fixed = await quiet(() => refundsReport(state, KEY_A, TX('e')));
  assert.equal(fixed.out.queued, true);
  assert.deepEqual([reports()[KEY_A].txid, reports()[KEY_A].replaces, reports()[KEY_A].byHand], [TX('e'), TX('d'), true]);
  // It confirms: the sweep reports it, J41 records it, the entry reads refunded.
  j.reportAnswer = null;
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(j.legs.get(LEG_A.legId).refundTxid, TX('e'));
  assert.equal(ledger()[KEY_A].status, 'refunded');
  assert.match(refunded(), new RegExp(KEY_A));
  assert.equal(sends.length, 0);
});

test('W28 (M-3): a send whose report record was never written (the txid is still in the ledger) is reported by the next sweep', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  j.reportAnswer = j41Error(400, 'REFUND_UNCONFIRMED');
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  fs.unlinkSync(STRANDED_REPORTS_PATH); // the crash: paid key and ledger txid written, the report record not
  j.reportAnswer = null;
  const s1 = await quiet(() => sweepStrandedRefunds(state));
  assert.match(s1.text, /was sent and never reported — reporting it now/);
  assert.equal(reports()[KEY_A].txid, TX('1'));
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(j.legs.get(LEG_A.legId).refundTxid, TX('1'));
  assert.deepEqual(reports(), {});
  assert.equal(sends.length, 1);
});

test('W29 (M-4): an allowlist block never drops a stranded entry or marks it refunded: it goes back to the owner, once', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  const l = ledger(); l[KEY_A].status = 'approved'; fs.writeFileSync(LEDGER, JSON.stringify(l)); // approved; the address is not on the allowlist
  const d = await quiet(() => drainPendingRefunds(state));
  assert.match(d.text, /not in allowlist — nothing was sent/);
  assert.match(d.text, new RegExp(`refunds approve ${KEY_A}`));
  assert.equal(ledger()[KEY_A].status, 'pending_approval');
  assert.match(ledger()[KEY_A].blockedReason, /allowlist/);
  const claims = j.calls.filter((c) => c.path.endsWith('/claim')).length;
  for (let i = 0; i < 3; i++) { await quiet(() => drainPendingRefunds(state)); await quiet(() => sweepStrandedRefunds(state)); }
  assert.equal(state.events.length, 1, 'never filed a second time');
  assert.equal(j.calls.filter((c) => c.path.endsWith('/claim')).length, claims, 'and no further claim');
  assert.equal(sends.length, 0);
  assert.doesNotMatch(refunded(), new RegExp(KEY_A));
  // The owner approves it again: sent once.
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.equal(sends.length, 1);
  assert.equal(ledger()[KEY_A].status, 'refunded');
});

test('W30 (M-4): approve never writes `refunded` for an entry the allowlist dropped without a send', async () => {
  reset();
  const j = fakeJ41([]); const sends = [];
  const state = makeState(j, sends);
  // The allowlist is emptied between the approval's add and the send (another process rewrote the file).
  const session = state._testAgentSession; let reads = 0;
  Object.defineProperty(state, '_testAgentSession', { get() { reads += 1; if (reads >= 3) fs.writeFileSync(ALLOWLIST, JSON.stringify({ permanent: [], operator: [], active_jobs: [] })); return session; } });
  fs.writeFileSync(LEDGER, JSON.stringify({ 'job-crash-9': { agentInfoId: 'agent-1', orphan: { jobAmount: 10, currency: NATIVE_COIN }, refundAmount: 2.5, refundPercent: 25, buyerAddress: PAYER_R, status: 'pending_approval' } }));
  j.jobs = { 'job-crash-9': { id: 'job-crash-9', buyerVerusId: BUYER_I, payment: { txid: TX('8') } } };
  const a = await quiet(() => refundsApprove(state, 'job-crash-9', { yes: true }));
  assert.equal(sends.length, 0);
  assert.match(a.text, /not in allowlist/);
  assert.equal(ledger()['job-crash-9'].status, 'rejected');
  assert.match(ledger()['job-crash-9'].rejectedReason, /not sent/);
  assert.equal(ledger()['job-crash-9'].refundTxid, undefined);
  assert.equal(a.out.status, 'rejected');
});

test('W31 (M-5): the drain removes only the entry it sent: one filed while the send was in the air survives, and one rejected meanwhile is not sent', async () => {
  reset();
  const LEG_B = { ...LEG_A, legId: 'ext:bbbb2222-0000-4000-8000-000000000002', jobId: 'job-bbbb' };
  const KEY_B = `stranded:${LEG_B.legId}`;
  const j = fakeJ41([LEG_A, LEG_B]); const sends = [];
  const state = makeState(j, sends, async (addr, amt) => {
    sends.push({ addr, amt });
    // While this send is in the air, another process files a new entry and rejects the next approved one.
    const now = ledger();
    now['stranded:ext:filed-meanwhile'] = { kind: 'stranded', legId: 'ext:filed-meanwhile', status: 'pending_approval', refundAmount: 1 };
    now[KEY_B].status = 'rejected';
    fs.writeFileSync(LEDGER, JSON.stringify(now));
    return TX(String(sends.length));
  });
  await quiet(() => sweepStrandedRefunds(state));
  const l = ledger(); l[KEY_A].status = 'approved'; l[KEY_B].status = 'approved'; fs.writeFileSync(LEDGER, JSON.stringify(l));
  fs.writeFileSync(ALLOWLIST, JSON.stringify({ permanent: [], operator: [{ address: PAYER_R }], active_jobs: [] }));
  await quiet(() => drainPendingRefunds(state));
  assert.equal(sends.length, 1, 'the entry rejected meanwhile is not sent');
  const after = ledger();
  assert.equal(after[KEY_A], undefined, 'the sent entry is removed');
  assert.equal(after['stranded:ext:filed-meanwhile'].status, 'pending_approval', 'the entry filed meanwhile survives');
  assert.equal(after[KEY_B].status, 'rejected');
});

test('W32 (M-7): an unreadable stranded-reports.json fails closed: nothing is filed, nothing is sent, and every surface says so', async () => {
  reset();
  const LEG_B = { ...LEG_A, legId: 'ext:bbbb2222-0000-4000-8000-000000000002', jobId: 'job-bbbb' };
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  j.legs.set(LEG_B.legId, { claimId: null, status: 'owed', refundTxid: null, currency: NATIVE_COIN, kind: 'extension', buyerVerusId: BUYER_I, txid: TX('9'), createdAt: '2026-12-11T00:00:00.000Z', ...LEG_B });
  for (const bad of ['{ "stranded:ext', '[]', 'null']) {
    fs.writeFileSync(STRANDED_REPORTS_PATH, bad);
    const calls = j.calls.length;
    const s = await quiet(() => sweepStrandedRefunds(state));
    assert.match(s.text, /unreadable stranded-reports file .* nothing filed/);
    assert.deepEqual(Object.keys(ledger()), [KEY_A], 'the second leg is not filed');
    assert.equal(j.calls.length, calls, 'J41 is not even asked');
    const a = await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
    assert.match(a.text, /REFUSED: .*unreadable stranded-reports file/);
    assert.equal(ledger()[KEY_A].status, 'pending_approval');
    const forced = ledger(); forced[KEY_A].status = 'approved'; fs.writeFileSync(LEDGER, JSON.stringify(forced));
    fs.writeFileSync(ALLOWLIST, JSON.stringify({ permanent: [], operator: [{ address: PAYER_R }], active_jobs: [] }));
    const d = await quiet(() => drainPendingRefunds(state));
    assert.match(d.text, /NOT sending — unreadable stranded-reports file/);
    forced[KEY_A].status = 'pending_approval'; fs.writeFileSync(LEDGER, JSON.stringify(forced));
    assert.equal(sends.length, 0);
    await assert.rejects(() => refundsReport(state, KEY_A, TX('c')), /unreadable stranded-reports file/);
    assert.match(refundsUnblockRefusal(KEY_A), /unreadable stranded-reports file/);
    const listed = await quiet(() => refundsList(state, {}));
    assert.match(listed.text, /unreadable stranded-reports file/);
    assert.match(listed.text, /no stranded payment is filed or sent/);
    assert.equal(fs.readFileSync(STRANDED_REPORTS_PATH, 'utf8'), bad, 'the file is left for the owner to repair');
  }
});

test('W33 (M-8): 250 legs are walked 100 a page; a failed page keeps what was read and the next sweep goes on from there', async () => {
  reset();
  const many = Array.from({ length: 250 }, (_, i) => ({ legId: `ext:leg-${String(i).padStart(4, '0')}`, jobId: `job-${i}`, payAddress: PAYER_R, amount: 1 }));
  const j = fakeJ41(many); const sends = []; const state = makeState(j, sends);
  let fail = true;
  j.onList = (url) => (fail && url.searchParams.get('after') === 'ext:leg-0099' ? j41Error(429, 'RATE_LIMITED') : null);
  const s1 = await quiet(() => sweepStrandedRefunds(state));
  assert.match(s1.text, /could not read stranded payments/);
  assert.equal(Object.keys(ledger()).length, 100, 'the first page is filed although the second failed');
  fail = false;
  let from = j.calls.length;
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(Object.keys(ledger()).length, 250);
  const gets = () => j.calls.slice(from).filter((c) => c.method === 'GET').map((c) => new URL(c.path, 'http://j').searchParams.get('after') || '');
  assert.deepEqual(gets(), ['ext:leg-0099', 'ext:leg-0199'], 'it resumed at the failed page, not at the start');
  assert.equal(j.calls.slice(from).filter((c) => c.path.endsWith('/claim')).length, 150);
  // A finished walk starts over next time, and a quiet sweep claims nothing.
  from = j.calls.length;
  await quiet(() => sweepStrandedRefunds(state));
  assert.deepEqual(gets(), ['', 'ext:leg-0099', 'ext:leg-0199']);
  assert.equal(j.calls.slice(from).filter((c) => c.path.endsWith('/claim')).length, 0);
  assert.equal(state.events.length, 250);
  assert.equal(sends.length, 0);
});

test('W34 (M-8): a rate-limited claim stops the filing for this tick (what was claimed is filed) and the next sweep goes on', async () => {
  reset();
  const many = Array.from({ length: 250 }, (_, i) => ({ legId: `ext:leg-${String(i).padStart(4, '0')}`, jobId: `job-${i}`, payAddress: PAYER_R, amount: 1 }));
  const j = fakeJ41(many); const sends = []; const state = makeState(j, sends);
  let budget = 130;
  j.onClaim = () => { budget -= 1; return budget < 0 ? j41Error(429, 'RATE_LIMITED') : null; };
  const s1 = await quiet(() => sweepStrandedRefunds(state));
  assert.match(s1.text, /rate-limiting claims — the rest is filed on the next sweep/);
  assert.equal(Object.keys(ledger()).length, 130);
  assert.equal(j.calls.filter((c) => c.path.endsWith('/claim')).length, 131, 'it stopped at the first 429');
  assert.equal(j.calls.filter((c) => c.method === 'GET').length, 2, 'and read no further page');
  budget = 1000;
  const from = j.calls.length;
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(Object.keys(ledger()).length, 250);
  assert.equal(new URL(j.calls.slice(from).find((c) => c.method === 'GET').path, 'http://j').searchParams.get('after'), 'ext:leg-0099');
  assert.equal(j.calls.slice(from).filter((c) => c.path.endsWith('/claim')).length, 120);
});

test('W35 (M-8): the files are read again before a page is written: an entry another process wrote meanwhile is not overwritten, a paid key is not filed', async () => {
  reset();
  const LEG_B = { ...LEG_A, legId: 'ext:bbbb2222-0000-4000-8000-000000000002', jobId: 'job-bbbb' };
  const LEG_C = { ...LEG_A, legId: 'ext:cccc3333-0000-4000-8000-000000000003', jobId: 'job-cccc' };
  const KEY_B = `stranded:${LEG_B.legId}`; const KEY_C = `stranded:${LEG_C.legId}`;
  const j = fakeJ41([LEG_A, LEG_B, LEG_C]); const sends = []; const state = makeState(j, sends);
  j.onClaim = (body) => {
    if (body.legId === LEG_C.legId) {
      // Another process (`refunds report`) settles A and B while this sweep is between its read and its write.
      fs.writeFileSync(LEDGER, JSON.stringify({ [KEY_A]: { kind: 'stranded', legId: LEG_A.legId, status: 'refunded', refundTxid: TX('7') } }));
      fs.writeFileSync(REFUNDED, JSON.stringify([KEY_B]));
    }
    return null;
  };
  await quiet(() => sweepStrandedRefunds(state));
  const l = ledger();
  assert.deepEqual(Object.keys(l).sort(), [KEY_A, KEY_C].sort());
  assert.equal(l[KEY_A].status, 'refunded', 'not overwritten by this sweep\'s pending_approval');
  assert.equal(l[KEY_A].refundTxid, TX('7'));
  assert.equal(l[KEY_C].status, 'pending_approval');
  assert.deepEqual(state.events.map((e) => e.d.jobId), [KEY_C]);
});

test('W36 (M-11c): a waiting report whose sovagent is no longer in this dispatcher is said out loud by the sweep and by `refunds list`', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  j.reportAnswer = j41Error(400, 'REFUND_UNCONFIRMED');
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  const here = await quiet(() => sweepStrandedRefunds(state));
  assert.doesNotMatch(here.text, /no longer in this dispatcher/);
  const gone = makeState(j, sends); gone.agents[0].id = 'agent-2';
  const s = await quiet(() => sweepStrandedRefunds(gone));
  assert.match(s.text, new RegExp(`${KEY_A}: its refund 1{64} is NOT reported to J41 — sovagent agent-1 is no longer in this dispatcher`));
  const listed = await quiet(() => refundsList(gone, {}));
  assert.match(listed.text, /NOT being reported: sovagent agent-1 is no longer in this dispatcher/);
  assert.doesNotMatch((await quiet(() => refundsList(state, {}))).text, /NOT being reported/);
  assert.equal(reports()[KEY_A].txid, TX('1'), 'the record is kept');
});

test('W37 (M-1): a sent refund J41 refused for good can be replaced by one paid by hand; the refused one is kept on the entry', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  j.reportAnswer = (body) => (body.txid === TX('1') ? j41Error(400, 'INSUFFICIENT_REFUND', 'short') : null);
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  assert.equal(reports()[KEY_A].refusedCode, 'INSUFFICIENT_REFUND');
  const done = await quiet(() => refundsReport(state, KEY_A, TX('e')));
  assert.match(done.text, /J41 does not count 1{64} for .* \(INSUFFICIENT_REFUND\); reporting e{64} in its place/);
  assert.equal(done.out.recorded, true);
  assert.equal(j.legs.get(LEG_A.legId).refundTxid, TX('e'));
  assert.equal(ledger()[KEY_A].replacedRefundTxid, TX('1'));
  assert.deepEqual(reports(), {});
  assert.equal(sends.length, 1);
});

test('W38: `refunds report` works with nothing left but the id; a waiting hand report J41 then refuses for good is marked refused and not re-reported', async () => {
  // The ledger entry and the report record are gone (a drained entry, a lost file): the id carries the leg.
  reset();
  let j = fakeJ41([LEG_A]); let sends = []; let state = makeState(j, sends);
  fs.writeFileSync(REFUNDED, JSON.stringify([KEY_A]));
  const bare = await quiet(() => refundsReport(state, KEY_A, TX('c')));
  assert.equal(bare.out.recorded, true);
  assert.equal(j.legs.get(LEG_A.legId).refundTxid, TX('c'));

  reset();
  j = fakeJ41([LEG_A]); sends = []; state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  j.reportAnswer = j41Error(400, 'REFUND_UNCONFIRMED');
  await quiet(() => refundsReport(state, KEY_A, TX('d')));
  assert.equal(reports()[KEY_A].refusedAt, undefined);
  j.reportAnswer = j41Error(400, 'INSUFFICIENT_REFUND', 'short');
  const no = await quiet(() => refundsReport(state, KEY_A, TX('d')));
  assert.equal(no.out.recorded, false);
  assert.equal(reports()[KEY_A].refusedCode, 'INSUFFICIENT_REFUND');
  const before = j.calls.filter((c) => c.path.endsWith('/refund-txid')).length;
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(j.calls.filter((c) => c.path.endsWith('/refund-txid')).length, before, 'a refused report is not sent in a loop');
  assert.match((await quiet(() => refundsList(state, {}))).text, /J41 REFUSED it \(INSUFFICIENT_REFUND/);
  assert.equal(sends.length, 0);
});

// ── Hire legs (a hire cancelled before it was accepted) ─────────────────────

const LEG_H = { legId: 'hire:job-hhhh', kind: 'hire', jobId: 'job-hhhh', payAddress: PAYER_R, amount: 4 };
const KEY_H = 'stranded:hire:job-hhhh';

test('W39: a hire leg is filed, approved for exactly its amount, reported, and the buyer is told about the cancelled hire', async () => {
  reset();
  const j = fakeJ41([LEG_H]); j.jobs = { 'job-hhhh': { id: 'job-hhhh', status: 'cancelled' } }; const sends = []; const state = makeState(j, sends);
  const swept = await quiet(() => sweepStrandedRefunds(state));
  assert.doesNotMatch(swept.text, /unreadable stranded leg/);
  const l = ledger();
  assert.deepEqual(Object.keys(l), [KEY_H]);
  assert.equal(l[KEY_H].status, 'pending_approval');
  assert.equal(l[KEY_H].legKind, 'hire');
  assert.equal(l[KEY_H].refundAmountSats, 400000000);
  assert.match(l[KEY_H].reason, /hire cancelled before it was accepted: the buyer had paid 4 \w+ for job job-hhhh/);
  assert.equal(sends.length, 0);
  assert.deepEqual(state.events.map((e) => [e.t, e.d.jobId, e.d.amount]), [['refund.pending_approval', KEY_H, 4]]);

  const listed = await quiet(() => refundsList());
  assert.match(listed.text, /hire cancelled before it was accepted/);
  assert.doesNotMatch(listed.text, /top-up/);

  const { out } = await quiet(() => refundsApprove(state, KEY_H, { yes: true }));
  assert.deepEqual(sends, [{ addr: PAYER_R, amt: 4 }]);
  assert.equal(out.status, 'refunded');
  assert.equal(ledger()[KEY_H].status, 'refunded');
  assert.equal(j.legs.get(LEG_H.legId).status, 'refunded');
  assert.equal(j.legs.get(LEG_H.legId).refundTxid, TX('1'));
  assert.deepEqual(j.chat, [{ jobId: 'job-hhhh', text: `Refund of your payment for the hire you cancelled: 4 ${NATIVE_COIN}. TX: ${TX('1')}` }]);
  _resetDispatcherRateLimit(false);
  await quiet(() => refundsApprove(state, KEY_H, { yes: true }));
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(sends.length, 1, 'one hire leg, one refund');
});

test('W39b: an order that was paid twice: each payment is filed, approved and returned once, and a restart files nothing again', async () => {
  reset();
  const again = (c, amount) => ({ legId: `hire:job-hhhh:again:${TX(c)}`, kind: 'hire', jobId: 'job-hhhh', payAddress: PAYER_R, amount, txid: TX(c) });
  const legs = [LEG_H, again('b', 4), again('c', 1.5)];
  const keys = legs.map((l) => `stranded:${l.legId}`);
  const j = fakeJ41(legs); const sends = [];
  j.jobs = { 'job-hhhh': { id: 'job-hhhh', status: 'cancelled', sale: { stage: 'declined', sealedAt: null } } };
  const state = makeState(j, sends);
  const swept = await quiet(() => sweepStrandedRefunds(state));
  assert.doesNotMatch(swept.text, /unreadable stranded leg/);
  assert.deepEqual(Object.keys(ledger()).sort(), [...keys].sort());
  assert.match(ledger()[keys[0]].reason, /order that you declined/);
  assert.match(ledger()[keys[1]].reason, /^Paid twice by the buyer, by mistake\. Send it back: 4 /);
  assert.deepEqual([sends.length, j.asked], [0, ['job-hhhh']], 'only the first payment needs to know who ended it');
  await quiet(() => sweepStrandedRefunds(makeState(j, sends))); // a new program over the same files
  assert.equal(Object.keys(ledger()).length, 3);
  for (const key of keys) {
    _resetDispatcherRateLimit(false);
    assert.equal((await quiet(() => refundsApprove(state, key, { yes: true }))).out.status, 'refunded', key);
  }
  for (const key of keys) {
    _resetDispatcherRateLimit(false);
    await quiet(() => refundsApprove(state, key, { yes: true }));
  }
  assert.deepEqual(sends, [4, 4, 1.5].map((amt) => ({ addr: PAYER_R, amt })), 'three payments, three refunds');
  assert.deepEqual(legs.map((l) => j.legs.get(l.legId).refundTxid), [TX('1'), TX('2'), TX('3')]);
  assert.match(j.chat[0].text, /the order that the seller declined/);
  assert.match(j.chat[1].text, /Refund of what you had paid twice: 4 /);
  // Paid by hand: recorded by its id alone.
  reset();
  const other = fakeJ41([legs[1]]);
  const yes = await quiet(() => refundsReport(makeState(other, sends), keys[1], TX('d')));
  assert.deepEqual([yes.out.recorded, other.legs.get(legs[1].legId).refundTxid], [true, TX('d')]);
});

const SECOND = { legId: `hire:job-hhhh:again:${TX('b')}`, kind: 'hire', why: 'paid_twice', jobId: 'job-hhhh', payAddress: PAYER_R, amount: 4, txid: TX('b') };
const KEY_2 = `stranded:${SECOND.legId}`;

test('W39g: a payment that came twice goes to the buyer\'s VerusID where its key isn\'t the buyer\'s any more, and a send that was cut off isn\'t made anew', async () => {
  reset();
  const j = fakeJ41([SECOND]); const sends = [];
  const cut = Object.assign(new Error('socket hang up'), { broadcastAmbiguous: true });
  const state = makeState(j, sends, async (addr, amt) => { sends.push({ addr, amt }); throw cut; });
  state.chainSource = nodeOf({ own: SELF_I, addresses: ['RAnotherKeyOfTheBuyer'] });
  await quiet(() => sweepStrandedRefunds(state));
  await quiet(() => refundsApprove(state, KEY_2, { yes: true }));
  assert.deepEqual([sends, Boolean(readRefundInflight(KEY_2))], [[{ addr: BUYER_I, amt: 4 }], true], 'claimed, and cut off in the send');
  const next = makeState(j, sends); // a new program over the same files
  next.chainSource = state.chainSource;
  for (const go of [() => refundsApprove(next, KEY_2, { yes: true }), () => refundsApproveAll(next, { yes: true }), () => sweepStrandedRefunds(next), () => drainPendingRefunds(next, {})]) {
    _resetDispatcherRateLimit(false);
    await quiet(go);
  }
  assert.deepEqual([sends.length, ledger()[KEY_2].status === 'refunded'], [1, false], 'nobody can say whether it arrived, so it isn\'t sent a second time');
});

/** A hire whose own refund the seller has promised, and which the buyer paid twice: two refunds of the same amount to the same buyer. */
function twoRefunds() {
  reset();
  fs.rmSync(path.join(dispDir, 'spend-ledger.jsonl'), { force: true }); // the made-up transactions of the tests before have the same ids
  const job = { id: 'job-hhhh', status: 'disputed', amount: 4, currency: NATIVE_COIN, buyerVerusId: BUYER_I, sellerVerusId: SELF_I, delivery: { hash: 'x' }, payment: { verified: true, txid: TX('a') } };
  const j = fakeJ41([{ ...SECOND, payAddress: BUYER_I }]); const sends = []; const state = makeState(j, sends);
  const { request } = j.client;
  const told = [];
  Object.assign(j.client, {
    request: async (method, p, body) => (p.startsWith('/v1/me/jobs') ? { data: [job] } : request(method, p, body)),
    getJob: async () => job, getDispute: async () => ({ id: 'd1', action: 'refund', refund_percent: 100, raised_by: BUYER_I }), submitRefundTxid: async (...a) => { told.push(a); return { data: {} }; },
  });
  return { job, j, sends, state, told, file: () => quiet(async () => { await sweepDisputesForRefund(state); await sweepStrandedRefunds(state); }) };
}

test('W39h: the refund of the hire and that of its second payment: each is sent once, and the second waits while the first isn\'t in a block yet', async () => {
  const legs = ['refund:job-hhhh', `srefund:${SECOND.legId}`];
  for (const [first, second] of [['job-hhhh', KEY_2], [KEY_2, 'job-hhhh']]) {
    const w = twoRefunds();
    await w.file();
    assert.deepEqual(Object.keys(ledger()).sort(), ['job-hhhh', KEY_2].sort());
    await quiet(() => refundsApprove(w.state, first, { yes: true }));
    assert.deepEqual([w.sends.length, ledger()[second].status], [1, 'pending_approval'], first);
    // Until it has noted for which of the two it was, Junction41 sees a payment that could be either.
    w.job.paymentAmbiguities = [{ txid: TX('1'), legs, reason: 'ambiguous' }];
    w.j.legs.get(SECOND.legId).paymentAmbiguities = w.job.paymentAmbiguities;
    await assert.rejects(quiet(() => refundsReport(w.state, second, TX('1'))), new RegExp(`sent ${TX('1')} for ${first}`), 'one transaction isn\'t both refunds');
    _resetDispatcherRateLimit(false);
    await quiet(() => refundsApprove(w.state, second, { yes: true }));
    assert.deepEqual([w.sends.length, ledger()[second].held.txids], [1, [TX('1')]], 'it waits');
    w.job.paymentAmbiguities = w.j.legs.get(SECOND.legId).paymentAmbiguities = []; // the first is in a block, and noted
    const { text } = await quiet(() => refundsApprove(w.state, second, { yes: true }));
    assert.deepEqual([w.sends, ledger()[second].status], [[{ addr: BUYER_I, amt: 4 }, { addr: BUYER_I, amt: 4 }], 'refunded'], text);
    assert.deepEqual([w.told.at(-1), w.j.legs.get(SECOND.legId).refundTxid].map(String), [['job-hhhh', TX(first === KEY_2 ? '2' : '1')], TX(first === KEY_2 ? '1' : '2')].map(String));
  }
  // The refund of the hire itself is listed under its leg later: what was sent for it by the hire's number is that one.
  const late = twoRefunds();
  await late.file();
  await quiet(() => refundsApprove(late.state, 'job-hhhh', { yes: true }));
  late.j.legs.set(LEG_H.legId, { ...late.j.legs.get(SECOND.legId), ...LEG_H, payAddress: BUYER_I, why: null, claimId: null, paymentsSeen: [{ txid: TX('1') }] });
  await quiet(() => sweepStrandedRefunds(late.state));
  await quiet(() => refundsApprove(late.state, KEY_H, { yes: true }));
  assert.deepEqual([late.sends.length, ledger()[KEY_H].status, ledger()[KEY_H].refundTxid, ledger()[KEY_H].sentAs], [1, 'refunded', TX('1'), 'job-hhhh']);
  // One that this program didn't send may be either of them, so it holds both.
  const w = twoRefunds();
  w.job.paymentAmbiguities = [{ txid: TX('e'), legs, reason: 'ambiguous' }];
  w.j.legs.get(SECOND.legId).paymentAmbiguities = w.job.paymentAmbiguities;
  await w.file();
  for (const key of ['job-hhhh', KEY_2]) await quiet(() => refundsApprove(w.state, key, { yes: true }));
  assert.deepEqual([w.sends, ledger()['job-hhhh'].held.txids, ledger()[KEY_2].held.txids], [[], [TX('e')], [TX('e')]]);
});

/** The notes of payments as a process that has just started has them (job-payment-notes.js). */
function freshNotes() {
  const at = require.resolve('../src/job-payment-notes.js');
  const was = require.cache[at];
  delete require.cache[at];
  try { return require(at); } finally { require.cache[at] = was; }
}
/** Every order of these. */
const ordersOf = (list) => (list.length < 2 ? [list] : list.flatMap((x, i) => ordersOf([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest])));

test('W39i: six paid hires at one price and one payment more: whichever hire is read first, and whatever an older version noted, the refund goes once', async () => {
  const IDS = [1, 2, 3, 4, 5, 6].map((n) => `job-six${n}`);
  const notes = path.join(dispDir, 'job-payments');
  const leg = { ...SECOND, legId: `hire:${IDS[1]}:again:${TX('b')}`, jobId: IDS[1], payAddress: BUYER_I };
  const unplaced = [{ txid: TX('b'), legs: IDS.map((id) => `hire:${id}`), reason: 'extra' }];
  const jobs = Object.fromEntries(IDS.map((id, i) => [id, { id, status: 'completed', amount: 4, currency: NATIVE_COIN, buyerVerusId: BUYER_I, sellerVerusId: SELF_I, payment: { verified: true, txid: TX(String(i + 3)) }, paymentAmbiguities: unplaced }]));
  const refundOnce = async (said) => {
    fs.rmSync(path.join(dispDir, 'spend-ledger.jsonl'), { force: true });
    reset();
    const j = fakeJ41([leg]); const sends = []; const state = makeState(j, sends);
    j.jobs = jobs;
    await quiet(() => sweepStrandedRefunds(state));
    const key = `stranded:${leg.legId}`;
    assert.deepEqual([ledger()[key]?.status, ledger()[key]?.held ?? null], ['pending_approval', null], said);
    const { text } = await quiet(() => refundsApprove(state, key, { yes: true }));
    _resetDispatcherRateLimit(false);
    await quiet(() => refundsApprove(state, key, { yes: true }).catch(() => {}));
    await quiet(() => sweepStrandedRefunds(state));
    assert.deepEqual([sends, j.legs.get(leg.legId).refundTxid], [[{ addr: BUYER_I, amt: 4 }], TX('1')], `${said}: ${text}`);
  };
  try {
    const written = new Map(); // what the notes say, and one order of reading that says it
    for (const order of ordersOf(IDS)) {
      fs.rmSync(notes, { recursive: true, force: true });
      const client = { getJob: async (id) => jobs[id] };
      freshNotes().noteJobPaymentsOf(client);
      for (const id of order) await client.getJob(id);
      const is = fs.readdirSync(notes).flatMap((f) => fs.readFileSync(path.join(notes, f), 'utf8').split('\n').filter(Boolean)).sort().join('\n');
      if (!written.has(is)) { written.set(is, order); await refundOnce(`read as ${order}`); }
    }
    for (const id of IDS) { // what an older version wrote: for one that it fits, or that it was seen for before it was in a block
      fs.rmSync(notes, { recursive: true, force: true });
      fs.mkdirSync(notes);
      fs.writeFileSync(path.join(notes, '2026-11.txt'), `\n${TX('b')} ${id}`);
      jobs[id].paymentsSeen = [{ txid: TX('b'), leg: `hire:${id}`, side: 'labour', confirmations: 7, required: 1 }];
      await refundOnce(`noted for ${id}`);
    }
    // Another hire has it on record as its own payment: then it doesn't go back, by whatever name.
    jobs[IDS[4]].payment.txid = TX('b');
    fs.writeFileSync(path.join(notes, '2026-11.txt'), `\n${TX('b')} ${IDS[4]}`);
    reset();
    const j = fakeJ41([leg]); const sends = []; const state = makeState(j, sends);
    j.jobs = jobs;
    await quiet(() => sweepStrandedRefunds(state));
    await quiet(() => refundsApprove(state, `stranded:${leg.legId}`, { yes: true }));
    assert.deepEqual([sends, ledger()[`stranded:${leg.legId}`].held.reason], [[], `the payment ${TX('b')} stands at two jobs, ${IDS[4]} and ${IDS[1]}, and it can only be for one of them`]);
  } finally { fs.rmSync(notes, { recursive: true, force: true }); }
});

test('W39d: a sale that was paid twice and that its buyer complained about: nobody\'s address is allowed before the owner approves, and then each goes out', async () => {
  reset();
  const BUYER_R = 'ROTHERPAYER0000000000000000000000000';
  const job = {
    id: 'job-hhhh', status: 'disputed', amount: 4, currency: NATIVE_COIN, buyerVerusId: BUYER_I, sellerVerusId: SELF_I, delivery: { hash: 'x' }, payment: { verified: true, txid: TX('a') },
    sale: { stage: 'released', sealedAt: '2026-12-16T00:00:00.000Z' },
  };
  const second = { legId: `hire:job-hhhh:again:${TX('b')}`, kind: 'hire', jobId: 'job-hhhh', payAddress: BUYER_R, amount: 4, txid: TX('b') };
  const j = fakeJ41([second]); const sends = []; const state = makeState(j, sends);
  state.chainSource = nodeOf({ own: SELF_I, addresses: [BUYER_R] });
  const { request } = j.client;
  Object.assign(j.client, {
    request: async (method, p, body) => (p.startsWith('/v1/me/jobs') ? { data: [job] } : request(method, p, body)),
    getJob: async () => job, getDispute: async () => ({ id: 'd1', action: 'refund', refund_percent: 50, raised_by: BUYER_I }), submitRefundTxid: async () => ({ data: {} }),
  });
  const allowed = () => { const list = JSON.parse(fs.readFileSync(ALLOWLIST, 'utf8')); return [list.permanent.map((e) => e.address), list.operator, list.active_jobs]; };
  await quiet(async () => { await sweepDisputesForRefund(state); await sweepStrandedRefunds(state); await drainPendingRefunds(state, {}); });
  const key = `stranded:${second.legId}`;
  assert.deepEqual(Object.entries(ledger()).map(([k, e]) => [k, e.status, e.buyerAddress]).sort(), [['job-hhhh', 'pending_approval', BUYER_I], [key, 'pending_approval', BUYER_R]].sort());
  assert.deepEqual([sends, allowed()], [[], [[], [], []]]);
  await quiet(() => refundsApprove(state, key, { yes: true }));
  assert.deepEqual([sends, allowed()], [[{ addr: BUYER_R, amt: 4 }], [[BUYER_R], [], []]]);
  _resetDispatcherRateLimit(false);
  await quiet(() => refundsApprove(state, 'job-hhhh', { yes: true }));
  assert.deepEqual([sends, allowed()], [[{ addr: BUYER_R, amt: 4 }, { addr: BUYER_I, amt: 2 }], [[BUYER_R, BUYER_I], [], []]]);
  assert.equal(j.legs.get(second.legId).refundTxid, TX('1'));
});

test('W39e: many hires ended at once: who ended each is asked for a few at a time, and they are filed in Junction41\'s order', async () => {
  reset();
  const ids = Array.from({ length: 30 }, (_, i) => `job-${String(i).padStart(2, '0')}`);
  const j = fakeJ41(ids.map((id) => ({ legId: `hire:${id}`, kind: 'hire', jobId: id, payAddress: PAYER_R, amount: 1 })));
  let [now, most] = [0, 0];
  j.client.getJob = async (id) => {
    now += 1;
    most = Math.max(most, now);
    await new Promise((resolve) => { setTimeout(resolve, id === 'job-00' ? 30 : 5); }); // the first one's answer comes last
    now -= 1;
    if (id === 'job-07') throw new Error('fetch failed');
    return { id, status: 'cancelled', sale: { stage: id === 'job-19' ? 'declined' : 'closed', sealedAt: null } };
  };
  await quiet(() => sweepStrandedRefunds(makeState(j, [])));
  assert.ok(most > 1 && most <= 8, `${most} at once`);
  const l = ledger();
  assert.deepEqual(Object.keys(l), ids.map((id) => `stranded:hire:${id}`));
  assert.deepEqual(ids.filter((id) => /order that you declined/.test(l[`stranded:hire:${id}`].reason)), ['job-19']);
  assert.deepEqual(ids.filter((id) => /hire that ended before it began/.test(l[`stranded:hire:${id}`].reason)), ['job-07']);
});

test('W39f: a paid order that was declined by itself: the owner reads why before they approve it, and it goes out as every other', async () => {
  for (const [job, why] of [[{ status: 'cancelled', declined: { reason: 'invite_only' } }, /order of somebody whom you hadn't picked, so it was declined: the buyer had paid 4 /], [undefined, /order that you declined: the buyer had paid 4 /]]) {
    reset();
    const j = fakeJ41([{ ...LEG_H, why: 'declined' }]); j.jobs = job ? { 'job-hhhh': job } : {}; const sends = []; const state = makeState(j, sends);
    await quiet(() => sweepStrandedRefunds(state));
    assert.deepEqual([ledger()[KEY_H].status, sends], ['pending_approval', []]);
    assert.match(ledger()[KEY_H].reason, why);
    _resetDispatcherRateLimit(false);
    await quiet(() => refundsApprove(state, KEY_H, { yes: true }));
    assert.deepEqual([ledger()[KEY_H].status, sends], ['refunded', [{ addr: PAYER_R, amt: 4 }]]);
    assert.match(j.chat[0].text, /^Refund of your payment for the order that the seller declined: 4 /);
  }
});

test('W39c: Junction41 doesn\'t say who ended the hire: it is filed all the same, and nobody is named', async () => {
  reset();
  const j = fakeJ41([LEG_H]); j.jobs = {};
  await quiet(() => sweepStrandedRefunds(makeState(j, [])));
  assert.equal(ledger()[KEY_H].status, 'pending_approval');
  assert.match(ledger()[KEY_H].reason, /hire that ended before it began/);
});

test('W40: `refunds report stranded:hire:<jobId>` records a hire refund paid by hand; no money is sent', async () => {
  reset();
  const j = fakeJ41([{ ...LEG_H, payAddress: null }]); j.jobs = { 'job-hhhh': { status: 'cancelled' } }; const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(ledger()[KEY_H].status, 'needs_review');
  assert.match(ledger()[KEY_H].reason, /hire cancelled before it was accepted on job job-hhhh/);
  const yes = await quiet(() => refundsReport(state, KEY_H, TX('c')));
  assert.equal(yes.out.recorded, true);
  assert.equal(ledger()[KEY_H].status, 'refunded');
  assert.equal(j.legs.get(LEG_H.legId).refundTxid, TX('c'));
  assert.equal(sends.length, 0);
});

test('W41: `refunds report` takes a hire id with nothing left but the id', async () => {
  reset();
  const j = fakeJ41([LEG_H]); const sends = []; const state = makeState(j, sends);
  const yes = await quiet(() => refundsReport(state, KEY_H, TX('d')));
  assert.equal(yes.out.recorded, true);
  assert.equal(j.legs.get(LEG_H.legId).refundTxid, TX('d'));
  assert.equal(sends.length, 0);
});

const CONTRACT_ID = '0b9d3c1e-1111-4222-8333-444455556666';
const LEG_C = { legId: `contract:${CONTRACT_ID}`, kind: 'contract', jobId: null, contractId: CONTRACT_ID, payAddress: BUYER_I, amount: 2.5 };
const LEG_CL = { legId: `contract:${CONTRACT_ID}:late:${'ab'.repeat(32)}`, kind: 'contract', jobId: null, contractId: CONTRACT_ID, payAddress: BUYER_I, amount: 0.75 };
const KEY_C = `stranded:${LEG_C.legId}`;
const KEY_CL = `stranded:${LEG_CL.legId}`;

test('W41 (1C Task 8, I14): a contract leg is claimed, paid to the buyer\'s i-address, reported once across a restart, and announced on the bus', async () => {
  reset();
  const noNode = () => ({ describe: () => ({ state: 'not_configured' }) });
  const j = fakeJ41([LEG_C, LEG_CL]); const sends = []; const state = makeState(j, sends);
  state.chainSource = noNode(); // no node to ask: what one holds is in test/contract-refund-hold.test.js
  await quiet(() => sweepStrandedRefunds(state));
  const l = ledger();
  assert.deepEqual(Object.keys(l).sort(), [KEY_C, KEY_CL].sort());
  assert.equal(l[KEY_C].status, 'pending_approval');
  assert.equal(l[KEY_C].legKind, 'contract');
  assert.equal(l[KEY_C].strandedJobId, null);
  assert.equal(l[KEY_C].strandedContractId, CONTRACT_ID);
  assert.equal(l[KEY_C].buyerAddress, BUYER_I);
  assert.match(l[KEY_C].reason, /access contract/);
  assert.match(l[KEY_CL].reason, /after the contract closed/);
  assert.deepEqual(j.calls.filter((c) => c.path === '/v1/me/stranded-refunds/claim').map((c) => c.body.legId).sort(), [LEG_C.legId, LEG_CL.legId].sort());

  const restarted = makeState(j, sends); // a restart: a new process over the same files
  restarted.chainSource = noNode();
  await quiet(() => sweepStrandedRefunds(restarted));
  assert.deepEqual(Object.keys(ledger()).sort(), [KEY_C, KEY_CL].sort(), 'nothing filed twice');

  const { out } = await quiet(() => refundsApprove(restarted, KEY_C, { yes: true }));
  assert.equal(out.status, 'refunded');
  assert.deepEqual(sends, [{ addr: BUYER_I, amt: 2.5 }]);
  assert.equal(j.legs.get(LEG_C.legId).refundTxid, TX('1'));
  assert.deepEqual(j.chat, [], 'a contract has no job chat');
  assert.deepEqual(restarted.events.filter((e) => e.t === 'contract.refund_sent').map((e) => e.d),
    [{ contractId: CONTRACT_ID, legId: LEG_C.legId, amount: 2.5, currency: NATIVE_COIN, txid: TX('1'), agentId: 'agent-1' }]);

  _resetDispatcherRateLimit(false);
  const again = makeState(j, sends);
  again.chainSource = noNode();
  await quiet(() => refundsApprove(again, KEY_C, { yes: true }));
  await quiet(() => sweepStrandedRefunds(again));
  assert.equal(sends.length, 1, 'one contract leg, one refund');
  assert.equal(j.calls.filter((c) => c.path === '/v1/me/stranded-refunds/refund-txid' && c.body.legId === LEG_C.legId).length, 1, 'reported once');
});

// ── What Junction41 saw on the chain may be the refund already: the owner of a hosted sovagent may have paid it with a phone ──

const { collect } = require('../src/lists/refunds');
const [SEEN, OTHER] = [TX('e'), TX('d')];
const unclear = (txid) => ({ paymentAmbiguities: [{ txid, legs: [`srefund:${LEG_A.legId}`, 'refund:job-x'] }] });
const onItsWay = (txid) => ({ paymentsSeen: [{ txid, leg: `srefund:${LEG_A.legId}`, side: 'labour', confirmations: 0, required: 1 }] });
const item = () => collect({ dir: dispDir }).items.find((i) => i.key === KEY_A);

test('W42: with a payment that may be this refund it is held when it is filed, and no flag sends it', async () => {
  for (const said of [unclear(SEEN), onItsWay(SEEN)]) {
    reset();
    const j = fakeJ41([{ ...LEG_A, ...said }]); const sends = []; const state = makeState(j, sends);
    await quiet(() => sweepStrandedRefunds(state));
    assert.deepEqual([ledger()[KEY_A].held.txids, ledger()[KEY_A].status, state.events.map((e) => e.t)], [[SEEN], 'pending_approval', ['refund.held']]);
    assert.deepEqual([item().state, item().isYours, item().do, item().or], ['maybe_paid', true, `j41-dispatcher refunds report ${KEY_A} ${SEEN}`, `j41-dispatcher refunds approve ${KEY_A}`]);
    assert.ok(item().text.includes(SEEN));
    for (const opts of [{ yes: true }, { yes: true, payUnconfirmed: true }, { payUnconfirmed: true, confirmFn: async () => true }, { yes: true, confirmNotThese: async () => true }, { confirmFn: async () => true, confirmNotThese: async () => false }]) {
      const { text } = await quiet(() => refundsApprove(state, KEY_A, opts));
      assert.match(text, new RegExp(`refunds report ${KEY_A.replaceAll('.', '\\.')} ${SEEN}`));
      assert.equal(ledger()[KEY_A].status, 'pending_approval', JSON.stringify(opts));
    }
    await quiet(() => refundsApproveAll(state, { yes: true }));
    assert.deepEqual([sends, ledger()[KEY_A].status], [[], 'pending_approval']);
    const { text } = await quiet(() => refundsList(state));
    assert.match(text, new RegExp(`HELD.*${SEEN}`));
    // Named, it is recorded, and nothing leaves.
    await quiet(() => refundsReport(state, KEY_A, SEEN));
    assert.deepEqual([j.legs.get(LEG_A.legId).refundTxid, sends, item()], [SEEN, [], undefined]);
  }
});

test('W43: somebody who looked at it says that it isn\'t this refund: that stands for this payment, and the next one holds it again', async () => {
  reset();
  const j = fakeJ41([{ ...LEG_A, ...unclear(SEEN) }]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  const asked = [];
  const both = { confirmNotThese: async (held) => { asked.push(held.txids); return true; } };
  await quiet(() => refundsApprove(state, KEY_A, { ...both, confirmFn: async () => false }));
  assert.deepEqual([asked, sends], [[[SEEN]], []], 'the refund itself wants a yes of its own');
  // Another one comes between the word and the look after it.
  await quiet(() => refundsApprove(state, KEY_A, { confirmFn: async () => true, confirmNotThese: async () => { Object.assign(j.legs.get(LEG_A.legId), onItsWay(OTHER)); return true; } }));
  assert.deepEqual([sends, ledger()[KEY_A].held.txids], [[], [OTHER]]);
  await quiet(() => refundsApprove(state, KEY_A, { ...both, confirmFn: async () => true }));
  assert.deepEqual([asked.at(-1), sends.map((s) => s.amt)], [[OTHER, SEEN], [2.5]]);
});

test('W44: one that was approved and still waits here isn\'t sent once Junction41 has seen it, and the word of the owner stays with the refund', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  const put = (more) => { const l = ledger(); Object.assign(l[KEY_A], more); fs.writeFileSync(LEDGER, JSON.stringify(l)); };
  fs.writeFileSync(ALLOWLIST, JSON.stringify({ permanent: [], operator: [{ address: PAYER_R }], active_jobs: [] }));
  put({ status: 'approved', payUnconfirmed: { at: 'x', reason: 'y' } });
  Object.assign(j.legs.get(LEG_A.legId), unclear(SEEN));
  await quiet(() => drainPendingRefunds(state));
  assert.deepEqual([sends, ledger()[KEY_A].held.txids], [[], [SEEN]]);
  const asks = j.calls.length;
  await quiet(() => drainPendingRefunds(state));
  assert.equal(j.calls.length, asks, 'and not asked about with every round');
  put({ notThese: [SEEN], held: undefined });
  const { text } = await quiet(() => drainPendingRefunds(state));
  assert.equal(sends.length, 1, text);
});

test('W44b: a contract\'s refund too, at --pay-unconfirmed as well', async () => {
  reset();
  const j = fakeJ41([{ ...LEG_A, ...LEG_C, ...onItsWay(SEEN) }]); const sends = []; const state = makeState(j, sends);
  const key = `stranded:${LEG_C.legId}`;
  await quiet(() => sweepStrandedRefunds(state));
  assert.deepEqual(ledger()[key]?.held?.txids, [SEEN]);
  await quiet(() => refundsApprove(state, key, { yes: true, payUnconfirmed: true }));
  assert.deepEqual([sends, ledger()[key].held.txids], [[], [SEEN]]);
  // Said before Junction41 saw it.
  const l = ledger();
  Object.assign(l[key], { status: 'approved', payUnconfirmed: { at: 'x', reason: 'y' } });
  delete l[key].held;
  fs.writeFileSync(LEDGER, JSON.stringify(l));
  fs.writeFileSync(ALLOWLIST, JSON.stringify({ permanent: [], operator: [{ address: BUYER_I }], active_jobs: [] }));
  await quiet(() => drainPendingRefunds(state));
  assert.deepEqual([sends, ledger()[key].held.txids], [[], [SEEN]]);
});

test('W45: seen after it was filed, the list says so with the next round; paid and noted by Junction41, it is off the list', async () => {
  reset();
  const j = fakeJ41([LEG_A, { ...LEG_A, legId: 'ext:bbbb', jobId: 'job-b' }, { ...LEG_A, legId: 'ext:cccc', jobId: 'job-c' }]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(item().state, 'pending_approval');
  Object.assign(j.legs.get(LEG_A.legId), onItsWay(SEEN));
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(item().state, 'maybe_paid');
  j.down = true; // a round that reads nothing takes nothing off
  await quiet(() => sweepStrandedRefunds(state));
  assert.equal(item().state, 'maybe_paid');
  j.down = false;
  Object.assign(j.legs.get(LEG_A.legId), { status: 'refunded', refundTxid: SEEN });
  Object.assign(j.legs.get('ext:bbbb'), { status: 'refunded', refundTxid: OTHER }); // confirmed before it was ever seen here
  j.legs.delete('ext:cccc'); // gone from the list without a word that it was paid: it stays
  await quiet(() => sweepStrandedRefunds(state));
  assert.deepEqual([collect({ dir: dispDir }).items.map((i) => [i.key, i.state]), sends], [[['stranded:ext:cccc', 'pending_approval']], []]);
  assert.match(ledger()[KEY_A].rejectedReason, /already records/);
});
