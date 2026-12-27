'use strict';
/**
 * Part 3 of SovData sales, Task 8b: `pay` and `hire --pay` for an order of data as they are run, each a process of its own,
 * against helpers/sale-world.js. Whatever kills them, one transaction pays: it is counted at the network.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setUp, jobsOf, stateOf, buy, run, paymentsOf } = require('./helpers/sale-buyer');
const { deliver, deliverData, FEE_ADDRESS } = require('./helpers/sale-world');

const { NOT_SAID } = require('../src/warning-mark');

const ASK = ['--dataset', 'apples', '--where', 'color:eq:red'];
const PAID = [1_300_000, 65_000];

/** The seller answers each order at once, in the time of now. */
async function scene(t) {
  const world = await setUp(t);
  world.j41.ordered = (job) => deliver(world, job);
  return world;
}
/** The same, with the data itself. */
async function sceneWithData(t) {
  const world = await setUp(t);
  world.j41.ordered = (job) => deliverData(world, job);
  return world;
}
const ROWS = Array.from({ length: 13 }, (_, i) => `{"n":${2 * i + 1},"color":"red","text":"row ${2 * i + 1}"}\n`).join('');
/** An order that waits for its payment. */
async function ordered(t) {
  const world = await scene(t);
  const { result } = await buy(world, undefined, { start: Date.now(), now: Date.now });
  world.j41.now = Date.now;
  assert.equal(result.code, 'DATA_READY', result.message);
  return { world, id: result.jobId };
}
/** The network confirms a payment when it was looked at for the third time, so that the program waits for it. */
function slowly(world) {
  const { network } = world.j41;
  let looks = 0;
  network.confirmations = 0;
  world.j41.before = async (what) => { if (what === 'job' && network.txs.size > 0 && (looks += 1) >= 3) for (const txid of network.txs.keys()) network.txs.set(txid, 1); };
  return world;
}
const hireArgs = (world) => ['hire', 'buyer-1', world.agent.iAddress, ...ASK, '--pay'];
const paidOnce = (world, at) => {
  const all = paymentsOf(world);
  assert.equal(all.length, 1, `${at}: ${all.length} transactions that pay`);
  assert.deepEqual([all[0].pays[world.agent.address], all[0].pays[FEE_ADDRESS]], PAID, at);
  return all[0].txid;
};
/** The one JSON object that came out. */
function said({ stdout, stderr }, at) {
  try { return JSON.parse(stdout); } catch { return assert.fail(`${at}: one JSON object, got ${stdout.slice(0, 600)}\n${stderr.slice(0, 600)}`); }
}
/** This Junction41 has no warnings to ask for. The buyer reads that once, before the question. */
function saidBefore(stdout) {
  assert.deepEqual([stdout.split(NOT_SAID).length, stdout.indexOf(NOT_SAID) < stdout.indexOf('(y/N)')], [2, true], stdout);
}
/** No key, no secret and no signed payment in anything that was printed. */
function hidesSecrets(world, ...outs) {
  const { seedHex } = JSON.parse(fs.readFileSync(path.join(world.buyerDir, 'seal-seed.json'), 'utf8'));
  const text = outs.map(({ stdout, stderr }) => stdout + stderr).join('\n');
  for (const secret of [seedHex, world.buyer.wif, ...world.j41.network.broadcasts]) assert.ok(!text.includes(secret), 'a secret was printed');
}

test('pay --json: one object, and one payment; the same again says the same', async (t) => {
  const { world, id } = await ordered(t);
  const args = ['pay', 'buyer-1', id, '--json', '--yes'];
  const first = await run(world, args);
  const out = said(first, 'first');
  const txid = paidOnce(world, 'first');
  assert.deepEqual([out.warning, out.warningUnknown], [null, NOT_SAID]);
  assert.deepEqual([first.code, out.ok, out.code, out.step, out.jobId, out.txid, out.next], [0, true, 'PAID', 'released', id, txid, `j41-dispatcher data-open buyer-1 ${id}`]);
  const history = JSON.parse(fs.readFileSync(path.join(world.home, '.j41/dispatcher/send-history.json'), 'utf8'));
  assert.equal(history.perJob[`payment:${id}`].length, 1, 'the spend limits know it');
  const second = await run(world, args);
  assert.deepEqual([second.code, said(second, 'second').code, said(second, 'second').txid], [0, 'PAID', txid]);
  paidOnce(world, 'second');
  hidesSecrets(world, first, second);
});

test('before the money for data leaves, the order, the note and the wallet\'s stamp are on the disk itself', async (t) => {
  for (const [what, args, begin] of [['pay', ({ id }) => ['pay', 'buyer-1', id], ordered], ['hire --pay', ({ world }) => hireArgs(world), async (tt) => ({ world: await sceneWithData(tt) })]]) {
    const order = await begin(t);
    const { world } = order;
    const report = path.join(world.home, 'on-disk.json');
    const out = await run(world, [...args(order), '--json', '--yes'], { env: { NODE_OPTIONS: `--require ${path.join(__dirname, 'fixtures', 'on-disk.js')}`, ON_DISK_AT: '/v1/tx/broadcast', ON_DISK_REPORT: report } });
    const { ok, jobId } = said(out, what);
    assert.equal(ok, true, what);
    const { lost, flushed } = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.deepEqual(lost, [], `${what}: not on the disk yet`);
    for (const file of [`payments/${jobId}.json`, 'agents/buyer-1/wallet-pending.json', 'spend-ledger.jsonl']) assert.ok(flushed.includes(file), `${what}: ${file} isn't among ${flushed}`);
    if (what !== 'pay') assert.ok(flushed.some((f) => /^agents\/buyer-1\/data-purchases\/.*\.json$/.test(f)), `${flushed}`);
  }
});

test('pay for a person: it asks once, and a no is a no', async (t) => {
  const { world, id } = await ordered(t);
  const no = await run(world, ['pay', 'buyer-1', id], { stdin: 'n\n' });
  assert.deepEqual([no.code, world.j41.network.broadcasts.length], [0, 0], no.stderr);
  assert.match(no.stdout, /Nothing was paid\./);
  // Without a terminal nobody can answer, and a script mustn't take that for a payment.
  for (const args of [['pay', 'buyer-1', id], hireArgs(world)]) {
    const nobody = await run(world, args, { isTerminal: false });
    assert.deepEqual([nobody.code, nobody.stderr.trim().split('\n').at(-1), world.j41.network.broadcasts.length], [1, '❌ Nobody answered, so nothing was paid. Without a terminal, pass --yes.', 0], nobody.stdout);
  }
  const yes = await run(world, ['pay', 'buyer-1', id], { stdin: 'y\n' });
  assert.equal(yes.code, 0, yes.stderr);
  assert.equal(yes.stdout.split('(y/N)').length, 2, yes.stdout);
  assert.match(yes.stdout, /0\.01365 VRSCTEST.*\(y\/N\)/);
  saidBefore(yes.stdout);
  assert.match(yes.stdout, /It is paid for, and the data is yours\. Open it with: j41-dispatcher data-open buyer-1/);
  paidOnce(world, 'a person');
});

test('what `pay` is told reaches the payment: the spend limits, a wallet that is free again, --force, --pay-again and --txid', async (t) => {
  const payAs = async ({ world, id }, more = [], env = {}) => {
    let timer;
    const out = await run(world, ['pay', 'buyer-1', id, '--json', '--yes', ...more], { env, hasStarted: (child) => { timer = setTimeout(() => child.kill('SIGKILL'), 45_000); } });
    clearTimeout(timer);
    assert.equal(out.signal, null, `it waits for ever: ${more}`);
    return { status: out.code, ...said(out, more.join(' ')) };
  };
  const spent = (world, txid) => fs.writeFileSync(path.join(world.buyerDir, 'wallet-pending.json'), JSON.stringify({ txid, at: Date.now(), jobId: 'another' }));
  const OTHER = 'ab'.repeat(32);

  const first = await ordered(t);
  const denied = await payAs(first, [], { J41_REFUND_MAX_VALUE_MULT: '0.5' });
  assert.deepEqual([denied.status, denied.code, first.world.j41.network.broadcasts.length], [1, 'SPEND_DENIED', 0], denied.message);
  first.world.j41.network.txs.set(OTHER, 1);
  spent(first.world, OTHER);
  assert.equal((await payAs(first)).txid, paidOnce(first.world, 'the wallet\'s last payment has arrived'));

  const forced = await ordered(t);
  spent(forced.world, OTHER);
  assert.equal((await payAs(forced, ['--force'])).txid, paidOnce(forced.world, '--force'));

  // A payment was begun, and its note is gone.
  const begun = async () => {
    const order = await ordered(t);
    const dir = path.join(order.world.buyerDir, 'data-purchases');
    const file = path.join(dir, fs.readdirSync(dir).find((name) => name.endsWith('.json')));
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), step: 'paying' }));
    return order;
  };
  const again = await begun();
  assert.deepEqual([(await payAs(again)).code, again.world.j41.network.broadcasts.length], ['PAY_UNKNOWN', 0]);
  assert.equal((await payAs(again, ['--pay-again'])).txid, paidOnce(again.world, '--pay-again'));

  const found = await begun();
  found.world.j41.network.txs.set(OTHER, 1);
  const named = await payAs(found, ['--txid', OTHER]);
  assert.deepEqual([named.status, named.code, named.txid, found.world.j41.reports, found.world.j41.network.broadcasts.length], [0, 'PAID', OTHER, [OTHER], 0], named.message);
});

test('hire without --pay orders, and pays nothing', async (t) => {
  const world = await scene(t);
  const args = hireArgs(world).filter((arg) => arg !== '--pay');
  for (const at of ['ordered', 'the same again']) {
    const out = await run(world, [...args, '--json', '--yes']);
    assert.deepEqual([out.code, said(out, at).code, jobsOf(world).length, world.j41.network.broadcasts.length], [0, 'DATA_READY', 1, 0], at);
  }
});

test('hire --pay: orders, waits, pays and ends with the data; a person is asked once', async (t) => {
  const world = await sceneWithData(t);
  const out = await run(world, [...hireArgs(world), '--json', '--yes']);
  const { ok, code, step, txid, file, warning, warningUnknown } = said(out, 'hire --pay');
  assert.deepEqual([warning, warningUnknown], [null, NOT_SAID]);
  assert.deepEqual([out.code, ok, code, step, txid], [0, true, 'DATA_OPENED', 'opened', paidOnce(world, 'hire --pay')]);
  assert.equal(fs.readFileSync(file, 'utf8'), ROWS);
  // The same again pays nothing: it is bought. The data can go to another folder.
  const to = path.join(world.home, 'my rows');
  const again = await run(world, [...hireArgs(world), '--json', '--yes', '--out', to]);
  assert.deepEqual([again.code, said(again, 'again').code, said(again, 'again').txid, jobsOf(world).length], [0, 'DATA_OPENED', paidOnce(world, 'again'), 1]);
  assert.equal(fs.readFileSync(path.join(to, 'apples-edition-1.jsonl'), 'utf8'), ROWS);
  hidesSecrets(world, out, again);

  const other = await sceneWithData(t);
  const person = await run(other, hireArgs(other), { stdin: 'y\ny\n' });
  assert.equal(person.code, 0, person.stderr);
  assert.equal(person.stdout.split('(y/N)').length, 2, person.stdout);
  saidBefore(person.stdout);
  assert.match(person.stdout, /✅ It is paid for, and the data is yours\.\n[\s\S]*Fetching part 1 of 2[\s\S]*✅ Your data is in /);
  paidOnce(other, 'a person');

  // An order from before: nobody has agreed to pay for it yet.
  const { world: third } = await ordered(t);
  const asked = await run(third, hireArgs(third), { stdin: 'n\n' });
  assert.deepEqual([asked.code, asked.stdout.split('(y/N)').length, third.j41.network.broadcasts.length], [0, 2, 0], asked.stdout);

  const without = await scene(t);
  const unanswered = await run(without, hireArgs(without), { isTerminal: false });
  assert.deepEqual([unanswered.code, jobsOf(without).length], [1, 0]);
  assert.match(unanswered.stderr, /Nobody answered, so nothing was ordered\. Without a terminal, pass --yes\./);
  const nobody = await run(without, hireArgs(without), { stdin: 'n\n' });
  assert.deepEqual([nobody.code, jobsOf(without).length, without.j41.network.broadcasts.length], [0, 0, 0], nobody.stderr);
});

test('what the seller stored is wrong: both commands end with 1, and nothing is paid', async (t) => {
  const world = await setUp(t);
  world.j41.ordered = (job) => deliver(world, job, { change: (m) => ({ ...m, parts: m.parts.slice(1) }) });
  const hired = await run(world, [...hireArgs(world), '--json', '--yes']);
  const first = said(hired, 'hire');
  assert.deepEqual([hired.code, first.ok, first.code, first.step], [1, false, 'PAY_MANIFEST_WRONG', 'sealed']);
  const paid = await run(world, ['pay', 'buyer-1', first.jobId, '--json', '--yes']);
  assert.deepEqual([paid.code, said(paid, 'pay').code, world.j41.network.broadcasts.length], [1, 'PAY_MANIFEST_WRONG', 0]);
});

test('hire --pay: the money is gone and the data can\'t be opened: it says that it is paid, and how it goes on', async (t) => {
  const world = await sceneWithData(t);
  const folder = path.join(world.home, 'taken');
  // Somebody puts a file there while it is paid for.
  world.j41.before = async (what) => { if (what === 'sealed') fs.writeFileSync(folder, ''); };
  const out = await run(world, [...hireArgs(world), '--json', '--yes', '--out', folder]);
  const { ok, code, message, txid, jobId, step } = said(out, 'no folder');
  assert.deepEqual([out.code, ok, code, txid, step], [1, false, 'OUT_NOT_A_FOLDER', paidOnce(world, 'no folder'), 'released']);
  assert.match(message, /^It is paid for, and the data is yours\. .* isn't a folder\. Name another one with --out\./);
  const opened = said(await run(world, ['data-open', 'buyer-1', jobId, '--json', '--yes']), 'data-open');
  assert.deepEqual([opened.code, fs.readFileSync(opened.file, 'utf8')], ['DATA_OPENED', ROWS]);

  const without = await scene(t);
  const unpaid = await run(without, [...hireArgs(without).filter((arg) => arg !== '--pay'), '--out', '/nowhere', '--json', '--yes']);
  assert.deepEqual([unpaid.code, said(unpaid, '--out alone').code, jobsOf(without).length], [1, 'OUT_NOT_USED', 0]);
});

test('hire --pay --out: a folder that the data can\'t go into is found before anything is ordered', async (t) => {
  const world = await sceneWithData(t);
  const inHome = (name) => path.join(world.home, name);
  fs.writeFileSync(inHome('a file'), '');
  fs.mkdirSync(inHome('full'));
  fs.writeFileSync(inHome('full/mine'), '');
  for (const [out, code] of [[inHome('a file'), 'OUT_NOT_A_FOLDER'], [inHome('full'), 'OUT_NOT_EMPTY'], ['', 'OUT_NOT_A_FOLDER'], ['/proc/nope/data', 'OUT_NOT_USABLE']]) {
    const ran = await run(world, [...hireArgs(world), '--json', '--yes', '--out', out]);
    const end = said(ran, out);
    assert.deepEqual([ran.code, end.ok, end.code, jobsOf(world).length], [1, false, code, 0], `${out}: ${end.message}`);
    assert.match(end.message, /Nothing was ordered\./);
  }
  // The folder of this order from before is no stranger's.
  const args = [...hireArgs(world), '--json', '--yes', '--out', inHome('mine')];
  assert.equal(said(await run(world, args), 'first').code, 'DATA_OPENED');
  const again = said(await run(world, args), 'again');
  assert.notEqual(again.code, 'OUT_NOT_EMPTY', again.message);
});

test('hire --pay and pay: what somebody owes the buyer is said, to a person and to a program', async (t) => {
  const note = 'You paid 5 VRSCTEST too much. The seller owes it to you.';
  const overpaid = async () => {
    const world = await sceneWithData(t);
    world.j41.after = async () => { for (const { payment } of jobsOf(world)) payment.overpaid = [{ txid: 'dd'.repeat(32), part: 'seller', amount: 5, message: note }]; };
    return world;
  };
  const world = await overpaid();
  const hired = said(await run(world, [...hireArgs(world), '--json', '--yes']), 'hire');
  assert.deepEqual([hired.code, hired.notes], ['DATA_OPENED', [note]]);
  const paid = said(await run(world, ['pay', 'buyer-1', hired.jobId, '--json', '--yes']), 'pay');
  assert.deepEqual([paid.code, paid.notes], ['PAID', [note]]);
  const other = await overpaid();
  const person = await run(other, [...hireArgs(other), '--yes']);
  assert.ok(person.stdout.includes(`It is paid for, and the data is yours. ${note}`), person.stdout + person.stderr);
});

test('hire --pay: it is paid, and the data doesn\'t come: nobody is sent back to `hire`, which could order a newer edition', async (t) => {
  const world = await sceneWithData(t);
  for (const [what, code, answer] of [['sealed', 'HTTP_ERROR', { status: 502 }], ['get', 'PART_UNREADABLE', { status: 500, code: 'PART_UNREADABLE' }]]) {
    world.j41.before = async (w) => (w === what && jobsOf(world)[0].sale.stage === 'released' ? answer : undefined);
    const out = await run(world, [...hireArgs(world), '--json', '--yes']);
    const { message, ...end } = said(out, what);
    assert.deepEqual([out.code, end.ok, end.code, end.step, end.txid], [1, false, code, 'released', paidOnce(world, what)], message);
    assert.deepEqual([end.next, 'retryable' in end], [`j41-dispatcher data-open buyer-1 ${end.jobId}`, false]);
    assert.ok(message.startsWith('It is paid for, and the data is yours. ') && message.endsWith(`Go on with: ${end.next}`), message);
  }
  const [{ id }] = jobsOf(world);
  const folder = path.join(world.home, 'taken');
  world.j41.before = async (what) => { if (what === 'job') fs.writeFileSync(folder, ''); };
  const person = await run(world, [...hireArgs(world), '--yes', '--out', folder]);
  assert.ok(person.stderr.includes(`Go on with: j41-dispatcher data-open buyer-1 ${id} --out <folder>`), person.stderr);
});

/** Every place where it can be cut off. How many files it writes is found out by going on until one run gets through. */
async function cutOffEverywhere(t, begin, places, [endCode, endStep] = ['PAID', 'released']) {
  const one = async (at) => {
    const { world, args } = await begin(t);
    const first = await run(world, args, { killAt: at });
    if (first.signal !== 'SIGKILL') {
      paidOnce(world, at);
      return false;
    }
    const second = await run(world, args);
    const out = said(second, at);
    assert.deepEqual([out.ok, out.code, out.step, out.txid], [true, endCode, endStep, paidOnce(world, at)], `${at}: ${out.message}`);
    // `sale`: a number that was given out and never written down is lost.
    assert.deepEqual([jobsOf(world).length, stateOf(world, out.sale).step, [...new Set(world.j41.reports)]], [1, endStep, [out.txid]], at);
    if (out.file) assert.equal(fs.readFileSync(out.file, 'utf8'), ROWS, at);
    hidesSecrets(world, first, second);
    return true;
  };
  const both = (what) => ['before', 'after'].map((when) => `${what} ${when}`);
  for (let i = 0; i < places.length; i += 4) {
    const points = places.slice(i, i + 4).flatMap(both);
    const went = await Promise.all(points.map(one));
    assert.deepEqual(points.filter((_, n) => !went[n]), [], 'each is reached');
  }
  let writes = 0;
  for (let more = true; more;) {
    const went = await Promise.all([1, 2, 3, 4].flatMap((n) => both(`write ${writes + n}`)).map(one));
    writes += went.filter(Boolean).length / 2;
    more = went.every(Boolean);
  }
  return writes;
}
const CALLS = ['/sealed', '/payment-qr', '/v1/tx/utxos', '/v1/tx/broadcast', '/payment-combined'];

test('pay: killed before and after every write and every call: the next run ends with the data and one payment', async (t) => {
  const begin = async () => {
    const { world, id } = await ordered(t);
    return { world: slowly(world), args: ['pay', 'buyer-1', id, '--json', '--yes'] };
  };
  const writes = await cutOffEverywhere(t, begin, ['paying', 'paid', 'released', ...CALLS]);
  assert.ok(writes >= 9, `the purchase, the payment's note and the wallet's stamp, ${writes} writes`);
});

test('hire --pay: killed before and after every write and every call: one order, one payment, and the data', async (t) => {
  const begin = async () => {
    const world = slowly(await sceneWithData(t));
    return { world, args: [...hireArgs(world), '--json', '--yes'] };
  };
  const writes = await cutOffEverywhere(t, begin, ['priced', 'keyed', 'hired', 'sealed', 'paying', 'paid', 'released', 'opened', '/v1/jobs', ...CALLS, '/parts/1', '/parts/2'], ['DATA_OPENED', 'opened']);
  assert.ok(writes >= 16, `${writes} writes`);
});

test('no other way pays for data: pay-shielded and scripts/pay-jobs.js', async (t) => {
  const { world, id } = await ordered(t);
  const shielded = await run(world, ['pay-shielded', 'buyer-1', id, '--json', '--yes']);
  const { code, message } = said(shielded, 'pay-shielded');
  assert.deepEqual([shielded.code, code], [1, 'PAY_SEPARATELY']);
  assert.match(message, /j41-dispatcher pay <buyer> <job>/);
  assert.match((await run(world, ['pay-shielded', 'buyer-1', id, '--yes'])).stderr, /j41-dispatcher pay <buyer> <job>/);
  const { wif, identity, iAddress } = world.buyer;
  const script = await new Promise((resolve) => {
    const env = { ...process.env, HOME: world.home, J41_API_URL: world.j41.url, J41_WIF: wif, J41_IDENTITY: identity, J41_IADDRESS: iAddress, J41_PLATFORM_FEE_ADDRESS: FEE_ADDRESS };
    execFile(process.execPath, [path.join(__dirname, '..', 'scripts', 'pay-jobs.js'), id], { env, timeout: 60_000 }, (_, stdout, stderr) => resolve(`${stdout}\n${stderr}`));
  });
  assert.match(script, /refused.*j41-dispatcher pay <buyer> <job>/);
  assert.equal(world.j41.hits.filter((h) => h.startsWith('invoice') || h.startsWith('look')).length, 0);
  assert.equal(world.j41.network.broadcasts.length, 0);
});

test('Junction41 calls an order for data an ordinary job: nothing is paid while it doesn\'t show the data', async (t) => {
  const { world, id } = await ordered(t);
  const { jobHash, amount, currency } = world.j41.jobs.get(id);
  const plain = {
    id, jobHash, amount, currency, status: 'accepted', buyerVerusId: world.buyer.iAddress, sellerVerusId: world.agent.iAddress,
    payment: { address: world.agent.iAddress, platformFeeAddress: FEE_ADDRESS },
  };
  let paying;
  let asked = 0;
  world.j41.before = async (what) => {
    if (what !== 'job') return undefined;
    if ((asked += 1) === 6) paying.kill('SIGKILL'); // it waits for the data, for as long as the order stands
    return { data: plain };
  };
  const { stdout } = await run(world, ['pay', 'buyer-1', id, '--json', '--yes'], { hasStarted: (child) => { paying = child; } });
  assert.deepEqual([stdout, world.j41.network.broadcasts.length], ['', 0]);
  const shielded = await run(world, ['pay-shielded', 'buyer-1', id, '--json', '--yes']);
  assert.deepEqual([shielded.code, JSON.parse(shielded.stdout).code, world.j41.network.broadcasts.length], [1, 'PAY_SEPARATELY', 0]);
});
