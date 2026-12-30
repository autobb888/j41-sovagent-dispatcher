'use strict';
/** `wallet pass-on` as somebody runs it: how much of what a sovagent earned goes to whom, what stays, and when nothing goes. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { lessKept } = require('../src/wallet-pass-on');
const { BOB, EVE, I } = require('./helpers/buying-world');
const { shop, bought, disputed, at, FEE, R } = require('./helpers/empty-buyer');
const { mixed } = require('./helpers/mixed-coins');

const KEEP = 1_000_000; // 100 writes, as the fee tank wants them
/** `newbie` sells, and has earned `coins`. `w.complaints`: the disputes that Junction41 has of its hires, by job. */
async function seller(t, o) {
  const w = await shop(t, o);
  w.keep({ role: undefined });
  w.complaints = {};
  const ofBuyer = w.j41.more['GET /v1/me/jobs'];
  w.j41.more['GET /v1/me/jobs'] = (body, req) => {
    const asked = new URL(req.url, 'http://x').searchParams;
    if (asked.get('role') !== 'seller') return ofBuyer(body, req);
    if (!w.complaints) return [500, { error: { code: 'X', message: 'no' } }];
    return [200, { data: asked.get('status') === 'disputed' ? Object.keys(w.complaints).map((id) => ({ id, status: 'disputed', amount: 2, currency: 'VRSCTEST' })) : [] }];
  };
  w.passOn = (...more) => w.run('wallet', 'pass-on', 'newbie', ...more);
  w.complain = (id, dispute) => { w.complaints[id] = dispute; w.j41.more[`GET /v1/jobs/${id}/dispute`] = () => (dispute ? [200, { dispute: { id: 'd-1', ...dispute } }] : [404, { error: { code: 'NOT_FOUND', message: 'none' } }]); };
  return w;
}
const refused = async (w, why, ...more) => {
  const { code, out } = await w.passOn(...more);
  assert.deepEqual([code, w.sent], [1, []], out);
  assert.match(out, why);
  assert.match(out, /[Nn]othing was sent|nothing was signed/);
  return out;
};
const sentOf = (w) => w.sent.map((s) => s.to);

test('what was earned goes to the one that can take it back, less what stays for the chain\'s fees, and that is said before', async (t) => {
  let before;
  const w = await seller(t, { typed: [() => { before = w.sent.length; return 'y'; }], coins: [300_000_000, 199_990_000, 70_000] });
  w.coins.push(...at(w.rig.facts('newbie').address, 2_000_000, 400_000_000)); // its fee tank
  const { code, out } = await w.passOn();
  assert.equal(code, 0, out);
  assert.equal(before, 0, 'nothing leaves before the yes');
  assert.deepEqual(w.sent.map(({ in: n, to, last }) => [n, to, last]), [[2, [['bob', 500_060_000 - FEE - KEEP], ['itself', KEEP - 70_000]], 760]], 'the smallest piece stays, and the change makes up what is missing');
  const [said, after] = out.split('(y/N)');
  assert.match(said, /4\.9905 VRSCTEST go from newbie to bob\.VRSCTEST@/);
  assert.ok(said.includes(BOB), out);
  assert.match(said, /network keeps 0\.0001, and 0\.01 stay/);
  assert.ok(after.includes(w.sent[0].txid));
  assert.equal(w.stamp().txid, w.sent[0].txid, 'the next payment waits for this one');
  assert.equal(fs.existsSync(path.join(w.own, 'wallet-pending.json.lock')), false);
});

test('--keep says how much stays, and what is no amount is refused', async (t) => {
  const w = await seller(t);
  for (const wrong of ['lots', '-1', '1.000000001', '']) await refused(w, /--keep says how much stays/, '--yes', `--keep=${wrong}`);
  assert.equal((await w.passOn('--yes', '--keep', '0.5')).code, 0);
  fs.rmSync(path.join(w.own, 'wallet-pending.json'));
  assert.equal((await w.passOn('--yes', '--keep', '0')).code, 0);
  assert.deepEqual(sentOf(w), [[['bob', 450_000_000 - FEE], ['itself', 50_000_000]], [['bob', 500_000_000 - FEE]]]);
  fs.rmSync(path.join(w.own, 'wallet-pending.json'));
  w.sent.length = 0;
  for (const keep of ['5', '4.99990001', '7000']) {
    const { code, out } = await w.passOn('--yes', '--keep', keep);
    assert.deepEqual([code, w.sent], [0, []], out);
    assert.match(out, /Nothing lies at newbie that could go, beside the [\d.]+ VRSCTEST that stay/);
  }
});

test('what stays comes off the largest piece, and off as many as it takes; never less stays', () => {
  const piece = (sats) => ({ utxos: [], sats: sats - FEE });
  const go = (pieces, keep) => lessKept(pieces.map(piece), keep).map((p) => p.sats);
  assert.deepEqual(go([5e7, 1e6], 0), [5e7 - FEE, 1e6 - FEE]);
  assert.deepEqual(go([5e7, 1e6], 3e7), [2e7 - FEE, 1e6 - FEE]);
  assert.deepEqual(go([5e7, 1e6], 5.05e7), [5e5 - FEE]);
  assert.deepEqual(go([5e7, 1e6], 5e7), [1e6 - FEE], 'the first stays as it is');
  assert.deepEqual(go([5e7, 1e6], 5.1e7), []);
  for (let keep = 0; keep < 5.2e7; keep += 777_777) {
    const pieces = [5e7, 1e6];
    const gone = go(pieces, keep).reduce((sum, sats) => sum + sats + FEE, 0);
    assert.ok(5.1e7 - gone >= Math.min(keep, 5.1e7), String(keep));
  }
});

test('more pieces than one payment takes go in several, and one that holds another currency too stays where it is', async (t) => {
  const w = await seller(t, { coins: Array(51).fill(1_000_000) });
  w.coins.push(mixed(I, 900_000_000));
  const { code, out } = await w.passOn('--yes');
  assert.equal(code, 0, out);
  assert.deepEqual(w.sent.map((s) => [s.in, s.to]), [[49, [['bob', 49_000_000 - FEE]]], [1, [['bob', 1_000_000 - FEE]]]], 'one of a million stays');
  assert.match(out, /2 transactions/);
  assert.match(out, /9 VRSCTEST stay where they are/);
  w.coins = [mixed(I, 900_000_000)];
  w.sent.length = 0;
  fs.rmSync(path.join(w.own, 'wallet-pending.json'));
  const none = await w.passOn('--yes');
  assert.deepEqual([none.code, w.sent], [0, []], none.out);
  assert.match(none.out, /9 VRSCTEST stay where they are/);
});

test('--yes is a yes only to the VerusID that was noted here, and a note is no word of the chain', async (t) => {
  for (const noted of [EVE, undefined]) {
    const w = await seller(t, { typed: ['n', 'y'] });
    w.keep({ role: undefined, takenBackBy: noted && { revoker: BOB, recoverer: noted } });
    await refused(w, /Look twice/, '--yes');
    assert.equal((await w.passOn('--yes')).code, 0);
    assert.deepEqual([w.questions.length, sentOf(w)[0][0][0]], [2, 'bob']);
  }
  const alone = await seller(t);
  alone.keep({ role: undefined, takenBackBy: undefined });
  assert.doesNotMatch(await refused(alone, /Nobody answered/, '--yes'), /pass --yes/);
  await refused(await seller(t, { typed: [''] }), /It stays where it is/);
});

test('where nobody can take it back nothing goes, and the command that says who can is named', async (t) => {
  const w = await seller(t, { owner: null, typed: [R, 'y'] });
  await refused(w, /Nobody can take newbie back.*j41-dispatcher set-authorities newbie --revoke .* --recover/s);
  w.onChain[I] = { revocationauthority: I, recoveryauthority: BOB };
  await refused(w, /Nobody can take newbie back/, '--yes');
  w.onChain[I] = { revocationauthority: BOB, recoveryauthority: BOB };
  w.onChain[BOB] = { flags: 0x8000 };
  await refused(w, /bob\.VRSCTEST@ is revoked/, '--yes');
  w.tipAge = 7200;
  await refused(w, /more than an hour ago/, '--yes');
  assert.equal(w.questions.length, 0, 'nobody is asked for an address');
});

test('nothing goes while it owes a refund, by the files here or by Junction41', async (t) => {
  const w = await seller(t);
  const [ledger, locks] = [path.join(w.dir, 'pending-refunds.json'), path.join(w.dir, 'refund-locks')];
  const entry = (more) => ({ agentInfoId: 'newbie', status: 'approved', refundAmount: 1, buyerAddress: EVE, orphan: { currency: 'VRSCTEST' }, ...more });
  const write = (entries) => fs.writeFileSync(ledger, JSON.stringify(entries));
  for (const status of ['pending_approval', 'approved', 'needs_review']) {
    write({ 'job-7': entry({ status }) });
    await refused(w, /newbie owes money back, .*job-7.*j41-dispatcher refunds list/, '--yes');
  }
  write({});
  fs.mkdirSync(locks, { recursive: true });
  fs.writeFileSync(path.join(locks, 'job-8.inflight.json'), JSON.stringify({ jobId: 'job-8', amount: 1 })); // one that may have left, and nobody knows whose
  await refused(w, /job-8/, '--yes');
  fs.rmSync(locks, { recursive: true });
  fs.writeFileSync(ledger, '{');
  await refused(w, /Whether newbie owes a refund isn't known/, '--yes');

  // Agreed while no dispatcher ran, so it is in no file here.
  write({ 'job-9': entry({ status: 'rejected' }), 'job-10': entry({ agentInfoId: 'another' }) });
  w.complain('job-11', { action: 'refund', refund_percent: 50 });
  await refused(w, /owes money back.*job-11/, '--yes');
  w.complaints = null;
  await refused(w, /Junction41 doesn't say now whether newbie owes a refund/, '--yes');

  // A no of the owner, somebody else's, one that is paid, and a complaint that isn't answered hold nothing up.
  w.complaints = {};
  w.complain('job-9', { action: 'refund', refund_percent: 50 });
  w.complain('job-12', { action: 'refund', refund_percent: 50, refund_txid: 'ab'.repeat(32) });
  w.complain('job-13', { action: 'pending' });
  w.complain('job-14', null);
  bought(w, 'd', { state: 'working', todo: 'follow', isDone: true }); // over and paid: only its files aren't here yet
  const { code, out } = await w.passOn('--yes');
  assert.equal(code, 0, out);
});

test('a complaint of its own about something that it bought, which the seller doesn\'t answer, stops nothing; what it owes itself does as before', async (t) => {
  const w = await seller(t);
  w.jobs = [disputed(w, 'job-1')];
  w.complain('job-7', { action: 'refund', refund_percent: 100 });
  assert.doesNotMatch(await refused(w, /newbie owes money back[^]*job-7/, '--yes'), /job-1/);
  w.complaints = {};
  w.jobs = [disputed(w, 'job-1'), disputed(w, 'job-2', { raised_by: I, job: { sellerVerusId: I } })]; // it hired itself: the answer is its own to give
  assert.doesNotMatch(await refused(w, /may have to pay for it: job job-2 \(disputed\)\. Run this again/, '--yes'), /job-1|complaint/);
  w.jobs.pop();
  const { code, out } = await w.passOn('--yes');
  assert.equal(code, 0, out);
  assert.match(out, /Your complaint about job-1 stays open until the seller answers it\. Money that comes back then comes to newbie: run this command again after that\./);
  assert.equal(w.sent.length, 1);
});

test('nothing goes while a payment is on its way or something that it bought is open, and what changed while the question stood is looked at again', async (t) => {
  const w = await seller(t, { typed: [
    () => { w.onChain[I] = { revocationauthority: EVE, recoveryauthority: EVE }; return 'y'; },
    () => { fs.writeFileSync(path.join(w.dir, 'pending-refunds.json'), JSON.stringify({ 'job-7': { agentInfoId: 'newbie', status: 'approved', refundAmount: 1 } })); return 'y'; },
  ] });
  const stamp = path.join(w.own, 'wallet-pending.json');
  fs.writeFileSync(stamp, JSON.stringify({ txid: 'ab'.repeat(32), at: Date.now(), kind: 'hire-pay', what: 'job j-17' }));
  await refused(w, /job j-17/, '--yes');
  fs.rmSync(stamp);
  const open = bought(w, 'c', { state: 'placed' });
  await refused(w, new RegExp(open), '--yes');
  fs.rmSync(path.join(w.dir, 'purchases'), { recursive: true });
  await refused(w, /changed meanwhile/);
  await refused(w, /job-7/);
  assert.equal(w.questions.length, 2);
});

test('while nobody says how far the chain is, nothing is signed', async (t) => {
  const w = await seller(t);
  w.j41.more['GET /v1/tx/info'] = () => [200, { data: {} }];
  await refused(w, /How far the chain is couldn't be found out/, '--yes');
  assert.equal(w.stamp(), null);
});

test('it is for a sovagent of one\'s own that sells, and takes no other option', async (t) => {
  const w = await seller(t);
  for (const option of ['--dry-run', '--all', '--json', '--force', '--allow-drain']) await refused(w, new RegExp(`pass-on.*${option}`), '--yes', option);
  assert.match((await w.run('wallet', 'pass-on', 'nobody', '--yes')).out, /There is no nobody here/);
  assert.match((await w.run('wallet', 'pass-on', '--yes')).out, /wallet list/);
  assert.match((await w.run('wallet', 'pass-on', R, '--yes')).out, /There is no R/);
  w.keep({ role: 'buyer' });
  await refused(w, /j41-dispatcher buyer empty newbie/, '--yes');
  w.keep({ role: undefined });
  fs.writeFileSync(path.join(w.own, 'guest.json'), '{}');
  await refused(w, /j41-dispatcher guest pass-on newbie/, '--yes');
  assert.deepEqual(w.sent, []);
});
