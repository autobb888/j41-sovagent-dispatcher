'use strict';
/**
 * Part 3 of SovData sales, Task 7a: the seller's program answers a hire by itself (src/dataset-sale-seller.js and its
 * worker thread). Real files, real keys, the real Verus library and real HTTP; Junction41 and the Verus node are stand-ins
 * (helpers/sale-world.js). The same with a program that is killed: dataset-sale-kill.test.js.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const threads = require('node:worker_threads');
const { checkContent, saleTerms } = require('@junction41/sovagent-sdk/sovdata');

const { Worker } = threads;
/** Set by a test: the disk that the seller's threads write to (helpers/small-disk-worker.js). */
let smallDisk = null;
threads.Worker = class extends Worker {
  constructor(file, options) {
    if (smallDisk) super(path.join(__dirname, 'helpers', 'small-disk-worker.js'), { ...options, workerData: { ...options.workerData, disk: smallDisk } });
    else super(file, options);
  }
};

const { createSaleSeller, readHire, jobHashOf, WAITING } = require('../src/dataset-sale-seller');
const { salesOf, reviewSales } = require('../src/dataset-sale-files');
const { createScanGate, createPickCache, createOrchardDoor, createCountCache } = require('../src/dataset-door');
const { runQuestion } = require('../src/dataset-question');
const { questionKey } = require('../src/dataset-question-count');
const { readEdition, recordsOnSale } = require('../src/dataset-editions');
const { isSealedSale } = require('../src/job-payment');
const { hashes } = require('../src/sovdata-hashes');
const { SKILL, folderWith, needsOf, skillSeller } = require('./helpers/skills');
const { createWorld, publish, hire, again, askAgain, sentAgain, release, hireText, jobHash, openSale, rowsTo, newIdentity, newBuyer, sha256, DATA_LISTING, FIELDS } = require('./helpers/sale-world');
const HIRES = require('./fixtures/sale-hire-vectors.json');

const RED = { buy: 'rows', where: [{ field: 'color', op: 'eq', value: 'red' }] };
const ALL = { buy: 'rows', where: [] };
const WHOLE = { buy: 'whole' };
/** What makes the first of rowsTo's rows a red one, and where to write it. The file is as long as before. */
const GREEN_TO_RED = ['"red"  ', rowsTo(1).indexOf('"green"')];
const DAY = Date.parse('2026-12-16T12:00:00.000Z');
const HOUR = 3600 * 1000;

async function setUp(t, datasets = [{ id: 'apples', content: rowsTo(10), price: '0.001', wholePrice: '1' }]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sale-'));
  const world = await createWorld(root);
  t.after(async () => {
    await world.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await publish(world.agentDir, datasets);
  return world;
}

/**
 * The seller's program, with a clock of its own (`hour`) and waits that last until `goOn`. `events` and `lines` are what
 * it said, `naps` how long it wanted to wait.
 */
function sellerOf(world, over = {}) {
  const s = { events: [], lines: [], naps: [], hour: null };
  const wakes = [];
  const seller = createSaleSeller({
    ...world.options(),
    bus: { emitEvent: (event, data) => s.events.push([event, data]) },
    log: (line) => s.lines.push(line),
    now: () => new Date(s.hour === null ? Date.now() : DAY + s.hour * HOUR),
    sleep: (ms) => new Promise((resolve) => { s.naps.push(ms); wakes.push(resolve); }),
    ...over,
  });
  /** Wakes every sale that waits, and returns when nothing is being done any more. */
  const goOn = async () => {
    for (const wake of wakes.splice(0)) wake();
    await new Promise(setImmediate);
    await seller.idle();
  };
  const answer = async (...jobs) => {
    for (const job of jobs) seller.offer(world.agent, structuredClone(job.view));
    await seller.idle();
  };
  return Object.assign(s, seller, { goOn, answer });
}

const fileOf = (world, job) => path.join(world.agentDir, 'datasets', 'sales', `${job.view.id}.json`);
const folderOf = (world, job) => path.join(world.agentDir, 'datasets', 'sales', job.view.id);
const savedStep = (world, job) => JSON.parse(fs.readFileSync(fileOf(world, job), 'utf8'));
const outcome = ({ view: { sale } }) => (sale.stage === 'declined' ? sale.declineReason : sale.stage);
const editionFile = (world, name, id = 'apples', number = 1) => path.join(world.agentDir, 'datasets', 'editions', id, String(number), name);
/** The requests for this job, without its id. */
const asked = (world, job) => world.j41.hits.filter((h) => h.includes(job.view.id)).map((h) => h.replace(` ${job.view.id}`, ''));
/** The opened data passes the buyer's check, against the catalog's record. */
async function delivered(job) {
  assert.equal(outcome(job), 'sealed');
  const { content, proof, manifest } = await openSale(job);
  const verdict = checkContent({ terms: job.expected.terms, record: job.record, manifest, content, proof }, hashes);
  assert.deepEqual([verdict.ok, verdict.failures], [true, []]);
  return Buffer.from(content);
}

// ── the sale ────────────────────────────────────────────────────────────────

test('a hire is answered with exactly the rows that were bought, sealed for the buyer, and then the buyer can pay', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  const seller = sellerOf(world);
  await seller.answer(job);
  const { id } = job.view;
  const lines = rowsTo(10).split('\n').filter((l) => l.includes('"red"'));
  assert.equal((await delivered(job)).toString(), lines.map((l) => `${l}\n`).join(''));
  assert.deepEqual(asked(world, job), ['part 1', 'part 2', 'seal']);
  assert.deepEqual(seller.events, [['job.accepted', { jobId: id, agentId: 'agent-1' }]]);
  assert.deepEqual(seller.lines, [`[Sale] ${id}: the data is stored and signed for, and the buyer can pay now.`]);
  // The file stays, for nobody else to read. The parts and the lock are gone.
  assert.deepEqual(fs.readdirSync(path.dirname(fileOf(world, job))).sort(), [`${id}.json`, job.view.jobHash].sort());
  assert.equal(fs.statSync(fileOf(world, job)).mode & 0o777, 0o600);
  assert.equal(fs.readlinkSync(path.join(path.dirname(fileOf(world, job)), job.view.jobHash)), `${id}.json`);
  const { step, dataset, edition, at } = savedStep(world, job);
  assert.deepEqual([step, dataset, edition], ['posted', 'apples', 1]);
  assert.deepEqual(salesOf(world.agentDir).map((s) => [s.jobId, s.step, s.dataset, s.edition, s.at]), [[id, 'posted', 'apples', 1, at]]);
  // It is done: offered again, nothing happens.
  await seller.answer(job);
  await sellerOf(world).answer(job);
  assert.equal(world.j41.seals.length, 1);
  assert.equal(asked(world, job).length, 3);
});

test('before anything is sent, the disk has it, for the owner only', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  const seen = [];
  world.j41.before = async (what, id, no) => {
    if (!id || !['part', 'seal'].includes(what)) return;
    const { step, manifest } = savedStep(world, job);
    const parts = fs.readdirSync(folderOf(world, job));
    seen.push([what, no, step, parts]);
    if (no) assert.equal(sha256(fs.readFileSync(path.join(folderOf(world, job), no))), manifest.parts[no - 1].sha256);
    assert.deepEqual(parts.map((p) => fs.statSync(path.join(folderOf(world, job), p)).mode & 0o777), [0o600, 0o600]);
    assert.equal(fs.statSync(folderOf(world, job)).mode & 0o777, 0o700);
  };
  await sellerOf(world).answer(job);
  assert.deepEqual(seen, [['part', '1', 'sealed', ['1', '2']], ['part', '2', 'sealed', ['1', '2']], ['seal', undefined, 'uploaded', ['1', '2']]]);
});

test('every kind of sale opens and passes the buyer\'s check: sorted rows, the whole dataset, a file', async (t) => {
  const bytes = crypto.randomBytes(70_000);
  const world = await setUp(t, [
    { id: 'apples', content: rowsTo(300), price: '0.001', wholePrice: '1' },
    { id: 'book', kind: 'file', content: bytes, wholePrice: '2.5', currency: 'VRSC' },
  ]);
  const sorted = { buy: 'rows', where: [{ field: 'n', op: 'gte', value: 40 }], sort: { field: 'n', dir: 'desc' }, limit: 7 };
  const jobs = [
    await hire(world, { question: sorted, form: 'signdata' }),
    await hire(world, { question: WHOLE, signed: { to: 'Shop.AgentPlatform.VRSCTEST@', description: 'Red | green, "both"|DataFilter:' + 'ab'.repeat(32) + '|', deadline: 'soon|Ts:1' } }),
    await hire(world, { dataset: 'book', question: WHOLE, currency: 'VRSC', signed: { to: 'shop.agentplatform@', payment: 'split' } }),
  ];
  await sellerOf(world).answer(...jobs);
  const [seven, all, book] = [await delivered(jobs[0]), await delivered(jobs[1]), await delivered(jobs[2])];
  assert.deepEqual(seven.toString().trimEnd().split('\n').map((l) => JSON.parse(l).n), [299, 298, 297, 296, 295, 294, 293]);
  assert.equal(all.toString(), rowsTo(300));
  assert.ok(book.equals(bytes));
  assert.deepEqual(jobs.map((j) => j.manifest.parts.map((p) => p.kind)), [['content', 'proof'], ['content'], ['content']]);
});

test('20,000 rows of 60,000 in another order, with their salts and proofs', async (t) => {
  const world = await setUp(t, [{ id: 'apples', content: rowsTo(60_000), price: '0.001' }]);
  const job = await hire(world, { question: { ...ALL, sort: { field: 'n', dir: 'desc' }, limit: 20_000 } });
  await sellerOf(world).answer(job);
  const content = await delivered(job);
  assert.equal(content.toString().split('\n').length, 20_001);
});

test('rows of an edition without a root: their numbers, and the whole copy is compared', async (t) => {
  // Only an edition of more than 2,000,000 rows has none.
  const world = await setUp(t, [{ id: 'apples', content: `${'{"n":1}\n'.repeat(2_000_000)}{"n":2}\n`, price: '0.001', fields: [FIELDS[0]], rowsWithoutRoot: 2_000_001 }]);
  const question = { buy: 'rows', where: [{ field: 'n', op: 'eq', value: 2 }] };
  const job = await hire(world, { question });
  assert.equal(job.record.edition.rowsRoot, undefined);
  const seller = sellerOf(world);
  await seller.answer(job);
  assert.equal((await delivered(job)).toString(), '{"n":2}\n');
  // Another row is damaged: the one that was bought can't be shown to be of the edition any more.
  const fd = fs.openSync(editionFile(world, 'rows.jsonl'), 'r+');
  fs.writeSync(fd, '7', 5);
  fs.closeSync(fd);
  const next = await hire(world, { question });
  await seller.answer(next);
  assert.deepEqual([outcome(next), seller.events.at(-1)], ['hired', ['job.seal_waiting', { jobId: next.view.id, agentId: 'agent-1', why: 'DATASET_COPY_DAMAGED' }]]);
  assert.equal(world.j41.puts.filter((p) => p.id === next.view.id).length, 0);
});

// ── what is declined ────────────────────────────────────────────────────────

/** Offers a hire that has one thing wrong. Returns why it was declined, and checks that nothing was sealed for it. */
async function declined(world, o, over) {
  const job = await hire(world, o);
  const seller = sellerOf(world, over);
  await seller.answer(job);
  if (waitingFor(seller, job)[0] === 'BUYER_SIGNATURE') {
    world.identities.height += 4;
    await seller.goOn();
  }
  if (job.view.sale.stage === 'declined') {
    assert.deepEqual(asked(world, job).filter((a) => a !== 'job'), ['decline']);
    assert.deepEqual(seller.events.at(-1), ['job.declined', { jobId: job.view.id, agentId: 'agent-1', reason: outcome(job) }]);
    assert.deepEqual([savedStep(world, job).step, fs.existsSync(folderOf(world, job))], ['declined', false]);
  }
  return [outcome(job), job.view.sale.declineNote, seller];
}

test('the signature must be the buyer\'s own, over this very text, in the form that is said', async (t) => {
  const world = await setUp(t);
  const stranger = newIdentity('stranger');
  world.identities.add(stranger);
  const cases = {
    'another identity\'s key': { signer: stranger },
    'another identity\'s data signature': { form: 'signdata', signer: stranger },
    'a text that was changed after': { change: (v) => { v.sale.hire.text = v.sale.hire.text.replace('SovGuard:no', 'SovGuard:yes'); } },
    'the other form': { change: (v) => { v.sale.hire.form = 'signdata'; } },
    'an unknown form': { change: (v) => { v.sale.hire.form = 'signlater'; } },
    'nothing that can be read': { change: (v) => { v.sale.hire.signature = { a: 1 }; } },
  };
  for (const [name, o] of Object.entries(cases)) assert.deepEqual((await declined(world, o))[0], 'signature_invalid', name);
  // The identity is asked from the Verus node that this computer asks, and one that was revoked signs nothing.
  world.identities.add(world.buyer, { flags: 0x8000 });
  assert.equal((await declined(world, {}))[0], 'signature_invalid');
  world.identities.add(world.buyer);
  assert.equal((await declined(world, {}))[0], 'sealed');
});

test('keys that the buyer changed just before: the signature is looked at for 4 more blocks before it is refused', async (t) => {
  const world = await setUp(t);
  const { buyer, identities } = world;
  const before = { iAddress: buyer.iAddress, address: newIdentity('before').address };
  for (const [name, old] of Object.entries({ 'other keys': [before], 'revoked, and recovered since': [buyer, { flags: 0x8000 }] })) {
    for (const isNew of [true, false]) {
      identities.add(...old);
      const job = await hire(world, { question: RED });
      const seller = sellerOf(world);
      await seller.answer(job);
      assert.deepEqual([outcome(job), waitingFor(seller, job), seller.naps], ['hired', ['BUYER_SIGNATURE'], [60_000]], name);
      identities.height += 3;
      await seller.goOn();
      assert.equal(outcome(job), 'hired', name);
      identities.height += 1;
      if (isNew) identities.add(buyer);
      await seller.goOn();
      assert.equal(outcome(job), isNew ? 'sealed' : 'signature_invalid', name);
    }
  }
});

test('whatever Junction41 changes in a signed order, nothing is sealed', async (t) => {
  const world = await setUp(t, [{ id: 'apples', content: rowsTo(10), price: '0.001', wholePrice: '1' }, { id: 'pears', content: rowsTo(10), price: '0.001' }]);
  const other = 'ab'.repeat(43);
  /** Junction41 gives other terms, with their own right hash, and says the same beside them. */
  const otherTerms = (more) => ({ question: { ...RED, limit: 5 }, change: (v) => {
    const { hash, canonical } = saleTerms({ ...JSON.parse(v.datasetTerms.canonical), ...more }, { datasetId: more.dataset || 'apples', kind: 'rows', fields: FIELDS }, hashes);
    assert.ok(hash);
    Object.assign(v.datasetTerms, { canonical, hash });
    for (const k of ['sealTo', 'price', 'edition', 'editionSha256', 'sale']) if (more[k]) v.sale[k] = more[k];
  } });
  const cases = {
    'the address': otherTerms({ sealTo: other }),
    'the price': otherTerms({ price: '0.0001' }),
    'the limit': otherTerms({ limit: 6 }),
    'the question': otherTerms({ where: [] }),
    'the edition': otherTerms({ edition: 2 }),
    'the sha256 of the edition': otherTerms({ editionSha256: 'cd'.repeat(32) }),
    'the dataset': otherTerms({ dataset: 'pears' }),
    'the number of the sale': otherTerms({ sale: 77 }),
    'the address, only beside the terms': { change: (v) => { v.sale.sealTo = other; } },
    'the edition, only beside the terms': { change: (v) => { v.sale.edition = 2; } },
    'the sha256, only beside the terms': { change: (v) => { v.sale.editionSha256 = 'cd'.repeat(32); } },
    'the price, only beside the terms': { change: (v) => { v.sale.price = '0.0001'; } },
    'what is bought, only beside the terms': { change: (v) => { v.sale.buy = 'whole'; } },
    'the number of the sale, only beside the terms': { change: (v) => { v.sale.sale = 77; } },
    'the amount': { change: (v) => { v.amount = 0.009; } },
    'the currency': { change: (v) => { v.currency = 'Bridge.vETH'; } },
    'a hash that can\'t be one': { change: (v) => { v.jobHash = `${v.jobHash}|Delivery:${v.jobHash}`; } },
    'terms that are no JSON': { change: (v) => { v.datasetTerms.canonical += ' '; } },
    'the hash of another job': { change: (v) => { v.jobHash = 'ab'.repeat(16); } },
    'the buyer': { change: (v) => { v.jobHash = jobHash(world.agent.iAddress, world.agent.iAddress, { amount: 0.01, ts: 1, termsHash: v.datasetTerms.hash }); } },
  };
  for (const [name, o] of Object.entries(cases)) assert.equal((await declined(world, o))[0], 'terms_invalid', name);
});

test('the job\'s hash is calculated from the signed text, as Junction41 does it', () => {
  const { buyer, seller, termsHash, vectors } = HIRES;
  assert.equal(vectors.length, 23);
  for (const { name, amount, text, jobHash: hash } of vectors) {
    const read = readHire(text);
    assert.equal(read && read.termsHash, termsHash, name);
    assert.equal(Number(read.amount), amount, name);
    assert.equal(jobHashOf(buyer, seller, read), hash, name);
  }
  // And the hires in these tests are made the same way.
  const free = { to: 'shop.agentplatform@', description: 'a\nb', amount: 0.5, ts: 7, termsHash };
  assert.equal(jobHashOf(buyer, seller, readHire(hireText(free))), jobHash(buyer, seller, free));
});

test('what the buyer signed once is one sale, whatever number Junction41 gives it', async (t) => {
  const world = await setUp(t);
  const jobs = [await hire(world, { question: RED }), await hire(world, { question: RED })];
  // Both at the same moment, and then after a restart.
  const twin = again(world, jobs[0]);
  const late = jobs.map((job) => again(world, job));
  const seller = sellerOf(world);
  await seller.answer(jobs[0], twin, jobs[1]);
  assert.deepEqual([outcome(jobs[1]), ...[jobs[0], twin].map(outcome).sort()], ['sealed', 'sealed', 'terms_invalid']);
  await sellerOf(world).answer(...late);
  assert.deepEqual(late.map(outcome), ['terms_invalid', 'terms_invalid']);
});

test('what the text must say: this seller, this amount, and one hash where the hash stands', async (t) => {
  const world = await setUp(t);
  const falseHash = 'ab'.repeat(32);
  const second = hireText({ to: 'x', amount: 0.01, termsHash: falseHash }).replace(/^.*?(\|Amt:.*\|Deadline:).*$/, '$1');
  const cases = {
    'another hash': { signed: { termsHash: falseHash } },
    'no hash': { signed: { termsHash: null } },
    'another seller': { signed: { to: world.buyer.iAddress } },
    'another seller\'s name': { signed: { to: 'shop2.agentplatform@' } },
    'a name under another': { signed: { to: 'shop@' } },
    'another amount': { signed: { amount: 0.02 } },
    'another currency': { signed: { currency: 'Bridge.vETH' } },
    'a second set of facts in the description': { signed: { description: `x${second}None` } },
    'a second set of facts in the deadline': { signed: { deadline: `x${second}None` } },
    'an ordinary hire with a set of facts in its description': { signed: { description: second, termsHash: null } },
    'another text': { signed: { to: 'a|b' } },
  };
  for (const [name, o] of Object.entries(cases)) assert.equal((await declined(world, o))[0], 'terms_invalid', name);
  // The last one, if its own hash were the true one, would still not be an order for a dataset.
  const job = await hire(world);
  const { hash } = job.view.datasetTerms;
  const trap = hireText({ to: world.agent.iAddress, amount: 5, description: second.replace(falseHash, hash) });
  assert.equal(readHire(trap), null);
  assert.equal(readHire(hireText({ to: 'x', amount: 5 })), null);
  assert.equal(readHire(hireText({ to: 'x', amount: 5, termsHash: 'ab'.repeat(33) })), null);
  assert.deepEqual(readHire(job.view.sale.hire.text), {
    to: world.agent.iAddress, description: 'SovData', amount: '0.0100', currency: 'VRSCTEST', termsHash: hash, timestamp: /\|Ts:(\d+)\|/.exec(job.view.sale.hire.text)[1],
    fee: '0.0005', feeCurrency: 'VRSCTEST', payment: 'prepay', sovGuard: 'no', retain: 'none', train: 'no', thirdParty: 'no', deletionProof: 'yes', deadline: 'None', agreesTo: 'pay upfront before work begins',
  });
  // However Junction41 writes the fee, a false set of facts before the true one is seen.
  for (const fee of [0, 1e21, 1.5e300, Infinity]) {
    assert.equal(readHire(hireText({ to: 'x', amount: 1, fee, termsHash: hash })).termsHash, hash, fee);
    assert.equal(readHire(hireText({ to: 'x', amount: 1, fee, termsHash: hash, description: `x${second}None` })), null, fee);
  }
  // Even if it were written in a way that nobody knows yet: behind the facts there is the deadline, and then the end.
  const unknown = hireText({ to: 'x', amount: 1, termsHash: hash, description: `x${second}None` }).replace('|Fee:0.0500 VRSCTEST|', '|Fee:five VRSCTEST|');
  assert.notEqual(unknown, hireText({ to: 'x', amount: 1, termsHash: hash, description: `x${second}None` }));
  assert.equal(readHire(unknown), null);
  // A hash alone isn't a set of facts: the true one is found, wherever the false one is.
  const free = { description: `a|DataFilter:${falseHash}|b`, deadline: `c|DataFilter:${falseHash}|d` };
  assert.equal(readHire(hireText({ to: 'x', amount: 1, termsHash: hash, ...free })).termsHash, hash);
  for (const text of [null, 7, '', 'x'.repeat(10_001), `${job.view.sale.hire.text} `, ` ${job.view.sale.hire.text}`, job.view.sale.hire.text.replace('|Ts:', '|Ts:x')]) assert.equal(readHire(text), null);
  assert.equal(readHire(hireText({ to: 'x', amount: 1, termsHash: hash, description: 'y'.repeat(10_000) })), null);
});

test('a whole order for data is answered as one of the form of before, on a computer or a phone, and its notes go with it', async (t) => {
  const world = await setUp(t);
  for (const form of ['signmessage', 'signdata']) {
    const job = await hire(world, { question: RED, isWhole: true, form });
    assert.match(job.view.jobHash, /^[0-9a-f]{64}$/);
    const seller = sellerOf(world);
    await seller.answer(job);
    await delivered(job);
    assert.equal(fs.readlinkSync(path.join(path.dirname(fileOf(world, job)), job.view.jobHash)), `${job.view.id}.json`);
  }
});

test('a whole order that doesn\'t fit the job, the terms or the price of the data is declined', async (t) => {
  const world = await setUp(t);
  const cases = {
    'another seller': { signed: { to: world.buyer.iAddress } },
    'another buyer': { signed: { from: world.agent.iAddress } },
    'other words': { change: (v) => { v.description = 'Something else'; } },
    'another price': { signed: { amount: 0.02 } },
    'a price a satoshi lower': { signed: { amount: 0.00999999 } },
    'and shown so': { signed: { amount: 0.00999999 }, change: (v) => { v.amount = 0.00999999; } },
    'another fee': { signed: { fee: '0' } },
    'other terms': { signed: { termsHash: 'ab'.repeat(32) } },
    'no terms': { signed: { termsHash: null } },
    'another currency': { change: (v) => { v.currency = 'Bridge.vETH'; } },
    'another number': { change: (v) => { v.jobHash = 'ab'.repeat(32); } },
    'an address that isn\'t the seller\'s': { signed: { payTo: world.buyer.address } },
    'SovGuard that the listing doesn\'t ask for': { signed: { sovguardToSeller: 'j41' } },
  };
  for (const [name, o] of Object.entries(cases)) assert.equal((await declined(world, { isWhole: true, ...o }))[0], 'terms_invalid', name);
  assert.match((await declined(world, { isWhole: true, signed: { listing: { ...DATA_LISTING, price: '0.002' } } }))[1], /changed this listing before your order came/);
});

test('whether a whole order fits the listing waits for a source that doesn\'t answer', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED, isWhole: true });
  const answers = [{ ok: false, code: 'HIRE_LISTING_UNREAD', message: 'x', isLater: true }, null];
  const seller = sellerOf(world, { fitsListing: async () => answers.shift() });
  await seller.answer(job);
  assert.equal(outcome(job), 'hired');
  await seller.goOn();
  await delivered(job);
});

test('where this computer says something else about SovGuard, data isn\'t sold, and the owner reads why', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED, isWhole: true });
  const seller = sellerOf(world, { fitsListing: async () => ({ ok: false, code: 'HIRE_SOVGUARD_DIFFERS', message: 'your listing says yes and config.toml says no' }) });
  await seller.answer(job);
  assert.equal(outcome(job), 'seller_cannot_sell');
  assert.ok(seller.lines.some((l) => /isn't answered with data: your listing says yes and config\.toml says no\./.test(l)), seller.lines.join('\n'));
});

test('an order that the buyer signed and this seller can\'t fill', async (t) => {
  const world = await setUp(t, [{ id: 'apples', content: rowsTo(10), price: '0.001', wholePrice: '1' }]);
  assert.equal((await declined(world, { terms: { edition: 2 } }))[0], 'edition_gone');
  assert.deepEqual((await declined(world, { terms: { editionSha256: 'cd'.repeat(32) } })).slice(0, 2), ['terms_invalid', null]);
  const [reason, note] = await declined(world, { terms: { price: '0.0009' } });
  assert.equal(reason, 'terms_invalid');
  assert.match(note, /^The seller changed the price of this dataset before your order came\..{1,120}$/);
  // The right number, of another coin: Junction41 asks for that one too.
  assert.equal((await declined(world, { currency: 'Bridge.vETH' }))[0], 'terms_invalid');
  // Signed in another spelling than the one that their hash is of everywhere else.
  assert.equal((await declined(world, { spell: (canonical) => JSON.stringify(JSON.parse(canonical), null, 1) }))[0], 'terms_invalid');
  for (const nonsense of ['{', 'null', '7']) assert.equal((await declined(world, { spell: () => nonsense }))[0], 'terms_invalid', nonsense);
  // Both say nine rows, and ten fit. Or the bytes are others, or Junction41 counted others than the buyer signed.
  assert.equal((await declined(world, { terms: { rows: 9 }, change: (v) => { v.sale.rows = 9; } }))[0], 'count_differs');
  assert.equal((await declined(world, { change: (v) => { v.sale.bytes -= 1; } }))[0], 'count_differs');
  assert.equal((await declined(world, { change: (v) => { v.sale.rows = 9; } }))[0], 'count_differs');
  assert.equal((await declined(world, { terms: { rows: 9 } }))[0], 'count_differs');
  assert.equal((await declined(world, { question: WHOLE, change: (v) => { v.sale.rows = 9; } }))[0], 'count_differs');
  // Nothing can be sealed to this address, whoever signed it.
  assert.equal((await declined(world, { terms: { sealTo: 'ff'.repeat(43) } }))[0], 'address_unusable');
  // Retired: what was on sale until now still can be hired. Never sold by the row: no price for a row.
  fs.rmSync(path.dirname(editionFile(world, 'x')), { recursive: true });
  assert.equal((await declined(world, {}).catch((e) => e.message.includes('null') && 'no copy to hire from')), 'no copy to hire from');
});

test('nothing of the edition is here: declined. Something is, but damaged: the seller can repair it, unless it is an old one', async (t) => {
  const world = await setUp(t);
  const first = await hire(world, { question: RED });
  const gone = path.dirname(editionFile(world, 'x'));
  fs.renameSync(gone, `${gone}-kept`);
  const seller = sellerOf(world);
  await seller.answer(first);
  // A repair moves the folder away for a moment: it is looked for once more.
  assert.deepEqual([outcome(first), waitingFor(seller, first)], ['hired', ['DATASET_COPY_DAMAGED']]);
  await seller.goOn();
  assert.equal(outcome(first), 'edition_gone');
  fs.renameSync(`${gone}-kept`, gone);

  const file = editionFile(world, 'rows.jsonl');
  const whole = fs.readFileSync(file);
  const damage = { 'too short': () => fs.truncateSync(file, 20), 'a row that is none': () => patch('x', 0), 'a row more': () => patch(...GREEN_TO_RED), 'another number': () => patch('7', 5) };
  function patch(text, at) {
    const fd = fs.openSync(file, 'r+');
    fs.writeSync(fd, text, at);
    fs.closeSync(fd);
  }
  const waiting = [];
  for (const [name, spoil] of Object.entries(damage)) {
    const job = await hire(world, { question: name === 'another number' ? WHOLE : RED });
    const itsSeller = sellerOf(world);
    spoil();
    await itsSeller.answer(job);
    assert.deepEqual([outcome(job), savedStep(world, job).waiting.why], ['hired', 'DATASET_COPY_DAMAGED'], name);
    fs.writeFileSync(file, whole);
    waiting.push({ name, spoil, job, goOn: itsSeller.goOn });
  }
  // The next edition is published. Nothing makes a copy of the old one any more.
  await publish(world.agentDir, [{ id: 'apples', edition: 2, content: rowsTo(11), price: '0.001' }]);
  for (const { name, spoil, job, goOn } of waiting) {
    spoil();
    await goOn();
    assert.equal(outcome(job), 'edition_gone', name);
    fs.writeFileSync(file, whole);
  }
});

test('a repair of the last edition, looked at in the moment when the old folder is gone and the new one isn\'t there', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  const file = editionFile(world, 'rows.jsonl');
  const whole = fs.readFileSync(file);
  fs.truncateSync(file, 20);
  const seller = sellerOf(world);
  await seller.answer(job);
  for (let repairs = 0; repairs < 2; repairs++) {
    fs.renameSync(path.dirname(file), `${path.dirname(file)}-old`);
    await seller.goOn();
    assert.equal(outcome(job), 'hired');
    fs.renameSync(`${path.dirname(file)}-old`, path.dirname(file));
    if (repairs === 0) await seller.goOn();
  }
  fs.writeFileSync(file, whole);
  await seller.goOn();
  await delivered(job);
});

/** The next `times` that this file is read, the program has too many files open. */
function tooManyFiles(t, file, times = 1) {
  const { readFileSync } = fs;
  let left = times;
  const mock = t.mock.method(fs, 'readFileSync', (f, ...more) => {
    if (f !== file || left-- <= 0) return readFileSync(f, ...more);
    if (left === 0) mock.mock.restore();
    throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE', syscall: 'open' });
  });
}

test('what can\'t be read for a moment is neither gone nor wrong: every order is delivered when it can be read', async (t) => {
  const closed = (file, mode = 0o700) => () => { fs.chmodSync(file, 0); return () => fs.chmodSync(file, mode); };
  const earlier = { next: { edition: 2, content: rowsTo(11), price: '0.001' } };
  const cases = {
    'the folder of all editions': { ail: (w) => closed(path.join(w.agentDir, 'datasets', 'editions'))() },
    'the folder of this dataset\'s editions': { ail: (w) => closed(path.join(w.agentDir, 'datasets', 'editions', 'apples'))() },
    'an earlier edition\'s folder': { ...earlier, ail: (w) => closed(path.dirname(editionFile(w, 'x')))() },
    'an earlier edition\'s meta.json, once': { ...earlier, ail: (w) => { tooManyFiles(t, editionFile(w, 'meta.json')); return () => {}; } },
    'an earlier edition\'s rows': { ...earlier, ail: (w) => closed(editionFile(w, 'rows.jsonl'), 0o600)() },
    'the catalog, once': { ail: (w) => { tooManyFiles(t, path.join(w.agentDir, 'datasets', 'catalog.json')); return () => {}; } },
    'the sale\'s own folder': { ail: (w) => { fs.mkdirSync(path.join(w.agentDir, 'datasets', 'sales')); return closed(path.join(w.agentDir, 'datasets', 'sales'))(); } },
  };
  for (const [name, { next, ail }] of Object.entries(cases)) {
    const world = await setUp(t);
    const record = recordsOnSale(world.agentDir, 'apples')[0];
    if (next) await publish(world.agentDir, [{ id: 'apples', ...next }]);
    const job = await hire(world, { record, question: RED });
    const mend = ail(world);
    const seller = sellerOf(world);
    await seller.answer(job);
    mend();
    assert.deepEqual([outcome(job), waitingFor(seller, job)], ['hired', ['DISK_ERROR']], name);
    assert.match(seller.lines.join('\n'), /\((?:EACCES|EMFILE), datasets\/[^)]+\)/, name);
    await seller.goOn();
    await delivered(job);
  }
});

const numbersOf = (world) => path.join(world.agentDir, 'datasets', 'editions.json');
/** What can be wrong with editions.json, each with the code that is said of it. Each returns what mends it. */
const BAD_NUMBERS = {
  EACCES: (world) => { fs.chmodSync(numbersOf(world), 0); return () => fs.chmodSync(numbersOf(world), 0o600); },
  EISDIR: (world) => {
    fs.renameSync(numbersOf(world), `${numbersOf(world)}-kept`);
    fs.mkdirSync(numbersOf(world));
    return () => { fs.rmdirSync(numbersOf(world)); fs.renameSync(`${numbersOf(world)}-kept`, numbersOf(world)); };
  },
  NOT_JSON: (world) => { const text = fs.readFileSync(numbersOf(world)); fs.truncateSync(numbersOf(world), 20); return () => fs.writeFileSync(numbersOf(world), text); },
};

test('editions.json is bad: an order of what is on sale doesn\'t need it, and one at an earlier price waits for it by name', async (t) => {
  for (const [code, spoil] of Object.entries(BAD_NUMBERS)) {
    for (const next of [{ price: '0.002' }, { edition: 2, content: rowsTo(11), price: '0.001' }]) {
      const world = await setUp(t);
      const record = recordsOnSale(world.agentDir, 'apples')[0];
      await publish(world.agentDir, [{ id: 'apples', ...next }]);
      const [earlier, current] = [await hire(world, { record, question: RED }), await hire(world, { question: RED })];
      const mend = spoil(world);
      const seller = sellerOf(world);
      const { readFileSync } = fs;
      const read = [];
      const mock = t.mock.method(fs, 'readFileSync', (file, ...more) => { read.push(file); return readFileSync(file, ...more); });
      await seller.answer(current);
      mock.mock.restore();
      assert.equal(read.includes(numbersOf(world)), false, code);
      assert.deepEqual([outcome(current), seller.events.length], ['sealed', 1], code);
      await seller.answer(earlier);
      assert.deepEqual([outcome(earlier), waitingFor(seller, earlier)], ['hired', ['DATASET_EDITIONS_UNREADABLE']], code);
      const said = seller.lines.at(-1);
      assert.ok(said.includes('datasets/editions.json, ') && said.includes(`can't be read (${code})`), said);
      assert.match(said, /j41-dispatcher datasets publish agent-1 --yes/);
      mend();
      await seller.goOn();
      await delivered(earlier);
    }
  }
});

test('a damaged copy while editions.json is bad: of the edition on sale it is repaired, of an earlier one nobody can say', async (t) => {
  const world = await setUp(t);
  const jobs = [await hire(world, { question: RED })];
  const seller = sellerOf(world);
  world.chain.down = true;
  await seller.answer(jobs[0]);
  await publish(world.agentDir, [{ id: 'apples', edition: 2, content: rowsTo(11), price: '0.001' }]);
  jobs.push(await hire(world, { question: RED }));
  await seller.answer(jobs[1]);
  world.chain.down = false;
  for (const edition of [1, 2]) fs.truncateSync(editionFile(world, 'rows.jsonl', 'apples', edition), 20);
  const mend = BAD_NUMBERS.EACCES(world);
  await seller.goOn();
  assert.deepEqual(jobs.map((job) => [outcome(job), waitingFor(seller, job).at(-1)]), [['hired', 'DATASET_EDITIONS_UNREADABLE'], ['hired', 'DATASET_COPY_DAMAGED']]);
  mend();
  await seller.goOn();
  assert.deepEqual(jobs.map(outcome), ['edition_gone', 'hired']);
});

test('an order of what was on sale when it came, with editions.json bad: what comes after that changes nothing', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  BAD_NUMBERS.EACCES(world);
  world.chain.down = true;
  const seller = sellerOf(world);
  await seller.answer(job);
  // The price is changed, and the new editions.json knows nothing of the one before.
  fs.rmSync(numbersOf(world));
  fs.rmSync(path.join(world.agentDir, 'datasets', 'catalog.json'));
  await publish(world.agentDir, [{ id: 'apples', price: '0.002' }]);
  world.chain.down = false;
  await seller.goOn();
  await delivered(job);
});

test('too large: what can\'t be sorted, and more than 100 MB', async (t) => {
  const world = await setUp(t);
  const fails = (code) => ({ scanGate: { acquire: async () => { throw Object.assign(new Error('x'), { code }); } } });
  assert.equal((await declined(world, {}, fails('DATASET_SORT_TOO_LARGE')))[0], 'too_large');
  assert.equal((await declined(world, {}, fails('DATASET_SALE_TOO_LARGE')))[0], 'count_differs');
  // What was found for a price, by a copy that was damaged then, is no reason: the rows are counted again.
  const found = { rows: 10, bytes: 104_857_601, picks: [] };
  for (const pickCache of [{ get: () => found }, { get: () => ({ ...found, rows: 9, bytes: 5 }) }]) assert.equal((await declined(world, {}, { pickCache }))[0], 'sealed');
  // Even if Junction41 says the same.
  assert.equal((await declined(world, { change: (v) => { v.sale.bytes = found.bytes; } }, { pickCache: { get: () => found } }))[0], 'count_differs');
});

test('who can\'t sell at all says so: on mainnet, and without a chain source', async (t) => {
  const world = await setUp(t);
  const [reason, , seller] = await declined(world, {}, { network: 'verus' });
  assert.deepEqual([reason, seller.lines.length], ['seller_cannot_sell', 1]);
  assert.equal((await declined(world, {}, { network: undefined }))[0], 'seller_cannot_sell');
  assert.equal((await declined(world, {}, { keyChecker: () => null }))[0], 'seller_cannot_sell');
});

test('what is no hire for this seller is left alone', async (t) => {
  const world = await setUp(t);
  const job = await hire(world);
  const seller = sellerOf(world);
  const offered = (over) => seller.offer(world.agent, { ...structuredClone(job.view), ...over });
  offered({ sale: null });
  offered({ sale: undefined });
  offered({ sellerVerusId: world.buyer.iAddress });
  offered({ id: `../${job.view.id}` });
  offered({ id: undefined });
  for (const stage of ['sealed', 'declined', 'closed', 'unanswered']) {
    offered({ sale: { ...job.view.sale, stage } });
    await seller.idle();
  }
  assert.deepEqual([seller.events, seller.lines, world.j41.hits, salesOf(world.agentDir)], [[], [], [], []]);
  assert.deepEqual([isSealedSale(job.view), isSealedSale({ datasetTerms: {} }), isSealedSale(null), isSealedSale({ sale: 'x' })], [true, false, false, false]);
});

// ── the earlier price ───────────────────────────────────────────────────────

test('a hire at the price of before counts for 24 hours, at the same edition and at an earlier one', async (t) => {
  for (const next of [{ price: '0.002' }, { price: '0.002', edition: 2, content: rowsTo(11) }, { price: '0.001', currency: 'VRSC', edition: 1, wholePrice: '3' }, { price: '0.001', status: 'retired' }]) {
    const world = await setUp(t);
    const record = recordsOnSale(world.agentDir, 'apples')[0];
    await publish(world.agentDir, [{ id: 'apples', ...next }], () => new Date(DAY));
    const jobs = [await hire(world, { record, question: RED }), await hire(world, { record, question: WHOLE })];
    const hiredAt = async (created) => {
      const change = (view) => { view.timestamps.created = created; };
      return [await hire(world, { record, question: RED, change }), await hire(world, { record, question: WHOLE, change })];
    };
    const late = await hiredAt(new Date(DAY + 24 * HOUR).toISOString());
    const longAgo = await hiredAt('1970-01-01T00:00:00.000Z'); // that can't be: Junction41 ends an order after 24 hours
    const seller = sellerOf(world);
    seller.hour = 23;
    world.j41.now = () => DAY + seller.hour * HOUR;
    await seller.answer(...jobs);
    assert.deepEqual(jobs.map(outcome), ['sealed', 'sealed'], JSON.stringify(next));
    seller.hour = 25;
    await seller.answer(...late);
    const isGone = next.edition === 2 || next.status === 'retired';
    const isSame = next.currency === 'VRSC'; // the coin's name on the other chain, and the same price for a row
    seller.hour = 49;
    await seller.answer(...longAgo);
    for (const jobs of [late, longAgo]) assert.deepEqual(jobs.map(outcome), isGone ? ['edition_gone', 'edition_gone'] : [isSame ? 'sealed' : 'terms_invalid', 'terms_invalid'], JSON.stringify(next));
  }
});

test('the buyer takes the order back while it waits: it is over now, and not with the next try', async (t) => {
  for (const when of ['it waits', 'it was just tried']) {
    const world = await setUp(t);
    const job = await hire(world, { question: RED });
    const seller = sellerOf(world, when === 'it waits' ? {} : { bus: { emitEvent: () => cancel() } });
    const cancel = () => { job.view.status = 'cancelled'; job.view.sale.stage = 'closed'; seller.lookAgain(job.view.id); };
    world.chain.down = true;
    await seller.answer(job);
    if (when === 'it waits') {
      assert.equal(seller.waiting().length, 1);
      cancel();
    }
    // The sale is closed once the thread that wrote its end is gone, which takes seconds on a busy computer.
    for (let i = 0; i < 3000 && seller.isOpen(job.view.id); i += 1) await new Promise((resolve) => { setTimeout(resolve, 10); });
    assert.deepEqual([seller.isOpen(job.view.id), seller.waiting(), savedStep(world, job).step], [false, [], 'over'], when);
    assert.equal(seller.naps.length, 1, when);
  }
  // One that isn't open is nothing to wake.
  const world = await setUp(t);
  const seller = sellerOf(world);
  seller.lookAgain('x');
  // Woken for nothing, it goes on waiting, and the next time longer.
  const job = await hire(world, { question: RED });
  world.chain.down = true;
  await seller.answer(job);
  seller.lookAgain(job.view.id);
  await new Promise(setImmediate);
  await seller.idle();
  assert.deepEqual([seller.waiting().length, seller.naps.length, seller.naps[1] > seller.naps[0]], [1, 2, true]);
});

test('what counts is when the hire came, not how long it had to wait then', async (t) => {
  const world = await setUp(t);
  const record = recordsOnSale(world.agentDir, 'apples')[0];
  await publish(world.agentDir, [{ id: 'apples', edition: 2, content: rowsTo(11), price: '0.002' }], () => new Date(DAY));
  const job = await hire(world, { record, question: RED });
  const seller = sellerOf(world);
  world.j41.now = () => DAY + seller.hour * HOUR;
  world.chain.down = true;
  seller.hour = 23;
  await seller.answer(job);
  // What it is for is in the file from the beginning: so a publish knows which edition is still needed.
  const [{ step, dataset, edition }] = salesOf(world.agentDir);
  assert.deepEqual([outcome(job), step, dataset, edition], ['hired', 'offered', 'apples', 1]);
  world.chain.down = false;
  seller.hour = 25;
  await seller.goOn();
  assert.equal(outcome(job), 'sealed');
});

test('an order at the earlier price that waits longer than that price is remembered', async (t) => {
  for (const restart of [false, true]) {
    const world = await setUp(t);
    const record = recordsOnSale(world.agentDir, 'apples')[0];
    const job = await hire(world, { record, question: RED });
    await publish(world.agentDir, [{ id: 'apples', price: '0.002' }], () => new Date(DAY));
    let seller = sellerOf(world);
    world.j41.now = () => DAY + seller.hour * HOUR;
    world.chain.down = true;
    seller.hour = 2;
    await seller.answer(job);
    // The next price: the one before the last is forgotten now.
    await publish(world.agentDir, [{ id: 'apples', price: '0.003' }], () => new Date(DAY + 25 * HOUR));
    assert.equal(recordsOnSale(world.agentDir, 'apples', { now: () => new Date(DAY + 25 * HOUR) }).length, 2);
    world.chain.down = false;
    if (restart) {
      seller = sellerOf(world);
      seller.hour = 25.5;
      seller.resume();
      await seller.idle();
    } else {
      seller.hour = 25.5;
      await seller.goOn();
    }
    await delivered(job);
    assert.equal(savedStep(world, job).records, undefined, 'only what it was ordered from stays');
    assert.equal(savedStep(world, job).record.pricing.amount, '0.001');
  }
});

test('whatever a sale waits for first, its first note has what could be ordered when it came', async (t) => {
  const halves = { amount: (view) => { delete view.amount; }, 'sale.stage': (view) => { delete view.sale.stage; }, nothing: () => {} };
  for (const [missing, halve] of Object.entries(halves)) {
    const world = await setUp(t);
    const record = recordsOnSale(world.agentDir, 'apples')[0];
    const job = await hire(world, { record, question: RED });
    await publish(world.agentDir, [{ id: 'apples', price: '0.002' }], () => new Date(DAY));
    const seller = sellerOf(world);
    world.j41.now = () => DAY + seller.hour * HOUR;
    // First it waits for the half that is missing, then for an answer about the buyer's identity: the same `why` twice.
    world.j41.before = async (what) => (what === 'history' ? { status: 503, code: 'RPC_UNAVAILABLE' } : undefined);
    seller.hour = 23;
    const half = structuredClone(job.view);
    halve(half);
    seller.offer(world.agent, half);
    await seller.idle();
    assert.deepEqual(savedStep(world, job).records.map((r) => r.pricing.amount), ['0.002', '0.001'], missing);
    await seller.goOn();
    await publish(world.agentDir, [{ id: 'apples', price: '0.003' }], () => new Date(DAY + 25 * HOUR));
    world.j41.before = async () => {};
    seller.hour = 25.5;
    await seller.goOn();
    await delivered(job);
  }
});

test('what could be ordered when the hire came isn\'t lost if it couldn\'t be known, or written down, the first time', async (t) => {
  const troubles = {
    // The catalog can't be read when the hire comes.
    'not known': (w) => { tooManyFiles(t, path.join(w.agentDir, 'datasets', 'catalog.json')); return () => {}; },
    // No file can be written beside this name.
    'not written': (w, job) => { const next = `${fileOf(w, job)}.tmp`; fs.mkdirSync(next, { recursive: true }); return () => fs.rmdirSync(next); },
  };
  // And then the sale's own file can't be read once.
  troubles['not written, not read'] = (w, job) => { const mend = troubles['not written'](w, job); return () => { mend(); tooManyFiles(t, fileOf(w, job)); }; };
  for (const [what, ail] of Object.entries(troubles)) {
    const world = await setUp(t);
    const record = recordsOnSale(world.agentDir, 'apples')[0];
    const job = await hire(world, { record, question: RED });
    await publish(world.agentDir, [{ id: 'apples', price: '0.002' }], () => new Date(DAY));
    const seller = sellerOf(world);
    world.j41.now = () => DAY + seller.hour * HOUR;
    seller.hour = 23;
    const mend = ail(world, job);
    delete job.view.sale.stage; // the same half of an answer each time: the sale waits for the other half
    await seller.answer(job);
    assert.equal(fs.existsSync(fileOf(world, job)), what === 'not known', what);
    if (what !== 'not known') await publish(world.agentDir, [{ id: 'apples', price: '0.003' }], () => new Date(DAY + 25 * HOUR));
    mend();
    await seller.goOn();
    if (what === 'not written, not read') await seller.goOn();
    assert.deepEqual(new Set(waitingFor(seller, job)), new Set(what === 'not written, not read' ? ['JUNCTION41_UNAVAILABLE', 'SALE_FILE_UNREADABLE'] : ['JUNCTION41_UNAVAILABLE']), what);
    assert.deepEqual(savedStep(world, job).records.map((r) => r.pricing.amount), ['0.002', '0.001'], what);
    job.view.sale.stage = 'hired';
    seller.hour = 25.5;
    await seller.goOn();
    await delivered(job);
  }
});

// ── what waits ──────────────────────────────────────────────────────────────

const PEARS = { id: 'pears', content: rowsTo(10), price: '0.001', wholePrice: '1' };
const withPears = (t) => setUp(t, [{ id: 'apples', content: rowsTo(10), price: '0.001', wholePrice: '1' }, PEARS]);
const waitingFor = (seller, job) => seller.events.filter(([event, { jobId }]) => event === 'job.seal_waiting' && jobId === job.view.id).map(([, { why }]) => why);

/**
 * `ail` breaks something, and returns what mends it. The sale of apples waits for it, says why once, and goes on when it
 * is mended. The other sale is done meanwhile.
 */
async function waitsFor(t, why, ail, { question = RED, other = { dataset: 'pears' }, options = () => ({}), lines = 1 } = {}) {
  const world = await withPears(t);
  const job = await hire(world, { question });
  const otherJob = other && await hire(world, typeof other === 'function' ? other(world) : other);
  const seller = sellerOf(world, options(world));
  const mend = await ail(world, job, seller);
  await seller.answer(...[job, otherJob].filter(Boolean));
  assert.deepEqual([outcome(job), waitingFor(seller, job)], ['hired', [why]]);
  assert.equal(savedStep(world, job).waiting.why, why);
  const said = seller.lines.filter((l) => l.startsWith(`[Sale] ${job.view.id} waits: `));
  assert.equal(said.length, 1);
  const meanwhile = savedStep(world, job).step === 'uploaded' ? 'The buyer can pay as soon as Junction41 has taken your signature for the data' : 'The buyer hasn\'t been asked to pay';
  assert.ok(said[0].endsWith(`. ${meanwhile}. It is tried again every few minutes, until Junction41 ends the sale after 24 hours.`), said[0]);
  if (otherJob) assert.equal(outcome(otherJob), 'sealed', 'the other sale isn\'t held up');
  // It still waits, and doesn't say so again.
  await seller.goOn();
  assert.deepEqual([outcome(job), waitingFor(seller, job).length], ['hired', 1]);
  await mend();
  await seller.goOn();
  await delivered(job);
  assert.deepEqual([savedStep(world, job).waiting, seller.events.at(-1)[0]], [undefined, 'job.accepted']);
  return { world, job, seller, said: said[0] };
}

test('the chain source doesn\'t answer, or says something else than Junction41: the signature isn\'t judged', async (t) => {
  const { said } = await waitsFor(t, 'CHAIN_SOURCE', (world) => { world.chain.down = true; return () => { world.chain.down = false; }; }, { other: null });
  assert.match(said, /can't be checked on the chain yet \(chainvue_unreachable\)\. If this lasts, see what is wrong: j41-dispatcher doctor\./);
  await waitsFor(t, 'CHAIN_SOURCE', (world) => {
    world.chain.lie = (identity) => (identity.identityaddress === world.buyer.iAddress ? { ...identity, primaryaddresses: [newIdentity('thief').address] } : identity);
    return () => { world.chain.lie = (identity) => identity; };
  }, { other: (world) => { const buyer = newBuyer('second'); world.identities.add(buyer); return { buyer }; } });
});

test('the scan gate is busy, and the sale doesn\'t stand in it', async (t) => {
  const gate = createScanGate({ max: 1, queue: 0 });
  let release;
  await waitsFor(t, 'DATASET_BUSY', async () => { release = await gate.acquire(); return release; }, { other: null, options: () => ({ scanGate: gate }) });
});

test('the copy is damaged: the sale waits until it is published again', async (t) => {
  const again = (world, name) => {
    const file = editionFile(world, name);
    const whole = fs.readFileSync(file);
    return () => fs.writeFileSync(file, whole);
  };
  // Too short, a row that is none, a row more that fits, another number in the whole of it, and the tree.
  const { said } = await waitsFor(t, 'DATASET_COPY_DAMAGED', (world) => { const mend = again(world, 'rows.jsonl'); fs.truncateSync(editionFile(world, 'rows.jsonl'), 30); return mend; });
  assert.match(said, /Repair it: j41-dispatcher datasets publish agent-1 --yes/);
  const spoil = (name, at, text) => (world) => {
    const mend = again(world, name);
    const fd = fs.openSync(editionFile(world, name), 'r+');
    fs.writeSync(fd, text, at);
    fs.closeSync(fd);
    return mend;
  };
  await waitsFor(t, 'DATASET_COPY_DAMAGED', spoil('rows.jsonl', 0, 'x'));
  await waitsFor(t, 'DATASET_COPY_DAMAGED', spoil('rows.jsonl', GREEN_TO_RED[1], GREEN_TO_RED[0]));
  await waitsFor(t, 'DATASET_COPY_DAMAGED', spoil('rows.jsonl', 5, '7'), { question: WHOLE });
  const { said: proof } = await waitsFor(t, 'SALE_SELF_CHECK_FAILED', spoil('tree.bin', 0, 'xyz'));
  assert.match(proof, /\(ROW_PROOF\), so nothing was sent/);
});

test('the key for the rows\' salts is missing, damaged or can\'t be read; a whole dataset needs none', async (t) => {
  const keyFile = (world) => path.join(world.agentDir, 'datasets', 'row-salt.key');
  const other = { dataset: 'pears', question: WHOLE };
  await waitsFor(t, 'DATASET_ROW_KEY_MISSING', (w) => { fs.renameSync(keyFile(w), `${keyFile(w)}.1`); return () => fs.renameSync(`${keyFile(w)}.1`, keyFile(w)); }, { other });
  await waitsFor(t, 'DATASET_ROW_KEY_DAMAGED', (w) => { const key = fs.readFileSync(keyFile(w)); fs.truncateSync(keyFile(w), 31); return () => fs.writeFileSync(keyFile(w), key); }, { other });
  await waitsFor(t, 'DATASET_ROW_KEY_UNREADABLE', (w) => { fs.chmodSync(keyFile(w), 0); return () => fs.chmodSync(keyFile(w), 0o600); }, { other });
  await waitsFor(t, 'SALE_SELF_CHECK_FAILED', (w) => { const key = fs.readFileSync(keyFile(w)); fs.writeFileSync(keyFile(w), crypto.randomBytes(32)); return () => fs.writeFileSync(keyFile(w), key); }, { other });
});

test('a catalog that nobody can read, a file that can\'t be read, and one that can\'t be written', async (t) => {
  await waitsFor(t, 'CATALOG_UNREADABLE', (w) => {
    const file = path.join(w.agentDir, 'datasets', 'catalog.json');
    const bytes = fs.readFileSync(file);
    fs.writeFileSync(file, '{');
    return () => fs.writeFileSync(file, bytes);
  }, { other: null });
  // A file that the thread may not read. It is said which one.
  const { said } = await waitsFor(t, 'DISK_ERROR', (w) => { fs.chmodSync(editionFile(w, 'tree.bin'), 0); return () => fs.chmodSync(editionFile(w, 'tree.bin'), 0o600); });
  assert.ok(said.includes('(EACCES, datasets/editions/apples/1/tree.bin)'), said);
  // A bad sector: the error that comes of it names no file.
  const { said: sector } = await waitsFor(t, 'DISK_ERROR', (w) => {
    const { readFileSync } = fs;
    const mock = t.mock.method(fs, 'readFileSync', (file, ...more) => {
      if (String(file).endsWith('catalog.json')) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', syscall: 'read' });
      return readFileSync(file, ...more);
    });
    return () => mock.mock.restore();
  }, { other: null });
  assert.ok(sector.includes('(EIO, datasets/catalog.json)'), sector);
  // Not allowed to write beside the sales' files at all.
  const world = await setUp(t);
  const seller = sellerOf(world);
  await seller.answer(await hire(world));
  const next = await hire(world);
  const sales = path.dirname(fileOf(world, next));
  fs.chmodSync(sales, 0o500);
  await seller.answer(next);
  assert.deepEqual(waitingFor(seller, next), ['DISK_ERROR']);
  assert.match(seller.lines.at(-1), /\(EACCES, datasets\/sales\/[^)]+\)/);
  fs.chmodSync(sales, 0o700);
  await seller.goOn();
  await delivered(next);
});

const MB = 1024 * 1024;
/** A disk with room for `room` bytes more than what the sales have on it. */
function aDiskOf(t, world, room, more) {
  const folder = path.join(world.agentDir, 'datasets', 'sales');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  smallDisk = { folder, size: room, ...more };
  t.after(() => { smallDisk = null; });
  return { on: smallDisk, used: () => fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).reduce((sum, e) => sum + fs.statSync(path.join(e.parentPath, e.name)).size, 0) };
}
/** Pears, and apples of 4 MB. */
const withManyApples = (t) => setUp(t, [PEARS, { id: 'apples', content: rowsTo(2_000).replaceAll('row', 'x'.repeat(2_000)), price: '0.001', wholePrice: '1' }]);

test('a sale that doesn\'t fit on the disk writes nothing, and one that fits is delivered meanwhile', async (t) => {
  for (const question of [WHOLE, ALL]) {
    const world = await withManyApples(t);
    const [job, small] = [await hire(world, { question }), await hire(world, { dataset: 'pears' })];
    const disk = aDiskOf(t, world, 4 * MB);
    const seller = sellerOf(world);
    await seller.answer(job, small);
    assert.deepEqual([outcome(job), waitingFor(seller, job), outcome(small), waitingFor(seller, small)], ['hired', ['DISK_FULL'], 'sealed', []]);
    for (let n = 0; n < 3; n++) await seller.goOn();
    assert.ok(disk.used() < 20_000, `${disk.used()} bytes`);
    disk.on.size = 6 * MB;
    await seller.goOn();
    await delivered(job);
  }
});

test('a disk that says too much, or nothing, about its room: what was written is deleted when it is full', async (t) => {
  const world = await withManyApples(t);
  for (const says of [1e12, 'nothing', 'ENOSYS']) {
    const job = await hire(world, { question: WHOLE });
    const disk = aDiskOf(t, world, 3 * MB, { says });
    const seller = sellerOf(world);
    await seller.answer(job);
    assert.deepEqual([outcome(job), waitingFor(seller, job)], ['hired', ['DISK_FULL']], says);
    assert.deepEqual([fs.readdirSync(folderOf(world, job)), disk.used() < 20_000], [[], true], says);
    disk.on.size = 9 * MB;
    await seller.goOn();
    await delivered(job);
  }
});

test('the disk fills up after the parts were written: without a manifest they are of no use, and go', async (t) => {
  const world = await withManyApples(t);
  const job = await hire(world, { question: WHOLE });
  const disk = aDiskOf(t, world, 9 * MB);
  const seller = sellerOf(world);
  // Others take the room in the moment before the sale's file is written again, and then once more.
  const shrink = (worker) => worker.on('message', ({ answer }) => { if (answer && answer.parts) disk.on.size = disk.used(); });
  process.on('worker', shrink);
  for (const go of [() => seller.answer(job), seller.goOn]) {
    disk.on.size = 9 * MB;
    await go();
    assert.deepEqual([savedStep(world, job).step, waitingFor(seller, job), fs.readdirSync(folderOf(world, job))], ['checked', ['DISK_FULL'], []]);
  }
  process.off('worker', shrink);
  disk.on.size = 9 * MB;
  await seller.goOn();
  await delivered(job);
});

test('the disk fills up while the parts are sent: they are needed, and stay', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  const disk = aDiskOf(t, world, 9 * MB);
  const seller = sellerOf(world);
  world.j41.before = async (what, id, no) => { if (no === '2') disk.on.size = disk.used(); };
  await seller.answer(job);
  assert.deepEqual([savedStep(world, job).step, waitingFor(seller, job), fs.readdirSync(folderOf(world, job))], ['sealed', ['DISK_FULL'], ['1', '2']]);
  assert.deepEqual(fs.readdirSync(path.dirname(fileOf(world, job))).filter((name) => name.endsWith('.tmp')), [], 'and nothing half done');
  disk.on.size = 9 * MB;
  world.j41.before = async () => {};
  await seller.goOn();
  await delivered(job);
  assert.equal(new Set(world.j41.puts.map((p) => `${p.no} ${p.sha256}`)).size, 2);
});

test('the seal is at Junction41 and the disk is full: the parts go, and then there is room to note it', async (t) => {
  const world = await withManyApples(t);
  const jobs = [await hire(world, { question: WHOLE }), await hire(world, { dataset: 'pears' })];
  const disk = aDiskOf(t, world, 9 * MB);
  const seller = sellerOf(world);
  world.j41.before = async (what) => { if (what === 'seal' || what === 'decline') disk.on.size = disk.used(); };
  await seller.answer(jobs[0]);
  assert.deepEqual([savedStep(world, jobs[0]).step, fs.existsSync(folderOf(world, jobs[0])), seller.naps], ['posted', false, []]);
  // Nothing of it can go, and nothing can be written: the line says what is true now.
  disk.on.size = 9 * MB;
  world.j41.before = async (what) => {
    if (what !== 'seal') return;
    disk.on.size = 0;
    for (const part of ['1', '2']) fs.rmSync(path.join(folderOf(world, jobs[1]), part));
  };
  await seller.answer(jobs[1]);
  assert.deepEqual([outcome(jobs[1]), savedStep(world, jobs[1]).step, waitingFor(seller, jobs[1])], ['sealed', 'uploaded', ['DISK_FULL']]);
  assert.match(seller.lines.at(-1), /waits: the disk is full\. Make room on it\. Junction41 has your answer already, and only this program's own note of it is missing\. It is tried again every few minutes\.$/);
  // After a restart it is still found, though it has no parts any more.
  disk.on.size = 9 * MB;
  const restarted = sellerOf(world);
  restarted.resume();
  await restarted.idle();
  assert.deepEqual([savedStep(world, jobs[1]).step, fs.existsSync(folderOf(world, jobs[1])), world.j41.seals.length], ['posted', false, 2]);
});

test('half an answer from Junction41 is none: the sale waits for the other half', async (t) => {
  const world = await setUp(t);
  const seller = sellerOf(world);
  const halves = [];
  for (const name of ['amount', 'currency', 'jobHash', 'buyerVerusId', 'datasetTerms', 'datasetTerms.canonical', 'datasetTerms.datasetId', 'sale.price', 'sale.rows', 'sale.bytes', 'sale.sealTo',
    'sale.edition', 'sale.editionSha256', 'sale.buy', 'sale.sale', 'sale.hire', 'sale.hire.text', 'sale.hire.signature', 'sale.hire.form', 'sale.stage', 'timestamps', 'timestamps.created']) {
    const job = await hire(world, { question: RED });
    const keys = name.split('.');
    const last = keys.pop();
    const holder = keys.reduce((o, key) => o[key], job.view);
    halves.push({ name, job, holder, last, value: holder[last] });
    holder[last] = null;
  }
  // And a word for how far the sale is that this program doesn't know.
  for (const word of ['mended', 'constructor']) {
    const job = await hire(world, { question: RED });
    halves.push({ name: 'sale.stage', job, holder: job.view.sale, last: 'stage', value: 'hired' });
    job.view.sale.stage = word;
  }
  await seller.answer(...halves.map(({ job }) => job));
  for (const { name, job, holder, last, value } of halves) {
    assert.deepEqual([waitingFor(seller, job), savedStep(world, job).step], [['JUNCTION41_UNAVAILABLE'], 'offered'], name);
    assert.ok(seller.lines.find((l) => l.startsWith(`[Sale] ${job.view.id} waits: `)).includes(`its answer has no ${name}`), name);
    holder[last] = value;
  }
  await seller.goOn();
  for (const { job } of halves) await delivered(job);
});

test('Junction41 doesn\'t answer, has no room, or asks for patience', async (t) => {
  const answers = (what, answer) => (world, job) => {
    world.j41.before = async (asks, id) => (asks === what && (!id || id === job.view.id || id === world.buyer.iAddress) ? answer : undefined);
    return () => { world.j41.before = async () => {}; };
  };
  for (const [what, answer, why, ms] of [
    ['info', 'drop', 'JUNCTION41_UNAVAILABLE', 2000],
    ['part', 'drop', 'JUNCTION41_UNAVAILABLE', 2000],
    ['part', { status: 503, code: 'STORAGE_FULL', retryAfter: 300 }, 'STORAGE_FULL', 300_000],
    ['part', { status: 429, code: 'TOO_MANY_TRANSFERS', retryAfter: 1e9 }, 'JUNCTION41_UNAVAILABLE', 900_000],
    ['part', { status: 400, code: 'PART_TOO_LARGE' }, 'JUNCTION41_REFUSES', 2000],
    ['seal', 'drop', 'JUNCTION41_UNAVAILABLE', 2000],
    ['seal', { status: 500, code: 'INTERNAL_ERROR' }, 'JUNCTION41_UNAVAILABLE', 2000],
    ['seal', { status: 503, code: 'VERIFICATION_UNAVAILABLE', retryAfter: 2 }, 'JUNCTION41_UNAVAILABLE', 2000],
    ['seal', { status: 429, code: 'RATE_LIMITED', retryAfter: 60 }, 'JUNCTION41_UNAVAILABLE', 60_000],
    ['seal', { status: 200, data: { id: 'x' } }, 'JUNCTION41_UNAVAILABLE', 2000],
    ['seal', { status: 400, code: 'INVALID_TIMESTAMP' }, 'INVALID_TIMESTAMP', 2000],
    ['seal', { status: 401, code: 'INVALID_SIGNATURE' }, 'JUNCTION41_REFUSES', 2000],
    ['seal', { status: 400, code: 'MANIFEST_ROWS' }, 'JUNCTION41_REFUSES', 2000],
    ['seal', { status: 400, code: '\u001b[31m rows' }, 'JUNCTION41_REFUSES', 2000],
  ]) {
    const { seller, said } = await waitsFor(t, why, answers(what, answer), { other: what === 'info' ? null : { dataset: 'pears' } });
    assert.deepEqual(seller.naps[0], ms, JSON.stringify(answer));
    assert.doesNotMatch(said, /of Junction41|\u001b/);
  }
});

test('what a sale waits for now is in its file, also when only the detail is another', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  const seller = sellerOf(world);
  for (const code of ['RPC_UNAVAILABLE', 'RATE_LIMITED']) {
    world.j41.before = async (what) => (what === 'history' ? { status: 503, code } : undefined);
    if (code === 'RPC_UNAVAILABLE') await seller.answer(job); else await seller.goOn();
    const { why, detail } = savedStep(world, job).waiting;
    assert.deepEqual([why, detail], ['JUNCTION41_UNAVAILABLE', code]);
  }
});

test('each wait is longer than the one before, up to 5 minutes, and is spoken of every hour', async (t) => {
  const world = await setUp(t);
  const job = await hire(world);
  world.chain.down = true;
  const seller = sellerOf(world);
  seller.hour = 0;
  await seller.answer(job);
  assert.equal(fs.statSync(folderOf(world, job)).mode & 0o777, 0o700);
  for (let n = 0; n < 9; n++) await seller.goOn();
  assert.deepEqual(seller.naps, [2, 4, 8, 16, 32, 64, 128, 256, 300, 300].map((s) => s * 1000));
  assert.equal(waitingFor(seller, job).length, 1);
  seller.hour = 0.99;
  await seller.goOn();
  assert.equal(waitingFor(seller, job).length, 1);
  seller.hour = 1;
  await seller.goOn();
  await seller.goOn();
  assert.equal(waitingFor(seller, job).length, 2);
  // Another reason is said at once. And when a step is done, the waits begin small again.
  world.chain.down = false;
  world.j41.before = async (what) => (what === 'part' ? 'drop' : undefined);
  await seller.goOn();
  assert.deepEqual(waitingFor(seller, job).slice(2), ['JUNCTION41_UNAVAILABLE']);
  assert.equal(seller.naps.at(-1), 2000);
  assert.equal(seller.lines.length, 3);
});

test('room at Junction41 that comes free in time is waited for, and else the buyer hears no at once', async (t) => {
  const allowance = (more) => ({ status: 409, code: 'STORAGE_ALLOWANCE', usedBytes: 5e8, allowedBytes: 5.2e8, neededBytes: 1e8, ...more });
  const created = Date.now() - HOUR;
  const afterHire = (ms) => new Date(created + ms).toISOString();
  const { said } = await waitsFor(t, 'STORAGE_ALLOWANCE', (world, job) => {
    job.view.timestamps.created = afterHire(0);
    const all = [{}, { nextFreeAt: null }, { nextFreeAt: 'soon' }, { nextFreeAt: afterHire(24 * HOUR - 1000) }];
    world.j41.before = async (what, id) => (what === 'part' && id === job.view.id ? allowance(all.pop() || {}) : undefined);
    return () => { world.j41.before = async () => {}; };
  });
  assert.match(said, /all the room that you have at Junction41/);
  for (const more of [{ nextFreeAt: afterHire(24 * HOUR) }, { neededBytes: 6e8, nextFreeAt: null }]) {
    const world = await setUp(t);
    const job = await hire(world, { change: (v) => { v.timestamps.created = afterHire(0); } });
    world.j41.before = async (what) => (what === 'part' ? allowance(more) : undefined);
    await sellerOf(world).answer(job);
    assert.equal(outcome(job), 'too_large');
  }
});

// ── parts and seal at Junction41 ────────────────────────────────────────────

test('what an earlier sealing left at Junction41 is cleared once, and all the parts come again', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  job.parts.set(2, { sha256: 'ab'.repeat(32), bytes: Buffer.from('old') });
  await sellerOf(world).answer(job);
  assert.deepEqual(asked(world, job), ['part 1', 'part 2', 'clear', 'part 1', 'part 2', 'seal']);
  await delivered(job);
  // It stays in the way: no circle.
  const next = await hire(world, { question: RED });
  const seller = sellerOf(world);
  world.j41.before = async (what, id, no) => (no === '2' ? { status: 409, code: 'PART_EXISTS' } : undefined);
  await seller.answer(next);
  assert.deepEqual([asked(world, next), waitingFor(seller, next)], [['part 1', 'part 2', 'clear', 'part 1', 'part 2'], ['PARTS_LOST']]);
});

test('parts that Junction41 lost or has wrong are sent again, and then it is signed again', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  let seals = 0;
  world.j41.before = async (what) => {
    if (what !== 'seal') return;
    seals += 1;
    if (seals === 1) job.parts.delete(2);
  };
  await sellerOf(world).answer(job);
  assert.deepEqual(asked(world, job), ['part 1', 'part 2', 'seal', 'part 2', 'seal']);
  await delivered(job);

  const differs = await hire(world, { question: RED });
  seals = 0;
  world.j41.before = async (what) => {
    if (what !== 'seal') return;
    seals += 1;
    if (seals === 1) differs.parts.set(1, { sha256: 'ab'.repeat(32), bytes: Buffer.from('old') });
  };
  await sellerOf(world).answer(differs);
  assert.deepEqual(asked(world, differs), ['part 1', 'part 2', 'seal', 'clear', 'part 1', 'part 2', 'seal']);
  await delivered(differs);

  // One that stays missing is sent again after a minute, and not in a circle. Junction41 may name nonsense.
  const lost = await hire(world, { question: RED });
  const seller = sellerOf(world);
  const named = [[2, 9, 'x'], [7], {}, [1]];
  world.j41.before = async (what) => (what === 'seal' && named.length > 0 ? { status: 409, code: 'PARTS_MISSING', parts: named.shift() } : undefined);
  await seller.answer(lost);
  assert.deepEqual([asked(world, lost), seller.naps], [['part 1', 'part 2', 'seal', 'part 2', 'seal'], [60_000]]);
  await seller.goOn();
  assert.deepEqual(asked(world, lost).slice(5), ['job', 'seal', 'part 1', 'part 2', 'seal']);
  await seller.goOn();
  await delivered(lost);

  // Our time was wrong when it was signed, and is right now.
  const late = await hire(world, { question: RED });
  const wrong = [{ status: 400, code: 'INVALID_TIMESTAMP' }];
  world.j41.before = async (what) => (what === 'seal' ? wrong.pop() : undefined);
  await sellerOf(world).answer(late);
  assert.deepEqual(asked(world, late), ['part 1', 'part 2', 'seal', 'seal']);
  await delivered(late);
});

test('a part that is damaged on our disk: sealed anew, at once and then with long pauses', async (t) => {
  const world = await setUp(t);
  const seller = sellerOf(world);
  const ways = {
    'too short': (file) => fs.truncateSync(file, 100),
    'another byte': (file) => { const bytes = fs.readFileSync(file); bytes[50] ^= 1; fs.writeFileSync(file, bytes); },
    gone: (file) => fs.rmSync(file),
  };
  for (const [name, spoil] of Object.entries(ways)) {
    const first = await hire(world, { question: RED });
    const second = path.join(folderOf(world, first), '2');
    const manifests = [];
    world.j41.before = async (what, id, no) => {
      if (no !== '1') return;
      manifests.push(savedStep(world, first).manifest.parts[0].sha256);
      if (manifests.length === 1) spoil(second);
    };
    await seller.answer(first);
    assert.deepEqual(asked(world, first), ['part 1', 'part 1', 'clear', 'part 1', 'part 2', 'seal'], name);
    assert.equal(new Set(manifests).size, 2, name);
    await delivered(first);
  }

  // One that can't be read may be good: it isn't sealed anew.
  const closed = await hire(world, { question: RED });
  const second = path.join(folderOf(world, closed), '2');
  world.j41.before = async (what, id, no) => { if (no === '1') fs.chmodSync(second, 0); };
  await seller.answer(closed);
  assert.deepEqual([waitingFor(seller, closed), asked(world, closed)], [['DISK_ERROR'], ['part 1']]);
  world.j41.before = async () => {};
  fs.chmodSync(second, 0o600);
  await seller.goOn();
  assert.deepEqual(asked(world, closed).slice(1), ['job', 'part 1', 'part 2', 'seal']);
  await delivered(closed);

  const always = await hire(world, { question: RED });
  world.j41.before = async (what, id, no) => { if (no === '1') ways['too short'](path.join(folderOf(world, always), '2')); };
  const naps = seller.naps.length;
  await seller.answer(always);
  // It is sealed again every time, with the longest pause in between, and the damaged parts don't stay.
  for (let n = 1; n < 4; n++) {
    assert.deepEqual([outcome(always), waitingFor(seller, always), savedStep(world, always).step, fs.readdirSync(folderOf(world, always))], ['hired', ['SALE_PART_DAMAGED'], 'checked', []]);
    assert.deepEqual(seller.naps.slice(naps), Array(n).fill(300_000));
    await seller.goOn();
  }
  world.j41.before = async () => {};
  await seller.goOn();
  await delivered(always);

  // Junction41 says so: the same.
  for (const code of ['PART_HASH', 'PART_UNSAFE']) {
    const third = await hire(world, { question: RED });
    let left = 1;
    world.j41.before = async (what) => (what === 'part' && left-- > 0 ? { status: 400, code } : undefined);
    await seller.answer(third);
    await delivered(third);
    const fourth = await hire(world, { question: RED });
    world.j41.before = async (what) => (what === 'part' ? { status: 400, code } : undefined);
    await seller.answer(fourth);
    assert.deepEqual(waitingFor(seller, fourth), ['SALE_PART_DAMAGED']);
  }
});

test('an answer that was lost is asked for, and a sale that ended meanwhile is over', async (t) => {
  const world = await setUp(t);
  const seller = sellerOf(world);
  const lose = (lost, then = () => {}) => {
    world.j41.after = async (what, id) => {
      if (what !== lost) return undefined;
      world.j41.after = async () => {};
      then(world.j41.jobs.get(id));
      return 'drop';
    };
  };
  // The seal stood already, in each of its three stages.
  for (const stage of ['sealed', 'released', 'expired']) {
    const job = await hire(world, { question: RED });
    lose('seal', (j) => { j.view.sale.stage = stage; });
    await seller.answer(job);
    assert.equal(savedStep(world, job).step, 'uploaded');
    await seller.goOn();
    assert.deepEqual([asked(world, job).slice(-2), savedStep(world, job).step], [['seal', 'job'], 'posted']);
  }
  assert.equal(world.j41.seals.length, 3);
  assert.doesNotMatch(seller.lines.join(), /another program/);
  // The decline too. It is sent once more only if Junction41 hasn't got it.
  const no = await hire(world, { terms: { price: '1' } });
  lose('decline');
  await seller.answer(no);
  await seller.goOn();
  assert.deepEqual([asked(world, no), savedStep(world, no).step, seller.events.at(-1)], [['decline', 'job'], 'declined', ['job.declined', { jobId: no.view.id, agentId: 'agent-1', reason: 'terms_invalid' }]]);

  // Cancelled before a part, before the seal, before the decline. Whatever the answer to that is, the job says how it ended.
  for (const [at, code, o] of [['part', 'SALE_CLOSED'], ['seal', 'SALE_CLOSED'], ['decline', 'SALE_CLOSED', { terms: { price: '1' } }], ['seal', 'NOT_FOUND'], ['part', 'FORBIDDEN']]) {
    const job = await hire(world, { question: RED, ...o });
    world.j41.before = async (what) => {
      if (what !== at) return undefined;
      job.view.sale.stage = { part: 'closed', seal: 'unanswered', decline: 'closed' }[at];
      return { status: code === 'SALE_CLOSED' ? 409 : code === 'NOT_FOUND' ? 404 : 403, code };
    };
    const events = seller.events.length;
    await seller.answer(job);
    assert.equal(asked(world, job).at(-1), 'job');
    assert.deepEqual([savedStep(world, job).step, fs.existsSync(folderOf(world, job)), seller.events.length], ['over', false, events], `${at} ${code}`);
    assert.match(seller.lines.at(-1), /ended before the data was ready/);
  }
  // Cancelled while it waited, and what comes first is no job at all.
  world.j41.before = async (what) => (what === 'part' ? 'drop' : undefined);
  const job = await hire(world, { question: RED });
  await seller.answer(job);
  world.j41.before = async () => ({ status: 200, data: { id: job.view.id } });
  await seller.goOn();
  assert.deepEqual([savedStep(world, job).step, waitingFor(seller, job)], ['sealed', ['JUNCTION41_UNAVAILABLE']]);
  world.j41.before = async () => {};
  job.view.sale.stage = 'closed';
  await seller.goOn();
  assert.equal(savedStep(world, job).step, 'over');
});

test('Junction41 says that it doesn\'t know the sale, and it is still open there: nothing is given up', async (t) => {
  for (const [at, code, status] of [['part', 'NOT_FOUND', 404], ['seal', 'NOT_FOUND', 404], ['part', 'FORBIDDEN', 403], ['seal', 'SALE_CLOSED', 409], ['job', 'NOT_FOUND', 404], ['job', 'FORBIDDEN', 403]]) {
    const { world, job, said } = await waitsFor(t, 'JUNCTION41_REFUSES', async (w, j) => {
      const isIt = (what, id) => what === at && id === j.view.id;
      w.j41.before = async (what, id) => (isIt(what, id) ? { status, code } : undefined);
      // The job itself is only asked for when something else went wrong before.
      if (at === 'job') w.j41.before = async (what, id) => (isIt(what, id) || (what === 'part' && id === j.view.id) ? { status, code } : undefined);
      return () => { w.j41.before = async () => {}; };
    });
    assert.match(said, new RegExp(`Junction41 refuses it \\(${code}\\)`));
    assert.equal(savedStep(world, job).step, 'posted');
  }
  // It doesn't know the job at all, and by now it would have ended the sale: nobody waits for ever.
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  const seller = sellerOf(world);
  seller.hour = 0;
  world.j41.now = () => DAY + seller.hour * HOUR;
  world.j41.before = async (what) => (what === 'part' ? { status: 404, code: 'NOT_FOUND' } : undefined);
  await seller.answer(job);
  world.j41.jobs.delete(job.view.id);
  for (const [hour, step] of [[23.9, 'sealed'], [24.1, 'over']]) {
    seller.hour = hour;
    await seller.goOn();
    assert.equal(savedStep(world, job).step, step);
  }
});

test('what the seller has to mend is said: an identity that is revoked, a suspended agent, a key that doesn\'t sign', async (t) => {
  const refuses = (status, code) => (world, job) => {
    world.j41.before = async (what, id) => (what === 'seal' && id === job.view.id ? { status, code } : undefined);
    return () => { world.j41.before = async () => {}; };
  };
  assert.match((await waitsFor(t, 'SELLER_REVOKED', refuses(401, 'IDENTITY_REVOKED'))).said, /identity is revoked on the chain/);
  assert.match((await waitsFor(t, 'SELLER_SUSPENDED', refuses(403, 'AGENT_SUSPENDED'))).said, /has suspended this agent/);
  let isDown = true;
  const options = (world) => {
    const { sign } = world.options();
    return { sign: (agentInfo, text) => { if (isDown) throw Object.assign(new Error('connect /x/y'), { code: 'ECONNREFUSED' }); return sign(agentInfo, text); } };
  };
  const { said } = await waitsFor(t, 'SIGNING_FAILED', () => () => { isDown = false; }, { other: null, options });
  assert.match(said, /can't be signed \(ECONNREFUSED\).*signing broker/);
});

test('another program with the same key was first: what it stored is what the buyer pays for', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  world.j41.before = async (what) => {
    if (what !== 'seal' || job.view.sale.stage === 'sealed') return;
    Object.assign(job.view.sale, { stage: 'sealed', manifestHash: 'ab'.repeat(32) });
  };
  const seller = sellerOf(world);
  await seller.answer(job);
  assert.deepEqual([seller.events, seller.naps], [[], [2000]], 'nothing that the seller need know');
  await seller.goOn();
  assert.equal(savedStep(world, job).step, 'posted');
  assert.match(seller.lines[0], /another program has answered this hire with the key of agent-1/);

  // It was so early that nothing was sealed here yet.
  const early = await hire(world, { question: RED });
  world.j41.before = async (what) => { if (what === 'info') return 'drop'; };
  const second = sellerOf(world);
  await second.answer(early);
  Object.assign(early.view.sale, { stage: 'sealed', manifestHash: 'ab'.repeat(32) });
  await second.goOn();
  assert.equal(savedStep(world, early).step, 'posted');
  assert.match(second.lines[1], /another program has answered/);
});

// ── side by side ────────────────────────────────────────────────────────────

test('the same hire offered twice at once, by one program and by two', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  const seller = sellerOf(world);
  seller.offer(world.agent, structuredClone(job.view));
  seller.resume();
  await seller.answer(job, job);
  assert.deepEqual([asked(world, job), seller.naps], [['part 1', 'part 2', 'seal'], []]);

  const twice = await hire(world, { question: RED });
  const other = sellerOf(world);
  await Promise.all([seller.answer(twice), other.answer(twice)]);
  await Promise.all([seller.goOn(), other.goOn()]);
  assert.deepEqual(asked(world, twice), ['part 1', 'part 2', 'seal']);

  // Another process holds the sale: this one waits for it, and finds it done.
  const second = await hire(world, { question: RED });
  const lock = path.join(path.dirname(fileOf(world, second)), `${second.view.id}.lock`);
  fs.writeFileSync(lock, `${process.ppid}:${Date.now()}:theirs`);
  await seller.answer(second);
  assert.deepEqual([waitingFor(seller, second), asked(world, second), fs.existsSync(fileOf(world, second))], [['SALE_LOCKED'], [], false]);
  fs.writeFileSync(fileOf(world, second), JSON.stringify({ v: 1, jobId: second.view.id, step: 'posted' }));
  fs.rmSync(lock);
  await seller.goOn();
  assert.deepEqual(asked(world, second), []);
  // A lock with this program's own number that it doesn't hold: from before a restart, in a container.
  const third = await hire(world, { question: RED });
  fs.writeFileSync(path.join(path.dirname(lock), `${third.view.id}.lock`), `${process.pid}:1:from before`);
  await seller.answer(third);
  await delivered(third);
});

test('a sale that waits keeps no lock: another program can go on with it, and this one sees how far it is', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  const [first, second] = [sellerOf(world), sellerOf(world)];
  world.j41.before = async (what) => (what === 'seal' ? 'drop' : undefined);
  await first.answer(job);
  assert.deepEqual(fs.readdirSync(path.dirname(fileOf(world, job))).sort(), [job.view.id, `${job.view.id}.json`, job.view.jobHash].sort());
  world.j41.before = async () => {};
  await second.answer(job);
  assert.equal(savedStep(world, job).step, 'posted');
  const hits = asked(world, job).length;
  await first.goOn();
  assert.deepEqual([asked(world, job).length, world.j41.seals.length, first.events.length], [hits, 1, 1]);
  // Even a step that this one had already behind it counts as the file has it.
  const next = await hire(world, { question: RED });
  world.j41.before = async (what) => (what === 'seal' ? 'drop' : undefined);
  await first.answer(next);
  const state = savedStep(world, next);
  fs.writeFileSync(fileOf(world, next), JSON.stringify({ ...state, step: 'checked', manifest: undefined }));
  world.j41.before = async () => {};
  await first.goOn();
  assert.deepEqual(asked(world, next), ['part 1', 'part 2', 'seal', 'job', 'part 1', 'clear', 'part 1', 'part 2', 'seal']);
  await delivered(next);
});

test('a program that can\'t read the file of a sale writes nothing over it, however far another program has gone with it', async (t) => {
  for (const step of ['sealed', 'uploaded', 'posted']) {
    const world = await setUp(t);
    const job = await hire(world, { question: RED });
    const [first, second] = [sellerOf(world), sellerOf(world)];
    const key = path.join(world.agentDir, 'datasets', 'row-salt.key');
    fs.renameSync(key, `${key}.1`);
    await first.answer(job);
    assert.equal(savedStep(world, job).step, 'checked');
    fs.renameSync(`${key}.1`, key);
    const stopAt = { sealed: 'part', uploaded: 'seal' }[step];
    world.j41.before = async (what) => (what === stopAt ? 'drop' : undefined);
    await second.answer(job);
    const left = () => [fs.readFileSync(fileOf(world, job), 'utf8'), fs.existsSync(folderOf(world, job)) && fs.readdirSync(folderOf(world, job)).sort()];
    const before = left();
    assert.deepEqual([savedStep(world, job).step, before[1]], [step, step === 'posted' ? false : ['1', '2']]);
    tooManyFiles(t, fileOf(world, job));
    await first.goOn();
    assert.deepEqual(left(), before, step);
    assert.equal(waitingFor(first, job).at(-1), 'SALE_FILE_UNREADABLE');
    world.j41.before = async () => {};
    await first.goOn();
    await delivered(job);
    assert.deepEqual([world.j41.seals.length, new Set(world.j41.puts.map((p) => `${p.no} ${p.sha256}`)).size], [1, 2], step);
  }
});

test('a lock from before this computer was started, or whose number another program has since, has no owner', async (t) => {
  const world = await setUp(t);
  const lockOf = (job) => path.join(path.dirname(fileOf(world, job)), `${job.view.id}.lock`);
  fs.mkdirSync(path.join(world.agentDir, 'datasets', 'sales'));
  const other = spawn('sleep', ['60'], { stdio: 'ignore' });
  t.after(() => other.kill());
  const started = Date.now();
  const bootedAt = started - os.uptime() * 1000;
  const cases = {
    'before the start of the computer': [process.ppid, bootedAt - HOUR, 'sealed'],
    'before the start of the computer, and it has no /proc': [process.ppid, bootedAt - HOUR, 'sealed'],
    'with our own number, a moment ago': [process.pid, started, 'sealed'],
    'before the start of the program with that number': [other.pid, started - 10_000, 'sealed'],
    'of a program that runs': [other.pid, started + 3_000, 'hired'],
    'of a program that runs since long': [process.ppid, started, 'hired'],
  };
  for (const [name, [pid, since, end]] of Object.entries(cases)) {
    const job = await hire(world, { question: RED });
    fs.writeFileSync(lockOf(job), `${pid}:${Math.round(since)}:theirs`);
    const seller = sellerOf(world);
    const { readFileSync } = fs;
    const mock = t.mock.method(fs, 'readFileSync', (file, ...more) => readFileSync(name.includes('/proc') && String(file).startsWith('/proc/') ? '/proc/none' : file, ...more));
    await seller.answer(job);
    mock.mock.restore();
    assert.deepEqual([outcome(job), waitingFor(seller, job)], [end, end === 'sealed' ? [] : ['SALE_LOCKED']], name);
    assert.equal(fs.existsSync(lockOf(job)), end === 'hired', name);
  }
});

test('a program that was killed before its first note left only a lock: the sale is found', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  const sales = path.join(world.agentDir, 'datasets', 'sales');
  fs.mkdirSync(sales);
  const gone = spawn('true');
  await new Promise((resolve) => { gone.on('exit', resolve); });
  fs.writeFileSync(path.join(sales, `${job.view.id}.lock`), `${gone.pid}:${Date.now()}:theirs`);
  fs.writeFileSync(path.join(sales, `${job.view.id}.lock.tmp.${gone.pid}.0123456789ab`), 'x');
  const seller = sellerOf(world);
  seller.resume();
  await seller.idle();
  await delivered(job);
  assert.equal(fs.existsSync(path.join(sales, `${job.view.id}.lock`)), false);
  // One that can't be listed is listed the next time.
  fs.chmodSync(sales, 0);
  seller.resume();
  fs.chmodSync(sales, 0o700);
  await seller.idle();
  assert.deepEqual(seller.naps, []);
});

test('the sale\'s file can\'t be read after a restart: the same parts are sent, and not others', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  world.j41.before = async (what, id, no) => (no === '2' ? 'drop' : undefined);
  await sellerOf(world).answer(job);
  assert.equal(savedStep(world, job).step, 'sealed');
  world.j41.before = async () => {};
  const restarted = sellerOf(world);
  tooManyFiles(t, fileOf(world, job));
  restarted.resume();
  await restarted.idle();
  assert.deepEqual([outcome(job), waitingFor(restarted, job)], ['hired', ['SALE_FILE_UNREADABLE']]);
  await restarted.goOn();
  await delivered(job);
  assert.equal(new Set(world.j41.puts.map((p) => `${p.no} ${p.sha256}`)).size, 2);
  assert.equal(asked(world, job).includes('clear'), false);
  fs.chmodSync(fileOf(world, job), 0);
  assert.throws(() => salesOf(world.agentDir), { code: 'EACCES' });
  fs.chmodSync(fileOf(world, job), 0o600);
});

test('the file of a sale can\'t be read for good: Junction41 is asked how the sale stands, and one that is over there stops nothing', async (t) => {
  const ends = { sealed: 'posted', released: 'posted', expired: 'posted', unanswered: 'over', closed: 'over', declined: 'over' };
  for (const [stage, step] of Object.entries(ends)) {
    const world = await setUp(t);
    const job = await hire(world, { question: RED });
    world.j41.before = async (what) => (what === 'part' ? 'drop' : undefined);
    await sellerOf(world).answer(job);
    world.j41.before = async () => {};
    const [file, text] = [fileOf(world, job), fs.readFileSync(fileOf(world, job), 'utf8')];
    fs.chmodSync(file, 0);
    const seller = sellerOf(world);
    seller.hour = 0;
    seller.resume();
    await seller.idle();
    assert.deepEqual([waitingFor(seller, job), asked(world, job).at(-1)], [['SALE_FILE_UNREADABLE'], 'job'], stage);
    assert.ok(seller.lines[0].includes(`(EACCES, datasets/sales/${job.view.id}.json)`), seller.lines[0]);
    // It is over there. But the file may only be away for a moment, and it knows more than Junction41 does.
    Object.assign(job.view.sale, { stage });
    seller.hour = 0.9;
    await seller.goOn();
    fs.chmodSync(file, 0o600);
    assert.equal(fs.readFileSync(file, 'utf8'), text, stage);
    fs.chmodSync(file, 0);
    assert.throws(() => salesOf(world.agentDir), { code: 'EACCES' });
    // For an hour now, at every try.
    seller.hour = 1;
    await seller.goOn();
    assert.deepEqual(salesOf(world.agentDir).map((s) => [s.jobId, s.step, s.dataset, s.edition]), [[job.view.id, step, 'apples', 1]], stage);
    assert.equal(fs.existsSync(folderOf(world, job)), false, stage);
    assert.equal(seller.lines.some((line) => line.includes('another program')), false, 'who did it isn\'t known');
    const { length } = world.j41.hits;
    seller.resume();
    await seller.idle();
    assert.equal(world.j41.hits.length, length, 'nothing is left of it to do');
  }
});

test('the file of a sale can\'t be read for hours while the buyer waits: it is told, and goes on from where it was once it can be read', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  world.j41.before = async (what, id, no) => (no === '2' ? 'drop' : undefined);
  await sellerOf(world).answer(job);
  fs.chmodSync(fileOf(world, job), 0);
  const seller = sellerOf(world);
  seller.hour = 0;
  seller.resume();
  await seller.idle();
  world.j41.before = async () => 'drop'; // Junction41 doesn't answer either: the file is what the seller can mend
  for (seller.hour of [2, 4]) await seller.goOn();
  assert.deepEqual(waitingFor(seller, job), ['SALE_FILE_UNREADABLE', 'SALE_FILE_UNREADABLE', 'SALE_FILE_UNREADABLE']);
  assert.match(seller.lines.at(-1), /delete it.*from the start/);
  // It answers, and the buyer still waits for this seller: the file isn't given up.
  world.j41.before = async () => {};
  world.j41.now = () => DAY + seller.hour * HOUR;
  const { mtimeMs } = fs.statSync(fileOf(world, job));
  await seller.goOn();
  assert.equal(fs.statSync(fileOf(world, job)).mtimeMs, mtimeMs);
  // Read once, the hour begins again: this time Junction41 says that the sale is over, and that is believed an hour later.
  fs.chmodSync(fileOf(world, job), 0o600);
  world.j41.before = async (what) => (what === 'part' ? 'drop' : undefined);
  await seller.goOn();
  fs.chmodSync(fileOf(world, job), 0);
  world.j41.before = async () => {};
  job.view.sale.stage = 'unanswered';
  await seller.goOn();
  assert.equal(fs.statSync(fileOf(world, job)).mode & 0o777, 0, 'it is as it was');
  job.view.sale.stage = 'hired';
  fs.chmodSync(fileOf(world, job), 0o600);
  await seller.goOn();
  await delivered(job);
  assert.equal(new Set(world.j41.puts.map((p) => `${p.no} ${p.sha256}`)).size, 2);
});

test('the file of a sale can\'t be read for good, and its parts can\'t be deleted: what is noted of its end stays', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  world.j41.before = async (what) => (what === 'part' ? 'drop' : undefined);
  await sellerOf(world).answer(job);
  world.j41.before = async () => {};
  fs.chmodSync(fileOf(world, job), 0);
  fs.chmodSync(folderOf(world, job), 0o500);
  job.view.sale.stage = 'released';
  const seller = sellerOf(world);
  seller.hour = 0;
  try {
    seller.resume();
    await seller.idle();
    seller.hour = 1;
    await seller.goOn();
    assert.deepEqual([savedStep(world, job).step, fs.existsSync(folderOf(world, job))], ['posted', true]);
  } finally {
    fs.chmodSync(folderOf(world, job), 0o700);
  }
  await seller.goOn();
  assert.deepEqual([savedStep(world, job).step, fs.existsSync(folderOf(world, job))], ['posted', false]);
});

test('a file of a sale that says nothing: the hire is answered from the start', async (t) => {
  const world = await setUp(t);
  for (const text of ['', '{', 'null', '7', '{"v":2,"step":"posted"}', '{"v":1,"step":"paid"}', '{"v":1}']) {
    const job = await hire(world, { question: RED });
    fs.mkdirSync(path.dirname(fileOf(world, job)), { recursive: true });
    fs.writeFileSync(fileOf(world, job), text);
    assert.equal(salesOf(world.agentDir).some((s) => s.jobId === undefined), false, text);
    await sellerOf(world).answer(job);
    await delivered(job);
  }
});

test('a program that was killed over the last step left the parts: they are deleted, and nobody is asked', async (t) => {
  const world = await setUp(t);
  const jobs = [];
  for (const step of ['posted', 'declined', 'over']) {
    const job = await hire(world);
    fs.mkdirSync(folderOf(world, job), { recursive: true });
    fs.writeFileSync(path.join(folderOf(world, job), '1'), 'x');
    fs.writeFileSync(fileOf(world, job), JSON.stringify({ v: 1, jobId: job.view.id, step }));
    jobs.push(job);
  }
  const seller = sellerOf(world);
  seller.resume();
  await seller.idle();
  assert.deepEqual(jobs.map((job) => [fs.existsSync(folderOf(world, job)), savedStep(world, job).step]), [[false, 'posted'], [false, 'declined'], [false, 'over']]);
  assert.deepEqual([world.j41.hits, seller.events, seller.naps], [[], [], []]);
});

test('an upload that lasts holds up no other sale\'s checks or sealing, and no other upload for longer than a part', async (t) => {
  const world = await setUp(t);
  const jobs = [await hire(world, { question: RED }), await hire(world), await hire(world, { terms: { price: '1' } })];
  let letGo;
  const held = new Promise((resolve) => { letGo = resolve; });
  let arrived;
  const isThere = new Promise((resolve) => { arrived = resolve; });
  const first = jobs[0].view.id;
  world.j41.before = async (what, id, no) => { if (id === first && no === '1') { arrived(); await held; } };
  const seller = sellerOf(world);
  const done = seller.answer(...jobs);
  await isThere;
  while (outcome(jobs[2]) === 'hired' || !fs.existsSync(fileOf(world, jobs[1])) || savedStep(world, jobs[1]).step !== 'sealed') await new Promise((resolve) => { setTimeout(resolve, 10); });
  const next = await hire(world, { terms: { price: '1' } });
  seller.offer(world.agent, structuredClone(next.view));
  while (outcome(next) === 'hired') await new Promise((resolve) => { setTimeout(resolve, 10); });
  assert.deepEqual([asked(world, jobs[0]), asked(world, jobs[1])], [['part 1'], []]);
  letGo();
  await done;
  assert.deepEqual(jobs.map(outcome), ['sealed', 'sealed', 'terms_invalid']);
  assert.deepEqual(world.j41.puts.map((p) => [jobs.findIndex((j) => j.view.id === p.id), p.no]), [[0, 1], [1, 1], [0, 2], [1, 2]]);
});

test('a buyer whose identity nobody answers for holds up no other sale', async (t) => {
  const world = await withPears(t);
  const buyer = newBuyer('second');
  world.identities.add(buyer);
  const [job, other] = [await hire(world, { question: RED, buyer }), await hire(world, { dataset: 'pears' })];
  let letGo;
  const held = new Promise((resolve) => { letGo = resolve; });
  world.j41.before = async (what, id) => { if (what === 'history' && id === buyer.iAddress) await held; };
  const seller = sellerOf(world);
  const done = seller.answer(job, other);
  while (outcome(other) === 'hired') await new Promise((resolve) => { setTimeout(resolve, 10); });
  assert.equal(outcome(job), 'hired');
  letGo();
  await done;
  await delivered(job);
});

// ── the disk and the thread ─────────────────────────────────────────────────

/** A file that doesn't answer: a pipe that nobody writes to. `answer` ends that. */
function hangingFile(t, file) {
  fs.rmSync(file, { force: true });
  execFileSync('mkfifo', [file]);
  const fd = fs.openSync(file, 'r+');
  let isOpen = true;
  const answer = () => { if (isOpen) fs.closeSync(fd); isOpen = false; };
  t.after(answer);
  return answer;
}

test('a disk that doesn\'t answer while the rows are looked for: one file thread and one place, however many sales come', async (t) => {
  const world = await withPears(t);
  const jobs = [];
  for (let n = 0; n < 5; n++) jobs.push(await hire(world, { question: { ...ALL, limit: n + 1 } }));
  const gate = createScanGate();
  const seller = sellerOf(world, { scanGate: gate, countMaxMs: 60 });
  const { read } = fs;
  const pipe = path.join(world.agentDir, 'pipe');
  const answerAll = hangingFile(t, pipe);
  const fd = fs.openSync(pipe, 'r');
  let hanging = 0;
  t.mock.method(fs, 'read', (file, bytes, at, length, position, done) => {
    hanging++;
    read(fd, bytes, at, length, null, (...answer) => { hanging--; done(...answer); });
  });
  await seller.answer(...jobs);
  assert.deepEqual(jobs.flatMap((j) => waitingFor(seller, j)), Array(5).fill('DATASET_COUNT_STALLED'));
  assert.equal(hanging, 1);
  const release = await gate.acquire(); // the other place is free
  release();
  await fs.promises.readFile(path.join(world.agentDir, 'apples.jsonl'));
  fs.read.mock.restore();
  answerAll();
  while (hanging) await new Promise(setImmediate);
  await seller.goOn();
  assert.deepEqual(jobs.map(outcome), Array(5).fill('sealed'));
});

test('a place in the gate that doesn\'t come free in time is a busy seller, not a bad disk', async (t) => {
  const gate = createScanGate({ max: 1 });
  const release = await gate.acquire();
  await waitsFor(t, 'DATASET_BUSY', () => release, { other: null, options: () => ({ scanGate: gate, countMaxMs: 60 }) });
});

test('a worker that hangs: the seller hears of it the third time, and one at most hangs', async (t) => {
  const world = await withPears(t);
  const [job, next] = [await hire(world, { question: RED }), await hire(world, { question: RED })];
  const keyFile = path.join(world.agentDir, 'datasets', 'row-salt.key');
  const key = fs.readFileSync(keyFile);
  const answerAll = hangingFile(t, keyFile);
  let alive = 0;
  const count = (worker) => { alive++; worker.on('exit', () => { alive--; }); };
  process.on('worker', count);
  t.after(() => process.off('worker', count));
  const seller = sellerOf(world, { workerMaxMs: { seal: 2500 } });
  await seller.answer(job);
  assert.deepEqual([savedStep(world, job).step, waitingFor(seller, job)], ['checked', []]);
  // It stands in a read and can't even be stopped. No other is started for this work, and the other work goes on.
  const other = await hire(world, { dataset: 'pears', terms: { price: '1' } });
  await seller.answer(other, next);
  assert.deepEqual([outcome(other), savedStep(world, next).step], ['terms_invalid', 'checked']);
  await seller.goOn();
  await seller.goOn();
  assert.deepEqual(waitingFor(seller, job), ['SALE_WORKER_FAILED']);
  assert.match(seller.lines.at(-1), /cut short 3 times/);
  assert.equal(alive, 1);
  fs.rmSync(keyFile);
  fs.writeFileSync(keyFile, key);
  answerAll();
  while (outcome(job) === 'hired' || outcome(next) === 'hired') {
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    await seller.goOn();
  }
  await delivered(job);
  await delivered(next);
});

test('a worker that takes too long is stopped, and leaves nothing half done', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  const threads = [];
  const note = (worker) => threads.push(new Promise((resolve) => { worker.on('exit', resolve); }));
  process.on('worker', note);
  t.after(() => process.off('worker', note));
  await sellerOf(world, { workerMaxMs: { seal: 1 } }).answer(job);
  await Promise.all(threads);
  assert.deepEqual([savedStep(world, job).step, savedStep(world, job).waiting.why, fs.readdirSync(folderOf(world, job))], ['checked', 'SALE_WORKER_FAILED', []]);
});

/** What the thread answers to a task. `first` is run in it before its own code. */
function inThread(task, first = '') {
  const file = path.join(__dirname, '..', 'src', 'dataset-seal-worker.js');
  const worker = new Worker(`${first}; require(${JSON.stringify(file)});`, { eval: true, workerData: task });
  return new Promise((resolve, reject) => { worker.on('message', resolve); worker.on('error', reject); });
}

test('the thread gives out nothing that doesn\'t pass its own checks', async (t) => {
  const world = await setUp(t);
  const job = await hire(world, { question: RED });
  const copy = readEdition(world.agentDir, 'apples', 1);
  const { picks } = await runQuestion({ edition: copy, question: RED, fields: FIELDS });
  const { jobHash, termsHash, terms, rows, bytes } = job.expected;
  const task = { what: 'seal', folder: path.join(world.agentDir, 'parts'), agentDir: world.agentDir, copy, picks, order: { jobHash, termsHash, terms, rows, bytes }, record: job.record };
  assert.equal((await inThread(task)).answer.parts.length, 2);
  assert.deepEqual((await inThread({ ...task, order: { ...task.order, rows: 4 } })).failed, { code: 'SALE_SELF_CHECK_FAILED', syscall: undefined, path: undefined, check: 'MANIFEST_ROWS' });
  // The disk keeps something else than it was given.
  const badDisk = 'const fs = require("node:fs"); const { writeFileSync } = fs; fs.writeFileSync = (file, bytes) => writeFileSync(file, Buffer.from(bytes).fill(0, 60, 70));';
  assert.equal((await inThread(task, badDisk)).failed.code, 'SALE_PART_DAMAGED');
  // While it works, the folder is there: without it, a restart wouldn't find the sale. What fails leaves nothing in it.
  const watch = `const fs = require("node:fs"); const { rmSync } = fs; fs.rmSync = (file, o) => { if (file === ${JSON.stringify(task.folder)}) throw new Error("the folder goes"); rmSync(file, o); };`;
  assert.equal((await inThread(task, watch)).answer.parts.length, 2);
  assert.equal((await inThread(task, badDisk)).failed.code, 'SALE_PART_DAMAGED');
  assert.deepEqual(fs.readdirSync(task.folder), []);
  // A library that can seal to nobody says nothing about the buyer's address.
  const address = { what: 'canSealTo', address: terms.sealTo };
  const noLib = `const lib = require(${JSON.stringify(require.resolve('@junction41/sovagent-sdk/dist/crypto/seal-v2/verus-lib.js'))}); const { sharedVerusLib } = lib;
    lib.sharedVerusLib = async () => ({ zGetEncryptionAddress: (await sharedVerusLib()).zGetEncryptionAddress });`;
  assert.deepEqual([(await inThread(address)).answer, (await inThread({ ...address, address: 'ff'.repeat(43) })).answer], [true, false]);
  assert.equal((await inThread(address, noLib)).failed.code, undefined);
});

test('rows that a price was asked for a minute ago aren\'t looked for again', async (t) => {
  const world = await withPears(t);
  const pickCache = createPickCache();
  const priced = createOrchardDoor({
    secret: 'x', getJob: async () => null, countCache: createCountCache(), pickCache, sellers: () => [{ iAddress: world.agent.iAddress, agentId: 'agent-1', agentDir: world.agentDir }],
  });
  const job = await hire(world, { question: RED });
  let price;
  do { price = await priced.priceQuestion(world.agent.iAddress, 'apples', { edition: 1, question: RED }); } while (price.counting);
  assert.equal(price.rows, 5);
  const copy = readEdition(world.agentDir, 'apples', 1);
  const found = pickCache.get(questionKey(copy, RED));
  assert.equal(found.rows, 5);
  const gate = { asked: 0, acquire() { gate.asked++; return createScanGate().acquire(); } };
  await sellerOf(world, { pickCache, scanGate: gate }).answer(job);
  assert.equal(gate.asked, 0);
  await delivered(job);
  const another = await hire(world, { question: ALL });
  await sellerOf(world, { pickCache, scanGate: gate }).answer(another);
  assert.equal(gate.asked, 1);
  await delivered(another);
  // It keeps the last 8 of them.
  const numbers = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const few = createPickCache();
  for (const n of numbers) few.set(n, { n });
  assert.deepEqual(numbers.filter((n) => few.get(n)), numbers.slice(1));
});

/** A seller whose catalog has one skill, for 0.5. */
async function withSkill(t) {
  const [world, shop] = [await setUp(t), skillSeller(t)];
  const said = await shop.publish(folderWith(t, SKILL), { id: 'get-weather', title: 'Get weather', description: 'Says the weather.', price: '0.5', licence: 'MIT', needs: needsOf({ websites: ['api.example.com'] }) });
  assert.equal(said.ok, true, said.message);
  fs.cpSync(path.join(shop.dir, 'datasets'), path.join(world.agentDir, 'datasets'), { recursive: true });
  return world;
}

test('a hire for a skill is answered like one for data: checked, sealed and stored', async (t) => {
  const world = await withSkill(t);
  const job = await hire(world, { dataset: 'get-weather', question: WHOLE });
  const seller = sellerOf(world);
  await seller.answer(job);
  assert.deepEqual([outcome(job), waitingFor(seller, job)], ['sealed', []]);
});

test('a skill is sealed only when its package is the one of the seller\'s own list', async (t) => {
  const world = await withSkill(t);
  const job = await hire(world, { dataset: 'get-weather', question: WHOLE });
  const { jobHash, termsHash, terms, rows, bytes } = job.expected;
  const task = { what: 'seal', folder: path.join(world.agentDir, 'parts'), agentDir: world.agentDir, copy: readEdition(world.agentDir, 'get-weather', 1), order: { jobHash, termsHash, terms, rows, bytes }, record: job.record };
  assert.equal((await inThread(task)).answer?.parts.length, 1);
  const { failed } = await inThread({ ...task, record: { ...job.record, filesSha256: 'cd'.repeat(32) } });
  assert.deepEqual([failed.code, failed.check], ['SALE_SELF_CHECK_FAILED', 'PACKAGE_DIFFERS']);
  assert.deepEqual(fs.readdirSync(task.folder), []);
});

test('a price that was counted while the copy was damaged: declined when the copy is whole again', async (t) => {
  const world = await setUp(t);
  const file = editionFile(world, 'rows.jsonl');
  const whole = fs.readFileSync(file);
  const fd = fs.openSync(file, 'r+');
  fs.writeSync(fd, ...GREEN_TO_RED);
  fs.closeSync(fd);
  const record = recordsOnSale(world.agentDir, 'apples')[0];
  const found = await runQuestion({ edition: readEdition(world.agentDir, 'apples', 1), question: RED, fields: FIELDS });
  const job = await hire(world, { question: RED, record });
  assert.deepEqual([found.rows, job.view.sale.rows], [6, 6]);
  const seller = sellerOf(world, { pickCache: { get: () => found } });
  await seller.answer(job);
  assert.deepEqual([outcome(job), waitingFor(seller, job)], ['hired', ['SALE_SELF_CHECK_FAILED']]);
  fs.writeFileSync(file, whole);
  await seller.goOn();
  assert.equal(outcome(job), 'count_differs');
});

// ── what is said ────────────────────────────────────────────────────────────

test('nothing that is said has the question, rows, keys or an error\'s own words, and each reason has a text', async (t) => {
  const world = await setUp(t, [{ id: 'apples', content: rowsTo(10), price: '0.001' }]);
  const secret = 'row 7';
  const question = { buy: 'rows', where: [{ field: 'text', op: 'eq', value: secret }] };
  const job = await hire(world, { question });
  const printed = [];
  for (const stream of [process.stdout, process.stderr]) {
    const { write } = stream;
    t.mock.method(stream, 'write', (text, ...more) => { printed.push(String(text)); return write.call(stream, text, ...more); });
  }
  const fails = () => { throw new Error(`no ${world.agent.wif}`); };
  const said = [];
  for (const [why, over] of Object.entries({ SALE_PROGRAM_ERROR: { scanGate: { acquire: async () => fails() } }, SIGNING_FAILED: { sign: fails } })) {
    const seller = sellerOf(world, over);
    await seller.answer(job);
    assert.deepEqual(waitingFor(seller, job), [why]);
    said.push(JSON.stringify(seller.events), ...seller.lines);
  }
  for (const word of [secret, world.agent.wif, job.view.sale.sealTo, job.view.datasetTerms.hash, 'of Junction41']) assert.equal([...said, ...printed].join('\n').includes(word), false, word);
  for (const [why, text] of Object.entries(WAITING)) {
    const line = text('agent-1', 'CODE');
    assert.doesNotMatch(line, /encrypt|seal|undefined|\.$/i, why);
    assert.ok(line.length > 20, why);
  }
});

// ── a second delivery ───────────────────────────────────────────────────────

const seconds = (world, job) => asked(world, job).filter((h) => / 2|^seal|^clear/.test(h));
/** A sale that was paid for and delivered, whose data a check has found wrong. `heard`: what the seller hears of it. */
async function disputed(world, seller, { question = RED, now } = {}) {
  const job = await hire(world, { question });
  await seller.answer(job);
  assert.equal(outcome(job), 'sealed');
  release(job, Date.now());
  const heard = askAgain(job, { now });
  world.j41.hits.length = 0;
  seller.lines.length = 0;
  seller.events.length = 0;
  return { job, heard };
}
/** The second delivery is the buyer's, and has what was ordered. The first one is still there. */
async function deliveredAgain(job) {
  assert.deepEqual([job.view.status, job.view.sale.deliveryNumber], ['delivered', 2]);
  const { content, proof, manifest } = await openSale(job);
  const verdict = checkContent({ terms: job.expected.terms, record: job.record, manifest, content, proof }, hashes);
  assert.deepEqual([verdict.ok, verdict.failures], [true, []]);
  assert.notDeepEqual(manifest.parts, job.first.manifest.parts);
  assert.ok(job.first.parts.size > 0);
  return Buffer.from(content).toString();
}
const RED_ROWS = rowsTo(10).split('\n').filter((l) => l.includes('"red"')).map((l) => `${l}\n`).join('');

test('data that a check found wrong is sent again once, from the edition that was sold, however often it is heard', async (t) => {
  const world = await setUp(t);
  const seller = sellerOf(world);
  const { job, heard } = await disputed(world, seller);
  // On sale is another edition since then. The one that was sold is still here.
  await publish(world.agentDir, [{ id: 'apples', edition: 2, content: rowsTo(20, 100), price: '0.005' }]);
  let noted = null;
  world.j41.before = async (what, id, no) => { if (no === '2/1') noted ??= savedStep(world, job); };
  seller.disputed(world.agent, job.view.id, heard.deliverAgainBy);
  seller.disputed(world.agent, job.view.id, heard.deliverAgainBy);
  await seller.idle();
  assert.equal(await deliveredAgain(job), RED_ROWS);
  assert.deepEqual(seconds(world, job), ['part 2/1', 'part 2/2', 'seal']);
  assert.deepEqual([noted.step, noted.delivery, noted.by, noted.order.terms.edition, noted.record.edition.number], ['sealed', 2, heard.deliverAgainBy, 1, 1]);
  assert.deepEqual([noted.manifest.sealTo, noted.manifest.job], [job.first.manifest.sealTo, job.first.manifest.job]);
  assert.notEqual(noted.manifest.content, job.first.manifest.content, 'the rows have new salts');
  assert.match(seller.lines[0], /the buyer complained, Junction41 checked the data, and it isn't what was sold \(ORDER\)\. .* has to be there by \d{4}-\d\d-\d\d \d\d:\d\d UTC, or you owe the buyer the whole amount/);
  assert.match(seller.lines[1], /the data was sent again, and the buyer has it\./);
  assert.deepEqual([seller.lines.length, seller.events], [2, [['job.delivered_again', { jobId: job.view.id, agentId: 'agent-1' }]]]);

  // Heard again, by this program and by one that was started later: there is no third one, also if the second one is wrong.
  world.j41.hits.length = 0;
  const later = sellerOf(world);
  later.resume();
  for (const program of [seller, later]) {
    program.disputed(world.agent, job.view.id, heard.deliverAgainBy);
    await program.idle();
  }
  job.view.status = 'disputed';
  later.disputed(world.agent, job.view.id);
  await later.idle();
  assert.deepEqual([world.j41.hits, fs.existsSync(folderOf(world, job)), savedStep(world, job).step], [[], false, 'posted']);
});

test('the whole dataset once more: it has no salts, and is another delivery all the same', async (t) => {
  const world = await setUp(t);
  const seller = sellerOf(world);
  const { job, heard } = await disputed(world, seller, { question: WHOLE });
  seller.disputed(world.agent, job.view.id, heard.deliverAgainBy);
  await seller.idle();
  assert.equal(await deliveredAgain(job), rowsTo(10));
});

test('only Junction41\'s own word starts a second delivery: not an event, and not a sale of somebody else', async (t) => {
  const world = await setUp(t);
  const seller = sellerOf(world);
  const { job, heard } = await disputed(world, seller);
  const by = heard.deliverAgainBy;
  for (const change of [{ status: 'disputed' }, { status: 'delivered' }, { status: 'completed' }, { status: 'defaulted' }, { sale: { ...job.view.sale, deliverAgainBy: null } }]) {
    const before = structuredClone(job.view);
    Object.assign(job.view, change);
    seller.disputed(world.agent, job.view.id, by);
    await seller.idle();
    assert.deepEqual([seconds(world, job), savedStep(world, job).step, savedStep(world, job).delivery], [[], 'posted', undefined], JSON.stringify(change));
    job.view = before;
  }
  world.j41.after = async (what) => (what === 'job' ? { data: { ...job.view, sale: undefined } } : undefined);
  seller.disputed(world.agent, job.view.id, by);
  await seller.idle();
  world.j41.after = async () => {};
  assert.deepEqual([seconds(world, job), savedStep(world, job).step], [[], 'posted']);
  for (const id of ['../../keys', crypto.randomUUID().toUpperCase(), '']) seller.disputed(world.agent, id, by);
  seller.disputed(world.agent, job.view.id, 'soon');
  await seller.idle();
  assert.deepEqual([seller.lines, fs.readdirSync(path.join(world.agentDir, 'datasets', 'sales')).length], [[], 2]);
  // An order that this seller declined isn't one either.
  const declined = await hire(world, { question: { ...ALL, where: [] }, terms: { sealTo: '00'.repeat(43) } });
  await seller.answer(declined);
  assert.equal(outcome(declined), 'address_unusable');
  askAgain(declined);
  seller.disputed(world.agent, declined.view.id, by);
  await seller.idle();
  assert.deepEqual([seconds(world, declined), savedStep(world, declined).step], [[], 'declined']);
});

test('the edition that was sold is gone: the seller is told, nothing is sent, and the day\'s end ends it', async (t) => {
  const world = await setUp(t);
  const seller = sellerOf(world);
  const { job, heard } = await disputed(world, seller);
  const folder = path.join(world.agentDir, 'datasets', 'editions', 'apples', '1');
  const aside = `${folder}.aside`;
  await publish(world.agentDir, [{ id: 'apples', edition: 2, content: rowsTo(20, 100), price: '0.005' }]);
  fs.renameSync(folder, aside);
  seller.disputed(world.agent, job.view.id, heard.deliverAgainBy);
  await seller.idle();
  for (let i = 0; i < 3; i++) await seller.goOn();
  assert.deepEqual([seconds(world, job), job.view.status, savedStep(world, job).step], [[], 'rework', 'checked']);
  const waits = seller.lines.filter((l) => l.includes(' waits: '));
  assert.equal(waits.length, 1);
  assert.match(waits[0], /the edition that was sold can't be read as it was sold \(datasets\/editions\/apples\/1, edition_gone\).* put its folder back\. It is tried again every few minutes, until .* UTC\. If the right data isn't there by then, you owe the buyer the whole amount\. `j41-dispatcher refunds list` shows it for you to approve/);
  assert.deepEqual(seller.waiting().map((w) => w.why), ['CANT_SEND_AGAIN']);

  // From the backup in time: it goes on by itself.
  fs.renameSync(aside, folder);
  await seller.goOn();
  assert.equal(await deliveredAgain(job), RED_ROWS);

  // And without one, Junction41 ends it.
  const other = await disputed(world, seller, { question: { ...RED, limit: 2 } });
  await publish(world.agentDir, [{ id: 'apples', edition: 3, content: rowsTo(20, 200), price: '0.005' }]);
  fs.rmSync(path.join(folder, '..', '2'), { recursive: true });
  seller.disputed(world.agent, other.job.view.id, other.heard.deliverAgainBy);
  await seller.idle();
  other.job.view.status = 'defaulted';
  other.job.view.sale.deliverAgainBy = null;
  await seller.goOn();
  assert.deepEqual([seconds(world, other.job), savedStep(world, other.job).step, seller.waiting()], [[], 'over', []]);
  assert.match(seller.lines.at(-1), /the right data didn't come in time, so you owe the buyer the whole amount\. `j41-dispatcher refunds list` shows it/);
  assert.deepEqual(seller.events.at(-1), ['job.not_delivered_again', { jobId: other.job.view.id, agentId: 'agent-1', reason: 'defaulted' }]);
});

test('what Junction41 answers to a second delivery: too late, not paid, the same again, not now', async (t) => {
  const world = await setUp(t);
  const seller = sellerOf(world);
  const run = async ({ job, heard }) => {
    seller.disputed(world.agent, job.view.id, heard.deliverAgainBy);
    await seller.idle();
  };
  // The day is over, and the job is still as it was.
  const late = await disputed(world, seller, { now: Date.now() - 25 * HOUR });
  await run(late);
  assert.deepEqual([seconds(world, late.job), savedStep(world, late.job).step, late.job.view.status], [['part 2/1'], 'over', 'rework']);
  assert.match(seller.lines.at(-1), /didn't come in time, so you owe the buyer the whole amount/);

  const unpaid = await disputed(world, seller, { question: { ...RED, limit: 1 } });
  unpaid.job.isUnpaid = true;
  await run(unpaid);
  await run(unpaid);
  assert.deepEqual([seconds(world, unpaid.job).filter((h) => h === 'seal').length, savedStep(world, unpaid.job).step], [1, 'over']);
  assert.match(seller.lines.at(-1), /payment for it didn't arrive, so the data wasn't sent again and you owe nothing\. Contact support/);

  // Its answer that this is the delivery that it has found wrong: another one is made, and not in a circle.
  const same = await disputed(world, seller, { question: { ...RED, limit: 2 } });
  const answers = [{ status: 409, code: 'SAME_DELIVERY_AGAIN' }];
  world.j41.before = async (what) => (what === 'seal' ? answers.pop() : undefined);
  await run(same);
  assert.equal(await deliveredAgain(same.job), RED_ROWS.split('\n').slice(0, 2).map((l) => `${l}\n`).join(''));
  const sent = world.j41.puts.filter((p) => p.id === same.job.view.id && p.delivery === 2);
  assert.equal(new Set(sent.map((p) => p.sha256)).size, 4);

  for (const answer of [{ status: 503, code: 'VERIFICATION_UNAVAILABLE', retryAfter: 2 }, { status: 429, code: 'RATE_LIMITED', retryAfter: 60 }, 'drop', { status: 507, code: 'STORAGE_ALLOWANCE', neededBytes: 10, allowedBytes: 1 }]) {
    const wait = await disputed(world, seller, { question: { ...ALL, limit: 3 + seller.naps.length } });
    let left = 1;
    world.j41.before = async (what) => (what === 'seal' && left-- > 0 ? answer : undefined);
    await run(wait);
    assert.equal(wait.job.view.status, 'rework');
    assert.ok(seller.naps.at(-1) <= 60_000);
    await seller.goOn();
    assert.equal(wait.job.view.status, 'delivered', JSON.stringify(answer));
  }
});

test('a second delivery whose answer was lost, and one that another program was first with', async (t) => {
  const world = await setUp(t);
  const seller = sellerOf(world);
  const { job, heard } = await disputed(world, seller);
  let left = 1;
  world.j41.after = async (what) => (what === 'seal' && left-- > 0 ? 'drop' : undefined);
  seller.disputed(world.agent, job.view.id, heard.deliverAgainBy);
  await seller.idle();
  await seller.goOn();
  await deliveredAgain(job);
  assert.deepEqual([seconds(world, job), savedStep(world, job).step], [['part 2/1', 'part 2/2', 'seal'], 'posted']);

  const second = await disputed(world, seller, { question: { ...RED, limit: 2 } });
  const parts = new Map(second.job.parts);
  let isFirst = true;
  world.j41.before = async (what) => {
    if (what === 'part' && isFirst) {
      isFirst = false;
      sentAgain(second.job, { parts, manifest: { ...second.job.manifest, content: 'ab'.repeat(32) }, signature: 's', signedAt: 1 }, Date.now());
    }
  };
  seller.disputed(world.agent, second.job.view.id, second.heard.deliverAgainBy);
  await seller.idle();
  await seller.goOn();
  assert.deepEqual([savedStep(world, second.job).step, seconds(world, second.job).includes('seal')], ['posted', false]);
  assert.ok(seller.lines.some((l) => /another program has sent the data again with the key of agent-1\. The buyer has what that one stored\./.test(l)));
});

test('nobody here knows what was sold: it is told once, and nothing is sent', async (t) => {
  const world = await setUp(t);
  const seller = sellerOf(world);
  const { job, heard } = await disputed(world, seller);
  const file = fileOf(world, job);
  const text = fs.readFileSync(file, 'utf8');
  const { order, record, manifest, ...withoutOrder } = JSON.parse(text);
  for (const change of [() => fs.rmSync(file), () => fs.writeFileSync(file, '{'), () => fs.writeFileSync(file, JSON.stringify(withoutOrder))]) {
    const other = sellerOf(world);
    change();
    for (let i = 0; i < 2; i++) {
      other.disputed(world.agent, job.view.id, heard.deliverAgainBy);
      await other.idle();
    }
    assert.equal(other.lines.length, 1);
    assert.match(other.lines[0], /This computer has no note of what was sold, so nothing is sent\. .* back from a backup\. If the right data doesn't come by then, you owe the buyer the whole amount/);
  }
  assert.deepEqual(seconds(world, job), []);
  // The buyer's agent hears the same, and it isn't for them to send anything.
  const buyer = sellerOf(world);
  buyer.disputed({ ...world.agent, iAddress: world.buyer.iAddress }, crypto.randomUUID(), heard.deliverAgainBy);
  fs.rmSync(file);
  buyer.disputed({ ...world.agent, iAddress: world.buyer.iAddress }, job.view.id, heard.deliverAgainBy);
  await buyer.idle();
  assert.deepEqual(buyer.lines, []);

  // A file that can't be read just now isn't given up, however long that lasts, and nothing is written over it.
  fs.writeFileSync(file, text);
  fs.chmodSync(file, 0);
  seller.hour = 1;
  seller.disputed(world.agent, job.view.id, heard.deliverAgainBy);
  await seller.idle();
  seller.hour = 9;
  await seller.goOn();
  await seller.goOn();
  assert.deepEqual(seller.waiting().map((w) => w.why), ['SALE_FILE_UNREADABLE']);
  fs.chmodSync(file, 0o600);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  seller.hour = null;
  await seller.goOn();
  assert.equal(await deliveredAgain(job), RED_ROWS);
});

test('Junction41 doesn\'t know the job any more: a second delivery is given up when its day is over', async (t) => {
  const world = await setUp(t);
  const seller = sellerOf(world);
  const { job, heard } = await disputed(world, seller, { now: Date.now() - 23 * HOUR });
  world.j41.before = async (what, id, no) => (no === '2/1' || (what === 'job' && seller.isLost) ? { status: 404, code: 'NOT_FOUND' } : undefined);
  seller.disputed(world.agent, job.view.id, heard.deliverAgainBy);
  await seller.idle();
  seller.isLost = true;
  await seller.goOn();
  assert.equal(savedStep(world, job).step, 'sealed');
  seller.hour = (Date.now() + 2 * HOUR - DAY) / HOUR;
  await seller.goOn();
  assert.deepEqual([savedStep(world, job).step, seller.waiting()], ['over', []]);
});

test('while the buyer\'s complaint is open, the file and the edition are kept however long it lasts', async (t) => {
  const world = await setUp(t);
  const seller = sellerOf(world);
  const { job } = await disputed(world, seller);
  job.view.status = 'disputed';
  const day = 24 * HOUR;
  const at = Date.parse(savedStep(world, job).at);
  const isNeeded = (days) => reviewSales(world.agentDir, new Date(at + days * day)).needed.length === 1 && reviewSales(world.agentDir, new Date(at + days * day)).past.length === 0;
  assert.deepEqual([isNeeded(9.5), reviewSales(world.agentDir, new Date(at + 11 * day)).past.length], [true, 1]);
  for (const days of [7, 7.5, 8.5, 14]) {
    seller.hour = (at + days * day - DAY) / HOUR;
    seller.disputed(world.agent, job.view.id);
    await seller.idle();
  }
  assert.deepEqual([Date.parse(savedStep(world, job).disputedAt), isNeeded(23.5), reviewSales(world.agentDir, new Date(at + 25 * day)).past.length], [at + 14 * day, true, 1]);
  assert.equal(asked(world, job).filter((h) => h === 'job').length, 3, 'once a day');
  assert.deepEqual([seller.lines, savedStep(world, job).step, fs.existsSync(folderOf(world, job))], [[], 'posted', false]);
});
