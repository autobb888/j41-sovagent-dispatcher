'use strict';
/** `--request-id` of a hire from before every hire was sealed: the same command again finds it, wherever the first one ended. And the texts of a command that come from a file. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequests, orderedBefore } = require('../src/hire-requests');
const { textOption } = require('../src/text-option');

const wish = { sellerVerusId: 'iSeller', serviceId: 'svc-1', amount: 2, currency: 'VRSCTEST', description: 'Translate this.' };
const folder = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'requests-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

/** What the version before wrote down of an order that Junction41 can read: a hash of it, and the job, or which jobs there were before. */
const written = (order, more) => ({ order: createHash('sha256').update(JSON.stringify(order)).digest('hex'), ...more });

/** Junction41 with the jobs of one buyer, and what stands here for the number a-1. */
function shop(dir, doc) {
  const requests = createRequests(dir);
  const s = { jobs: [{ ...wish, id: 'old', status: 'completed' }, { ...wish, id: 'mine', status: 'accepted' }], known: [], asked: 0, requests };
  s.find = (more = {}) => orderedBefore(requests, {
    id: 'a-1', wish: { ...wish, ...more }, onKnown: (id) => s.known.push(id), getJob: async (id) => structuredClone(s.jobs.find((j) => j.id === id)),
    mine: async () => { s.asked += 1; return structuredClone(s.jobs); },
  });
  return requests.hold('a-1', () => doc && requests.write('a-1', doc)).then(() => s);
}

test('an order of the version before is found again by its number: by its job, or among the newest ones where that run ended before it heard of it', async (t) => {
  const s = await shop(folder(t), written(wish, { jobId: 'mine' }));
  const { job, isAgain } = await s.find();
  assert.deepEqual([job.id, job.status, isAgain, s.known, s.asked], ['mine', 'accepted', true, ['mine'], 0]);

  const dir = folder(t);
  const gone = await shop(dir, written(wish, { before: ['old'] }));
  const found = await gone.find();
  assert.deepEqual([found.job.id, found.isAgain, gone.known, gone.asked], ['mine', true, [null], 1], 'an older hire with the same terms isn\'t taken for it');
  assert.equal((await gone.find()).job.id, 'mine');
  assert.equal(gone.asked, 1, 'from then on it is known');
});

test('another order with that number is refused, and nothing is forgotten for it', async (t) => {
  const s = await shop(folder(t), written(wish, { jobId: 'mine' }));
  for (const more of [{ amount: 3 }, { description: 'Something else.' }, { serviceId: 'svc-2' }]) await assert.rejects(s.find(more), { code: 'REQUEST_ID_USED' });
  assert.equal((await s.find()).job.id, 'mine');
});

test('a buyer whose account asked for Junction41\'s SovGuard finds their order, too: that stood in it without being typed', async (t) => {
  const s = await shop(folder(t), written({ ...wish, sovguardEnabled: true }, { before: ['old'] }));
  assert.equal((await s.find()).job.id, 'mine');
});

test('a number that nothing was ordered with is free: none was written down, or the order never got there', async (t) => {
  assert.equal(await (await shop(folder(t))).find(), null);
  const s = await shop(folder(t), written(wish, { before: ['old', 'mine'] }));
  assert.deepEqual([await s.find(), s.requests.read('a-1')], [null, null]);
  for (const other of [{ amount: 3 }, { currency: 'BTC' }, { sellerVerusId: 'iOther' }, { serviceId: 'svc-2' }, { description: 'Something else.' }]) {
    const x = await shop(folder(t), written(wish, { before: ['old'] }));
    Object.assign(x.jobs[1], other);
    assert.equal(await x.find(), null, `a job with ${JSON.stringify(other)} isn't that order`);
  }
});

test('a file that can\'t be read is no free number', async (t) => {
  const dir = folder(t);
  const s = await shop(dir, written(wish, { jobId: 'mine' }));
  const [file] = fs.readdirSync(path.join(dir, 'hire-requests')).filter((f) => f.endsWith('.json'));
  fs.writeFileSync(path.join(dir, 'hire-requests', file), '{');
  await assert.rejects(s.find(), { code: 'REQUESTS_DAMAGED' });
});

test('two programs with the same number at once find the same hire', async (t) => {
  const s = await shop(folder(t), written(wish, { before: ['old'] }));
  const both = await Promise.all([s.find(), s.find()]);
  assert.deepEqual([both.map((b) => b.job.id), s.asked], [['mine', 'mine'], 1]);
});

test('a text from the command line, a file or standard input', (t) => {
  const dir = folder(t);
  const file = path.join(dir, 'text');
  fs.writeFileSync(file, 'Eén regel.\nNog een.\n');
  assert.equal(textOption({}, 'private-note'), undefined);
  assert.equal(textOption({ privateNote: 'x\n' }, 'private-note'), 'x\n');
  assert.equal(textOption({ privateNoteFile: file }, 'private-note'), 'Eén regel.\nNog een.');
  const script = `process.stdout.write(require(${JSON.stringify(require.resolve('../src/text-option'))}).textOption({ messageFile: '-' }, 'message'))`;
  assert.equal(execFileSync(process.execPath, ['-e', script], { input: 'typed\n', encoding: 'utf8' }), 'typed');
  const refuses = (options, why) => assert.throws(() => textOption(options, 'message'), (e) => e.code === 'TEXT_OPTION' && why.test(e.message));
  refuses({ message: 'x', messageFile: file }, /not both/);
  refuses({ messageFile: path.join(dir, 'none') }, /ENOENT/);
  fs.writeFileSync(file, Buffer.from([0xff, 0xfe, 0x41]));
  refuses({ messageFile: file }, /UTF-8/);
  fs.writeFileSync(file, 'x'.repeat(256 * 1024 + 1));
  refuses({ messageFile: file }, /256 KB/);
});
