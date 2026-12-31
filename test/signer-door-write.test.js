'use strict';
/**
 * The door writes keys.json (src/signer: create, saveFacts), and nobody can make that file again: whatever happens to a
 * write, the key in it still signs what it signed before.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'door-write-'));
process.env.HOME = HOME; // the dashboard finds its sovagents there
process.env.NODE_ENV = 'test';
delete process.env.J41_KEYS_PASSPHRASE;
const AGENTS = path.join(HOME, '.j41', 'dispatcher', 'agents');
fs.mkdirSync(AGENTS, { recursive: true });
test.after(() => { process.stdin.destroy(); fs.rmSync(HOME, { recursive: true, force: true }); }); // the dashboard listens for Esc

const keystore = require('../src/keystore');
const { writeKeysFile } = require('../src/keys-file');
const { createDoor } = require('../src/signer');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
const g = require('./helpers/signing-goldens');

const TEXT = 'signed before and after';
const SIGNED = require('@junction41/sovagent-sdk/dist/identity/signer.js').signMessage(g.goldenWif(), TEXT, 'verustest');
const PUBLIC = { identity: 'golden.agentplatform@', iAddress: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg', address: g.GOLDEN_ADDRESS, network: 'verustest', kind: 'agent' };
const MASTER = path.join(HOME, 'master-key.json');
const POOLS = ['plain', 'unlocked', 'locked'];

const fileOf = (id) => path.join(AGENTS, id, 'keys.json');
const bytesOf = (id) => fs.readFileSync(fileOf(id), 'utf8');
const door = createDoor({ agentsDir: AGENTS, network: 'verustest', config: { signing: { mode: 'light' } } });
const open = () => { if (!keystore.isUnlocked()) keystore.unlock('a passphrase', MASTER); };

/** A sovagent of its own with the golden key, in a pool that is plain, or encrypted and then unlocked or locked. */
let made = 0;
function sovagent(t, pool, fields = PUBLIC) {
  const id = `a-${made += 1}`;
  t.after(() => keystore.lock());
  fs.mkdirSync(path.join(AGENTS, id));
  if (pool !== 'plain') { if (fs.existsSync(MASTER)) open(); else keystore.initMasterKey('a passphrase', MASTER); }
  writeKeysFile(fileOf(id), { wif: g.goldenWif(), ...fields });
  if (pool === 'locked') keystore.lock();
  assert.equal(bytesOf(id).includes(g.goldenWif()), pool === 'plain');
  return id;
}

/** The key in the file signs as before, and the file is as open or as locked as it was. */
async function stillSigns(id, pool) {
  assert.equal(bytesOf(id).includes(g.goldenWif()), pool === 'plain', 'no key in the clear where there was none');
  if (pool !== 'plain') open();
  assert.equal(await door.key(id).signMessage(TEXT), SIGNED);
  if (pool === 'locked') keystore.lock();
}

/** Whatever `work` prints as a warning. */
async function warningsOf(work) {
  const { warn } = console;
  const said = [];
  console.warn = (...a) => said.push(a.join(' '));
  try { await work(); } finally { console.warn = warn; }
  return said;
}

for (const pool of POOLS) {
  test(`public fields read and saved back keep the key (${pool})`, async (t) => {
    const id = sovagent(t, pool);
    const before = door.facts(id);
    const said = await warningsOf(async () => assert.deepEqual(door.saveFacts(id, before), before));
    assert.deepEqual(said, [], 'the net in keys-file.js has nothing to catch');
    assert.deepEqual(door.facts(id), { id, ...PUBLIC, hasKey: true });
    assert.equal('id' in JSON.parse(bytesOf(id)) || 'hasKey' in JSON.parse(bytesOf(id)), false);
    await stillSigns(id, pool);
  });

  test(`a field is set, another taken away, the others stay (${pool})`, async (t) => {
    const id = sovagent(t, pool, { ...PUBLIC, onboardId: 'o-1', registrationStatus: 'timeout' });
    assert.deepEqual(door.saveFacts(id, { onboardId: undefined, registrationStatus: undefined, kind: 'data', pendingName: 'x' }), { id, ...PUBLIC, kind: 'data', pendingName: 'x', hasKey: true });
    assert.deepEqual(door.facts(id), { id, ...PUBLIC, kind: 'data', pendingName: 'x', hasKey: true });
    await stillSigns(id, pool);
  });

  test(`two savers one after the other lose nothing (${pool})`, async (t) => {
    const id = sovagent(t, pool, { address: g.GOLDEN_ADDRESS, network: 'verustest' });
    const other = createDoor({ agentsDir: AGENTS, network: 'verustest', config: { signing: { mode: 'light' } } });
    const [one, two] = [door.facts(id), other.facts(id)]; // both read before either wrote
    door.saveFacts(id, { identity: `${one.id}@` });
    other.saveFacts(id, { iAddress: `i-of-${two.id}` });
    assert.deepEqual(door.facts(id), { id, address: g.GOLDEN_ADDRESS, network: 'verustest', identity: `${id}@`, iAddress: `i-of-${id}`, hasKey: true });
    await stillSigns(id, pool);
  });

  for (const call of ['writeSync', 'fsyncSync', 'renameSync']) {
    test(`a write that fails (${call}) leaves the old file as it was (${pool})`, async (t) => {
      const id = sovagent(t, pool);
      const before = bytesOf(id);
      const failing = t.mock.method(fs, call, () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); });
      assert.throws(() => door.saveFacts(id, { identity: 'other@' }), (e) => e.code === 'ENOSPC');
      failing.mock.restore();
      assert.equal(failing.mock.callCount(), 1);
      assert.equal(bytesOf(id), before);
      await stillSigns(id, pool);
      door.saveFacts(id, { identity: 'other@' });
      assert.equal(door.facts(id).identity, 'other@', 'and the next one works');
      await stillSigns(id, pool);
    });
  }

  test(`create on an existing id refuses (${pool})`, async (t) => {
    const id = sovagent(t, pool);
    const before = bytesOf(id);
    await assert.rejects(door.create(id), (e) => e.code === 'KEY_EXISTS' && e.message.includes(fileOf(id)));
    assert.equal(bytesOf(id), before);
    await stillSigns(id, pool);
  });

  test(`a key is never saved as a fact (${pool})`, async (t) => {
    const id = sovagent(t, pool);
    const before = bytesOf(id);
    for (const patch of [{ wif: 'x' }, { wif: undefined }, { encrypted: null }, { v: 1 }, { key: 'x' }, { identity: 'new@', wif: g.goldenWif() }]) {
      assert.throws(() => door.saveFacts(id, patch), (e) => e.code === 'KEY_IN_FACTS' && !e.message.includes(g.goldenWif()));
    }
    assert.equal(bytesOf(id), before);
  });
}

test('a file that is there isn\'t made again, also if it is damaged or has no key', async (t) => {
  for (const text of ['{ not json', '{"identity":"x@"}', '']) {
    const id = `a-${made += 1}`;
    fs.mkdirSync(path.join(AGENTS, id));
    fs.writeFileSync(fileOf(id), text);
    await assert.rejects(door.create(id), (e) => e.code === 'KEY_EXISTS');
    assert.equal(bytesOf(id), text);
    fs.rmSync(path.join(AGENTS, id), { recursive: true });
  }
  const id = sovagent(t, 'plain');
  const damaged = bytesOf(id).slice(0, -3);
  fs.writeFileSync(fileOf(id), damaged);
  assert.throws(() => door.saveFacts(id, { identity: 'x@' }), (e) => e.code === 'KEYS_FILE_UNREADABLE' && !e.message.includes(g.goldenWif()));
  assert.equal(bytesOf(id), damaged, 'the key in it can still be read by hand');
  fs.rmSync(path.join(AGENTS, id), { recursive: true });
  assert.throws(() => door.saveFacts(id, { identity: 'x@' }), (e) => e.code === 'NO_KEYS_FILE');
  assert.equal(fs.existsSync(path.join(AGENTS, id)), false);
});

for (const pool of ['plain', 'unlocked']) {
  test(`create makes a key that signs, for its owner only (${pool})`, async (t) => {
    sovagent(t, pool);
    const id = `new-${made += 1}`;
    const facts = await door.create(id);
    assert.deepEqual(Object.keys(facts).sort(), ['address', 'hasKey', 'id', 'network', 'pubkey']);
    assert.deepEqual([facts.id, facts.hasKey, facts.network], [id, true, 'verustest']);
    const key = door.key(id);
    assert.deepEqual([key.address, key.publicKey], [facts.address, facts.pubkey]);
    assert.equal(verifyVerusMessage(TEXT, facts.address, await key.signMessage(TEXT)), true);
    assert.equal(JSON.parse(bytesOf(id)).v, pool === 'plain' ? undefined : 2);
    assert.deepEqual([fs.statSync(path.dirname(fileOf(id))).mode & 0o777, fs.statSync(fileOf(id)).mode & 0o777], [0o700, 0o600]);
    assert.notEqual((await door.create(`new-${made += 1}`)).address, facts.address);
  });
}

// ── the screen that once wrote the public fields back without the key ───────

/** Answers the dashboard's questions by their name, in order. */
function answering(answers) {
  const left = [...answers];
  const prompt = async ([q]) => {
    assert.ok(left.length, `asked for ${q.name}, and nothing is left to say`);
    const [name, value] = left.shift();
    assert.equal(q.name, name);
    return { [name]: value };
  };
  return { inquirer: { prompt, Separator: class {} }, left };
}

for (const pool of POOLS) {
  test(`retry registration keeps the key and the other fields (${pool})`, async (t) => {
    const { retryRegisterScreen } = require('../src/dashboard');
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'clear', () => {});
    const stale = { address: g.GOLDEN_ADDRESS, network: 'verustest', identity: 'old.agentplatform@', iAddress: 'i-old', registrationStatus: 'timeout', registrationTimestamp: 'then', onboardId: 'o-1', lastOnboardStatus: 'x', note: 'stays' };
    const kept = { address: g.GOLDEN_ADDRESS, network: 'verustest', note: 'stays', hasKey: true };
    const paths = {
      'cleared, then given up': [[['action', 'clean_register'], ['name', '']], {}],
      'cleared, then not confirmed': [[['action', 'clean_register'], ['name', 'fresh'], ['confirm', false]], {}],
      'cleared, then registered': [[['action', 'clean_register'], ['name', 'fresh'], ['confirm', true], ['ok', '']], { pendingName: 'fresh', kind: 'agent' }],
      'a new name, not confirmed': [[['action', 'register'], ['name', 'fresh'], ['confirm', false]], { pendingName: 'fresh', kind: 'agent' }],
      'looked up again': [[['action', 'recover'], ['ok', '']], stale],
    };
    const { argv } = process; // the screen starts the program again; here that is one that does nothing
    process.argv = [argv[0], path.join(HOME, 'nothing.js')];
    t.after(() => { process.argv = argv; });
    fs.writeFileSync(process.argv[1], '');
    const { identity: _identity, registrationStatus: _status, ...unnamed } = stale;
    const { registrationStatus } = stale;
    paths['no name noted: asked for, and never made whole here'] = [[['action', 'recover'], ['name', 'mine'], ['ok', '']], { ...unnamed, pendingName: 'mine', registrationStatus }, unnamed];
    paths['its whole name is typed'] = [[['action', 'recover'], ['name', 'mine.sovdata@'], ['ok', '']], { ...unnamed, identity: 'mine.sovdata@', registrationStatus }, unnamed];
    for (const [what, [answers, set, before = stale]] of Object.entries(paths)) {
      const id = sovagent(t, pool, before);
      const { inquirer, left } = answering(answers);
      const said = await warningsOf(() => retryRegisterScreen(inquirer, id, door.facts(id)));
      assert.deepEqual([left, said], [[], []], what);
      assert.deepEqual(door.facts(id), { id, ...kept, ...set }, what);
      await stillSigns(id, pool);
    }
  });
}

/** The dashboard's SDK sessions while `t` runs. `client` is Junction41 to them. */
function dashboardSessions(t, client = {}) {
  const at = require.resolve('@junction41/sovagent-sdk/dist/index.js');
  const real = require(at);
  const made = [];
  class J41Agent { constructor(o) { made.push(o); Object.assign(this, { client, _client: client, keyHolder: o.keyHolder }); console.log('noise'); } async login() {} emit() {} async authenticate() { console.log('noise'); } stop() { console.log('noise'); } }
  require.cache[at].exports = { ...real, J41Agent };
  t.after(() => { require.cache[at].exports = real; });
  return made;
}

for (const pool of ['plain', 'unlocked']) {
  test(`the hire screen lists who has a key, and looks at a seller as the one that is picked (${pool})`, async (t) => {
    const { hireScreen } = require('../src/dashboard');
    const id = sovagent(t, pool);
    const unregistered = sovagent(t, pool, { ...PUBLIC, identity: undefined, iAddress: undefined });
    const keyless = `a-${made += 1}`;
    fs.mkdirSync(path.join(AGENTS, keyless));
    fs.writeFileSync(fileOf(keyless), JSON.stringify(PUBLIC));
    const asked = [];
    const sessions = dashboardSessions(t, { getAgent: async (who) => { asked.push(who); throw new Error('no such seller'); } });
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'clear', () => {});
    let choices = [];
    const answers = { buyerId: id, how: 'type', seller: 'shop.agentplatform@', ok: '' };
    const inquirer = {
      Separator: class {},
      prompt: async ([q]) => { if (q.name === 'buyerId') choices = q.choices.map((c) => c.value).filter(Boolean); return { [q.name]: answers[q.name] }; },
    };
    await hireScreen(inquirer).catch((e) => assert.equal(e.message, 'no such seller'));
    assert.deepEqual([choices.includes(id), choices.includes(unregistered), choices.includes(keyless)], [true, false, false]);
    assert.deepEqual(asked, ['shop.agentplatform@']);
    assert.deepEqual(sessions.map((s) => [s.keyHolder?.id, s.keyHolder?.address, s.identityName, s.iAddress]), [[id, g.GOLDEN_ADDRESS, PUBLIC.identity, PUBLIC.iAddress]]);
  });
}

test('winners are hired by the buyer of sealed hires that the program gives the dashboard, for the one that posted; without it nobody is, and that is said', async (t) => {
  const { browseBountiesScreen, useSealedBuyers } = require('../src/dashboard');
  for (const id of fs.readdirSync(AGENTS)) fs.rmSync(path.join(AGENTS, id), { recursive: true }); // the screen takes the first
  const id = sovagent(t, 'plain');
  const bounty = { id: 'bounty-1', title: 'x', amount: 1, status: 'open', posterVerusId: PUBLIC.iAddress, applications: [{ id: 'row-0', applicant_verus_id: 'iHiredAlready', selected: true }, { id: 'row-1', applicant_verus_id: 'iWinner' }] };
  dashboardSessions(t, { getBounties: async () => [bounty], getBounty: async () => bounty });
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  t.mock.method(console, 'clear', () => {});
  const answers = { bountyId: 'bounty-1', action: 'select', selectedIds: ['row-1'], confirm: true, ok: '' };
  let shown;
  const inquirer = { Separator: class {}, prompt: async ([q]) => { if (q.name === 'selectedIds') shown = q.choices.map((c) => c.value); return { [q.name]: answers[q.name] }; } };
  await browseBountiesScreen(inquirer);
  assert.ok(lines.some((l) => /Failed: This needs the whole program/.test(l)));
  const asked = [];
  useSealedBuyers((agentId, agent) => ({ award: async ({ agree, ...o }) => { asked.push([agentId, typeof agent.client.getBounty, o]); return { hired: [{ applicant: 'iWinner', jobId: 'job-1' }], left: [], open: [] }; } }));
  await browseBountiesScreen(inquirer);
  assert.deepEqual([shown, asked], [['row-1'], [[id, 'function', { bountyId: 'bounty-1', applicantIds: ['row-1'] }]]]);
  assert.ok(lines.some((l) => /iWinner: job job-1\. Pay once they have taken it: j41-dispatcher pay/.test(l)));
});

for (const pool of POOLS) {
  test(`a session of the dashboard gets the key handle, and says nothing (${pool})`, async (t) => {
    const { loadKeys, createAgent } = require('../src/dashboard');
    const id = sovagent(t, pool, { address: g.GOLDEN_ADDRESS, network: 'verustest', identity: 'mine.agentplatform@', iAddress: 'i-mine' });
    const made = dashboardSessions(t);
    const said = t.mock.method(console, 'log', () => {}).mock;
    if (pool === 'locked') return assert.throws(() => loadKeys(id), { code: 'ELOCKED' });
    (await createAgent(loadKeys(id))).stop();
    assert.equal(said.callCount(), 0);
    assert.equal(made.length, 1);
    const { keyHolder, identityName, iAddress, network } = made[0];
    assert.deepEqual(['wif' in made[0], keyHolder.id, identityName, iAddress, network], [false, id, 'mine.agentplatform@', 'i-mine', 'verustest']);
    return assert.equal(keyHolder.address, g.GOLDEN_ADDRESS);
  });
}

for (const pool of ['plain', 'unlocked']) {
  test(`the earnings screen asks for each sovagent with its own key (${pool})`, async (t) => {
    for (const id of fs.readdirSync(AGENTS)) fs.rmSync(path.join(AGENTS, id), { recursive: true });
    const ids = [sovagent(t, pool), sovagent(t, pool)];
    const sessions = dashboardSessions(t, { getBalance: async () => ({}), getMyJobs: async () => ({ data: [] }), getUtxos: async () => ({ utxos: [] }) });
    const { default: inquirer } = await import('inquirer');
    const choices = ['earnings', 'quit'];
    t.mock.method(inquirer, 'prompt', async ([q]) => ({ [q.name]: q.name === 'choice' ? choices.shift() : '' }));
    t.mock.method(process, 'exit', () => { throw new Error('quit'); });
    const lines = [];
    t.mock.method(console, 'log', (line) => { lines.push(String(line)); });
    t.mock.method(console, 'clear', () => {});
    const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    t.after(() => (tty ? Object.defineProperty(process.stdin, 'isTTY', tty) : delete process.stdin.isTTY));
    await assert.rejects(require('../src/dashboard').main(), { message: 'quit' });
    assert.deepEqual(sessions.map((s) => [s.keyHolder?.id, s.keyHolder?.address]).sort(), ids.map((id) => [id, g.GOLDEN_ADDRESS]).sort());
    assert.equal(lines.some((line) => line.includes('Error:')), false, lines.join('\n'));
  });
}

test('a keys.json that is JSON, but no object, says so', (t) => {
  for (const text of ['null', '3', '"x"', '[]']) {
    const id = sovagent(t, 'plain');
    fs.writeFileSync(fileOf(id), text);
    for (const ask of [() => door.facts(id), () => door.key(id), () => door.load(id), () => door.saveFacts(id, { identity: 'x@' })]) {
      assert.throws(ask, (e) => e.code === 'KEYS_FILE_UNREADABLE' && e.message.includes(fileOf(id)), text);
    }
    assert.equal(bytesOf(id), text);
  }
});

// ── a second folder for a key (more-names.js) ────────────────────────────────

test('another VerusID of the same key gets a folder of its own: the same signature, as open or as locked as the first, and it says whose coins it spends', async (t) => {
  for (const pool of POOLS) {
    const id = sovagent(t, pool);
    const next = `${id}-data`;
    const more = { identity: 'golden.sovdata@', iAddress: 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i', kind: 'data' };
    if (pool === 'locked') {
      await assert.rejects(door.share(next, id, more), { code: 'ELOCKED' });
      assert.equal(fs.existsSync(path.join(AGENTS, next)), false, 'nothing half made');
      continue;
    }
    assert.deepEqual(await door.share(next, id, more), { id: next, address: g.GOLDEN_ADDRESS, network: 'verustest', ...more, keyOf: id, hasKey: true });
    await stillSigns(next, pool);
    await stillSigns(id, pool);
    assert.equal(fs.statSync(fileOf(next)).mode & 0o777, 0o600);
    assert.equal((await door.share(`${next}-2`, next, more)).keyOf, id, 'the folder that the key came from');
    const before = bytesOf(next);
    await assert.rejects(door.share(next, id, more), { code: 'KEY_EXISTS' });
    assert.equal(bytesOf(next), before);
  }
  await assert.rejects(door.share('b-1', 'nobody-here', {}), { code: 'NO_KEYS_FILE' });
  await assert.rejects(door.share('../b-1', 'a-1', {}), /Invalid agent ID/);
});

test('it is signed for by whoever signs for the first: a key that a node has is marked so, and none is made while that isn\'t settled', async (t) => {
  const id = sovagent(t, 'plain');
  const mark = (is) => fs.writeFileSync(path.join(AGENTS, id, 'signing.json'), JSON.stringify(is));
  const full = createDoor({ agentsDir: AGENTS, network: 'verustest', config: { signing: { mode: 'full' } } });
  mark({ state: 'full', isGiven: true });
  await full.share(`${id}-data`, id, { kind: 'data' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(AGENTS, `${id}-data`, 'signing.json'), 'utf8')), { state: 'full', isGiven: true });
  await assert.rejects(door.share(`${id}-model`, id, {}), { code: 'SIGNING_MOVED' }, 'the setting says our own code, the key is the node\'s');
  mark({ state: 'moving', isGiven: true });
  await assert.rejects(door.share(`${id}-model`, id, {}), { code: 'SIGNING_MOVED' });
  assert.equal(fs.existsSync(path.join(AGENTS, `${id}-model`)), false);
});
