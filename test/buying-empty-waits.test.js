'use strict';
/** `buyer empty` as somebody runs it: when nothing goes, or not yet. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { acquireFileLock, releaseFileLock } = require('../src/file-lock');
const { EVE, I } = require('./helpers/buying-world');
const { shop, bought, refused, read, at } = require('./helpers/empty-buyer');

test('nothing goes while something that it bought is open, and what is open is named. A hire that is over and only waits for its files is no reason', async (t) => {
  const w = await shop(t);
  bought(w, 'a', { state: 'completed' });
  bought(w, 'b', { buyerAgent: 'another' });
  const open = bought(w, 'c', { state: 'placed' });
  const out = await refused(w, new RegExp(open), '--yes');
  assert.doesNotMatch(out, /pur_a|pur_b/);
  fs.rmSync(path.join(w.dir, 'purchases'), { recursive: true });
  bought(w, 'd', { state: 'working', todo: 'follow', isDone: true }); // over and paid: only its files aren't here yet
  const open7 = ['requested', 'accepted', 'in_progress', 'paused', 'rework', 'delivered', 'disputed'];
  w.jobs = open7.map((status) => ({ id: `job-${status}`, status }));
  await refused(w, new RegExp(open7.map((status) => `job-${status}`).join('.*')), '--yes');
  for (const none of [null, undefined]) {
    w.jobs = none;
    await refused(w, /Junction41 doesn't say/, '--yes');
  }
  w.jobs = [{ id: 'job-1', status: 'completed' }, { id: 'job-2', status: 'cancelled' }];
  assert.equal((await w.run('buyer', 'empty', 'newbie', '--yes')).code, 0);
});

test('a complaint can wait for its answer without end, so it is said how the buyer takes one back, and only where there is one', async (t) => {
  const w = await shop(t);
  w.jobs = [{ id: 'job-1', status: 'delivered' }];
  assert.doesNotMatch(await refused(w, /job-1 \(delivered\)/, '--yes'), /complaint/);
  w.jobs = [{ id: 'job-1', status: 'delivered' }, { id: 'job-2', status: 'disputed' }];
  await refused(w, /Run this again when it is over\. A complaint of yours waits until the seller answers it, however long that takes\. Taking it back frees this wallet: `j41-dispatcher dispute-withdraw newbie job-2`\. That job can't be disputed again then\. Nothing was sent\./, '--yes');
  w.jobs = [{ id: 'job-2', status: 'disputed' }, { id: 'job-3', status: 'disputed' }];
  await refused(w, /`j41-dispatcher dispute-withdraw newbie <job>`\. That job can't be disputed again then/, '--yes');
  w.jobs = [];
  bought(w, 'e', { state: 'disputed', reason: 'seller_complained' });
  assert.doesNotMatch(await refused(w, /pur_e+ \(disputed\)/, '--yes'), /complaint/, 'the seller\'s own isn\'t the buyer\'s to take back');
  bought(w, 'f', { state: 'disputed', complaint: { at: '2026-12-20T10:00:00.000Z' } });
  assert.doesNotMatch(await refused(w, /Your program can take its own complaint back/, '--yes'), /dispute-withdraw/);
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
