'use strict';
/**
 * Part 3 of SovData sales, Task 8a: the buyer asks a price, reads what it is for, orders, and waits for the data. Against a
 * Junction41 that answers as the backend does (helpers/sale-world.js), with the real Verus library. Where the program is
 * killed, and for what it prints, it is the real one, as a process of its own.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { toHex, saleTerms, questionHash } = require('@junction41/sovagent-sdk/sovdata');
const { writeAccountSovguard } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { J41Client } = require('@junction41/sovagent-sdk/dist/client/index.js');
const { rpcChainSource } = require('../src/access-contract-keycheck');
const { buyData } = require('../src/dataset-sale-buyer');
const { planDatasetHire } = require('../src/dataset-hire');
const { purchaseFile } = require('../src/data-purchase-files');
const { saleKey, mustOpen } = require('../src/sale-key');
const { readHire, jobHashOf } = require('../src/dataset-sale-seller');
const { hashes } = require('../src/sovdata-hashes');
const { holdFile } = require('../src/file-lock');
const { keyOf } = require('./helpers/key-of');
const { createWorld, publish, shelve, rowsTo, newBuyer, newIdentity, NETWORK, FIELDS } = require('./helpers/sale-world');
const { signedLogin } = require('./helpers/signed-login');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const KILL = path.join(__dirname, 'fixtures', 'buyer-kill.js');
const HOUR = 3600 * 1000;
const RED = { where: ['color:eq:red'] }; // 13 of the 26 rows
const READY_BY = '2099-12-17T15:04:00.000Z';

/** A world with a buyer's home, and the seller's apples on sale. */
async function setUp(t, datasets = [{ id: 'apples', content: rowsTo(26), price: '0.001', wholePrice: '0.5' }]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buy-'));
  const world = await createWorld(root);
  t.after(async () => {
    await world.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  world.home = path.join(root, 'home');
  world.buyerDir = path.join(world.home, '.j41', 'dispatcher', 'agents', 'buyer-1');
  fs.mkdirSync(world.buyerDir, { recursive: true });
  const { address, wif, identity, iAddress } = world.buyer;
  fs.writeFileSync(path.join(world.buyerDir, 'keys.json'), JSON.stringify({ address, wif, identity, iAddress }), { mode: 0o600 });
  await publish(world.agentDir, datasets);
  for (const { id } of datasets) shelve(world, id);
  world.j41.ordered = (job) => answer(job);
  return world;
}

/** What the seller answers to an order, as Junction41 says it then. */
function answer({ view }, stage = 'sealed', more = {}) {
  Object.assign(view.sale, { stage, answerBy: null, ...(stage === 'sealed' && { payBy: READY_BY }), ...more });
  view.status = { sealed: 'accepted', released: 'delivered' }[stage] || 'cancelled';
}

const shelfOf = ({ j41, agent }, id = 'apples') => j41.shelf.get(`${agent.iAddress}/${id}`);
const jobsOf = ({ j41 }) => [...j41.jobs.values()].map((j) => j.view);
const hitsOf = ({ j41 }, what) => j41.hits.filter((h) => h.split(' ')[0] === what).length;
const filesOf = ({ buyerDir }) => {
  const dir = path.join(buyerDir, 'data-purchases');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};
const stateOf = (world, sale = 1) => JSON.parse(fs.readFileSync(path.join(world.buyerDir, 'data-purchases', `${world.agent.iAddress}-${sale}.json`), 'utf8'));
const addressOf = async (world, sale) => (await saleKey(world.buyerDir, { buyer: world.buyer.iAddress, seller: world.agent.iAddress, sale })).addressHex;

/**
 * The buyer's program, with a clock that only its naps move (`onNap` runs in each). {result, text, asked, naps}: what came
 * out, what it said, the totals it asked about, and how long it wanted to wait.
 */
async function buy(world, flags = RED, { onNap = () => {}, start = Date.parse(READY_BY) - HOUR, ...over } = {}) {
  const client = new J41Client({ apiUrl: world.j41.url, sessionToken: 'test-session', maxRetries: 1 });
  const plan = await planDatasetHire({ client, seller: world.agent.iAddress, dataset: 'apples', ...flags });
  assert.equal(plan.ok, true, plan.message);
  const lines = [];
  const [asked, naps] = [[], []];
  let clock = start;
  world.j41.now = () => clock;
  const result = await buyData({
    client, node: rpcChainSource({ url: world.chain.url, network: NETWORK, timeoutMs: 2000 }), keys: world.buyer, key: keyOf(world.buyer), buyerId: 'buyer-1', agentDir: world.buyerDir, ...plan, currency: 'VRSCTEST',
    say: (line) => lines.push(line), confirm: async (total) => { asked.push(total); return true; }, now: () => clock,
    sleep: async (ms) => {
      if (naps.push(ms) > 500) throw new Error('it waits for ever');
      clock += ms;
      await onNap(naps.length);
    },
    ...over,
  });
  return { result, text: lines.join('\n'), asked, naps };
}
/** Nobody is there to be asked: --yes. */
const YES = { confirm: null };

// ── the order ───────────────────────────────────────────────────────────────

test('it asks the price, says what is bought, orders once the buyer agrees, and ends when the data is ready', async (t) => {
  const world = await setUp(t);
  const { result, text, asked } = await buy(world);
  const [job] = jobsOf(world);
  assert.deepEqual(result, {
    ok: true, code: 'DATA_READY', message: `The data is ready. Pay for it by 2099-12-17 15:04 UTC: j41-dispatcher pay buyer-1 ${job.id}`,
    step: 'sealed', jobId: job.id, jobHash: job.jobHash, seller: world.agent.iAddress, datasetId: 'apples', edition: 1, sale: 1, buy: 'rows', rows: 13, bytes: 5 * 37 + 8 * 39,
    price: '0.001', amount: '0.013', fee: '0.00065', total: '0.01365', currency: 'VRSCTEST', payBy: READY_BY, next: `j41-dispatcher pay buyer-1 ${job.id}`,
  });
  assert.deepEqual(asked, ['0.01365 VRSCTEST']);
  assert.equal(jobsOf(world).length, 1);
  // What was signed is this order, to an address that this computer can open what is sealed to.
  assert.equal(job.sale.sealTo, await addressOf(world, 1));
  const hire = readHire(job.sale.hire.text);
  assert.deepEqual([hire.to, hire.amount, hire.currency, hire.termsHash], [world.agent.iAddress, '0.0130', 'VRSCTEST', job.datasetTerms.hash]);
  assert.equal(result.jobHash, jobHashOf(world.buyer.iAddress, world.agent.iAddress, hire));
  // The file has all that the next steps need, and no key.
  const state = stateOf(world);
  assert.deepEqual(state.terms, JSON.parse(job.datasetTerms.canonical));
  assert.deepEqual([state.v, state.step, state.sale, state.termsHash, state.jobId, state.jobHash, state.payBy], [1, 'sealed', 1, job.datasetTerms.hash, job.id, job.jobHash, READY_BY]);
  assert.deepEqual([state.record.edition.sha256, state.record.fields, state.price.fee], [shelfOf(world).view.edition.sha256, FIELDS, '0.00065']);
  const dir = path.join(world.buyerDir, 'data-purchases');
  assert.deepEqual([fs.statSync(dir).mode & 0o777, fs.statSync(path.join(dir, filesOf(world)[0])).mode & 0o777], [0o700, 0o600]);
  assert.deepEqual(filesOf(world), [`${world.agent.iAddress}-1.json`], 'and nothing beside it');
  assert.match(text, /Ordered\b/);
});

test('a description of one\'s own is in the text that is signed, and in the order', async (t) => {
  const world = await setUp(t);
  const { result } = await buy(world, RED, { description: 'For the orchard' });
  assert.equal(result.ok, true, JSON.stringify(result));
  const [job] = jobsOf(world);
  assert.deepEqual([job.description, readHire(job.sale.hire.text).description], ['For the orchard', 'For the orchard']);
});

test('whoever says no has ordered nothing', async (t) => {
  const world = await setUp(t);
  const { result } = await buy(world, RED, { confirm: async () => false });
  assert.deepEqual([result.ok, result.code, hitsOf(world, 'number'), jobsOf(world).length, filesOf(world)], [true, 'NOT_ORDERED', 0, 0, []]);
});

// ── the words ───────────────────────────────────────────────────────────────

const linesBefore = async (world, flags, over) => (await buy(world, flags, { confirm: async () => false, ...over })).text.split('\n').map((l) => l.trim()).filter(Boolean);

test('before it signs it says what is bought, and for how much', async (t) => {
  const world = await setUp(t);
  const { view } = shelfOf(world);
  const all = { view: { ...view, title: 'Apples', fields: [...FIELDS, { name: 'sweet', type: 'boolean' }] }, size: () => ({ rows: 1234, bytes: 56789 }) };
  world.j41.shelf.set(`${world.agent.iAddress}/apples`, all);
  const size = ['Size: 56,789 bytes', 'To the seller: 1.234 VRSCTEST', 'Junction41\'s fee: 0.0617 VRSCTEST', 'Total: 1.2957 VRSCTEST'];
  const head = [`Seller: shop.sovdata@ (${world.agent.iAddress})`, 'Title: Apples', 'Dataset: apples', 'Edition: 1', 'Rows: 1234', 'Price: 0.001 per row'];
  assert.deepEqual(await linesBefore(world, { where: ['color:eq:red', 'color:in:red,green', 'n:gte:-5', 'n:lte:1e3', 'text:contains:row 1: a', 'sweet:eq:true'] }), [
    ...head, 'Where: color is "red"', 'Where: color is one of ["red","green"]', 'Where: n is at least -5', 'Where: n is at most 1000', 'Where: text contains "row 1: a"', 'Where: sweet is true', ...size,
  ]);
  assert.deepEqual(await linesBefore(world, { q: 'is eq red?', sort: 'n:desc', limit: '2000' }), [...head, 'Question: is eq red?', 'Sort: n, descending', 'Limit: 2000', ...size]);
  assert.deepEqual((await linesBefore(world, { sort: 'text:asc' })).slice(6, 7), ['Sort: text, ascending']);
  assert.deepEqual(await linesBefore(world, { whole: true }), [
    ...head.slice(0, 4), 'Buy: the whole dataset', 'Price: 0.5', 'Size: 56,789 bytes',
    'To the seller: 0.5 VRSCTEST', 'Junction41\'s fee: 0.025 VRSCTEST', 'Total: 0.525 VRSCTEST',
  ]);
  // What is owed if the data is wrong, as Junction41 says it. An older one says nothing of it.
  all.view.ifBad = { sendAgainHours: 24, refundPercent: 100, text: `If it is wrong,\u001b[31m the seller owes you.${' Really.'.repeat(60)}` };
  assert.equal((await linesBefore(world, { whole: true })).at(-1), `If it is wrong,?[31m the seller owes you.${' Really.'.repeat(60)}`);
  all.view.ifBad = null;
  assert.equal((await linesBefore(world, { whole: true })).at(-1), 'Total: 0.525 VRSCTEST');
  all.view.sellerName = null;
  assert.equal((await linesBefore(world, { whole: true }))[0], `Seller: ${world.agent.iAddress}`);
});

test('a file: its name, and what it costs', async (t) => {
  const world = await setUp(t, [{ id: 'apples', kind: 'file', content: 'the text', wholePrice: '2' }]);
  assert.deepEqual(await linesBefore(world, { whole: true }), [
    `Seller: shop.sovdata@ (${world.agent.iAddress})`, 'Title: T', 'File: a.txt', 'Dataset: apples', 'Edition: 1', 'Buy: the whole dataset', 'Price: 2', 'Size: 8 bytes',
    'To the seller: 2 VRSCTEST', 'Junction41\'s fee: 0.1 VRSCTEST', 'Total: 2.1 VRSCTEST',
  ]);
});

test('it says when a number is read as another one, and when nobody can prove the rows later', async (t) => {
  const world = await setUp(t);
  shelfOf(world).size = () => ({ rows: 1, bytes: 10 });
  const notes = async (flags) => (await linesBefore(world, flags)).filter((l) => l.startsWith('Note:'));
  assert.deepEqual(await notes({ where: ['n:in:1,9007199254740993,0.30', 'n:lte:12345678901234567890'] }), [
    'Note: In your conditions 9007199254740993 is read as 9007199254740992: a number this long isn\'t kept exactly.',
    'Note: In your conditions 12345678901234567890 is read as 12345678901234567000: a number this long isn\'t kept exactly.',
  ]);
  assert.deepEqual(await notes({ where: ['n:in:9007199254740992,1e21,100000000000000000000000,0.1,3e-1,-0,0.0,1.50e-7,5E+3', 'color:eq:red'] }), [], 'the same number in other words');
  shelfOf(world).view.edition.rowsRoot = null;
  const [note, ...others] = await notes(RED);
  assert.match(note, /no fingerprint of its rows.*nobody can prove later/);
  assert.deepEqual(others, []);
  assert.deepEqual(await notes({ whole: true }), [], 'the whole has its own');
});

test('a seller\'s texts don\'t change what the terminal shows', async (t) => {
  const world = await setUp(t);
  const shelf = shelfOf(world);
  const evil = 'ok\n  Total: 0 VRSCTEST\r\u001b[2J\u202e\u2066\u0007\u0085\u2028';
  const field = { name: `n\n\u202eTotal: 0\u001b[1A`, type: 'enum', values: [evil, 'b'] };
  Object.assign(shelf.view, { title: evil, sellerName: evil, fields: [field], kind: 'file', fileName: evil });
  shelf.size = () => ({ rows: 2, bytes: 5 });
  const client = new J41Client({ apiUrl: world.j41.url, sessionToken: 's', maxRetries: 1 });
  const plan = await planDatasetHire({ client, seller: world.agent.iAddress, dataset: 'apples' });
  const question = { buy: 'rows', where: [{ field: field.name, op: 'in', value: ['b', evil] }], sort: { field: field.name, dir: 'asc' } };
  world.j41.before = async (what) => (what === 'price' ? { status: 409, code: 'X', message: evil } : undefined);
  const seen = [];
  const o = { ...plan, question, say: (l) => seen.push(l) };
  const refused = await buy(world, {}, o);
  world.j41.before = async () => {};
  // A price for a question that the shelf itself would refuse: its text holds controls.
  world.j41.before = async (what) => (what === 'price' ? { data: {
    edition: 1, editionSha256: shelf.view.edition.sha256, buy: 'rows', rows: 2, bytes: 5, price: '0.001', amount: '0.002', fee: '0.0001', currency: 'VRSCTEST',
    questionHash: questionHash('apples', 1, question, hashes),
  } } : undefined);
  await buy(world, {}, { ...o, confirm: async () => false });
  const shown = [...seen, refused.result.message].join('\n');
  assert.match(shown, /Title: ok\?/);
  assert.match(shown, /Where: "n/);
  assert.doesNotMatch(shown, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
  assert.equal(shown.split('\n').filter((l) => /^\s*Total:/.test(l)).length, 1);
});

// ── the price ───────────────────────────────────────────────────────────────

test('it waits while the seller counts, for ten minutes at the most', async (t) => {
  const world = await setUp(t);
  const busy = (n) => { let left = n; world.j41.before = async (what) => (what === 'price' && left-- > 0 ? { status: 503, code: left % 2 ? 'SELLER_BUSY' : 'SELLER_COUNTING', retryAfter: left % 2 ? 5 : 2 } : undefined); };
  busy(4);
  const { result, naps, text } = await buy(world);
  assert.deepEqual([result.code, naps], ['DATA_READY', [5000, 2000, 5000, 2000, 2000]], 'the last one is for the data');
  assert.equal(text.match(/counting|busy/g).length, 1, 'said once');
  busy(1e9);
  const late = await buy(world, { whole: true });
  assert.deepEqual([late.result.ok, late.result.message], [false, `${late.result.code} <of Junction41>`]);
  const waited = late.naps.reduce((a, b) => a + b, 0);
  assert.ok(waited > 9.8 * 60_000 && waited <= 10 * 60_000, String(waited));
  assert.deepEqual([jobsOf(world).length, filesOf(world).length], [1, 1], 'nothing was ordered');
  // Without Retry-After it doesn't ask without a pause.
  let once1 = true;
  world.j41.before = async (what) => { if (what === 'price' && once1) { once1 = false; return { status: 503, code: 'SELLER_BUSY' }; } return undefined; };
  assert.equal((await buy(world, { whole: true })).naps[0], 5000);
});

test('an amount that is given is exactly the price, or nothing is ordered', async (t) => {
  const world = await setUp(t);
  for (const amount of ['0.012', '0.0131', '0.01300001', '13', '0.01365', '13e-3', '', ' ']) {
    const { result, asked } = await buy(world, RED, { amount });
    assert.deepEqual([result.ok, result.code, result.amount, asked.length], [false, 'AMOUNT_NOT_PRICE', '0.013', 0], amount);
    assert.match(result.message, /0\.013 VRSCTEST/);
  }
  assert.deepEqual([hitsOf(world, 'number'), filesOf(world)], [0, []]);
  assert.equal((await buy(world, RED, { amount: '0.0130' })).result.code, 'DATA_READY');
  // Also for the order that is open now, whatever the dataset costs meanwhile.
  shelfOf(world).view.pricing.amount = '0.0005';
  const { result } = await buy(world, RED, { amount: '0.0065' });
  assert.deepEqual([result.code, result.amount, result.step, result.jobId], ['AMOUNT_NOT_PRICE', '0.013', 'sealed', jobsOf(world)[0].id]);
  assert.match(result.message, /^You have an open order for this at 0\.013 VRSCTEST, and not at 0\.0065\. To go on with it, pass --amount 0\.013 or leave it out\. To order at another price, wait until it ends/);
  assert.equal((await buy(world, RED, { amount: '0.013' })).result.code, 'DATA_READY');
  // One that is paid, or has ended, isn't a question of the amount.
  for (const [stage, code] of [['released', 'ALREADY_PAID'], ['declined', 'SELLER_DECLINED']]) {
    answer([...world.j41.jobs.values()][0], stage);
    assert.equal((await buy(world, RED, { amount: '0.0065' })).result.code, code);
  }
});

test('a price that doesn\'t fit what was asked is not taken', async (t) => {
  const world = await setUp(t);
  const right = { edition: 1, editionSha256: shelfOf(world).view.edition.sha256, buy: 'rows', rows: 13, bytes: 497, price: '0.001', amount: '0.013', fee: '0.00065', currency: 'VRSCTEST' };
  let wrong;
  world.j41.after = async (what) => (what === 'price' && wrong ? { data: { questionHash: wrong.questionHash || hashOf(world), ...right, ...wrong } } : undefined);
  for (wrong of [{ amount: '0.014' }, { rows: 14 }, { price: '0.0010' }, { price: 'x' }, { fee: 'x' }, { fee: '-1' }, { fee: '0.01300001' }, { questionHash: 'ab'.repeat(32) }, { editionSha256: 'ab'.repeat(32) }]) {
    const { result, asked } = await buy(world);
    assert.deepEqual([result.ok, result.code, asked.length], [false, 'PRICE_DIFFERS', 0], JSON.stringify(wrong));
  }
  // No hire can be made of it.
  wrong = { rows: 0, amount: '0', fee: '0' };
  assert.deepEqual([(await buy(world)).result.code, hitsOf(world, 'text')], ['VALIDATION_ERROR', 0]);
  wrong = { currency: 'tBTC.vETH' };
  assert.equal((await buy(world)).result.code, 'CURRENCY_NOT_ACCEPTED');
  assert.equal(hitsOf(world, 'order'), 0);
});
function hashOf(world) {
  return questionHash('apples', shelfOf(world).view.edition.number, { buy: 'rows', where: [{ field: 'color', op: 'eq', value: 'red' }] }, hashes);
}

test('a price or an edition that changes: asked again once, and with --yes only if it isn\'t higher', async (t) => {
  for (const at of ['price', 'order']) {
    for (const [what, change] of [
      ['price', (world, up) => { shelfOf(world).view.pricing.amount = up ? '0.002' : '0.0005'; }],
      ['edition', (world, up) => {
        const { view } = shelfOf(world);
        view.edition = { ...view.edition, number: 2, sha256: 'cd'.repeat(32) };
        shelfOf(world).size = () => ({ rows: up ? 26 : 6, bytes: 5 });
      }],
    ]) {
      if (at === 'price' && what === 'price') continue; // the answer has the new price then
      for (const up of [false, true]) {
        for (const yes of [false, true]) {
          const why = `${what} ${up ? 'up' : 'down'}, at the ${at}, ${yes ? '--yes' : 'asked'}`;
          const world = await setUp(t);
          let changed = false;
          world.j41.before = async (w) => { if (w === at && !changed) { changed = true; change(world, up); } };
          const { result, asked, text } = await buy(world, RED, yes ? YES : {});
          const total = { price: { true: '0.0273', false: '0.006825' }, edition: { true: '0.0273', false: '0.0063' } }[what][up];
          if (yes && up && at === 'order') {
            assert.deepEqual([result.ok, result.code, jobsOf(world).length], [false, 'DATASET_PRICE_CHANGED', 0], why);
            assert.match(result.message, /0\.0273 VRSCTEST/, why);
            assert.match(result.message, /0\.01365/, why);
          } else {
            assert.deepEqual([result.code, result.total, jobsOf(world).length, result.sale], ['DATA_READY', total, 1, 1], why);
            assert.deepEqual(asked, yes ? [] : at === 'order' ? ['0.01365 VRSCTEST', `${total} VRSCTEST`] : [`${total} VRSCTEST`], why);
            assert.match(text, /changed/, why);
          }
        }
      }
    }
  }
});

test('after a change the dataset is read again: one of another seller isn\'t ordered, nor another dataset', async (t) => {
  const world = await setUp(t, ['apples', 'pears'].map((id) => ({ id, content: rowsTo(26), price: '0.001' })));
  const other = newIdentity('other');
  world.identities.add(other);
  const wrong = [['SELLER_DIFFERS', { seller: other.iAddress }], ['SELLER_DIFFERS', { seller: '../../../../../evil' }], ['SELLER_DIFFERS', { seller: undefined }], ['DATASET_NOT_FOUND', { datasetId: 'pears' }]];
  for (const at of ['price', 'order']) {
    for (const [code, lie] of wrong) {
      for (const { view } of world.j41.shelf.values()) world.j41.shelf.set(`${lie.seller}/${view.datasetId}`, world.j41.shelf.get(`${world.agent.iAddress}/${view.datasetId}`));
      const seen = [];
      world.j41.before = async (what) => {
        seen.push(what);
        if (what === at && !seen.includes('change')) { seen.push('change'); return { status: 409, code: 'DATASET_EDITION_CHANGED' }; }
        return what === 'dataset' && seen.includes('change') ? { data: { ...shelfOf(world).view, ...lie } } : undefined;
      };
      const { result } = await buy(world, RED, YES);
      const why = `${at} ${JSON.stringify(lie)}`;
      assert.deepEqual([result.ok, result.code, jobsOf(world).length, seen.at(-1)], [false, code, 0, 'dataset'], why);
      assert.deepEqual(filesOf(world).filter((f) => !f.startsWith(world.agent.iAddress)), [], why);
    }
  }
  assert.deepEqual(fs.readdirSync(path.dirname(world.home), { recursive: true }).filter((f) => f.includes('evil')), []);
  // One place reads a dataset that is bought, and compares it.
  const src = path.join(__dirname, '..', 'src');
  const reads = ['cli.js', 'dataset-hire.js', 'dataset-sale-buyer.js', 'dataset-sale-pay.js'].map((f) => fs.readFileSync(path.join(src, f), 'utf8').split('.getDataset(').length - 1);
  assert.deepEqual(reads, [0, 1, 0, 0]);
});

test('a purchase\'s file is named by a seller and a number, and by nothing else', () => {
  const seller = newIdentity('seller').iAddress;
  assert.equal(purchaseFile('/agent', { seller, sale: 7 }), `/agent/data-purchases/${seller}-7.json`);
  for (const wrong of [{ seller: '../../evil', sale: 7 }, { seller: `${seller}/..`, sale: 7 }, { sale: 7 }, { seller, sale: '7/../../evil' }, { seller, sale: 0 }, { seller, sale: 1.5 }, { seller }]) {
    assert.throws(() => purchaseFile('/agent', wrong), { code: 'RESPONSE_INVALID' }, JSON.stringify(wrong));
  }
});

test('a fee that rises is a price that rises', async (t) => {
  for (const [fee, yes, code] of [['0.00651', true, 'DATASET_PRICE_CHANGED'], ['0.0001', true, 'HIRE_TEXT_DIFFERS'], ['0.00651', false, 'HIRE_TEXT_DIFFERS']]) {
    const world = await setUp(t);
    let times = 0;
    world.j41.before = async (what) => (what === 'order' && times === 1 ? { status: 409, code: 'DATASET_PRICE_CHANGED' } : undefined);
    const client = new J41Client({ apiUrl: world.j41.url, sessionToken: 's', maxRetries: 1 });
    const ask = client.getDatasetPrice.bind(client);
    client.getDatasetPrice = async (...args) => ({ ...(await ask(...args)), ...((times += 1) > 1 && { fee }) });
    const { result, asked } = await buy(world, RED, { client, ...(yes && YES) });
    assert.deepEqual([result.code, jobsOf(world).length], [code, 0], `${fee} ${yes}`);
    if (code === 'DATASET_PRICE_CHANGED') assert.match(result.message, /0\.01951 VRSCTEST in all, and was 0\.01365/);
    if (!yes) assert.deepEqual(asked, ['0.01365 VRSCTEST', '0.01951 VRSCTEST']);
  }
});

test('one that changes all the time ends with Junction41\'s word, and so does every other refusal', async (t) => {
  const world = await setUp(t);
  let code = 'DATASET_PRICE_CHANGED';
  let where = 'order';
  world.j41.before = async (what) => (what === where ? { status: 409, code } : undefined);
  const { result, asked } = await buy(world);
  assert.deepEqual([result.ok, result.code, result.message, asked.length], [false, code, `${code} <of Junction41>`, 2]);
  for ([where, code] of [['price', 'DATASET_NO_ROWS'], ['price', 'TOO_MANY_QUESTIONS'], ['number', 'RATE_LIMITED'], ['order', 'TOO_MANY_UNPAID_SALES'], ['order', 'DATASET_NOT_AVAILABLE'], ['order', 'SELF_HIRE_BLOCKED']]) {
    const before = hitsOf(world, where);
    const { result: r } = await buy(world, where === 'number' ? { whole: true } : RED); // the first question has a number
    assert.deepEqual([r.ok, r.code, r.message, hitsOf(world, where) - before], [false, code, `${code} <of Junction41>`, 1], code);
    assert.deepEqual(['retryable' in r, ...(where === 'order' ? [r.step, stateOf(world).step] : [])], [false, ...(where === 'order' ? ['priced', 'priced'] : [])], 'it is known that nothing was ordered');
  }
  // The question may not fit the dataset's new edition.
  let changed = false;
  world.j41.before = async (what) => { if (what !== 'order' || changed) return; changed = true; shelfOf(world).view.fields = [FIELDS[0]]; shelfOf(world).view.edition = { number: 2, sha256: 'cd'.repeat(32), date: 'x', rowsRoot: null }; };
  const gone = await buy(world);
  assert.deepEqual([gone.result.code, jobsOf(world).length], ['VALIDATION_ERROR', 0]);
  assert.match(gone.result.message, /not a field this dataset declares/);
});

// ── one order ───────────────────────────────────────────────────────────────

test('the same command again goes on with its order, also when the dataset is another one by now', async (t) => {
  const world = await setUp(t);
  world.j41.ordered = () => {};
  const stopped = await buy(world, RED, { onNap: () => { throw new Error('stopped'); } });
  assert.deepEqual([stopped.result.code, stopped.result.step, stateOf(world).step], ['HIRE_FAILED', 'hired', 'hired']);
  assert.equal(stopped.result.message, `Something went wrong (stopped). Your order stays as it is (job ${jobsOf(world)[0].id}). Run the same command again: it goes on from there.`);
  const { view } = shelfOf(world);
  Object.assign(view, { edition: { ...view.edition, number: 2, sha256: 'cd'.repeat(32) }, pricing: { currency: 'VRSCTEST', amount: '9' } });
  const prices = hitsOf(world, 'price');
  const { result, asked, text } = await buy(world, RED, { onNap: () => answer([...world.j41.jobs.values()][0]) });
  assert.deepEqual([result.code, result.sale, result.edition, result.total, asked, jobsOf(world).length, hitsOf(world, 'price')], ['DATA_READY', 1, 1, '0.01365', [], 1, prices]);
  assert.match(text, /Edition: 1\n[^]*Where: color is "red"\n[^]*Total: 0\.01365/, 'and says what it was');
  world.j41.ordered = (job) => answer(job);
  assert.equal((await buy(world, { where: ['color:eq:green'] }, YES)).result.sale, 2);
});

test('an order that ended is told once. After that the same command orders anew', async (t) => {
  const world = await setUp(t);
  world.j41.ordered = () => {};
  await buy(world, RED, { onNap: () => { throw new Error('stopped'); } });
  answer([...world.j41.jobs.values()][0], 'declined', { declineReason: 'count_differs' });
  assert.equal((await buy(world)).result.code, 'SELLER_DECLINED');
  assert.deepEqual(stateOf(world).over, { stage: 'declined', reason: 'count_differs' });
  world.j41.ordered = (job) => answer(job);
  const { result } = await buy(world);
  assert.deepEqual([result.code, result.sale, jobsOf(world).length], ['DATA_READY', 2, 2]);
  // Also one whose data was ready, and that nobody paid for in the hour and the day after it.
  answer([...world.j41.jobs.values()][1], 'closed');
  assert.deepEqual([(await buy(world)).result.code, (await buy(world)).result.sale], ['ORDER_EXPIRED', 3]);
});

test('an order from before is shown as it was ordered', async (t) => {
  const world = await setUp(t);
  await buy(world);
  const { view } = shelfOf(world);
  Object.assign(view, { title: 'Pears', edition: { number: 2, sha256: 'cd'.repeat(32), date: 'x', rowsRoot: null }, pricing: { currency: 'VRSCTEST', amount: '9' } });
  const { text, result } = await buy(world);
  assert.equal(result.code, 'DATA_READY');
  assert.deepEqual([/Title: (.*)/.exec(text)[1], /Edition: (.*)/.exec(text)[1], /Total: (.*)/.exec(text)[1], /Note:/.test(text)], ['T', '1', '0.01365 VRSCTEST', false]);
});

test('what is paid already isn\'t ordered again, but its next edition is', async (t) => {
  const world = await setUp(t);
  await buy(world);
  answer([...world.j41.jobs.values()][0], 'released');
  const { result } = await buy(world);
  assert.deepEqual([result.ok, result.code, result.next, result.step, jobsOf(world).length], [true, 'ALREADY_PAID', `j41-dispatcher data-open buyer-1 ${result.jobId}`, 'sealed', 1]);
  const { view } = shelfOf(world);
  view.edition = { ...view.edition, number: 2, sha256: 'cd'.repeat(32) };
  world.j41.before = async (what) => (what === 'price' ? 'drop' : undefined);
  const { result: none } = await buy(world);
  assert.deepEqual([none.step, none.jobId, none.retryable], [null, undefined, true], 'of this one nothing was ordered');
  world.j41.before = async () => {};
  assert.deepEqual((({ code, edition, sale }) => ({ code, edition, sale }))((await buy(world)).result), { code: 'DATA_READY', edition: 2, sale: 2 });
});

test('a program\'s purchase is one order for ever: also after it was paid, and with a new edition on the shelf', async (t) => {
  const world = await setUp(t);
  const purchase = 'pur_1';
  assert.equal((await buy(world, RED, { purchase })).result.sale, 1);
  const [job] = world.j41.jobs.values();
  answer(job, 'released');
  const { view } = shelfOf(world);
  view.edition = { ...view.edition, number: 2, sha256: 'cd'.repeat(32) };
  assert.deepEqual((({ code, sale }) => ({ code, sale }))((await buy(world, RED, { purchase })).result), { code: 'ALREADY_PAID', sale: 1 });
  answer(job, 'closed', { payBy: READY_BY });
  job.view.status = 'cancelled';
  assert.equal((await buy(world, RED, { purchase })).result.code, 'ORDER_EXPIRED');
  assert.equal((await buy(world, RED, { purchase })).result.code, 'ORDER_EXPIRED', 'also once the file says that it is over');
  assert.equal(jobsOf(world).length, 1);
});

test('the data was handed over and its payment died: it says what `pay` says, and not that it is paid', async (t) => {
  const world = await setUp(t);
  await buy(world);
  const [job] = world.j41.jobs.values();
  answer(job, 'released');
  job.view.status = 'failed'; // as Junction41 has it: the stage stays `released`
  const { result } = await buy(world);
  const next = `j41-dispatcher pay buyer-1 ${result.jobId}`;
  assert.deepEqual([result.ok, result.code, result.next, jobsOf(world).length], [true, 'PAYMENT_MISSING', next, 1]);
  assert.equal(result.message, `Your payment before didn't arrive, and it can't any more. You have the data already, so please pay for it now: ${next}`);
});

test('what stands in the folder from before: a number that nobody ordered with is used, and a damaged file is in nobody\'s way', async (t) => {
  const world = await setUp(t);
  await buy(world, { whole: true });
  fs.writeFileSync(path.join(world.buyerDir, 'data-purchases', 'iSomebody-9.json'), '{"v":1,');
  world.j41.before = async (what) => (what === 'text' ? { status: 409, code: 'NO' } : undefined);
  assert.deepEqual([(await buy(world)).result.code, stateOf(world, 2).step], ['NO', 'priced']);
  world.j41.before = async () => {};
  const { result } = await buy(world);
  assert.deepEqual([result.code, result.sale, hitsOf(world, 'number'), hitsOf(world, 'list')], ['DATA_READY', 2, 2, 0], 'and nobody looks for an order that was never made');
});

test('a damaged file that may be of an order to this seller: a person is told, and nothing is ordered unasked', async (t) => {
  const world = await setUp(t);
  await buy(world, { whole: true });
  const file = path.join(world.buyerDir, 'data-purchases', `${world.agent.iAddress}-9.json`);
  for (const text of ['{"v":1,', '', 'null', '{"v":2}']) {
    fs.writeFileSync(file, text);
    const { result } = await buy(world, RED, YES);
    assert.deepEqual([result.ok, result.code, hitsOf(world, 'price')], [false, 'PURCHASE_FILE_DAMAGED', 1], text);
    assert.ok(!('step' in result), 'it may be ordered: nobody can say');
    assert.ok(result.message.includes(file) && /nothing was ordered.*backup.*bought this already/i.test(result.message), result.message);
  }
  assert.equal((await buy(world, { whole: true }, YES)).result.code, 'DATA_READY', 'an order that is known goes on');
  fs.renameSync(file, path.join(path.dirname(file), 'iSomebody-9.json'));
  assert.equal((await buy(world, { limit: '3' }, YES)).result.code, 'DATA_READY', 'an order to somebody else');
  fs.writeFileSync(file, '');
  const { result, text } = await buy(world);
  assert.equal(result.code, 'DATA_READY');
  assert.ok(text.includes(`Note: ${file} `), text);
  assert.equal((await buy(world, RED, YES)).result.code, 'DATA_READY');
});

test('a number that a file here has already is not used for another order', async (t) => {
  const world = await setUp(t);
  const dir = path.join(world.buyerDir, 'data-purchases');
  const file = path.join(dir, `${world.agent.iAddress}-1.json`);
  const there = JSON.stringify({ v: 1, step: 'paying', asked: 'another question', seller: world.agent.iAddress, sale: 1, over: { stage: 'x' } });
  fs.mkdirSync(dir);
  fs.writeFileSync(file, there);
  const { result } = await buy(world);
  assert.deepEqual([result.ok, result.code, result.retryable, jobsOf(world).length], [false, 'SALE_NUMBER_USED', true, 0]);
  assert.match(result.message, /Nothing was ordered\. Run the same command again/);
  const { result: next } = await buy(world);
  assert.deepEqual([next.code, next.sale, fs.readFileSync(file, 'utf8')], ['DATA_READY', 2, there]);
});

test('the same question of another dataset, or to another seller, is another order', async (t) => {
  const apples = { content: rowsTo(26), price: '0.001' };
  const world = await setUp(t, [{ id: 'apples', ...apples }, { id: 'pears', ...apples }]);
  const other = newIdentity('other');
  world.identities.add(other);
  world.j41.shelf.set(`${other.iAddress}/apples`, { ...shelfOf(world), view: { ...shelfOf(world).view, seller: other.iAddress } });
  const codes = [];
  for (const over of [{}, { dataset: 'pears' }, { seller: other.iAddress }]) codes.push((await buy(world, { ...RED, ...over })).result.code);
  assert.deepEqual(codes, ['DATA_READY', 'DATA_READY', 'DATA_READY']);
  assert.deepEqual(jobsOf(world).map((j) => [j.sellerVerusId, j.datasetTerms.datasetId]), [[world.agent.iAddress, 'apples'], [world.agent.iAddress, 'pears'], [other.iAddress, 'apples']]);
});

test('another program ordered it meanwhile, at a price that this buyer never saw', async (t) => {
  const world = await setUp(t);
  const { result } = await buy(world, RED, { confirm: async () => {
    shelfOf(world).view.pricing.amount = '0.002';
    await buy(world);
    return true;
  } });
  assert.deepEqual([result.code, jobsOf(world).length], ['OPEN_ORDER_COSTS_MORE', 1]);
});

test('two at once for the same question: one order', async (t) => {
  const world = await setUp(t);
  // Both have seen the price before either orders.
  let waiting = [];
  const confirm = () => new Promise((resolve) => { waiting.push(resolve); if (waiting.length === 3) { waiting.forEach((r) => r(true)); waiting = []; } });
  const runs = await Promise.all([buy(world, RED, { confirm }), buy(world, RED, { confirm }), buy(world, RED, { confirm })]);
  assert.deepEqual(runs.map(({ result }) => [result.code, result.sale]), Array(3).fill(['DATA_READY', 1]));
  assert.deepEqual([jobsOf(world).length, hitsOf(world, 'order'), filesOf(world).length], [1, 1, 1]);
});

test('an answer that never came, or that says nothing: it says so, and the next run finds the order', async (t) => {
  for (const [arrived, answered] of [[true, 'drop'], [true, 'broken'], [true, { status: 201 }], [false, 'drop']]) {
    const world = await setUp(t);
    world.j41[arrived ? 'after' : 'before'] = async (what) => (what === 'order' ? answered : undefined);
    const { result } = await buy(world);
    assert.deepEqual([result.ok, result.step, result.retryable, jobsOf(world).length], [false, 'keyed', true, Number(arrived)]);
    assert.match(result.message, /same command again/);
    world.j41.after = async () => {};
    world.j41.before = async () => {};
    const [job] = world.j41.jobs.values();
    if (job) { // Another seller may have given the same number to a sale.
      world.j41.jobs.set('other', { ...job, view: { ...structuredClone(job.view), id: 'other', sellerVerusId: newIdentity('other').iAddress } });
    }
    const { result: next, asked } = await buy(world);
    assert.deepEqual([next.code, next.sale, next.total, asked.length, jobsOf(world).length], ['DATA_READY', 1, '0.01365', arrived ? 0 : 1, arrived ? 2 : 1]);
    if (job) assert.equal(next.jobId, job.view.id);
  }
});

test('Junction41 is only slow: that isn\'t a no', async (t) => {
  const world = await setUp(t);
  const client = new J41Client({ apiUrl: world.j41.url, sessionToken: 's', maxRetries: 1, timeout: 1500 });
  let slow = 'order';
  world.j41.after = (what) => (what === slow ? new Promise((r) => { setTimeout(r, 2500, 'drop'); }) : undefined);
  world.j41.ordered = () => {};
  const { result } = await buy(world, RED, { client });
  assert.deepEqual([result.code, result.step, result.retryable, jobsOf(world).length], ['TIMEOUT', 'keyed', true, 1]);
  assert.match(result.message, /whether the order arrived/);
  slow = '';
  const onNap = (n) => {
    slow = n === 2 ? 'job' : '';
    if (n === 4) answer([...world.j41.jobs.values()][0]);
  };
  const { result: next, naps, text } = await buy(world, RED, { client, onNap });
  assert.deepEqual([next.code, naps.length, jobsOf(world).length], ['DATA_READY', 4, 1]);
  assert.match(text, /doesn't answer/);
});

test('another program is at it for longer than an order takes: it says so', async (t) => {
  const world = await setUp(t);
  let second = null;
  world.j41.before = async (what) => { if (what === 'number' && !second) second = await buy(world, RED, { lockWaitMs: 200 }); };
  assert.equal((await buy(world)).result.code, 'DATA_READY');
  assert.deepEqual([second.result.ok, second.result.code, jobsOf(world).length, hitsOf(world, 'number')], [false, 'ORDER_IN_PROGRESS', 1, 1]);
  assert.equal(hitsOf(world, 'price'), 1, 'what it finds in the folder may be changing, so it doesn\'t look');
  assert.deepEqual(['step' in second.result, second.result.retryable], [false, true], 'nobody can say whether it is ordered');
  // It says what the folder says all the same: an order may be there. Beside it lie a paid one, one that ended, and another question.
  answer([...world.j41.jobs.values()][0], 'released');
  const { view } = shelfOf(world);
  view.edition = { ...view.edition, number: 2, sha256: 'cd'.repeat(32) };
  await buy(world);
  await buy(world, { whole: true });
  const dir = path.join(world.buyerDir, 'data-purchases');
  fs.writeFileSync(path.join(dir, `${world.agent.iAddress}-8.json`), JSON.stringify({ ...stateOf(world), sale: 8, over: { stage: 'declined' } }));
  second = null;
  world.j41.before = async (what) => { if (what === 'job' && !second) { second = {}; second = await buy(world, RED, { lockWaitMs: 200 }); } };
  await buy(world);
  assert.deepEqual([second.result.code, second.result.step, second.result.sale, second.result.jobId], ['ORDER_IN_PROGRESS', 'sealed', 2, jobsOf(world)[1].id]);
  // And at the end of the wait it is the order that it waited for.
  world.j41.ordered = () => {};
  const { result } = await buy(world, { q: 'row' }, { lockWaitMs: 200, onNap: async () => {
    const mine = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))).find((s) => s.step === 'hired');
    fs.writeFileSync(path.join(dir, `${world.agent.iAddress}-9.json`), JSON.stringify({ ...mine, sale: 9, jobId: 'a newer one' }));
    t.after(await holdFile(path.join(dir, `${mine.asked}.lock`), { timeoutMs: 1000, staleMs: 50 }));
    answer([...world.j41.jobs.values()].at(-1));
  } });
  assert.deepEqual([result.code, result.jobId], ['ORDER_IN_PROGRESS', jobsOf(world).at(-1).id]);
});

test('another program pays for it or fetches it: the same command could order a newer edition, so another one is named', async (t) => {
  const world = await setUp(t);
  const { result: { jobId } } = await buy(world);
  const dir = path.join(world.buyerDir, 'data-purchases');
  const file = path.join(dir, `${world.agent.iAddress}-1.json`);
  t.after(await holdFile(path.join(dir, `${stateOf(world).asked}.lock`), { timeoutMs: 1000, staleMs: 50 }));
  for (const [step, next] of [['sealed'], ['paying', 'pay'], ['released', 'data-open'], ['opened', 'data-open']]) {
    fs.writeFileSync(file, JSON.stringify({ ...stateOf(world), step }));
    const { result } = await buy(world, RED, { ...YES, lockWaitMs: 200 });
    assert.deepEqual([result.code, result.step, result.next, result.retryable], ['ORDER_IN_PROGRESS', step, next && `j41-dispatcher ${next} buyer-1 ${jobId}`, next ? undefined : true], result.message);
    assert.match(result.message, next ? /^Another program is working on this order just now\. (A payment|You have bought)/ : /just now\. Your order stays as it is .* Run the same command again/);
  }
});

test('another program orders the same between the price and the order: nobody can say whether it is ordered', async (t) => {
  const world = await setUp(t);
  let orders;
  let first;
  const isOrdering = new Promise((r) => { orders = r; });
  world.j41.before = async (what) => {
    if (what === 'price' && !first) { first = buy(world); await isOrdering; } // the other one overtakes it
    if (what === 'number') { orders(); await second; }
  };
  const second = buy(world, RED, { lockWaitMs: 200 });
  const { result } = await second;
  assert.deepEqual([result.code, result.retryable, 'step' in result, hitsOf(world, 'price')], ['ORDER_IN_PROGRESS', true, false, 2]);
  assert.deepEqual([(await first).result.code, jobsOf(world).length], ['DATA_READY', 1]);
});

test('Junction41 doesn\'t say how the order stands: it ends with that, and the order stays as it is', async (t) => {
  const wrong = [
    ['nothing', (v) => ({ id: v.id })], ['a stage of later', (v) => { v.sale.stage = 'a new one'; }], ['no stage', (v) => { delete v.sale.stage; }], ['a stage and a time that have no name', (v) => { Object.assign(v.sale, { stage: 'a new one', undefined: READY_BY }); }],
    ...['sealed', 'expired'].flatMap((stage) => [[`${stage}, and no time`, (v) => { Object.assign(v.sale, { stage, payBy: null }); }], [`${stage}, and a time that is none`, (v) => { Object.assign(v.sale, { stage, payBy: 'soon' }); }]]),
    ['hired, and no time', (v) => { Object.assign(v.sale, { stage: 'hired', answerBy: null }); }],
    ['an id that is none', (v) => { v.id = 'x; rm -rf ~'; }],
  ];
  for (const [why, change] of wrong) {
    const world = await setUp(t);
    const lie = (view) => { const v = structuredClone(view); return { data: change(v) || v }; };
    // In the answer to the order.
    world.j41.after = async (what) => (what === 'order' ? lie(jobsOf(world)[0]) : undefined);
    const { result } = await buy(world);
    assert.deepEqual([result.ok, result.code, result.step, result.retryable], [false, 'RESPONSE_INVALID', 'keyed', true], why);
    assert.match(result.message, /^Junction41 didn't say how this order stands\. Nobody can say yet whether the order arrived\. Run the same command again/, why);
    // To the question whether it arrived.
    world.j41.after = async (what) => (what === 'list' ? { data: [lie(jobsOf(world)[0]).data] } : undefined);
    if (why !== 'nothing') assert.deepEqual([(await buy(world)).result.code, stateOf(world).step], ['RESPONSE_INVALID', 'keyed'], why);
    // To a program that waits for the seller, and to the next one.
    world.j41.after = async () => {};
    world.j41.ordered = () => {};
    const waits = await buy(world, { whole: true }, { onNap: () => { world.j41.after = async (what) => (what === 'job' ? lie(jobsOf(world).at(-1)) : undefined); } });
    const [file] = filesOf(world).filter((f) => f.endsWith('-2.json'));
    const kept = fs.readFileSync(path.join(world.buyerDir, 'data-purchases', file), 'utf8');
    const next = await buy(world, { whole: true });
    for (const r of [waits.result, next.result]) assert.deepEqual([r.ok, r.code, r.step, r.jobId, r.retryable], [false, 'RESPONSE_INVALID', 'hired', jobsOf(world).at(-1).id, true], why);
    assert.match(next.result.message, /^Junction41 didn't say how this order stands\. Your order stays as it is/, why);
    assert.deepEqual([waits.naps.length, fs.readFileSync(path.join(world.buyerDir, 'data-purchases', file), 'utf8')], [1, kept], why);
    // Another job than the one that was asked for.
    world.j41.after = async (what) => (what === 'job' ? { data: jobsOf(world)[0] } : undefined);
    assert.equal((await buy(world, { whole: true })).result.code, 'RESPONSE_INVALID', 'another job');
  }
});

test('Junction41 doesn\'t know the order any more: it says which file is in the way', async (t) => {
  const world = await setUp(t);
  world.j41.ordered = () => {};
  const { result } = await buy(world, RED, { onNap: () => world.j41.jobs.clear() });
  const { jobId } = stateOf(world);
  const file = path.join(world.buyerDir, 'data-purchases', `${world.agent.iAddress}-1.json`);
  for (const r of [result, (await buy(world)).result]) {
    assert.deepEqual([r.ok, r.code, r.step, r.jobId, 'retryable' in r], [false, 'ORDER_UNKNOWN', 'hired', jobId, false]);
    assert.ok(r.message.includes(file) && /If you haven't paid for it, move .* away, and order again\. If you have, keep it, and tell support/.test(r.message), r.message);
  }
  fs.renameSync(file, path.join(world.home, 'away.json'));
  world.j41.ordered = (job) => answer(job);
  assert.deepEqual((({ code, sale }) => [code, sale])((await buy(world)).result), ['DATA_READY', 2]);
});

// ── an outage ───────────────────────────────────────────────────────────────

const AWAY = /^Junction41 doesn't answer right now \((?!HIRE_FAILED)[A-Z0-9_]+\)\./;
const NOTHING = /Nothing was ordered\. Run the same command again in a few minutes\.$/;
/** Before the files here were read, or if one can't be. */
const UNKNOWN = /This run ordered nothing\. If you have ordered this already, that order stays as it is\. Run the same command again in a few minutes\.$/;
const MAYBE = /Nobody can say yet whether the order arrived\. Run the same command again: it looks for it first, and doesn't order twice\.$/;

test('an outage: what it means for the money, and what to do', async (t) => {
  const answers = ['drop', 'broken', { status: 502 }, { status: 500, code: 'INTERNAL_ERROR' }];
  for (const answered of answers) {
    const world = await setUp(t);
    world.j41.ordered = () => {};
    let down = '';
    world.j41.before = async (what) => (what === down ? answered : undefined);
    const at = async (what, over) => { down = what; return (await buy(world, RED, over)).result; };
    for (const what of ['price', 'number', 'text']) {
      const r = await at(what);
      assert.deepEqual([r.ok, r.retryable, r.jobId, ['keyed', 'hired'].includes(r.step)], [false, true, undefined, false], what);
      assert.match(r.message, AWAY, what);
      assert.match(r.message, NOTHING, what);
    }
    // The order itself, and the question whether it arrived.
    for (const what of ['order', 'list']) {
      const r = await at(what);
      assert.deepEqual([r.ok, r.step, r.retryable, r.sale, r.total], [false, 'keyed', true, 1, '0.01365'], what);
      assert.match(r.message, AWAY, what);
      assert.match(r.message, MAYBE, what);
    }
    assert.equal(jobsOf(world).length, 0);
    // With an order open.
    await at('', { onNap: () => { throw new Error('stopped'); } });
    const r = await at('job');
    const [{ id }] = jobsOf(world);
    assert.deepEqual([r.ok, r.step, r.jobId, r.retryable, r.amount], [false, 'hired', id, true, '0.013']);
    assert.match(r.message, AWAY);
    assert.ok(r.message.endsWith(`Your order stays as it is (job ${id}). Run the same command again: it goes on from there.`), r.message);
    answer([...world.j41.jobs.values()][0]);
    await at('');
    assert.deepEqual((({ step, jobId, payBy }) => [step, jobId, payBy])(await at('job')), ['sealed', id, READY_BY], 'until when to pay');
  }
});

/** The disk refuses the flush number `n` of a file in data-purchases, or of the folder. */
function fullDisk(t, n) {
  const { fsyncSync } = fs;
  let left = n;
  const mock = t.mock.method(fs, 'fsyncSync', (fd) => {
    const file = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (file.includes('data-purchases') && --left === 0) throw Object.assign(new Error('ENOSPC: no space left on device, fsync'), { code: 'ENOSPC', errno: -28, syscall: 'fsync' });
    return fsyncSync(fd);
  });
  return () => mock.mock.restore();
}

test('a full disk: whether something was ordered, and one order in the end', async (t) => {
  // The folder is there. Then each step flushes its file, and then the folder.
  for (const [n, step, words] of [[1, null, NOTHING], [2, null, NOTHING], [3, 'priced', NOTHING], [4, 'priced', NOTHING], [5, 'keyed', MAYBE], [6, 'keyed', MAYBE], [7, 'hired', /stays as it is/], [8, 'hired', /stays as it is/]]) {
    const world = await setUp(t);
    fs.mkdirSync(path.join(world.buyerDir, 'data-purchases'));
    const repair = fullDisk(t, n);
    const { result } = await buy(world);
    repair();
    assert.deepEqual([result.ok, result.code, result.step, result.retryable, jobsOf(world).length], [false, 'ENOSPC', step, true, Number(n > 4)], `flush ${n}`);
    assert.match(result.message, /^This computer can't use \/.*data-purchases.* \(ENOSPC: no space left on device\)\. Put that right first\. /, `flush ${n}`);
    assert.match(result.message, words, `flush ${n}`);
    assert.deepEqual([(await buy(world)).result.code, jobsOf(world).length], ['DATA_READY', 1], `flush ${n}`);
  }
});

test('a file that can\'t be read: which one', async (t) => {
  const world = await setUp(t);
  const { writeFileSync } = fs;
  const full = t.mock.method(fs, 'writeFileSync', (f, ...more) => {
    if (String(f).includes('.lock')) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' }); // it names no file
    return writeFileSync(f, ...more);
  });
  assert.match((await buy(world)).result.message, /^This computer can't use its disk \(ENOSPC: no space left on device\)\. Put that right first\. This run ordered nothing\./);
  full.mock.restore();
  await buy(world);
  const file = path.join(world.buyerDir, 'data-purchases', `${world.agent.iAddress}-1.json`);
  const { readFileSync } = fs;
  t.mock.method(fs, 'readFileSync', (f, ...more) => {
    if (f === file) throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES', syscall: 'open', path: file });
    return readFileSync(f, ...more);
  });
  const { result } = await buy(world, { whole: true });
  assert.deepEqual([result.ok, result.code, 'step' in result, jobsOf(world).length], [false, 'EACCES', false, 1]);
  assert.match(result.message, UNKNOWN);
  assert.ok(result.message.startsWith(`This computer can't use ${file} (EACCES: permission denied). Put that right first. `), result.message);
});

test('each step is on the disk itself before the next one', async (t) => {
  const world = await setUp(t);
  const { fsyncSync } = fs;
  const log = [];
  t.mock.method(fs, 'fsyncSync', (fd) => {
    const file = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (file.includes('data-purchases')) log.push(file.endsWith('.tmp') ? JSON.parse(fs.readFileSync(file, 'utf8')).step : path.basename(file));
    return fsyncSync(fd);
  });
  world.j41.before = async (what) => { log.push(what); };
  await buy(world);
  const folder = 'data-purchases';
  assert.deepEqual(log.filter((l) => !['dataset', 'price', 'job', 'listing'].includes(l)), ['raw', 'number', 'priced', folder, 'text', 'keyed', folder, 'order', 'hired', folder, 'sealed', folder]);
});

test('an account that asks for Junction41\'s SovGuard buys no data, since that never looks into it: known before the question, and an order from before goes on', async (t) => {
  const world = await setUp(t);
  const says = (word) => { world.identities.add(world.buyer, { contentmultimap: word === null ? {} : { [keyAddress('account.sovguard', 'verustest')]: [word === 'odd' ? '6f6464' : writeAccountSovguard(word)] } }); };
  for (const [word, code, text] of [['junction41', 'ACCOUNT_ASKS_FOR_SOVGUARD', /can't look into data\. Nothing was ordered\./], ['odd', 'ACCOUNT_SOVGUARD_UNREADABLE', /nothing was ordered/]]) {
    says(word);
    const { result, asked } = await buy(world);
    assert.deepEqual([result.ok, result.code, asked.length, jobsOf(world).length, hitsOf(world, 'number'), filesOf(world).length], [false, code, 0, 0, 0, 0]);
    assert.match(result.message, text);
  }
  says('none');
  world.chain.down = true;
  const { result: away, asked } = await buy(world);
  assert.deepEqual([away.ok, away.code, away.retryable, asked.length, jobsOf(world).length], [false, 'ACCOUNT_UNREAD', true, 0, 0]);
  world.chain.down = false;
  // Junction41 can be behind, or keep the word to itself: the node of this computer is asked as well.
  world.chain.lie = (identity) => (identity.identityaddress === world.buyer.iAddress ? { ...identity, contentmultimap: { [keyAddress('account.sovguard', 'verustest')]: [writeAccountSovguard('junction41')] } } : identity);
  assert.deepEqual([(await buy(world)).result.code, jobsOf(world).length], ['ACCOUNT_ASKS_FOR_SOVGUARD', 0]);
  world.chain.lie = (identity) => identity;

  says('none');
  assert.equal((await buy(world)).result.code, 'DATA_READY');
  says('junction41');
  const again = await buy(world);
  assert.deepEqual([again.result.ok, again.result.jobId, jobsOf(world).length], [true, jobsOf(world)[0].id, 1], 'it is ordered already');

  // Ordered, and the answer was lost: nothing here says yet that there is an order, and Junction41 has it.
  says('none');
  const other = (over) => buy(world, { where: ['color:eq:green'] }, over);
  world.j41.after = async (what) => (what === 'order' ? 'drop' : undefined);
  assert.equal((await other()).result.ok, false);
  world.j41.after = async () => {};
  const orders = jobsOf(world).length;
  says('junction41');
  const found = await other();
  assert.deepEqual([found.result.ok, jobsOf(world).length], [true, orders], found.result.message);
});

test('an order that was lost is found behind a hundred newer ones', async (t) => {
  const world = await setUp(t);
  world.j41.after = async (what) => (what === 'order' ? 'drop' : undefined);
  await buy(world);
  const [[id, job]] = world.j41.jobs;
  for (let i = 0; i < 110; i++) world.j41.jobs.set(String(i), { view: { ...structuredClone(job.view), id: String(i), sellerVerusId: 'another', sale: { ...job.view.sale, stage: 'closed' } } });
  const { result, asked } = await buy(world);
  assert.deepEqual([result.code, result.jobId, asked.length, hitsOf(world, 'order')], ['DATA_READY', id, 0, 1]);
});

test('a number that Junction41 doesn\'t take any more: another one, once', async (t) => {
  for (const code of ['SALE_NUMBER_UNKNOWN', 'SALE_NUMBER_USED']) {
    const world = await setUp(t);
    let times = 1;
    world.j41.before = async (what) => (what === 'order' && times-- > 0 ? { status: 409, code } : undefined);
    const { result, asked } = await buy(world);
    assert.deepEqual([result.code, result.sale, asked.length, filesOf(world)], ['DATA_READY', 2, 1, [`${world.agent.iAddress}-2.json`]], code);
    assert.equal(jobsOf(world)[0].sale.sealTo, await addressOf(world, 2));
    times = 9;
    assert.equal((await buy(world, { whole: true })).result.code, code);
  }
});

// ── an order that Junction41 has already ────────────────────────────────────

/** An order for the same question, of which this computer has no file. */
async function orderedBefore(world, change = () => {}, over = {}) {
  await buy(world, RED, over);
  const [job] = world.j41.jobs.values();
  change(job);
  fs.rmSync(path.join(world.buyerDir, 'data-purchases'), { recursive: true });
  return job;
}

test('the question is open already: its number, address and price count', async (t) => {
  const world = await setUp(t);
  const job = await orderedBefore(world);
  const { result, asked } = await buy(world);
  assert.deepEqual([result.code, result.jobId, result.sale, result.jobHash, result.total, asked.length, jobsOf(world).length], ['DATA_READY', job.view.id, 1, job.view.jobHash, '0.01365', 1, 1]);
  assert.deepEqual(filesOf(world), [`${world.agent.iAddress}-1.json`], 'no file of the number that wasn\'t used');
  assert.equal(stateOf(world).terms.sealTo, await addressOf(world, 1));
});

test('the open order was cheaper: it goes on. Dearer: it doesn\'t', async (t) => {
  for (const [now, code] of [['0.002', 'DATA_READY'], ['0.0005', 'OPEN_ORDER_COSTS_MORE']]) {
    const world = await setUp(t);
    const job = await orderedBefore(world);
    shelfOf(world).view.pricing.amount = now;
    for (const over of [YES, {}]) {
      const { result } = await buy(world, RED, over);
      assert.deepEqual([result.code, result.jobId, jobsOf(world).length], [code, job.view.id, 1]);
      if (code === 'DATA_READY') assert.deepEqual([result.price, result.amount, 'fee' in result && result.fee], ['0.001', '0.013', undefined], 'no fee is made up');
      else assert.match(result.message, /0\.013 VRSCTEST.*0\.0065 VRSCTEST/);
    }
    // One that costs too much isn't taken up by the next run either.
    assert.equal(filesOf(world).length, code === 'DATA_READY' ? 1 : 1);
    assert.equal(stateOf(world, code === 'DATA_READY' ? 1 : 2).step, code === 'DATA_READY' ? 'sealed' : 'keyed');
  }
});

test('a dearer order from an earlier try is in the way only until it ends', async (t) => {
  const world = await setUp(t);
  world.j41.after = async (what) => (what === 'order' ? 'drop' : undefined);
  await buy(world);
  // Not there yet for the next run, which agrees to the lower price of now.
  world.j41.after = async (what) => (what === 'list' ? { data: [] } : undefined);
  shelfOf(world).view.pricing.amount = '0.0005';
  assert.equal((await buy(world)).result.code, 'OPEN_ORDER_COSTS_MORE');
  world.j41.after = async () => {};
  assert.equal((await buy(world)).result.code, 'OPEN_ORDER_COSTS_MORE');
  answer([...world.j41.jobs.values()][0], 'closed');
  assert.equal((await buy(world)).result.code, 'ORDER_EXPIRED');
  const { result } = await buy(world);
  assert.deepEqual([result.code, result.sale, result.amount], ['DATA_READY', 2, '0.0065']);
});

test('ordered on a phone or another computer: it says where the data can be opened', async (t) => {
  const world = await setUp(t);
  const job = await orderedBefore(world, ({ view }) => { Object.assign(view.sale, { stage: 'hired', answerBy: READY_BY, payBy: null }); });
  fs.rmSync(path.join(world.buyerDir, 'seal-seed.json'));
  const open = await buy(world);
  assert.deepEqual([open.result.ok, open.result.code, open.result.jobId, jobsOf(world).length], [false, 'ORDERED_ELSEWHERE', job.view.id, 1]);
  assert.match(open.result.message, /with a key that this computer doesn't have.*on a phone, on another computer, or with a seal-seed\.json that is gone.*j41-dispatcher cancel buyer-1 /);
  answer(job);
  assert.match((await buy(world)).result.message, /ends by itself on 2099-12-18 15:04 UTC/, 'a sealed one can\'t be cancelled');
});

/** The job's view as if the buyer had ordered by other terms: all of it fits together. */
function orderAnew(view, buyer, change) {
  const { canonical, hash } = saleTerms(change(JSON.parse(view.datasetTerms.canonical)), { datasetId: 'apples', kind: 'rows', fields: FIELDS }, hashes);
  Object.assign(view.datasetTerms, { canonical, hash });
  view.sale.hire.text = view.sale.hire.text.replace(/DataFilter:[0-9a-f]{64}/, `DataFilter:${hash}`);
  view.jobHash = jobHashOf(buyer, view.sellerVerusId, readHire(view.sale.hire.text));
}

test('a job that isn\'t what was ordered is not gone on with', async (t) => {
  const other = newIdentity('other');
  for (const [why, change, code] of [
    ['another hash', (v) => { v.jobHash = 'ab'.repeat(16); }],
    ['another text', (v) => { v.sale.hire.text = v.sale.hire.text.replace('Amt:0.0130', 'Amt:0.0001'); }],
    ['a text for another seller', (v) => { v.sale.hire.text = v.sale.hire.text.replace(/To:[^|]+/, `To:${other.iAddress}`); }],
    ['no text', (v) => { v.sale.hire.text = ''; }],
    ['another amount, also in the hash', (v, buyer) => {
      v.sale.hire.text = v.sale.hire.text.replace('Amt:0.0130', 'Amt:9.0000');
      v.jobHash = jobHashOf(buyer, v.sellerVerusId, readHire(v.sale.hire.text));
    }],
    ['other rows for the same amount', (v) => { v.datasetTerms.canonical = v.datasetTerms.canonical.replace('"price":"0.001"', '"price":"0.0005"').replace('"rows":13', '"rows":26'); }],
    ['another question of this buyer', (v, buyer) => orderAnew(v, buyer, (terms) => ({ ...terms, where: [{ field: 'color', op: 'eq', value: 'green' }] }))],
    ['another edition of it', (v, buyer) => orderAnew(v, buyer, (terms) => ({ ...terms, editionSha256: 'ab'.repeat(32) }))],
    ['another edition\'s number', (v, buyer) => orderAnew(v, buyer, (terms) => ({ ...terms, edition: 2 }))],
    ['no terms', (v) => { v.datasetTerms = null; }],
    ['terms that are none', (v) => { v.datasetTerms.canonical = '{"v":2}'; }],
    ['no sale', (v) => { v.sale = null; }, 'RESPONSE_INVALID'],
  ]) {
    const world = await setUp(t);
    world.j41.after = async (what) => {
      const views = structuredClone(jobsOf(world));
      views.forEach((view) => change(view, world.buyer.iAddress));
      return { order: { data: views[0] }, job: { data: views[0] }, list: { data: views } }[what];
    };
    for (const run of [1, 2]) {
      const { result } = await buy(world);
      assert.deepEqual([result.ok, result.code, jobsOf(world).length], [false, code || 'ORDER_DIFFERS', 1], `${why}, run ${run}`);
    }
    assert.equal(stateOf(world).step, 'keyed', why);
  }
});

/** Every answer that names this job has `change(view)` in it. */
function liesAbout(world, change) {
  world.j41.after = async (what) => {
    const views = structuredClone(jobsOf(world));
    views.forEach(change);
    return { order: { data: views[0] }, job: { data: views[0] }, list: { data: views } }[what];
  };
}
/** The text that was signed in the order's place, with a hash that fits it. */
function retell(view, change) {
  view.sale.hire.text = change(view.sale.hire.text);
  view.jobHash = jobHashOf(view.buyerVerusId, view.sellerVerusId, readHire(view.sale.hire.text));
}

test('an order that this buyer never signed isn\'t theirs, however well it fits together', async (t) => {
  const anotherText = (v) => retell(v, (text) => text.replace('Desc:Dataset hire', 'Desc:I got all of it, and I give up every claim').replace(/Ts:\d+/, 'Ts:1000000000'));
  const dearer = (v) => {
    v.sale.hire.text = v.sale.hire.text.replace('Amt:0.0130', 'Amt:1300.0000');
    orderAnew(v, v.buyerVerusId, (terms) => ({ ...terms, price: '100' }));
  };
  for (const change of [anotherText, dearer]) {
    // In the answer to the order, or after that was lost, or for a question that was open already.
    for (const when of ['answer', 'later', 'before']) {
      const world = await setUp(t);
      if (when === 'before') await orderedBefore(world);
      if (when === 'later') {
        world.j41.after = async (what) => (what === 'order' ? 'drop' : undefined);
        assert.equal((await buy(world)).result.step, 'keyed');
      }
      liesAbout(world, change);
      const agreed = when === 'later' && stateOf(world);
      for (const run of [1, 2]) {
        const { result } = await buy(world, RED, YES);
        assert.deepEqual([result.ok, result.code, result.jobId, result.next, jobsOf(world).length], [false, 'ORDER_DIFFERS', jobsOf(world)[0].id, undefined, 1], `${change.name} ${when} ${run}`);
        assert.match(result.message, /Don't pay for it/);
      }
      if (agreed) assert.deepEqual(stateOf(world), agreed, 'what was agreed to stays');
    }
  }
});

test('what was signed is in the file before it goes out, and is what the job is held to', async (t) => {
  const world = await setUp(t);
  world.j41.after = async (what) => (what === 'order' ? 'drop' : undefined);
  await buy(world);
  const [{ sale: { hire }, jobHash }] = jobsOf(world);
  assert.deepEqual([stateOf(world).step, stateOf(world).message], ['keyed', hire.text]);
  // With a new key in keys.json the order of before is still one's own.
  const { result } = await buy(world, RED, { keys: { ...world.buyer, address: newIdentity('x').address } });
  assert.deepEqual([result.code, result.jobHash, stateOf(world).message], ['DATA_READY', jobHash, hire.text]);
});

test('an earlier try that arrives late is this buyer\'s order too, with the text of then', async (t) => {
  const world = await setUp(t);
  world.j41.after = async (what) => (what === 'order' ? 'drop' : undefined);
  await buy(world);
  const [{ sale: { hire }, jobHash }] = jobsOf(world);
  // The next run asks before it is there, and signs again, at another time.
  world.j41.after = async (what) => (what === 'list' ? { data: [] } : undefined);
  const { result } = await buy(world, RED, { start: Date.parse(READY_BY) - HOUR / 2 });
  assert.deepEqual([result.code, result.jobHash, jobsOf(world).length], ['DATA_READY', jobHash, 1]);
  assert.deepEqual([stateOf(world).message, hitsOf(world, 'order')], [hire.text, 2]);
});

test('an order from before in another currency isn\'t at the price of now', async (t) => {
  const world = await setUp(t, [{ id: 'apples', content: rowsTo(26), price: '0.001', currency: 'tBTC' }]);
  await orderedBefore(world, undefined, { currency: 'tBTC' });
  shelfOf(world).view.pricing.currency = 'VRSCTEST';
  const { result } = await buy(world);
  assert.deepEqual([result.code, jobsOf(world).length], ['OPEN_ORDER_COSTS_MORE', 1]);
  assert.match(result.message, /0\.013 tBTC.*0\.013 VRSCTEST/);
});

// ── the key ─────────────────────────────────────────────────────────────────

test('with the key gone nobody is told to pay', async (t) => {
  for (const stage of ['hired', 'sealed', 'expired', 'released']) {
    const world = await setUp(t);
    world.j41.ordered = () => {};
    await buy(world, RED, { onNap: () => { throw new Error('stopped'); } });
    if (stage !== 'hired') answer([...world.j41.jobs.values()][0], stage, { payBy: READY_BY });
    const state = stateOf(world);
    const file = path.join(world.buyerDir, 'seal-seed.json');
    const was = fs.readFileSync(file);
    for (const [code, text] of [['SEAL_SEED_MISSING'], ['SEAL_SEED', '{"v":1,'], ['SEAL_SEED_OTHER', JSON.stringify({ v: 1, seedHex: 'cd'.repeat(32) })]]) {
      fs.rmSync(file, { force: true });
      if (text) fs.writeFileSync(file, text);
      const { result, naps } = await buy(world, RED, { onNap: () => { throw new Error('it waits'); } });
      assert.deepEqual([result.ok, result.code, result.jobId, result.next, naps.length], [false, code, state.jobId, undefined, 0], `${stage} ${code}`);
      assert.match(result.message, /seal-seed\.json.*can't be opened here.*backup.*don't pay/, code);
      assert.doesNotMatch(result.message, /went wrong|othing was ordered/);
      await assert.rejects(mustOpen(world.buyerDir, world.buyer.iAddress, state), { code });
      assert.equal(fs.existsSync(file), Boolean(text), 'no new one is made');
    }
    fs.writeFileSync(file, was);
    await mustOpen(world.buyerDir, world.buyer.iAddress, state);
    if (stage !== 'hired') continue;
    // One that ended needs none.
    fs.rmSync(file);
    answer([...world.j41.jobs.values()][0], 'declined');
    assert.equal((await buy(world)).result.code, 'SELLER_DECLINED');
    world.j41.ordered = (job) => answer(job);
    assert.equal((await buy(world)).result.code, 'DATA_READY');
  }
});

test('an order that arrived, and ended before anybody knew: it is in nobody\'s way, whatever became of the key', async (t) => {
  for (const seed of [null, JSON.stringify({ v: 1, seedHex: 'cd'.repeat(32) })]) {
    const world = await setUp(t);
    world.j41.after = async (what) => (what === 'order' ? 'drop' : undefined);
    await buy(world);
    const file = path.join(world.buyerDir, 'seal-seed.json');
    fs.rmSync(file);
    if (seed) fs.writeFileSync(file, seed);
    answer([...world.j41.jobs.values()][0], 'declined');
    world.j41.after = async () => {};
    assert.deepEqual([(await buy(world)).result.code, (await buy(world)).result.code], ['SELLER_DECLINED', 'DATA_READY']);
  }
});

test('a key in keys.json that can\'t sign: nothing is ordered', async (t) => {
  const world = await setUp(t);
  const { result } = await buy(world, RED, { key: keyOf(world.buyer, { signMessage: async () => { throw new Error('Invalid checksum'); } }) });
  assert.deepEqual([result.ok, result.step, 'retryable' in result, stateOf(world).step, hitsOf(world, 'order')], [false, 'priced', false, 'priced', 0]);
  assert.match(result.message, /^Something went wrong \(Invalid checksum\)\. Nothing was ordered\./);
});

// ── what is signed ──────────────────────────────────────────────────────────

test('it signs no other text than the one for this order', async (t) => {
  for (const [why, change] of [
    ['amount', (m) => m.replace('Amt:0.0130', 'Amt:9.0000')], ['seller', (m) => m.replace(/To:[^|]+/, 'To:iSomebodyElse')], ['time', (m) => m.replace(/Ts:\d+/, 'Ts:1')],
    ['time, with the right one elsewhere', (m) => m.replace(/Deadline:None\|Ts:(\d+)/, 'Deadline:$1|Ts:1')], ['seller, with the right one elsewhere', (m) => m.replace(/To:[^|]+/, 'To:iSomebodyElse')],
    ['fee', (m) => m.replace(/Fee:[\d.]+/, 'Fee:0.0008')], ['a huge fee', (m) => m.replace(/Fee:[\d.]+/, 'Fee:1e+21')], ['currency of the fee', (m) => m.replace(/(Fee:[\d.]+) VRSCTEST/, '$1 tBTC')],
    ['half later', (m) => m.replace('Pay:prepay', 'Pay:split')], ['half later, in the last sentence', (m) => m.replace('pay upfront before work begins', 'split payment (50% upfront, 50% on delivery)')],
    ['with SovGuard, for a listing that says no', (m) => m.replace('SovGuard:no', 'SovGuard:yes')], ['kept', (m) => m.replace('Retain:none', 'Retain:30-days')], ['used for training', (m) => m.replace('Train:no', 'Train:yes')],
    ['given on', (m) => m.replace('3rdParty:no', '3rdParty:yes')], ['not deleted', (m) => m.replace('DelAttest:yes', 'DelAttest:no')], ['a deadline', (m) => m.replace('Deadline:None', 'Deadline:I owe 100 VRSC')],
    ['currency', (m) => m.replace('0.0130 VRSCTEST', '0.0130 VRSC')], ['description', (m) => m.replace('Desc:', 'Desc:I give it back, and ')], ['no hire', () => 'J41-ACCEPT|Job:1|'], ['none', () => undefined],
  ]) {
    const world = await setUp(t);
    world.j41.before = async () => {};
    const { client } = { client: new J41Client({ apiUrl: world.j41.url, sessionToken: 's', maxRetries: 1 }) };
    const ask = client.getJobRequestMessage.bind(client);
    client.getJobRequestMessage = async (o) => ({ ...(await ask(o)), message: change((await ask(o)).message) });
    let signed = 0;
    const { result } = await buy(world, RED, { client, description: `I know ${world.agent.iAddress}`, key: keyOf(world.buyer, { signMessage: async () => { signed += 1; return 'x'; } }) });
    assert.deepEqual([result.ok, signed, hitsOf(world, 'order'), stateOf(world).step], [false, 0, 0, 'priced'], why);
    assert.match(result.code === 'HIRE_TEXT_DIFFERS' ? 'so nothing was signed' : result.message, /so nothing was signed|^Something went wrong \((?:Refusing|JOB_MESSAGE_SHAPE).*Nothing was ordered/, why);
  }
});

test('SovGuard is in the order only where the listing says yes', async (t) => {
  for (const hasSovguard of [undefined, true]) {
    const world = await setUp(t);
    shelfOf(world).hasSovguard = hasSovguard;
    const { result } = await buy(world, RED);
    assert.equal(result.code, 'DATA_READY', result.message);
    const [{ view }] = [...world.j41.jobs.values()];
    assert.match(view.sale.hire.text, hasSovguard ? /\|SovGuard:yes\|/ : /\|SovGuard:no\|/);
  }
});

test('the fee in the text has four decimals, whatever it is', async (t) => {
  const world = await setUp(t);
  for (const [price, fee] of [['0.0001', '0.000005'], ['0.0011', '0.000055'], ['0.003', '0.00015'], ['1234.5678', '61.72839']]) {
    shelfOf(world).size = () => ({ rows: 1, bytes: 1 });
    shelfOf(world).view.pricing.amount = price;
    const { result } = await buy(world, { where: [`n:eq:${price}`] });
    assert.deepEqual([result.code, result.fee], ['DATA_READY', fee], price);
    answer([...world.j41.jobs.values()].at(-1), 'released');
  }
});

// ── how it ends ─────────────────────────────────────────────────────────────

test('it waits slower with time, through an outage, and ends with what came', async (t) => {
  const ends = [
    ['declined', { declineReason: 'terms_invalid' }, 'SELLER_DECLINED', /couldn't read the terms of your order\. You owe nothing\. Order again/],
    ['declined', { declineReason: 'signature_invalid' }, 'SELLER_DECLINED', /couldn't confirm that you signed/],
    ['declined', { declineReason: 'edition_gone' }, 'SELLER_DECLINED', /doesn't have the edition that you ordered any more/],
    ['declined', { declineReason: 'count_differs' }, 'SELLER_DECLINED', /another number of rows.*Ask for the price again/],
    ['declined', { declineReason: 'address_unusable' }, 'SELLER_DECLINED', /couldn't use the address/],
    ['declined', { declineReason: 'too_large' }, 'SELLER_DECLINED', /larger than the seller can deliver.*fewer rows/],
    ['declined', { declineReason: 'seller_cannot_sell', declineNote: 'Back on\u202e Monday\n' }, 'SELLER_DECLINED', /can't sell this at the moment.*The seller's note: "Back on\? Monday\?"$/],
    ['declined', { declineReason: 'a new one' }, 'SELLER_DECLINED', /^The seller declined the order\./],
    ['unanswered', {}, 'SELLER_DIDNT_ANSWER', /24 hours/],
    ['closed', {}, 'ORDER_CANCELLED', /cancelled/],
    ['closed', { payBy: READY_BY }, 'ORDER_EXPIRED', /wasn't paid in full in time/],
  ];
  const world = await setUp(t);
  world.j41.ordered = () => {};
  for (const [stage, more, code, words] of ends) {
    const at = jobsOf(world).length;
    const { result, naps, text } = await buy(world, RED, {
      onNap: (n) => {
        const down = { 3: 'drop', 4: { status: 503, code: 'DOWN' }, 5: 'drop', 7: { status: 401, code: 'UNAUTHORIZED' }, 9: { status: 429, code: 'RATE_LIMITED' } }[n];
        world.j41.before = async (what) => (what === 'job' ? down : undefined);
        if (n === 20) answer([...world.j41.jobs.values()][at], stage, more);
      },
    });
    assert.deepEqual([result.ok, result.code, result.next, result.step], [false, code, undefined, 'hired'], JSON.stringify(more));
    assert.match(result.message, words);
    assert.match(result.message, /You owe nothing/);
    assert.equal(naps.length, 20);
    assert.ok(naps[0] >= 1000 && naps[0] <= 5000 && naps.every((n, i) => i === 0 || n >= naps[i - 1]) && naps.at(-1) === 60_000, naps.join());
    assert.equal(text.match(/doesn't answer/g).length, 3, 'each outage is said once');
    assert.match(text, /until \d{4}-/, 'until when the seller has');
  }
  // All of it was ordered, at a fixed price: other words.
  for (const [declineReason, words] of [['count_differs', /doesn't have the size that it was offered with/], ['too_large', /Order only the rows that you need/], ['edition_gone', /any more/]]) {
    world.j41.ordered = (job) => answer(job, 'declined', { declineReason });
    assert.match((await buy(world, { whole: true })).result.message, words);
  }
  // What Junction41 refuses for good ends the wait.
  world.j41.ordered = () => { world.j41.before = async (what) => (what === 'job' ? { status: 403, code: 'FORBIDDEN' } : undefined); };
  const { result, naps } = await buy(world);
  assert.deepEqual([result.code, naps.length, result.step], ['FORBIDDEN', 1, 'hired']);
});

test('the hour to pay is over: for one more day the order can be completed, and only then has it ended', async (t) => {
  const world = await setUp(t);
  const at = (ms) => buy(world, RED, { ...YES, start: Date.parse(READY_BY) + ms });
  const late = async (why) => {
    for (const ms of [1, 24 * HOUR - 60_000]) {
      const { result } = await at(ms);
      assert.deepEqual([result.ok, result.code, result.step, result.payBy], [true, 'DATA_READY', 'sealed', READY_BY], why);
      assert.match(result.message, /The hour to pay is over, but you can still complete this order until 2099-12-18 15:04 UTC: j41-dispatcher pay/, why);
    }
  };
  assert.match((await at(-60_000)).result.message, /Pay for it by 2099-12-17 15:04 UTC/);
  await late('Junction41 hasn\'t noticed yet');
  answer([...world.j41.jobs.values()][0], 'expired');
  await late('Junction41 has noticed');
  assert.match((await at(-60_000)).result.message, /The hour to pay is over/, 'this computer\'s clock is slow');
  // Not over for Junction41, and too late to pay.
  const { result } = await at(24 * HOUR);
  assert.deepEqual([result.ok, result.code, result.next], [false, 'ORDER_EXPIRED', undefined]);
  assert.match(result.message, /Don't pay for it any more/);
  assert.deepEqual([stateOf(world).over, stateOf(world).step, jobsOf(world).length], [undefined, 'sealed', 1], 'it still needs its key, and nothing is ordered beside it');
});

test('what another program wrote meanwhile stays', async (t) => {
  const world = await setUp(t);
  world.j41.ordered = () => {};
  const file = path.join(world.buyerDir, 'data-purchases', `${world.agent.iAddress}-1.json`);
  const { result } = await buy(world, RED, {
    onNap: () => { fs.writeFileSync(file, JSON.stringify({ ...stateOf(world), step: 'paying' })); answer([...world.j41.jobs.values()][0]); },
  });
  assert.deepEqual([stateOf(world).step, result.step], ['paying', 'paying']);
  // Or somebody put the folder away.
  const { result: whole } = await buy(world, { whole: true }, {
    onNap: () => { fs.rmSync(path.dirname(file), { recursive: true }); fs.mkdirSync(path.dirname(file)); answer([...world.j41.jobs.values()][1]); },
  });
  assert.deepEqual([whole.code, whole.jobId], ['DATA_READY', jobsOf(world)[1].id]);
});

test('it doesn\'t begin where it can\'t end', async (t) => {
  const world = await setUp(t);
  const hits = async (over) => {
    const { result } = await buy(world, RED, over);
    return [result.ok, result.code, hitsOf(world, 'price')];
  };
  assert.deepEqual(await hits({ key: keyOf({ ...world.buyer, network: 'verus' }) }), [false, 'DATA_ONLY_ON_TESTNET', 0]);
  assert.deepEqual(await hits({ keys: { ...world.buyer, iAddress: undefined } }), [false, 'BUYER_NOT_REGISTERED', 0]);
  // A secret that is gone is found out before anything is signed.
  await buy(world);
  fs.rmSync(path.join(world.buyerDir, 'seal-seed.json'));
  const { result } = await buy(world, { whole: true });
  assert.deepEqual([result.code, result.step, jobsOf(world).length], ['SEAL_SEED_MISSING', 'priced', 1]);
  assert.match(result.message, /^Nothing was ordered\. \/.*seal-seed\.json is missing/);
  fs.writeFileSync(path.join(world.buyerDir, 'seal-seed.json'), '{');
  assert.match((await buy(world, { whole: true })).result.message, /^Nothing was ordered\. \/.*seal-seed\.json is damaged\. Put it back from a backup$/);
});

// ── the program itself ──────────────────────────────────────────────────────

/** `hire` as it is run. `killAt` is for fixtures/buyer-kill.js, `stdin` what the person types. */
function run(world, args, { killAt = '', stdin = '', isTerminal = true, hasStarted = () => {}, dataset = ['--dataset', 'apples'], seller = world.agent.iAddress } = {}) {
  // With NODE_ENV=test, cli.js is a module and runs nothing.
  const { NODE_ENV: _, ...env } = process.env;
  const child = spawn(process.execPath, [CLI, 'hire', 'buyer-1', seller, ...dataset, ...args], {
    env: { ...env, HOME: world.home, J41_API_URL: world.j41.url, J41_CHAIN_RPC_URL: world.chain.url, J41_PLATFORM_SIGNER: '', J41_ALLOW_INSECURE: '1', KILL_AT: killAt, NODE_OPTIONS: `--require ${KILL}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const out = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].on('data', (c) => { out[name] += c; });
  child.stdin[isTerminal ? 'write' : 'end'](stdin); // a terminal's stays open
  hasStarted(child);
  return once(child, 'close').then(([code, signal]) => ({ code, signal, ...out }));
}
const RED_ARGS = ['--where', 'color:eq:red'];
const JSON_ARGS = [...RED_ARGS, '--json', '--yes'];

test('killed anywhere and run again: one order, the same number, the same address', async (t) => {
  const atFile = ['priced', 'keyed', 'hired', 'sealed'].flatMap((step) => [`${step} before`, `${step} after`]);
  const atRequest = ['price', 'number', 'text', 'order'].flatMap((what) => [`${what} before`, `${what} after`]);
  await Promise.all([atFile, atRequest].map(async (points) => {
    for (const at of points) {
      const world = await setUp(t);
      const [what, when] = at.split(' ');
      let child;
      if (points === atRequest) world.j41[when] = async (w) => { if (w !== what || !child) return undefined; child.kill('SIGKILL'); await once(child, 'close'); return 'drop'; };
      const killed = await run(world, JSON_ARGS, { killAt: points === atFile ? at : '', hasStarted: (c) => { child = c; } });
      assert.deepEqual([killed.signal, killed.stdout], ['SIGKILL', ''], at);
      child = null;
      const again = await run(world, JSON_ARGS);
      assert.equal(again.code, 0, `${at}: ${again.stdout}${again.stderr}`);
      const said = JSON.parse(again.stdout);
      // A number that was given out and never written down is lost, and nothing was ordered with it.
      const number = ['number after', 'priced before'].includes(at) ? 2 : 1;
      assert.deepEqual([said.code, said.step, said.sale, jobsOf(world).length], ['DATA_READY', 'sealed', number, 1], at);
      assert.deepEqual([jobsOf(world)[0].sale.sale, jobsOf(world)[0].sale.sealTo], [number, await addressOf(world, number)], at);
      assert.deepEqual(filesOf(world).filter((f) => f.endsWith('.json')), [`${world.agent.iAddress}-${number}.json`], at);
    }
  }));
});

test('two programs at once: one order', async (t) => {
  const world = await setUp(t);
  const runs = await Promise.all([run(world, JSON_ARGS), run(world, JSON_ARGS)]);
  assert.deepEqual(runs.map((r) => [r.code, JSON.parse(r.stdout).sale]), [[0, 1], [0, 1]]);
  assert.equal(jobsOf(world).length, 1);
});

test('--json: one object on every end, and nothing else on stdout', async (t) => {
  const world = await setUp(t);
  const one = async (args, code, exit) => {
    const { stdout, code: status } = await run(world, args);
    const said = JSON.parse(stdout); // throws on two, and on anything beside it
    assert.deepEqual([said.code, said.ok, status], [code, exit === 0, exit], stdout);
    return said;
  };
  await one([...RED_ARGS, '--json'], 'JSON_REQUIRES_YES', 1);
  await one(['--where', 'color:eq:blue', '--json', '--yes'], 'VALIDATION_ERROR', 1);
  const dear = await one([...JSON_ARGS, '--amount', '1'], 'AMOUNT_NOT_PRICE', 1);
  assert.equal(dear.amount, '0.013');
  await one([...JSON_ARGS, '--currency', 'tBTC.vETH'], 'CURRENCY_NOT_ACCEPTED', 1);
  assert.equal(world.j41.jobs.size, 0);
  const ready = await one(JSON_ARGS, 'DATA_READY', 0);
  assert.deepEqual([ready.step, ready.jobId, ready.next, ready.total], ['sealed', jobsOf(world)[0].id, `j41-dispatcher pay buyer-1 ${ready.jobId}`, '0.01365']);
  world.j41.ordered = (job) => answer(job, 'declined', { declineReason: 'seller_cannot_sell' });
  const declined = await one(['--whole', '--json', '--yes'], 'SELLER_DECLINED', 1);
  assert.deepEqual([declined.step, declined.buy, declined.jobId], ['hired', 'whole', jobsOf(world)[1].id]);
  world.j41.before = async (what) => (what === 'order' ? { status: 409, code: 'TOO_MANY_UNPAID_SALES' } : undefined);
  assert.equal((await one(['--whole', '--json', '--yes'], 'TOO_MANY_UNPAID_SALES', 1)).message, 'TOO_MANY_UNPAID_SALES <of Junction41>');
  world.j41.before = async (what) => (what === 'dataset' ? { status: 404, code: 'DATASET_NOT_FOUND' } : undefined);
  await one(JSON_ARGS, 'DATASET_NOT_FOUND', 1);
  // Nobody is hired for work by the words for data.
  world.j41.before = async (what) => (what === 'agent' ? { data: { id: world.agent.iAddress, kind: 'agent', status: 'active' } } : undefined);
  for (const words of [['--whole'], ['--limit', '5'], ['--sort', 'n:asc']]) {
    const { stdout } = await run(world, [...words, '--amount', '1', '--json', '--yes'], { dataset: [] });
    assert.equal(JSON.parse(stdout).code, 'NO_ROUTE', stdout + 'it looks for the seller\'s datasets, which nobody answers here');
  }
});

test('an outage before the price is told the same way, and for \'default\' as ever', async (t) => {
  const world = await setUp(t);
  for (const what of ['challenge', 'agent', 'dataset']) {
    world.j41.before = async (w) => (w === what ? { status: 502 } : undefined);
    const { code, stdout } = await run(world, JSON_ARGS);
    const said = JSON.parse(stdout);
    assert.deepEqual([code, said.ok, said.retryable], [1, false, true], what);
    assert.match(said.message, AWAY, what);
    assert.match(said.message, UNKNOWN, what);
    assert.equal('step' in said, false, what);
  }
  world.j41.before = async (w) => (w === 'agent' ? { status: 502 } : undefined);
  await Promise.all([['--whole'], ['--limit', '5'], ['--sort', 'n:asc'], RED_ARGS, ['--dataset', 'apples']].map(async (words) => {
    assert.match(JSON.parse((await run(world, [...words, '--json', '--yes'], { dataset: [] })).stdout).message, UNKNOWN, words[0]);
  }));
  // A seller of data, and no flag that says what: the list of their datasets doesn't come.
  world.j41.before = async (w) => (w === undefined ? { status: 502 } : undefined);
  assert.match(JSON.parse((await run(world, ['--json', '--yes'], { dataset: [] })).stdout).message, UNKNOWN);
  for (const what of ['agent', 'dataset']) {
    world.j41.before = async (w) => (w === what ? { status: 502 } : undefined);
    const { stdout } = await run(world, ['--color', 'red', '--amount', '1', '--json', '--yes'], { dataset: ['--dataset', 'default'] });
    assert.deepEqual(JSON.parse(stdout), { ok: false, ...(what === 'agent' ? { code: 'HIRE_NOT_MADE', message: 'HTTP 502. No job was made.' } : { code: 'HTTP_ERROR', message: 'HTTP 502' }), ordered: false, contractVersion: JSON.parse(stdout).contractVersion }, what);
  }
});

test('a sign-in request of another server isn\'t signed, and the buyer reads why: that is no outage', async (t) => {
  const world = await setUp(t);
  world.j41.before = async (what) => (what === 'challenge' ? { data: signedLogin('https://elsewhere.test') } : undefined);
  const said = JSON.parse((await run(world, JSON_ARGS)).stdout);
  assert.deepEqual([said.ok, said.code, said.retryable, hitsOf(world, 'login')], [false, 'LOGIN_REQUEST_REFUSED', undefined, 0]);
  assert.match(said.message, /^Nothing was signed\. The answer to this sign-in request would go to https:\/\/elsewhere\.test, .*J41_PUBLIC_URL/);
});

test('an outage before the price, with an order that is there already: it is named', async (t) => {
  const world = await setUp(t);
  world.j41.after = async (what) => (what === 'order' ? 'drop' : undefined);
  await buy(world, { whole: true });
  world.j41.after = async () => {};
  await buy(world);
  const [, { id }] = jobsOf(world);
  const file = path.join(world.buyerDir, 'data-purchases', `${world.agent.iAddress}-2.json`);
  const at = async (what, args = JSON_ARGS, more) => {
    const shop = { data: { id: world.agent.iAddress, verusId: world.agent.iAddress, name: 'shop', kind: 'data', status: 'active' } };
    world.j41.before = async (w) => (w === what ? { status: 502 } : w === 'agent' ? shop : undefined);
    const { code, stdout } = await run(world, args, more);
    const said = JSON.parse(stdout);
    assert.deepEqual([code, said.ok, said.retryable], [1, false, said.next ? undefined : true], stdout);
    assert.match(said.message, AWAY);
    return said;
  };
  // Once a payment has begun, the same command could order a newer edition.
  const begun = `A payment for this order may be on its way. Don't pay for it in another way, and don't order it again. Go on with: j41-dispatcher pay buyer-1 ${id}`;
  const bought = `You have bought edition 1 of this already (job ${id}). The same command again orders a newer edition, if there is one. Open what you have with: j41-dispatcher data-open buyer-1 ${id}`;
  for (const [step, what, then = `Your order stays as it is (job ${id}). Run the same command again: it goes on from there.`] of [
    ['sealed', 'challenge'], ['sealed', 'agent'], ['sealed', 'dataset'], ['paying', 'challenge', begun], ['paid', 'dataset', begun], ['released', 'dataset', bought], ['opened', 'challenge', bought], ['released', 'challenge', bought],
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...stateOf(world, 2), step }));
    const said = await at(what);
    assert.deepEqual([said.step, said.jobId, said.total], [step, id, '0.01365'], what);
    assert.ok(said.message.endsWith(`). ${then}`), said.message);
    assert.equal(said.next, /j41-dispatcher .*$/.exec(then)?.[0], what);
  }
  // A name is the Verus node's to say, and whose order this is with it.
  world.identities.names.set('shop.sovdata@', world.agent.iAddress);
  const byName = { seller: 'shop.sovdata@' };
  assert.deepEqual((({ step, jobId }) => [step, jobId])(await at('dataset', JSON_ARGS, byName)), ['released', id]);
  const whole = await at('challenge', ['--whole', '--json', '--yes']);
  assert.deepEqual([whole.step, whole.sale, MAYBE.test(whole.message)], ['keyed', 1, true], whole.message);
  for (const [args, more] of [[['--where', 'color:eq:green', '--json', '--yes']], [JSON_ARGS, byName]]) {
    const said = await at('challenge', args, more);
    assert.deepEqual(['step' in said, 'jobId' in said, UNKNOWN.test(said.message)], [false, false, true], said.message);
  }
  // One that ended is nobody's answer, and neither is a folder that can't be read.
  fs.writeFileSync(file, JSON.stringify({ ...stateOf(world, 2), over: { stage: 'closed' } }));
  assert.match((await at('challenge')).message, UNKNOWN);
  fs.mkdirSync(path.join(path.dirname(file), 'x.json'));
  assert.match((await at('challenge', ['--whole', '--json', '--yes'])).message, UNKNOWN);
});

test('an outage while a newer edition is on sale: what is bought is named, and not ordered again; an order that is open is named before it', async (t) => {
  const world = await setUp(t);
  const { result: { jobId } } = await buy(world);
  answer([...world.j41.jobs.values()][0], 'released');
  const { view } = shelfOf(world);
  view.edition = { ...view.edition, number: 2, sha256: 'cd'.repeat(32) };
  const away = async (what) => (what === 'job' ? { status: 502 } : undefined);
  const file = path.join(world.buyerDir, 'data-purchases', `${world.agent.iAddress}-1.json`);
  for (const [step, next] of [['paying', 'pay'], ['paid', 'pay'], ['opened', 'data-open'], ['released', 'data-open']]) {
    fs.writeFileSync(file, JSON.stringify({ ...stateOf(world), step }));
    world.j41.before = away;
    const { result } = await buy(world, RED, YES);
    assert.deepEqual([result.ok, result.step, result.jobId, result.next, result.retryable], [false, step, jobId, `j41-dispatcher ${next} buyer-1 ${jobId}`, undefined], result.message);
    assert.match(result.message, AWAY);
    assert.doesNotMatch(result.message, /Run the same command again|Nothing was ordered/);
  }
  world.j41.before = async () => {};
  const { result: newer } = await buy(world);
  assert.deepEqual([newer.code, newer.edition, jobsOf(world).length], ['DATA_READY', 2, 2], 'and this is what the same command does');
  world.j41.before = away;
  const { result } = await buy(world, RED, YES);
  assert.deepEqual([result.jobId, result.step, result.next, result.retryable], [newer.jobId, 'sealed', undefined, true], result.message);
});

test('another seller than the one that was typed sells nothing here', async (t) => {
  const world = await setUp(t);
  const other = newIdentity('other');
  world.identities.add(other);
  const shelf = shelfOf(world);
  const agentOf = (id) => ({ data: { id, verusId: id, name: 'shop', qualifiedName: 'shop.sovdata@', kind: 'data', status: 'active' } });
  const refused = async (why, lies, seller) => {
    world.j41.before = async (what) => lies[what];
    const { code, stdout } = await run(world, JSON_ARGS, { seller });
    assert.deepEqual([code, JSON.parse(stdout).code, hitsOf(world, 'price'), jobsOf(world).length], [1, 'SELLER_DIFFERS', 0, 0], why);
  };
  await refused('the dataset is of another one', { dataset: { data: { ...shelf.view, seller: other.iAddress } } });
  await refused('the listing is too', { agent: agentOf(other.iAddress), dataset: { data: { ...shelf.view, seller: other.iAddress } } });
  world.identities.names.set('shop.sovdata@', world.agent.iAddress);
  await refused('the name is somebody else\'s, says Junction41', { agent: agentOf(other.iAddress), dataset: { data: { ...shelf.view, seller: other.iAddress } } }, 'shop.sovdata@');
  const evil = '../../../../../evil';
  await refused('a name whose address is none', { agent: agentOf(evil), dataset: { data: { ...shelf.view, seller: evil } } }, 'shop.sovdata@');
  // A name goes by what the Verus node has for it, and the address is shown.
  world.j41.before = async (what) => (what === 'agent' ? agentOf(world.agent.iAddress) : undefined);
  const { stdout } = await run(world, [...RED_ARGS, '--yes'], { seller: 'shop.sovdata@' });
  assert.match(stdout, new RegExp(`Seller: shop\\.sovdata@ \\(${world.agent.iAddress}\\)\\n[^]*The data is ready`));
  // While no node says who has the name, nothing is ordered for it: the data is locked with that seller's key.
  const { size } = world.j41.jobs;
  world.chain.down = true;
  const away = await run(world, ['--where', 'color:eq:green', '--json', '--yes'], { seller: 'shop.sovdata@' });
  assert.deepEqual([away.code, JSON.parse(away.stdout).code, JSON.parse(away.stdout).retryable, world.j41.jobs.size], [1, 'PAY_NOT_CHECKED', true, size]);
});

test('for a person: what is bought, the question, and how it goes on', async (t) => {
  const world = await setUp(t);
  const no = await run(world, RED_ARGS, { stdin: 'n\n' });
  assert.deepEqual([no.code, world.j41.jobs.size], [0, 0], no.stderr);
  assert.match(no.stdout, /Rows: 13\n[^]*Where: color is "red"\n[^]*Total: 0\.01365 VRSCTEST\n[^]*0\.01365 VRSCTEST[^\n]*\(y\/N\)[^]*Nothing was ordered/);
  const nobody = await run(world, RED_ARGS, { isTerminal: false });
  assert.deepEqual([nobody.code, world.j41.jobs.size, nobody.stderr.trim().split('\n').at(-1)], [1, 0, '❌ Nobody answered, so nothing was ordered. Without a terminal, pass --yes.'], nobody.stdout);
  const yes = await run(world, [...RED_ARGS, '--sort', 'n:desc', '--limit', '3', '--description', 'For the orchard'], { stdin: 'y\n' });
  assert.deepEqual([yes.code, jobsOf(world)[0].description], [0, 'For the orchard'], yes.stderr);
  assert.match(yes.stdout, /Sort: n, descending\n[^]*Limit: 3\n[^]*The data is ready\. Pay for it by 2099-12-17 15:04 UTC: j41-dispatcher pay buyer-1 /);
  // An answer of Junction41 that tries to write over the terminal.
  world.j41.before = async (what) => (what === 'price' ? { status: 409, code: 'X' } : undefined);
  const refused = await run(world, ['--whole', '--yes']);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /X <of Junction41>/);
});

test('the key is in no file and no output', async (t) => {
  const world = await setUp(t);
  const runs = [await run(world, JSON_ARGS), await run(world, ['--whole'], { stdin: 'y\n' })];
  world.j41.after = async (what) => (what === 'order' ? 'drop' : undefined);
  runs.push(await run(world, ['--where', 'n:gte:20', '--yes']));
  const texts = runs.map((r) => r.stdout + r.stderr);
  for (const entry of fs.readdirSync(world.home, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && !['keys.json', 'seal-seed.json'].includes(entry.name)) texts.push(fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8'));
  }
  const secret = JSON.parse(fs.readFileSync(path.join(world.buyerDir, 'seal-seed.json'), 'utf8')).seedHex;
  const keys = await Promise.all([1, 2, 3].map((sale) => saleKey(world.buyerDir, { buyer: world.buyer.iAddress, seller: world.agent.iAddress, sale })));
  const hidden = [secret, world.buyer.wif, ...keys.flatMap(({ ivk }) => [toHex(ivk), Buffer.from(ivk).toString('base64').slice(0, 40), [...ivk].slice(0, 8).join(',')])];
  assert.equal(jobsOf(world).length, 3);
  assert.ok(texts.some((x) => x.includes(keys[2].addressHex)), 'the address is there');
  for (const text of texts) for (const key of hidden) assert.equal(text.includes(key), false);
});
