'use strict';
/** `buyer empty` as somebody runs it: when nothing goes, or not yet. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { acquireFileLock, releaseFileLock } = require('../src/file-lock');
const { EVE, I } = require('./helpers/buying-world');
const { shop, bought, disputed, refused, read, at } = require('./helpers/empty-buyer');

test('nothing goes while something that it bought is open, and what is open is named. A hire that is over and only waits for its files is no reason', async (t) => {
  const w = await shop(t);
  bought(w, 'a', { state: 'completed' });
  bought(w, 'b', { buyerAgent: 'another' });
  const open = bought(w, 'c', { state: 'placed' });
  const out = await refused(w, new RegExp(open), '--yes');
  assert.doesNotMatch(out, /pur_a|pur_b/);
  fs.rmSync(path.join(w.dir, 'purchases'), { recursive: true });
  bought(w, 'd', { state: 'working', todo: 'follow', isDone: true }); // over and paid: only its files aren't here yet
  const open6 = ['requested', 'accepted', 'in_progress', 'paused', 'rework', 'delivered'];
  w.jobs = open6.map((status) => ({ id: `job-${status}`, status }));
  await refused(w, new RegExp(open6.map((status) => `job-${status}`).join('.*')), '--yes');
  for (const none of [null, undefined]) {
    w.jobs = none;
    await refused(w, /Junction41 doesn't say/, '--yes');
  }
  w.jobs = [{ id: 'job-1', status: 'completed' }, { id: 'job-2', status: 'cancelled' }];
  assert.equal((await w.run('buyer', 'empty', 'newbie', '--yes')).code, 0);
});

test('a complaint that waits for the seller however long it takes stops nothing: the money goes, and it is said what stays open and what to do when money comes back', async (t) => {
  const w = await shop(t, { typed: ['y'] });
  w.jobs = [disputed(w, 'job-1'), disputed(w, 'job-2')];
  w.jobs.push({ id: 'job-3', status: 'delivered' });
  const no = await refused(w, /may have to pay for it: job job-3 \(delivered\)\. Run this again when it is over\. Nothing was sent/, '--yes');
  assert.doesNotMatch(no, /job-1|job-2|complaint/);
  w.jobs.pop();
  const { code, out } = await w.run('buyer', 'empty', 'newbie');
  assert.equal(code, 0, out);
  assert.deepEqual(w.sent.map((s) => s.to), [[['bob', 499_990_000]]]);
  const said = /Your complaints about job-1 and job-2 stay open until the sellers answer them\. Money that comes back then comes to newbie: run this command again after that\./;
  assert.match(out.split('(y/N)')[0], said, 'before the yes');
  assert.doesNotMatch(out, /dispute-withdraw|takes? it back frees/);

  // With nothing left there, one that is open is still named.
  w.coins = [];
  fs.rmSync(path.join(w.own, 'wallet-pending.json'), { force: true });
  w.jobs = [disputed(w, 'job-1')];
  assert.match((await w.run('buyer', 'empty', 'newbie', '--yes')).out, /Nothing lies at newbie[^]*Your complaint about job-1 stays open until the seller answers it\. Money that comes back then comes to newbie: run this command again after that\./);
});

test('every other complaint stops it, without advice to take one back', async (t) => {
  const w = await shop(t);
  const other = {
    'nothing was delivered': { job: { delivery: null } },
    'promised work didn\'t come': { outcome: 'work_missing' },
    'the seller answered: money back': { action: 'refund' },
    'the seller answered: once more, and the buyer is to say yes': { deadline_owner: 'buyer' },
    'the seller complained': { raised_by: EVE },
    'the seller still has time': { deadline_passed: false, deadline_at: '2099-01-01T00:00:00.000Z' },
    'it cost nothing': { job: { amount: 0 } },
    'the payment isn\'t there yet': { job: { payment: { verified: false } } },
    'Junction41 checked the data': { check: { result: 'fits' } },
  };
  for (const [what, is] of Object.entries(other)) {
    w.jobs = [disputed(w, 'job-1', is), disputed(w, 'job-2')];
    const out = await refused(w, /may have to pay for it: job job-1 \(disputed\)\. Run this again when it is over\. Nothing was sent/, '--yes');
    assert.doesNotMatch(out, /complaint|dispute-withdraw|job-2/, what);
  }
  w.jobs = [disputed(w, 'job-2'), disputed(w, 'job-9')];
  delete w.j41.more['GET /v1/jobs/job-9/dispute'];
  await refused(w, /Junction41 doesn't say now whether something that newbie bought is still open/, '--yes');
});

test('the same goes for what a program bought; and while more has to be paid for it, it stops', async (t) => {
  const w = await shop(t);
  w.jobs = [disputed(w, 'job-1', { raised_by: EVE })];
  const its = { state: 'disputed', jobId: 'job-1' };
  const first = bought(w, 'e', { ...its, reason: 'seller_complained' });
  assert.doesNotMatch(await refused(w, new RegExp(`${first} \\(disputed\\)`), '--yes'), /complaint/);
  w.jobs = [disputed(w, 'job-1')];
  bought(w, 'e', { ...its, complaint: { at: '2026-12-20T10:00:00.000Z' }, more: { what: 'rework', amount: '1' } });
  assert.doesNotMatch(await refused(w, new RegExp(`${first} \\(disputed\\)`), '--yes'), /take its own complaint back/);
  w.jobs = []; // Junction41 doesn't have it in its list of disputes any more
  bought(w, 'e', { ...its, complaint: { at: '2026-12-20T10:00:00.000Z' } });
  await refused(w, new RegExp(`${first} \\(disputed\\)`), '--yes');
  w.jobs = [disputed(w, 'job-1')];
  const { code, out } = await w.run('buyer', 'empty', 'newbie', '--yes');
  assert.equal(code, 0, out);
  assert.match(out, new RegExp(`Your complaint about ${first} stays open until the seller answers it`));
});

test('all of its open jobs are looked at, however many wait for an answer', async (t) => {
  const w = await shop(t);
  const all = [...Array.from({ length: 100 }, (_, i) => ({ id: `job-${i}`, status: 'disputed' })), { id: 'job-last', status: 'in_progress' }];
  w.j41.more['GET /v1/me/jobs'] = (_, req) => {
    const asked = new URL(req.url, 'http://x').searchParams;
    const from = Number(asked.get('offset') ?? 0);
    return [200, { data: all.slice(from, from + 100) }];
  };
  await refused(w, /job job-last \(in_progress\)/, '--yes');
});

test('nothing goes while a payment is on its way or is leaving, and which one is said', async (t) => {
  const w = await shop(t);
  const file = path.join(w.own, 'wallet-pending.json');
  const [txid, small] = ['ab'.repeat(32), 'cd'.repeat(32)];
  fs.writeFileSync(file, JSON.stringify({ txid, at: Date.now(), kind: 'hire-pay', what: 'job j-17' }));
  await refused(w, new RegExp(`job j-17.*${txid}`), '--yes');
  // Under 2 coins the stamp goes as soon as the payment is seen, and its change isn't there before a block has it.
  fs.writeFileSync(file, JSON.stringify({ txid: small, at: Date.now(), amount: 1, what: 'job j-18' }));
  w.j41.more[`GET /v1/tx/status/${small}`] = () => [200, { data: { txid: small, confirmations: 0 } }];
  await refused(w, new RegExp(`job j-18.*${small}`), '--yes');
  await refused(w, new RegExp(small), '--yes');
  w.j41.more[`GET /v1/tx/status/${small}`] = () => [200, { data: { txid: small, confirmations: 1 } }];

  const lock = await acquireFileLock(`${file}.lock`, { timeoutMs: 1000, staleMs: 500 });
  await refused(w, /leaving/, '--yes');
  releaseFileLock(`${file}.lock`, lock);
  assert.equal((await w.run('buyer', 'empty', 'newbie', '--yes')).code, 0);
});

test('no program can pay beside it, from the question to the end, and afterwards it can', async (t) => {
  let during;
  const lockOf = () => path.join(w.own, 'wallet-pending.json.lock');
  const w = await shop(t, { typed: [async () => { during = await acquireFileLock(lockOf(), { timeoutMs: 200, staleMs: 100 }); return 'y'; }] });
  assert.equal((await w.run('buyer', 'empty', 'newbie')).code, 0);
  assert.equal(during, null);
  const after = await acquireFileLock(lockOf(), { timeoutMs: 200, staleMs: 100 });
  assert.ok(after);
  releaseFileLock(lockOf(), after);
});

test('what changed while the question stood is looked at again', async (t) => {
  const w = await shop(t, { typed: [() => { w.onChain[I] = { revocationauthority: EVE, recoveryauthority: EVE }; return 'y'; }, () => { bought(w, 'd', {}); return 'y'; }] });
  await refused(w, /changed/);
  await refused(w, /pur_d/);
});

test('a payment of which nobody knows whether it left keeps the next one waiting, and one that was refused doesn\'t', async (t) => {
  const w = await shop(t);
  let tried;
  w.j41.more['POST /v1/tx/broadcast'] = ({ rawhex }) => {
    w.j41.more[`GET /v1/tx/status/${read(rawhex).txid}`] = () => [404, { error: { code: 'TX_NOT_FOUND', message: 'not there' } }];
    return [400, { error: { code: 'TX_REJECTED', message: 'Transaction rejected by the network' } }];
  };
  const no = await w.run('buyer', 'empty', 'newbie', '--yes');
  assert.deepEqual([no.code, w.stamp()], [1, null], no.out);
  assert.match(no.out, /didn't take a payment of 4\.9999 VRSCTEST.*lies where it lay/);
  w.j41.more['POST /v1/tx/broadcast'] = ({ rawhex }) => { tried = read(rawhex).txid; return [200, { data: {} }]; };
  const { code, out } = await w.run('buyer', 'empty', 'newbie', '--yes');
  assert.equal(code, 1);
  assert.match(out, new RegExp(`${tried}.*isn't known`));
  assert.equal(w.stamp().txid, tried);
});

test('it is only for one that buys, and the other ways out of its wallet name it', async (t) => {
  const w = await shop(t);
  assert.match((await w.run('buyer', 'empty', 'nobody', '--yes')).out, /no nobody here/);
  const other = await shop(t);
  other.keep({ role: undefined });
  await refused(other, /doesn't only buy/, '--yes');
  await w.stands('agent-2');
  for (const args of [['wallet', 'send', 'newbie', 'agent-2', '1', '--yes'], ['wallet', 'sweep', 'newbie', '--yes']]) {
    const { out } = await w.run(...args);
    assert.match(out, /j41-dispatcher buyer empty newbie/, args.join(' '));
  }
  assert.match((await w.run('wallet', 'send', 'agent-2', 'newbie', '1', '--yes')).out, new RegExp(`a payment that needs it brings the rest to ${I}, where it pays from`));
  assert.deepEqual(w.sent, []);
});
