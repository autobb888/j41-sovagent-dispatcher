'use strict';
/** The commands of this program, for a VerusID that only buys: each one is sorted, and those that make it sell say no before they do anything. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { HOME, agentsDir, door, layOut } = require('./helpers/guest-home');
const cli = require('../src/cli.js');
const { SORTED, refusal } = require('../src/buying/commands');

const SHOP = 'iATtWmAcKBsX38sQNCFdyd6AbAPUx8Wctj';
test.before(async () => {
  await layOut();
  await door.create('shop');
  door.saveFacts('shop', { iAddress: SHOP, identity: 'shop.agentplatform@', role: 'buyer' });
});

const names = (at, before = '') => at.commands.flatMap((c) => [`${before}${c.name()}`, ...names(c, `${before}${c.name()} `)]);
const no = (name, args = [], options = {}) => refusal({ name, args, options }, { door });

test('every command is sorted, and none is sorted that isn\'t there', () => {
  const all = names(cli.program);
  assert.deepEqual(all.filter((n) => !Object.hasOwn(SORTED, n)), [], 'say in src/buying/commands.js whether it makes a VerusID sell that only buys');
  assert.deepEqual(Object.keys(SORTED).filter((n) => !all.includes(n)), []);
  assert.equal(no('made-up', ['x', 'shop']).code, 'BUYER_CANT', 'one that nobody sorted is refused');
  assert.equal(no('made-up', [], { as: 'shop' }).code, 'BUYER_CANT');
  assert.equal(no('made-up', ['mine'], { as: 'mine' }), null);
});

const SELLS = [
  ...['register', 'setup', 'finalize', 'activate', 'allowlist', 'sales-mode', 'availability', 'accept-job', 'seller-seal-address', 'update-profile', 'api-setup', 'service-price', 'listing terms', 'data-setup',
    'datasets publish', 'skill publish', 'rental-setup', 'tunnel-setup', 'apply-bounty', 'helpers'].map((name) => [name, ['shop', 'x']]),
  ['offer', ['set', 'shop', 'o']], ['packs', ['add', 'shop', 'l']], ['site', ['add', 'shop', 'l']], ['keys', ['move', 'shop']], ['wanted', ['answer', 'shop', 'card', 'data']],
];
const FINE = [
  ['hire', ['shop', 'x@']], ['pay', ['shop', 'job']], ['data-open', ['shop', 'job']], ['z-address', ['shop']], ['set-authorities', ['shop']], ['buyer add', ['shop']], ['buyer empty', ['shop']], ['harness', ['add', 'p'], { as: 'shop' }],
  ['offer', ['list', 'shop']], ['offer', ['retire', 'shop', 'o']], ['wanted', ['post', 'shop']], ['service-remove', ['shop', 's']], ['deactivate', ['shop']], ['wallet', ['show', 'shop']], ['inspect', ['shop']], ['start', []],
  ['accept-job', ['mine', 'shop']], // only who is made to sell counts
];

test('what makes it sell says no, by any of its names, and does it for one that sells', () => {
  for (const [name, args] of SELLS) {
    for (const called of ['shop', 'shop.agentplatform@', 'SHOP.agentplatform', SHOP]) {
      const is = no(name, args.map((v) => (v === 'shop' ? called : v)));
      assert.equal(is?.code, 'BUYER_CANT', `${name} as ${called}`);
      assert.match(is.message, /^shop only buys\. /);
    }
    assert.equal(no(name, args.map((v) => (v === 'shop' ? 'mine' : v))), null, name);
  }
  for (const [name, args, options] of FINE) assert.equal(no(name, args, options), null, `${name} ${args.join(' ')}`);
});

const run = (...args) => spawnSync(process.execPath, ['--require', path.join(__dirname, 'helpers', 'no-network.js'), path.join(__dirname, '..', 'src', 'cli.js'), ...args], { env: { ...process.env, HOME, NODE_ENV: '', J41_API_URL: 'http://127.0.0.1:9', J41_NETWORK: 'verustest' }, encoding: 'utf8', timeout: 60_000 });

test('the program itself stops before it does anything', () => {
  const before = fs.readdirSync(path.join(agentsDir, 'shop'));
  for (const args of [['update-profile', 'shop', '--description', 'x'], ['listing', 'terms', 'shop', 'l', '--modes', 'pass', '--capacity', '1/1'], ['offer', 'set', SHOP, 'o', '--refund-percent', '50']]) {
    const is = run(...args);
    assert.equal(is.status, 1, args.join(' '));
    assert.match(is.stderr, /❌ shop only buys\. /, args.join(' '));
    assert.equal(is.stdout, '', args.join(' '));
  }
  assert.deepEqual(fs.readdirSync(path.join(agentsDir, 'shop')), before);
});

test('the menu doesn\'t offer it where a listing is made or changed', () => {
  const screen = (name, ...args) => spawnSync(process.execPath, ['--require', path.join(__dirname, 'helpers', 'no-network.js'), path.join(__dirname, 'fixtures', 'screen.js'), name, JSON.stringify(args), '[]'],
    { env: { ...process.env, HOME, NODE_ENV: 'test', J41_API_URL: 'http://127.0.0.1:9', J41_NETWORK: 'verustest' }, encoding: 'utf8', timeout: 60_000 }).stdout;
  for (const [name, ...args] of [['configureServicesScreen'], ['batchActivateScreen', true], ['apiEndpointSetupScreen']]) {
    const is = screen(name, ...args);
    assert.match(is, /mine/, name);
    assert.doesNotMatch(is, /shop/, name);
  }
  assert.match(screen('agentDetailScreen', 'mine'), /Finalize/);
  const shop = screen('agentDetailScreen', 'shop');
  assert.match(shop, /only buys/);
  assert.match(shop, /View Jobs/);
  assert.doesNotMatch(shop, /Finalize|Activate|Sales mode|Update Profile|Retry/i);
});
