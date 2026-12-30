'use strict';
/**
 * Part 3 of SovData sales, Task 8c: what was bought is fetched, opened, checked against what was ordered, and put into the
 * person's folder. The parts are sealed by the seller's own program, and come from a Junction41 that answers as the backend
 * does (helpers/sale-world.js). A seller who cheats seals something else in their place, and signs for it.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decodeProof, encodeProof, toHex } = require('@junction41/sovagent-sdk/sovdata');
const { nodeFix } = require('../src/doctor');
const { holdFile } = require('../src/file-lock');
const { RED, HOUR, answer, hitsOf, stateOf, bought, sendAgain, boughtBytes, open, pay } = require('./helpers/sale-buyer');
const { rowsTo, newIdentity, askAgain, sha256 } = require('./helpers/sale-world');

const DAY = 24 * HOUR;
const HURT = path.join(__dirname, 'fixtures', 'open-child-hurt.js');
const hurt = (how) => ({ childFlags: ['--require', HURT, `--title=${how}`] });
const REDS = rowsTo(26).split('\n').filter((line) => line.includes('red')).map((line) => `${line}\n`).join('');
const WHOLE = { whole: true };
const FILE = { id: 'guide', kind: 'file', wholePrice: '0.5' };

const inFolder = (folder) => (fs.existsSync(folder) ? fs.readdirSync(folder).sort() : []);
const nothingIn = (folder) => assert.deepEqual(inFolder(folder), [], 'something is in the person\'s folder');
const getsOf = ({ j41 }) => j41.gets.map(({ no, from, bytes }) => [no, from, bytes]);
const edit = (content, change) => new Uint8Array(Buffer.from(change(Buffer.from(content).toString())));
const gone = { connect: async () => { throw Object.assign(new Error('nobody is there'), { code: 'NETWORK_ERROR', cause: { code: 'ECONNREFUSED' } }); } };

/** The disk gives the first `times` reads of this file back with one byte changed. The file itself stays right. Returns what ends that. */
function misread(t, file, times) {
  const real = fs.createReadStream;
  const stop = () => { fs.createReadStream = real; };
  t.after(stop);
  let left = times;
  fs.createReadStream = (name, ...rest) => {
    if (![file, `${file}.old`].includes(name) || left-- <= 0) return real(name, ...rest);
    const bytes = fs.readFileSync(name);
    bytes[9] ^= 1;
    return require('node:stream').Readable.from([bytes]);
  };
  return stop;
}

/** What a run says when it ends without the data: with this code, and nothing in the folder. */
function refused({ result }, code, words, folder) {
  assert.deepEqual([result.ok, result.code], [false, code], result.message);
  assert.match(result.message, words);
  if (folder) nothingIn(folder);
  return result;
}
/** Nobody reads that it is the seller's fault, or that a dispute helps. */
const notTheSeller = ({ result: { message, next = '' } }) => assert.doesNotMatch(`${message} ${next}`, /dispute|isn't what you ordered/);

// ── the whole way ───────────────────────────────────────────────────────────

test('rows that were bought are fetched, opened, checked, and put into the person\'s folder', async (t) => {
  const { world, id, job, sale, folder, parts } = await bought(t);
  const { result, text, logins } = await open(world, id);
  const file = path.join(folder, 'apples-edition-1.jsonl');
  assert.deepEqual(result, {
    ok: true, code: 'DATA_OPENED', file, format: 'jsonl', files: [file], isProved: true, signed: true,
    message: `Your data is in ${file} (${Buffer.byteLength(REDS)} bytes). It was checked: it has the 13 rows that you asked for, and the seller's proof shows that they are in edition 1. `
      + `What came from the seller stays in ${parts}. Delete that folder when you don't need it any more.`,
    step: 'opened', jobId: id, jobHash: job.view.jobHash, seller: world.agent.iAddress, datasetId: 'apples', edition: 1, sale: 1, buy: 'rows', rows: 13, bytes: 497,
    price: '0.001', amount: '0.013', fee: '0.00065', total: '0.01365', currency: 'VRSCTEST', payBy: sale.payBy, openBy: sale.partsExpireAt, storedIn: parts,
  });
  assert.equal(fs.readFileSync(file, 'utf8'), REDS);
  assert.deepEqual([inFolder(folder), inFolder(parts)], [['apples-edition-1.jsonl'], ['1', '2', 'delivery.json']]);
  for (const [no, { bytes }] of job.parts) assert.deepEqual(fs.readFileSync(path.join(parts, String(no))), bytes, 'it is kept as it came');
  for (const mine of [file, path.join(parts, '1'), path.join(parts, 'delivery.json')]) assert.equal(fs.statSync(mine).mode & 0o777, 0o600);
  for (const mine of [folder, parts]) assert.equal(fs.statSync(mine).mode & 0o777, 0o700);
  const { step, files, partsExpireAt, signature } = stateOf(world);
  assert.deepEqual([step, files, partsExpireAt, signature], ['opened', [file], sale.partsExpireAt, { signed: true }]);
  assert.equal(text, ['  Fetching part 1 of 2 (613 bytes).', '  Fetching part 2 of 2 (1,045 bytes).', '  Checking the data against what you ordered.'].join('\n'));
  assert.deepEqual([logins, getsOf(world)], [1, [[1, 0, 613], [2, 0, 1045]]]);
});

test('again, also when Junction41 has deleted its copy: what is here opens without asking anybody', async (t) => {
  const { world, id, folder, parts, job } = await bought(t);
  await open(world, id);
  const { hits } = world.j41;
  hits.length = 0;
  job.areDeleted = true;
  const file = path.join(folder, 'apples-edition-1.jsonl');
  const second = await open(world, id, { ...gone, start: world.j41.now() + 30 * DAY });
  assert.deepEqual([second.result.code, second.result.file, hits], ['DATA_OPENED', file, []], second.result.message);
  fs.rmSync(folder, { recursive: true });
  // A version of this program that was wrong about the data may have said so before.
  fs.writeFileSync(`${parts}.json`, JSON.stringify({ ...stateOf(world), wrong: ['ORDER'] }));
  const elsewhere = path.join(world.home, 'elsewhere');
  const third = await open(world, id, { ...gone, wishes: { out: elsewhere } });
  const other = path.join(elsewhere, 'apples-edition-1.jsonl');
  assert.deepEqual([third.result.code, fs.readFileSync(other, 'utf8'), hits], ['DATA_OPENED', REDS, []]);
  assert.deepEqual([stateOf(world).files, stateOf(world).wrong], [[file, other], undefined]);
});

test('a whole dataset is the published edition, byte for byte', async (t) => {
  const { world, id, folder } = await bought(t, WHOLE);
  const { result } = await open(world, id);
  assert.equal(result.code, 'DATA_OPENED', result.message);
  assert.match(result.message, /It was checked: it is edition 1, as the seller published it\. What came/);
  assert.equal(fs.readFileSync(path.join(folder, 'apples-edition-1.jsonl'), 'utf8'), rowsTo(26));
});

test('a file comes out byte for byte, under its own name, and as nothing else', async (t) => {
  const content = Buffer.from(Uint8Array.from({ length: 70_000 }, (_, i) => (i * 31) % 256));
  const { world, id, folder } = await bought(t, { dataset: 'guide', ...WHOLE }, { datasets: [{ ...FILE, content }] });
  for (const format of ['csv', 'jsonl']) {
    refused(await open(world, id, { wishes: { format } }), 'FORMAT_NOT_POSSIBLE', /This is a file, and it comes as it is\. Leave --format out\./, folder);
  }
  const { result } = await open(world, id);
  assert.deepEqual([result.code, result.format, inFolder(folder)], ['DATA_OPENED', 'file', ['a.txt']], result.message);
  assert.deepEqual(fs.readFileSync(path.join(folder, 'a.txt')), content);
});

test('as JSON and as CSV, beside the data as it came; another format is none', async (t) => {
  const datasets = [{ id: 'apples', content: rowsTo(4).replace('row 1', '=1+1'), price: '0.001' }];
  const { world, id, folder } = await bought(t, RED, { datasets });
  assert.doesNotMatch((await open(world, id)).result.message, /formulas/);
  fs.rmSync(folder, { recursive: true });
  const asJson = (await open(world, id, { wishes: { format: 'json' } })).result;
  const inIt = (ending) => path.join(folder, `apples-edition-1.${ending}`);
  assert.deepEqual([asJson.code, asJson.format, asJson.file, asJson.files], ['DATA_OPENED', 'json', inIt('json'), [inIt('jsonl'), inIt('json')]]);
  assert.ok(asJson.message.startsWith(`Your data is in ${inIt('jsonl')} (73 bytes), and as json in ${inIt('json')}. It was checked`), asJson.message);
  const { result } = await open(world, id, { wishes: { format: 'csv' } });
  assert.match(result.message, /Some texts in the csv begin with a ' that isn't in the data: it keeps a spreadsheet from reading them as formulas\./);
  assert.deepEqual(inFolder(folder), ['apples-edition-1.csv', 'apples-edition-1.json', 'apples-edition-1.jsonl']);
  const read = (ending) => fs.readFileSync(path.join(folder, `apples-edition-1.${ending}`), 'utf8');
  assert.equal(read('csv'), '﻿"n","color","text"\r\n1,"red","\'=1+1"\r\n3,"red","row 3"\r\n');
  assert.equal(read('json'), '[\n{"n":1,"color":"red","text":"=1+1"},\n{"n":3,"color":"red","text":"row 3"}\n]\n');
  refused(await open(world, id, { wishes: { format: 'xlsx' } }), 'FORMAT_NOT_POSSIBLE', /can be saved as jsonl, json, csv, and not as xlsx\./);
});

test('an edition without a root of its rows: it is said that nobody can prove where they are from, and that is no failure', async (t) => {
  const { world, id } = await bought(t, RED, { datasets: [{ id: 'apples', content: rowsTo(26), price: '0.001', rowsWithoutRoot: 2_000_001 }] });
  const { result } = await open(world, id);
  assert.deepEqual([result.code, result.isProved], ['DATA_OPENED', false], result.message);
  assert.match(result.message, /It was checked: it has the 13 rows that you asked for\. This edition has no fingerprint of its rows, so nobody can prove later that these rows were in it\./);
});

// ── what isn't this buyer's, or not yet ─────────────────────────────────────

test('until it is paid for, nothing is asked for but the order, and it says what to do', async (t) => {
  const { world, id, job, folder } = await bought(t, RED, { isReleased: false });
  const pay = `j41-dispatcher pay buyer-1 ${id}`;
  const { next } = refused(await open(world, id), 'DATA_NOT_PAID', new RegExp(`The data is yours once it is paid for, and the payment is confirmed\\. Go on with: ${pay}$`), folder);
  assert.equal(next, pay);
  for (const [stage, code, words] of [['hired', 'NOT_PAYABLE_YET', /seller/], ['declined', 'SELLER_DECLINED', /./], ['closed', 'ORDER_EXPIRED', /./]]) {
    answer(job, stage, { declineReason: stage === 'declined' ? 'other' : null, answerBy: new Date(world.j41.now() + DAY).toISOString() });
    const { result } = await open(world, id);
    assert.deepEqual([result.ok, hitsOf(world, 'sealed'), world.j41.gets.length], [false, 0, 0], stage);
    assert.match(result.message, words);
    assert.ok(result.code, code);
  }
});

test('the payment died after the data was handed over: it opens, and says that it is still to be paid', async (t) => {
  const { world, id, job } = await bought(t);
  job.view.status = 'failed';
  const { result } = await open(world, id);
  assert.equal(result.code, 'DATA_OPENED');
  assert.match(result.message, new RegExp(`You have the data already, so please pay for it now: j41-dispatcher pay buyer-1 ${id}`));
});

test('an order from a phone or another computer: where it opens is said', async (t) => {
  const { world, id, parts } = await bought(t);
  const file = `${parts}.json`;
  const right = fs.readFileSync(file);
  fs.writeFileSync(file, '{');
  refused(await open(world, id), 'PURCHASE_FILE_DAMAGED', /can't be read, so this computer doesn't know any more what you ordered.*Put it back from a backup/);
  fs.rmSync(file);
  refused(await open(world, id), 'ORDERED_ELSEWHERE', /open it on the website with the phone that bought it/);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(right), step: 'keyed', jobId: undefined }));
  refused(await open(world, id), 'ORDER_UNFINISHED', /Run the same `hire` command again/);
});

// ── the line ────────────────────────────────────────────────────────────────

test('the line breaks in the middle of each part: it goes on from there, and nothing comes twice', async (t) => {
  const { world, id, folder, job } = await bought(t);
  world.j41.line = ({ from }) => (from < 500 ? { cut: 250 } : {});
  const { result, text, naps } = await open(world, id);
  assert.equal(result.code, 'DATA_OPENED', result.message);
  assert.deepEqual(getsOf(world), [[1, 0, 250], [1, 250, 250], [1, 500, 113], [2, 0, 250], [2, 250, 250], [2, 500, 545]]);
  assert.deepEqual([naps, text.match(/The line broke/g).length], [[2000, 2000, 2000, 2000], 2]);
  assert.equal(fs.readFileSync(path.join(folder, 'apples-edition-1.jsonl'), 'utf8'), REDS);
  assert.equal(job.parts.size, 2);
});

test('Junction41 is gone for a while, is busy, or wants a new sign-in: it waits, and goes on', async (t) => {
  const { world, id } = await bought(t);
  const answers = ['drop', { status: 503, code: 'DOWN' }, { status: 429, code: 'TOO_MANY_TRANSFERS' }, { status: 401, code: 'UNAUTHORIZED' }];
  world.j41.before = async (what) => (what === 'get' ? answers.shift() : undefined);
  const { result, naps, logins } = await open(world, id);
  assert.deepEqual([result.code, naps.length, naps[0] < naps[1] && naps[1] < naps[2], logins], ['DATA_OPENED', 4, true, 2], result.message);
});

test('something on the way doesn\'t know ranges: the part is begun again', async (t) => {
  const { world, id } = await bought(t);
  let isFirst = true;
  world.j41.before = async (what, _, no, body, req) => { if (what === 'get') delete req.headers.range; };
  world.j41.line = () => {
    const cut = isFirst ? { cut: 300 } : {};
    isFirst = false;
    return cut;
  };
  const { result } = await open(world, id);
  assert.equal(result.code, 'DATA_OPENED', result.message);
  assert.deepEqual(getsOf(world).map(([no, from]) => [no, from]), [[1, 0], [1, 0], [1, 0], [2, 0]]);
});

test('no ranges, and the line breaks at the same place each time: that is nothing new, and it ends after ten minutes', async (t) => {
  const { world, id, folder } = await bought(t);
  world.j41.before = async (what, _, no, body, req) => { if (what === 'get') delete req.headers.range; };
  world.j41.line = () => ({ cut: 300 });
  refused(await open(world, id), 'DOWNLOAD_BROKE', /nothing came for ten minutes/, folder);
});

test('nothing comes any more: after ten minutes it ends, keeps what came, and the next run goes on from there', async (t) => {
  const { world, id, folder, parts } = await bought(t);
  world.j41.line = ({ no, from }) => (no === 2 ? { cut: from ? 0 : 400 } : {});
  const first = await open(world, id);
  const { retryable, next } = refused(first, 'DOWNLOAD_BROKE', /nothing came for ten minutes\. What came before that is kept\./, folder);
  notTheSeller(first);
  assert.deepEqual([retryable, next], [true, `j41-dispatcher data-open buyer-1 ${id}`]);
  const waited = first.naps.reduce((a, b) => a + b, 0);
  assert.ok(waited > 8 * 60_000 && waited <= 10 * 60_000, `${waited} ms`);
  assert.deepEqual([fs.statSync(path.join(parts, '1')).size, fs.statSync(path.join(parts, '2')).size], [613, 400]);
  world.j41.gets.length = 0;
  world.j41.line = () => ({});
  assert.equal((await open(world, id)).result.code, 'DATA_OPENED');
  assert.deepEqual(getsOf(world), [[2, 400, 645]]);
});

test('bytes that change on the way: the part is fetched again, twice at most, and nobody blames the seller', async (t) => {
  const { world, id, folder, parts } = await bought(t);
  const { j41 } = world;
  const twisted = (times) => {
    let left = times;
    j41.gets.length = 0;
    j41.line = ({ no, raw }) => {
      if (no !== 2 || left === 0) return {};
      left -= 1;
      const other = Buffer.from(raw);
      other[100] ^= 1;
      return { raw: other };
    };
  };
  twisted(3);
  const out = path.join(folder, '..', 'elsewhere');
  const broken = await open(world, id, { wishes: { out, format: 'csv' } });
  const { next } = refused(broken, 'PART_DAMAGED', /Part 2 of the data came damaged 3 times\. That is Junction41's fault, or the line's, and not the seller's\./, folder);
  notTheSeller(broken);
  assert.equal(next, `j41-dispatcher data-open buyer-1 ${id} --out ${out} --format csv`);
  assert.deepEqual([getsOf(world).map(([no]) => no), inFolder(parts)], [[1, 2, 2, 2], ['1', 'delivery.json']]);
  twisted(2);
  const { result, text } = await open(world, id);
  assert.equal(result.code, 'DATA_OPENED', result.message);
  assert.deepEqual([getsOf(world).map(([no]) => no), text.match(/Part 2 came damaged\. It is fetched again\./g).length], [[2, 2, 2], 2]);
});

test('a part of another size: not a byte of it is written', async (t) => {
  for (const other of [(b) => Buffer.concat([b, b]), (b) => b.subarray(0, 200)]) {
    const { world, id, job, folder, parts } = await bought(t);
    job.parts.get(2).bytes = other(job.parts.get(2).bytes);
    const opens = t.mock.method(fs.promises, 'open');
    const run = await open(world, id);
    assert.deepEqual(opens.mock.calls.map(({ arguments: [file] }) => path.basename(file)), ['1']);
    opens.mock.restore();
    refused(run, 'PART_DAMAGED', /Part 2/, folder);
    notTheSeller(run);
    assert.deepEqual(inFolder(parts), ['1', 'delivery.json']);
    // Begun already, and further than what Junction41 has of it: it has nothing to give from there.
    fs.writeFileSync(path.join(parts, '2'), Buffer.alloc(400));
    refused(await open(world, id), 'PART_DAMAGED', /Part 2/, folder);
  }
});

test('an answer that never ends, or that lies about its size: no more than the part is written, and it ends', async (t) => {
  const { world, id, parts, folder } = await bought(t);
  const lies = [
    ({ from }) => (from ? { endless: true } : { cut: 100 }),
    ({ from }) => (from ? { says: { 'content-range': 'bytes 100-99999999999/100000000000', 'content-length': 99999999900 } } : { cut: 100 }),
    () => ({ says: { 'content-length': 5_000_000_000 } }),
    () => ({ says: { 'content-length': 10 } }),
  ];
  for (const line of lies) {
    fs.rmSync(parts, { recursive: true, force: true });
    world.j41.line = line;
    const run = await open(world, id);
    assert.ok(['PART_DAMAGED', 'DOWNLOAD_BROKE'].includes(run.result.code), run.result.message);
    nothingIn(folder);
    notTheSeller(run);
    assert.ok(inFolder(parts).every((name) => fs.statSync(path.join(parts, name)).size <= 2000), JSON.stringify(inFolder(parts)));
  }
  world.j41.line = () => ({});
  assert.equal((await open(world, id)).result.code, 'DATA_OPENED');
});

test('somebody deletes the folder while a part comes: it says which file is gone, and the next run fetches everything', async (t) => {
  for (const when of ['before', 'while']) {
    const { world, id, parts, folder } = await bought(t);
    const clear = () => fs.rmSync(parts, { recursive: true, force: true });
    if (when === 'while') world.j41.line = ({ no }) => { if (no === 2) clear(); return {}; };
    const run = await open(world, id, { say: (line) => { if (when === 'before' && /part 2/.test(line)) clear(); } });
    refused(run, 'ENOENT', new RegExp(`This computer can't use ${path.join(parts, '2')} \\(ENOENT`), folder);
    notTheSeller(run);
    world.j41.line = () => ({});
    assert.equal((await open(world, id)).result.code, 'DATA_OPENED', when);
  }
});

test('a part that Junction41\'s own disk has changed, or can\'t read: it is Junction41\'s', async (t) => {
  const { world, id, job, folder } = await bought(t);
  job.parts.get(1).bytes[50] ^= 1;
  const changed = await open(world, id);
  refused(changed, 'PART_DAMAGED', /Junction41's fault/, folder);
  notTheSeller(changed);
  world.j41.before = async (what) => (what === 'get' ? { status: 500, code: 'PART_UNREADABLE', message: 'This part can\'t be read from our disk. Contact support.' } : undefined);
  const unread = await open(world, id);
  refused(unread, 'PART_UNREADABLE', /Contact support/, folder);
  assert.deepEqual([unread.naps, unread.result.retryable], [[], true]);
});

test('an outage, or another program at the same order: it names the command that goes on with it', async (t) => {
  const { world, id, parts } = await bought(t);
  const goOn = `Go on with: j41-dispatcher data-open buyer-1 ${id}`;
  const away = (await open(world, id, gone)).result;
  assert.deepEqual([away.ok, away.code, away.step, away.retryable, away.next], [false, 'NETWORK_ERROR', 'sealed', true, goOn.slice(12)], away.message);
  assert.equal(away.message, `Junction41 doesn't answer right now (ECONNREFUSED). Your order stays as it is (job ${id}). ${goOn}`);
  const strange = (await open(world, id, { connect: async () => { throw new Error('odd'); } })).result;
  assert.deepEqual([strange.code, strange.message, strange.next, 'retryable' in strange], ['DATA_OPEN_FAILED', `Something went wrong (odd). Your order stays as it is (job ${id}). ${goOn}`, goOn.slice(12), false]);
  t.after(await holdFile(path.join(path.dirname(parts), `${stateOf(world).asked}.lock`), { timeoutMs: 1000, staleMs: 50 }));
  const { result } = await open(world, id, { lockWaitMs: 200, wishes: { format: 'csv' } });
  assert.deepEqual([result.code, result.retryable, result.next], ['ORDER_IN_PROGRESS', true, `${goOn.slice(12)} --format csv`]);
  assert.ok(result.message.endsWith(`${goOn} --format csv`), result.message);
});

test('after 7 days Junction41 has nothing left: what was fetched still opens, and of the rest it says so', async (t) => {
  const { world, id, job, folder } = await bought(t);
  world.j41.line = ({ no, from }) => (no === 2 ? { cut: from ? 0 : 400 } : {});
  await open(world, id);
  job.areDeleted = true;
  const { next } = refused(await open(world, id, { start: world.j41.now() + 8 * DAY }), 'DATA_DELETED', /Junction41 has deleted its copy of this data: it keeps it for 7 days\. 1 of 2 parts are on this computer, and the data opens only with all of them\./, folder);
  assert.equal(next, undefined);
});

// ── this computer ───────────────────────────────────────────────────────────

test('a part that this computer\'s disk has changed is fetched again', async (t) => {
  const { world, id, parts, folder } = await bought(t);
  await open(world, id);
  fs.rmSync(folder, { recursive: true });
  for (const [change, words] of [[(b) => { b[9] ^= 1; return b; }, /Part 1 isn't on this computer's disk as it came/], [(b) => Buffer.concat([b, b]), /Part 1 isn't/], [(b) => b.subarray(0, 100), /Fetching part 1/]]) {
    world.j41.gets.length = 0;
    const file = path.join(parts, '1');
    fs.writeFileSync(file, change(fs.readFileSync(file)));
    const { result, text } = await open(world, id);
    assert.equal(result.code, 'DATA_OPENED', result.message);
    assert.match(text, words);
    assert.doesNotMatch(text, /damaged/);
    assert.deepEqual(getsOf(world).map(([no]) => no), [1]);
  }
});

test('a disk that gives a part back wrong once: it is read again, and nothing is fetched or deleted', async (t) => {
  const { world, id, parts, folder, job } = await bought(t);
  await open(world, id);
  fs.rmSync(folder, { recursive: true });
  world.j41.gets.length = 0;
  job.areDeleted = true;
  misread(t, path.join(parts, '1'), 1);
  const { result, text } = await open(world, id, gone);
  assert.deepEqual([result.code, world.j41.gets, inFolder(parts)], ['DATA_OPENED', [], ['1', '2', 'delivery.json']], result.message);
  assert.doesNotMatch(text, /isn't on this computer's disk/);
});

test('a part that reads wrong stays until a whole new one is here: a later run may read it right', async (t) => {
  const { world, id, parts, folder, job } = await bought(t);
  await open(world, id);
  fs.rmSync(folder, { recursive: true });
  const [one, was] = [path.join(parts, '1'), fs.readFileSync(path.join(parts, '1'))];
  job.areDeleted = true;
  const stop = misread(t, one, Infinity);
  const { message } = refused(await open(world, id), 'DATA_DELETED', /1 of 2 parts are on this computer, and the data opens only with all of them\./, folder);
  assert.match(message, /Part 1 is here too, but the disk gives it back differently than it came\. It stays in .*1\.old: run this again later, and look at the disk\.$/);
  assert.deepEqual(fs.readFileSync(`${one}.old`), was, 'the only copy is still there');
  refused(await open(world, id), 'DATA_DELETED', /./, folder);
  assert.deepEqual(fs.readFileSync(`${one}.old`), was, 'also after another run');
  stop();
  const { result } = await open(world, id, gone);
  assert.deepEqual([result.code, inFolder(parts)], ['DATA_OPENED', ['1', '2', 'delivery.json']], result.message);

  // Where Junction41 still has it, a new one takes its place, also when the line breaks in between.
  job.areDeleted = false;
  fs.writeFileSync(one, Buffer.alloc(was.length));
  world.j41.line = ({ from }) => ({ cut: from ? 0 : 100 });
  refused(await open(world, id), 'DOWNLOAD_BROKE', /./);
  assert.deepEqual(inFolder(parts), ['1', '1.old', '2', 'delivery.json']);
  world.j41.line = () => ({});
  world.j41.gets.length = 0;
  assert.equal((await open(world, id)).result.code, 'DATA_OPENED');
  assert.deepEqual([getsOf(world), inFolder(parts), fs.readFileSync(one)], [[[1, 100, was.length - 100]], ['1', '2', 'delivery.json'], was]);
});

test('a disk that can\'t read a part: that is said of the disk, and not of the line', async (t) => {
  const { world, id, parts, folder } = await bought(t);
  await open(world, id);
  fs.rmSync(folder, { recursive: true });
  const real = fs.createReadStream;
  t.after(() => { fs.createReadStream = real; });
  fs.createReadStream = (file) => new (require('node:stream').Readable)({ read() { this.destroy(Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', syscall: 'read' })); } });
  const run = await open(world, id);
  refused(run, 'EIO', new RegExp(`This computer can't use ${path.join(parts, '1')} \\(EIO`), folder);
  notTheSeller(run);
  assert.deepEqual(inFolder(parts), ['1', '2', 'delivery.json']);
});

test('a folder that nothing can be saved in is found before anything is fetched', async (t) => {
  const { world, id } = await bought(t);
  refused(await open(world, id, { wishes: { out: '' } }), 'OUT_NOT_A_FOLDER', /--out names no folder/);
  refused(await open(world, id, { wishes: { out: '/proc/nope/data' } }), 'OUT_NOT_USABLE', /Nothing can be saved in \/proc\/nope\/data, because \/proc can't be written to \(EACCES\)/);
  assert.deepEqual([world.j41.gets, stateOf(world).folders], [[], undefined]);
});

test('the disk changes a part between the fetching and the opening: that is said of the disk', async (t) => {
  const { world, id, parts, folder } = await bought(t);
  const run = await open(world, id, { say: (line) => { if (/Checking/.test(line)) fs.writeFileSync(path.join(parts, '2'), Buffer.alloc(1045)); } });
  refused(run, 'PART_CHANGED', /This computer's disk gave back part 2 of the data differently than it came/, folder);
  notTheSeller(run);
  assert.equal((await open(world, id)).result.code, 'DATA_OPENED');
});

test('a full disk: asked before the first byte, and at every step after it nothing new is left but whole parts', async (t) => {
  const { world, id, parts, folder } = await bought(t);
  const real = { statfs: fs.promises.statfs, open: fs.promises.open };
  t.after(() => Object.assign(fs.promises, real));
  const full = async (words) => {
    const run = await open(world, id);
    const { retryable, next } = refused(run, 'DISK_FULL', words, folder);
    assert.deepEqual([retryable, next], [true, `j41-dispatcher data-open buyer-1 ${id}`]);
    notTheSeller(run);
  };
  fs.promises.statfs = async () => ({ blocks: 10, bsize: 1, bavail: 1024 * 1024 + 613 + 1045 + 497 - 1 });
  await full(/has 1\.1 MB left, and this needs 1\.1 MB\. Nothing was fetched now\. Make room/);
  assert.deepEqual([world.j41.gets, inFolder(parts)], [[], ['delivery.json']]);
  fs.promises.statfs = async () => ({ blocks: 10, bsize: 1, bavail: 1024 * 1024 + 613 + 1045 + 497 });
  for (const [room, left] of [[0, []], [300, []], [613, ['1']], [900, ['1']]]) {
    for (const no of ['1', '2']) fs.rmSync(path.join(parts, no), { force: true });
    let free = room;
    fs.promises.open = async (...a) => {
      const handle = await real.open(...a);
      const { appendFile } = handle;
      handle.appendFile = async (chunk) => {
        await appendFile.call(handle, chunk.subarray(0, free));
        if (chunk.length > free) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC', syscall: 'write' });
        free -= chunk.length;
      };
      return handle;
    };
    await full(/The disk of .* is full\. The parts that came whole are kept\./);
    assert.deepEqual(inFolder(parts), [...left, 'delivery.json'], `room for ${room}`);
  }
  Object.assign(fs.promises, real);
  for (const room of [0, 100, 496]) {
    const run = await open(world, id, hurt(`full:${room}`));
    refused(run, 'DISK_FULL', /Nothing was saved, and what came is kept/, folder);
    assert.deepEqual(inFolder(parts), ['1', '2', 'delivery.json']);
  }
  fs.promises.statfs = async () => { throw new Error('this disk can\'t be asked'); };
  assert.equal((await open(world, id, hurt('full:497'))).result.code, 'DATA_OPENED');
});

test('the check takes too long: nothing is written, and the Node version is named only if that is the reason', async (t) => {
  const { world, id, folder } = await bought(t);
  const old = await open(world, id, { childMaxMs: 1, nodeVersion: 'v22.16.0' });
  refused(old, 'CHECK_TOO_SLOW', /Node v22\.16\.0 has a known fault that some data triggers\. Install Node 22\.22\.2 or a newer one of its line, and run this again/, folder);
  notTheSeller(old);
  const good = await open(world, id, { childMaxMs: 1, nodeVersion: 'v24.14.1' });
  refused(good, 'CHECK_TOO_SLOW', /and was stopped\. Nothing was saved, and what came is kept\. Run this again when this computer has less to do/, folder);
  notTheSeller(good);
  assert.doesNotMatch(good.result.message, /Node/);
  assert.equal((await open(world, id)).result.code, 'DATA_OPENED');
});

test('saving has a time of its own for each file, and it is no word against the check', async (t) => {
  const { world, id, folder } = await bought(t);
  const slow = await open(world, id, { ...hurt('slow:9000000'), childMaxMs: 10_000 });
  refused(slow, 'SAVE_TOO_SLOW', /The data is right, but saving it took more than .* minutes, and was stopped\. Look at the disk of/, folder);
  notTheSeller(slow);
  const { result } = await open(world, id, { ...hurt('slow:7000'), childMaxMs: 10_000, wishes: { format: 'csv' } });
  assert.deepEqual([result.code, result.format], ['DATA_OPENED', 'csv'], result.message);
});

test('the program that opens doesn\'t outlive who started it, also while it is stuck in a line', async (t) => {
  const { parts, job } = await bought(t);
  fs.mkdirSync(parts, { recursive: true });
  const task = { what: 'openAlone', folder: parts, ivk: '00'.repeat(32), no: 1, manifest: job.manifest };
  fs.writeFileSync(path.join(parts, '1'), job.parts.get(1).bytes);
  const parent = spawn(process.execPath, ['-e', `
    const child = require('node:child_process').spawn(process.execPath, ['--require', ${JSON.stringify(HURT)}, '--title=stuck:readSync', ${JSON.stringify(require.resolve('../src/dataset-open-child.js'))}],
      { env: { PARENT: String(process.pid) }, stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin.end(${JSON.stringify(JSON.stringify(task))}, () => console.log(child.pid));
    setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [said] = await once(parent.stdout, 'data');
  const pid = Number(said);
  const isThere = () => fs.existsSync(`/proc/${pid}`);
  t.after(() => { if (isThere()) process.kill(pid, 'SIGKILL'); });
  await new Promise((r) => { setTimeout(r, 3000); });
  assert.equal(isThere(), true, 'it is at work while the one who started it is');
  parent.kill('SIGKILL');
  for (let i = 0; i < 100 && isThere(); i++) await new Promise((r) => { setTimeout(r, 100); });
  assert.equal(isThere(), false, 'it is still at work');
});

test('the program that opens runs out of memory or is killed: that is this computer, and never the seller', async (t) => {
  const { world, id, folder, parts } = await bought(t);
  for (const [how, words] of [
    ['row:row 7', /couldn't finish opening and checking the data\. Most likely it hasn't enough memory left\. Nothing was saved, and what came is kept\. Close other programs/],
    ['memory:1', /hasn't enough memory left/], // not even a part of its own opens
    ['memory:2', /hasn't enough memory left/], // together it is too much, and alone each of them opens
    ['die:readSync', /couldn't finish opening/],
    ['die:writeFileSync', /The data is right, but this computer couldn't finish saving it/],
  ]) {
    const run = await open(world, id, hurt(how));
    const { retryable } = refused(run, 'TOO_LITTLE_MEMORY', words, folder);
    assert.equal(retryable, true, how);
    notTheSeller(run);
    assert.deepEqual([stateOf(world).wrong, inFolder(parts)], [undefined, ['1', '2', 'delivery.json']], how);
  }
  assert.equal((await open(world, id)).result.code, 'DATA_OPENED');
});

test('the key\'s secret is missing or another one: everything is fetched all the same, and opens once it is back', async (t) => {
  const { world, id, folder, parts } = await bought(t);
  const seed = path.join(world.buyerDir, 'seal-seed.json');
  const right = fs.readFileSync(seed);
  fs.rmSync(seed);
  const run = await open(world, id);
  refused(run, /./.exec(run.result.code) && run.result.code, /so the data can't be opened here\. All of it was fetched, and stays in .*\. Put the right one back from a backup, and run the same command again/, folder);
  assert.match(run.result.code, /^SEAL_SEED/);
  notTheSeller(run);
  assert.deepEqual(inFolder(parts), ['1', '2', 'delivery.json']);
  fs.writeFileSync(seed, right);
  assert.equal((await open(world, id, gone)).result.code, 'DATA_OPENED');
});

// ── the seller ──────────────────────────────────────────────────────────────

const line = (n, text) => JSON.stringify({ n, color: 'red', text });
const swapped = ({ content, proof }) => {
  const lines = Buffer.from(content).toString().split('\n');
  const facts = decodeProof(proof);
  for (const list of [lines, facts.indexes, facts.salts]) [list[0], list[1]] = [list[1], list[0]];
  return { content: new Uint8Array(Buffer.from(lines.join('\n'))), proof: encodeProof(facts) };
};

for (const [what, code, words, cheat, flags] of [
  ['a row that isn\'t in the edition', 'ROW_PROOF', 'The seller\'s proof is wrong: it doesn\'t show that these rows were in edition 1.', ({ content }) => ({ content: edit(content, (c) => c.replace('row 5', 'row 6')) })],
  ['a line that is no row', 'ROW_UNREADABLE', 'Row 3 can\'t be read.', ({ content }) => ({ content: edit(content, (c) => c.replace(line(5, 'row 5'), 'x'.repeat(36))) })],
  ['a row that nobody asked for', 'ROW_NOT_MATCHING', 'Row 3 doesn\'t fit what you asked for.', ({ content }) => ({ content: edit(content, (c) => c.replace('{"n":5,"color":"red"', '{"n":5,"color":"tan"')) })],
  ['rows in another order', 'ORDER', 'isn\'t at its place in the order that you asked for.', swapped],
  ['a row too few', 'ROW_COUNT', 'It has 12 rows, and you ordered 13.', ({ content }) => ({ content: edit(content, (c) => c.replace('\n', ' ')) })],
  ['a proof for other rows', 'ROW_COUNT', 'The seller\'s proof is for another number of rows.', ({ proof }) => {
    const facts = decodeProof(proof);
    for (const list of [facts.indexes, facts.salts]) list.push(list[0]);
    return { proof: encodeProof(facts) };
  }],
  ['a fingerprint of something else', 'CONTENT_HASH', 'The seller signed for other data than this.', () => ({ change: (m) => ({ ...m, content: 'ab'.repeat(32) }) })],
  ['another edition', 'EDITION_HASH', 'It isn\'t edition 1 as the seller published it.', ({ content }) => ({ content: edit(content, (c) => c.replace('row 5', 'row 6')) }), WHOLE],
]) {
  test(`the seller sealed ${what}: nothing is saved, and it is said what is wrong and what to do`, async (t) => {
    const { world, id, sale, folder, parts } = await bought(t, flags, { cheat });
    const { result } = await open(world, id);
    refused({ result }, 'DATA_WRONG', /^This isn't what you ordered\. /, folder);
    assert.ok(result.failures.includes(code), result.failures.join());
    assert.ok(result.message.includes(words), result.message);
    const next = `j41-dispatcher dispute buyer-1 ${id} --send-key --reason "The data isn't what I ordered: ${result.failures.join(', ')}"`;
    assert.equal(result.next, next);
    assert.ok(result.message.endsWith(`Nothing was saved. What came stays in ${parts}: keep it. You can open a dispute until ${sale.partsExpireAt.slice(0, 16).replace('T', ' ')} UTC, and give Junction41 the key of this one order, so that it can check the data itself: ${next}`), result.message);
    assert.deepEqual([stateOf(world).step, stateOf(world).wrong, inFolder(parts)], ['released', result.failures, ['1', ...(flags ? [] : ['2']), 'delivery.json']]);
    const late = await open(world, id, { start: Date.parse(sale.partsExpireAt) });
    assert.match(late.result.message, /The time to open a dispute ended on .* Tell support, with the number of this order/);
    assert.equal(late.result.next, undefined);
  });
}

test('what the list of the seller rules out has its sentence too', async (t) => {
  const { world, id } = await bought(t);
  for (const [code, words] of [['CONTENT_SIZE', /It doesn't have the size that the seller signed for\./], ['PROOF_MISSING', /The seller's proof is missing, so nothing shows that these rows were in edition 1\./]]) {
    assert.match((await open(world, id, hurt(`says:${code}`))).result.message, words);
  }
});

test('the catalog counts other rows than its edition has', async (t) => {
  const { world, id, folder } = await boughtBytes(t, rowsTo(26), { rows: 27 });
  refused(await open(world, id), 'DATA_WRONG', /It has 26 rows, and the seller's catalog says 27\./, folder);
});

test('sealed to another key, or a frame that nobody can open: the seller is blamed only after a part of our own opened here', async (t) => {
  const other = await bought(t);
  const strange = toHex(Buffer.from(stateOf(other.world).terms.sealTo, 'hex'));
  const { world, id, folder } = await bought(t, RED, { cheat: () => ({ sealTo: strange }) });
  const { result } = await open(world, id);
  refused({ result }, 'DATA_WRONG', /Part 1 of it wasn't made for the key of this order, or isn't whole\./, folder);
  assert.match(result.next, /dispute .*PART_DOESNT_OPEN/);
  const hurtToo = await open(world, id, hurt('memory:2'));
  refused(hurtToo, 'TOO_LITTLE_MEMORY', /memory/, folder); // the one of our own didn't open either
  notTheSeller(hurtToo);
});

test('whether the seller signed is asked for the time when they did, and the data is theirs who paid whatever comes out', async (t) => {
  const keysOf = async (change, how = {}) => {
    const made = await bought(t, RED, how);
    await change(made.world);
    return { ...made, ...(await open(made.world, made.id)) };
  };
  // Other keys shortly before they signed, the right ones for two blocks, and then others again, or none that count.
  const others = { ...newIdentity('x'), iAddress: 'of the seller' };
  for (const last of [{}, { flags: 0x8000 }]) {
    const replaced = await keysOf(({ identities, agent }) => {
      for (const [who, height, over] of [[others, 940], [agent, 950], [last.flags ? agent : others, 952, last], [others, 960, last]]) identities.add({ ...who, iAddress: agent.iAddress }, over, height);
    });
    assert.deepEqual([replaced.result.code, replaced.result.signed, replaced.result.sellerChanged], ['DATA_OPENED', true, true], replaced.result.message);
    assert.match(replaced.result.message, /The seller's identity has changed since they signed for this\. Nothing is wrong with the data\./);
    notTheSeller(replaced);
  }
  const stranger = await keysOf(() => {}, { by: newIdentity('thief') });
  assert.deepEqual([stranger.result.code, stranger.result.signed], ['DATA_OPENED', false]);
  assert.match(stranger.result.message, /The seller's signature for this delivery doesn't fit the seller's keys, neither those of now nor those of then\. Nothing is wrong with the data itself\./);
  notTheSeller(stranger);
  const longAgo = await keysOf(({ identities, agent }) => identities.add({ ...others, iAddress: agent.iAddress }, {}, 901));
  assert.equal(longAgo.result.signed, false, 'a key that they had long before they signed doesn\'t count');
  const busy = await keysOf(({ identities, agent, j41 }) => {
    for (let height = 825; height <= 1000; height++) identities.add({ ...others, iAddress: agent.iAddress }, {}, height);
    const { now } = j41;
    j41.now = () => now() + 100 * 60_000;
  }, { by: newIdentity('thief') });
  assert.equal(busy.result.signed, null, 'not all of so many states are looked at');
  const unasked = await keysOf(({ chain }) => { chain.down = true; });
  assert.deepEqual([unasked.result.code, unasked.result.signed, stateOf(unasked.world).signature], ['DATA_OPENED', null, undefined]);
  assert.match(unasked.result.message, /Whether the seller signed for this delivery couldn't be checked now\. Nothing is wrong with the data itself\./);
});

test('wrong data that nobody can say the seller signed for: no dispute is named', async (t) => {
  const cheat = ({ content }) => ({ content: edit(content, (c) => c.replace('row 5', 'row 6')) });
  const stranger = await bought(t, RED, { cheat, by: newIdentity('thief') });
  const a = (await open(stranger.world, stranger.id)).result;
  refused({ result: a }, 'DATA_WRONG', /The seller's signature doesn't fit it, so it may be that this didn't come from the seller\. Tell support/, stranger.folder);
  assert.doesNotMatch(`${a.message}${a.next}`, /dispute/);
  assert.equal(stateOf(stranger.world).wrong, undefined, 'or `data-purchases` would name a dispute');
});

test('wrong data, and whether the seller signed for it can\'t be asked now: the dispute and its last day are named all the same', async (t) => {
  const cheat = ({ content }) => ({ content: edit(content, (c) => c.replace('row 5', 'row 6')) });
  const dispute = (id) => `j41-dispatcher dispute buyer-1 ${id} --send-key --reason "The data isn't what I ordered: ROW_PROOF"`;
  const unasked = await bought(t, RED, { cheat });
  unasked.world.chain.down = true;
  const b = (await open(unasked.world, unasked.id)).result;
  refused({ result: b }, 'DATA_WRONG', /Whether the seller signed for it couldn't be checked now\. Run this again in a few minutes: j41-dispatcher data-open/, unasked.folder);
  const until = unasked.sale.partsExpireAt.slice(0, 16).replace('T', ' ');
  assert.ok(b.message.endsWith(`If that stays so, you can open a dispute until ${until} UTC all the same, and give Junction41 the key of this one order, so that it can check the data itself: ${dispute(unasked.id)}`), b.message);
  assert.deepEqual([b.next, b.retryable, stateOf(unasked.world).wrong], [`j41-dispatcher data-open buyer-1 ${unasked.id}`, true, ['ROW_PROOF']]);
  const late = (await open(unasked.world, unasked.id, { start: Date.parse(unasked.sale.partsExpireAt) })).result;
  assert.match(late.message, /The time to open a dispute ended on .* Tell support/);
  assert.equal(late.next, undefined);
  unasked.world.chain.down = false;
  assert.equal((await open(unasked.world, unasked.id, { start: Date.parse(unasked.sale.partsExpireAt) - DAY })).result.next, dispute(unasked.id));

  // A seller who changes their identity more often than this program looks can't make the buyer wait for nothing.
  const busy = await bought(t, RED, { cheat });
  const others = { ...newIdentity('x'), iAddress: busy.world.agent.iAddress };
  for (let height = 825; height <= 1000; height++) busy.world.identities.add(others, {}, height);
  const c = (await open(busy.world, busy.id, { start: busy.world.j41.now() + 100 * 60_000 })).result;
  refused({ result: c }, 'DATA_WRONG', /changed their identity too often since .* You can open a dispute until .* all the same/, busy.folder);
  assert.deepEqual([c.signed, c.next, c.retryable], [null, dispute(busy.id), undefined]);
});

test('that the seller signed was checked before the payment: it counts, whatever the chain says or doesn\'t say when the data is opened', async (t) => {
  const cheat = ({ content }) => ({ content: edit(content, (c) => c.replace('row 5', 'row 6')) });
  const { world, id, folder } = await bought(t, RED, { cheat, isReleased: false });
  assert.equal((await pay(world, id)).result.code, 'PAID');
  world.chain.down = true;
  const { result } = await open(world, id);
  refused({ result }, 'DATA_WRONG', /You can open a dispute until/, folder);
  assert.deepEqual([result.signed, result.next, result.retryable], [true, `j41-dispatcher dispute buyer-1 ${id} --send-key --reason "The data isn't what I ordered: ROW_PROOF"`, undefined]);
  // It counts for what was looked at then, and for nothing else.
  const file = path.join(world.buyerDir, 'data-purchases', `${world.agent.iAddress}-1.json`);
  fs.writeFileSync(file, JSON.stringify({ ...stateOf(world), signedFor: 'ab'.repeat(32) }));
  assert.equal((await open(world, id)).result.signed, null);
});

test('wrong data from a seller who has new keys since: it is theirs all the same', async (t) => {
  const { world, id } = await bought(t, RED, { cheat: ({ content }) => ({ content: edit(content, (c) => c.replace('row 5', 'row 6')) }) });
  for (const [who, height] of [[newIdentity('x'), 940], [world.agent, 950], [newIdentity('y'), 951]]) world.identities.add({ ...who, iAddress: world.agent.iAddress }, {}, height);
  const { result } = await open(world, id);
  assert.match(result.next, /dispute .*ROW_PROOF/, result.message);
});

// ── the data comes a second time ────────────────────────────────────────────

const ROW_6 = { cheat: ({ content }) => ({ content: edit(content, (c) => c.replace('row 5', 'row 6')) }) };
const minuteOf = (time) => `${time.slice(0, 16).replace('T', ' ')} UTC`;
const partOf = (folder, no) => sha256(fs.readFileSync(path.join(folder, no)));

test('wrong data, a dispute, and the right data: the second delivery is opened with the same key, beside the first', async (t) => {
  const b = await bought(t, RED, ROW_6);
  const { world, id, job, sale, folder, parts } = b;
  const { result: wrong } = await open(world, id);
  assert.equal(wrong.code, 'DATA_WRONG');
  const first = [partOf(parts, '1'), partOf(parts, '2'), fs.readFileSync(path.join(parts, 'delivery.json'), 'utf8')];
  const isAsItWas = () => assert.deepEqual([partOf(parts, '1'), partOf(parts, '2'), fs.readFileSync(path.join(parts, 'delivery.json'), 'utf8')], first);

  job.view.status = 'disputed';
  const waits = (await open(world, id)).result;
  assert.ok(waits.message.endsWith(`Your dispute about it is open. If the seller doesn't answer, it ends by itself only where Junction41 checked the data and found it right. You can take it back until they have answered, but then this order can't be disputed again: j41-dispatcher dispute-withdraw buyer-1 ${id}`), waits.message);
  assert.deepEqual([waits.code, waits.next, stateOf(world).dispute], ['DATA_WRONG', undefined, { status: 'disputed' }]);
  job.view.sale.disputeAnswer = { action: 'refund', refundPercent: 100 };
  const agreed = (await open(world, id)).result;
  assert.ok(agreed.message.endsWith('The seller answered your dispute, and pays back 100 %. Junction41 tells you when it is paid.'), agreed.message);
  job.view.sale.disputeAnswer = null;

  const { deliverAgainBy } = askAgain(job, { now: world.j41.now(), codes: ['ROW_PROOF'] });
  world.j41.gets.length = 0;
  const asked = (await open(world, id)).result;
  const again = `j41-dispatcher data-open buyer-1 ${id}`;
  assert.ok(asked.message.includes(`The seller has until ${minuteOf(deliverAgainBy)} to send the right data, and you don't have to do anything until then. If it doesn't come, the seller owes you the whole amount.`), asked.message);
  assert.doesNotMatch(asked.message, /You can open a dispute/);
  assert.deepEqual([asked.next, getsOf(world), stateOf(world).dispute], [again, [], { status: 'rework', by: deliverAgainBy }]);
  // Without a line it says what it knows, and that it couldn't ask.
  const offline = (await open(world, id, gone)).result;
  assert.match(offline.message, /The seller has until .* That is how it was when Junction41 was last asked\. It couldn't be asked now\.$/);

  world.j41.now = () => Date.parse(sale.partsExpireAt) - HOUR;
  await sendAgain(b);
  world.j41.after = async (what) => (what === 'get' ? { status: 409, code: 'PART_UNREADABLE' } : undefined);
  assert.equal((await open(world, id)).result.code, 'PART_UNREADABLE');
  world.j41.after = async () => {};
  assert.deepEqual([stateOf(world).delivery, stateOf(world).wrong], [2, undefined], 'nobody has found the new one wrong');
  const { result } = await open(world, id);
  const [folder2, parts2] = [`${folder}-again`, path.join(parts, 'delivery-2')];
  const file = path.join(folder2, 'apples-edition-1.jsonl');
  assert.deepEqual([result.code, result.file, result.storedIn, result.deliveryNumber, result.signed], ['DATA_OPENED', file, parts2, 2, true], result.message);
  assert.ok(result.message.startsWith(`The seller sent your data again. It is in ${file} (`), result.message);
  assert.equal(fs.readFileSync(file, 'utf8'), REDS);
  assert.deepEqual(world.j41.gets.map(({ no, delivery }) => [no, delivery]), [[1, 2], [2, 2]]);
  isAsItWas();
  nothingIn(folder);
  const { step, delivery, wrong: isWrong, dispute, partsExpireAt } = stateOf(world);
  assert.deepEqual([step, delivery, isWrong, dispute, partsExpireAt], ['opened', 2, undefined, undefined, job.view.sale.partsExpireAt]);
  assert.ok(Date.parse(partsExpireAt) > Date.parse(asked.openBy) + 5 * DAY, 'the new data has its own 7 days');

  // Again, without asking anybody.
  world.j41.hits.length = 0;
  assert.deepEqual([(await open(world, id, gone)).result.file, world.j41.hits], [file, []]);
});

test('the second delivery is wrong too: it is said, and what comes of the dispute about it', async (t) => {
  const b = await bought(t, RED, ROW_6);
  const { world, id, job, folder } = b;
  await open(world, id);
  askAgain(job, { now: world.j41.now() });
  await sendAgain(b, ROW_6);
  const { result } = await open(world, id);
  refused({ result }, 'DATA_WRONG', /^The seller sent this data again, and it isn't what you ordered either\. /, `${folder}-again`);
  assert.match(result.next, /^j41-dispatcher dispute buyer-1 /);
  assert.ok(result.message.includes(`You can open a dispute until ${minuteOf(job.view.sale.partsExpireAt)}, and give Junction41 the key`), result.message);
  for (const [status, words] of [['disputed', /Your dispute about it is open/], ['defaulted', /The right data didn't come after your dispute, so the seller owes you the whole amount\. Junction41 tells you when it is paid back\.$/], ['resolved', /Your dispute about it is closed\./]]) {
    job.view.status = status;
    const { message, next } = (await open(world, id)).result;
    assert.match(message, words);
    assert.equal(next, undefined);
  }
});

test('the second delivery comes before the first was opened here, or while a part of the first is here', async (t) => {
  for (const isBegun of [false, true]) {
    const b = await bought(t, RED, ROW_6);
    const { world, id, job, parts } = b;
    if (isBegun) {
      world.j41.after = async (what, _, no) => (what === 'get' && no === '2' ? { status: 503, code: 'SERVICE_UNAVAILABLE' } : undefined);
      await open(world, id, { onNap: () => { throw Object.assign(new Error('stopped'), { code: 'STOPPED' }); } });
      world.j41.after = async () => {};
    }
    const before = inFolder(parts);
    askAgain(job, { now: world.j41.now() });
    await sendAgain(b);
    const { result } = await open(world, id);
    assert.deepEqual([result.code, result.deliveryNumber, fs.readFileSync(result.file, 'utf8')], ['DATA_OPENED', 2, REDS], result.message);
    assert.deepEqual(inFolder(parts).filter((name) => name !== 'delivery-2'), before, 'the first one is left as it is');
  }
});

test('what was found of the first signature says nothing of the second', async (t) => {
  const b = await bought(t, RED, ROW_6);
  const { world, id, job } = b;
  const { result: first } = await pay(world, id);
  assert.equal(first.ok, true, first.message);
  assert.ok(stateOf(world).signedFor, 'it was checked before the payment');
  await open(world, id);
  askAgain(job, { now: world.j41.now() });
  await sendAgain(b, { by: newIdentity('thief') });
  const { result } = await open(world, id);
  assert.deepEqual([result.code, result.deliveryNumber, result.signed], ['DATA_OPENED', 2, false], result.message);
  assert.match(result.message, /The seller's signature for this delivery doesn't fit the seller's keys/);
});

test('data that is right stays the buyer\'s: only somebody who asks for a newer one gets it', async (t) => {
  const b = await bought(t);
  const { world, id, job, folder } = b;
  await open(world, id);
  const none = (await open(world, id, { onlyNewer: true })).result;
  assert.deepEqual([none.ok, none.code, stateOf(world).step], [false, 'NOTHING_NEW', 'opened']);
  const nobody = (await open(world, id, { ...gone, onlyNewer: true })).result;
  assert.deepEqual([nobody.ok, nobody.retryable, stateOf(world).step], [false, true, 'opened'], nobody.message);
  askAgain(job, { now: world.j41.now() });
  assert.equal((await open(world, id, { onlyNewer: true })).result.code, 'NOTHING_NEW');
  assert.equal(stateOf(world).dispute.status, 'rework', 'for `data-purchases`');
  await sendAgain(b, { by: newIdentity('thief') });
  world.j41.after = async (what) => (what === 'get' ? { status: 409, code: 'PART_UNREADABLE' } : undefined);
  assert.equal((await open(world, id, { onlyNewer: true })).result.code, 'PART_UNREADABLE');
  world.j41.after = async () => {};
  assert.deepEqual([stateOf(world).delivery, stateOf(world).step], [2, 'released'], 'it is still to be opened');
  const { result } = await open(world, id);
  assert.equal(result.signed, false, 'the signature of the first one says nothing of this one');
  assert.deepEqual([result.code, result.deliveryNumber, inFolder(folder), inFolder(`${folder}-again`)], ['DATA_OPENED', 2, ['apples-edition-1.jsonl'], ['apples-edition-1.jsonl']], result.message);
  assert.equal(stateOf(world).files.length, 2);
  // Into the folder of the first one: the same data is there already, and stays.
  assert.equal((await open(world, id, { wishes: { out: folder } })).result.code, 'DATA_OPENED');
});

test('Junction41 names one delivery and gives another: the second one is taken when it comes just then, and never the first for it', async (t) => {
  const b = await bought(t, RED, ROW_6);
  const { world, id, job } = b;
  const old = structuredClone(job.view);
  askAgain(job, { now: world.j41.now() });
  await sendAgain(b);
  let isFirst = true;
  world.j41.after = async (what) => {
    if (what !== 'job' || !isFirst) return undefined;
    isFirst = false;
    return { data: old };
  };
  const { result } = await open(world, id);
  assert.deepEqual([result.code, result.deliveryNumber, result.openBy], ['DATA_OPENED', 2, job.view.sale.partsExpireAt], result.message);

  const c = await bought(t);
  c.job.view.sale.deliveryNumber = 2;
  c.world.j41.before = async (what) => { if (what === 'sealed') c.job.view.sale.deliveryNumber = 1; };
  refused(await open(c.world, c.id), 'DELIVERY_DIFFERS', /gives another delivery of this order than the one it named before\. Nothing was fetched\./, `${c.folder}-again`);
});

// ── what is in the data ─────────────────────────────────────────────────────

/** The data as it came is there, and the other form isn't, with a sentence for it. */
function onlyAsItCame({ result }, folder, content, words) {
  assert.deepEqual([result.code, result.format, inFolder(folder)], ['DATA_OPENED', 'jsonl', ['apples-edition-1.jsonl']], result.message);
  assert.equal(fs.readFileSync(result.file, 'utf8'), content);
  assert.match(result.message, words);
  notTheSeller({ result });
}

test('whatever goes wrong with another form takes only that one away', async (t) => {
  const nest = (levels) => `${'['.repeat(levels)}${']'.repeat(levels)}`;
  const deep = `{"n":1}\n{"n":2,"text":${nest(8000)}}\n{"n":3,"text":${nest(100_000)}}\n`;
  const nested = await boughtBytes(t, deep);
  onlyAsItCame(await open(nested.world, nested.id, { wishes: { format: 'csv' } }), nested.folder, deep, /It couldn't be saved as csv too: a value in row [23] is nested too deep\./);
  assert.equal((await open(nested.world, nested.id, { wishes: { format: 'json' } })).result.format, 'json', 'a list takes each row as it is');

  const odd = '{"n":1}\nnot a row\n';
  const unread = await boughtBytes(t, odd);
  for (const format of ['json', 'csv']) onlyAsItCame(await open(unread.world, unread.id, { wishes: { format } }), unread.folder, odd, new RegExp(`It couldn't be saved as ${format} too: row 2 can't be read\\.`));

  const nameless = await boughtBytes(t, REDS, { fields: [] });
  onlyAsItCame(await open(nameless.world, nameless.id, { wishes: { format: 'csv' } }), nameless.folder, REDS, /It couldn't be saved as csv too: the seller's catalog names no fields for its columns\./);

  const { world, id, folder } = await bought(t);
  const csv = (more) => open(world, id, { wishes: { format: 'csv' }, ...more });
  onlyAsItCame(await csv(hurt('full:600')), folder, REDS, /too: the disk is full\./);
  onlyAsItCame(await csv(hurt('unnamed:.csv')), folder, REDS, /too: this computer couldn't do it/);
  fs.writeFileSync(path.join(folder, 'apples-edition-1.csv'), 'mine');
  const { result } = await csv();
  assert.deepEqual([result.code, result.format], ['DATA_OPENED', 'jsonl']);
  assert.match(result.message, /too: .*apples-edition-1\.csv is there already, and is something else\./);
  assert.equal(fs.readFileSync(path.join(folder, 'apples-edition-1.csv'), 'utf8'), 'mine');
});

test('lines that hold up an old JSON.parse: this program goes on in the meantime, and the data is there', async (t) => {
  const texts = Array.from({ length: 19_000 }, (_, i) => `"${i * 65536}"`).join();
  const content = `{"n":1,"text":[${texts}]}\n`.repeat(100);
  const { world, id, folder } = await boughtBytes(t, content);
  let last = performance.now();
  let longest = 0;
  const looks = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 5);
  const run = await open(world, id, { wishes: { format: 'csv' }, childMaxMs: 8000 });
  clearInterval(looks);
  if (nodeFix(process.version)) onlyAsItCame(run, folder, content, /too: it took too long\./);
  else assert.equal(run.result.format, 'csv', run.result.message);
  assert.ok(longest < 2000, `it stood still for ${longest} ms`);
});

test('30,000 names in a row (more don\'t fit into one), a million tiny rows, and names and texts with control characters and formulas', async (t) => {
  const wide = `{${Array.from({ length: 30_000 }, (_, i) => `"${(i + 1296).toString(36)}":1`).join()}}\n`;
  const tiny = '{}\n'.repeat(1_000_000);
  const odd = `${JSON.stringify({ '=1+1': '\u001b[31m=2', 'a\nb': '+3', __proto__: 1 })}\n{"=1+1":"a;=cmd","a\\nb":"\\t@x"}\n`;
  for (const [content, fields] of [[wide, [{ name: '100', type: 'number' }]], [tiny, undefined], [odd, [{ name: '=1+1', type: 'string' }, { name: 'a\nb', type: 'string' }]]]) {
    const { world, id } = await boughtBytes(t, content, fields && { fields });
    const { result } = await open(world, id, { wishes: { format: 'csv' } });
    assert.deepEqual([result.code, result.format, fs.readFileSync(result.files[0], 'utf8') === content], ['DATA_OPENED', 'csv', true], result.message);
    assert.doesNotMatch(result.message, /\p{Cc}/u);
    for (const cell of fs.readFileSync(result.file, 'utf8').slice(1).split(/[,\r\n;\t]+/)) assert.doesNotMatch(cell, /^[ "]*[=+@]/, 'a formula');
  }
});

test('the name of a file never leads out of the folder, and shows nothing that it isn\'t', async (t) => {
  for (const [fileName, shown] of [['../../../x.txt', 'x.txt'], ['/etc/passwd', 'passwd.txt'], ['a\u202Etxt.exe', 'atxt.exe.txt'], ['..', 'apples.txt']]) {
    const { world, id, folder } = await boughtBytes(t, 'hello\n', { kind: 'file', fields: [], fileName, mediaType: 'text/plain', rows: 1 });
    const { result } = await open(world, id);
    assert.deepEqual([result.code, result.file, inFolder(folder)], ['DATA_OPENED', path.join(folder, shown), [shown]], result.message);
  }
});

// ── Junction41 ──────────────────────────────────────────────────────────────

test('what Junction41 says doesn\'t fit the order: it is found before anything is fetched, and isn\'t the seller\'s fault', async (t) => {
  const { world, id, job, folder, parts } = await bought(t);
  const { manifest } = job;
  for (const change of [{ rows: 12 }, { sealTo: '00'.repeat(43) }, { parts: [] }, { job: '0'.repeat(32) }]) {
    job.manifest = { ...manifest, ...change };
    const run = await open(world, id);
    refused(run, 'DELIVERY_DIFFERS', /What Junction41 has stored doesn't fit your order: .*\. Nothing was fetched\. Tell support/, folder);
    notTheSeller(run);
  }
  job.manifest = manifest;
  const file = `${parts}.json`;
  const state = JSON.parse(fs.readFileSync(file));
  const { record } = state;
  for (const bad of [{ fields: 'none' }, { fields: [null] }, { edition: null }, { rows: 'many' }, { datasetId: '../../x' }, { edition: { ...record.edition, rowsRoot: 'zz' } }, null]) {
    fs.writeFileSync(file, JSON.stringify({ ...state, record: bad && { ...record, ...bad } }));
    const run = await open(world, id);
    refused(run, 'RECORD_UNUSABLE', /What Junction41 said about this dataset when you ordered it can't be used to check the data\. That isn't the seller's fault/, folder);
    notTheSeller(run);
  }
  assert.deepEqual(world.j41.gets, []);
  // Of a whole dataset the terms say nothing of the rows, the size and the columns.
  const whole = await bought(t, { whole: true });
  const there = `${whole.parts}.json`;
  const was = JSON.parse(fs.readFileSync(there));
  for (const bad of [{ rows: 25 }, { bytes: 1 }, { fields: [null] }, { fields: [{ type: 'number' }] }]) {
    fs.writeFileSync(there, JSON.stringify({ ...was, record: { ...was.record, ...bad } }));
    refused(await open(whole.world, whole.id), 'RECORD_UNUSABLE', /can't be used to check the data/, whole.folder);
  }
  assert.deepEqual(whole.world.j41.gets, []);
});

test('a file beside the parts that says nothing any more is made anew', async (t) => {
  const { world, id, parts } = await bought(t);
  await open(world, id);
  for (const text of ['{', 'null', '{"deliveryNumber":1}', JSON.stringify({ deliveryNumber: 1, manifest: { parts: [] } })]) {
    fs.writeFileSync(path.join(parts, 'delivery.json'), text);
    world.j41.gets.length = 0;
    assert.equal((await open(world, id)).result.code, 'DATA_OPENED', text);
    assert.deepEqual(world.j41.gets, [], 'no part comes twice');
  }
});

// ── the person's folder ─────────────────────────────────────────────────────

test('what is there stays: a folder with something in it, another file of this name, and what a link leads to', async (t) => {
  const { world, id } = await bought(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'out-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const out = path.join(root, 'my data');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'letter.txt'), 'mine');
  const full = await open(world, id, { wishes: { out } });
  refused(full, 'OUT_NOT_EMPTY', /There is something in .*my data already, so nothing is saved there\. Name a new folder with --out\. Nothing was fetched\./);
  refused(await open(world, id, { wishes: { out: path.join(out, 'letter.txt') } }), 'OUT_NOT_A_FOLDER', /isn't a folder/);
  refused(await open(world, id, { wishes: { out: path.join(out, 'letter.txt', 'x') } }), 'OUT_NOT_A_FOLDER', /isn't a folder/);
  assert.deepEqual([world.j41.gets, inFolder(out)], [[], ['letter.txt']]);

  fs.rmSync(path.join(out, 'letter.txt'));
  const { result } = await open(world, id, { wishes: { out } });
  const file = path.join(out, 'apples-edition-1.jsonl');
  assert.deepEqual([result.code, result.file], ['DATA_OPENED', file], result.message);
  fs.writeFileSync(path.join(out, 'letter.txt'), 'mine');
  fs.writeFileSync(path.join(out, '.draft.tmp'), 'mine');
  assert.equal((await open(world, id, { wishes: { out } })).result.code, 'DATA_OPENED', 'it was this purchase\'s before');
  assert.deepEqual(stateOf(world).files, [file], 'it is there once');
  fs.rmSync(path.join(out, '.draft.tmp'));
  const held = async () => {
    const run = await open(world, id, { wishes: { out } });
    refused(run, 'FILE_EXISTS', /apples-edition-1\.jsonl is there already, and isn't this data\. It stays as it is\./);
    notTheSeller(run);
    assert.deepEqual(inFolder(out), ['apples-edition-1.jsonl', 'letter.txt']);
  };
  for (const other of [`${REDS}x`, REDS.slice(0, -1), REDS.replace('row 5', 'row 6'), '']) {
    fs.writeFileSync(file, other);
    await held();
    assert.equal(fs.readFileSync(file, 'utf8'), other);
  }
  for (const target of [path.join(root, 'elsewhere'), path.join(root, 'the same')]) {
    if (target.endsWith('same')) fs.writeFileSync(target, REDS);
    fs.rmSync(file);
    fs.symlinkSync(target, file);
    await held();
    assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
  }
  assert.equal(fs.existsSync(path.join(root, 'elsewhere')), false, 'it wasn\'t written through the link');
  fs.rmSync(file);
  fs.mkdirSync(file);
  await held();
});

test('a disk without links, as a USB stick: the data is saved, and what is there stays', async (t) => {
  const { world, id, folder } = await bought(t);
  const file = path.join(folder, 'apples-edition-1.jsonl');
  for (const code of ['EPERM', 'ENOTSUP']) {
    assert.equal((await open(world, id, hurt(`links:${code}`))).result.code, 'DATA_OPENED');
    assert.deepEqual([inFolder(folder), fs.readFileSync(file, 'utf8')], [['apples-edition-1.jsonl'], REDS]);
    fs.writeFileSync(file, 'mine');
    refused(await open(world, id, hurt(`links:${code}`)), 'FILE_EXISTS', /It stays as it is/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'mine');
    fs.rmSync(file);
  }
  assert.equal((await open(world, id, hurt('links:EIO'))).result.code, 'EIO');
  assert.deepEqual(inFolder(folder), []);
});

test('two at once: one waits for the other, and nothing comes twice', async (t) => {
  const { world, id } = await bought(t);
  const ends = await Promise.all([open(world, id), open(world, id)]);
  assert.deepEqual([ends.map((e) => e.result.code), world.j41.gets.length], [['DATA_OPENED', 'DATA_OPENED'], 2]);
  let late;
  await open(world, id, { say: (text) => { if (/Checking/.test(text)) late ??= open(world, id, { lockWaitMs: 1 }); } });
  refused(await late, 'ORDER_IN_PROGRESS', /Another program is working on this order just now/);
});
