'use strict';
/**
 * Our own signing code is a package of its own, one file, and it is there only when somebody has had it fetched (src/signer/light-package.js). What is
 * fetched comes from a made-up registry here. In this repo the file lies in packages/light-signer/; J41_LIGHT_FETCHED=1 looks away from that.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const tar = require('tar-stream');
const { localKeyHolder } = require('@junction41/sovagent-sdk/dist/identity/key-holder.js');
const g = require('./helpers/signing-goldens');
const { scene, JOB } = require('./helpers/pay-scene');
const { withoutComments } = require('./helpers/without-comments');
const { generateKeypair } = require('../src/keygen');

const ROOT = path.join(__dirname, '..');
const FILE = path.join(ROOT, 'packages', 'light-signer', 'index.js');
const OURS = fs.readFileSync(FILE);
const { version: VERSION } = require('../packages/light-signer/package.json');

/** A computer with an empty home, and the modules as a program finds them that has just been started. */
function computer(t, { isCheckout = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'light-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => home);
  const before = process.env.J41_LIGHT_FETCHED;
  if (isCheckout) delete process.env.J41_LIGHT_FETCHED; else process.env.J41_LIGHT_FETCHED = '1';
  t.after(() => { if (before === undefined) delete process.env.J41_LIGHT_FETCHED; else process.env.J41_LIGHT_FETCHED = before; });
  const folder = path.join(home, '.j41', 'dispatcher', 'light-signer');
  return { home, folder, file: path.join(folder, VERSION, 'index.js'), ...started() };
}
function started() {
  for (const at of Object.keys(require.cache)) if (at.startsWith(path.join(ROOT, 'src', 'signer') + path.sep)) delete require.cache[at];
  return { its: require('../src/signer/light-package'), door: require('../src/signer') };
}
const put = (file, bytes = OURS) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); };
const everything = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).sort() : []);

/** A package as npm packs one. `entries`: [header, bytes]. */
async function packed(entries) {
  const pack = tar.pack();
  for (const [header, bytes] of entries) pack.entry(typeof header === 'string' ? { name: header } : header, bytes);
  pack.finalize();
  const parts = [];
  for await (const d of pack) parts.push(d);
  return zlib.gzipSync(Buffer.concat(parts));
}
const good = () => packed([['package/package.json', Buffer.from('{}')], ['package/index.js', OURS], ['package/README.md', Buffer.from('x')]]);

/** A registry that answers with `answer(res)` or with these bytes. */
async function registry(t, answer) {
  const asked = [];
  const server = http.createServer((req, res) => { asked.push(req.url); if (typeof answer === 'function') answer(res); else res.end(answer); });
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { asked, from: `http://127.0.0.1:${server.address().port}` };
}

test('what the dispatcher knows of the file fits packages/light-signer/', (t) => {
  const { its } = computer(t);
  const sha512 = crypto.createHash('sha512').update(OURS).digest('hex');
  assert.deepEqual(its.LIGHT, { version: VERSION, sha512 }, `src/signer/light-package.js: version ${VERSION} and sha512 ${sha512}. A file that changes gets a new version, or whoever has the old one is told that it isn't ours.`);
});

test('the file loads nothing, and nothing else in src/ signs with a key or knows the package', () => {
  assert.doesNotMatch(withoutComments(OURS.toString()), /\brequire\b|\bimport\b|\bprocess\b|\bglobalThis\b/);
  const src = path.join(ROOT, 'src');
  const lines = fs.readdirSync(src, { recursive: true }).map(String).filter((f) => f.endsWith('.js')).flatMap((f) => withoutComments(fs.readFileSync(path.join(src, f), 'utf8')).split('\n').map((line) => ({ file: f.split(path.sep).join('/'), line })));
  const having = (what) => [...new Set(lines.filter(({ line }) => what.test(line)).map(({ file }) => file))].sort();
  assert.deepEqual(having(/light-signer/), ['signer/light-package.js']);
  assert.deepEqual(having(/\bECPair\b|\bTransactionBuilder\b/), []);
  // Contracts sign with keys of their own, of another kind, and the door of a website counts orders.
  assert.deepEqual(having(/\.sign\(/), ['access-contract-buyer.js', 'access-contract-serve.js', 'site/door.js']);
  for (const { file, line } of lines.filter((l) => /\.sign\(/.test(l.line))) assert.match(line, file === 'site/door.js' ? /orders\.sign\(/ : /ed25519\.sign\(/);
});

test('in this repo it is there, and in a folder that npm installed it isn\'t', (t) => {
  assert.equal(computer(t, { isCheckout: true }).its.hasLight(), true);
  assert.equal(computer(t).its.hasLight(), false);
  const { files } = require('../package.json');
  assert.ok(!files.some((f) => f.startsWith('packages')), 'the dispatcher\'s own package doesn\'t bring it along');
});

test('it is fetched with one request, checked, and lies there for its owner alone', async (t) => {
  const c = computer(t);
  put(path.join(c.folder, '0.9.0', 'index.js'), 'an older one');
  assert.equal(c.its.hasLight(), false, 'an older one doesn\'t count');
  const r = await registry(t, await good());
  await c.its.fetchLight({ from: `${r.from}/` });
  assert.deepEqual(r.asked, [`/@junction41/light-signer/-/light-signer-${VERSION}.tgz`]);
  assert.equal(c.its.hasLight(), true);
  assert.deepEqual(everything(c.folder), [VERSION, path.join(VERSION, 'index.js')], 'the older one is gone, and nothing else came along');
  if (process.platform !== 'win32') assert.equal(fs.statSync(c.file).mode & 0o777, 0o600);
  c.its.dropLight();
  assert.deepEqual([c.its.hasLight(), fs.existsSync(c.folder)], [false, false]);
  c.its.dropLight(); // twice is no fault

  const before = process.env.npm_config_registry;
  t.after(() => { if (before === undefined) delete process.env.npm_config_registry; else process.env.npm_config_registry = before; });
  process.env.npm_config_registry = r.from;
  await c.its.fetchLight();
  assert.equal(c.its.hasLight(), true, 'the registry that npm is set to');
});

test('whatever else comes isn\'t kept, and nothing is written', async (t) => {
  const c = computer(t);
  const one = Buffer.from(OURS);
  one[one.length - 5] ^= 1;
  const link = { name: 'package/index.js', type: 'symlink', linkname: '/etc/hostname' };
  const cases = {
    LIGHT_NOT_OURS: {
      'one byte is another one': packed([['package/index.js', one]]),
      'the file isn\'t in it': packed([['package/main.js', OURS]]),
      'it has a path out of there': packed([['../index.js', OURS], ['../../x', OURS]]),
      'a link': packed([[link]]),
      'a second one': packed([['package/index.js', OURS], ['package/index.js', one]]),
      'a second one, and the last is ours': packed([['package/index.js', one], ['package/index.js', OURS]]),
      'it is empty': packed([['package/index.js', Buffer.alloc(0)]]),
    },
    LIGHT_NOT_FETCHED: {
      'no package': Buffer.from('<html>sign in to this network</html>'),
      'half a package': good().then((b) => b.subarray(0, b.length >> 1)),
      'it is larger than it should be': Buffer.alloc(2 * 1024 * 1024),
      'small, and huge when it is unpacked': packed([['package/x', Buffer.alloc(40 * 1024 * 1024)], ['package/index.js', OURS]]),
      'it answered 404': (res) => { res.writeHead(404); res.end('{}'); },
      'broken off': (res) => { res.writeHead(200, { 'content-length': 5000 }); res.write('x'); setTimeout(() => res.destroy(), 20); },
    },
  };
  for (const [code, all] of Object.entries(cases)) {
    for (const [what, answer] of Object.entries(all)) {
      const { from } = await registry(t, await answer);
      await assert.rejects(c.its.fetchLight({ from }), (e) => e.code === code && /Nothing was changed\./.test(e.message) && (!what.startsWith('it ') || code === 'LIGHT_NOT_OURS' || e.message.includes(what)), what);
      assert.deepEqual([c.its.hasLight(), everything(c.home)], [false, []], what);
    }
  }
  const away = http.createServer();
  await new Promise((done) => { away.listen(0, '127.0.0.1', done); });
  const { port } = away.address();
  await new Promise((done) => { away.close(done); });
  await assert.rejects(c.its.fetchLight({ from: `http://127.0.0.1:${port}` }), { code: 'LIGHT_NOT_FETCHED', message: /^The code for light signing couldn't be fetched: .*ECONNREFUSED\. Nothing was changed\. Call the same command again when there is a connection\.$/ });
  await assert.rejects(c.its.fetchLight({ from: 'registry' }), { code: 'LIGHT_NOT_FETCHED', message: /: "registry" isn't the address of a registry\. Nothing was changed\./ });
  // What nobody asked for beside the right file is left where it is.
  const { from } = await registry(t, await packed([['../../x', OURS], ['package/index.js', OURS]]));
  await c.its.fetchLight({ from });
  assert.deepEqual(everything(path.join(c.home, '.j41')), ['dispatcher', 'dispatcher/light-signer', `dispatcher/light-signer/${VERSION}`, `dispatcher/light-signer/${VERSION}/index.js`].map((p) => p.split('/').join(path.sep)));
});

test('killed before it has its name: it isn\'t there, and the next call works', async (t) => {
  const c = computer(t);
  const { from } = await registry(t, await good());
  const { renameSync } = fs;
  t.mock.method(fs, 'renameSync', (a, b) => { if (b === c.file) throw new Error('killed'); return renameSync(a, b); });
  t.mock.method(fs, 'rmSync', () => {}); // whoever is killed cleans up nothing
  await assert.rejects(c.its.fetchLight({ from }), /killed/);
  fs.rmSync.mock.restore();
  fs.renameSync.mock.restore();
  assert.equal(everything(c.folder).length, 2, 'what was left behind');
  assert.equal(c.its.hasLight(), false);
  await c.its.fetchLight({ from });
  assert.equal(c.its.hasLight(), true);
});

test('only this very file is run', (t) => {
  const c = computer(t);
  const other = Buffer.concat([OURS, Buffer.from('\n')]);
  put(c.file, other);
  assert.equal(c.its.hasLight(), false);
  const missing = (e) => { assert.deepEqual([e.code, e.isSignerAway], ['LIGHT_NOT_HERE', true]); return true; };
  assert.throws(() => c.its.openLight(), missing);
  put(c.file);
  assert.equal(typeof c.its.openLight().signerOf, 'function');
  put(c.file, other);
  assert.throws(() => started().its.openLight(), missing, 'and it is compared in each program');
});

test('what is said where it is missing', (t) => {
  const { its, folder } = computer(t);
  assert.throws(() => its.openLight({ count: 3 }), { message: `Your 3 sovagents sign with our own code ("light"), and that isn't part of the dispatcher any more.
   The usual way now, a Verus node of your own signs:   j41-dispatcher signing full
   Go on as before, our own code is fetched and signs:  j41-dispatcher signing light
   Nothing was signed.` });
  put(path.join(folder, '0.9.0', 'index.js'));
  assert.match(its.whatIsMissing(1), /^Your sovagent signs with our own code \("light"\), and a newer one is needed\.\n/);
});

// ── the handles without it ───────────────────────────────────────────────────

const OWN = g.GOLDEN_ADDRESS;
const { publicKey: PUBLIC_KEY } = localKeyHolder(g.goldenWif(), 'verustest');
const { address: OTHER } = generateKeypair('verustest');

test('without it a door lists, shows and makes sovagents, and each signature is an error that says what to do', async (t) => {
  const c = computer(t);
  const agentsDir = path.join(c.home, '.j41', 'dispatcher', 'agents');
  put(path.join(agentsDir, 'writer', 'keys.json'), JSON.stringify({ wif: g.goldenWif(), address: OWN, pubkey: PUBLIC_KEY, iAddress: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg', network: 'verustest' }));
  const door = c.door.createDoor({ agentsDir, network: 'verustest', config: { signing: { mode: 'light' } } });
  await door.create('helper');
  assert.deepEqual([door.list().sort(), door.facts('writer').address], [['helper', 'writer'], OWN]);
  const { key } = door.load('writer');
  assert.deepEqual([key.address, key.publicKey, key.id], [OWN, PUBLIC_KEY, 'writer'], 'who it is stands in keys.json');

  const payment = { outputs: [{ address: OTHER, amount: 1 }], utxos: [{ txid: '22'.repeat(32), vout: 0, satoshis: 5e8, address: OWN }], expiryHeight: 100 };
  key.permit({ by: 'typed', purpose: 'hire', outputs: payment.outputs });
  const signs = {
    signMessage: () => key.signMessage('t'), signDatahash: () => key.signDatahash({ signerIAddress: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg', datahashHex: '00'.repeat(32), blockHeight: 5 }),
    buildPayment: () => key.buildPayment({ toAddress: OWN, amount: 1, utxos: payment.utxos, expiryHeight: 100 }), buildMultiPayment: () => key.buildMultiPayment(payment),
    buildIdentityUpdate: () => key.buildIdentityUpdate(g.identityParams(g.readGoldens().identities.find((i) => (i.args.network ?? 'verustest') === 'verustest').args)),
    requestAccess: () => key.requestAccess({ sellerVerusId: 'x@', ephPub: '02' }), mintAccess: () => key.mintAccess({ request: {}, payload: {} }), usePermit: async () => key.usePermit(payment.outputs),
  };
  for (const [name, sign] of Object.entries(signs)) {
    await assert.rejects(sign(), (e) => e.code === 'LIGHT_NOT_HERE' && e.isSignerAway === true && e.message.startsWith('Your 2 sovagents sign with our own code'), name);
  }
  const { ok, code } = await key.signShieldedInputs({ hex: '00', prevouts: [] });
  assert.deepEqual([ok, code], [false, 'LIGHT_NOT_HERE']);

  put(c.file); // fetched by another command, while this program goes on
  assert.equal((await key.buildMultiPayment(payment)).spentUtxos.length, 1, 'the permit is still there');
  assert.equal(await key.signMessage(g.readGoldens().texts[0].text), g.readGoldens().texts[0].signature);
});

test('without it a command that pays says so, and nothing is asked, noted or sent; once it is there the same command pays', async (t) => {
  const { s, run, home } = await scene(t);
  const dir = path.join(home, '.j41', 'dispatcher');
  const before = everything(dir);
  const env = { J41_LIGHT_FETCHED: '1' };
  const { status, out } = await run(['pay', 'agent-1', JOB], { env });
  assert.equal(status, 1);
  assert.match(JSON.stringify(out), /Your sovagent signs with our own code .*j41-dispatcher signing full.*j41-dispatcher signing light.*Nothing was signed\./);
  assert.deepEqual([s.broadcasts, s.reported, everything(dir).filter((f) => !before.includes(f) && /pending|history|note/.test(f))], [[], [], []]);
  put(path.join(dir, 'light-signer', VERSION, 'index.js'));
  const paid = await run(['pay', 'agent-1', JOB], { env });
  assert.deepEqual([paid.status, s.broadcasts.length], [0, 1], JSON.stringify(paid.out));
});

test('with it the address is the one of the key, whatever keys.json says; without it the one of keys.json', async (t) => {
  const c = computer(t);
  const agentsDir = path.join(c.home, 'agents');
  const key = (doc) => { put(path.join(agentsDir, 'writer', 'keys.json'), JSON.stringify({ network: 'verustest', ...doc })); return c.door.createDoor({ agentsDir, network: 'verustest', config: { signing: { mode: 'light' } } }).key('writer'); };
  const wrong = key({ wif: g.goldenWif(), address: OTHER, pubkey: '02aa' });
  assert.deepEqual([wrong.address, wrong.publicKey], [OTHER, '02aa']);
  const older = key({ wif: g.goldenWif() });
  assert.throws(() => older.address, { code: 'LIGHT_NOT_HERE' }, 'an old file that has none');
  put(c.file);
  assert.deepEqual([wrong.address, wrong.publicKey, older.address], [OWN, PUBLIC_KEY, OWN]);
  const damaged = key({ wif: `${g.goldenWif().slice(0, -1)}${g.goldenWif().endsWith('1') ? '2' : '1'}`, address: OWN });
  assert.throws(() => damaged.address, (e) => !e.message.includes(g.goldenWif().slice(0, 20)));
});
