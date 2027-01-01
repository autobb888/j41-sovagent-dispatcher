'use strict';
/** A computer that somebody rents in a sealed hire, with the buyer's own commands: the way in, more time, and the end (helpers/sealed-way-cli.js). */
process.env.NODE_ENV = 'test';
require('./helpers/own-home');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createComputerScene } = require('./helpers/sealed-computer-scene');
const { createWayCli } = require('./helpers/sealed-way-cli');
const { noteWayIn } = require('../src/sealed-hires/way-in');

const scene = (t, o, more) => createWayCli(t, () => createComputerScene(t, o), { kind: 'compute', ...more });
const HOUR = 3_600_000;
const seen = (x) => x.j41.seen.join('\n');

test('the way in comes out of the seller\'s message: a command that works as it is, and two files that nobody else here can read', async (t) => {
  const x = await scene(t);
  const hired = await x.has({ note: 'For a day of rendering.' });
  assert.equal(hired.job.status, 'delivered');
  const { status, out, stderr } = await x.run(['rental-access', 'one', hired.job.id]);
  assert.deepEqual([status, out.code, out.sealed], [0, 'RENTAL_ACCESS', true], JSON.stringify(out) + stderr);
  const { keyFile, hostFile, command, host, port, user, fingerprint } = x.s.files(hired, (await x.s.told(hired)).at(-1));
  assert.deepEqual([out.command, out.host, out.port, out.user, out.fingerprint], [command, host, port, user, fingerprint]);
  assert.match(out.command, /^ssh -F none /);
  for (const { name, text } of [keyFile, hostFile]) {
    const file = path.join(out.folder, name);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  assert.deepEqual([out.files, fs.statSync(out.folder).mode & 0o777], [[keyFile.name, hostFile.name], 0o700]);
  assert.ok(!JSON.stringify(out).includes(keyFile.text.split('\n')[1]), 'the key is only in its file');

  const mine = path.join(x.root, 'my computer');
  const shown = await x.run(['rental-access', 'one', hired.job.id, '--out', mine], { typed: '' });
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok(shown.stdout.includes(`cd '${mine}' && ${command}`), shown.stdout);
  assert.deepEqual(fs.readdirSync(mine).sort(), [keyFile.name, hostFile.name].sort());
  for (const word of ['rendering', user, keyFile.text.split('\n')[1]]) assert.ok(!seen(x).includes(word), word);
});

test('before it is there, and once the hire is over, that is said in a sentence and no file is written', async (t) => {
  const x = await scene(t);
  const hired = await x.s.taken();
  const early = await x.run(['rental-access', 'one', hired.job.id]);
  assert.deepEqual([early.status, early.out.code, early.out.retryable], [1, 'WAY_IN_NONE', true], JSON.stringify(early.out));
  x.j41.pay(hired.job.id);
  await x.s.until(() => hired.job.status === 'delivered');
  assert.equal((await x.run(['complete', 'one', hired.job.id])).out.status, 'completed');
  const late = await x.run(['rental-access', 'one', hired.job.id]);
  assert.deepEqual([late.status, late.out.code], [1, 'WAY_IN_OVER']);
  assert.equal(fs.existsSync(path.join(x.agentDir, 'computers')), false);
});

test('through Junction41\'s relay the port is the one of now, and a computer that is reached in another way than before is named', async (t) => {
  const x = await scene(t, { relay: true });
  let port = 40100;
  x.front = ({ at }) => (at.endsWith('/compute-edge/attach') ? port ? { status: 200, body: { host: 'edge.example.com', port, dial: `tcp://edge.example.com:${port}`, token: 'ab'.repeat(32) } } : { status: 409, code: 'COMPUTE_EDGE_NOT_OPEN' } : undefined);
  const hired = await x.has();
  const first = (await x.run(['rental-access', 'one', hired.job.id])).out;
  assert.deepEqual([first.host, first.port, first.relay, first.changed], ['edge.example.com', 40100, true, false], JSON.stringify(first));
  port = 40101;
  assert.deepEqual((({ port: p, changed }) => [p, changed])((await x.run(['rental-access', 'one', hired.job.id])).out), [40101, false], 'another port is the same computer');
  const words = async () => (await x.run(['rental-access', 'one', hired.job.id], { typed: '' })).stdout.includes('Use the newest command: an older one stops working when you ask again. A session that is open stays open.');
  assert.equal(await words(), true);
  port = null;
  const away = (await x.run(['rental-access', 'one', hired.job.id])).out;
  assert.deepEqual([away.code, away.retryable], ['WAY_IN_AWAY', true]);
  await x.s.relayed(false);
  await x.s.look(hired);
  assert.equal((await x.s.told(hired)).length, 2);
  const now = (await x.run(['rental-access', 'one', hired.job.id])).out;
  assert.deepEqual([now.relay, now.changed, now.host === 'edge.example.com'], [false, true, false]);
  assert.equal((await x.run(['rental-access', 'one', hired.job.id])).out.changed, false, 'said once');
  assert.equal(await words(), false, 'a computer that is reached directly has one way in');
});

test('more time is asked for and paid while the computer runs, which Junction41 calls delivered: its end moves', async (t) => {
  const x = await scene(t);
  const hired = await x.has();
  assert.equal(hired.job.status, 'delivered');
  const until = x.s.lease(hired).expiresAt;
  const stop = x.selling();
  const { status, out } = await x.run(['extend', 'one', hired.job.id, '--amount', '0.5', '--reason', 'It renders still.']);
  assert.deepEqual([status, out.code, out.paid, out.gpu, x.broadcasts.length], [0, 'EXTENDED', true, true, 1], JSON.stringify(out));
  x.s.paid(hired, hired.job.extensions.at(-1));
  await x.goes(() => x.s.lease(hired).expiresAt > until);
  stop();
  assert.ok(Math.abs(x.s.lease(hired).expiresAt - until - 2 * HOUR) < 60_000);
  assert.equal(x.s.docker.containers.length, 1, 'the same computer');
  assert.ok(!seen(x).includes('It renders still'));
});

test('the way in is for ssh and for nobody\'s eyes: the chat names the command that has it, and no file is made of it', async (t) => {
  const x = await scene(t);
  const { job } = await x.has();
  const chat = (await x.run(['job-chat', 'one', job.id])).out;
  const its = chat.messages.find((m) => m.kind === 'delivery');
  assert.match(its.text, /^This is the way into the computer\. .*j41-dispatcher rental-access .* has the command/);
  const shown = [JSON.stringify(chat), JSON.stringify((await x.run(['sealed', 'show', job.id])).out)];
  for (const said of shown) for (const word of [x.s.hostKey(), 'hostKey', 'renter']) assert.ok(!said.includes(word), word);
  const out = path.join(x.home, 'files');
  const files = (await x.run(['artifacts', 'one', job.id, '--out', out])).out;
  assert.deepEqual([files.code, /rental-access/.test(files.message), fs.existsSync(out)], ['ARTIFACTS_NONE_LEASE', true, false], JSON.stringify(files));
});

test('a message that is read again after a newer one doesn\'t bring the way of before back', async () => {
  const kept = {};
  const hire = { change: async (work) => work(kept) };
  const told = [];
  for (const m of [{ no: 3, text: 'a' }, { no: 5, text: 'b' }, { no: 3, text: 'a' }, { no: 7, text: 'b' }]) told.push(await noteWayIn(hire, m));
  assert.deepEqual([told, kept.wayIn], [['first', 'other', null, null], { no: 7, text: 'b' }]);
});

test('a yes ends the rent at once, also with time left: that is said before, and that nobody has to. The seller\'s program takes the computer away', async (t) => {
  const x = await scene(t);
  const hired = await x.has();
  const no = await x.run(['complete', 'one', hired.job.id], { typed: 'n\n' });
  assert.match(no.stdout, /ends? .*at once/i);
  assert.match(no.stdout, /by itself/);
  assert.doesNotMatch(no.stdout, /Confirm that job/);
  assert.equal(hired.job.status, 'delivered');
  const { out } = await x.run(['complete', 'one', hired.job.id]);
  assert.deepEqual([out.status, hired.job.status], ['completed', 'completed'], JSON.stringify(out));
  assert.deepEqual(x.s.docker.containers.map((c) => c.isRemoved), [false], 'the seller has heard nothing yet');
  await x.goes(() => x.s.docker.containers.every((c) => c.isRemoved));
});

test('until when the computer is there, and that nobody can send it back: what the chat says of it, and what comes of trying', async (t) => {
  const x = await scene(t);
  const { job } = await x.has();
  const until = new Date(Date.parse(job.deliveredAt) + 2 * HOUR).toISOString();
  const said = await x.run(['job-chat', 'one', job.id], { typed: '' });
  assert.match(said.stdout, new RegExp(`Until ${until.slice(0, 16).replace('T', ' ')} UTC the computer is yours, and you can open a dispute\\. After that the hire ends by itself`));
  assert.doesNotMatch(said.stdout, /send.?back|send the work|work was delivered/i);
  assert.match(said.stdout, /Nobody answers in the chat of a computer/);
  assert.equal((await x.run(['job-chat', 'one', job.id])).out.state.reviewUntil, until);
  const back = await x.run(['send-back', 'one', job.id, '--reason', 'Another card, please.']);
  assert.deepEqual([back.out.ok, back.out.code], [false, 'SEND_BACK_RENTED'], JSON.stringify(back.out));
  assert.doesNotMatch((await x.run(['send-back', 'one', job.id, '--reason', 'Another card, please.'], { typed: 'y\n' })).stdout, /\(y\/N\)/, 'nobody is asked first');
  assert.match(back.out.message, /can't be sent back.*open a dispute, with the command j41-dispatcher dispute/);
  assert.equal(job.status, 'delivered');
});
