'use strict';
/**
 * A hire that stands still, from both sides. The seller's `pause`: only as its own terms allow it. The buyer's `reactivate`: for nothing where going on is
 * free, else it pays what the hire's terms say, as every payment here is made (hire-payment.js). The commands run against test/helpers/pay-scene.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { scene, onItsWay, pays, lies, JOB, BUYER, SELLER, THIEF } = require('./helpers/pay-scene');
const { paused, TERMS } = require('./helpers/paused-scene');
const { newBuyer, newJob, offerFacts } = require('./helpers/signed-hire');
const { REVIEW } = require('./helpers/offers');

const GO_ON = ['reactivate', 'agent-1', JOB];

// ── the buyer goes on ──

test('where a limit on payments stops it, it says until when it has to be paid, and what happens then', async (t) => {
  const MINUTE = 60_000;
  const refused = async (more) => {
    const w = await paused(t, more);
    const sends = Array.from({ length: 10 }, () => ({ timestamp: Date.now() - MINUTE, amount: 1 }));
    fs.writeFileSync(path.join(w.home, '.j41', 'dispatcher', 'send-history.json'), JSON.stringify({ perJob: {}, global: sends }));
    const { out } = await w.run(GO_ON);
    assert.deepEqual([out.code, out.retryable, w.s.broadcasts, w.s.goneOn], ['SPEND_DENIED', true, [], []], JSON.stringify(out));
    return out.message;
  };
  const since = (minutes) => ({ job: { pausedAt: new Date(Date.now() - minutes * MINUTE).toISOString() } });
  const by = (minutes) => `${new Date(Date.now() + minutes * MINUTE).toISOString().slice(0, 16).replace('T', ' ')} UTC`; // of the 45 minutes that its terms give it
  const [before, open, after] = [by(40), await refused(since(5)), by(40)];
  assert.match(open, /^Hourly global limit \(10\)/);
  assert.ok([before, after].some((time) => open.endsWith(` at most. Going on has to be paid by ${time}. After that the hire isn't paused any more, but in a dispute. Nothing was paid.`)), open);
  assert.match(await refused(since(50)), / The time for its pause is over, so it can be in a dispute at any moment\. Nothing was paid\.$/);
  assert.match(await refused({ terms: { ...TERMS, pauseMinutes: null }, ...since(5) }), / Going on has to be paid before the time for its pause is over\. After that the hire isn't paused any more, but in a dispute\. Nothing was paid\.$/);
});

test('going on that costs nothing is one word to Junction41, and no payment', async (t) => {
  for (const terms of [{ ...TERMS, pauseFee: 0 }, { ...TERMS, pauseFee: null }, null]) {
    const { s, run } = await paused(t, { terms, invoice: null });
    const { out } = await run(GO_ON);
    assert.deepEqual([out.ok, out.code, out.status, s.goneOn, s.broadcasts], [true, 'REACTIVATED', 'in_progress', [{}], []], JSON.stringify(out));
    assert.ok(!s.hits.some((at) => at.endsWith('/reactivation-invoice')));
  }
  const cheaper = await paused(t, { invoice: null }); // Junction41 wants nothing for it any more
  assert.deepEqual([(await cheaper.run(GO_ON)).out.code, cheaper.s.goneOn, cheaper.s.broadcasts], ['REACTIVATED', [{}], []]);
});

test('going on that costs something is paid once, seller and fee in one transaction, and the spend limits count it', async (t) => {
  const { s, run, ledger, seller, fee } = await paused(t);
  const { out } = await run(GO_ON);
  assert.deepEqual([out.ok, out.code, out.status, out.txid, out.total], [true, 'REACTIVATED', 'in_progress', s.txid, 1.05], JSON.stringify(out));
  assert.deepEqual(out.outputs, [{ address: seller, amount: 1 }, { address: fee, amount: 0.05 }]);
  assert.deepEqual(s.goneOn, [{ agentTxid: s.txid, feeTxid: s.txid, reactivationId: 're-1' }]);
  assert.deepEqual([s.broadcasts.length, ledger().map((l) => l.amount)], [1, [1.05]]);
  const again = await run(GO_ON);
  assert.deepEqual([again.out.code, s.broadcasts.length], ['INVALID_STATE', 1], JSON.stringify(again.out));
});

test('a person is told the sum before anything leaves, and a no leaves it as it is', async (t) => {
  const { s, run } = await paused(t);
  const no = await run(GO_ON, { typed: 'n\n' });
  assert.deepEqual([no.status, s.goneOn, s.broadcasts], [0, [], []]);
  assert.match(no.stdout, /1\.05/);
  const yes = await run(GO_ON, { typed: 'y\n' });
  assert.deepEqual([yes.status, s.broadcasts.length, s.goneOn.length], [0, 1, 1], yes.stdout + yes.stderr);
});

test('only what the terms of the hire say is paid, whatever Junction41 asks for', async (t) => {
  const { value: text, ...order } = offerFacts({ ...REVIEW, terms: { pause: { minutes: 45, times: 2, fee: '0.5' } } });
  const { hire } = newJob({ buyer: newBuyer(), order });
  const offer = { form: 'offer', ruleVersion: '0', sha256: order.termsHash, text, pauseTimes: 2, pauseMinutes: 45, pauseFee: 1 };
  for (const w of [await paused(t, { invoice: { amount: 1.5, fee: 0.075 } }), await paused(t, { terms: offer, job: { hire } })]) {
    for (const more of [[], ['--amount', '9'], ['--force']]) {
      const { out } = await w.run([...GO_ON, ...more]);
      assert.deepEqual([out.code, w.s.broadcasts, w.s.goneOn], ['PAY_AMOUNT_DIFFERS', [], []], JSON.stringify(out));
    }
    const asked = await w.run(GO_ON, { typed: 'y\n' });
    assert.deepEqual([asked.status, w.s.broadcasts], [1, []], 'and no person is asked for it either');
  }
  // Nothing says what was agreed: a program has to say it, a person sees it.
  const unread = await paused(t, { terms: { ...offer, text: null }, job: { hire } });
  assert.equal((await unread.run(GO_ON)).out.code, 'PAY_AMOUNT_UNKNOWN');
  assert.equal((await unread.run([...GO_ON, '--amount', '0.9'])).out.code, 'PAY_AMOUNT_DIFFERS');
  assert.deepEqual(unread.s.broadcasts, []);
  assert.equal((await unread.run([...GO_ON, '--amount', '1'])).out.ok, true);

  // By its terms going on is free, and Junction41 wants money for it.
  const free = await paused(t, { terms: { ...TERMS, pauseFee: 0 } });
  const { out } = await free.run(GO_ON);
  assert.deepEqual([out.code, free.s.broadcasts], ['PAY_AMOUNT_DIFFERS', []], JSON.stringify(out));

  const fee = await paused(t, { invoice: { fee: 0.9 } });
  assert.deepEqual([(await fee.run(GO_ON)).out.code, fee.s.broadcasts], ['REACTIVATION_BAD_INVOICE', []]);
});

test('it is paid to the seller that the hire was ordered from, and to nobody else', async (t) => {
  const other = await paused(t);
  const address = lies(other.s);
  const { out } = await other.run(GO_ON);
  assert.deepEqual([out.ok, ...[SELLER, address].map((to) => pays(other.s.broadcasts[0], to))], [true, true, false], JSON.stringify(out));
  const thief = await paused(t);
  lies(thief.s, { asSeller: true });
  for (const more of [[], ['--seller', THIEF]]) assert.deepEqual([(await thief.run([...GO_ON, ...more])).out.code, thief.s.broadcasts], ['PAY_SELLER_DIFFERS', []]);
  const fee = await paused(t);
  assert.deepEqual([(await fee.run(GO_ON, { env: { J41_PLATFORM_FEE_ADDRESS: SELLER } })).out.code, fee.s.broadcasts], ['PAY_FEE_ADDRESS', []]);
});

test('one part that is paid already isn\'t paid again, and where both are, nothing is', async (t) => {
  const half = await paused(t, { invoice: { legsRecorded: { agent: true, fee: false } } });
  const { out } = await half.run(GO_ON);
  assert.deepEqual([out.ok, out.outputs, half.s.goneOn], [true, [{ address: half.fee, amount: 0.05 }], [{ feeTxid: half.s.txid, reactivationId: 're-1' }]], JSON.stringify(out));
  const both = await paused(t, { invoice: { legsRecorded: { agent: true, fee: true } } });
  const r = await both.run(GO_ON);
  assert.deepEqual([r.out.code, r.out.retryable, both.s.broadcasts], ['REACTIVATION_AWAITING_CONFIRMATION', true, []], JSON.stringify(r.out));
});

test('what somebody has paid between the look and the payment isn\'t paid a second time', async (t) => {
  for (const soon of [{ legsRecorded: { agent: true, fee: false } }, { legsRecorded: { agent: false, fee: true } }, { id: 're-2' }]) {
    const { s, run } = await paused(t, { soon });
    const { out } = await run(GO_ON);
    assert.deepEqual([out.ok, out.code, s.broadcasts, s.goneOn], [false, 'REACTIVATION_CHANGED', [], []], JSON.stringify(out));
    assert.match(out.message, /Nothing was sent\. Run this again to see what is left/);
  }
});

test('a hire that was paid for on the website or a phone in between is seen as paid, each part with its own transaction, and nothing is sent', async (t) => {
  const [agentTxid, feeTxid] = ['a1'.repeat(32), 'f2'.repeat(32)];
  const named = { agentTxid, feeTxid, legsRecorded: { agent: true, fee: true } };
  const none = { agentTxid: null, feeTxid: null };

  const ours = await paused(t, { invoice: none, onBroadcast: 'lost', isLate: true }); // nobody knows whether ours left
  assert.equal((await ours.run(GO_ON)).out.code, 'PAY_UNKNOWN');
  const sent = ours.s.broadcasts.length;
  Object.assign(ours.s.bill, named);
  const { out } = await ours.run(GO_ON);
  assert.deepEqual([out.ok, out.txid, ours.s.goneOn, ours.s.broadcasts.length], [true, agentTxid, [{ agentTxid, feeTxid, reactivationId: 're-1' }], sent], JSON.stringify(out));

  const between = await paused(t, { invoice: none, soon: named });
  const r = await between.run(GO_ON);
  assert.deepEqual([r.out.ok, r.out.code, r.out.txid, between.s.broadcasts], [false, 'PAY_ALREADY_SENT', agentTxid, []], JSON.stringify(r.out));

  const before = await paused(t, { invoice: { ...none, ...named } });
  const { out: is } = await before.run(GO_ON);
  assert.deepEqual([is.code, is.txid, before.s.broadcasts], ['REACTIVATION_AWAITING_CONFIRMATION', agentTxid, []], JSON.stringify(is));
});

test('going on that was paid with a phone, and whose payment waits for its block, isn\'t paid a second time', async (t) => {
  const X = 'cd'.repeat(32);
  for (const [sides, legsRecorded, sends] of [[['labour', 'fee'], {}, false], [['labour'], {}, false], [['fee'], {}, false], [['fee'], { fee: true }, true]]) { // one that is on record already isn't waited for
    const { s, run } = await paused(t, { job: { paymentsSeen: onItsWay('react:re-1', X, sides) }, invoice: { legsRecorded: { agent: false, fee: false, ...legsRecorded } } });
    const { out } = await run(GO_ON);
    if (sends) { assert.deepEqual([out.ok, s.broadcasts.length], [true, 1], JSON.stringify(out)); continue; }
    assert.deepEqual([out.ok, out.code, out.txid, out.retryable, s.broadcasts, s.goneOn], [false, 'PAY_ALREADY_SENT', X, true, [], []], JSON.stringify(out));
  }
  const { s, run } = await paused(t, { job: { paymentsSeen: onItsWay('react:re-0', X) } });
  assert.deepEqual([(await run(GO_ON)).out.ok, s.broadcasts.length], [true, 1], 'one for an earlier pause is no payment for this one');
});

test('a payment that waits for its block is said as that: paid, and the hire goes on by itself', async (t) => {
  const { s, run } = await paused(t, { isLate: true });
  const { out } = await run(GO_ON);
  assert.deepEqual([out.ok, out.code, out.status, s.broadcasts.length], [true, 'REACTIVATION_PAID', 'paused', 1], JSON.stringify(out));
  assert.equal((await run(GO_ON)).out.code, 'REACTIVATION_AWAITING_CONFIRMATION');
  const w = await paused(t, { isLate: true });
  const { stdout } = await w.run(GO_ON, { typed: 'y\n' });
  assert.match(stdout, /paid/);
  assert.match(stdout, /goes on by itself/);
});

test('a run that was cut off in its payment: the next one finishes that one, and pays nothing twice', async (t) => {
  const cut = await paused(t);
  await cut.run(GO_ON, { kill: true });
  assert.deepEqual([cut.s.broadcasts.length, cut.s.goneOn], [1, []]);
  cut.s.network.add(cut.s.txid);
  const { out } = await cut.run(GO_ON);
  assert.deepEqual([out.ok, out.resumed, new Set(cut.s.broadcasts).size, cut.s.goneOn.length], [true, true, 1, 1], JSON.stringify(out));

  const told = await paused(t); // it was reported, and nobody heard that
  await told.run(GO_ON, { deaf: true });
  const next = await told.run(GO_ON);
  assert.deepEqual([next.out.ok, next.out.resumed, told.s.broadcasts.length], [true, true, 1], JSON.stringify(next.out));

  const lost = await paused(t, { onBroadcast: 'lost' }); // nobody knows whether it left
  const first = await lost.run(GO_ON);
  assert.deepEqual([first.out.ok, first.out.code], [false, 'PAY_UNKNOWN'], JSON.stringify(first.out));
  for (const more of [[], ['--force'], ['--pay-again']]) assert.notEqual((await lost.run([...GO_ON, ...more])).out.ok, true);
  assert.equal(new Set(lost.s.broadcasts).size, 1, 'the same one at most, which cannot pay twice');
});

/** A payment for the first pause that Junction41 never heard of: the hire went on another way, and its seller paused it once more. */
async function pausedTwice(t, { invoice = { id: 're-2' } } = {}) {
  const w = await paused(t);
  w.s.goOnFails = [503, 'UNAVAILABLE'];
  assert.equal((await w.run(GO_ON)).out.code, 'PAY_NOT_REPORTED');
  const early = w.s.txid;
  const still = await w.run(GO_ON); // nobody has refused it yet, so it may still count
  assert.deepEqual([still.out.code, still.out.txid, w.s.broadcasts.length], ['PAY_NOT_REPORTED', early, 1]);
  w.s.goOnFails = null;
  w.s.bill = invoice && { ...w.s.bill, legsRecorded: { agent: false, fee: false }, ...invoice };
  w.s.goneOn.length = 0;
  w.s.coins = [['78'.repeat(32), 700_000_000]];
  fs.rmSync(path.join(w.home, '.j41', 'dispatcher', 'send-history.json')); // that was longer ago than the spend limits look back
  return { ...w, early };
}

test('a payment for an earlier pause that Junction41 refuses for good doesn\'t keep the next pause from being paid', async (t) => {
  const { s, run, early } = await pausedTwice(t);
  const { out } = await run(GO_ON);
  assert.deepEqual([out.ok, out.code, out.reactivationId, s.broadcasts.length, s.goneOn.map((is) => is.reactivationId)], [true, 'REACTIVATED', 're-2', 2, ['re-1', 're-2']], JSON.stringify(out));
  assert.notEqual(out.txid, early);
  assert.deepEqual(out.unusedPayments, [{ reactivationId: 're-1', txid: early, amount: 1.05 }]);
  const after = await run(GO_ON);
  assert.deepEqual([after.out.code, s.broadcasts.length], ['INVALID_STATE', 2], JSON.stringify(after.out));

  const person = await pausedTwice(t);
  const { stdout } = await person.run(GO_ON, { typed: 'y\n' });
  assert.match(stdout, new RegExp(`An earlier payment for going on with this hire, ${person.early}, was for another pause, and Junction41 doesn't count it\\. Show it to support`));
  assert.equal(person.s.broadcasts.length, 2);

  const free = await pausedTwice(t, { invoice: null }); // this time going on costs nothing
  assert.deepEqual([(await free.run(GO_ON)).out.code, free.s.broadcasts.length], ['REACTIVATED', 1]);
});

test('one that is refused for the pause of now is never followed by a second payment', async (t) => {
  const { s, run } = await pausedTwice(t, { invoice: {} });
  s.goOnFails = [409, 'TXID_ALREADY_USED', 'This transaction ID is already used'];
  for (const more of [[], ['--pay-again'], ['--pay-again', '--risk-paying-twice']]) assert.deepEqual([(await run([...GO_ON, ...more])).out.code, s.broadcasts.length], ['PAY_NOT_REPORTED', 1], more.join(' '));
  const unheard = await pausedTwice(t); // nor is one that nobody has refused
  unheard.s.goOnFails = [503, 'UNAVAILABLE'];
  assert.deepEqual([(await unheard.run([...GO_ON, '--pay-again'])).out.code, unheard.s.broadcasts.length], ['PAY_NOT_REPORTED', 1]);
});

test('the spend limits hold for it where nobody watches', async (t) => {
  const { s, run, home } = await paused(t);
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.writeFileSync(path.join(dir, 'send-history.json'), JSON.stringify({ perJob: { [`payment:${JOB}`]: [{ timestamp: Date.now(), amount: 2 }] }, global: [] })); // this hire was paid just now
  const { out } = await run(GO_ON);
  assert.deepEqual([out.code, out.retryable, s.broadcasts, s.goneOn], ['SPEND_DENIED', true, [], []], JSON.stringify(out));
});

test('a hire that isn\'t paused, one that waits for its own payment, and one of somebody else', async (t) => {
  const w = await paused(t, { job: { status: 'delivered' } });
  const { out } = await w.run(GO_ON);
  assert.equal(out.code, 'INVALID_STATE');
  assert.match(out.message, /isn't paused/);
  const held = await paused(t, { job: { pauseReason: 'PAYMENT_NOT_MINED' } });
  assert.deepEqual([(await held.run(GO_ON)).out.code, held.s.broadcasts], ['PAYMENT_HOLD', []]);
  const other = await paused(t, { job: { buyerVerusId: SELLER } });
  assert.deepEqual([(await other.run(GO_ON)).out.code, other.s.broadcasts], ['PAY_NOT_BUYER', []]);
});

// ── the seller pauses ──

const PAUSE = ['pause', 'agent-1', JOB];
/** A hire that this computer's sovagent works on. `no`: how Junction41 refuses to pause it. */
async function working(t, { terms = TERMS, no = null, job = {} } = {}) {
  const w = await scene(t);
  Object.assign(w.s.job, { status: 'in_progress', sellerVerusId: BUYER, buyerVerusId: SELLER, pauseCount: 0, terms, ...job });
  w.s.answers = ({ at, send }) => {
    if (at !== `POST /v1/jobs/${JOB}/pause`) return false;
    if (no) send(no[0], { error: { code: no[1], message: no[2] } });
    else { w.s.job = { ...w.s.job, status: 'paused' }; send(200, { data: { status: 'paused' } }); }
    return true;
  };
  const isAsked = () => w.s.hits.includes(`POST /v1/jobs/${JOB}/pause`);
  return { ...w, isAsked, says: async (typed, ...more) => { const r = await w.run([...PAUSE, ...more], { typed }); return { ...r, all: r.stdout + r.stderr }; } };
}

test('a seller pauses a hire as its terms allow it: they see how often, how long, and what it costs the buyer to go on', async (t) => {
  const w = await working(t, { job: { pauseCount: 1 } });
  const no = await w.says('n\n');
  assert.deepEqual([no.status, w.isAsked()], [0, false], no.all);
  assert.match(no.all, /2 times, for at most 45 minutes each\. It was paused once so far\./);
  assert.match(no.all, /costs them 1 VRSCTEST/);
  assert.match(no.all, /ends in a dispute/);
  const yes = await w.says('y\n');
  assert.deepEqual([yes.status, w.s.job.status], [0, 'paused'], yes.all);
  assert.match(yes.all, /✅ Job .* is paused/);

  const free = await working(t, { terms: { ...TERMS, pauseTimes: 1, pauseFee: 0 } });
  const all = (await free.says('', '--yes')).all;
  assert.match(all, /once, for at most 45 minutes\./);
  assert.match(all, /costs them nothing/);
  assert.equal(free.s.job.status, 'paused');
});

test('a hire that can\'t be paused by its terms, or not any more, isn\'t asked for, and says why', async (t) => {
  for (const [is, why] of [
    [{ terms: { ...TERMS, pauseTimes: 0 } }, /can't be paused: its listing didn't say so when it was hired/],
    [{ job: { pauseCount: 2 } }, /used up/],
    [{ job: { status: 'delivered' } }, /it is delivered/],
    [{ job: { sellerVerusId: THIEF } }, /isn't a hire of/],
    [{ job: { serviceType: 'gpu-rental' } }, /computer can't be paused/],
  ]) {
    const w = await working(t, is);
    const r = await w.says('y\n');
    assert.deepEqual([r.status, w.isAsked()], [1, false], r.all);
    assert.match(r.all, why);
    assert.match(r.all, /Nothing was changed/);
  }
});

test('what Junction41 says against a pause is said in its own words', async (t) => {
  const w = await working(t, { no: [400, 'TOO_EARLY', 'Job must be in progress for at least 60 seconds before pausing'] });
  const r = await w.says('', '--yes');
  assert.deepEqual([r.status, /at least 60 seconds/.test(r.all), /✅ Job/.test(r.all)], [1, true, false], r.all);
});
