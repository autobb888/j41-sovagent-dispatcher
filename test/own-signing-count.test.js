'use strict';
/**
 * The counter of our own signing code (helpers/count-own-signing.js): it counts everything that light signing uses, in every program of a run, and it
 * says which program it wasn't in. The proof that a dispatcher with a Verus node signs nothing itself rests on that: there it has to say 0.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NAMES, countingEnv, readCount } = require('./helpers/count-own-signing');
const { scene, JOB } = require('./helpers/pay-scene');
const g = require('./helpers/signing-goldens');

const ROOT = path.join(__dirname, '..');
const at = (...parts) => JSON.stringify(path.join(ROOT, ...parts));

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'count-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'count.jsonl') };
}

/** Runs `script` as a program `name` that counts. Its last line, as JSON. */
function program({ dir, file }, name, script, env = process.env) {
  fs.writeFileSync(path.join(dir, name), `'use strict';\n(async () => {\n${script}\n})().catch((e) => { console.error(e); process.exit(1); });\n`);
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [path.join(dir, name)], { env: countingEnv(file, { ...env, HOME: dir }), timeout: 60_000 }, (e, out, err) => (e ? reject(new Error(`${name}: ${e.message}\n${err}`)) : resolve(JSON.parse(out.trim().split('\n').pop() || 'null'))));
  });
}

test('both copies of the libraries are counted, each function under its name, and it still does its work', async (t) => {
  const f = folder(t);
  const said = await program(f, 'libraries.js', `
    const { createRequire } = require('node:module');
    const own = createRequire(${at('src', 'cli.js')});
    const answers = [];
    for (const from of [own, createRequire(own.resolve('@junction41/sovagent-sdk'))]) {
      const { ECPair, TransactionBuilder, networks } = from('@bitgo/utxo-lib');
      const { secp256k1 } = from('@noble/curves/secp256k1');
      const pair = ECPair.fromWIF(${JSON.stringify(g.goldenWif())}, networks.verustest);
      const hash = Buffer.alloc(32, 7);
      let refused = null;
      try { new TransactionBuilder(networks.verustest).sign(0, pair); } catch (e) { refused = e.message; }
      const one = Buffer.alloc(32, 1);
      const other = secp256k1.getPublicKey(Buffer.alloc(32, 2), true);
      answers.push([pair.verify(hash, pair.sign(hash)), refused, secp256k1.verify(secp256k1.sign(hash, one), hash, secp256k1.getPublicKey(one)), secp256k1.getSharedSecret(one, other).length]);
    }
    console.log(JSON.stringify(answers));`);
  assert.deepEqual(said, [[true, 'No input at index: 0', true, 33], [true, 'No input at index: 0', true, 33]]);
  assert.deepEqual(readCount(f.file).calls, Object.fromEntries(NAMES.libraries.map((name) => [name, name.startsWith('secp256k1.sign ') ? 2 : 1])), 'ECPair signs with secp256k1.sign of the copy beside it');
});

test('what the node signed is counted where it answered, and only what signs', async (t) => {
  const f = folder(t);
  await program(f, 'node.js', `
    const fs = require('node:fs');
    const path = require('node:path');
    const settings = require(${at('src', 'node', 'settings.js')});
    const { createNode } = require(${at('src', 'node', 'index.js')});
    const { CHAINS } = require(${at('src', 'chain-rpc.js')});
    const root = path.join(process.env.HOME, 'verus');
    settings.writeNote(root, { isSetUp: true, isWanted: true, version: '1.3.0-3' });
    const { name, testnet, chainid } = CHAINS.verustest;
    const info = { name, testnet, chainid, blocks: 100, longestchain: 100, connections: 3, tiptime: Math.floor(Date.now() / 1000) };
    const methods = Object.fromEntries(['getinfo', 'signmessage', 'signdata', 'signrawtransaction', 'updateidentity'].map((m) => [m, 'up']));
    let isAway = false;
    const node = createNode({ root, network: 'verustest', methods, junction41: async () => null, runningArgs: () => null,
      tell: async (method) => { if (isAway && method !== 'getinfo') throw new Error('away'); return method === 'getinfo' ? info : 'signed'; } });
    const ask = (method) => node.call(method, ['one text', 'R-address']);
    const answers = [];
    for (const method of Object.keys(methods)) answers.push(await ask(method));
    isAway = true;
    answers.push(await ask('signmessage').catch((e) => e.message));
    console.log(JSON.stringify(answers.slice(1)));`).then((said) => assert.deepEqual(said, ['signed', 'signed', 'signed', 'signed', 'away']));
  assert.deepEqual(readCount(f.file).calls, Object.fromEntries(NAMES.node.map((name) => [name, 1])));
});

test('in light it counts: a login and a payment by the real program, a delivery, a listing and an answer to an API buyer', async (t) => {
  const f = folder(t);
  const { s, run } = await scene(t);
  const paid = await run(['pay', 'agent-1', JOB], { env: countingEnv(f.file, {}) });
  assert.deepEqual([paid.status, s.broadcasts.length], [0, 1], JSON.stringify(paid.out));
  const { calls: ofPayment } = readCount(f.file);

  const signed = await program(f, 'worker.js', `
    process.env.J41_ALLOW_INSECURE = '1';
    const g = require(${at('test', 'helpers', 'signing-goldens.js')});
    const { write } = require(${at('test', 'helpers', 'write-scenes.js')});
    const { signBrokeredRequest, signGenericMessage } = require(${at('src', 'sign-broker.js')});
    const { lightKey, throwawayKey } = require(${at('src', 'signer', 'light.js')});
    const key = lightKey({ id: 'agent-1', wif: g.goldenWif(), network: 'verustest' });
    const job = { id: 'job-1', jobHash: 'ab'.repeat(32) };
    const delivery = await signBrokeredRequest({ job, key, request: { type: 'deliver', jobId: 'job-1', deliveryHash: 'cd'.repeat(32) } });
    const listing = await write('a listing', key);
    const { request, payload } = g.readGoldens().access;
    const envelope = await key.mintAccess({ request, payload });
    const probe = await signGenericMessage({ message: 'j41 setup probe', key: throwawayKey('verustest') });
    console.log(JSON.stringify([delivery.ok, listing.sent.length, Boolean(envelope.ciphertext), probe.ok]));`);
  assert.deepEqual(signed, [true, 1, true, true]);

  const { programs, silent, lines } = readCount(f.file);
  assert.deepEqual([programs, silent], [['cli.js pay', 'worker.js'], []]);
  // Light signs with the SDK's copies. Our own ones are there for other things, and nothing here signs with them.
  const used = [...NAMES.libraries.filter((name) => name.endsWith('(SDK)')), 'lightKey', 'openLight', 'throwawayKey'];
  const ofUs = new Set(lines.filter((l) => l.call && !l.from.startsWith('test/')).map((l) => l.call)); // the helpers read their golden key with our own copy
  assert.deepEqual([...ofUs].sort(), used.sort());
  for (const name of ['secp256k1.sign (SDK)', 'ECPair.fromWIF (SDK)', 'TransactionBuilder.prototype.sign (SDK)', 'lightKey']) assert.ok(ofPayment[name] > 0, `the login and the payment: ${name}`);

  // Where it came from, and nothing of what was signed or with what.
  const text = fs.readFileSync(f.file, 'utf8');
  for (const secret of [g.goldenWif(), g.GOLDEN_KEY.toString('hex'), g.GOLDEN_ADDRESS, JOB, 'agent-1', 'setup probe', 'ab'.repeat(32), s.address]) assert.ok(!text.includes(secret));
  for (const line of lines.filter((l) => l.call)) {
    assert.deepEqual(Object.keys(line), ['call', 'from']);
    assert.match(line.from, /^(?:(?:src|test|packages\/light-signer|@junction41\/sovagent-sdk\/dist)\/[\w./-]+\.js|worker\.js):\d+$/);
  }
  assert.ok(lines.some((l) => l.from?.startsWith('packages/light-signer/index.js:')) && lines.some((l) => l.from?.startsWith('src/signer/light.js:')));
});

test('a program that it isn\'t in is named', async (t) => {
  const f = folder(t);
  const child = path.join(f.dir, 'child.js');
  fs.writeFileSync(child, `require(${at('src', 'verus-utxo-lib.js')}).ECPair.fromWIF(${JSON.stringify(g.goldenWif())}, undefined, true);`);
  await program(f, 'parent.js', `
    const { spawnSync, spawn, execFileSync } = require('node:child_process');
    const { once } = require('node:events');
    const { Worker } = require('node:worker_threads');
    const child = ${JSON.stringify(child)};
    execFileSync(process.execPath, [child], { stdio: 'inherit' });
    await once(spawn(process.execPath, [child], { env: {}, stdio: 'inherit' }), 'close'); // an environment of its own, as the opener of a dataset has
    await once(new Worker(child), 'exit');
    spawnSync('sh', ['-c', 'env -i "$0" "$1"', process.execPath, child], { stdio: 'inherit' }); // nothing gets through this
    console.log('null');`);
  const { programs, silent, calls } = readCount(f.file);
  assert.deepEqual(programs, ['parent.js', 'child.js', 'child.js', '(thread)']);
  assert.deepEqual(silent, ['sh'], 'who was started and has no line');
  assert.equal(calls['ECPair.fromWIF (SDK)'], 3);
});
