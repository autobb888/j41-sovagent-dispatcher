'use strict';
/** The door (src/signer): what is public about a sovagent, and a key handle that signs and never shows its key. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspect } = require('node:util');
const { secp256k1 } = require('@noble/curves/secp256k1');
const { openAccessEnvelope } = require('@junction41/sovagent-sdk/dist/crypto/envelope.js');
const keystore = require('../src/keystore');
const { writeKeysFile } = require('../src/keys-file');
const { createDoor } = require('../src/signer');
const { assertHandleGives } = require('./helpers/golden-handle');
const { keyOf } = require('./helpers/key-of');
const { identityOfTx, randomZAddress, realIdentityData, utxosFor } = require('./helpers/real-identity');
const g = require('./helpers/signing-goldens');

const ID = 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg';
const WIF = g.goldenWif();
/** One character of it is another, so its checksum is wrong. */
const DAMAGED = `${WIF.slice(0, -1)}${WIF.endsWith('2') ? '3' : '2'}`;
const PUBLIC = { identity: 'golden.agentplatform@', iAddress: ID, address: g.GOLDEN_ADDRESS, pubkey: '02aa', network: 'verustest', registrationStatus: 'done' };
const SECRETS = [WIF.slice(0, -1), g.goldenWif('verus'), g.GOLDEN_KEY.toString('hex'), g.GOLDEN_KEY.toString('base64')];
const showsNone = (text, what) => { for (const s of SECRETS) assert.ok(!String(text).includes(s), `${what} shows the key`); };

/** A folder of sovagents: { id: contents of its keys.json }, written as they are. */
function world(t, agents, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'door-'));
  t.after(() => { keystore.lock(); keystore.setMasterKeyPath(null); fs.rmSync(home, { recursive: true, force: true }); });
  const agentsDir = path.join(home, 'agents');
  const fileOf = (id) => path.join(agentsDir, id, 'keys.json');
  for (const [id, doc] of Object.entries(agents)) {
    fs.mkdirSync(path.join(agentsDir, id), { recursive: true });
    if (doc !== null) fs.writeFileSync(fileOf(id), typeof doc === 'string' ? doc : JSON.stringify(doc));
  }
  return { agentsDir, fileOf, masterKey: path.join(home, 'master-key.json'), door: createDoor({ agentsDir, network: 'verustest', ...options }) };
}

/** The same, with the pool encrypted and locked again. */
function locked(t, agents) {
  const w = world(t, Object.fromEntries(Object.keys(agents).map((id) => [id, null])));
  keystore.initMasterKey('a passphrase', w.masterKey);
  for (const [id, doc] of Object.entries(agents)) writeKeysFile(w.fileOf(id), doc);
  keystore.lock();
  keystore.setMasterKeyPath(w.masterKey);
  return w;
}

test('a handle gives the stored bytes', async (t) => {
  await assertHandleGives((network) => world(t, { a: { wif: g.goldenWif(network), ...PUBLIC } }, { network }).door.key('a'));
  const key = world(t, { a: { wif: WIF, ...PUBLIC } }).door.key('a');
  for (const { kind, args, signed } of g.readGoldens().shieldedInputs) {
    assert.deepEqual(await key.signShieldedInputs({ hex: args.hex, prevouts: g.prevoutsOf(args.prevouts) }), { ok: true, hex: signed }, kind);
  }
});

test('a handle\'s identity update is the guarded one: it carries the private address, and never clears', async (t) => {
  const key = world(t, { a: { wif: WIF, ...PUBLIC, iAddress: 'i4ATRRDFb3Ucrz72vEcxgWcg61wFUQv7MZ' } }).door.key('a'); // `tester`, below
  const privateaddress = randomZAddress();
  const params = { identityData: realIdentityData({}, key, { privateaddress }), utxos: utxosFor(key).utxos, vdxfAdditions: {}, expiryHeight: 200 };
  assert.equal(identityOfTx(await key.buildIdentityUpdate(params)).privateaddress, privateaddress);
  await assert.rejects(key.buildIdentityUpdate({ ...params, clearContentmultimap: true }), /never clears/);
});

test('a handle asks for API access and answers it, and the answer opens with the buyer\'s one-time key', async (t) => {
  const key = world(t, { a: { wif: WIF, ...PUBLIC } }).door.key('a');
  const { at, payload, request, envelope } = g.readGoldens().access;
  await g.atTime(at, async () => {
    const asked = await key.requestAccess({ sellerVerusId: request.sellerVerusId, ephPub: Buffer.from(secp256k1.getPublicKey(g.EPHEMERAL_KEY, true)) });
    assert.deepEqual(Object.keys(asked).sort(), Object.keys(request).sort());
    assert.deepEqual({ ...asked, nonce: '', buyerSignature: '' }, { ...request, buyerVerusId: ID, nonce: '', buyerSignature: '' }, 'asked as the VerusID that it has');
    const answer = await key.mintAccess({ request: asked, payload });
    assert.deepEqual(Object.keys(answer).sort(), Object.keys(envelope).sort());
    const client = { getIdentityKeys: async () => ({ primaryAddresses: [g.GOLDEN_ADDRESS] }) };
    assert.deepEqual(await openAccessEnvelope(answer, g.EPHEMERAL_KEY, asked.nonce, { client, sellerVerusId: request.sellerVerusId, network: 'verustest', verifyOpts: { now: at } }), payload);
  });
});

test('a handle shows no key', async (t) => {
  const { door } = world(t, { a: { wif: WIF, ...PUBLIC }, bad: { wif: DAMAGED, ...PUBLIC } });
  const key = door.key('a');
  assert.deepEqual([key.id, key.identity, key.iAddress, key.address, key.network], ['a', PUBLIC.identity, ID, g.GOLDEN_ADDRESS, 'verustest']);
  for (const [what, text] of [['JSON', JSON.stringify({ key })], ['inspect', inspect(key, { depth: 9, showHidden: true, getters: true })], ['a string', `${key}`],
    ['its values', inspect(Reflect.ownKeys(key).map((k) => String(key[k])))], ['facts', JSON.stringify(door.facts('a'))]]) showsNone(text, what);
  assert.throws(() => { 'use strict'; key.signMessage = null; }, TypeError);

  // One that can't be read: making the handle and printing it is fine, each use rejects, and no error has it.
  const bad = door.key('bad');
  assert.equal(JSON.stringify(bad), JSON.stringify({ id: 'bad', identity: PUBLIC.identity, iAddress: ID, network: 'verustest' }));
  const uses = {
    signMessage: 'text', signDatahash: { signerIAddress: ID, datahashHex: 'ab'.repeat(32), blockHeight: 1 }, buildPayment: g.readGoldens().payments[0].params,
    buildMultiPayment: g.readSdkGoldens().transactions.find((x) => x.kind === 'multi from R').params, buildIdentityUpdate: g.identityParams(g.readGoldens().identities[0].args),
    requestAccess: { sellerVerusId: ID, ephPub: Buffer.from(secp256k1.getPublicKey(g.EPHEMERAL_KEY, true)) }, mintAccess: { request: g.readGoldens().access.request, payload: g.readGoldens().access.payload },
  };
  assert.deepEqual([...Object.keys(uses), 'signShieldedInputs', 'permit', 'usePermit'].sort(), Object.keys(bad).filter((k) => typeof Object.getOwnPropertyDescriptor(bad, k).value === 'function').sort());
  for (const [name, arg] of Object.entries(uses)) {
    let promise;
    assert.doesNotThrow(() => { promise = bad[name](arg); }, name);
    await assert.rejects(promise, (e) => { assert.ok(!inspect(e).includes(WIF.slice(0, -1)), name); return true; }, name);
  }
  const { hex, prevouts } = g.readGoldens().shieldedInputs[0].args;
  assert.deepEqual(await bad.signShieldedInputs({ hex, prevouts: g.prevoutsOf(prevouts) }), { ok: false, code: 'SHIELD_WIF', message: 'The WIF does not match this network.' });
  // An answer of a promise, also when the caller hands in nothing.
  for (const name of ['signDatahash', 'signShieldedInputs', 'requestAccess', 'mintAccess', 'buildPayment']) await assert.rejects(key[name](), name);
});

test('a locked pool: what is public is there, the key isn\'t', async (t) => {
  const { door, masterKey } = locked(t, { a: { wif: WIF, ...PUBLIC } });
  const plain = world(t, { a: { wif: WIF, ...PUBLIC } });
  delete process.env.J41_KEYS_PASSPHRASE;
  assert.deepEqual(door.list(), ['a']);
  assert.deepEqual(door.facts('a'), { id: 'a', ...PUBLIC, hasKey: true });
  assert.deepEqual(door.facts('a'), plain.door.facts('a'), 'the same as of a plain file');
  assert.throws(() => door.key('a'), (e) => e.code === 'ELOCKED');
  assert.equal(keystore.isUnlocked(), false);

  process.env.J41_KEYS_PASSPHRASE = 'a passphrase';
  t.after(() => { delete process.env.J41_KEYS_PASSPHRASE; });
  assert.deepEqual(door.facts('a'), { id: 'a', ...PUBLIC, hasKey: true });
  assert.equal(keystore.isUnlocked(), false, 'facts never unlocks');
  assert.equal(await door.key('a').signMessage('one text'), await plain.door.key('a').signMessage('one text'));
  assert.ok(fs.existsSync(masterKey));
});

test('a file without address or iAddress gives a handle that signs, and facts without them', async (t) => {
  const { door } = world(t, { old: { wif: WIF, identity: 'old.agentplatform@' }, bare: { wif: WIF }, none: { identity: 'x@' } });
  assert.deepEqual(door.facts('old'), { id: 'old', identity: 'old.agentplatform@', hasKey: true });
  assert.deepEqual(door.facts('bare'), { id: 'bare', hasKey: true });
  assert.equal(door.key('bare').address, g.GOLDEN_ADDRESS);
  assert.equal(await door.key('bare').signMessage('t'), await door.key('old').signMessage('t'));
  assert.deepEqual(door.facts('none'), { id: 'none', identity: 'x@', hasKey: false });
  assert.equal(door.key('none'), null);
});

test('who isn\'t there, and an id that would leave the folder', (t) => {
  const { door } = world(t, { empty: null });
  assert.deepEqual([door.list(), door.facts('empty'), door.key('empty'), door.facts('nobody'), door.key('nobody')], [[], null, null, null, null]);
  for (const id of ['../x', 'a/b', '..', '', '.hidden', 'a..b']) {
    assert.throws(() => door.key(id), /Invalid agent ID format/, id);
    assert.throws(() => door.facts(id), /Invalid agent ID format/, id);
  }
  assert.deepEqual(createDoor({ agentsDir: '/dev/shm/none/agents', network: 'verustest' }).list(), []);
});

test('a damaged file is named, and the error has no part of it', (t) => {
  const { door, fileOf } = world(t, { a: `{"wif": ${WIF} "address": 1` });
  for (const read of [door.key, door.facts]) {
    assert.throws(() => read('a'), (e) => { showsNone(inspect(e), 'the error'); assert.equal(e.message, `${fileOf('a')} can't be read (it isn't valid JSON).`); return true; });
  }
});

const LIGHT = 'Our own code signs, which nobody outside has reviewed. The usual way is a Verus node of your own: j41-dispatcher signing full';
test('an unknown mode stops', () => {
  const at = { agentsDir: '/dev/shm/none', network: 'verustest', config: { signing: { mode: 'light' } } };
  assert.throws(() => createDoor({ ...at, config: { signing: { mode: 'fast' } } }), (e) => e.code === 'SIGNING_MODE' && e.message === 'signing.mode "fast" isn\'t known: this version signs with "light" or "full".');
  assert.deepEqual(createDoor(at).state(), { mode: 'light', isChosen: true, hasLight: true, experimental: false, code: 'LIGHT', line: `Signing: light. ${LIGHT}`, isFault: false, more: [] });
  assert.deepEqual(createDoor({ ...at, network: 'verus', isMainnet: true }).state(), { mode: 'light', isChosen: true, hasLight: true, experimental: true, code: 'LIGHT', line: `Signing: light (experimental). ${LIGHT}`, isFault: false, more: [] });
});

// ── in the program itself ───────────────────────────────────────────────────

/** Runs `script` with src/cli.js loaded, or the program itself with `args`, in a home of its own. */
function inHome(t, { config = '', agents = {}, script, args = [], env = {} }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'door-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.j41', 'dispatcher');
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
  if (config) fs.writeFileSync(path.join(dir, 'config.toml'), config);
  for (const [id, doc] of Object.entries(agents)) {
    fs.mkdirSync(path.join(dir, 'agents', id));
    fs.writeFileSync(path.join(dir, 'agents', id, 'keys.json'), JSON.stringify(doc));
  }
  const cli = path.join(__dirname, '..', 'src', 'cli.js');
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('J41_')));
  return spawnSync(process.execPath, script ? ['-e', `const cli = require(${JSON.stringify(cli)});(async () => {${script}})()`] : [cli, ...args], {
    encoding: 'utf8', timeout: 60_000, env: { ...clean, HOME: home, J41_API_URL: 'http://127.0.0.1:1', ...(script ? { NODE_ENV: 'test' } : {}), ...env },
  });
}

test('signing.mode in config.toml: one that isn\'t known ends the program before it does anything', (t) => {
  const run = inHome(t, { config: '[signing]\nmode = "fast"\n', args: ['status'] });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /❌ signing\.mode "fast" isn't known: this version signs with "light" or "full"\./);
  assert.doesNotMatch(run.stderr, /\n\s+at /, 'no stack');
  const light = inHome(t, { config: '[signing]\nmode = "light"\n', script: 'console.log(cli.loadAgentKeys("nobody"))' });
  assert.equal(light.stdout.trim().split('\n').pop(), 'null', light.stderr);
});

test('loadAgentKeys gives what is public, and the handle beside it where no print or copy shows it', (t) => {
  const run = inHome(t, {
    agents: { a: { wif: WIF, ...PUBLIC } },
    script: `const keys = cli.loadAgentKeys('a');
      console.log(JSON.stringify({ keys, copy: { ...keys }, signature: await keys.key.signMessage('t'), id: keys.key.id, printed: require('util').inspect(keys.key, { depth: 9, getters: true }) }));`,
  });
  assert.equal(run.status, 0, run.stderr);
  const { keys, copy, signature, id, printed } = JSON.parse(run.stdout.trim().split('\n').pop());
  const known = { ...PUBLIC, id: 'a', hasKey: true };
  assert.deepEqual([keys, copy, id], [known, known, 'a']);
  assert.ok(signature.length > 80);
  showsNone(printed, 'the handle in a print of keys');
});

/** Everything that somebody might do with what `load` gives, beside asking for the key. */
const everyView = (keys) => [JSON.stringify(keys), JSON.stringify({ ...keys }), JSON.stringify(structuredClone({ ...keys })), JSON.stringify(Object.entries(keys)),
  inspect(keys), inspect(keys, { depth: 9, showHidden: true, getters: false }), inspect({ ...keys, key: keys.key }, { depth: 9 }), `${keys}`];

test('reading keys.wif is loud, and nothing that is made of keys holds the key', async (t) => {
  for (const w of [world(t, { a: { wif: WIF, ...PUBLIC }, b: PUBLIC }), (() => { const l = locked(t, { a: { wif: WIF, ...PUBLIC }, b: PUBLIC }); keystore.unlock('a passphrase', l.masterKey); return l; })()]) {
    for (const [id, hasKey] of [['a', true], ['b', false]]) {
      const keys = w.door.load(id);
      assert.deepEqual({ ...keys }, { ...PUBLIC, id, hasKey });
      assert.throws(() => keys.wif, (e) => e.code === 'KEY_IS_BEHIND_THE_DOOR' && e.message.includes(id) && !e.message.includes(WIF), 'also when there is none');
      assert.throws(() => { const { wif } = keys; return wif; }, { code: 'KEY_IS_BEHIND_THE_DOOR' });
      assert.equal('wif' in { ...keys } || 'encrypted' in { ...keys } || 'key' in { ...keys }, false);
      assert.equal(Boolean(keys.key), hasKey);
      for (const [i, text] of everyView(keys).entries()) showsNone(text, `view ${i}`);
    }
    assert.equal(await w.door.load('a').key.signMessage('t'), await keyOf({ wif: WIF }).signMessage('t'));
    assert.equal(w.door.load('nobody'), null);
    assert.throws(() => w.door.load('../a'), /Invalid agent ID format/);
  }
  const l = locked(t, { a: { wif: WIF, ...PUBLIC } });
  assert.throws(() => l.door.load('a'), { code: 'ELOCKED' });
});

test('the executor that an old version wrote into keys.json is still found, and the key isn\'t in what is found', (t) => {
  const run = inHome(t, {
    agents: { a: { wif: WIF, ...PUBLIC, executor: 'webhook', executorUrl: 'https://worker.example.com' }, b: { wif: WIF, ...PUBLIC } },
    script: "console.log(JSON.stringify([cli.loadAgentConfig('a'), cli.loadAgentConfig('b'), cli.loadAgentConfig('nobody')]))",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim().split('\n').pop()), [{ ...PUBLIC, id: 'a', hasKey: true, executor: 'webhook', executorUrl: 'https://worker.example.com' }, {}, {}]);
});

test('the dashboard gets the same', (t) => {
  const run = inHome(t, {
    agents: { a: { wif: WIF, ...PUBLIC } },
    script: `const keys = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'dashboard.js'))}).loadKeys('a');
      let code; try { keys.wif; } catch (e) { code = e.code; }
      console.log(JSON.stringify({ keys, code, signs: (await keys.key.signMessage('t')).length > 80 })); process.exit(0);`,
  });
  assert.deepEqual(JSON.parse(run.stdout.trim().split('\n').pop() || 'null'), { keys: { ...PUBLIC, id: 'a', hasKey: true }, code: 'KEY_IS_BEHIND_THE_DOOR', signs: true }, run.stderr);
});
