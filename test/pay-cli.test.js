'use strict';
/**
 * The real `pay` and `extend` commands, each in its own process with a throwaway HOME, against a fake Junction41 that
 * counts what is broadcast. A command is killed at every write and around every call, or the answer gets lost; the next
 * command finishes the same payment and never makes a second one.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bs58check = require('bs58check');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');
const { scene, idOf, JOB, BUYER, SELLER } = require('./helpers/pay-scene');

const ON_DISK = path.join(__dirname, 'fixtures', 'on-disk.js');

const paysOnce = (s) => {
  const ids = new Set(s.broadcasts.map(idOf));
  assert.equal(ids.size, 1, `${ids.size} transactions that pay`);
  return [...ids][0];
};

test('pay: killed while it sends; the next pay sends the very same transaction again and reports it, also with --pay-again', async (t) => {
  for (const more of [[], ['--pay-again']]) {
    const { s, run, ledger } = await scene(t, { looks: true });
    await run(['pay', 'agent-1', JOB], { kill: true });
    assert.equal(s.broadcasts.length, 1);
    const second = await run(['pay', 'agent-1', JOB, ...more]);
    assert.deepEqual([second.out.ok, second.out.txid, second.out.resumed], [true, s.txid, true], JSON.stringify(second.out));
    assert.equal(s.broadcasts.length, 2);
    assert.deepEqual(s.reported, [paysOnce(s)]);
    assert.equal(ledger().length, 1, 'the spend limits count it once');
    const third = await run(['pay', 'agent-1', JOB]);
    assert.deepEqual([third.out.ok, s.broadcasts.length], [true, 2], 'the network knows it now');
  }
});

/** Every place where a payment can be cut off. How many files it writes is found out by going on until one run gets through. */
async function cutOffEverywhere(t, command, prepare = () => {}) {
  const calls = ['/v1/tx/utxos', '/v1/tx/broadcast', /^(extend|pay-rework)/.test(command[0]) ? '/payment' : '/payment-combined'];
  const one = async (at) => {
    const { s, run } = await scene(t, { looks: true });
    prepare(s);
    const first = await run(command, { at });
    if (!first.killed) return false;
    const { out } = await run(command);
    // An invoice is paid once. Whoever read the answer hears that it is paid already.
    const wasTold = command[0] === 'pay-rework' && /"code": *"REWORK_PAID"/.test(first.stdout) && out.code === 'REWORK_ALREADY_PAID';
    assert.ok(out.ok === true || wasTold, `${at}: ${JSON.stringify(out)}`);
    const txid = paysOnce(s);
    assert.deepEqual([out.txid, s.network.size, s.extensions.length], [txid, 1, command[0] === 'pay' ? 0 : 1], at);
    assert.deepEqual([...new Set(s.reported.map((x) => [x].flat().at(-1)))], [txid], at);
    return true;
  };
  for (const when of ['before', 'after']) assert.deepEqual(await Promise.all(calls.map((c) => one(`${c} ${when}`))), [true, true, true], 'each of them is reached');
  let writes = 0;
  for (let more = true; more;) {
    const went = await Promise.all([1, 2, 3].flatMap((n) => ['before', 'after'].map((when) => one(`write ${writes + n} ${when}`))));
    writes += went.filter(Boolean).length / 2;
    more = went.every(Boolean);
  }
  return writes;
}

test('pay: killed before and after every write and every call: the next pay ends with one transaction, sent and reported', async (t) => {
  const writes = await cutOffEverywhere(t, ['pay', 'agent-1', JOB]);
  assert.ok(writes >= 6, `its note and the wallet's stamp, ${writes} writes`);
});

test('extend: killed before and after every write and every call: one extension, and one transaction that pays it', async (t) => {
  const writes = await cutOffEverywhere(t, ['extend', 'agent-1', JOB, '--amount', '1'], (s) => { s.job.status = 'in_progress'; });
  assert.ok(writes >= 6, `its note and the wallet's stamp, ${writes} writes`);
});

/** A rework of the job that is to be paid. */
const askForRework = (s) => {
  Object.assign(s.job, { status: 'rework', reworkInvoice: { extensionId: 'rw-1', amount: 1, fee: 0.05 } });
  s.extensions.push({ id: 'rw-1', kind: 'rework', amount: 1, status: 'approved', requester: BUYER, agentTxid: null, feeTxid: null });
};
test('pay-rework: killed before and after every write and every call: one transaction that pays it', async (t) => {
  const writes = await cutOffEverywhere(t, ['pay-rework', 'agent-1', JOB], askForRework);
  assert.ok(writes >= 6, `its note and the wallet's stamp, ${writes} writes`);
});

test('before the money leaves, everything that tells of it is on the disk itself, with its name: no power cut can take it', async (t) => {
  for (const [command, status, note] of [[['pay', 'agent-1', JOB], 'accepted', `payments/${JOB}.json`], [['extend', 'agent-1', JOB, '--amount', '1'], 'in_progress', `payments/extensions-${JOB}/ext-1.json`]]) {
    const { s, run, home } = await scene(t);
    s.job.status = status;
    const report = path.join(home, 'on-disk.json');
    const done = await run(command, { env: { NODE_OPTIONS: `--require ${ON_DISK}`, ON_DISK_AT: '/v1/tx/broadcast', ON_DISK_REPORT: report } });
    assert.equal(done.out.ok, true, done.out.message);
    const { lost, flushed } = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.deepEqual(lost, [], `${command[0]}: not on the disk yet`);
    for (const file of [note, 'agents/agent-1/wallet-pending.json', 'spend-ledger.jsonl']) assert.ok(flushed.includes(file), `${command[0]}: ${file} isn't among ${flushed}`);
  }
});

const HIRE = ['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2', '--pay'];
const EACH = [
  { command: ['pay', 'agent-1', JOB] },
  { command: HIRE, isHire: true },
  { command: ['extend', 'agent-1', JOB, '--amount', '1'], status: 'in_progress' },
];

test('who is paid must be the seller by a node of our own choice, also where Junction41 names somebody else everywhere', async (t) => {
  for (const { command, status = 'accepted', isHire } of EACH) {
    const { s, run } = await scene(t);
    const [what] = command;
    s.job.status = status;
    const good = await run(command);
    assert.deepEqual([good.out.ok, good.out.message, s.broadcasts.length], [true, undefined, 1], what);
    assert.deepEqual(s.asked, ['getinfo', `getidentity ${SELLER}`], `${what}: one question, and once which chain it is`);

    const thief = await scene(t);
    const { address } = generateKeypair('verustest');
    Object.assign(thief.s, { payTo: address, job: { ...thief.s.job, status, payment: { ...thief.s.job.payment, address } } });
    const no = await thief.run(command);
    assert.deepEqual([no.status, no.out.ok, no.out.code, no.out.jobId, no.out.retryable, thief.s.broadcasts, thief.s.extensions], [1, false, 'PAY_ADDRESS_MISMATCH', JOB, undefined, [], []], what);
    assert.equal(no.out.message, `${isHire ? `Job ${JOB} is created, but not paid. ` : ''}The address that Junction41 names isn't the seller's. Nothing was paid. Ask support.`);

    const away = await scene(t);
    away.s.job.status = status;
    away.s.chainIsDown = true;
    const later = await away.run(command);
    assert.deepEqual([later.status, later.out.code, later.out.retryable, away.s.broadcasts, away.s.extensions], [1, 'PAY_NOT_CHECKED', true, [], []], what);
    assert.match(later.out.message, /Nothing was paid\. Try again in a few minutes\./);
    if (isHire) assert.match(later.out.message, new RegExp(`^Job ${JOB} is created, but not paid\\. .* Do not hire again; pay it with: j41-dispatcher pay agent-1 ${JOB}$`));
    away.s.chainIsDown = false;
    const then = await away.run(isHire ? ['pay', 'agent-1', JOB] : command);
    assert.deepEqual([then.out.ok, away.s.broadcasts.length], [true, 1], what);
  }
});

test('a payment to the seller\'s own i-address asks nobody, and one that was cut off isn\'t checked again', async (t) => {
  const own = await scene(t);
  const seller = bs58check.encode(Buffer.concat([Buffer.from([0x66]), Buffer.alloc(20, 7)]));
  Object.assign(own.s, { chainIsDown: true, payTo: seller, job: { ...own.s.job, sellerVerusId: seller, payment: { ...own.s.job.payment, address: seller } } });
  const { out } = await own.run(['pay', 'agent-1', JOB]);
  assert.deepEqual([out.ok, own.s.asked, own.s.broadcasts.length], [true, [], 1], out.message);
  const cut = await scene(t);
  await cut.run(['pay', 'agent-1', JOB], { kill: true });
  cut.s.chainIsDown = true;
  assert.equal((await cut.run(['pay', 'agent-1', JOB])).out.ok, true);
  paysOnce(cut.s);
});

test('hire: the seller is the one that was typed, whatever Junction41 calls them', async (t) => {
  const { s, run } = await scene(t);
  const { address } = generateKeypair('verustest');
  Object.assign(s, { listedAs: BUYER, payTo: address, sellers: { ...s.sellers, [BUYER]: address }, job: { ...s.job, sellerVerusId: BUYER, payment: { ...s.job.payment, address } } });
  const { out } = await run(HIRE);
  assert.deepEqual([out.ok, out.code, s.broadcasts], [false, 'PAY_ADDRESS_MISMATCH', []]);
});

test('scripts/pay-jobs.js pays only the seller too', async (t) => {
  const { s, script } = await scene(t);
  const { address } = generateKeypair('verustest');
  Object.assign(s, { payTo: address, job: { ...s.job, payment: { ...s.job.payment, address } } });
  assert.match(await script(), /refused — The address that Junction41 names isn't the seller's\. Nothing was paid\. Ask support\./);
  assert.deepEqual([s.broadcasts, s.hits.filter((h) => h.startsWith('POST /v1/tx'))], [[], []]);
});

test('pay: a payment that the network never takes is sent again until it can never go through; only then --pay-again makes a new one', async (t) => {
  const { s, run, stamps } = await scene(t);
  await run(['pay', 'agent-1', JOB], { kill: true });
  const raw = s.broadcasts[0];
  s.onBroadcast = 'refused';
  for (const height of [1000, 1069, 1070, 1071]) {
    s.height = height;
    const { out } = await run(['pay', 'agent-1', JOB, '--pay-again']);
    assert.deepEqual([out.code, out.txid], ['PAY_UNKNOWN', idOf(raw)], JSON.stringify(out));
    if (height < 1070) assert.match(out.message, /from block 1070 on, in about/);
  }
  assert.deepEqual([...new Set(s.broadcasts)], [raw]);
  s.height = 1072;
  assert.equal((await run(['pay', 'agent-1', JOB])).out.code, 'PAY_EXPIRED');
  assert.deepEqual([...new Set(s.broadcasts)], [raw], 'a plain pay makes no new one');
  Object.assign(s, { onBroadcast: null, expired: idOf(raw) });
  const { out } = await run(['pay', 'agent-1', JOB, '--pay-again']);
  assert.deepEqual([out.ok, s.network.size, s.network.has(out.txid), out.txid === idOf(raw)], [true, 1, true, false], JSON.stringify(out));
  assert.deepEqual(s.reported, [out.txid]);
  assert.equal(stamps().txid, out.txid);
});

test('pay: the answer to the broadcast is lost; once the network knows the transaction, pay only reports it', async (t) => {
  const { s, run } = await scene(t, { onBroadcast: 'lost' });
  const first = await run(['pay', 'agent-1', JOB]);
  assert.equal(first.out.code, 'PAY_UNKNOWN');
  assert.match(first.out.txid, /^[0-9a-f]{64}$/);
  const sent = s.broadcasts.length;
  assert.equal(new Set(s.broadcasts).size, 1, 'the SDK resends the same bytes');
  s.known = true;
  s.onBroadcast = null;
  s.job = { ...s.job, status: 'cancelled' };
  const second = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([second.out.ok, second.out.txid, second.out.resumed], [true, first.out.txid, true]);
  assert.deepEqual(s.reported, [first.out.txid]);
  assert.equal(s.broadcasts.length, sent);
});

test('pay: a transaction Junction41 already has is never paid again; --txid reports the one the owner found; a failure is still one JSON object', async (t) => {
  const { s, run } = await scene(t);
  s.job.payment.txid = 'cd'.repeat(32);
  for (const more of [[], ['--pay-again'], ['--force']]) {
    const r = await run(['pay', 'agent-1', JOB, ...more]);
    assert.deepEqual([r.out.code, r.out.txid], ['PAY_ALREADY_SENT', 'cd'.repeat(32)]);
  }
  s.job.payment.txid = null;
  s.known = true;
  const found = await run(['pay', 'agent-1', JOB, '--txid', 'ef'.repeat(32)]);
  assert.equal(found.out.ok, true, JSON.stringify(found.out));
  assert.deepEqual(s.reported, ['ef'.repeat(32)]);
  s.jobFails = true;
  assert.equal((await run(['pay', 'agent-1', JOB])).out.ok, false);
  assert.equal(s.broadcasts.length, 0);
});

test('pay: cut off, then paid with a phone: pay and pay-jobs.js say that ours may still go through, and once it did that both are out', async (t) => {
  const { s, run, script } = await scene(t);
  await run(['pay', 'agent-1', JOB], { kill: true });
  const ours = s.txid;
  const theirs = 'ab'.repeat(32);
  s.job = { ...s.job, payment: { ...s.job.payment, txid: theirs } };
  const { out, stderr } = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([out.ok, out.txid, out.openTxid, out.otherTxid], [true, theirs, ours, undefined], out.message);
  assert.match(stderr, /may still go through/);
  assert.match(await script(), new RegExp(`${ours}.* may still go through`));
  s.job = { ...s.job, status: 'in_progress', payment: { ...s.job.payment, verified: true } };
  const verified = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([verified.status, verified.out.code, verified.out.openTxid], [1, 'PAY_ALREADY_PAID', ours]);
  Object.assign(s, { looks: true });
  s.network.add(ours);
  const both = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([both.out.code, both.out.otherTxid, both.out.openTxid], ['PAY_ALREADY_PAID', ours, undefined]);
  assert.match(both.stderr, new RegExp(`also sent transaction ${ours}, and Junction41 has ${theirs}`));
  assert.match(await script(), new RegExp(`also sent transaction ${ours}`));
  assert.equal(s.broadcasts.length, 1);
});

test('extend: killed while it sends; the next extend asks for no second extension and finishes the same payment, also with --txid or --pay-again', async (t) => {
  for (const way of ['', '--txid', '--pay-again']) {
    const { s, run } = await scene(t);
    s.job.status = 'in_progress';
    const extend = ['extend', 'agent-1', JOB, '--amount', '1'];
    await run(extend, { kill: true });
    assert.equal(s.broadcasts.length, 1);
    s.known = way === '--txid';
    const second = await run([...extend, ...(way === '--txid' ? ['--txid', s.txid] : way ? [way] : [])]);
    assert.deepEqual([second.out.ok, second.out.extensionId, second.out.txid], [true, 'ext-1', s.txid], JSON.stringify(second.out));
    assert.deepEqual([s.broadcasts.length, s.extensions.length], [way === '--txid' ? 1 : 2, 1]);
    assert.deepEqual(s.reported, [['ext-1', paysOnce(s)]]);
  }
});

test('extend --wait: stopped after it paid, before it answered: the same command gives the answer and buys nothing', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'in_progress';
  const extend = ['extend', 'agent-1', JOB, '--amount', '1', '--wait'];
  await run(extend, { kill: 'after the report' });
  assert.deepEqual([s.broadcasts.length, s.reported.length], [1, 1]);
  s.known = true;
  const second = await run(extend);
  assert.deepEqual([second.out.ok, second.out.resumed, second.out.txid, second.out.extensionId], [true, true, s.txid, 'ext-1'], JSON.stringify(second.out));
  assert.deepEqual([s.broadcasts.length, s.extensions.length], [1, 1]);
  const third = await run(extend);
  assert.equal(third.out.extensionId, 'ext-2', 'the answer was read: this one is a new one (the spend gate makes it wait)');
});

test('extend: the answer could not be written anywhere: the next extend gives it and buys nothing', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'in_progress';
  const extend = ['extend', 'agent-1', JOB, '--amount', '1'];
  await run(extend, { deaf: true });
  assert.deepEqual([s.broadcasts.length, s.reported.length], [1, 1]);
  const second = await run(extend);
  assert.deepEqual([second.out.ok, second.out.resumed, second.out.extensionId], [true, true, 'ext-1'], JSON.stringify(second.out));
  assert.deepEqual([s.broadcasts.length, s.extensions.length], [1, 1]);
});

test('extend for another amount than the one that was cut off: refused once with the earlier transaction, then it goes ahead', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'in_progress';
  await run(['extend', 'agent-1', JOB, '--amount', '1'], { deaf: true });
  s.known = true;
  const other = ['extend', 'agent-1', JOB, '--amount', '0.5'];
  const second = await run(other);
  assert.deepEqual([second.status, second.out.ok, second.out.code, second.out.extensionId, second.out.txid], [1, false, 'EXTEND_AMOUNT', 'ext-1', s.txid], JSON.stringify(second.out));
  assert.notEqual((await run(other)).out.extensionId, 'ext-1');
});

test('pay-jobs.js: paid on the website after the script read the job: nothing is sent', async (t) => {
  const { s, script } = await scene(t, { paidMeanwhile: 'cd'.repeat(32) });
  assert.match(await script(), /PAY_ALREADY_SENT/);
  assert.equal(s.broadcasts.length, 0);
});

test('extend for another amount, and nobody read that answer either: the first command again still gives its own', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'in_progress';
  await run(['extend', 'agent-1', JOB, '--amount', '1'], { deaf: true });
  s.known = true;
  await run(['extend', 'agent-1', JOB, '--amount', '0.5'], { deaf: true });
  const { out } = await run(['extend', 'agent-1', JOB, '--amount', '1']);
  assert.deepEqual([out.ok, out.resumed, out.extensionId, s.broadcasts.length, s.extensions.length], [true, true, 'ext-1', 1, 1], JSON.stringify(out));
});

test('pay: paid on the website after the command read the job: nothing is sent', async (t) => {
  const { s, run } = await scene(t, { paidMeanwhile: 'cd'.repeat(32) });
  const r = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([r.out.code, r.out.txid, s.broadcasts.length], ['PAY_ALREADY_SENT', 'cd'.repeat(32), 0], JSON.stringify(r.out));
});

test('pay: a job that is over is not paid', async (t) => {
  const { s, run } = await scene(t);
  s.job.status = 'completed';
  const r = await run(['pay', 'agent-1', JOB]);
  assert.deepEqual([r.out.code, r.out.jobId, s.broadcasts.length], ['PAY_NOT_PAYABLE', JOB, 0], JSON.stringify(r.out));
});

test('hire with an agent id that is none still answers with one JSON object', async (t) => {
  const { run } = await scene(t);
  const r = await run(['hire', '../x', SELLER, '--amount', '1', '--service', 'svc']);
  assert.deepEqual([r.status, r.out.ok], [1, false]);
});

test('scripts/pay-jobs.js pays once', async (t) => {
  const { s, script } = await scene(t);
  const first = await script();
  assert.match(first, new RegExp(s.txid));
  assert.equal(s.broadcasts.length, 1);
  s.known = true;
  assert.match(await script(), /reported again/);
  assert.equal(s.broadcasts.length, 1);
});

test('scripts/pay-jobs.js finishes a payment that was cut off, with the same transaction', async (t) => {
  const { s, run, script, ledger } = await scene(t, { looks: true });
  await run(['pay', 'agent-1', JOB], { kill: true });
  s.onBroadcast = 'refused';
  assert.match(await script(), /PAY_UNKNOWN.*from block 1070 on, in about 70 minutes/);
  s.onBroadcast = null;
  assert.match(await script(), /reported again/);
  assert.deepEqual([s.broadcasts.length, s.reported, ledger().length], [3, [paysOnce(s)], 1]);
});

test('scripts/pay-jobs.js pays no finished job and no job of somebody else', async (t) => {
  const { s, script } = await scene(t);
  s.job.status = 'cancelled';
  assert.match(await script(), /cancelled/);
  s.job = { ...s.job, status: 'accepted', buyerVerusId: SELLER };
  assert.match(await script(), /not the buyer/);
  assert.equal(s.broadcasts.length, 0);
});
