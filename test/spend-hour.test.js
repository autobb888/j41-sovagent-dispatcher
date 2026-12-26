'use strict';
/**
 * How many payments may leave in an hour: a place is taken in the same step that asks for it, so programs that pay at once can't
 * all have the last one. It is given back if surely nothing was sent, and stays if that isn't sure.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-spend-hour-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const SP = require('../src/spend-policy');
const { scene, JOB, BUYER, SELLER } = require('./helpers/pay-scene');

const ADDRESS = 'RSe11erAddr1111111111111111111111';
const HOUR = 3_600_000;
const sent = (n, at = Date.now() - 60_000) => ({ perJob: {}, global: Array.from({ length: n }, () => ({ timestamp: at, amount: 1 })) });
const ask = (jobId, more = {}) => SP.gateExternalSend({ kind: 'payment', jobId, toAddress: ADDRESS, amount: 1, jobPrice: 1, expectedRecipients: [ADDRESS], ...more });

test('programs that ask at the same moment: only as many are let through as there are places left', async () => {
  SP.saveSendHistory(sent(8)); // of 10
  const program = `const SP = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'spend-policy.js'))});
    const g = SP.gateExternalSend({ kind: 'payment', jobId: process.argv[1], toAddress: '${ADDRESS}', amount: 1, jobPrice: 1, expectedRecipients: ['${ADDRESS}'] });
    console.log(JSON.stringify([g.allowed, g.retryable, g.reason]));`;
  const answers = await Promise.all([1, 2, 3, 4, 5].map((n) => new Promise((resolve, reject) => {
    execFile(process.execPath, ['-e', program, `job-${n}`], { env: { ...process.env, HOME } }, (e, out) => (e ? reject(e) : resolve(JSON.parse(out.trim().split('\n').at(-1)))));
  })));
  assert.equal(answers.filter(([allowed]) => allowed).length, 2, JSON.stringify(answers));
  for (const [allowed, retryable, why] of answers) if (!allowed) assert.deepEqual([retryable, why.startsWith('Hourly global limit (10)')], [true, true], why);
});

test('a place becomes the payment, or is given back; one program\'s crash costs a place for an hour, and none of the hire\'s own three', () => {
  SP.saveSendHistory(sent(9));
  assert.equal(ask('job-a').allowed, true);
  assert.equal(ask('job-b').allowed, false);
  assert.equal(ask('job-a').allowed, true, 'the same payment asks again: it has its place');
  SP.recordSendOutcome({ kind: 'payment', jobId: 'job-a', toAddress: ADDRESS, amount: 1, txid: 'ab'.repeat(32) });
  let h = SP.loadSendHistory();
  assert.deepEqual([h.global.length, h.global.filter((r) => r.reserved).length, h.perJob['payment:job-a'].length], [10, 0, 1]);

  SP.saveSendHistory(sent(9));
  assert.equal(ask('job-a').allowed, true);
  SP.giveBackSend({ kind: 'payment', jobId: 'job-a' });
  assert.equal(SP.loadSendHistory().global.length, 9);
  assert.equal(ask('job-b').allowed, true);
  SP.giveBackSend({ kind: 'payment', jobId: 'job-a' }); // has none
  h = SP.loadSendHistory();
  assert.deepEqual([h.global.length, h.perJob], [10, {}]);
  assert.equal(ask('job-c').allowed, false);
  assert.equal(ask('job-c', { now: Date.now() + HOUR + 1000 }).allowed, true);

  SP.saveSendHistory(sent(8));
  ask('job-a'); // and its program died, perhaps while it was sending
  ask('job-a');
  SP.giveBackSend({ kind: 'payment', jobId: 'job-a' });
  assert.equal(SP.loadSendHistory().global.length, 9, 'the second try sent nothing, and nobody knows of the first');
});

test('an hour full of payments leaves refunds their own places, and the other way round; what doesn\'t say which it was counts in both', () => {
  const of = (n, kind) => Array.from({ length: n }, () => ({ timestamp: Date.now() - 60_000, amount: 1, kind }));
  const refund = () => SP.checkDispatcherRateLimit('job-r', 1, 1).allowed;
  const seen = (global) => { SP.saveSendHistory({ perJob: {}, global }); return [ask('job-a', { isOnlyAsked: true }).allowed, refund()]; };
  assert.deepEqual(seen(of(10, 'payment')), [false, true]);
  assert.deepEqual(seen(of(10, 'refund')), [true, false]);
  assert.deepEqual(seen([...of(9, 'payment'), ...of(9, 'refund')]), [true, true]);
  assert.deepEqual(seen([...of(9, 'payment'), ...of(9, 'refund'), ...of(1)]), [false, false]);
  assert.deepEqual(seen(of(10)), [false, false]);

  SP.saveSendHistory({ perJob: {}, global: of(10, 'payment') });
  SP.addToRefundAllowlist(ADDRESS, 'job-r');
  assert.equal(SP.gateExternalSend({ kind: 'refund', jobId: 'job-r', toAddress: ADDRESS, amount: 1, jobPrice: 1 }).allowed, true);
  assert.equal(SP.loadSendHistory().global.at(-1).kind, 'refund', 'and it took one of theirs');
});

test('what is refused, or only asked for, takes no place', () => {
  SP.saveSendHistory(sent(0));
  assert.equal(ask('job-a', { amount: 5000, jobPrice: 5000 }).allowed, false, 'more than one payment may be');
  assert.equal(ask('job-a', { toAddress: 'RSomebodyE1se' }).allowed, false);
  assert.equal(ask('job-a', { isOnlyAsked: true }).allowed, true);
  assert.deepEqual(SP.loadSendHistory().global, []);
});

test('a limit that a person can lift says so; a refund, and a seller who isn\'t the one meant, are no such thing', () => {
  const three = Array.from({ length: 3 }, () => ({ timestamp: Date.now() - HOUR, amount: 0.1 }));
  SP.saveSendHistory({ ...sent(0), perJob: { 'payment:job-a': three, 'job-a': three } });
  assert.equal(ask('job-a').reason, 'Max sends per job (3). Without --yes and --json you are asked, and your yes has no such limit. The limit itself: max_sends_per_job under [refund_limits] in config.toml, 10 at most.');
  assert.equal(ask('job-a').retryable, false);
  SP.saveSendHistory(sent(10));
  assert.match(ask('job-b').reason, /^Hourly global limit \(10\)\. Without --yes .* max_sends_per_hour .* 100 at most\.$/);
  assert.equal(ask('job-b', { toAddress: 'RSomebodyE1se' }).reason, "Payment destination not in the job's expected recipients");
  assert.equal(SP.checkDispatcherRateLimit('job-a', 1, 1).reason, 'Hourly global limit (10)', 'a refund waits for the owner anyway');
});

/** `pay` with this many payments in the last hour. */
async function paying(t, n, over) {
  const w = await scene(t, { looks: true, ...over });
  const file = path.join(w.home, '.j41', 'dispatcher', 'send-history.json');
  fs.writeFileSync(file, JSON.stringify(sent(n)));
  return { ...w, hour: () => JSON.parse(fs.readFileSync(file, 'utf8')).global.length };
}

test('pay: its place is taken before the money leaves, so no crash hides it', async (t) => {
  const w = await paying(t, 9);
  await w.run(['pay', 'agent-1', JOB], { kill: true });
  assert.deepEqual([w.s.broadcasts.length, w.hour()], [1, 10]);
  w.s.network.add(w.s.txid);
  const { out } = await w.run(['pay', 'agent-1', JOB]);
  assert.deepEqual([out.ok, w.hour(), w.ledger().length], [true, 10, 1], `it became the payment: ${JSON.stringify(out)}`);
});

test('pay: nothing was sent, so its place is free again; an unclear end keeps it', async (t) => {
  const empty = await paying(t, 9, { coins: [] });
  assert.deepEqual([(await empty.run(['pay', 'agent-1', JOB])).out.ok, empty.s.broadcasts.length, empty.hour()], [false, 0, 9]);
  empty.s.coins = [['77'.repeat(32), 900_000_000]];
  empty.s.onBroadcast = 'lost';
  assert.deepEqual([(await empty.run(['pay', 'agent-1', JOB])).out.ok, new Set(empty.s.broadcasts).size, empty.hour()], [false, 1, 10]);
});

test('--yes alone keeps to the limits as --json does: nobody is asked in either', async (t) => {
  const toRework = (s) => {
    Object.assign(s.job, { status: 'rework', reworkInvoice: { extensionId: 'rw-1', amount: 1, fee: 0.05 } });
    s.extensions.push({ id: 'rw-1', kind: 'rework', amount: 1, status: 'approved', requester: BUYER, agentTxid: null, feeTxid: null });
  };
  for (const [command, prepare] of [
    [['pay', 'agent-1', JOB], () => {}],
    [['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2', '--pay'], () => {}],
    [['extend', 'agent-1', JOB, '--amount', '1'], (s) => { s.job.status = 'in_progress'; }],
    [['pay-rework', 'agent-1', JOB], toRework],
  ]) {
    const full = await paying(t, 10);
    prepare(full.s);
    const { status, stderr } = await full.run([...command, '--yes'], { typed: '' });
    assert.deepEqual([status === 0, full.s.broadcasts.length, full.hour()], [false, 0, 10], `${command[0]}: ${stderr}`);
    assert.match(stderr, /Hourly global limit \(10\)\. Without --yes/, command[0]);

    const free = await paying(t, 9);
    prepare(free.s);
    const paid = await free.run([...command, '--yes'], { typed: '' });
    assert.deepEqual([paid.status, free.s.broadcasts.length, free.hour()], [0, 1, 10], `${command[0]}: ${paid.stderr}`);

    if (command[0] !== 'pay') continue;
    const person = await paying(t, 10);
    const asked = await person.run(command, { typed: 'y\n', env: { NODE_OPTIONS: '--import=data:text/javascript,process.stdin.isTTY=true' } });
    assert.deepEqual([asked.status, person.s.broadcasts.length, person.hour()], [0, 1, 10], `a person who is asked decides: ${asked.stderr}`);
  }
});

test('the help promises no question that isn\'t there', async (t) => {
  const { run } = await scene(t);
  const { stdout } = await run(['hire', '--help'], { typed: '' });
  assert.match(stdout.replace(/\s+/g, ' '), /mainnet --yes still needs a TTY or J41_HEADLESS_MAINNET_PAY=1/);
  assert.doesNotMatch(stdout, /retype/);
});
