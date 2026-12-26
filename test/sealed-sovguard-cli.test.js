'use strict';
/** The real commands: what is entered with `j41-dispatcher sovguard` is what the next order has, and nothing that is wrong or missing is taken for "off". */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const TOML = require('@iarna/toml');

// A home of its own: this file writes and deletes config.toml, and that would be the one of whoever runs the tests.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-choice-cli-test-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
test.after(() => fs.rmSync(TEST_HOME, { recursive: true, force: true }));

const { createCliScene } = require('./helpers/sealed-cli-scene');
const { madeUpSovguard, asOurs, noneOfOurs } = require('./helpers/made-up-sovguard');
const { onboardingRig } = require('./helpers/onboarding-j41');
const { identityOf, BUYER, LISTING } = require('./helpers/sealed-seller-scene');

const ON = path.join(__dirname, 'fixtures', 'sealed-hires-on.js');
const OURS = path.join(__dirname, 'fixtures', 'sovguard-ours.js');
const orders = (x) => x.hits.filter((h) => h === 'POST /v1/jobs').length;

test('entered with the command, it counts from the next order on; a mistake in the file stops the order and isn\'t written over', { timeout: 300_000 }, async (t) => {
  const g = await madeUpSovguard(t);
  const x = await createCliScene(t, { toml: '[sovguard]\non_down = "hold"\n' });
  const file = path.join(x.dir, 'config.toml');
  x.ours = noneOfOurs(t);
  x.lists([{ ...LISTING, sovguard: true }]);
  const first = await x.hire();
  assert.deepEqual([first.status, first.out.code, first.out.sovguard.mine, orders(x)], [0, 'HIRED', 'off', 1], 'the listing says yes, this version knows none of Junction41\'s, and nobody is stopped');
  assert.equal(first.out.sovguardWaiting, true, 'a program hears it too');
  const asked = await x.hire([], { typed: 'n\n' });
  assert.match(asked.stdout, /Your listing says yes to SovGuard, but Junction41's doesn't run for sealed hires yet: nobody checks what the seller sends you/);
  await x.run(['sovguard', 'junction41', '--buying']);
  const chosen = await x.hire();
  assert.deepEqual([chosen.status, chosen.out.code, orders(x)], [1, 'SOVGUARD_NOT_THERE', 1], 'whoever entered it themselves is told that there is none');
  assert.match(chosen.out.message, /Choose one of your own, or none: j41-dispatcher sovguard/);
  await x.run(['sovguard', 'unset', '--buying']);
  x.lists([LISTING]);

  const set = await x.run(['sovguard', g.address, '--buying', '--key', g.key]);
  assert.deepEqual([set.status, set.out.ok, set.out.agents[0].buying.is, set.out.agents[0].selling.isEntered], [0, true, 'own', false]);
  const ordered = await x.hire(['--request-id', 'r-1']);
  assert.deepEqual([ordered.out.code, ordered.out.sovguard, orders(x)], ['HIRED', { toBuyer: null, toSeller: null, mine: 'own', theirs: 'off' }, 2]);

  const shown = await x.run(['sovguard'], { typed: '' });
  assert.match(shown.stdout, /one\n    what buyers send: off \(your listing on the chain says no\)\n    what sellers send: on, your own SovGuard at http:\/\/127\.0\.0\.1:\d+ \(entered here\)\n/);
  assert.match(shown.stdout, /like a picture: held back until you let it through \(hold\)/);
  for (const [args, code] of [[['--other-kinds', 'maybe'], 'HIRE_VALUE'], [['http://guard.example.org', '--key', g.key], 'SOVGUARD_ADDRESS'], [['https://sovguard.io', '--key', g.key], 'SOVGUARD_ADDRESS_OURS'], [['https://guard.example.org'], 'SOVGUARD_KEY'], [['of'], 'SOVGUARD_ADDRESS'], [['off', '--agent', 'nobody'], 'HIRE_VALUE']]) {
    const before = fs.readFileSync(file, 'utf8');
    const is = await x.run(['sovguard', ...args]);
    assert.deepEqual([is.status, is.out.ok, is.out.code, fs.readFileSync(file, 'utf8') === before], [1, false, code, true], args.join(' '));
  }

  for (const broken of ['[sovguard]\nbuying = of', '[sovguard]\nbuying = "of"\n', '[sovguard]\nbuyng = "off"\n', '[sovguard]\nbuying = "https://guard.example.org"\n']) {
    fs.writeFileSync(file, broken);
    const is = await x.hire();
    assert.deepEqual([is.status, is.out.code, orders(x)], [1, 'SOVGUARD_SETTINGS_WRONG', 2], broken);
    assert.equal((await x.run(['sovguard'])).out.code, 'SOVGUARD_SETTINGS_WRONG');
  }
  fs.writeFileSync(file, '[sovguard]\nbuying = of');
  assert.deepEqual([(await x.run(['sovguard', 'off', '--buying'])).out.code, fs.readFileSync(file, 'utf8')], ['SOVGUARD_SETTINGS_WRONG', '[sovguard]\nbuying = of']);
});

test('the help says for which hires the listing decides, and what a no in it means', async (t) => {
  const x = await createCliScene(t);
  const help = (await x.run(['sovguard', '--help'], { typed: '' })).stdout.replace(/\s+/g, ' ');
  assert.match(help, /In hires that Junction41 can read its yes switches SovGuard on, and with its no it is off unless the buyer switches it on/);
  assert.doesNotMatch(help, /always follow the listing/);
});

test('a hire that Junction41 can read doesn\'t look at any of this', { timeout: 120_000 }, async (t) => {
  const x = await createCliScene(t, { isMarked: false, sellerIsOn: false, toml: '[sovguard]\nbuying = "of"\n' });
  const { out } = await x.hire();
  assert.deepEqual([out.code, out.sealed, x.readable.length], ['HIRED', false, 1]);
});

test('nobody is stopped who has nothing in their content map: the hire goes out, with nobody\'s SovGuard, and says so', { timeout: 120_000 }, async (t) => {
  const x = await createCliScene(t);
  const asked = await x.hire([], { typed: 'n\n' });
  assert.match(asked.stdout, /Who reads it: No server of Junction41 can read this hire\./);
  const { out } = await x.hire();
  assert.deepEqual([out.code, out.sovguard, orders(x)], ['HIRED', { toBuyer: null, toSeller: null, mine: 'off', theirs: 'off' }, 1]);
  const shown = await x.run(['sovguard']);
  assert.deepEqual([shown.out.agents[0].buying, shown.out.agents[0].selling.why], [{ is: 'off', why: 'nothing', isEntered: false, code: null }, 'nothing']);
});

test('a yes in the content map is Junction41\'s for the next order; what can\'t be read stops it, and says how to go on', { timeout: 180_000 }, async (t) => {
  const x = await createCliScene(t);
  x.ours = asOurs(t, await madeUpSovguard(t, { isOurs: true }), { chains: [x.s.chain], j41: x.j41 });
  x.lists([{ ...LISTING, sovguard: true }]);
  const says = await x.hire([], { typed: 'n\n' });
  assert.match(says.stdout, /Who reads it: Junction41's SovGuard reads what comes in to the buyer\./);
  assert.match(says.stdout, /SovGuard is on for what sellers send you in sealed hires, because your listing says yes: [^\n]*sovguard off --buying/);
  const { out } = await x.hire();
  assert.deepEqual([out.code, out.sovguard.toBuyer, out.sovguard.mine], ['HIRED', 'j41', 'j41']);
  x.lists([LISTING], { j41: false });
  const no = await x.hire();
  assert.deepEqual([no.status, no.out.code, no.out.retryable, orders(x)], [1, 'SOVGUARD_LISTING_UNREAD', true, 1]);
  assert.match(no.out.message, /j41-dispatcher sovguard off \| junction41 \| <address> --buying/);
  const shown = await x.run(['sovguard']);
  assert.deepEqual([shown.out.agents[0].buying.is, shown.out.agents[0].buying.code], [null, 'SOVGUARD_LISTING_UNREAD']);
});

test('the command shows a seller of whom nothing notes a choice what to do, and "unset" gives them what their listing says', { timeout: 120_000 }, async (t) => {
  const x = await createCliScene(t);
  x.ours = asOurs(t, await madeUpSovguard(t, { isOurs: true }), { chains: [x.s.chain], j41: x.j41 });
  x.lists([{ ...LISTING, sovguard: true }]);
  fs.writeFileSync(path.join(x.agentDir, 'sovguard-said.json'), JSON.stringify({ said: 'off' }));
  const selling = (is) => { const { is: what, why, code } = is.out.agents[0].selling; return [what, why, code]; };
  assert.deepEqual(selling(await x.run(['sovguard'])), [null, null, 'SOVGUARD_CHOICE_NEEDED']);
  assert.deepEqual(selling(await x.run(['sovguard', 'unset'])), ['junction41', 'listing', null]);
  assert.deepEqual(selling(await x.run(['sovguard', 'off'])), ['off', 'entered', null]);
  fs.writeFileSync(path.join(x.dir, 'config.toml'), '');
  assert.deepEqual(selling(await x.run(['sovguard'])), [null, null, 'SOVGUARD_CHOICE_NEEDED'], 'entered, and gone');
});

/** The real `setup` of a buyer, who makes no listing. `answer`: what is typed at the terminal, or null without one; `ours`: whether the SDK names a SovGuard of Junction41's. */
async function setUp(t, { answer = null, ours = true, args = [] } = {}) {
  const g = ours ? await madeUpSovguard(t, { isOurs: true }) : { known: null };
  const { home, j41, start } = await onboardingRig(t, { isQuick: true, ...(answer !== null && { answer: (q) => (/SovGuard/.test(q) || /\(y\/N\)/.test(q) ? answer : '') }) });
  j41.status = 'registered';
  const file = path.join(home, '.j41', 'dispatcher', 'config.toml');
  const before = process.env.NODE_OPTIONS;
  const run = async (now = g) => {
    Object.assign(process.env, { NODE_OPTIONS: `--require ${ON} --require ${OURS}`, SOVGUARD_OURS: JSON.stringify(now.known) });
    try {
      const is = start('setup', 'agent-1', 'newbie', '--profile-name', 'n', '--profile-description', 'd', ...args);
      assert.equal(await is.done, 0, is.out);
      return is.out;
    } finally {
      if (before === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = before;
      delete process.env.SOVGUARD_OURS;
    }
  };
  return { run, config: () => (fs.existsSync(file) ? TOML.parse(fs.readFileSync(file, 'utf8')).sovguard ?? null : null) };
}
const ASKS = /Shall Junction41's SovGuard check what sellers send you in sealed hires\?/;

test('setup at a terminal asks a buyer once; a yes is entered for this sovagent, a no isn\'t', { timeout: 180_000 }, async (t) => {
  const yes = await setUp(t, { answer: 'y' });
  assert.match(await yes.run(), ASKS);
  assert.deepEqual(yes.config(), { agents: { 'agent-1': { buying: 'junction41' } } });
  assert.doesNotMatch(await yes.run(), ASKS);
  const no = await setUp(t, { answer: '' });
  const out = await no.run();
  assert.match(out, ASKS);
  assert.match(out, /SovGuard is off for what sellers send you in sealed hires/);
  assert.equal(no.config(), null);
  assert.doesNotMatch(await no.run(), ASKS, 'once');
});

test('while Junction41\'s isn\'t there setup asks nobody, and says so; once it is there the same setup asks', { timeout: 180_000 }, async (t) => {
  const early = await setUp(t, { answer: 'y', ours: false });
  const out = await early.run();
  assert.doesNotMatch(out, ASKS);
  assert.match(out, /SovGuard is off for what sellers send you in sealed hires: nobody checks it\. Junction41's doesn't run for sealed hires yet\./);
  assert.equal(early.config(), null, 'a yes would stop every order');
  assert.match(await early.run(await madeUpSovguard(t, { isOurs: true })), ASKS);
  assert.deepEqual(early.config(), { agents: { 'agent-1': { buying: 'junction41' } } });
});

test('setup without a terminal, or with --yes, asks nobody: it is off, and says how to switch it on; with a listing the listing says it', { timeout: 180_000 }, async (t) => {
  for (const o of [{}, { answer: 'y', args: ['--yes'] }]) {
    const x = await setUp(t, o);
    const out = await x.run();
    assert.doesNotMatch(out, ASKS);
    assert.match(out, /SovGuard is off for what sellers send you in sealed hires[^\n]*j41-dispatcher sovguard junction41 --buying/);
    assert.equal(x.config(), null);
  }
  const listed = await setUp(t, { answer: 'y', args: ['--service-name', 'Reviews', '--service-price', '1', '--service-description', 'Reviews of code', '--service-sovguard'] });
  const out = await listed.run();
  assert.doesNotMatch(out, ASKS);
  assert.match(out, /SovGuard is on for what buyers send you in sealed hires, because your listing says yes/);
  assert.match(out, /SovGuard is on for what sellers send you in sealed hires, because your listing says yes/);
  assert.equal(listed.config(), null);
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
