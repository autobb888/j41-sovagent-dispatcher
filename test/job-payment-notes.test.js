'use strict';
/**
 * Which job a transaction paid for (src/job-payment-notes.js): what is noted, and what Junction41 is asked before a note counts.
 * What comes of it: hire-signature-wired.test.js (work), stranded-refunds-wiring.test.js and contract-refund-hold.test.js (refunds).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-payment-notes-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const DIR = path.join(HOME, '.j41', 'dispatcher');
const NOTES = path.join(DIR, 'job-payments');
const [PAID, OTHER, THIRD] = ['a1', 'a2', 'a3'].map((c) => c.repeat(32));
const [A, B] = ['job-a', 'job-b'];
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
beforeEach(() => { for (const dir of ['job-payments', 'paid-for']) fs.rmSync(path.join(DIR, dir), { recursive: true, force: true }); });

/** A program that has just started. `jobs`: what Junction41 says now, `asked`: which ones it was asked for. */
function started(jobs, { now = () => Date.UTC(2026, 11, 15), extensions = [] } = {}) {
  const at = require.resolve('../src/job-payment-notes.js');
  delete require.cache[at];
  const { noteJobPaymentsOf, jobPaymentReader, NoAnswer } = require(at);
  const asked = [];
  const client = {
    getJob: async (id) => { asked.push(id); if (jobs[id] instanceof Error) throw jobs[id]; return jobs[id] && { id, ...jobs[id] }; },
    getMyJobs: async () => ({ data: Object.entries(jobs).map(([id, job]) => ({ id, ...job })) }),
    getExtensions: async (id) => extensions.filter((e) => e.jobId === id),
  };
  noteJobPaymentsOf(client, { now });
  return { client, asked, NoAnswer, who: (...o) => jobPaymentReader(() => client, { now })(...o) };
}
const older = (text, month = '2026-11') => { fs.mkdirSync(NOTES, { recursive: true }); fs.writeFileSync(path.join(NOTES, `${month}.txt`), text); };
const lines = () => (fs.existsSync(NOTES) ? fs.readdirSync(NOTES).sort().flatMap((file) => fs.readFileSync(path.join(NOTES, file), 'utf8').split('\n').filter(Boolean)) : []);
const seen = (txid) => ({ paymentsSeen: [{ txid, leg: 'hire:x', side: 'labour' }] });
const unplaced = (txid) => ({ paymentAmbiguities: [{ txid, legs: ['hire:x'], reason: 'extra' }] });
const twice = (txid, status) => ({ payment: { txid: OTHER, paidTwice: [{ txid, part: 'seller', status }] } });

test('only what is on record is noted: nothing that was only seen, that nobody could place, or that is owed back', async () => {
  for (const job of [seen(PAID), unplaced(PAID), twice(PAID, 'owed')]) await started({ [A]: job }).client.getMyJobs();
  assert.deepEqual(lines(), [`${OTHER} ${A}`]);
  await started({ [A]: twice(THIRD, 'refunded') }).client.getMyJobs();
  await started({ [A]: { payment: { txid: PAID.toUpperCase(), platformFeeTxid: null } } }).client.getJob(A);
  assert.deepEqual(lines().sort(), [`${PAID} ${A}`, `${OTHER} ${A}`, `${THIRD} ${A}`]);
});

test('a note of an older version, in both wrong forms: Junction41 is asked once, the note is taken back, and nobody is held', async () => {
  for (const job of [seen(PAID), unplaced(PAID), twice(PAID, 'owed')]) {
    for (const month of ['2024-02', '2026-12']) {
      fs.rmSync(NOTES, { recursive: true, force: true });
      older(`\n${OTHER} ${B}\n${PAID} ${A}`, month);
      const s = started({ [A]: job, [B]: { payment: { txid: PAID } } });
      assert.deepEqual([await s.who(PAID, 0, B), s.asked], [null, [A]]);
      const next = started({ [A]: job });
      assert.deepEqual([await next.who(PAID, 0, B), await next.who(PAID, 0), next.asked], [null, null, []]);
    }
  }
  older(`\n${PAID} ?`);
  assert.equal(await started({}).who(PAID, 0, B), null, 'one that names no job holds nothing');
});

test('on record for two jobs: each finds the other, whichever was read first', async () => {
  const both = { [A]: { payment: { txid: PAID } }, [B]: { payment: { txid: PAID } } };
  for (const order of [[A, B], [B, A]]) {
    fs.rmSync(NOTES, { recursive: true, force: true });
    const s = started(both);
    for (const id of [...order, ...order]) await s.client.getJob(id);
    assert.equal(lines().length, 2, 'noted once for each');
    assert.deepEqual([await s.who(PAID, 0, A), await s.who(PAID, 0, B)], [B, A]);
    assert.ok([A, B].includes(await s.who(PAID, 0)), 'and a contract finds one of them');
  }
  const more = started({ [A]: {} }, { extensions: [{ id: 'e', jobId: A, agentTxid: OTHER, feeTxid: PAID }] });
  assert.equal(await more.who(PAID, 0, B), A, 'paid for more time of that one');
});

test('it is on record there again later: noted again, and it counts again', async () => {
  older(`\n${PAID} ${A}`);
  const jobs = { [A]: {} };
  const s = started(jobs);
  for (let i = 0; i < 2; i += 1) { // in the same program
    jobs[A] = {};
    assert.equal(await s.who(PAID, 0, B), null);
    jobs[A] = { payment: { txid: PAID } };
    await s.client.getJob(A);
    assert.equal(await s.who(PAID, 0, B), A);
  }
});

test('no answer is no answer: it is asked again. One that this sovagent isn\'t told of stands', async () => {
  older(`\n${PAID} ${A}`);
  const jobs = { [A]: new Error('503') };
  const s = started(jobs);
  await assert.rejects(s.who(PAID, 0, B), (e) => e instanceof s.NoAnswer && /job-a \(503\)/.test(e.message));
  jobs[A] = undefined;
  await assert.rejects(s.who(PAID, 0, B), s.NoAnswer);
  for (const statusCode of [403, 404]) {
    jobs[A] = Object.assign(new Error('no'), { statusCode });
    assert.equal(await s.who(PAID, 0, B), A);
  }
  assert.equal(lines().length, 1);
  jobs[A] = {};
  assert.equal(await s.who(PAID, 0, B), null);
});

test('a job that began here with this payment keeps it, whatever Junction41 says of that one now', async () => {
  older(`\n${PAID} ${A}\n${OTHER} ${A}\n${THIRD} ${A}`);
  fs.mkdirSync(path.join(DIR, 'paid-for'), { recursive: true });
  const began = (word) => fs.writeFileSync(path.join(DIR, 'paid-for', `${A}.json`), JSON.stringify({ v: 1, ...word }));
  began({ txid: PAID, by: 'node', onTop: { e: { txid: OTHER, by: 'node' }, f: { txid: THIRD, by: 'owner' } } });
  const s = started({ [A]: {} });
  assert.deepEqual([await s.who(PAID, 0, B), await s.who(OTHER, 0, B), s.asked], [A, A, []]);
  assert.equal(await s.who(THIRD, 0, B), null, 'that one began at the owner\'s word, without its payment');
});
