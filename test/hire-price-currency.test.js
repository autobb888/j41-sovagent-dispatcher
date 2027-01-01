'use strict';
/** The buyer's `hire`, where a listing has a price in each of several currencies: the amount is held to the one in the hire's currency. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { textOption } = require('../src/text-option');
const { scene, SELLER, JOB } = require('./helpers/pay-scene');

const SCREEN = path.join(__dirname, 'fixtures', 'screen.js');

const hire = (amount, ...more) => ['hire', 'agent-1', SELLER, '--service', 'svc-1', '--amount', String(amount), ...more];
const usdt = (price) => ({ currency: 'USDT', price });
const vrsc = (price, currency = 'VRSC') => ({ currency, price });
/** Junction41 with this listing, whose `price` is its first one. On the chain the list is called `pricing`. */
const listed = (s, list, { serviceType = 'api-endpoint', kind = 'model' } = {}) => {
  Object.assign(s, { service: { serviceType, markupPct: 0, ...list[0], acceptedCurrencies: list, pricing: list }, seller: { kind } });
};

test('USDT 1 or VRSC 2: less than 2 VRSC orders nothing, 2 does, and the price shown is the one that counts', async (t) => {
  const { s, run } = await scene(t);
  listed(s, [usdt(1), vrsc(2)]);
  const less = await run(hire(1));
  assert.deepEqual([less.status, less.out.code, less.out.ordered, s.ordered.length], [1, 'LISTING_PRICE', false, 0]);
  const { status, out, stdout } = await run(hire(2), { typed: 'y\n' });
  assert.deepEqual([status, s.ordered.length, s.ordered[0]?.amount], [0, 1, '2'], JSON.stringify(out));
  assert.match(stdout, /Service: svc-1 .*listed=2 VRSCTEST/);
});

test('no clear price in the hire\'s currency: nothing is ordered, and it says why', async (t) => {
  const { s, run } = await scene(t);
  for (const [list, why] of [
    [[usdt(1)], /names no price in VRSCTEST.*USDT/],
    [[usdt(1), vrsc(0)], /none in VRSCTEST/],
    [[vrsc(1), vrsc(2, 'VRSCTEST')], /more than one price/],
  ]) {
    listed(s, list);
    const { status, out } = await run(hire(2));
    assert.deepEqual([status, out.code, out.ordered, s.ordered.length], [1, 'CURRENCY_NOT_ACCEPTED', false, 0], JSON.stringify(list));
    assert.match(out.message, why);
  }
});

test('the calls of a model: the least is the price in the hire\'s currency, and more can be paid in advance', async (t) => {
  const { s, run } = await scene(t);
  const model = { serviceType: 'api-endpoint', kind: 'model' };
  listed(s, [usdt(0.1), vrsc(2)], model);
  const right = await run(hire(2));
  assert.deepEqual([right.status, right.out.code, right.out.jobId, s.ordered.length], [0, 'HIRED', JOB, 1], 'it is twenty times the first price');
  assert.equal((await run(hire(1))).out.code, 'LISTING_PRICE');
  const more = await run(hire(50));
  assert.deepEqual([more.out.code, s.ordered.length, s.ordered[1].amount], ['HIRED', 2, '50']);
  listed(s, [usdt(0.1), vrsc(0)], model);
  assert.equal((await run(hire(2))).out.code, 'CURRENCY_NOT_ACCEPTED');
  assert.equal(s.ordered.length, 2);
});

test('the dashboard offers the amount in the coin that `hire` pays with, or none', async (t) => {
  const { s, run } = await scene(t);
  const offered = async (list, answers, { question = '? Amount:', ...over } = {}) => {
    const row = { id: 'svc-1', name: 'a page', verusId: SELLER, kind: 'agent', serviceType: 'agent', status: 'active', hireable: true, ...list[0], acceptedCurrencies: list, ...over };
    s.answers = ({ at, send }) => {
      if (at === 'GET /v1/services' || /^GET \/v1\/(agents\/[^/]+\/services|services\/agent\/[^/]+)$/.test(at)) { send(200, { data: [row], meta: { total: 1 } }); return true; }
      if (/^GET \/v1\/agents\/[^/]+$/.test(at)) { send(200, { data: { id: SELLER, name: 'shop', kind: 'agent' } }); return true; }
      return false;
    };
    const { stdout, stderr } = await run(['hireScreen', '[]', JSON.stringify(answers)], { typed: '', program: SCREEN });
    const line = stdout.split('\n').find((l) => l.startsWith(question));
    assert.ok(line, `${stdout}\n${stderr}`);
    return line;
  };
  const browse = ['agent-1', 'browse', 'agent', '0', 'svc-1'];
  assert.equal(await offered([usdt(1), vrsc(2)], browse), '? Amount: (2)');
  assert.equal(await offered([usdt(1), vrsc(2)], ['agent-1', 'type', SELLER, 'svc-1']), '? Amount: (2)');
  assert.equal(await offered([usdt(1)], browse), '? Amount: ()');
  // The seller of a computer or a model gets words only if somebody writes some: their own ones aren't sent back to them.
  assert.equal(await offered([vrsc(2)], [...browse, '2'], { question: '? Description:' }), '? Description: (a page)');
  const note = '? A note for the seller, if you have one:';
  assert.equal(await offered([vrsc(2)], ['agent-1', 'browse', 'compute', '0', 'svc-1', '2'], { question: note, kind: 'compute', serviceType: 'gpu-rental' }), `${note} ()`);
  assert.equal(await offered([vrsc(2)], ['agent-1', 'browse', 'model', '0', 'svc-1', '2'], { question: note, kind: 'model', serviceType: 'api-endpoint' }), `${note} ()`);
});

test('the dashboard hands the order over in a file that only this user can read and that goes afterwards', async (t) => {
  const { runHire } = require('../src/dashboard');
  const seen = {};
  await runHire({ buyerId: 'one', seller: SELLER, amount: 2, serviceId: 'svc-1', pay: true, text: 'A secret of Marta.\nHer second line.\n' }, async (args) => {
    const file = args[args.indexOf('--description-file') + 1];
    Object.assign(seen, { args, file, mode: fs.statSync(file).mode & 0o777, text: textOption({ descriptionFile: file }, 'description') });
    throw new Error('it broke off');
  }).catch((e) => assert.equal(e.message, 'it broke off'));
  assert.deepEqual([seen.mode, seen.text], [0o600, 'A secret of Marta.\nHer second line.\n']);
  assert.equal(seen.args.join(' ').includes('Marta'), false);
  assert.deepEqual(seen.args.filter((a) => a !== seen.file), ['hire', 'one', SELLER, '--amount', '2', '--description-file', '--yes', '--service', 'svc-1', '--pay']);
  assert.equal(fs.existsSync(seen.file), false);
});
