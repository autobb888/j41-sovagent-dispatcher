'use strict';
/** `--request-id` of a hire that Junction41 can read: the same command again makes no second one, wherever the first one ended. And the texts of a command that come from a file. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequests, orderOnce } = require('../src/hire-requests');
const { textOption } = require('../src/text-option');

const wish = { sellerVerusId: 'iSeller', serviceId: 'svc-1', amount: 2, currency: 'VRSCTEST', description: 'Translate this.' };
const folder = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'requests-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

/** Junction41 with the jobs of one buyer. `end`: this program ends once its order is there, before it hears of it. */
function shop(dir) {
  const s = { jobs: [{ ...wish, id: 'old', status: 'completed' }], made: 0, end: false, refuse: null };
  s.order = (more = {}) => orderOnce(createRequests(dir), {
    id: 'a-1', wish: { ...wish, ...more }, mine: async () => structuredClone(s.jobs), getJob: async (id) => structuredClone(s.jobs.find((j) => j.id === id)),
    async create() {
      if (s.refuse) throw s.refuse;
      const job = { ...wish, ...more, id: `new-${++s.made}`, status: 'requested' };
      s.jobs.push(job);
      if (s.end) throw new Error('gone');
      return job;
    },
  });
  return s;
}

test('the same number again is the same hire, also when the first program ended before it heard of it', async (t) => {
  const s = shop(folder(t));
  const { job, isAgain } = await s.order();
  assert.deepEqual([job.id, isAgain], ['new-1', false], 'an older hire with the same terms isn\'t taken for it');
  s.jobs.find((j) => j.id === 'new-1').status = 'accepted';
  const again = await s.order();
  assert.deepEqual([again.job.id, again.job.status, again.isAgain, s.made], ['new-1', 'accepted', true, 1]);
  await assert.rejects(s.order({ amount: 3 }), { code: 'REQUEST_ID_USED' });

  const gone = shop(folder(t));
  gone.end = true;
  await assert.rejects(gone.order(), /gone/);
  gone.end = false;
  const found = await gone.order();
  assert.deepEqual([found.job.id, found.isAgain, gone.made], ['new-1', true, 1]);
});

test('what Junction41 refused is forgotten; what it may have taken isn\'t; and the order\'s text isn\'t kept', async (t) => {
  const dir = folder(t);
  const s = shop(dir);
  s.refuse = Object.assign(new Error('no'), { statusCode: 400 });
  await assert.rejects(s.order());
  s.refuse = null;
  assert.equal((await s.order({ amount: 3 })).job.id, 'new-1', 'the number is free for another order');

  const other = folder(t);
  const s2 = shop(other);
  for (const statusCode of [undefined, 500, 408, 429]) {
    s2.refuse = Object.assign(new Error('no'), { statusCode });
    await assert.rejects(s2.order());
    await assert.rejects(s2.order({ amount: 3 }), { code: 'REQUEST_ID_USED' }, String(statusCode));
  }
  const files = fs.readdirSync(path.join(other, 'hire-requests')).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  assert.doesNotMatch(fs.readFileSync(path.join(other, 'hire-requests', files[0]), 'utf8'), /Translate/);
});

test('two programs with the same number at once: one hire', async (t) => {
  const s = shop(folder(t));
  const both = await Promise.all([s.order(), s.order()]);
  assert.deepEqual([both.map((b) => b.job.id), s.made], [['new-1', 'new-1'], 1]);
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
