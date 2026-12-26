'use strict';
/** The first sealed hire of a buyer who never set a passphrase, with the real commands: nothing asks for one, and the hire goes on after encrypt-keys. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCliScene, SELLER } = require('./helpers/sealed-cli-scene');

const NONE = { env: { J41_KEYS_PASSPHRASE: '' } };

test('an empty computer: hire orders sealed at once, without a question, and nothing else is locked for it', async (t) => {
  const x = await createCliScene(t);
  const [plain, master, keysFile] = [path.join(x.dir, 'plain-master-key.json'), path.join(x.dir, 'master-key.json'), path.join(x.agentDir, 'keys.json')];
  fs.rmSync(master);
  const keys = fs.readFileSync(keysFile, 'utf8');
  const { status, out, stderr } = await x.hire([], NONE);
  assert.deepEqual([status, out.code, out.sealed, x.j41.jobs.size], [0, 'HIRED', true, 1], JSON.stringify(out) + stderr);
  assert.match(stderr, /Made the key for your sealed hires: .*plain-master-key\.json/);
  assert.deepEqual([fs.existsSync(plain), fs.existsSync(master), fs.readFileSync(keysFile, 'utf8') === keys], [true, false, true]);

  await x.program.poll();
  const pay = await x.run(['pay', 'one', out.jobId], NONE);
  assert.deepEqual([pay.out.code, pay.out.outputs[0].address, x.broadcasts.length], ['PAID', SELLER, 1]);
  await x.paid(out.jobId);
  assert.equal(fs.readFileSync(keysFile, 'utf8'), keys);

  // The key is gone: nothing goes out, no other one is made, and the seller hears nothing of it.
  const key = fs.readFileSync(plain, 'utf8');
  fs.rmSync(plain);
  const said = () => [...x.j41.jobs.values()].map((job) => job.entries.length);
  const before = said();
  const chat = await x.run(['job-chat', 'one', out.jobId, '--message', 'Are you there?', '--json'], NONE);
  assert.deepEqual([chat.status, chat.out.code], [1, 'KEYSTORE_KEY_GONE'], JSON.stringify(chat.out));
  const again = await x.hire([], NONE);
  assert.deepEqual([again.status, again.out.code, again.out.ordered, x.j41.jobs.size, fs.existsSync(plain)], [1, 'KEYSTORE_KEY_GONE', false, 1, false], JSON.stringify(again.out));
  assert.deepEqual(said(), before);
  fs.writeFileSync(plain, key, { mode: 0o600 });
  assert.equal((await x.run(['job-chat', 'one', out.jobId, '--message', 'Are you there?', '--json'], NONE)).out.code, 'JOB_CHAT');
});
