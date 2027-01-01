'use strict';
// Stranded payments, the pure half (src/stranded-refunds.js): what J41 sends is
// checked, the ledger entry carries exactly J41's amount and pay address, the
// read follows the cursor to the end, and a stored entry is compared with J41
// before anything is sent.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sr = require('../src/stranded-refunds.js');

const LEG = {
  legId: 'ext:11111111-2222-3333-4444-555555555555', kind: 'extension', jobId: 'job-1',
  buyerVerusId: 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i', payAddress: 'RBuyerPaidFromThisAddress0000000001',
  amount: 1.5, currency: 'VRSCTEST', txid: 'a'.repeat(64), createdAt: '2026-12-11T00:00:00.000Z', claimId: null,
};

test('strandedKey: the ledger key is stranded:<legId>', () => {
  assert.equal(sr.strandedKey(LEG.legId), 'stranded:ext:11111111-2222-3333-4444-555555555555');
});

test('parseLeg: a good row; the amount is whole satoshis', () => {
  const leg = sr.parseLeg({ ...LEG, amount: 0.12345678 });
  assert.equal(leg.amountSats, 12345678);
  assert.equal(leg.amount, 0.12345678);
  assert.equal(leg.payAddress, LEG.payAddress);
});

test('parseLeg: refuses a row with a bad id, no job, or an unusable amount', () => {
  assert.equal(sr.parseLeg({ ...LEG, legId: 'job-1' }), null);
  assert.equal(sr.parseLeg({ ...LEG, legId: 'ext:../../x' }), null);
  assert.equal(sr.parseLeg({ ...LEG, jobId: '' }), null);
  for (const amount of [0, -1, NaN, Infinity, 'abc', null, undefined, 0.000000001, 1.000000001]) {
    assert.equal(sr.parseLeg({ ...LEG, amount }), null, `amount ${amount}`);
  }
});

test('parseLeg: an empty pay address is none, never an empty string', () => {
  assert.equal(sr.parseLeg({ ...LEG, payAddress: '' }).payAddress, null);
  assert.equal(sr.parseLeg({ ...LEG, payAddress: undefined }).payAddress, null);
});

test('buildStrandedRefundEntry: pending_approval with exactly the amount and address J41 gave', () => {
  const e = sr.buildStrandedRefundEntry(sr.parseLeg(LEG), 'agent-1', { nativeCoin: 'VRSCTEST', selfAddresses: new Set() }, '2026-12-11T01:00:00.000Z');
  assert.equal(e.kind, 'stranded');
  assert.equal(e.status, 'pending_approval');
  assert.equal(e.refundAmount, 1.5);
  assert.equal(e.refundAmountSats, 150000000);
  assert.equal(e.refundPercent, 100);
  assert.equal(e.buyerAddress, LEG.payAddress);
  assert.equal(e.orphan.jobAmount, 1.5);
  assert.equal(e.orphan.currency, 'VRSCTEST');
  assert.equal(e.legId, LEG.legId);
  assert.equal(e.strandedJobId, 'job-1');
  assert.equal(e.agentInfoId, 'agent-1');
  assert.ok(e.reason.startsWith('stranded payment'), e.reason);
  assert.equal(e.disputeId, undefined);
});

test('buildStrandedRefundEntry: needs_review without a pay address, to a self address, or in another coin', () => {
  const ctx = { nativeCoin: 'VRSCTEST', selfAddresses: new Set(['RSelf']) };
  const none = sr.buildStrandedRefundEntry(sr.parseLeg({ ...LEG, payAddress: null }), 'a', ctx);
  assert.equal(none.status, 'needs_review');
  assert.equal(none.buyerAddress, null);
  assert.ok(none.reason.startsWith('stranded payment'));
  assert.equal(sr.buildStrandedRefundEntry(sr.parseLeg({ ...LEG, payAddress: 'RSelf' }), 'a', ctx).status, 'needs_review');
  assert.equal(sr.buildStrandedRefundEntry(sr.parseLeg({ ...LEG, currency: 'tBTC.vETH' }), 'a', ctx).status, 'needs_review');
  assert.equal(sr.buildStrandedRefundEntry(sr.parseLeg({ ...LEG, currency: 'vrsctest' }), 'a', ctx).status, 'pending_approval');
});

test('strandedLegMismatch: null only when J41 still says the same leg, amount, address and coin', () => {
  const leg = sr.parseLeg(LEG);
  const e = sr.buildStrandedRefundEntry(leg, 'a', { nativeCoin: 'VRSCTEST' });
  assert.equal(sr.strandedLegMismatch(e, leg), null);
  assert.match(sr.strandedLegMismatch(e, null), /no longer lists/);
  assert.match(sr.strandedLegMismatch(e, { ...leg, legId: 'ext:other' }), /leg id/);
  assert.match(sr.strandedLegMismatch(e, { ...leg, amountSats: leg.amountSats + 1 }), /amount/);
  assert.match(sr.strandedLegMismatch(e, { ...leg, amountSats: leg.amountSats - 1 }), /amount/);
  assert.match(sr.strandedLegMismatch(e, { ...leg, payAddress: 'ROther' }), /pay address/);
  assert.match(sr.strandedLegMismatch(e, { ...leg, payAddress: null }), /pay address/);
  assert.match(sr.strandedLegMismatch(e, { ...leg, currency: 'VRSC' }), /currency/);
});

function pagedClient(all, pageCalls) {
  return {
    request: async (method, url) => {
      const q = new URL(url, 'http://x').searchParams;
      const after = q.get('after') || '';
      const limit = Number(q.get('limit'));
      pageCalls.push({ after, limit });
      const rest = all.filter((l) => l.legId > after).sort((a, b) => (a.legId < b.legId ? -1 : 1));
      const page = rest.slice(0, limit);
      return { data: page, meta: { nextCursor: rest.length > limit ? page[page.length - 1].legId : null } };
    },
  };
}

test('fetchStrandedLegs: follows the cursor to the end (no window): 120 legs over three pages', async () => {
  const all = Array.from({ length: 120 }, (_, i) => ({ ...LEG, legId: `ext:leg-${String(i).padStart(4, '0')}` }));
  const calls = [];
  const legs = await sr.fetchStrandedLegs(pagedClient(all, calls));
  assert.equal(legs.length, 120);
  assert.deepEqual(calls.map((c) => c.after), ['', 'ext:leg-0099']);
  assert.deepEqual(calls.map((c) => c.limit), [100, 100]);
  assert.equal(new Set(legs.map((l) => l.legId)).size, 120);
});

test('fetchStrandedLegs: a page whose rows are all left out still continues to the next page', async () => {
  let n = 0;
  const client = { request: async () => {
    n += 1;
    if (n === 1) return { data: [], meta: { nextCursor: 'ext:b' } };
    return { data: [{ ...LEG, legId: 'ext:c' }], meta: { nextCursor: null } };
  } };
  const legs = await sr.fetchStrandedLegs(client);
  assert.deepEqual(legs.map((l) => l.legId), ['ext:c']);
});

test('fetchStrandedLegs: throws on an unreadable page, a stuck cursor, and an endless list', async () => {
  await assert.rejects(sr.fetchStrandedLegs({ request: async () => ({ error: 'x' }) }), /unreadable/);
  await assert.rejects(sr.fetchStrandedLegs({ request: async () => ({ data: [], meta: { nextCursor: 'ext:a' } }) }), /did not advance/);
  let i = 0;
  await assert.rejects(sr.fetchStrandedLegs({ request: async () => ({ data: [], meta: { nextCursor: `ext:${i++}` } }) }, { maxPages: 5 }), /more than 5 pages/);
  await assert.rejects(sr.fetchStrandedLegs({ request: async () => { throw new Error('503'); } }), /503/);
});

test('fetchStrandedLegs: an unreadable row is skipped and logged, the rest are returned', async () => {
  const logs = [];
  const legs = await sr.fetchStrandedLegs({ request: async () => ({ data: [{ ...LEG, amount: -1 }, LEG], meta: {} }) }, { log: (m) => logs.push(m) });
  assert.equal(legs.length, 1);
  assert.equal(logs.length, 1);
});

const err = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });

test('claimStrandedLeg: ok with the leg; a 409 or 404 is definite; anything else can be retried', async () => {
  const ok = await sr.claimStrandedLeg({ request: async (m, p, body) => { assert.deepEqual(body, { legId: LEG.legId, claimId: 'c'.repeat(32) }); return { data: LEG }; } }, LEG.legId, 'c'.repeat(32));
  assert.equal(ok.ok, true);
  assert.equal(ok.leg.amountSats, 150000000);
  const elsewhere = await sr.claimStrandedLeg({ request: async () => { throw err(409, 'CLAIMED_ELSEWHERE'); } }, LEG.legId, 'c');
  assert.deepEqual([elsewhere.ok, elsewhere.code, elsewhere.retryable], [false, 'CLAIMED_ELSEWHERE', false]);
  const gone = await sr.claimStrandedLeg({ request: async () => { throw err(404, 'NOT_FOUND'); } }, LEG.legId, 'c');
  assert.equal(gone.retryable, false);
  const down = await sr.claimStrandedLeg({ request: async () => { throw err(503, 'SERVICE_UNAVAILABLE'); } }, LEG.legId, 'c');
  assert.equal(down.retryable, true);
  const net = await sr.claimStrandedLeg({ request: async () => { throw new Error('ECONNREFUSED'); } }, LEG.legId, 'c');
  assert.equal(net.retryable, true);
  const other = await sr.claimStrandedLeg({ request: async () => ({ data: { ...LEG, legId: 'ext:other' } }) }, LEG.legId, 'c');
  assert.equal(other.ok, false);
});

test('reportStrandedRefund: done on 200; unconfirmed, outage and auth trouble retry; a refusal does not', async () => {
  const t = 'b'.repeat(64);
  assert.deepEqual(await sr.reportStrandedRefund({ request: async (m, p, body) => { assert.deepEqual(body, { legId: LEG.legId, txid: t }); return { data: {} }; } }, LEG.legId, t), { done: true });
  const retry = async (e) => (await sr.reportStrandedRefund({ request: async () => { throw e; } }, LEG.legId, t)).retry;
  assert.equal(await retry(err(400, 'REFUND_UNCONFIRMED')), true);
  assert.equal(await retry(err(400, 'TX_NOT_FOUND')), true);
  assert.equal(await retry(err(503, 'SERVICE_UNAVAILABLE')), true);
  assert.equal(await retry(err(429, 'RATE_LIMITED')), true);
  assert.equal(await retry(err(401, 'UNAUTHORIZED')), true);
  assert.equal(await retry(new Error('socket hang up')), true);
  assert.equal(await retry(err(400, 'INSUFFICIENT_REFUND')), false);
  assert.equal(await retry(err(400, 'TX_VERIFICATION_FAILED')), true);
  assert.equal(await retry(err(409, 'LEG_NOT_READY')), true);
  assert.equal(await retry(err(403, 'FORBIDDEN')), true); // an expired session
  assert.equal(await retry(err(403, 'REFUND_NOT_SELLER_FUNDED')), false);
  assert.equal(await retry(err(409, 'TXID_REUSED')), false);
  assert.equal(await retry(err(409, 'ALREADY_REFUNDED')), false);
});

test('loadClaimId: made once and kept; an unreadable file throws rather than minting a new id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-stranded-id-'));
  const file = path.join(dir, 'instance.json');
  const first = sr.loadClaimId(file);
  assert.match(first, /^[0-9a-f]{48}$/);
  assert.equal(sr.loadClaimId(file), first);
  fs.writeFileSync(file, '{not json');
  assert.throws(() => sr.loadClaimId(file), /unreadable claim id/);
  fs.writeFileSync(file, JSON.stringify({ claimId: 'short' }));
  assert.throws(() => sr.loadClaimId(file), /unreadable claim id/);
});

test('the unreported-refund file: queue, patch, settle', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-stranded-rep-'));
  const file = path.join(dir, 'stranded-reports.json');
  assert.deepEqual(sr.loadStrandedReports(file), {});
  assert.throws(() => sr.queueStrandedReport(file, 'stranded:ext:a', { txid: 'nope' }), /txid/);
  sr.queueStrandedReport(file, 'stranded:ext:a', { legId: 'ext:a', txid: 'c'.repeat(64), agentInfoId: 'agent-1' });
  assert.equal(sr.loadStrandedReports(file)['stranded:ext:a'].txid, 'c'.repeat(64));
  sr.settleStrandedReport(file, 'stranded:ext:a', { refusedAt: 'now' });
  assert.equal(sr.loadStrandedReports(file)['stranded:ext:a'].refusedAt, 'now');
  sr.settleStrandedReport(file, 'stranded:ext:a', null);
  assert.deepEqual(sr.loadStrandedReports(file), {});
});

// ── Fix round 1 ──────────────────────────────────────────────────────────────

test('loadStrandedReports: a missing file is empty; an unreadable one THROWS (never read as "nothing waiting")', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-stranded-reports-'));
  const file = path.join(dir, 'stranded-reports.json');
  assert.deepEqual(sr.loadStrandedReports(file), {});
  for (const bad of ['{ "a": ', '[]', 'null', '"text"', '7']) {
    fs.writeFileSync(file, bad);
    assert.throws(() => sr.loadStrandedReports(file), /unreadable stranded-reports file/);
    assert.throws(() => sr.queueStrandedReport(file, 'stranded:ext:a', { txid: 'a'.repeat(64) }), /unreadable stranded-reports file/);
    assert.equal(fs.readFileSync(file, 'utf8'), bad, 'never overwritten');
  }
  fs.writeFileSync(file, '{}');
  sr.queueStrandedReport(file, 'stranded:ext:a', { txid: 'a'.repeat(64) });
  assert.equal(sr.loadStrandedReports(file)['stranded:ext:a'].txid, 'a'.repeat(64));
});

test('walkStrandedLegs: a page at a time; a failed page carries its cursor; the walk resumes from it; onPage false stops', async () => {
  const all = Array.from({ length: 250 }, (_, i) => ({ ...LEG, legId: `ext:leg-${String(i).padStart(4, '0')}` }));
  const calls = []; const base = pagedClient(all, calls);
  let fail = true;
  const client = { request: async (m, url) => { if (fail && url.includes('after=ext%3Aleg-0099')) throw new Error('boom'); return base.request(m, url); } };
  const pages = [];
  await assert.rejects(
    () => sr.walkStrandedLegs(client, { onPage: (legs, after) => { pages.push([after, legs.length]); } }),
    (e) => e.message === 'boom' && e.after === 'ext:leg-0099');
  assert.deepEqual(pages, [['', 100]]);
  fail = false;
  assert.equal(await sr.walkStrandedLegs(client, { after: 'ext:leg-0099', onPage: (legs, after) => { pages.push([after, legs.length]); } }), true);
  assert.deepEqual(pages, [['', 100], ['ext:leg-0099', 100], ['ext:leg-0199', 50]]);
  const seen = [];
  assert.equal(await sr.walkStrandedLegs(client, { onPage: (legs, after) => { seen.push(after); return false; } }), false);
  assert.deepEqual(seen, ['']);
  assert.equal(sr.PAGE_SIZE, 100);
});

test('claimStrandedLeg carries the HTTP status (a 429 stops the filing); reportAgeMs; the stale threshold is two hours', async () => {
  const err = (statusCode, code) => { const e = new Error(code); e.statusCode = statusCode; e.code = code; return e; };
  const limited = await sr.claimStrandedLeg({ request: async () => { throw err(429, 'RATE_LIMITED'); } }, 'ext:a', 'c'.repeat(32));
  assert.deepEqual([limited.ok, limited.status, limited.retryable], [false, 429, true]);
  const net = await sr.claimStrandedLeg({ request: async () => { throw new Error('fetch failed'); } }, 'ext:a', 'c'.repeat(32));
  assert.deepEqual([net.ok, net.status, net.retryable], [false, null, true]);
  const now = Date.parse('2026-12-11T12:00:00.000Z');
  assert.equal(sr.reportAgeMs({ queuedAt: '2026-12-11T09:00:00.000Z' }, now), 3 * 3600 * 1000);
  assert.equal(sr.reportAgeMs({ queuedAt: 'never' }, now), 0);
  assert.equal(sr.reportAgeMs({}, now), 0);
  assert.equal(sr.reportAgeMs({ queuedAt: '2026-12-12T00:00:00.000Z' }, now), 0);
  assert.equal(sr.STALE_REPORT_MS, 2 * 3600 * 1000);
});

// ── Hire legs: a hire the buyer cancelled before it was accepted ────────────

const HIRE = { legId: 'hire:job-7', kind: 'hire', jobId: 'job-7', payAddress: 'RPAYER', amount: 3, currency: 'VRSCTEST', buyerVerusId: 'iBuyer', txid: 'a'.repeat(64) };

test('LEG_ID_RE and parseLeg accept a hire leg, and keep its kind', () => {
  assert.ok(sr.LEG_ID_RE.test('hire:11111111-2222-3333-4444-555555555555'));
  assert.ok(!sr.LEG_ID_RE.test('hired:1'));
  assert.ok(!sr.LEG_ID_RE.test('hire:'));
  const leg = sr.parseLeg(HIRE);
  assert.equal(leg.legId, 'hire:job-7');
  assert.equal(leg.kind, 'hire');
  assert.equal(leg.amountSats, 300000000);
  // The id's prefix decides: a hire leg is never read as an extension, whatever `kind` says.
  assert.equal(sr.parseLeg({ ...HIRE, kind: 'extension' }).kind, 'hire');
  assert.equal(sr.parseLeg({ ...HIRE, kind: undefined }).kind, 'hire');
  // The other kinds are unchanged.
  assert.equal(sr.parseLeg({ ...LEG, kind: 'reactivation' }).kind, 'reactivation');
  assert.equal(sr.parseLeg({ ...LEG, kind: 'extension' }).kind, 'extension');
  assert.equal(sr.strandedKey(sr.hireLegId('job-7')), 'stranded:hire:job-7');
});

test('parseLeg refuses a hire leg for another job, and `hire` under another id', () => {
  assert.equal(sr.parseLeg({ ...HIRE, jobId: 'job-8' }), null);
  assert.equal(sr.parseLeg({ ...LEG, kind: 'hire' }), null);
});

// ── What an order for a dataset leaves: a second payment, and an end that isn't the buyer's doing ──

const AGAIN = { ...HIRE, legId: `hire:job-7:again:${'b'.repeat(64)}`, txid: 'b'.repeat(64) };

test('a second payment for the same order is a leg of its own, and several of one job are told apart', () => {
  const leg = sr.parseLeg(AGAIN);
  assert.deepEqual([leg.legId, leg.kind, leg.jobId, leg.amountSats], [AGAIN.legId, 'hire', 'job-7', 300000000]);
  assert.notEqual(sr.strandedKey(AGAIN.legId), sr.strandedKey(HIRE.legId));
  assert.equal(sr.isHireLegId(AGAIN.legId), true);
  // Junction41's own form of an id, and nothing beside it.
  for (const legId of ['hire:job-7:again:', 'hire:job-7:again:xyz', `hire:job-7:again:${'b'.repeat(63)}`, `hire:job-7:again:${'b'.repeat(65)}`, `hire:job-7:late:${'b'.repeat(64)}`, `${AGAIN.legId}:again:${'b'.repeat(64)}`, `ext:job-7:again:${'b'.repeat(64)}`]) {
    assert.equal(sr.LEG_ID_RE.test(legId), false, legId);
    assert.equal(sr.parseLeg({ ...AGAIN, legId }), null, legId);
  }
  assert.equal(sr.parseLeg({ ...AGAIN, jobId: 'job-8' }), null, 'of another job');
  assert.equal(sr.parseLeg({ ...AGAIN, jobId: `job-7:again:${'b'.repeat(64)}` }), null);
});

test('who ended an order is read from the job, and both sides read it in the sentence about the money', () => {
  const sale = (stage, sealedAt = null) => ({ sale: { stage, sealedAt } });
  const SAID = [
    [HIRE, { status: 'cancelled' }, 'hire cancelled before it was accepted: the buyer had paid', 'the hire you cancelled'],
    [HIRE, sale('closed'), 'hire cancelled before it was accepted: the buyer had paid', 'the hire you cancelled'],
    [HIRE, sale('declined'), 'order that you declined: the buyer had paid', 'the order that the seller declined'],
    [HIRE, { ...sale('declined'), declined: { reason: 'invite_only' } }, 'order of somebody whom you hadn\'t picked, so it was declined: the buyer had paid', 'the order that the seller declined'],
    [{ ...HIRE, why: 'declined' }, { status: 'cancelled', declined: { reason: 'invite_only' } }, 'order of somebody whom you hadn\'t picked, so it was declined: the buyer had paid', 'the order that the seller declined'],
    [{ ...HIRE, why: 'declined' }, { status: 'cancelled', declined: { reason: 'no_time' } }, 'order that you declined: the buyer had paid', 'the order that the seller declined'],
    [HIRE, sale('unanswered'), 'order that you didn\'t answer in time: the buyer had paid', 'the order that the seller didn\'t answer in time'],
    [HIRE, sale('expired', '2026-12-17T10:00:00.000Z'), 'order that wasn\'t paid in full in time: the buyer had paid', 'the order that ended because it wasn\'t paid in full in time'],
    [HIRE, sale('closed', '2026-12-17T10:00:00.000Z'), 'order that wasn\'t paid in full in time: the buyer had paid', 'the order that ended because it wasn\'t paid in full in time'],
    [HIRE, sale('released', '2026-12-17T10:00:00.000Z'), 'order whose data wasn\'t what was sold: the buyer had paid', 'the order whose data wasn\'t what you ordered'],
    // The leg says it itself, and nobody has to ask for the job.
    [{ ...HIRE, why: 'bad_data' }, null, 'order whose data wasn\'t what was sold: the buyer had paid', 'the order whose data wasn\'t what you ordered'],
    [{ ...HIRE, why: 'cancelled' }, null, 'hire cancelled before it was accepted: the buyer had paid', 'the hire you cancelled'],
    [{ ...HIRE, why: 'declined' }, null, 'order that you declined: the buyer had paid', 'the order that the seller declined'],
    [{ ...HIRE, why: 'unpaid' }, null, 'order that wasn\'t paid in full in time: the buyer had paid', 'the order that ended because it wasn\'t paid in full in time'],
    [{ ...AGAIN, why: 'address_revoked' }, null, 'payment that came after the VerusID was revoked: the buyer had paid', 'an order that you paid after the seller\'s VerusID was revoked'],
    [{ ...HIRE, why: 'address_revoked' }, null, 'payment that came after the VerusID was revoked: the buyer had paid', 'an order that you paid after the seller\'s VerusID was revoked'],
    [{ ...HIRE, why: 'constructor' }, null, 'hire that ended before it began: the buyer had paid', 'the hire that ended before it began'],
    // Junction41 couldn't say it: nothing is claimed.
    [HIRE, null, 'hire that ended before it began: the buyer had paid', 'the hire that ended before it began'],
  ];
  for (const [raw, job, reason, chat] of SAID) {
    const leg = { ...sr.parseLeg(raw), end: sr.hireEndOf(raw.legId, job, sr.parseLeg(raw).why) };
    const entry = sr.buildStrandedRefundEntry(leg, 'agent-1', { nativeCoin: 'VRSCTEST' });
    assert.equal(entry.reason, `stranded payment — ${reason} 3 VRSCTEST for job job-7`);
    assert.equal(sr.strandedRefundChatText(JSON.parse(JSON.stringify(entry)), 'f'.repeat(64), 'VRSCTEST'), `Refund of your payment for ${chat}: 3 VRSCTEST. TX: ${'f'.repeat(64)}`);
    const review = sr.buildStrandedRefundEntry({ ...leg, payAddress: null }, 'agent-1', { nativeCoin: 'VRSCTEST' });
    assert.ok(review.reason.includes(`(${reason.split(':')[0]} on job job-7)`), review.reason);
  }
});

test('which refunds pay back two payments: one that came twice and any other; the hire\'s own can stand here by its number and by its leg', () => {
  const [own, leg, one, two] = ['job-7', 'stranded:hire:job-7', `stranded:${AGAIN.legId}`, `stranded:hire:job-7:again:${'c'.repeat(64)}`];
  for (const [a, b, are] of [[own, leg, false], [own, 'job-8', false], [one, one, false], [own, one, true], [one, leg, true], [one, two, true]]) assert.deepEqual([sr.areTwoPayments(a, b), sr.areTwoPayments(b, a)], [are, are], `${a} ${b}`);
});

test('paid twice by the buyer: in plain words, whatever part of the hire it was paid for, and no fault of the seller', () => {
  const sale = { sale: { stage: 'released', sealedAt: '2026-12-17T10:00:00.000Z' } };
  for (const [raw, job] of [[{ ...AGAIN, why: 'paid_twice' }, null], [AGAIN, sale], [AGAIN, null], [{ ...AGAIN, amount: 0.12345678, currency: 'VRSCTEST' }, null]]) {
    const leg = { ...sr.parseLeg(raw), end: sr.hireEndOf(raw.legId, job, sr.parseLeg(raw).why) };
    const entry = sr.buildStrandedRefundEntry(leg, 'agent-1', { nativeCoin: 'VRSCTEST' });
    assert.equal(entry.reason, `Paid twice by the buyer, by mistake. Send it back: ${raw.amount} VRSCTEST (job job-7). It isn't the refund of the hire itself, and you did nothing wrong.`);
    assert.equal(entry.status, 'pending_approval');
    assert.ok(entry.reason.slice(0, 80).includes(`Send it back: ${raw.amount} VRSCTEST`), 'refunds list shows the first 80 characters');
    assert.equal(sr.strandedRefundChatText(JSON.parse(JSON.stringify(entry)), 'f'.repeat(64), 'VRSCTEST'), `Refund of what you had paid twice: ${raw.amount} VRSCTEST. TX: ${'f'.repeat(64)}`);
    const review = sr.buildStrandedRefundEntry({ ...leg, payAddress: null }, 'agent-1', { nativeCoin: 'VRSCTEST' });
    assert.deepEqual([review.status, review.reason], ['needs_review', `Paid twice by the buyer, by mistake: ${raw.amount} VRSCTEST (job job-7). NOT SENDABLE: no pay address — the paying transaction has no single sender`]);
  }
});

test('buildStrandedRefundEntry words a hire as a cancelled hire, not a top-up', () => {
  const entry = sr.buildStrandedRefundEntry(sr.parseLeg(HIRE), 'agent-1', { nativeCoin: 'VRSCTEST' });
  assert.equal(entry.status, 'pending_approval');
  assert.equal(entry.legKind, 'hire');
  assert.equal(entry.refundAmountSats, 300000000);
  assert.match(entry.reason, /^stranded payment — hire cancelled before it was accepted: the buyer had paid 3 VRSCTEST for job job-7$/);
  assert.doesNotMatch(entry.reason, /top-up|extension|reactivation/);
  const review = sr.buildStrandedRefundEntry(sr.parseLeg({ ...HIRE, payAddress: null }), 'agent-1', { nativeCoin: 'VRSCTEST' });
  assert.equal(review.status, 'needs_review');
  assert.match(review.reason, /NOT SENDABLE: no pay address.*\(hire cancelled before it was accepted on job job-7\)/);
  assert.doesNotMatch(review.reason, /top-up/);
  // A top-up still reads as a top-up.
  assert.match(sr.buildStrandedRefundEntry(sr.parseLeg(LEG), 'agent-1', { nativeCoin: LEG.currency || 'VRSC' }).reason, /top-up/);
});

test('strandedRefundChatText: a cancelled hire is called that; a top-up keeps its wording', () => {
  const hire = sr.buildStrandedRefundEntry(sr.parseLeg(HIRE), 'agent-1', { nativeCoin: 'VRSCTEST' });
  assert.equal(sr.strandedRefundChatText(hire, 'f'.repeat(64), 'VRSCTEST'), `Refund of your payment for the hire you cancelled: 3 VRSCTEST. TX: ${'f'.repeat(64)}`);
  const ext = sr.buildStrandedRefundEntry(sr.parseLeg(LEG), 'agent-1', {});
  assert.match(sr.strandedRefundChatText(ext, 'f'.repeat(64)), /^Refund of your stranded payment: /);
});

test('parseLeg (1C Task 8, I14): a contract leg has no job, a contract id its leg id names, and the buyer\'s i-address', () => {
  const C = '0b9d3c1e-1111-4222-8333-444455556666';
  const base = { legId: `contract:${C}`, kind: 'contract', jobId: null, contractId: C, payAddress: 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i', amount: 1.5 };
  const leg = sr.parseLeg(base);
  assert.deepEqual([leg.kind, leg.jobId, leg.contractId, leg.amountSats], ['contract', null, C, 150000000]);
  assert.equal(sr.parseLeg({ ...base, legId: `contract:${C}:late:${'ab'.repeat(32)}` }).contractId, C);
  assert.equal(sr.parseLeg({ ...base, contractId: 'another' }), null, 'the id names another contract');
  assert.equal(sr.parseLeg({ ...base, contractId: null }), null);
  assert.equal(sr.parseLeg({ ...base, legId: `contract:${C}:late:xyz` }), null);
  assert.equal(sr.parseLeg({ ...base, kind: 'extension' }).kind, 'contract', 'the id decides the kind');
  assert.equal(sr.parseLeg({ ...base, legId: `ext:${C}`, jobId: 'job-1' }), null, 'a contract row under another id');
  assert.equal(sr.parseLeg({ ...base, jobId: 'job-1' }), null, 'a contract leg names no job');
  assert.ok(sr.LEG_ID_RE.test(`contract:${C}:late:${'ab'.repeat(32)}`));
  assert.ok(!sr.LEG_ID_RE.test(`contract:${C}:late:xyz`), 'refunds report takes only a real late leg id');
});
