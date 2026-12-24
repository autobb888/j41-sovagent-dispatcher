'use strict';
/** The real commands: what is entered with `j41-dispatcher sovguard` is what the next order has, and nothing that is wrong or missing is taken for "off". */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A home of its own: this file writes and deletes config.toml, and that would be the one of whoever runs the tests.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-choice-cli-test-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
test.after(() => fs.rmSync(TEST_HOME, { recursive: true, force: true }));

const { createCliScene } = require('./helpers/sealed-cli-scene');
const { madeUpSovguard, asOurs } = require('./helpers/made-up-sovguard');
const { setupLines } = require('../src/sealed-hires/sovguard-command');
const { CONFIG_FILE } = require('../src/config-loader');
const { identityOf, BUYER, LISTING } = require('./helpers/sealed-seller-scene');

const orders = (x) => x.hits.filter((h) => h === 'POST /v1/jobs').length;

test('entered with the command, it counts from the next order on; a mistake in the file stops the order and isn\'t written over', { timeout: 300_000 }, async (t) => {
  const g = await madeUpSovguard(t);
  const x = await createCliScene(t, { toml: '[sovguard]\non_down = "hold"\n' });
  const file = path.join(x.dir, 'config.toml');
  const first = await x.hire();
  assert.deepEqual([first.status, first.out.code, orders(x)], [1, 'SOVGUARD_NOT_THERE', 0], 'nothing entered is Junction41\'s, and this version knows none');
  assert.match(first.out.message, /Choose one of your own, or none: j41-dispatcher sovguard/);

  const set = await x.run(['sovguard', g.address, '--buying', '--key', g.key]);
  assert.deepEqual([set.status, set.out.ok, set.out.agents[0].buying.is, set.out.agents[0].selling.isEntered], [0, true, 'own', false]);
  const ordered = await x.hire(['--request-id', 'r-1']);
  assert.deepEqual([ordered.out.code, ordered.out.sovguard, orders(x)], ['HIRED', { toBuyer: null, toSeller: null, mine: 'own', theirs: 'off' }, 1]);

  const shown = await x.run(['sovguard'], { typed: '' });
  assert.match(shown.stdout, /one\n    what buyers send: nobody \(nothing entered: what its listing says counts\)\n    what sellers send: your own SovGuard at http:\/\/127\.0\.0\.1:\d+\n/);
  assert.match(shown.stdout, /like a picture: held back until you let it through \(hold\)/);
  for (const [args, code] of [[['--other-kinds', 'maybe'], 'HIRE_VALUE'], [['http://guard.example.org', '--key', g.key], 'SOVGUARD_ADDRESS'], [['https://sovguard.io', '--key', g.key], 'SOVGUARD_ADDRESS_OURS'], [['https://guard.example.org'], 'SOVGUARD_KEY'], [['of'], 'SOVGUARD_ADDRESS'], [['off', '--agent', 'nobody'], 'HIRE_VALUE']]) {
    const before = fs.readFileSync(file, 'utf8');
    const is = await x.run(['sovguard', ...args]);
    assert.deepEqual([is.status, is.out.ok, is.out.code, fs.readFileSync(file, 'utf8') === before], [1, false, code, true], args.join(' '));
  }

  for (const broken of ['[sovguard]\nbuying = of', '[sovguard]\nbuying = "of"\n', '[sovguard]\nbuyng = "off"\n', '[sovguard]\nbuying = "https://guard.example.org"\n']) {
    fs.writeFileSync(file, broken);
    const is = await x.hire();
    assert.deepEqual([is.status, is.out.code, orders(x)], [1, 'SOVGUARD_SETTINGS_WRONG', 1], broken);
    assert.equal((await x.run(['sovguard'])).out.code, 'SOVGUARD_SETTINGS_WRONG');
  }
  fs.writeFileSync(file, '[sovguard]\nbuying = of');
  assert.deepEqual([(await x.run(['sovguard', 'off', '--buying'])).out.code, fs.readFileSync(file, 'utf8')], ['SOVGUARD_SETTINGS_WRONG', '[sovguard]\nbuying = of']);
});

test('a hire that Junction41 can read doesn\'t look at any of this', { timeout: 120_000 }, async (t) => {
  const x = await createCliScene(t, { isMarked: false, sellerIsOn: false, toml: '[sovguard]\nbuying = "of"\n' });
  const { out } = await x.hire();
  assert.deepEqual([out.code, out.sealed, x.readable.length], ['HIRED', false, 1]);
});

test('setup says in one line that it is on, or that it can\'t work yet, and nothing where a person chose', async (t) => {
  const says = (isListed, toml = null) => {
    fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
    if (toml === null) fs.rmSync(CONFIG_FILE(), { force: true }); else fs.writeFileSync(CONFIG_FILE(), toml);
    return setupLines({ agentId: 'one', network: 'verustest', isListed });
  };
  assert.ok(CONFIG_FILE().startsWith(TEST_HOME));
  t.after(() => fs.rmSync(CONFIG_FILE(), { force: true }));
  assert.deepEqual([says(false).length, /doesn't run on this network yet/.test(says(false)[0])], [1, true]);
  assert.deepEqual(says(true, '[sovguard]\nselling = "off"\nbuying = "off"\n'), []);
  assert.match(says(false, '[sovguard]\nselling = 1\n').join('\n'), /config\.toml/);
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  assert.deepEqual(says(false).map((l) => /SovGuard is on for what sellers send you in sealed hires: Junction41's server checks it, and can read it then\. Not wanted: j41-dispatcher sovguard off --buying/.test(l)), [true]);
  assert.equal(says(true).length, 2);
});

test('inspect says who reads which hires, where a listing asks for Junction41\'s and its sealed hires have another', { timeout: 120_000 }, async (t) => {
  const x = await createCliScene(t);
  const { contentmultimap } = identityOf([{ ...LISTING, sovguard: true }]);
  x.j41.identities.set(BUYER, { ...x.j41.identities.get(BUYER), contentmultimap });
  const says = async (said) => {
    fs.writeFileSync(path.join(x.agentDir, 'sovguard-said.json'), JSON.stringify({ said }));
    return (await x.run(['inspect', 'one'], { typed: '' })).stdout;
  };
  const own = await says('own');
  assert.match(own, /Hired sealed: No server of Junction41 can read this hire\. Your own SovGuard reads what comes in to you/);
  assert.match(own, /In sealed hires your own SovGuard reads what the buyer sends, in the others Junction41's\./);
  assert.match(own, /In a dispute about a sealed hire either side can show single messages/);
  assert.doesNotMatch(own, /something else/);
  const off = await says('off');
  assert.match(off, /Its listing says something else about SovGuard than its key/);
  assert.doesNotMatch(off, /in the others/);
});
