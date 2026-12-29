'use strict';
/**
 * The SDK is part of the dispatcher and can sign with a private key by itself. It does so nowhere before our own signing code was opened, and that isn't
 * opened where it wasn't fetched, or where a Verus node signs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sdk-closed-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.J41_LIGHT_FETCHED = '1'; // the one of this checkout doesn't count
process.env.J41_ALLOW_INSECURE = '1';
const DIR = path.join(HOME, '.j41', 'dispatcher');
fs.mkdirSync(DIR, { recursive: true });
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const sdk = require('@junction41/sovagent-sdk/dist/index.js');
const { invalidateConfigCache } = require('../src/config-loader');
const { generateKeypair } = require('../src/keygen');
const { LIGHT, openLight } = require('../src/signer/light-package');
const { SIGNS, closeSdkSigning } = require('../src/signer/sdk-closed');
const g = require('./helpers/signing-goldens');
const { scene, JOB } = require('./helpers/pay-scene');

const ROOT = path.join(__dirname, '..');
const DIST = path.dirname(require.resolve('@junction41/sovagent-sdk/dist/index.js'));
const TRIES = path.join(__dirname, 'fixtures', 'tries-to-sign.js');
function setMode(dir, mode) {
  fs.writeFileSync(path.join(dir, 'config.toml'), `[platform]\nnetwork = "verustest"\n[signing]\nmode = "${mode}"\n`);
  invalidateConfigCache(); // it is read again after a second
}
/** The file for light signing, as `signing light` leaves it. */
function putLight(dir) {
  const at = path.join(dir, 'light-signer', LIGHT.version, 'index.js');
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'packages', 'light-signer', 'index.js'), at);
}

// ── every function of the SDK that takes a key ──

/** What the types of the SDK say, by name. What a type leaves out (`Omit<…, 'wif'>`) isn't in it. */
function declared() {
  const all = new Map();
  for (const file of fs.readdirSync(DIST, { recursive: true }).filter((f) => f.endsWith('.d.ts') && !f.startsWith('node_modules'))) {
    const text = fs.readFileSync(path.join(DIST, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/Omit<\w+, [^>]*>/g, '');
    for (const part of text.split(/^(?=(?:export |declare |interface |type ))/m)) {
      const [, name] = /^(?:export )?(?:declare )?(?:abstract )?(?:function|class|interface|type|const) (\w+)/.exec(part) ?? [];
      if (name) all.set(name, `${all.get(name) ?? ''}${part}`);
    }
  }
  return all;
}

/** The names of all functions and classes of the SDK whose type names a key, by itself or in a type that it uses. */
function namesOfKeyTakers() {
  const types = declared();
  const takes = (name, seen) => {
    if (seen.has(name) || !types.has(name)) return false;
    seen.add(name);
    const type = types.get(name);
    return /wif/i.test(type) || [...type.matchAll(/\b[A-Z]\w+\b/g)].some(([other]) => takes(other, seen));
  };
  const functions = Object.keys(sdk).filter((name) => typeof sdk[name] === 'function');
  assert.deepEqual(functions.filter((name) => !types.has(name)), ['verifyMessage'], 'a function whose type isn\'t found here isn\'t looked at');
  return functions.filter((name) => takes(name, new Set()));
}

const { wif: WIF, address: ADDRESS } = generateKeypair('verustest');
const clientOf = () => Object.assign(new sdk.J41Client({ apiUrl: 'http://127.0.0.1:1' }), { getConsentChallenge: async () => ({ challengeId: 'c', challengeHash: 'c5'.repeat(32) }) });
const { request, payload } = g.readGoldens().access;
const coins = [{ txid: '22'.repeat(32), vout: 0, satoshis: 5e8, address: ADDRESS }];
const identityOf = () => g.identityParams(g.readGoldens().identities.find((i) => (i.args.network ?? 'verustest') === 'verustest').args);

/** How each is called, so far that it would sign. */
const CALLS = {
  J41Agent: () => new sdk.J41Agent({ apiUrl: 'http://127.0.0.1:1', wif: WIF }),
  'J41Agent.generateKeys': () => new sdk.J41Agent({ apiUrl: 'http://127.0.0.1:1' }).generateKeys('verustest'),
  'J41Client.authenticateWithWIF': () => clientOf().authenticateWithWIF(WIF, 'writer@'),
  'J41Client.registerIdentity': () => clientOf().registerIdentity('writer', WIF, ADDRESS),
  generateKeypair: () => sdk.generateKeypair('verustest'),
  keypairFromWIF: () => sdk.keypairFromWIF(WIF),
  signMessage: () => sdk.signMessage(WIF, 'a text'),
  signChallenge: () => sdk.signChallenge(WIF, 'a text', ADDRESS),
  signDatahashOffline: () => sdk.signDatahashOffline({ wif: WIF, network: 'verustest', signerIAddress: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg', datahashHex: '00'.repeat(32), blockHeight: 5 }),
  createLocalSigner: () => sdk.createLocalSigner(WIF).signMessage('a text'),
  localKeyHolder: () => sdk.localKeyHolder(WIF).signMessage('a text'),
  buildIdentityUpdateTx: () => sdk.buildIdentityUpdateTx({ ...identityOf(), wif: g.goldenWif() }),
  buildPayment: () => sdk.buildPayment({ wif: WIF, network: 'verustest', toAddress: ADDRESS, amount: 1, utxos: coins, expiryHeight: 100 }),
  buildMultiPayment: () => sdk.buildMultiPayment({ wif: WIF, network: 'verustest', outputs: [{ address: ADDRESS, amount: 1 }], utxos: coins, expiryHeight: 100 }),
  signAttestation: () => sdk.signAttestation({ jobId: 'job-1' }, WIF),
  removeAndRewriteVdxfFields: () => sdk.removeAndRewriteVdxfFields({
    agent: { client: { getIdentityRaw: async () => ({ data: identityOf().identityData }), getUtxos: async () => coins.map((c) => ({ ...c, address: g.GOLDEN_ADDRESS })), broadcast: async () => ({ txid: 'ab'.repeat(32) }), getChainInfo: async () => ({ blockHeight: 100 }) } }, identityName: 'writer@', fieldsToUpdate: { description: 'x' }, chain: 'verustest', wif: g.goldenWif(),
  }),
  buildAccessRequest: () => sdk.buildAccessRequest(WIF, 'writer@', Buffer.from(request.ephemeralPubKey, 'hex')),
  mintAccessEnvelope: () => sdk.mintAccessEnvelope(request, WIF, payload),
  signCanonical: () => sdk.signCanonical(WIF, {
    version: 1, cryptoSuite: 'verus-signmessage-v1', action: 'request-access', buyer: { iaddress: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg', name: 'buyer@' }, seller: { iaddress: 'iKMJPS92zhgrS5Zia5CigCFcRdDxFjqJCY', name: 'writer@' },
    payload: { ephemeralPubKey: request.ephemeralPubKey }, nonce: 'ab'.repeat(16), issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }),
};
/** Those that aren't called, each with why. */
const NOT_CALLED = {
  J41Client: 'its two functions that take a key are called',
  loginWithConsent: 'the same as authenticateWithWIF, with a client of its own that asks Junction41 first',
  wifToAddress: 'says whose a key is, and signs nothing',
  wifToPubkey: 'says whose a key is, and signs nothing',
  finalizeOnboarding: 'takes a J41Agent, and that one is called',
  BuyerSession: 'takes a J41Agent, and that one is called',
  BuyerWorkspace: 'takes a J41Agent, and that one is called',
};

/** What each says: { name: its code }. */
async function askAll() {
  const said = {};
  for (const [name, call] of Object.entries(CALLS)) {
    try { await call(); said[name] = 'signed'; } catch (e) { said[name] = e.code || e.message; }
  }
  return said;
}
const allOf = (code) => Object.fromEntries(Object.keys(CALLS).map((name) => [name, code]));

test('each function of the SDK that takes a key is known here: one that is new has to be called too, or needs a reason', () => {
  const known = [...Object.keys(CALLS).map((name) => name.split('.')[0]), ...Object.keys(NOT_CALLED)];
  assert.deepEqual([...new Set(known)].sort(), namesOfKeyTakers().sort());
});

test('those that are closed, by name; and a function in any file of the SDK that takes a key is one of them, or goes through one', () => {
  assert.deepEqual(SIGNS, {
    'identity/verus-sign.js': ['signMessage', 'signChallenge', 'keypairFromWIF', 'generateKeypair'], 'identity/verus-message.js': ['signVerusMessage'], 'identity/keypair.js': ['keypairFromWIF', 'generateKeypair'],
    'identity/witness-verify.js': ['signDatahashOffline'], 'identity/key-holder.js': ['localKeyHolder'], 'identity/update.js': ['buildIdentityUpdateTx'], 'tx/payment.js': ['buildPayment', 'buildMultiPayment'],
  });
  const others = [];
  for (const file of fs.readdirSync(DIST, { recursive: true }).filter((f) => f.endsWith('.d.ts') && !f.startsWith('node_modules'))) {
    for (const [, name] of fs.readFileSync(path.join(DIST, file), 'utf8').matchAll(/^export declare function (\w+)\([^)]*wif: string/gim)) {
      if (!SIGNS[file.replace('.d.ts', '.js')]?.includes(name)) others.push(name);
    }
  }
  assert.ok(others.length > 5);
  assert.deepEqual(others.filter((name) => !(name in CALLS) && !(name in NOT_CALLED)), []);
});

test('closed: none of them signs without our own code, nor where the node signs, whether that code is there or not. In light they all sign again', async () => {
  const guarded = sdk.buildIdentityUpdateTx;
  const were = Object.entries(SIGNS).flatMap(([file, names]) => names.map((name) => [file, name, require(path.join(DIST, file))[name]]));
  closeSdkSigning();
  assert.deepEqual(await askAll(), allOf('LIGHT_NOT_HERE'), 'nobody has said anything, and it isn\'t here');

  setMode(DIR, 'full');
  assert.deepEqual(await askAll(), allOf('LIGHT_NOT_HERE'), 'the node signs, and it isn\'t here');
  putLight(DIR);
  assert.deepEqual(await askAll(), allOf('LIGHT_NOT_HERE'), 'the node signs');
  assert.throws(() => openLight(), { code: 'LIGHT_NOT_HERE', isSignerAway: true, message: /^Your own Verus node signs here, and our own code doesn't\. Nothing was signed\..* j41-dispatcher signing light$/ });

  setMode(DIR, 'light');
  const away = 'fetch failed'; // it signs, and then there is no Junction41
  assert.deepEqual(await askAll(), { ...allOf('signed'), 'J41Client.authenticateWithWIF': away, 'J41Client.registerIdentity': away });
  for (const [file, name, was] of were) assert.equal(require(path.join(DIST, file))[name], was, `${name} is back`);
  assert.equal(sdk.buildIdentityUpdateTx, guarded);
  assert.equal(guarded, require('../src/identity-update').buildIdentityUpdateTx, 'a write of the SDK itself goes through our guarded builder');

  setMode(DIR, 'full');
  assert.throws(() => openLight(), { code: 'LIGHT_NOT_HERE' }, 'it was open already');
  closeSdkSigning();
  assert.deepEqual(await askAll(), allOf('LIGHT_NOT_HERE'));
  setMode(DIR, 'light');
  assert.equal((await askAll()).signMessage, 'signed', 'closed again and opened again');
});

// ── the programs ──

/** Runs a program in `home` until it ends, and what each function said in it. */
function program(home, args, env = {}) {
  const file = path.join(home, `tries-${Math.random().toString(16).slice(2)}.json`);
  const { NODE_ENV: _, ...parent } = process.env;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...parent, HOME: home, NODE_OPTIONS: `--require ${TRIES}`, TRIES: file, TRIES_WIF: WIF, J41_LIGHT_FETCHED: '1', ...env } });
    let said = '';
    for (const out of [child.stdout, child.stderr]) out.on('data', (c) => { said += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, said, tries: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null }); });
  });
}
const NONE_SIGN = Object.fromEntries(['openLight', ...Object.entries(SIGNS).flatMap(([file, names]) => names.map((name) => `${file} ${name}`))].map((name) => [name, 'LIGHT_NOT_HERE']));

test('the command line, the menu and pay-jobs.js close it: with a node nothing of the SDK signs there, though our own code lies there too', async (t) => {
  const { home, url, s } = await scene(t);
  const dir = path.join(home, '.j41', 'dispatcher');
  putLight(dir);
  const programs = {
    'the command line': [['src/cli.js', 'status']],
    'the menu': [['src/dashboard.js']],
    'the menu, as the command starts it': [['src/cli.js']],
    'pay-jobs.js': [['scripts/pay-jobs.js', JOB], { J41_API_URL: url, J41_ALLOW_INSECURE: '1', J41_WIF: WIF, J41_IDENTITY: 'buyer.agentplatform@', J41_IADDRESS: 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i' }],
  };
  for (const mode of ['full', 'light']) {
    setMode(dir, mode);
    if (mode === 'light') fs.rmSync(path.join(dir, 'light-signer'), { recursive: true });
    for (const [name, [[file, ...args], env]] of Object.entries(programs)) {
      const { code, said, tries } = await program(home, [path.join(ROOT, file), ...args], env);
      assert.deepEqual(tries, NONE_SIGN, `${name}, ${mode}: ${said}`);
      if (name === 'pay-jobs.js') {
        assert.equal(code, 1);
        assert.match(said, mode === 'full' ? /^❌ Your own Verus node signs here/ : /^❌ Say who signs for your sovagent from now on.*\n.*j41-dispatcher signing full\n.*j41-dispatcher signing light\n {3}Nothing was signed\./);
        assert.doesNotMatch(said, /Authenticated/);
      }
    }
  }
  assert.deepEqual([s.hits, s.broadcasts], [[], []], 'Junction41 wasn\'t asked');
  putLight(dir);
  assert.equal((await program(home, [path.join(ROOT, 'src/cli.js'), 'status'])).tries.openLight, 'signed', 'in light, with it, it opens');
});
