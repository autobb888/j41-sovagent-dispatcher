'use strict';
/**
 * The buyer's real commands where a hire isn't sealed: as this version is shipped, with a seller who takes none, and where the buyer
 * wants only sealed ones. What Junction41 is asked and what it is sent stays as it was.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCliScene, SELLER } = require('./helpers/sealed-cli-scene');
const { SIGN_IN_ASKS } = require('./helpers/signed-login');

const put = (x, name, text) => { const file = path.join(x.root, name); fs.writeFileSync(file, text); return file; };
/** What `hire` asks of Junction41 for a hire that isn't sealed, in this order. The second look at the listing: whether the seller reads the whole order. The third: whether it has SovGuard. */
const ASKED = [...SIGN_IN_ASKS, `GET /v1/agents/${SELLER}`, 'GET /v1/tx/info', 'GET /v1/services/svc-1', 'GET /v1/warnings', ...SIGN_IN_ASKS, 'GET /v1/services/svc-1', ...SIGN_IN_ASKS, 'GET /v1/services/svc-1', `GET /v1/agents/${SELLER}/payment-address`, 'GET /v1/jobs/message/request', 'POST /v1/jobs'];

test('switched off: the seller says that they take sealed hires, and everything goes as before', async (t) => {
  const x = await createCliScene(t, { isOn: false });
  const { out } = await x.hire();
  assert.deepEqual([out.code, x.j41.jobs.size, x.ordered.length, x.ordered[0].description], ['HIRED', 0, 1, 'Translate this into Dutch.']);
  assert.deepEqual(Object.keys(out), ['ok', 'code', 'jobId', 'status', 'buyer', 'seller', 'serviceId', 'amount', 'currency', 'terms', 'warning', 'warningUnknown', 'paid', 'txid', 'outputs', 'contractVersion']);
  assert.deepEqual(x.hits.filter((at) => at !== 'GET /v1/version'), ASKED); // the SDK asks how long orders of this form go on, beside the hire
  assert.deepEqual(fs.readdirSync(x.agentDir).filter((f) => /sealed|requests/.test(f)), []);
  const said = await x.run(x.hireArgs(['--description', 'x', '--yes']), { typed: '' });
  assert.deepEqual(said.stdout.match(/.*(?:read|sealed).*/gi), ['  Who reads it: Junction41 can read this hire.']);
});

test('the folder of the sealed hires can\'t be read: a command says so with a code, and does nothing', { skip: process.getuid?.() === 0 && 'root reads every folder' }, async (t) => {
  const x = await createCliScene(t, { isMarked: false, sellerIsOn: false });
  const { out } = await x.hire(['--request-id', 'r-1', '--pay']);
  // As after a run with sudo.
  const dir = path.join(x.agentDir, 'sealed-hires');
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0);
  x.steps.length = 0;
  for (const args of [['send-back', 'one', out.jobId, '--reason', 'It is in German.'], ['end-session', 'one', out.jobId, '--reason', 'Enough.'], ['dispute-withdraw', 'one', out.jobId]]) {
    const is = (await x.run(args)).out;
    assert.deepEqual([is.ok, is.code], [false, 'HIRE_FOLDERS_UNREAD'], JSON.stringify(is));
    assert.match(is.message, /The sealed hires of one can't be read, so nothing was done\. Look at .*agents\/one\/sealed-hires/);
  }
  assert.deepEqual(x.steps, []);
  fs.chmodSync(dir, 0o700);
  assert.equal((await x.run(['send-back', 'one', out.jobId, '--reason', 'It is in German.'])).out.code, 'SENT_BACK', 'readable again, it goes on');
});

test('a seller who takes none: the hire is readable, and that is said', async (t) => {
  const x = await createCliScene(t, { isMarked: false, sellerIsOn: false });
  const { out } = await x.hire(['--request-id', 'r-1', '--pay']);
  assert.deepEqual([out.code, out.sealed, out.sovguard, out.requestId, x.ordered.length, x.broadcasts.length], ['HIRED', false, null, 'r-1', 1, 1], JSON.stringify(out));
  const again = await x.hire(['--request-id', 'r-1', '--pay']);
  assert.deepEqual([again.out.jobId, again.out.isAgain, again.out.txid, x.ordered.length, x.broadcasts.length], [out.jobId, true, out.txid, 1, 1], JSON.stringify(again.out));
  const person = await x.run(x.hireArgs(['--description', 'x', '--yes']), { typed: '' });
  assert.match(person.stdout, /Who reads it: Junction41 can read this hire\./);

  const code = async (...args) => (await x.run(args)).out.code;
  assert.equal(await code('job-chat', 'one', out.jobId), 'JOB_CHAT_LINES');
  const chat = await x.run(['job-chat', 'one', out.jobId], { typed: '' });
  assert.match(chat.stdout, /Who reads this chat: Junction41 can read this hire\./);
  const looked = (await x.run(['inspect', 'one', out.jobId])).out;
  assert.deepEqual(looked.readers, ['Junction41 can read this hire'], JSON.stringify(looked));
  assert.match((await x.run(['inspect', 'one', out.jobId], { typed: '' })).stdout, /Who reads it: Junction41 can read this hire\.\n  status: /);
  assert.equal(await code('job-chat', 'one', out.jobId, '--wait'), 'JOB_CHAT_EMPTY');
  assert.equal(await code('job-chat', 'one', out.jobId, '--after', '1'), 'NOT_SEALED');
  assert.equal(await code('job-chat', 'one', out.jobId, '--message', 'x', '--file', put(x, 'f', 'f')), 'NOT_SEALED');
  assert.equal(await code('review', 'one', out.jobId, '--private-note', 'x'), 'NOTE_NOT_SEALED');
  assert.equal(await code('extend', 'one', out.jobId, '--request', 'x', '--pay'), 'NOT_SEALED');
  assert.equal(await code('extend', 'one', out.jobId, '--amount', '1', '--request-id', 'x', '--pay'), 'NOT_SEALED');
  assert.equal(await code('send-back', 'one', out.jobId), 'REASON_REQUIRED');
  x.steps.length = 0;
  assert.equal(await code('send-back', 'one', out.jobId, '--reason', 'It is in German.'), 'SENT_BACK');
  assert.equal(await code('end-session', 'one', out.jobId, '--reason', 'Enough.'), 'END_ASKED');
  assert.equal(await code('dispute-withdraw', 'one', out.jobId), 'WITHDRAWN');
  assert.deepEqual(x.steps.map(([at, body]) => [at, body?.reason ?? Object.keys(body ?? {}).sort()]), [
    ['POST /reject-delivery', 'It is in German.'], ['POST /end-session', 'Enough.'], ['POST /dispute/withdraw', ['signature', 'timestamp']],
  ]);

  // Ordered while the seller took none, and they do by now: the same request goes on with that hire, and a new one isn't readable.
  const open = await x.hire(['--request-id', 'r-2']);
  const orders = x.ordered.length;
  x.block();
  x.show({ marked: true });
  const paid = await x.hire(['--request-id', 'r-2', '--pay']);
  assert.deepEqual([paid.out.code, paid.out.jobId, paid.out.paid, x.ordered.length], ['HIRED', open.out.jobId, true, orders], JSON.stringify(paid.out));
  assert.deepEqual([(await x.hire(['--request-id', 'r-3'])).out.ok, x.ordered.length], [false, orders]);
});

test('[seal] only = true: a hire that Junction41 could read isn\'t made', async (t) => {
  const x = await createCliScene(t, { isMarked: false, sellerIsOn: false, toml: '[seal]\nonly = true\n' });
  const { out } = await x.hire();
  assert.deepEqual([out.code, x.ordered.length], ['SEALED_ONLY', 0]);
  x.show({ marked: true });
  assert.equal((await x.hire()).out.code === 'HIRED', false, 'the seller says so, and has no key yet');
  assert.equal(x.ordered.length, 0);
});

test('every other way to pay leaves a sealed hire alone, also when Junction41 doesn\'t say that it is one', async (t) => {
  const x = await createCliScene(t);
  const { out } = await x.hire();
  await x.program.poll();
  x.front = ({ at }) => ({ 'GET /v1/version': { data: { features: ['jobs.shielded-hire-v1'] } }, 'GET /v1/me/z-address': { data: { addressHex: 'ab'.repeat(43) } } }[at]);
  for (const lie of [null, (v) => { const is = structuredClone(v); delete is.sealed; return is; }]) {
    x.j41.lie.view = lie;
    const shielded = await x.run(['pay-shielded', 'one', out.jobId]);
    assert.equal(shielded.out.code, 'PAY_SEALED', JSON.stringify(shielded.out));
  }
  assert.equal(x.broadcasts.length, 0);
});
