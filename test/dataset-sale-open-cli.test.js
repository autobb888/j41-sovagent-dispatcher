'use strict';
/**
 * Part 3 of SovData sales, Task 8c: `data-open`, `data-purchases` and `doctor` as they are run, each a process of its own,
 * against helpers/sale-world.js, and what `start` does with a purchase that a command began.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { checkPurchases, createPurchases, listPurchases } = require('../src/data-purchases');
const { runDoctor } = require('../src/doctor');
const { saleKey } = require('../src/sale-key');
const { HOUR, RED, stateOf, filesOf, bought, sendAgain, open, run } = require('./helpers/sale-buyer');
const { askAgain } = require('./helpers/sale-world');

const ROWS = Array.from({ length: 13 }, (_, i) => `{"n":${2 * i + 1},"color":"red","text":"row ${2 * i + 1}"}\n`).join('');
const DAY = 24 * HOUR;
/** What a seller who cheats seals: a row that isn't in the edition. */
const WRONG = { cheat: ({ content }) => ({ content: new Uint8Array(Buffer.from(Buffer.from(content).toString().replace('row 5', 'row 6'))) }) };
const inFolder = (folder) => (fs.existsSync(folder) ? fs.readdirSync(folder).sort() : []);
/** The one JSON object that came out. */
function said({ stdout, stderr }, at) {
  try { return JSON.parse(stdout); } catch { return assert.fail(`${at}: one JSON object, got ${stdout.slice(0, 600)}\n${stderr.slice(0, 600)}`); }
}
const json = (id, ...more) => ['data-open', 'buyer-1', id, '--json', '--yes', ...more];
/** No key, no secret and no row in anything that was printed. */
function hidesSecrets(world, ...outs) {
  const { seedHex } = JSON.parse(fs.readFileSync(path.join(world.buyerDir, 'seal-seed.json'), 'utf8'));
  const { terms } = stateOf(world);
  const text = outs.map(({ stdout, stderr }) => stdout + stderr).join('\n');
  for (const secret of [seedHex, world.buyer.wif, terms.sealTo, 'row 5', '"n":5']) assert.ok(!text.includes(secret), 'a secret or a row was printed');
}

test('data-open for a person and for a machine: the data, and where it is', async (t) => {
  const { world, id, folder } = await bought(t);
  const person = await run(world, ['data-open', 'buyer-1', id]);
  assert.equal(person.code, 0, person.stderr);
  const file = path.join(folder, 'apples-edition-1.jsonl');
  assert.match(person.stdout, /Fetching part 1 of 2 \(613 bytes\)\.\n[\s\S]*✅ Your data is in /);
  assert.ok(person.stdout.includes(file));
  assert.equal(fs.readFileSync(file, 'utf8'), ROWS);
  const to = path.join(world.home, 'out');
  const machine = await run(world, json(id, '--out', to, '--format', 'csv'));
  const out = said(machine, 'csv');
  assert.deepEqual([machine.code, out.ok, out.code, out.step, out.file, out.format], [0, true, 'DATA_OPENED', 'opened', path.join(to, 'apples-edition-1.csv'), 'csv']);
  hidesSecrets(world, person, machine);
});

test('data-open --json: one object on every end, and nothing else on stdout', async (t) => {
  const { world, id, job, parts } = await bought(t);
  const ends = async (args, code, env) => {
    const out = await run(world, args, { env });
    const { ok, code: found, message } = said(out, code);
    assert.deepEqual([out.code, ok, found], [1, false, code], message);
    assert.ok(message.length > 20 && !/undefined|\[object/.test(message), message);
  };
  await ends(['data-open', 'buyer-1', id, '--json'], 'JSON_REQUIRES_YES');
  await ends(['data-open', 'nobody', id, '--json', '--yes'], 'BUYER_NOT_FOUND');
  await ends(json('11111111-1111-4111-8111-111111111111'), 'DATA_OPEN_FAILED');
  await ends(json(id, '--format', 'xml'), 'FORMAT_NOT_POSSIBLE');
  await ends(json(id, '--out', world.home), 'OUT_NOT_EMPTY');
  job.parts.get(2).bytes[7] ^= 1;
  await ends(json(id), 'PART_DAMAGED');
  fs.writeFileSync(`${parts}.json`, '{');
  await ends(json(id), 'PURCHASE_FILE_DAMAGED');
  fs.rmSync(`${parts}.json`);
  await ends(json(id), 'ORDERED_ELSEWHERE');
});

test('what is here already opens while Junction41 is away', async (t) => {
  const { world, id, folder } = await bought(t);
  await open(world, id);
  fs.rmSync(folder, { recursive: true });
  const out = await run(world, json(id), { env: { J41_API_URL: 'http://127.0.0.1:9' } });
  assert.deepEqual([out.code, said(out, 'away').code, inFolder(folder)], [0, 'DATA_OPENED', ['apples-edition-1.jsonl']], out.stderr);
});

test('data-open --rating: the review goes out after the data', async (t) => {
  const { world, id } = await bought(t);
  const out = await run(world, json(id, '--rating', '9'));
  assert.equal(said(out, 'rating').code, 'DATA_OPENED');
  assert.equal(out.code, 1, 'a rating that is none');
});

/** The programs that this one has started. */
const childrenOf = (pid) => {
  try { return fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(' ').filter(Boolean); } catch { return []; }
};

test('killed after every step and in the middle of each part: the next run ends with the same file, and no whole part comes twice', async (t) => {
  const one = async (at, options) => {
    const made = await bought(t);
    const { world, id, folder } = made;
    const first = await run(world, json(id), options(made));
    if (first.signal !== 'SIGKILL') return false;
    const inFull = [...made.job.parts].filter(([no, { bytes }]) => fs.existsSync(path.join(made.parts, String(no))) && fs.statSync(path.join(made.parts, String(no))).size === bytes.length).map(([no]) => no);
    world.j41.line = () => ({});
    world.j41.gets.length = 0;
    const out = said(await run(world, json(id)), at);
    assert.deepEqual([out.code, inFolder(folder), fs.readFileSync(out.file, 'utf8')], ['DATA_OPENED', ['apples-edition-1.jsonl'], ROWS], `${at}: ${out.message}`);
    for (const { no, from } of world.j41.gets) assert.ok(!inFull.includes(no) && (!String(at).startsWith('part') || from > 0 || no !== Number(at.split(' ')[1])), `${at}: part ${no} from ${from}`);
    return true;
  };
  const points = ['released', 'opened', '/sealed', '/parts/1', '/parts/2', 'write 1', 'write 2', 'write 3', 'write 4'].flatMap((p) => [`${p} before`, `${p} after`]);
  for (let i = 0; i < points.length; i += 4) {
    const some = points.slice(i, i + 4);
    assert.deepEqual(await Promise.all(some.map((at) => one(at, () => ({ killAt: at })))), some.map(() => true), some.join());
  }
  assert.equal(await one('write 5', () => ({ killAt: 'write 5 before' })), false, 'there are no more');
  // In the middle of a part: so many bytes are on the disk, and then it is gone.
  const midway = (no, bytes) => one(`part ${no} ${bytes}`, ({ world, parts }) => {
    world.j41.line = (part) => (part.no === no ? { cut: part.from ? 0 : bytes } : {});
    const file = path.join(parts, String(no));
    return { hasStarted: (child) => {
      const looks = setInterval(() => {
        if (fs.existsSync(file) && fs.statSync(file).size === bytes) child.kill('SIGKILL');
      }, 5);
      child.on('close', () => clearInterval(looks));
    } };
  });
  assert.deepEqual(await Promise.all([midway(1, 1), midway(1, 612), midway(2, 1), midway(2, 1044)]), [true, true, true, true]);
});

test('killed while the data is checked: the program that does it doesn\'t outlive it, and the next run ends', async (t) => {
  for (const ms of [0, 100, 300]) {
    const { world, id, folder } = await bought(t);
    let helpers = [];
    const first = await run(world, ['data-open', 'buyer-1', id], { hasStarted: (child) => {
      const looks = setInterval(() => {
        helpers = childrenOf(child.pid);
        if (helpers.length === 0) return;
        clearInterval(looks);
        setTimeout(() => child.kill('SIGKILL'), ms);
      }, 5);
      child.on('close', () => clearInterval(looks));
    } });
    if (ms > 0 && first.code === 0) continue; // it was faster
    assert.deepEqual([first.signal, helpers.length], ['SIGKILL', 1]);
    for (let i = 0; i < 100 && fs.existsSync(`/proc/${helpers[0]}`); i++) await new Promise((r) => { setTimeout(r, 100); });
    assert.equal(fs.existsSync(`/proc/${helpers[0]}`), false, 'it is still at work');
    assert.equal(said(await run(world, json(id)), ms).code, 'DATA_OPENED');
    assert.deepEqual(inFolder(folder), ['apples-edition-1.jsonl'], 'nothing that is begun is left');
  }
});

/** Everything that is running below this program: what each was started with, and its surroundings. */
function family(pid) {
  const read = (file) => { try { return fs.readFileSync(file, 'latin1'); } catch { return ''; } }; // it ended just now
  const children = read(`/proc/${pid}/task/${pid}/children`).split(' ').filter(Boolean);
  return [{ pid, args: read(`/proc/${pid}/cmdline`), env: read(`/proc/${pid}/environ`) }, ...children.flatMap(family)];
}
/** Every file below a folder. */
const filesBelow = (folder) => fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath || e.path, e.name));

test('the key of a sale is in no list of programs, in nothing that is printed, and in no file afterwards', async (t) => {
  const { saleKey } = require('../src/sale-key');
  const { world, id, folder } = await bought(t, { dataset: 'guide', whole: true }, { datasets: [{ id: 'guide', kind: 'file', wholePrice: '0.5', content: Buffer.alloc(6_000_000, 'abc') }] });
  const { ivk } = await saleKey(world.buyerDir, { buyer: world.buyer.iAddress, seller: world.agent.iAddress, sale: 1 });
  const key = Buffer.from(ivk);
  const { seedHex } = JSON.parse(fs.readFileSync(path.join(world.buyerDir, 'seal-seed.json'), 'utf8'));
  const forms = [key.toString('latin1'), key.toString('hex'), key.toString('hex').toUpperCase(), key.toString('base64').replace(/=+$/, ''), Buffer.from(key).reverse().toString('hex'), seedHex];
  const seen = new Map();
  let child;
  const watch = setInterval(() => { for (const p of child ? family(child.pid) : []) if (p.args) seen.set(p.pid, p); }, 3);
  const out = await run(world, json(id), { hasStarted: (c) => { child = c; } });
  clearInterval(watch);
  assert.equal(said(out, 'open').code, 'DATA_OPENED');
  assert.ok([...seen.values()].some(({ args }) => args.includes('dataset-open-child.js')), 'the program that opens was seen');
  const texts = [['printed', out.stdout + out.stderr], ...[...seen.values()].flatMap(({ args, env }) => [['its arguments', args], ['its surroundings', env]]),
    ...filesBelow(world.home).filter((file) => !file.endsWith('seal-seed.json')).map((file) => [file, fs.readFileSync(file, 'latin1')])];
  for (const [where, text] of texts) assert.ok(!forms.some((form) => text.includes(form)), `the key is in ${where}`);
  assert.ok(texts.length > 6 && fs.existsSync(folder));
});

test('a disk that takes no more, for the program as it is run: nothing half is left under a name, and it opens once there is room', async (t) => {
  const { world, id, folder, parts } = await bought(t, { dataset: 'guide', whole: true }, { datasets: [{ id: 'guide', kind: 'file', wholePrice: '0.5', content: Buffer.alloc(3_000_000, 'abc') }] });
  // No file may be larger than this, for the program and its child: the system itself refuses the write.
  const [{ bytes }] = JSON.parse(JSON.stringify([...world.j41.jobs.values()][0].manifest.parts));
  for (const kilobytes of [1000, Math.floor(bytes / 1024)]) {
    const limited = await new Promise((resolve) => {
      const child = spawn('/bin/bash', ['-c', `trap '' XFSZ; ulimit -f ${kilobytes}; exec "$0" "$@"`, process.execPath, path.join(__dirname, '..', 'src', 'cli.js'), ...json(id)], {
        env: { ...process.env, NODE_ENV: '', HOME: world.home, J41_API_URL: world.j41.url, J41_CHAIN_RPC_URL: world.chain.url, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const all = { stdout: '', stderr: '' };
      for (const name of ['stdout', 'stderr']) child[name].on('data', (c) => { all[name] += c; });
      child.on('close', (code) => resolve({ code, ...all }));
    });
    const end = said(limited, `${kilobytes}`);
    assert.deepEqual([limited.code, end.ok, end.code], [1, false, 'EFBIG'], end.message);
    assert.match(end.message, /This computer can't use .* \(EFBIG.*Your order stays as it is/);
    assert.deepEqual(inFolder(folder), []);
  }
  assert.ok(inFolder(parts).includes('1'));
  const { file } = said(await run(world, json(id)), 'room');
  assert.equal(fs.statSync(file).size, 3_000_000);
});

test('artifacts: for data it names data-open', async (t) => {
  const { world, id } = await bought(t);
  const out = await run(world, ['artifacts', 'buyer-1', id, '--out', path.join(world.home, 'a'), '--json', '--yes']);
  const { code, message } = said(out, 'artifacts');
  assert.deepEqual([out.code, code, message], [1, 'ARTIFACTS_IS_DATA', `This order is for data. Open it with: j41-dispatcher data-open buyer-1 ${id}`]);
});

// ── what was bought ─────────────────────────────────────────────────────────

test('data-purchases: each with its step, its time, its file and the command that goes on', async (t) => {
  const { world, id, job, sale, parts, folder } = await bought(t, RED, { isReleased: false });
  const { release } = require('./helpers/sale-world');
  const file = `${parts}.json`;
  const list = async (now) => listPurchases({ agentDir: world.buyerDir, buyerId: 'buyer-1', now }).purchases[0];
  const pay = `j41-dispatcher pay buyer-1 ${id}`;
  const state = JSON.parse(fs.readFileSync(file));
  const as = (over) => { fs.writeFileSync(file, JSON.stringify({ ...state, ...over })); return list(Date.now()); };
  assert.deepEqual((({ how, next }) => [how, next])(await as({ step: 'keyed', jobId: undefined })), ['Nobody knows yet whether the order arrived. Run the same `hire` command again: it looks for it first.', undefined]);
  assert.deepEqual((({ how, next, step }) => [how, next, step])(await as({})), ['Ordered, and not paid.', pay, 'sealed']);
  for (const step of ['paying', 'paid']) assert.deepEqual((({ how, next }) => [how, next])(await as({ step })), ['A payment is on its way.', pay]);
  const over = await as({ over: { stage: 'declined', reason: 'other' } });
  assert.deepEqual([over.how, over.next, over.ended.stage], ['It ended without data: the seller declined it.', undefined, 'declined']);
  fs.writeFileSync(file, JSON.stringify(state));

  release(job);
  const until = `${sale.partsExpireAt.slice(0, 16).replace('T', ' ')} UTC`;
  const before = Date.parse(sale.partsExpireAt) - DAY;
  const dataOpen = `j41-dispatcher data-open buyer-1 ${id}`;
  const released = await as({ step: 'released', partsExpireAt: sale.partsExpireAt });
  assert.deepEqual([released.how, released.next, released.openBy], [`Paid, and not opened. Open it by ${until}: then Junction41 deletes its copy, and you can't open a dispute any more.`, dataOpen, sale.partsExpireAt]);
  assert.match((await list(before + DAY)).how, /Junction41 has deleted its copy: it opens only if all of it was fetched before\./);
  const wrong = await as({ step: 'released', partsExpireAt: sale.partsExpireAt, wrong: ['ORDER'] });
  assert.deepEqual([wrong.how, wrong.next], [`Paid, and it isn't what was ordered. You can open a dispute until ${until}.`, `j41-dispatcher dispute buyer-1 ${id} --send-key --reason "The data isn't what I ordered: ORDER"`]);
  assert.equal((await list(before + DAY)).next, undefined);

  // What came of a dispute, and a second delivery.
  const bad = { step: 'released', partsExpireAt: sale.partsExpireAt, wrong: ['ORDER'] };
  const rework = await as({ ...bad, dispute: { status: 'rework', by: sale.partsExpireAt } });
  assert.match(rework.how, /^Paid, and it isn't what was ordered\. Junction41 checked it for your dispute, and it isn't what was sold\. The seller has until .* If it comes, this opens it: j41-dispatcher data-open/);
  assert.deepEqual([rework.next, rework.dispute], [dataOpen, { status: 'rework', by: sale.partsExpireAt }]);
  const open1 = await as({ ...bad, dispute: { status: 'disputed' } });
  assert.match(open1.how, /^Paid, and it isn't what was ordered\. Your dispute about it is open\. If the seller doesn't answer, .*: j41-dispatcher dispute-withdraw buyer-1 [0-9a-f-]+$/);
  assert.equal(open1.next, undefined);
  assert.equal((await as({ step: 'opened', partsExpireAt: sale.partsExpireAt, dispute: { status: 'disputed' } })).next, dataOpen);
  assert.match((await as({ ...bad, dispute: { status: 'defaulted' } })).how, /the seller owes you the whole amount/);
  fs.mkdirSync(path.join(parts, 'delivery-2'), { recursive: true });
  const again = await as({ step: 'released', partsExpireAt: sale.partsExpireAt, delivery: 2 });
  assert.deepEqual([again.how, again.next, again.deliveryNumber, again.storedIn], [`The seller sent the data again, and it isn't opened yet. Open it by ${until}: then Junction41 deletes its copy, and you can't open a dispute any more.`, dataOpen, 2, path.join(parts, 'delivery-2')]);
  assert.equal((await as({ ...bad, delivery: 2 })).how, `Paid, and it isn't what was ordered, the second time either. You can open a dispute until ${until}.`);
  fs.rmdirSync(path.join(parts, 'delivery-2'));
  fs.writeFileSync(file, JSON.stringify(state));
  await open(world, id);
  const opened = await list(before);
  assert.deepEqual([opened.how, opened.next, opened.files, opened.storedIn], [`Opened. You can open a dispute until ${until}.`, dataOpen, [path.join(folder, 'apples-edition-1.jsonl')], parts]);
  assert.equal((await list(before + DAY)).how, 'Opened.');

  const list2 = (at) => {
    fs.writeFileSync(path.join(path.dirname(file), `${world.agent.iAddress}-2.json`), JSON.stringify({ ...state, jobId: 'another', at }));
    return listPurchases({ agentDir: world.buyerDir, buyerId: 'buyer-1' }).purchases.map((p) => p.jobId);
  };
  assert.deepEqual([list2('2000-01-01T00:00:00.000Z'), list2('2999-01-01T00:00:00.000Z')], [[id, 'another'], ['another', id]], 'the newest first');
  fs.rmSync(path.join(path.dirname(file), `${world.agent.iAddress}-2.json`));

  // A file that lacks a time, or more, doesn't hide the others.
  const me = [{ id: 'buyer-1', agentDir: world.buyerDir, iAddress: world.buyer.iAddress }];
  const asOpened = fs.readFileSync(file);
  for (const partsExpireAt of [undefined, null, 'soon']) {
    const how = async (over) => (await as({ step: 'released', partsExpireAt, ...over })).how;
    assert.equal(await how({ wrong: ['ORDER'] }), 'Paid, and it isn\'t what was ordered. You can open a dispute for 7 days after the payment.');
    assert.equal(await how({ step: 'opened' }), 'Opened. You can open a dispute for 7 days after the payment.');
    assert.equal(await how({}), 'Paid, and not opened. Open it within 7 days after the payment: after that Junction41 deletes its copy, and you can\'t open a dispute any more.');
    assert.match((await checkPurchases(me)).detail, /apples for buyer-1 \(within 7 days after the payment\)/);
  }
  const half = path.join(path.dirname(file), `${world.agent.iAddress}-3.json`);
  fs.writeFileSync(half, JSON.stringify({ v: 1, step: 'released', jobId: 'x', terms: {} }));
  const both = listPurchases({ agentDir: world.buyerDir, buyerId: 'buyer-1' });
  assert.deepEqual([both.purchases.map((p) => p.jobId), both.damaged], [[id], [half]]);
  assert.ok((await checkPurchases(me)).detail.includes(id));
  fs.rmSync(half);
  fs.writeFileSync(file, asOpened);

  const other = `${world.agent.iAddress}-9.json`;
  fs.writeFileSync(path.join(world.buyerDir, 'data-purchases', other), '{');
  const human = await run(world, ['data-purchases', 'buyer-1']);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, new RegExp(`^T \\(apples, edition 1\\): 13 rows, for 0\\.013 VRSCTEST and the fee\\n  Opened\\. You can open a dispute until .*\\n  It is in .*apples-edition-1\\.jsonl\\n  ${dataOpen}\\n.*${other} can't be read\\. Put it back from a backup\\.\\n\\nWho reads it: Junction41 can read this order, but not its data\\. .*\\n$`));
  const machine = said(await run(world, ['data-purchases', 'buyer-1', '--json']), 'json');
  assert.deepEqual([machine.ok, machine.code, machine.purchases[0].step, machine.purchases[0].jobId, machine.damaged.length], [true, 'DATA_PURCHASES', 'opened', id, 1]);
  const nobody = await run(world, ['data-purchases', 'nobody', '--json']);
  assert.deepEqual([nobody.code, said(nobody, 'nobody').code], [1, 'BUYER_NOT_FOUND']);
  fs.mkdirSync(path.join(world.buyerDir, 'data-purchases', 'x.json'));
  const unread = await run(world, ['data-purchases', 'buyer-1', '--json']);
  assert.deepEqual([unread.code, said(unread, 'a folder').code], [1, 'EISDIR']); // one object too, with the error's own code
  fs.rmSync(path.join(world.buyerDir, 'data-purchases'), { recursive: true });
  assert.match((await run(world, ['data-purchases', 'buyer-1'])).stdout, /^Nothing was bought from here yet\.\n$/);
});

test('doctor: what is paid and not opened, with the days that are left, and what can\'t be opened here', async (t) => {
  const { world, id, sale } = await bought(t);
  const buyers = [{ id: 'buyer-1', agentDir: world.buyerDir, iAddress: world.buyer.iAddress }];
  const at = (days) => checkPurchases(buyers, Date.parse(sale.partsExpireAt) - days * DAY);
  assert.equal(await at(3), null, 'not paid, as far as it knows');
  const dir = path.join(world.buyerDir, 'data-purchases');
  const file = path.join(dir, filesOf(world).find((name) => name.endsWith('.json')));
  const state = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({ ...state, step: 'paid' }));
  assert.deepEqual(await at(3), { status: 'warn', next: `j41-dispatcher pay buyer-1 ${id}`, detail: `Paid and not opened: apples for buyer-1 (its payment isn't confirmed yet): j41-dispatcher pay buyer-1 ${id}.` });
  fs.writeFileSync(file, JSON.stringify({ ...state, step: 'released', partsExpireAt: sale.partsExpireAt }));
  const next = `j41-dispatcher data-open buyer-1 ${id}`;
  for (const [days, words] of [[3, '3 days left'], [1.5, '1 day left'], [0.5, 'less than a day left'], [-1, 'Junction41 has deleted its copy']]) {
    assert.deepEqual(await at(days), { status: 'warn', next, detail: `Paid and not opened: apples for buyer-1 (${words}): ${next}.` });
  }
  const { seedHex } = JSON.parse(fs.readFileSync(path.join(world.buyerDir, 'seal-seed.json')));
  const seed = path.join(world.buyerDir, 'seal-seed.json');
  for (const change of [() => fs.writeFileSync(seed, fs.readFileSync(seed, 'utf8').replace(seedHex, 'ab'.repeat(32))), () => fs.rmSync(seed)]) {
    change();
    const { status, detail } = await at(3);
    assert.equal(status, 'fail');
    assert.match(detail, /^What was paid for can't be opened here: apples for buyer-1, because .*seal-seed\.json .*\. Put the right file back from a backup\. Paid and not opened: /);
  }
  // Nothing of this asks anybody: no Docker, and no clock but ours.
  const { checks } = await runDoctor({ homedir: world.home, execSync: () => { throw Object.assign(new Error('no Docker here'), { code: 'ENOENT' }); }, dockerSockExists: () => false, fetchDateHeader: new Date().toUTCString() });
  const line = checks.find((c) => c.id === 'data.purchases');
  assert.equal(line?.status, 'fail', JSON.stringify(checks.map((c) => c.id)));
});

// ── while the dispatcher runs ───────────────────────────────────────────────

test('`start` goes on with a purchase that a command began: after a pause, one at a time, and not for ever', async (t) => {
  const { world, id } = await bought(t);
  const log = [];
  const waits = [];
  const opened = [];
  let ends = [{ ok: true, code: 'DATA_OPENED', message: 'Your data is in x.' }];
  const purchases = createPurchases({
    agentDir: () => world.buyerDir, log: (line) => log.push(line), wait: (ms, go) => waits.push([ms, go]),
    open: async (agentInfo, jobId) => { opened.push([agentInfo.id, jobId]); return ends.shift(); },
  });
  const me = { id: 'buyer-1' };
  const minutes = () => waits.map(([ms]) => ms / 60_000);
  const pass = async () => { waits.shift()[1](); await new Promise((r) => { setTimeout(r, 20); }); };
  assert.equal(purchases.heard(me, 'job.delivered', 'another job'), false, 'a job of somebody else goes on as before');
  assert.equal(purchases.heard(me, 'message', id), false);
  purchases.sweep([me]);
  assert.deepEqual([minutes(), opened], [[], []], 'nothing is paid yet');

  assert.equal(purchases.heard(me, 'job.accepted', id), true);
  assert.equal(log.pop(), `[Data] buyer-1: your order ${id} is ready. Pay for it with: j41-dispatcher pay buyer-1 ${id}`);
  assert.equal(purchases.heard(me, 'job.delivered', id, { released: true }), true);
  purchases.heard(me, 'job.data_expiring', id);
  assert.deepEqual(minutes(), [2], 'once');
  await pass();
  assert.deepEqual([opened, log], [[['buyer-1', id]], ['[Data] buyer-1: Your data is in x.']]);

  // Two of them: the second one waits until the first is done.
  const file = path.join(world.buyerDir, 'data-purchases', filesOf(world).find((name) => name.endsWith('.json')));
  const state = JSON.parse(fs.readFileSync(file));
  const second = path.join(path.dirname(file), `${world.agent.iAddress}-2.json`);
  fs.writeFileSync(second, JSON.stringify({ ...state, jobId: 'another' }));
  let isDone;
  ends = [new Promise((resolve) => { isDone = resolve; }), { ok: true, message: 'Two.' }];
  opened.length = log.length = 0;
  for (const jobId of [id, 'another']) purchases.heard(me, 'job.delivered', jobId);
  await pass();
  await pass();
  assert.deepEqual(opened, [['buyer-1', id]]);
  isDone({ ok: true, message: 'One.' });
  await new Promise((r) => { setTimeout(r, 20); });
  assert.deepEqual([opened.length, log], [2, ['[Data] buyer-1: One.', '[Data] buyer-1: Two.']]);
  fs.rmSync(second);

  // Again and again, each time later, and then no more.
  const failed = { ok: false, code: 'DOWNLOAD_BROKE', message: 'The line broke.', retryable: true };
  ends = Array(9).fill(failed);
  opened.length = log.length = 0;
  fs.writeFileSync(file, JSON.stringify({ ...state, step: 'paid' }));
  purchases.sweep([me]);
  const all = [];
  while (waits.length > 0) { all.push(...minutes()); await pass(); }
  assert.deepEqual([all, opened.length, log], [[2, 4, 8, 16, 32, 64], 6, ['[Data] buyer-1: The line broke.']]);

  // Wrong data is said at once, also if whether the seller signed is still to be asked: there is a last day for the dispute.
  fs.writeFileSync(file, JSON.stringify({ ...state, step: 'released' }));
  log.length = 0;
  ends = [{ get ok() { fs.writeFileSync(file, JSON.stringify({ ...state, step: 'released', wrong: ['ORDER'] })); return false; }, code: 'DATA_WRONG', message: 'Wrong, and a dispute is possible.', retryable: true }];
  purchases.heard(me, 'job.delivered', id);
  await pass();
  assert.deepEqual([waits.length, log], [0, ['[Data] buyer-1: Wrong, and a dispute is possible.']]);
  fs.writeFileSync(file, JSON.stringify({ ...state, step: 'paid' }));

  // Something that stays as it is isn't tried again, one that isn't confirmed is nothing to say, and one that is open by then is left alone.
  for (const [end, lines] of [[{ ok: false, code: 'DATA_WRONG', message: 'Wrong.' }, ['[Data] buyer-1: Wrong.']], [{ ok: false, code: 'DATA_NOT_PAID', message: 'Not yet.' }, []]]) {
    ends = [end];
    log.length = 0;
    purchases.heard(me, 'job.delivered', id);
    await pass();
    assert.deepEqual([waits.length, log], [0, lines]);
  }
  for (const done of [{ step: 'opened' }, { step: 'sealed', over: { stage: 'closed' } }]) {
    opened.length = 0;
    fs.writeFileSync(file, JSON.stringify({ ...state, step: 'paid' }));
    purchases.heard(me, 'job.delivered', id);
    fs.writeFileSync(file, JSON.stringify({ ...state, ...done }));
    await pass();
    purchases.heard(me, 'job.delivered', id);
    purchases.sweep([me]);
    assert.deepEqual([opened, waits], [[], []], JSON.stringify(done));
  }
  log.length = 0;
  for (const event of ['job.cancelled', 'job.declined']) assert.equal(purchases.heard(me, event, id, { reason: 'sale_closed\u001b[31m' }), true);
  for (const line of log) assert.match(line, new RegExp(`^\\[Data\\] buyer-1: your order ${id} has ended \\(sale_closed.*\\)\\. What became of it, and of a payment for it: j41-dispatcher pay buyer-1 ${id}$`));
  assert.doesNotMatch(log.join(), /\u001b/);
});

test('a dispute with the key of this one order: asked first, sent once, and shown and written down nowhere', async (t) => {
  const b = await bought(t, RED, WRONG);
  const { world, id, job } = b;
  const { result: { next } } = await open(world, id);
  const [, reason] = /^j41-dispatcher dispute buyer-1 \S+ --send-key --reason "(.*)"$/.exec(next);
  const { ivk } = await saleKey(world.buyerDir, { buyer: world.buyer.iAddress, seller: world.agent.iAddress, sale: 1 });
  const key = Buffer.from(ivk).toString('hex');
  const outputs = [];
  const dispute = async (more = [], how = {}) => {
    const r = await run(world, ['dispute', 'buyer-1', id, '--reason', reason, ...more], how);
    outputs.push(r.stdout, r.stderr);
    return r;
  };
  const machine = async (more = []) => said(await dispute([...more, '--yes', '--json']), more.join());
  const { disputes } = world.j41;

  const no = await dispute(['--send-key'], { stdin: 'n\n' });
  assert.match(no.stdout, /Junction41 gets the key of this one order\. With it Junction41 can read what you bought in this order, and nothing else of yours\..*If the data is wrong, the seller has a day to send the right data, or owes you the whole amount\..*Cancelled\./s);
  assert.match((await dispute([], { stdin: 'n\n' })).stdout, /Without --send-key nobody checks the data, the seller only answers you, and the key can't be sent later\./);
  assert.deepEqual([disputes, stateOf(world).dispute], [[], undefined]);

  // The secret here is another one, or it is gone: nothing is filed, because the key can't be sent later.
  const seed = path.join(world.buyerDir, 'seal-seed.json');
  const right = fs.readFileSync(seed, 'utf8');
  for (const [text, code] of [[right.replace(JSON.parse(right).seedHex, 'ab'.repeat(32)), 'SEAL_SEED_OTHER'], [null, 'SEAL_SEED_MISSING']]) {
    if (text) fs.writeFileSync(seed, text); else fs.rmSync(seed);
    const { code: got, message } = await machine(['--send-key']);
    assert.equal(got, code);
    assert.match(message, /seal-seed\.json .*, so there is no key to send\. Nothing was filed\. Put the right one back from a backup/);
  }
  fs.writeFileSync(seed, right, { mode: 0o600 });
  // So is the file of the order, or the order was made somewhere else.
  const file = path.join(world.buyerDir, 'data-purchases', `${world.agent.iAddress}-1.json`);
  fs.renameSync(file, `${file}.aside`);
  const elsewhere = await machine(['--send-key']);
  assert.deepEqual([elsewhere.ok, elsewhere.code, elsewhere.jobId], [false, 'SALE_KEY_NOT_HERE', id]);
  fs.renameSync(`${file}.aside`, file);
  // Junction41 takes no key just now, or not this one: nothing is filed, and it can be tried again.
  world.j41.before = async (what) => (what === 'dispute' ? { status: 503, code: 'SALE_CHECK_UNAVAILABLE' } : undefined);
  const later = await machine(['--send-key']);
  assert.deepEqual([later.ok, later.code, later.retryable], [false, 'SALE_CHECK_UNAVAILABLE', true]);
  world.j41.before = async () => {};
  const { sealTo } = job.view.sale;
  job.view.sale.sealTo = (await saleKey(world.buyerDir, { buyer: world.buyer.iAddress, seller: world.agent.iAddress, sale: 2 })).addressHex;
  const other = await machine(['--send-key']);
  assert.deepEqual([other.code, other.retryable, other.message], ['SALE_KEY_DOES_NOT_FIT', undefined, 'not the key: ...']);
  job.view.sale.sealTo = sealTo;
  assert.deepEqual([disputes, stateOf(world).dispute], [[], undefined]);

  const yes = await dispute(['--send-key'], { stdin: 'y\n' });
  assert.equal(yes.code, 0, yes.stderr);
  assert.match(yes.stdout, new RegExp(`Dispute opened on ${id} .*Junction41 is checking the data now\\. That takes a few minutes\\. What came of it: j41-dispatcher data-open buyer-1 ${id}`, 's'));
  assert.deepEqual([disputes.length, disputes[0].reason, disputes[0].saleKey === key, stateOf(world).dispute], [1, reason, true, { status: 'disputed' }]);

  // The second delivery: Junction41 needs the key for it.
  askAgain(job);
  await sendAgain(b, WRONG);
  assert.match((await open(world, id)).result.next, / --send-key /);
  const needed = await machine();
  assert.equal(needed.code, 'SALE_KEY_NEEDED');
  assert.match(needed.message, /Run the same command again with --send-key\.$/);
  assert.deepEqual([disputes.length, stateOf(world).dispute], [1, undefined]);
  job.areDeleted = true;
  const { ok, code, isChecked, saleCheck } = await machine(['--send-key']);
  assert.deepEqual([ok, code, isChecked, saleCheck.code, disputes.length], [true, 'DISPUTED', false, 'SALE_DATA_DELETED', 2]);

  for (const text of outputs) assert.equal(text.includes(key), false, 'the key is shown');
  for (const name of fs.readdirSync(world.home, { recursive: true })) {
    const at = path.join(world.home, name);
    if (fs.statSync(at).isFile()) assert.equal(fs.readFileSync(at).includes(key), false, `the key is in ${name}`);
  }
});

test('a dispute without the key says so, and one about any other job is as before', async (t) => {
  const { world, id } = await bought(t);
  await open(world, id);
  const { stdout } = await run(world, ['dispute', 'buyer-1', id, '--reason', 'x', '--yes', '--json']);
  assert.deepEqual(JSON.parse(stdout), { contractVersion: 1, ok: true, code: 'DISPUTED', jobId: id, status: 'disputed' });
  assert.deepEqual([Object.keys(world.j41.disputes[0]).sort(), stateOf(world).dispute], [['reason', 'signature', 'timestamp'], { status: 'disputed' }]);
  // An order that this computer has no file of.
  const other = await bought(t);
  fs.rmSync(path.join(other.world.buyerDir, 'data-purchases'), { recursive: true });
  const asked = await run(other.world, ['dispute', 'buyer-1', other.id, '--reason', 'x'], { stdin: 'y\n' });
  assert.match(asked.stdout, /The seller gets your reason, signed\. Until the seller answers/);
  assert.ok(asked.stdout.includes(`   If the seller never answers, it can stay open. You can take it back until they have answered. After that this job can't be disputed again: j41-dispatcher dispute-withdraw buyer-1 ${other.id}\n`), asked.stdout);
  assert.equal(other.world.j41.disputes.length, 1);
  assert.doesNotMatch(asked.stderr, /noted here/);
});

test('`start` and wrong data: what comes of the dispute is said, and the second delivery is opened when it is there', async (t) => {
  const { world, id } = await bought(t);
  const file = path.join(world.buyerDir, 'data-purchases', filesOf(world).find((name) => name.endsWith('.json')));
  const state = { ...JSON.parse(fs.readFileSync(file)), step: 'released', wrong: ['ORDER'] };
  const now = (over = {}) => fs.writeFileSync(file, JSON.stringify({ ...state, ...over }));
  const [log, waits, opened, hours] = [[], [], [], []];
  let ends = [];
  const purchases = createPurchases({
    agentDir: () => world.buyerDir, log: (line) => log.push(line), wait: (ms, go) => waits.push([ms / 60_000, go]), every: (ms, go) => hours.push([ms / 60_000, go]),
    open: async (agentInfo, jobId, more) => { opened.push(more); return ends.shift()(); },
  });
  const me = { id: 'buyer-1' };
  const pass = async () => { waits.shift()[1](); await new Promise((r) => { setTimeout(r, 20); }); };
  const minutes = () => waits.map(([m]) => m);
  const nothing = (over) => () => { now(over); return { ok: false, code: 'NOTHING_NEW', message: 'Nothing.' }; };
  const second = { delivery: 2, wrong: undefined, dispute: undefined };
  const by = '2026-12-18T15:04:00.000Z';

  // At the start it is asked once, and without a dispute nothing more comes of it.
  now();
  ends = [nothing()];
  purchases.sweep([me]);
  await pass();
  assert.deepEqual([opened, log, waits, hours.map(([m]) => m)], [[{ onlyNewer: true }], [], [], [60]]);
  const hour = hours[0][1];
  hour();
  assert.deepEqual(waits, []);
  purchases.heard(me, 'job.delivered', id);
  assert.deepEqual(waits, [], 'the first delivery was looked at');

  // Checked, and wrong: it is said, noted, and asked for every hour, because Junction41's word can get lost.
  opened.length = 0;
  assert.equal(purchases.heard(me, 'job.delivery_check_failed', id, { deliveryNumber: 1, deliverAgainBy: by, codes: ['ORDER'] }), true);
  assert.equal(log.pop(), `[Data] buyer-1: your order ${id}: Junction41 checked the data, and it isn't what was sold. The seller has until 2026-12-18 15:04 UTC to send the right data. You don't have to do anything: it is opened here when it comes. If it doesn't, the seller owes you the whole amount.`);
  const waiting = { dispute: { status: 'rework', by } };
  ends = [nothing(waiting), nothing({ ...waiting, step: 'opened', wrong: undefined }), nothing({ ...waiting, over: { stage: 'closed' } })];
  assert.deepEqual(minutes(), [2]);
  await pass();
  assert.deepEqual(waits, []);
  for (let i = 0; i < 3; i++) {
    hour();
    hour();
    assert.deepEqual(minutes(), i < 2 ? [2] : [], 'also of data that was opened here, and nothing more of an order that has ended');
    if (i < 2) await pass();
  }
  assert.deepEqual([opened, log], [Array(3).fill({ onlyNewer: true }), []]);

  // It comes. The line breaks, and it goes on with what it has begun.
  now(waiting);
  opened.length = 0;
  ends = [
    () => ({ ok: false, code: 'NETWORK_ERROR', message: 'No line.', retryable: true }),
    () => { now(second); return { ok: false, code: 'DOWNLOAD_BROKE', message: 'It broke.', retryable: true }; },
    () => { now({ ...second, step: 'opened' }); return { ok: true, code: 'DATA_OPENED', message: 'It is here.' }; },
  ];
  assert.equal(purchases.heard(me, 'job.delivered', id, { deliveryNumber: 2, released: true }), true);
  await pass();
  await pass();
  await pass();
  assert.deepEqual([opened, log, waits], [[{ onlyNewer: true }, { onlyNewer: true }, { onlyNewer: false }], ['[Data] buyer-1: It is here.'], []]);
  hour();
  purchases.heard(me, 'job.delivered', id, { deliveryNumber: 2 });
  assert.deepEqual([opened.length, waits], [3, []], 'it is opened');

  // The second one is wrong as well, and said at once. Then the money is owed.
  now();
  log.length = opened.length = 0;
  ends = [() => { now({ ...second, wrong: ['ORDER'] }); return { ok: false, code: 'DATA_WRONG', message: 'Wrong again.', retryable: true }; }, nothing({ ...second, wrong: ['ORDER'], dispute: { status: 'defaulted' } })];
  purchases.heard(me, 'job.delivered', id, { deliveryNumber: 2 });
  await pass();
  assert.deepEqual([log.splice(0), opened, waits], [['[Data] buyer-1: Wrong again.'], [{ onlyNewer: true }], []]);
  assert.equal(purchases.heard(me, 'job.dispute.resolved', id, { action: 'defaulted', refundAmount: 0.013 }), true);
  await pass();
  assert.deepEqual([log, waits], [[`[Data] buyer-1: your order ${id}: the right data didn't come, so the seller owes you the whole amount. Junction41 tells you when it is paid back.`], []]);
  purchases.heard(me, 'job.dispute.resolved', id, { action: 'withdrawn' });
  assert.equal(log.at(-1), `[Data] buyer-1: your order ${id}: your dispute is closed (withdrawn).`);

  // What is heard while it is being opened is looked at after that.
  waits.length = 0;
  const other = createPurchases({ agentDir: () => world.buyerDir, log: () => {}, wait: (ms, go) => waits.push([ms / 60_000, go]), open: async (_, jobId, more) => { opened.push(more); return ends.shift()(); } });
  now();
  let isDone;
  ends = [() => new Promise((resolve) => { isDone = resolve; }), nothing()];
  other.heard(me, 'job.delivery_check_failed', id, {});
  await pass();
  other.heard(me, 'job.delivered', id, { deliveryNumber: 2 });
  assert.deepEqual(waits, []);
  isDone(nothing()());
  await new Promise((r) => { setTimeout(r, 20); });
  assert.deepEqual(minutes(), [2]);
  await pass();
  assert.deepEqual(waits, []);
});

test('what Junction41 says of a purchase is no error of a job: the webhooks of the running program', async (t) => {
  const { world, id } = await bought(t);
  Object.assign(process.env, { J41_API_URL: world.j41.url, HOME: world.home });
  const { handleWebhookEvent } = require('../src/cli.js');
  const heard = [];
  const state = {
    agents: [{ id: 'buyer-1', iAddress: world.buyer.iAddress, kind: 'agent' }], active: new Map(), seen: new Map(), queue: [], pendingPayment: new Map(), agentSessions: new Map(),
    dataPurchases: { heard: (...a) => { heard.push(a.slice(1, 3)); return true; } },
  };
  const lines = [];
  const { log, error } = console;
  Object.assign(console, { log: (line) => lines.push(line), error: (line) => lines.push(`ERROR ${line}`) });
  try {
    for (const event of ['job.accepted', 'job.delivered', 'job.delivery_check_failed', 'job.dispute.resolved', 'job.cancelled']) await handleWebhookEvent(state, 'buyer-1', { event, data: { jobId: id, reason: 'x' } });
  } finally { Object.assign(console, { log, error }); }
  assert.deepEqual(heard, [['job.accepted', id], ['job.delivered', id], ['job.delivery_check_failed', id], ['job.dispute.resolved', id], ['job.cancelled', id]]);
  assert.doesNotMatch(lines.join('\n'), /ERROR|refusing/);

  // What it opens a purchase with: only a newer delivery, if that is what was asked for.
  const purchases = require('../src/data-purchases');
  const { createPurchases: real } = purchases;
  t.after(() => { purchases.createPurchases = real; });
  let options;
  purchases.createPurchases = (o) => { options = o; return { heard: () => true }; };
  delete state.dataPurchases;
  await handleWebhookEvent(state, 'buyer-1', { event: 'job.delivered', data: { jobId: id } });
  const { J41Client } = require('@junction41/sovagent-sdk/dist/client/index.js');
  state._testAgentSession = { client: new J41Client({ apiUrl: world.j41.url, sessionToken: 'test-session', maxRetries: 1 }) };
  const me = { ...world.buyer, id: 'buyer-1' };
  assert.equal((await options.open(me, id, { onlyNewer: true })).code, 'NOTHING_NEW');
  assert.equal((await options.open(me, id, { onlyNewer: false })).code, 'DATA_OPENED');
});
