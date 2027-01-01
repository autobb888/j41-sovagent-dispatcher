'use strict';
/**
 * Work is only hired sealed. The buyer's real commands where that can't be: nothing is ordered, and it is said. And what was ordered by the version
 * before, so that Junction41 can read it: that goes on to its end with the same commands.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCliScene, SELLER } = require('./helpers/sealed-cli-scene');

const put = (x, name, text) => { const file = path.join(x.root, name); fs.writeFileSync(file, text); return file; };
test('work that can\'t be hired sealed isn\'t hired: on mainnet, and at a seller who takes no such hires; also with an old setting, and with --sovguard', async (t) => {
  for (const [o, says] of [[{ isOn: false }, /Every hire is sealed, and sealed hires aren't there on this network yet/], [{ isMarked: false, sellerIsOn: false, toml: '[seal]\nonly = false\n' }, /can't be hired now\. Every hire is sealed, and they take no sealed ones yet/]]) {
    const x = await createCliScene(t, o);
    for (const more of [[], ['--request-id', 'r-1', '--pay']]) {
      const { out, status } = await x.hire(more);
      assert.deepEqual([status, out.ok, out.code, out.ordered, x.j41.jobs.size, x.ordered.length, x.broadcasts.length], [1, false, 'NOT_SEALED', false, 0, 0, 0], JSON.stringify(out));
      assert.match(out.message, says);
    }
    assert.deepEqual([fs.existsSync(path.join(x.agentDir, 'hire-requests')) && fs.readdirSync(path.join(x.agentDir, 'hire-requests')).filter((f) => f.endsWith('.json'))].flat().filter(Boolean), [], 'the number is free');
    const typed = await x.run(x.hireArgs(['--description', 'x', '--yes']), { typed: '' });
    assert.match(typed.stderr, says);
  }
  const x = await createCliScene(t, { toml: '[seal]\nonly = true\n' });
  const no = await x.hire(['--sovguard']);
  assert.deepEqual([no.out.code, x.ordered.length, x.j41.jobs.size], ['SOVGUARD_NOT_HERE', 0, 0]);
  assert.match(no.out.message, /Every hire is sealed, and there --sovguard does nothing/);
  assert.deepEqual([(await x.hire()).out.sealed, x.j41.jobs.size], [true, 1], 'the old setting changes nothing');
});

test('what the library says to whoever writes programs, and a mistake of this program, never stand before the person who hires', async (t) => {
  const x = await createCliScene(t);
  x.front = ({ at }) => (at === 'GET /v1/services/svc-1' ? { status: 410, code: 'FORM_OVER' } : null);
  const over = await x.hire();
  assert.deepEqual([over.status, over.out.code, over.out.ordered, x.j41.jobs.size], [1, 'FORM_OVER', false, 0], JSON.stringify(over.out));
  assert.equal(over.out.message, 'Every order is sealed now, and this version of the program can\'t make one for this. Nothing was ordered. Bring it up to date and try again.');
  x.front = null;
  const [on, breaks] = ['sealed-hires-on.js', 'hire-breaks.js'].map((f) => path.join(__dirname, 'fixtures', f));
  const fault = await x.hire([], { env: { NODE_OPTIONS: `--require ${on} --require ${breaks}` } });
  assert.deepEqual([fault.status, fault.out.code, fault.out.ordered, x.j41.jobs.size], [1, 'HIRE_NOT_MADE', false, 0], JSON.stringify(fault.out));
  assert.match(fault.out.message, /^This program made a mistake of its own, and what it was stands in \S+last-fault\.txt\. Bring it up to date and try again\. If it happens again, report it with that file: https:\S+\. No job was made\.$/);
});

test('the folder of the sealed hires can\'t be read: a command says so with a code, and does nothing', { skip: process.getuid?.() === 0 && 'root reads every folder' }, async (t) => {
  const x = await createCliScene(t, { isMarked: false, sellerIsOn: false });
  const out = { jobId: (await x.orderedBefore('r-1')).id };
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

test('a hire of the version before, which Junction41 can read: the same command pays it once, and every other goes on with it as well', async (t) => {
  const x = await createCliScene(t, { isMarked: false, sellerIsOn: false });
  const { id } = await x.orderedBefore('r-1');
  const { out } = await x.hire(['--request-id', 'r-1', '--pay']);
  assert.deepEqual([out.code, out.jobId, out.isAgain, x.ordered.length, x.broadcasts.length, 'sealed' in out], ['HIRED', id, true, 0, 1, false], JSON.stringify(out));
  const again = await x.hire(['--request-id', 'r-1', '--pay']);
  assert.deepEqual([again.out.jobId, again.out.isAgain, again.out.txid, x.broadcasts.length], [id, true, out.txid, 1], JSON.stringify(again.out));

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

  // The seller takes sealed ones by now: the same request goes on with the hire that is there.
  const open = await x.orderedBefore('r-2');
  x.block();
  x.show({ marked: true });
  const paid = await x.hire(['--request-id', 'r-2', '--pay']);
  assert.deepEqual([paid.out.code, paid.out.jobId, paid.out.paid, x.ordered.length], ['HIRED', open.id, true, 0], JSON.stringify(paid.out));
});

test('the version before ordered, and never heard whether that arrived: the hire is found if it is there. If not, it is ordered sealed, and never readable', async (t) => {
  const x = await createCliScene(t);
  const { id } = await x.orderedBefore('lost', { isLost: true, description: 'Another text.' });
  const found = (await x.run(x.hireArgs(['--description', 'Another text.', '--request-id', 'lost']))).out;
  assert.deepEqual([found.code, found.jobId, found.isAgain, x.ordered.length, x.j41.jobs.size], ['HIRED', id, true, 0, 0], JSON.stringify(found));
  assert.equal((await x.hire(['--request-id', 'lost'])).out.code, 'REQUEST_ID_USED', 'with another text it is another order');

  await x.orderedBefore('nowhere', { isNowhere: true });
  const { out } = await x.hire(['--request-id', 'nowhere']);
  assert.deepEqual([out.code, out.sealed, x.ordered.length, x.j41.jobs.size], ['HIRED', true, 0, 1], JSON.stringify(out));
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
