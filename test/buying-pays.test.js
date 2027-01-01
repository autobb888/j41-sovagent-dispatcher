'use strict';
/**
 * Every command that pays, for a VerusID that only buys (`buyer add`) and whose money lies at the address of its key: what the payment takes comes over to its i-address
 * first, and then the payment goes out from there. A payment that doesn't say whom it pays goes nowhere, and a mistake of this program is said in words.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scene, pays, JOB, SELLER } = require('./helpers/pay-scene');
const { paused } = require('./helpers/paused-scene');
const { purse } = require('./helpers/purse');
const { setUp, buy, run: runData } = require('./helpers/sale-buyer');
const { deliver } = require('./helpers/sale-world');

/** It looks again at once whether the money is there. */
const env = { NODE_OPTIONS: `--require ${path.join(__dirname, 'helpers', 'quick-waits.js')}` };
const STAYS = 2_000_000;
const HAS = 9e8;
const money = { purse: (i, r) => purse(i, r, HAS), looks: true };

/** The two transactions: the money comes over, and the payment takes it from there, with the change back to the i-address. */
function paidFrom(p, { i, r }, [price, fee], what) {
  assert.equal(p.sent.length, 2, `${what}: ${JSON.stringify(p.sent)}`);
  assert.deepEqual(p.sent[0].to, [[i, HAS - STAYS - 10_000], [r, STAYS]], what);
  assert.deepEqual([p.sent[1].from, p.sent[1].to], [[p.sent[0].txid], [['somebody else', price], ['somebody else', fee], [i, HAS - STAYS - 20_000 - price - fee]]], what);
}

const COMMANDS = {
  pay: { args: ['pay', 'agent-1', JOB], sats: [2e8, 1e7] },
  'hire --pay': { args: ['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', '2', '--pay'], sats: [2e8, 1e7] },
  extend: { args: ['extend', 'agent-1', JOB, '--amount', '1'], sats: [1e8, 5e6], job: { status: 'in_progress' } },
  'pay-rework': {
    args: ['pay-rework', 'agent-1', JOB], sats: [1e8, 5e6], job: { status: 'rework', reworkInvoice: { extensionId: 'rw-1', amount: 1, fee: 0.05 } },
    extensions: [{ id: 'rw-1', kind: 'rework', amount: 1, status: 'approved', agentTxid: null, feeTxid: null }],
  },
  reactivate: { args: ['reactivate', 'agent-1', JOB], sats: [1e8, 5e6], world: paused },
};

for (const [what, { args, sats, job = {}, extensions = [], world = scene }] of Object.entries(COMMANDS)) {
  test(`${what}: one that only buys pays from its i-address, once its money has come over`, async (t) => {
    const w = await world(t, money);
    const { s, run } = w;
    Object.assign(s.job, job);
    s.extensions.push(...structuredClone(extensions));
    const { out, stderr } = await run(args, { env });
    const { payment: { address, platformFeeAddress } } = s.job; // `hire` makes that job
    assert.equal(out.ok, true, `${JSON.stringify(out)}\n${stderr}`);
    paidFrom(s.purse, { i: s.buyer, r: s.address }, sats, what);
    assert.deepEqual([address, platformFeeAddress].map((to) => pays(s.broadcasts[1], to)), [true, true]);
    assert.equal(out.txid, s.purse.sent[1].txid);
  });
}

test('data and a skill are paid for like the rest: with `pay`, and with `hire --pay`, which goes on with the order that is there', async (t) => {
  for (const isOne of [false, true]) {
    const world = await setUp(t);
    world.j41.ordered = (job) => deliver(world, job);
    const { address: r, iAddress: i } = world.buyer;
    const file = path.join(world.buyerDir, 'keys.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), role: 'buyer' }), { mode: 0o600 });
    world.j41.network.purse = purse(i, r, HAS);
    const { result } = await buy(world, undefined, { start: Date.now(), now: Date.now });
    assert.equal(result.code, 'DATA_READY', result.message);
    const args = isOne ? ['hire', 'buyer-1', world.agent.iAddress, '--dataset', 'apples', '--where', 'color:eq:red', '--pay', '--json', '--yes'] : ['pay', 'buyer-1', result.jobId, '--json', '--yes'];
    world.j41.now = Date.now;
    const { stdout, stderr } = await runData(world, args, { env });
    assert.doesNotMatch(stdout + stderr, /Cannot read|undefined/);
    paidFrom(world.j41.network.purse, { i, r }, [1_300_000, 65_000], `${isOne ? 'hire --pay' : 'pay'}: ${stdout}\n${stderr}`);
  }
});

test('a payment that doesn\'t say whom it pays, or how much, is refused before anything is noted or sent', async (t) => {
  const { payJobOnce } = require('../src/hire-payment');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-outputs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const outputs of [undefined, null, [], [{ address: SELLER }], [{ amount: 1 }], [{ address: SELLER, amount: 0 }], [{ address: SELLER, amount: 1 }, { address: undefined, amount: 0.05 }]]) {
    for (const isShielded of [false, true]) {
      const givenBack = [];
      const never = (what) => async () => assert.fail(`${what} for ${JSON.stringify(outputs)}`);
      await assert.rejects(payJobOnce({
        dir, jobId: 'job-1', buyer: 'agent-1', amount: 1, outputs, isShielded, stamps: { load: () => null, save: never('stamped'), clear: () => {}, bring: never('brought') },
        send: never('sent'), report: never('reported'), lookup: never('looked up'), unsent: () => givenBack.push(1),
      }), (e) => e.code === 'PAY_NO_OUTPUTS' && /nothing was sent/.test(e.message) && !/undefined/.test(e.message));
      assert.deepEqual([fs.readdirSync(dir), givenBack], [[], [1]]);
    }
  }
});

test('a mistake of this program is no riddle for the person: what it means for the money, what to do, and the rest in a file', async (t) => {
  // Something in the program breaks right where the payment is made.
  const broken = path.join(__dirname, 'fixtures', 'payment-breaks.js');
  for (const [what, { args, job = {}, extensions = [], world = scene }] of Object.entries(COMMANDS)) {
    const { s, run, home } = await world(t, { looks: true });
    Object.assign(s.job, job);
    s.extensions.push(...structuredClone(extensions));
    const { out, status } = await run(args, { env: { NODE_OPTIONS: `--require ${broken}` } });
    assert.deepEqual([status, out.ok, s.broadcasts], [1, false, []], `${what}: ${JSON.stringify(out)}`);
    assert.match(out.message, /Nothing was sent|is created, but not paid/, what);
    assert.match(out.message, /This program made a mistake of its own/, what);
    assert.doesNotMatch(out.message, /Cannot read|undefined/, what);
    const file = path.join(home, '.j41', 'dispatcher', 'last-fault.txt');
    assert.ok(out.message.includes(file), out.message);
    assert.match(fs.readFileSync(file, 'utf8'), /Cannot read properties of undefined[\s\S]*payment-breaks\.js/);
  }
});

test('a network that is away is no mistake of this program', () => {
  const { isOwnFault, saidOf } = require('../src/own-fault');
  const away = new TypeError('fetch failed');
  const said = (cause) => saidOf(Object.assign(new TypeError('fetch failed'), { cause }));
  assert.deepEqual([isOwnFault(away), isOwnFault(new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }))], [false, false]);
  const [start, end] = ['Nobody answered: this computer has no connection to the internet, or the other side is away', '. Look at the connection, and then give the same command again.'];
  assert.equal(saidOf(away), start + end);
  assert.equal(said({ code: 'ENOTFOUND', hostname: 'api.example.com' }), `${start} (ENOTFOUND api.example.com)${end}`);
  assert.equal(said({ code: 'ECONNREFUSED', address: '127.0.0.1', port: 9 }), `${start} (ECONNREFUSED 127.0.0.1:9)${end}`);
  assert.equal(said({ code: 'ECONNREFUSED', errors: [{ code: 'ECONNREFUSED', address: '::1', port: 9 }] }), `${start} (ECONNREFUSED ::1:9)${end}`, 'several addresses were tried');
  assert.equal(isOwnFault(new TypeError('x is not a function')), true);
});

test('what the library and Junction41 say to whoever writes programs never reaches the person who runs one', () => {
  const { saidOf } = require('../src/own-fault');
  const { inWords } = require('../src/buy/ending');
  const over = Object.assign(new Error('Every hire is sealed. Use agent.orderSealed in place of createJob: it takes `derive`.'), { name: 'J41Error', code: 'FORM_OVER', statusCode: 410 });
  const words = 'Every order is sealed now, and this version of the program can\'t make one for this. Nothing was ordered. Bring it up to date and try again.';
  assert.deepEqual([saidOf(over), inWords(over, 'HIRE_NOT_MADE', { ordered: false })], [words, { ok: false, code: 'FORM_OVER', message: words, ordered: false }]);
});
