'use strict';
// Stranded payments → the manual approval queue, through the real cli.js functions.
// J41 is a fake behind client.request; the wallet is a stub (no money moves).
//
//   one stranded leg → at most one refund record, ever (re-poll, restart, two dispatchers);
//   nothing is sent by the sweep; only `refunds approve` sends, exactly the leg's amount,
//   to the leg's pay address, after J41 confirms the leg is still owed by this dispatcher;
//   the txid is reported to J41 until J41 records it.
const test = require('node:test');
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
  sweepStrandedRefunds, refundsList, refundsApprove, refundsApproveAll, refundsReject, refundsReport, drainPendingRefunds,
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
    calls: [], chat: [], down: false, reportAnswer: null, pageSizes: [],
    staleList: false,
    view(l) { return { legId: l.legId, kind: l.kind, jobId: l.jobId, buyerVerusId: l.buyerVerusId, payAddress: l.payAddress, amount: l.amount, currency: l.currency, txid: l.txid, createdAt: l.createdAt, claimId: l.claimId }; },
    client: {
      request: async (method, p, body) => {
        j.calls.push({ method, path: p, body });
        if (j.down) throw new Error('fetch failed');
        const url = new URL(p, 'http://j41');
        if (method === 'GET' && url.pathname === '/v1/me/stranded-refunds') {
          const after = url.searchParams.get('after') || '';
          const limit = Number(url.searchParams.get('limit'));
          j.pageSizes.push(limit);
          const owed = [...j.legs.values()].filter((l) => l.status === 'owed' && l.legId > after).sort((a, b) => (a.legId < b.legId ? -1 : 1));
          const page = owed.slice(0, limit);
          return { data: page.map((l) => ({ ...j.view(l), ...(j.staleList ? { claimId: null } : {}) })), meta: { nextCursor: owed.length > limit ? page[page.length - 1].legId : null } };
        }
        if (method === 'POST' && url.pathname === '/v1/me/stranded-refunds/claim') {
          const l = j.legs.get(body.legId);
          if (!l) throw j41Error(404, 'NOT_FOUND');
          if (l.status === 'refunded') throw j41Error(409, 'ALREADY_REFUNDED');
          if (l.claimId && l.claimId !== body.claimId) throw j41Error(409, 'CLAIMED_ELSEWHERE');
          l.claimId = body.claimId;
          return { data: j.view(l) };
        }
        if (method === 'POST' && url.pathname === '/v1/me/stranded-refunds/refund-txid') {
          if (j.reportAnswer) throw j.reportAnswer;
          const l = j.legs.get(body.legId);
          if (!l) throw j41Error(404, 'NOT_FOUND');
          if (l.status === 'refunded' && l.refundTxid !== body.txid) throw j41Error(409, 'ALREADY_REFUNDED');
          l.status = 'refunded'; l.refundTxid = body.txid;
          return { data: { legId: l.legId, refunded: true, refundTxid: body.txid } };
        }
        throw j41Error(404, 'NO_ROUTE');
      },
      sendChatMessage: async (jobId, text) => { j.chat.push({ jobId, text }); },
      submitRefundTxid: async () => { throw new Error('the dispute route must not be used for a stranded payment'); },
      getJob: async () => { throw new Error('getJob must not be needed'); },
      getDispute: async () => { throw new Error('getDispute must not be needed'); },
      resolveNames: async () => ({}),
    },
  };
  return j;
}

function makeState(j41, sends, sendImpl) {
  const events = [];
  return {
    events,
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
  assert.equal(j.calls.filter((c) => c.method === 'GET').length, 3);
  assert.ok(j.pageSizes.every((n) => n === 50));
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
  assert.equal(reports()[KEY_A].refusedCode, 'INSUFFICIENT_REFUND');
  const before = j.calls.filter((c) => c.path.endsWith('/refund-txid')).length;
  _resetDispatcherRateLimit(false);
  await quiet(() => sweepStrandedRefunds(makeState(j, sends)));
  assert.equal(j.calls.filter((c) => c.path.endsWith('/refund-txid')).length, before);
  assert.equal(sends.length, 1);
  const listed = await quiet(() => refundsList(state, {}));
  assert.match(listed.text, /SENT and not yet recorded by J41/);
  assert.match(listed.text, /J41 REFUSED it \(INSUFFICIENT_REFUND: /);
  assert.match(listed.text, /Do NOT pay it again/);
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
  await assert.rejects(() => refundsReport(state, 'job-not-stranded', TX('c')), /not a stranded payment/);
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

test('W14: `refunds report` refuses another txid than the one this dispatcher sent, and an entry with an in-flight send', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  j.reportAnswer = j41Error(400, 'REFUND_UNCONFIRMED');
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  j.reportAnswer = null;
  await assert.rejects(() => refundsReport(state, KEY_A, TX('d')), /report that transaction, not another/);
  assert.equal(j.legs.get(LEG_A.legId).status, 'owed');
  markRefundInflight(KEY_A, { buyerAddress: PAYER_R, amount: 2.5, currency: NATIVE_COIN });
  await assert.rejects(() => refundsReport(state, KEY_A, TX('1')), /in-flight send/);
  clearRefundInflight(KEY_A);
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

test('W19: after a send, the paid key alone stops a second filing, and so does the waiting report alone', async () => {
  for (const lose of [[LEDGER, STRANDED_REPORTS_PATH], [LEDGER, REFUNDED]]) {
    reset();
    const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
    await quiet(() => sweepStrandedRefunds(state));
    j.reportAnswer = j41Error(400, 'REFUND_UNCONFIRMED');
    await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
    assert.equal(sends.length, 1);
    for (const f of lose) fs.unlinkSync(f);
    j.reportAnswer = j41Error(503, 'UNAVAILABLE'); // J41 keeps listing the leg as owed
    _resetDispatcherRateLimit(false);
    await quiet(() => sweepStrandedRefunds(makeState(j, sends)));
    assert.deepEqual(ledger(), {}, `lost ${lose.map((f) => path.basename(f))}: the leg must not be filed again`);
    assert.equal(sends.length, 1);
  }
});

test('W20: `refunds report` with only the waiting report left (the ledger entry is gone) still refuses another txid', async () => {
  reset();
  const j = fakeJ41([LEG_A]); const sends = []; const state = makeState(j, sends);
  await quiet(() => sweepStrandedRefunds(state));
  j.reportAnswer = j41Error(400, 'REFUND_UNCONFIRMED');
  await quiet(() => refundsApprove(state, KEY_A, { yes: true }));
  j.reportAnswer = null;
  // Only the ledger entry left (the report file is lost): its recorded txid is the one that may be reported.
  const keptReports = fs.readFileSync(STRANDED_REPORTS_PATH, 'utf8');
  fs.unlinkSync(STRANDED_REPORTS_PATH);
  await assert.rejects(() => refundsReport(state, KEY_A, TX('d')), /report that transaction, not another/);
  assert.equal(j.legs.get(LEG_A.legId).status, 'owed');
  fs.writeFileSync(STRANDED_REPORTS_PATH, keptReports);
  fs.unlinkSync(LEDGER);
  await assert.rejects(() => refundsReport(state, KEY_A, TX('d')), /report that transaction, not another/);
  assert.equal(j.legs.get(LEG_A.legId).status, 'owed');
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
