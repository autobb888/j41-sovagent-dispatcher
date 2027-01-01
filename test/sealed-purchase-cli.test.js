'use strict';
/**
 * Data bought with the commands themselves, each a process of its own: `hire`, `hire --pay`, `pay`, `data-open` and what comes after. Every order is sealed: the seller is this
 * same program, and Junction41 a stand-in that can read none of it (helpers/sealed-purchase-scene.js).
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createPurchaseScene, SELLER } = require('./helpers/sealed-purchase-scene');
const { rowsTo } = require('./helpers/sealed-sale-scene');

const ROWS = rowsTo(40).split(/(?<=\n)/).filter((row) => row.includes('"red"')).join('');
const HIRE = ['hire', 'one', SELLER, '--dataset', 'apples', '--where', 'color:eq:red'];
const PAY = [...HIRE, '--pay'];
const ORDER = 'POST /v1/jobs';
const count = (x, at) => x.asked.filter((a) => a === at).length;
/** What came out as JSON. */
const said = async (x, args, o) => {
  const is = await x.run(args, o);
  assert.ok(is.out, `one JSON object, got ${is.stdout.slice(0, 600)}\n${is.stderr.slice(0, 900)}`);
  return { ...is.out, status: is.status };
};

test('hire without --pay orders, and pays nothing; the same again is the same order', async (t) => {
  const x = await createPurchaseScene(t);
  for (const at of ['ordered', 'the same again']) {
    const { status, code, sealed } = await said(x, HIRE);
    assert.deepEqual([status, code, sealed, x.j41.jobs.size, x.payments().length], [0, 'DATA_READY', true, 1, 0], at);
  }
});

test('hire --pay: orders, waits, pays and ends with the data; the same again pays nothing', async (t) => {
  const x = await createPurchaseScene(t);
  const is = await said(x, PAY);
  assert.deepEqual([is.status, is.ok, is.code, is.step, is.sealed, x.payments().length], [0, true, 'DATA_OPENED', 'opened', true, 1], is.message);
  assert.equal(is.txid, x.reports[0]);
  assert.equal(fs.readFileSync(is.file, 'utf8'), ROWS);
  const to = path.join(x.home, 'my rows');
  const again = await said(x, [...PAY, '--out', to]);
  assert.deepEqual([again.status, again.code, again.txid, x.j41.jobs.size, x.payments().length], [0, 'DATA_OPENED', is.txid, 1, 1], again.message);
  assert.equal(fs.readFileSync(path.join(to, 'apples-edition-1.jsonl'), 'utf8'), ROWS);
});

test('before the money for data leaves, the order with its key, the note and the wallet\'s stamp are on the disk itself', async (t) => {
  const x = await createPurchaseScene(t);
  const [report, fixture] = [path.join(x.home, 'on-disk.json'), (name) => path.join(__dirname, 'fixtures', name)];
  const { jobId, code } = await said(x, PAY, { env: { NODE_OPTIONS: `--require ${fixture('sealed-hires-on.js')} --require ${fixture('on-disk.js')}`, ON_DISK_AT: '/v1/tx/broadcast', ON_DISK_REPORT: report } });
  assert.equal(code, 'DATA_OPENED');
  const { lost, flushed } = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.deepEqual(lost, [], 'not on the disk yet');
  for (const file of [`payments/${jobId}.json`, 'agents/one/wallet-pending.json', 'spend-ledger.jsonl', `agents/one/data-purchases/${x.files()[0]}`]) assert.ok(flushed.includes(file), `${file} isn't among ${flushed}`);
  assert.ok(flushed.some((f) => f.startsWith('agents/one/sealed-hires/')), `${flushed}`);
});

test('what keeps data from being ordered or paid is known before the yes: nobody is asked, nothing is ordered and no money moves', async (t) => {
  const x = await createPurchaseScene(t);
  const dir = path.join(x.home, '.j41', 'dispatcher');
  const sends = path.join(dir, 'send-history.json');
  /** As a person, who would be asked, and as a program. */
  const refuses = async (code, { isProgramOnly = false, more = [] } = {}) => {
    const is = await said(x, [...PAY, ...more]);
    assert.deepEqual([is.status, is.code, x.j41.jobs.size, x.broadcasts.length], [1, code, 0, 0], JSON.stringify(is));
    if (isProgramOnly) return;
    const { stdout, stderr } = await x.run([...PAY, ...more], { typed: 'y\ny\n' });
    assert.doesNotMatch(stdout, /\(y\/N\)/, `${code}: ${stdout}${stderr}`);
    assert.deepEqual([x.j41.jobs.size, x.broadcasts.length], [0, 0], code);
  };
  x.front = ({ at }) => (at === 'GET /v1/tx/utxos' ? { data: { utxos: [{ txid: 'ab'.repeat(32), vout: 0, satoshis: 1000, height: 10, address: x.me.address }] } } : undefined);
  await refuses('PAY_FAILED');
  x.front = null;
  fs.writeFileSync(sends, JSON.stringify({ perJob: {}, global: Array.from({ length: 10 }, () => ({ timestamp: Date.now() - 60_000, amount: 1 })) }));
  const questions = () => x.asked.filter((at) => at.endsWith('/question')).length;
  const before = questions();
  await refuses('SPEND_DENIED', { isProgramOnly: true }); // a person's own yes has no such limit
  assert.equal(questions(), before, 'and the seller counts nothing for it');
  fs.rmSync(sends);
  await refuses('OVER_MAX_TOTAL', { more: ['--max-total', '0.001'] });
  x.j41.sealedKinds = ['agent'];
  await refuses('HIRE_KIND_NOT_YET');
});

test('hire --pay for a person: who can read it stands before the price, they are asked once, and the data is there', async (t) => {
  const x = await createPurchaseScene(t);
  const { status, stdout, stderr } = await x.run(PAY, { typed: 'y\ny\n' });
  assert.equal(status, 0, stderr);
  assert.equal(stdout.split('(y/N)').length, 2, stdout);
  const [reads, total, asked, paid] = [/Who reads it: Junction41 doesn't get your order or what you buy\./, /Total: 0\.021 VRSCTEST/, /\(y\/N\)/, /✅ It is paid for, and the data is yours\./].map((is) => stdout.search(is));
  assert.ok(reads >= 0 && reads < total && total < asked && asked < paid, stdout);
  assert.match(stdout, /Fetching part 1 of 2[\s\S]*✅ Your data is in /);
  assert.equal(x.payments().length, 1);
});

test('a folder that the data can\'t go into is found before anything is ordered, or asked', async (t) => {
  const x = await createPurchaseScene(t);
  const inHome = (name) => path.join(x.home, name);
  fs.writeFileSync(inHome('a file'), '');
  fs.mkdirSync(inHome('full'));
  fs.writeFileSync(inHome('full/mine'), '');
  for (const [out, code] of [[inHome('a file'), 'OUT_NOT_A_FOLDER'], [inHome('full'), 'OUT_NOT_EMPTY'], ['', 'OUT_NOT_A_FOLDER'], ['/proc/nope/data', 'OUT_NOT_USABLE']]) {
    const end = await said(x, [...PAY, '--out', out]);
    assert.deepEqual([end.status, end.ok, end.code], [1, false, code], `${out}: ${end.message}`);
    assert.match(end.message, /Nothing was ordered\./);
  }
  const alone = await said(x, [...HIRE, '--out', '/nowhere']);
  assert.deepEqual([alone.status, alone.code], [1, 'OUT_NOT_USED']);
  assert.deepEqual([x.j41.jobs.size, x.asked.filter((at) => at.endsWith('/question')).length], [0, 0]);
});

test('the money is gone and the data can\'t be opened: it says that it is paid, and how it goes on', async (t) => {
  const x = await createPurchaseScene(t);
  const folder = path.join(x.home, 'taken');
  x.front = async ({ at }) => { if (at === 'POST /v1/tx/broadcast') fs.writeFileSync(folder, ''); }; // somebody puts a file there while it is paid for
  const is = await said(x, [...PAY, '--out', folder]);
  assert.deepEqual([is.status, is.ok, is.code, is.txid, is.step, x.payments().length], [1, false, 'OUT_NOT_A_FOLDER', x.reports[0], 'released', 1]);
  assert.match(is.message, /^It is paid for, and the data is yours\. .* isn't a folder\. Name another one with --out\./);
  // Its parts don't come either, for a while.
  x.front = async ({ at }) => (at.startsWith('GET ') && at.includes('/parts/') ? { status: 500, code: 'PART_UNREADABLE' } : undefined);
  const later = await said(x, PAY);
  assert.deepEqual([later.status, later.code, later.next, 'retryable' in later], [1, 'PART_UNREADABLE', `j41-dispatcher data-open one ${is.jobId}`, false], later.message);
  x.front = null;
  const opened = await said(x, ['data-open', 'one', is.jobId]);
  assert.deepEqual([opened.code, fs.readFileSync(opened.file, 'utf8'), x.j41.jobs.size, x.payments().length], ['DATA_OPENED', ROWS, 1, 1]);
});

test('above --max-total nothing is ordered, and an open order isn\'t gone on with', async (t) => {
  const x = await createPurchaseScene(t);
  const none = await said(x, [...PAY, '--max-total', '0.02099999']);
  assert.deepEqual([none.code, none.total, x.j41.jobs.size], ['OVER_MAX_TOTAL', '0.021', 0], none.message);
  assert.equal((await said(x, [...HIRE, '--max-total', '0.021'])).code, 'DATA_READY');
  const less = await said(x, [...PAY, '--max-total', '0.01']);
  assert.deepEqual([less.code, x.j41.jobs.size, x.payments().length], ['OVER_MAX_TOTAL', 1, 0]);
});

test('a payment that no block has yet gives no data, whatever it costs: `pay` waits for it, and says so', async (t) => {
  const x = await createPurchaseScene(t);
  x.confirmations = 0;
  const { jobId } = await said(x, HIRE);
  let looks = 0;
  let early = null;
  x.front = async ({ at }) => {
    if (at !== `GET /v1/jobs/${jobId}` || !x.reports.length || (looks += 1) !== 2) return;
    early = await said(x, ['data-open', 'one', jobId]);
    for (const txid of x.network.keys()) x.network.set(txid, 1);
  };
  const { status, stdout, stderr } = await x.run(['pay', 'one', jobId, '--yes'], { typed: '' });
  assert.equal(status, 0, stdout + stderr);
  assert.match(stdout, /it has 0 of 1 confirmations\. Each takes about a minute, and then the data is yours\./);
  assert.deepEqual([early?.status, early?.code, early?.files], [1, 'DATA_NOT_PAID', undefined]);
  assert.equal((await said(x, ['data-open', 'one', jobId])).code, 'DATA_OPENED');
});

test('what was bought, afterwards: the list, the hire itself, a yes to it and a review', async (t) => {
  const x = await createPurchaseScene(t);
  const { jobId, file } = await said(x, PAY);
  const { purchases: [one, ...more] } = JSON.parse((await x.run(['data-purchases', 'one', '--json'], { typed: '' })).stdout);
  assert.deepEqual([one.step, one.jobId, one.sealed, one.rows, one.datasetId, one.files, more], ['opened', jobId, true, 20, 'apples', [file], []]);
  const list = await x.run(['data-purchases', 'one'], { typed: '' });
  assert.match(list.stdout, /apples, edition 1\): 20 rows, for 0\.02 VRSCTEST and the fee/);
  assert.match(list.stdout, /Who reads it: Junction41 doesn't get your order or what you buy\./);
  const shown = await x.run(['sealed', 'show', jobId], { typed: '' });
  assert.match(shown.stdout, /Junction41 doesn't get your order or what you buy\.[\s\S]*── the order ──\n│ \{"buy":"rows"/);
  assert.match(shown.stdout, /the seller: delivery/);
  const done = await said(x, ['complete', 'one', jobId]);
  assert.deepEqual([done.status, done.ok, x.job(jobId).status], [0, true, 'completed'], JSON.stringify(done));
  // It is one's own for good, and Junction41 is asked nothing for it.
  assert.equal((await said(x, ['data-open', 'one', jobId])).code, 'DATA_OPENED');
});

test('an order that the seller hasn\'t taken yet is shown as that, and can be cancelled', async (t) => {
  const x = await createPurchaseScene(t);
  x.program.poll = async () => {}; // their program doesn't run
  const { result } = await x.buy({ limit: '2' }, { onNap: async () => { throw new Error('nobody waits'); } });
  const shown = await x.run(['sealed', 'show', result.jobId], { typed: '' });
  assert.match(shown.stdout, /── the order ──[\s\S]*The seller hasn't taken it yet/);
  const { status, stdout, stderr } = await x.run(['cancel', 'one', result.jobId, '--yes'], { typed: '' });
  assert.deepEqual([status, x.job(result.jobId).status], [0, 'cancelled'], stdout + stderr);
  assert.equal(count(x, ORDER), 1);
});
