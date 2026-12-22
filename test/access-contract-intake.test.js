'use strict';
// Stage 1C Task 4: the seller's intake keys (one per epoch of at most 28 days), their bindings (exp at most 7 days,
// re-issued with a fresh statement every 3 days) and the signer that signs them without handing out the WIF.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { keyOf } = require('./helpers/key-of');
const intake = require('../src/access-contract-intake');
const { createIntakeSigner } = require('../src/sign-broker');
const { verifySigndataOffline } = require('@junction41/sovagent-sdk/dist/identity/witness-verify.js');
const { testKey } = require('./helpers/real-identity');

const SELLER = 'iL8d9bavSDDCMTm8UDY2NrkbWCo5DDvvvH';
const DAY = 86400;
const T0 = 1_800_000_000;

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'intake-')); }
function plainKeystore() { return { isUnlocked: () => false }; }
function unlockedKeystore() {
  const master = crypto.randomBytes(32);
  const ks = require('../src/keystore');
  return { isUnlocked: () => true, getMasterKey: () => master, encryptSecret: ks.encryptSecret, decryptSecret: ks.decryptSecret };
}
function hex(u8) { return Buffer.from(u8).toString('hex'); }
function fields(binding) {
  const p = binding.split('|');
  return { epoch: Number(p[5]), addr: p[6], ekHash: p[7], caps: p[8], exp: Number(p[9]), ts: Number(p[10]) };
}
function fakeSigner() {
  const calls = [];
  return { calls, signer: { signdata: async (...args) => { calls.push(args); return `sig-${calls.length}`; } } };
}

test('an epoch keeps its keys until it is 28 days old; the next epoch has different keys', async () => {
  const store = intake.createIntakeStore(tmpDir(), { keystore: plainKeystore() });
  const a = await intake.currentIntake({ store, seller: SELLER, now: T0 });
  const same = await intake.currentIntake({ store, seller: SELLER, now: T0 + 27 * DAY });
  const b = await intake.currentIntake({ store, seller: SELLER, now: T0 + 28 * DAY });
  assert.equal(a.epoch, 1);
  assert.equal(same.epoch, 1);
  assert.equal(hex(same.keypair.pub.ek), hex(a.keypair.pub.ek));
  assert.equal(b.epoch, 2);
  assert.notEqual(hex(b.keypair.pub.ek), hex(a.keypair.pub.ek));
  assert.notEqual(hex(b.keypair.pub.verusAddress), hex(a.keypair.pub.verusAddress));
  assert.deepEqual(store.epochs().map((e) => e.epoch), [1, 2]);
  // The key is generateSealKeys(secret, seller→seller, index 0), and each secret is fresh randomness.
  const { generateSealKeys } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
  const expected = await generateSealKeys(new Uint8Array(store.secret(1)), { fromIAddr: SELLER, toIAddr: SELLER, index: 0 });
  assert.equal(hex(a.keypair.pub.ek), hex(expected.pub.ek));
  const elsewhere = await intake.currentIntake({ store: intake.createIntakeStore(tmpDir(), { keystore: plainKeystore() }), seller: SELLER, now: T0 });
  assert.equal(elsewhere.epoch, 1);
  assert.notEqual(hex(elsewhere.keypair.pub.ek), hex(a.keypair.pub.ek));
  // A store read again from disk gives the same keys.
  const again = intake.createIntakeStore(store.dir, { keystore: plainKeystore() });
  const reread = await intake.currentIntake({ store: again, seller: SELLER, now: T0 + 28 * DAY });
  assert.equal(hex(reread.keypair.pub.ek), hex(b.keypair.pub.ek));
});

test('the binding expires at most 7 days out, and its freshness statement names it', async () => {
  const store = intake.createIntakeStore(tmpDir(), { keystore: plainKeystore() });
  for (const now of [T0, T0 + 3 * DAY, T0 + 27 * DAY + 86399]) {
    const cur = await intake.currentIntake({ store, seller: SELLER, now });
    const t = intake.buildIntakeTexts({ seller: SELLER, intake: cur, now });
    const f = fields(t.binding);
    assert.ok(f.exp - now <= 7 * DAY, `exp ${f.exp - now}s out`);
    assert.ok(f.exp - now > 6 * DAY);
    assert.equal(f.ts, now);
    assert.equal(f.caps, 'seal-v2');
    assert.equal(f.addr, hex(cur.keypair.pub.verusAddress));
    assert.equal(f.ekHash, crypto.createHash('sha256').update(cur.keypair.pub.ek).digest('hex'));
    assert.equal(Buffer.from(t.ek, 'base64url').length, 1184);
    assert.match(t.ek, /^[A-Za-z0-9_-]+$/);
    const bindingHash = crypto.createHash('sha256').update(t.binding, 'utf8').digest('hex');
    assert.equal(t.fresh, `J41-FRESH|${SELLER}|${bindingHash}|${f.epoch}|${now}`);
  }
});

test('publishing signs both texts through the signer (never a WIF) and sends the binding with ek', async () => {
  const store = intake.createIntakeStore(tmpDir(), { keystore: plainKeystore() });
  const cur = await intake.currentIntake({ store, seller: SELLER, now: T0 });
  const { calls, signer } = fakeSigner();
  const sent = [];
  const client = { putKeyBinding: async (body) => { sent.push(body); return { owner: SELLER, epoch: cur.epoch }; } };
  const r = await intake.publishIntake({ client, signer, seller: SELLER, intake: cur, now: T0 });
  assert.equal(r.epoch, 1);
  const t = intake.buildIntakeTexts({ seller: SELLER, intake: cur, now: T0 });
  assert.deepEqual(calls, [[t.binding], [t.fresh]]);
  assert.deepEqual(sent, [{ binding: t.binding, bindingSig: 'sig-1', fresh: t.fresh, freshSig: 'sig-2', ek: t.ek }]);
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'access-contract-intake.js'), 'utf8');
  assert.equal(/\bwif\b/i.test(src), false, 'the intake module never names a WIF');
});

test('the intake signer signs only this seller\'s intake binding and freshness statement, verifiably', async () => {
  const key = testKey();
  const signer = createIntakeSigner({ key: keyOf({ wif: key.wif }), seller: SELLER, getHeight: async () => 1359466 });
  const store = intake.createIntakeStore(tmpDir(), { keystore: plainKeystore() });
  const cur = await intake.currentIntake({ store, seller: SELLER, now: T0 });
  const t = intake.buildIntakeTexts({ seller: SELLER, intake: cur, now: T0 });
  for (const text of [t.binding, t.fresh]) {
    const sig = await signer.signdata(text);
    const datahashHex = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
    assert.deepEqual(verifySigndataOffline({ signature: sig, signerIAddress: SELLER, datahashHex, primaryAddresses: [key.address],
      minimumSignatures: 1, network: 'verustest', signatureHeight: 1359466 }), { verified: true });
  }
  const other = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';
  for (const text of [
    t.binding.replace(`|${SELLER}|`, `|${other}|`),
    t.fresh.replace(`|${SELLER}|`, `|${other}|`),
    t.binding.replace('J41-KEY-V2|intake|', 'J41-KEY-V2|grant|'),
    'J41-CONTRACT-ACCEPT|v:1|x',
    'hello',
    `${t.fresh}\n`,
    `${t.binding}|1`,
    `${t.binding}\n`,
  ]) {
    await assert.rejects(signer.signdata(text), (e) => e.code === 'SIGNDATA_REFUSED', JSON.stringify(text.slice(0, 40)));
  }
});

test('an old epoch\'s secret is kept while a request under it is pending, then erased', async () => {
  const dir = tmpDir();
  const store = intake.createIntakeStore(dir, { keystore: plainKeystore() });
  await intake.currentIntake({ store, seller: SELLER, now: T0 });
  await intake.currentIntake({ store, seller: SELLER, now: T0 + 28 * DAY });
  await intake.currentIntake({ store, seller: SELLER, now: T0 + 56 * DAY });
  const pending = new Set([1]);
  assert.deepEqual(intake.retireEpochs({ store, currentEpoch: 3, isPending: (e) => pending.has(e) }), [2]);
  assert.deepEqual(store.epochs().map((e) => e.epoch), [1, 3]);
  assert.ok(store.secret(1));
  pending.delete(1);
  assert.deepEqual(intake.retireEpochs({ store, currentEpoch: 3, isPending: (e) => pending.has(e) }), [1]);
  assert.deepEqual(store.epochs().map((e) => e.epoch), [3]);
  assert.equal(store.secret(1), null);
  // The current epoch is never erased, pending or not; the erasure is on disk.
  assert.deepEqual(intake.retireEpochs({ store, currentEpoch: 3, isPending: () => false }), []);
  assert.deepEqual(intake.createIntakeStore(dir, { keystore: plainKeystore() }).epochs().map((e) => e.epoch), [3]);
});

test('a secret never reaches a log line or the file in the clear (keystore unlocked)', async () => {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.map(String).join(' '));
  const dir = tmpDir();
  let cur;
  try {
    const store = intake.createIntakeStore(dir, { keystore: unlockedKeystore(), log: (l) => lines.push(l) });
    await intake.currentIntake({ store, seller: SELLER, now: T0, log: (l) => lines.push(l) });
    cur = await intake.currentIntake({ store, seller: SELLER, now: T0 + 28 * DAY, log: (l) => lines.push(l) });
    const { signer } = fakeSigner();
    await intake.publishIntake({ client: { putKeyBinding: async () => ({}) }, signer, seller: SELLER, intake: cur, now: T0 + 28 * DAY, log: (l) => lines.push(l) });
    intake.retireEpochs({ store, currentEpoch: cur.epoch, isPending: () => false, log: (l) => lines.push(l) });
    const secrets = [store.secret(cur.epoch), cur.keypair.ivk, cur.keypair.dk].map((b) => Buffer.from(b));
    const file = fs.readFileSync(path.join(dir, 'intake-keys.json'), 'utf8');
    for (const s of secrets) {
      for (const form of [s.toString('hex'), s.toString('base64'), s.toString('base64url')]) {
        assert.equal(lines.some((l) => l.includes(form)), false, 'a secret in a log line');
        assert.equal(file.includes(form), false, 'a secret in the file in the clear');
      }
    }
    assert.ok(lines.length > 0, 'the steps do log');
    assert.equal((fs.statSync(path.join(dir, 'intake-keys.json')).mode & 0o777), 0o600);
    // A temp file left behind with a looser mode does not loosen the file.
    fs.writeFileSync(path.join(dir, 'intake-keys.json.tmp'), 'x', { mode: 0o644 });
    fs.chmodSync(path.join(dir, 'intake-keys.json.tmp'), 0o644);
    store.erase(1);
    assert.equal((fs.statSync(path.join(dir, 'intake-keys.json')).mode & 0o777), 0o600);
  } finally {
    Object.assign(console, orig);
  }
});

test('the timer re-publishes every 3 days and rotates through currentIntake', async () => {
  const ticks = [];
  let fn = null;
  let every = null;
  let unrefd = false;
  const t = intake.startIntakeTimer({ tick: async () => { ticks.push('tick'); }, setIntervalFn: (f, ms) => { fn = f; every = ms; return { unref() { unrefd = true; } }; } });
  assert.equal(every, 3 * DAY * 1000);
  assert.equal(unrefd, true);
  await t.first;
  assert.deepEqual(ticks, ['tick'], 'one tick at start');
  await fn();
  assert.deepEqual(ticks, ['tick', 'tick']);
});

test('review 9: a failed refresh is retried after 1 minute, doubling to at most 1 hour, until one succeeds', async () => {
  let fails = 2;
  let every = null;
  const retries = [];
  const t = intake.startIntakeTimer({
    tick: async () => { if (fails > 0) { fails -= 1; throw new Error('Junction41 is down'); } },
    setIntervalFn: (f) => { every = f; return { unref() {} }; },
    setTimeoutFn: (f, ms) => { retries.push([f, ms]); return { unref() {} }; },
  });
  await t.first;
  assert.deepEqual(retries.map(([, ms]) => ms), [60_000]);
  await retries[0][0]();
  assert.deepEqual(retries.map(([, ms]) => ms), [60_000, 120_000]);
  await retries[1][0]();
  assert.equal(retries.length, 2, 'a success schedules no retry');
  fails = 9;
  await every();
  for (let i = 0; i < 8; i += 1) await retries.at(-1)[0]();
  assert.deepEqual(retries.slice(2).map(([, ms]) => ms), [60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000, 3_600_000]);
});
