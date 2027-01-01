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
const { createWayIn, isGone, noteGone, noteWayIn } = require('../src/sealed-hires/way-in');

const scene = (t, o, more) => createWayCli(t, () => createComputerScene(t, o), { kind: 'compute', ...more });
const HOUR = 3_600_000;
const seen = (x) => x.j41.seen.join('\n');

test('the way in comes out of the seller\'s message: a command that works as it is, and files that nobody else here can read', async (t) => {
  const x = await scene(t);
  const hired = await x.has({ note: 'For a day of rendering.' });
  assert.equal(hired.job.status, 'delivered');
  const { status, out, stderr } = await x.run(['rental-access', 'one', hired.job.id]);
  assert.deepEqual([status, out.code, out.sealed], [0, 'RENTAL_ACCESS', true], JSON.stringify(out) + stderr);
  const { keyFile, hostFile, host, port, user, fingerprint } = x.s.files(hired, (await x.s.told(hired)).at(-1));
  assert.deepEqual([out.host, out.port, out.user, out.fingerprint], [host, port, user, fingerprint]);
  assert.equal(out.command, `ssh -F '${out.config}' ${out.name}`);
  for (const { name, text } of [keyFile, hostFile]) assert.equal(fs.readFileSync(path.join(out.folder, name), 'utf8'), text);
  const config = fs.readFileSync(out.config, 'utf8');
  assert.ok([`  HostName ${host}\n`, `  Port ${port}\n`, `  User ${user}\n`, `  IdentityFile "${path.join(out.folder, keyFile.name)}"\n`].every((line) => config.includes(line)), config);
  assert.doesNotMatch(config, /ProxyCommand|Control/, 'it has an address of its own');
  assert.deepEqual([out.files, out.config, fs.statSync(out.folder).mode & 0o777], [[keyFile.name, hostFile.name, 'config'], path.join(out.folder, 'config'), 0o700]);
  for (const name of out.files) assert.equal(fs.statSync(path.join(out.folder, name)).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(out).includes(keyFile.text.split('\n')[1]), 'the key is only in its file');

  const mine = path.join(x.root, 'my computer');
  const shown = await x.run(['rental-access', 'one', hired.job.id, '--out', mine], { typed: '' });
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok(shown.stdout.includes(`ssh -F '${mine}/config' ${out.name}\n`) && shown.stdout.includes(`scp -F '${mine}/config' <file> ${out.name}:`), shown.stdout);
  assert.match(shown.stdout, /ask here again/);
  assert.deepEqual(fs.readdirSync(mine).sort(), [...out.files].sort());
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
  const x = await scene(t);
  let port = 40100;
  x.front = ({ at }) => (at.endsWith('/compute-edge/attach') ? port ? { status: 200, body: { host: 'edge.example.com', port, dial: `tcp://edge.example.com:${port}`, token: 'ab'.repeat(32) } } : { status: 409, code: 'COMPUTE_EDGE_NOT_OPEN' } : undefined);
  const hired = await x.has();
  const direct = (await x.run(['rental-access', 'one', hired.job.id])).out;
  assert.deepEqual([direct.relay, direct.changed, direct.host === 'edge.example.com'], [false, false, false], JSON.stringify(direct));
  await x.s.relayed(true);
  await x.s.look(hired);
  assert.equal((await x.s.told(hired)).length, 2);
  const first = (await x.run(['rental-access', 'one', hired.job.id])).out;
  assert.deepEqual([first.host, first.port, first.relay, first.changed], ['edge.example.com', 40100, true, true], JSON.stringify(first));
  const options = fs.readFileSync(first.config, 'utf8').split('\n').filter((line) => line.startsWith('  ')).map((line) => line.trim().split(' ')[0]);
  assert.deepEqual(options, [...new Set(options)], 'nothing stands there twice, also not what the command of the SDK says itself');
  assert.ok(options.includes('ServerAliveInterval'));
  port = 40101;
  assert.deepEqual((({ port: p, changed }) => [p, changed])((await x.run(['rental-access', 'one', hired.job.id])).out), [40101, false], 'another port is the same computer');
  const { stdout } = await x.run(['rental-access', 'one', hired.job.id], { typed: '' });
  assert.match(stdout, /stay the same for the whole rental/);
  assert.match(stdout, /One connection at a time/);
  port = null;
  const away = (await x.run(['rental-access', 'one', hired.job.id])).out;
  assert.deepEqual([away.code, away.retryable], ['WAY_IN_AWAY', true]);
  const gone = 'The seller\'s program isn\'t connected: for 6 minutes it has opened no way to this computer. Write to the seller in the chat.';
  x.front = ({ at }) => (at.endsWith('/compute-edge/attach') ? { status: 409, code: 'COMPUTE_EDGE_SELLER_AWAY', message: gone } : undefined);
  const long = await x.run(['rental-access', 'one', hired.job.id]);
  assert.deepEqual([long.status, long.out.code, long.out.message], [1, 'RENTAL_ACCESS_FAILED', gone], 'what Junction41 says of it, as it is');
  x.front = null;
  await x.s.relayed(false);
  await x.s.look(hired);
  assert.equal((await x.s.told(hired)).length, 3);
  const now = (await x.run(['rental-access', 'one', hired.job.id])).out;
  assert.deepEqual([now.relay, now.changed, now.host === 'edge.example.com'], [false, true, false]);
  assert.equal((await x.run(['rental-access', 'one', hired.job.id])).out.changed, false, 'said once');
  assert.doesNotMatch((await x.run(['rental-access', 'one', hired.job.id], { typed: '' })).stdout, /One connection at a time/, 'a computer that is reached directly has no such limit');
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

const atMinute = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

test('a computer that is gone before its time: the way in and the hire both say that it doesn\'t come back, and what its buyer can do, until when', async (t) => {
  const x = await scene(t, { relay: true });
  x.front = ({ at }) => (at.endsWith('/compute-edge/attach') ? { status: 409, code: 'COMPUTE_EDGE_NOT_OPEN' } : null);
  const hired = await x.has();
  const id = hired.job.id;
  const access = (o) => x.run(['rental-access', 'one', id], o);
  const until = atMinute(Date.parse(hired.job.deliveredAt) + 2 * HOUR);

  // The seller's program isn't there, and nobody has heard anything yet: the words hold for a computer that runs, and for one that is gone.
  const away = (await access()).out;
  assert.deepEqual([away.code, away.retryable], ['WAY_IN_AWAY', true], JSON.stringify(away));
  assert.match(away.message, /Ask again in a minute\. If the chat says that the computer is gone, it doesn't come back: ask for money back there, or open a dispute while the hire is open/);

  await x.s.breaks(hired);
  await x.goes(() => x.s.lines.some((line) => line.includes('HIRE_COMPUTER_GONE'))); // `wrote` would take the message out of the folder that the commands read
  for (const [kind, can] of [['delivered', `or open a dispute until ${until} UTC (j41-dispatcher dispute one ${id} --reason "...")`], ['disputed', 'A dispute about this hire is open, and its seller can give money back there']]) {
    if (kind === 'disputed') assert.equal((await x.run(['dispute', 'one', id, '--reason', 'It stopped.'])).out.ok, true);
    assert.equal(hired.job.status, kind);
    const gone = (await access()).out;
    assert.deepEqual([gone.ok, gone.code, gone.retryable ?? false], [false, 'WAY_IN_GONE', false], JSON.stringify(gone));
    for (const words of ['is gone before its time was over, and it doesn\'t come back', `write to its seller (j41-dispatcher job-chat one ${id} --message "...")`, can]) assert.ok(gone.message.includes(words), `${gone.message}\n${words}`);
    assert.doesNotMatch(gone.message, /Ask again/);
    for (const command of ['inspect', 'job-chat']) {
      const { stdout } = await x.run([command, 'one', id], { typed: '' });
      assert.ok(stdout.includes(gone.message), `${stdout}\n${gone.message}`);
      assert.doesNotMatch(stdout, /is paid for|Nobody answers in the chat/);
    }
    assert.equal((await x.run(['inspect', 'one', id])).out.state.isComputerGone, true);
  }
  assert.equal(fs.existsSync(path.join(x.agentDir, 'computers')), false);
});

test('once another computer is there its way in counts, and while it is started nobody reads that there is none', async () => {
  const hireOf = (kept) => ({ kind: 'computer', jobId: 'job-1', kept: () => kept, change: async (work) => work(kept) });
  const kept = { wayIn: { no: 3, text: 'a' } };
  const hire = hireOf(kept);
  const is = (status, reworkCost) => isGone(hire, { status, reworkCost });
  assert.deepEqual([is('delivered'), isGone(hireOf({}), { status: 'delivered' })], [false, false]);
  for (const no of [7, 5]) await noteGone(hire, { no });
  assert.equal(kept.goneNo, 7);
  // Who sends it back and pays nothing for that gets no other one. Paid for, one is on its way.
  assert.deepEqual([is('delivered'), is('disputed'), is('rework', 0), is('rework'), is('rework', 0.5), is('in_progress')], [true, true, true, true, false, false]);
  const NOW = Date.parse('2027-01-01T08:00:00Z');
  const asked = (job) => createWayIn({ orders: { view: async () => job }, reading: { catchUp: async () => null }, client: () => null, now: () => NOW }).wayIn(hire).catch((e) => [e.code, e.laterMs > 0, e.message]);
  assert.deepEqual((await asked({ status: 'rework', reworkCost: 0.5 })).slice(0, 2), ['WAY_IN_NONE', true], 'the old way in opens nothing any more');
  // Junction41 ends the hire some time after its end: until then there is still somebody to write to, and no dispute any more.
  for (const [at, can] of [['2027-01-01T08:01:00Z', ', or open a dispute until 2027-01-01 08:01 UTC.'], ['2027-01-01T07:59:00Z', '.']]) {
    const [code, isLater, words] = await asked({ status: 'delivered', reviewWindowExpiresAt: at });
    assert.deepEqual([code, isLater, words.slice(words.indexOf('write to its seller') + 19)], ['WAY_IN_GONE', false, can]);
  }
  await noteWayIn(hire, { no: 9, text: 'b' });
  assert.equal(is('delivered'), false);
  await noteGone(hire, { no: 7 }); // read again
  assert.equal(is('delivered'), false);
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
  assert.match(said.stdout, new RegExp(`Until ${until.slice(0, 16).replace('T', ' ')} UTC the computer is paid for, and you can open a dispute\\. After that the hire ends by itself, and it is too late for a dispute`));
  assert.doesNotMatch(said.stdout, /send.?back|send the work|work was delivered/i);
  assert.match(said.stdout, /Nobody answers in the chat of a computer/);
  assert.equal((await x.run(['job-chat', 'one', job.id])).out.state.reviewUntil, until);
  const back = await x.run(['send-back', 'one', job.id, '--reason', 'Another card, please.']);
  assert.deepEqual([back.out.ok, back.out.code], [false, 'SEND_BACK_RENTED'], JSON.stringify(back.out));
  assert.doesNotMatch((await x.run(['send-back', 'one', job.id, '--reason', 'Another card, please.'], { typed: 'y\n' })).stdout, /\(y\/N\)/, 'nobody is asked first');
  assert.match(back.out.message, /can't be sent back.*open a dispute, with the command j41-dispatcher dispute/);
  assert.equal(job.status, 'delivered');
});
