'use strict';
// decrypt-keys puts the master key away, so every secret that this key locks is on the disk as plain text before.
// encrypt-keys locks all of them again. What a sealed hire keeps stays encrypted either way, and only its key moves: into plain-master-key.json, and
// behind the passphrase. The real commands run here, on a home of their own.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const keystore = require('../src/keystore');
const { writeKeysFile, readKeysFile } = require('../src/keys-file');
const { ensureSeed } = require('../src/seal-address-store');
const { createIntakeStore } = require('../src/access-contract-intake');
const { createContractStore } = require('../src/access-contract-store');
const { createHarnessRegistry } = require('../src/harness-registry');
const { encryptAllKeys, decryptAllKeys, listPlaintextKeys } = require('../src/keys-migrate');
const { createFolders } = require('../src/sealed-hires/folder');

const ROOT = path.join(__dirname, '..');
const PASS = 'one-for-tests';
const NONCE = '5e'.repeat(32);
const bytes = (n) => Buffer.alloc(32, n);
const NOBODY = process.getuid() === 0 ? 'root can do everything' : false;

/** A dispatcher's folder with one of every secret that the master key locks, and what each must be when it is opened. */
async function locked(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'decrypt-keys-'));
  t.after(() => { keystore.lock(); fs.rmSync(home, { recursive: true, force: true }); });
  const dir = path.join(home, '.j41', 'dispatcher');
  const agents = path.join(dir, 'agents');
  const at = (...names) => path.join(agents, ...names);
  for (const id of ['a1', 'a2', 'no-keys', 'plain']) fs.mkdirSync(at(id), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(agents, 'a-file'), 'not an agent');
  const master = path.join(dir, 'master-key.json');
  writeKeysFile(at('plain', 'keys.json'), { wif: 'wif-plain' });
  keystore.initMasterKey(PASS, master);
  for (const id of ['a1', 'a2']) writeKeysFile(at(id, 'keys.json'), { wif: `wif-${id}`, identity: `${id}@`, network: 'verustest' });
  const seed = ensureSeed(at('a1')).toString('hex');
  ensureSeed(at('no-keys')); // an agent whose keys.json was moved away
  const intake = createIntakeStore(at('a1'), { keystore });
  intake.add(1, bytes(1), 100);
  intake.add(2, bytes(2), 200);
  const contracts = createContractStore(at('a2'), { keystore });
  contracts.create(NONCE, { role: 'seller', state: 'open' }, { contract: bytes(3), grant: bytes(4) });
  contracts.create('6f'.repeat(32), { role: 'buyer', state: 'closed' });
  const { harness, callbackSecret } = await createHarnessRegistry({ dir, keystore }).addHarness({ name: 'mine' });
  keystore.lock();

  const files = [path.join(dir, 'harnesses.json'), at('a1', 'keys.json'), at('a1', 'seal-seed.json'), at('a1', 'intake-keys.json'),
    at('a2', 'keys.json'), at('a2', 'contracts', `${NONCE}.json`), at('no-keys', 'seal-seed.json')];
  const all = () => fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f)).filter((f) => fs.statSync(f).isFile()).sort();
  const read = () => Object.fromEntries(all().map((f) => [f, fs.readFileSync(f, 'utf8')]));
  const oldMasters = () => fs.readdirSync(dir).filter((f) => f.startsWith('master-key.json.old-'));
  /** Without what sealed hires keep: that is always encrypted. */
  const lockedFiles = () => all().filter((f) => f !== master && !f.includes('/sealed-hires/') && fs.readFileSync(f, 'utf8').includes('"encrypted"'));
  assert.deepEqual(lockedFiles(), [...files].sort(), 'what the stores write is locked');

  /** Every secret as its own store gives it. */
  const opens = () => {
    for (const id of ['a1', 'a2']) assert.deepEqual(readKeysFile(at(id, 'keys.json')), { identity: `${id}@`, network: 'verustest', wif: `wif-${id}` });
    assert.equal(ensureSeed(at('a1')).toString('hex'), seed);
    const store = createIntakeStore(at('a1'), { keystore });
    assert.deepEqual([store.secret(1), store.secret(2), store.epochs().map((e) => e.createdAt)], [bytes(1), bytes(2), [100, 200]]);
    const kept = createContractStore(at('a2'), { keystore });
    assert.deepEqual([Buffer.from(kept.key(NONCE, 'contract')), Buffer.from(kept.key(NONCE, 'grant')), kept.get(NONCE).state], [bytes(3), bytes(4), 'open']);
    assert.equal(createHarnessRegistry({ dir, keystore }).callbackSecret(harness.id), callbackSecret);
  };
  const plainKey = path.join(dir, 'plain-master-key.json');
  /** A sealed hire of a1, made with the key that counts now, and whether it opens. */
  const hires = () => { keystore.setMasterKeyPath(master); return createFolders({ agentDir: at('a1'), keystore, log: () => {} }); };
  t.after(() => keystore.setMasterKeyPath(null));
  const hire = (ref) => { hires().make({ ref, role: 'buyer' }, { line: `of ${ref}` }); return fs.readFileSync(at('a1', 'sealed-hires', ref, 'hire-keys.json'), 'utf8'); };
  const opensHire = (ref) => assert.equal(hires().open(ref).facts().line, `of ${ref}`);
  const isPlain = () => {
    assert.deepEqual([lockedFiles(), fs.existsSync(master), keystore.isUnlocked()], [[], false, false]);
    opens();
    for (const f of files) assert.equal(fs.statSync(f).mode & 0o777, 0o600, f);
    assert.equal(fs.readFileSync(at('plain', 'keys.json'), 'utf8'), JSON.stringify({ wif: 'wif-plain' }, null, 2));
  };
  const run = (env = {}, command = ['decrypt-keys', '--yes']) => new Promise((resolve) => {
    const { J41_NETWORK: _n, NODE_OPTIONS: _o, ...rest } = process.env;
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'cli.js'), ...command], {
      env: { ...rest, HOME: home, J41_KEYS_PASSPHRASE: PASS, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let text = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { text += d; });
    child.on('close', (code, signal) => {
      for (const secret of ['wif-a1', 'wif-a2', seed, callbackSecret]) assert.ok(!text.includes(secret), 'a secret was printed');
      resolve({ code, signal, text });
    });
  });
  return { dir, agents, at, master, plainKey, hire, opensHire, files, read, oldMasters, lockedFiles, opens, isPlain, run, encrypt: (env) => run(env, ['encrypt-keys']) };
}

test('every secret that the master key locks is plain before that key goes', async (t) => {
  const w = await locked(t);
  const r = await w.run();
  assert.equal(r.code, 0, r.text);
  w.isPlain();
  // And all of it can be locked again, with another master key.
  keystore.initMasterKey('another', w.master);
  assert.deepEqual(listPlaintextKeys(w.agents).sort(), ['a1', 'a2', 'agents/a1/intake-keys.json', 'agents/a1/seal-seed.json', `agents/a2/contracts/${NONCE}.json`, 'agents/no-keys/seal-seed.json', 'harnesses.json', 'plain', 'plain-master-key.json']);
  assert.equal(encryptAllKeys(w.agents), w.files.length + 2);
  assert.deepEqual([w.lockedFiles(), listPlaintextKeys(w.agents), encryptAllKeys(w.agents)], [[...w.files, w.at('plain', 'keys.json')].sort(), [], 0]);
  for (const f of w.files) assert.equal(fs.statSync(f).mode & 0o777, 0o600, f);
  w.opens();
  keystore.lock();
  assert.throws(() => readKeysFile(w.at('a1', 'keys.json')), { code: 'ELOCKED' });
  assert.equal((await w.run({ J41_KEYS_PASSPHRASE: 'another' })).code, 0);
  w.isPlain();
});

test('one that can\'t be read: its name is said, nothing is changed, and the master key stays', async (t) => {
  const w = await locked(t);
  for (const file of w.files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const bad of ['{"v":1,', text.replace(/("tag": ?")..../, '$1AAAA'), text.replace('"tag"', '"gat"')]) {
      fs.writeFileSync(file, bad);
      const before = w.read();
      keystore.unlock(PASS, w.master);
      assert.throws(() => decryptAllKeys(w.agents), (e) => e.message.includes(file) && e.changed === 0);
      assert.deepEqual([w.read(), keystore.isUnlocked()], [before, false]);
    }
    fs.writeFileSync(file, text);
  }
  const last = w.files.at(-1);
  fs.writeFileSync(last, `{"v":1,"seedHex":${'ab'.repeat(32)}"}`);
  const before = w.read();
  const r = await w.run();
  assert.doesNotMatch(r.text, /abab/, 'what Node says of such a file has a part of the secret');
  assert.equal(r.code, 1, r.text);
  assert.ok(r.text.includes(last), r.text);
  assert.match(r.text, /Nothing was changed\. .*backup.*decrypt-keys again/s);
  assert.deepEqual(w.read(), before);
});

test('one that can\'t be written, and a folder that can\'t be looked into', { skip: NOBODY }, async (t) => {
  const w = await locked(t);
  const folder = w.at('a2', 'contracts');
  for (const [mode, named, says] of [[0, `${folder} can't be read`, /Nothing was changed/], [0o500, `${path.join(folder, `${NONCE}.json`)} can't be written`, /Some of your secrets are plain text now, and the rest/]]) {
    fs.chmodSync(folder, mode);
    const r = await w.run();
    fs.chmodSync(folder, 0o700);
    assert.equal(r.code, 1, r.text);
    assert.ok(r.text.includes(named), r.text);
    assert.match(r.text, says);
    keystore.unlock(PASS, w.master); // still there
    w.opens();
    keystore.lock();
  }
  assert.equal((await w.run()).code, 0);
  w.isPlain();

  // The other way round, what can't be looked into holds up nothing else, and the next run gets it.
  keystore.initMasterKey(PASS, w.master);
  keystore.lock();
  fs.chmodSync(folder, 0);
  const r = await w.encrypt();
  fs.chmodSync(folder, 0o700);
  assert.ok(r.text.includes(`${folder} can't be read`), r.text);
  assert.equal(w.lockedFiles().length, w.files.length);
  assert.match((await w.encrypt()).text, /Completed encryption for 1 remaining file\(s\)/);
  assert.equal(w.lockedFiles().length, w.files.length + 1);
});

test('the master key is put away, not deleted: what turns up locked later can still be opened with it', async (t) => {
  const w = await locked(t);
  const seed = w.files.at(-1);
  const backup = fs.readFileSync(seed, 'utf8');
  const key = fs.readFileSync(w.master, 'utf8');
  const r = await w.run();
  assert.equal(r.code, 0, r.text);
  const [old] = w.oldMasters();
  const file = path.join(w.dir, old);
  assert.deepEqual([w.oldMasters().length, fs.readFileSync(file, 'utf8'), fs.statSync(file).mode & 0o777], [1, key, 0o600]);
  assert.ok(r.text.includes(file), r.text);
  assert.match(r.text, /opens only with your passphrase/);
  // An old copy comes back, as from a backup.
  fs.writeFileSync(seed, backup);
  fs.renameSync(file, w.master);
  assert.equal((await w.run()).code, 0);
  w.isPlain();
  assert.equal(w.oldMasters().length, 1);
});

test('its new name is on the disk before the command says that it is done', async (t) => {
  const w = await locked(t);
  const report = path.join(w.dir, 'flushed.txt');
  const spy = path.join(w.dir, 'spy.js');
  fs.writeFileSync(spy, `const fs = require('node:fs'); const real = { open: fs.openSync, sync: fs.fsyncSync, rename: fs.renameSync }; const names = new Map();
    const note = (line) => fs.appendFileSync(${JSON.stringify(report)}, line + '\\n');
    fs.openSync = (f, ...a) => { const fd = real.open(f, ...a); names.set(fd, String(f)); return fd; };
    fs.fsyncSync = (fd) => { real.sync(fd); if (names.get(fd) === ${JSON.stringify(w.dir)}) note('flushed'); };
    fs.renameSync = (a, b) => { real.rename(a, b); if (String(a) === ${JSON.stringify(w.master)}) note('renamed'); };`);
  assert.equal((await w.run({ NODE_OPTIONS: `--require=${spy}` })).code, 0);
  assert.deepEqual(fs.readFileSync(report, 'utf8').trim().split('\n').slice(-2), ['renamed', 'flushed']);
});

test('encrypt-keys that was cut off: the next run locks the rest, whatever kind it is', async (t) => {
  const w = await locked(t);
  keystore.unlock(PASS, w.master);
  const before = w.read();
  decryptAllKeys(w.agents);
  const plain = w.read();
  // As a run that was killed leaves them: the keys are locked, and what comes after isn't yet.
  for (const f of w.files) fs.writeFileSync(f, f.endsWith('keys.json') && !f.endsWith('intake-keys.json') ? before[f] : plain[f]);
  const r = await w.encrypt();
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /INCOMPLETE: 7 file\(s\) with secrets are still plaintext/);
  assert.match(r.text, /Completed encryption for 7 remaining file\(s\)/);
  assert.equal(fs.existsSync(w.plainKey), false);
  assert.equal(w.lockedFiles().length, w.files.length + 1);
  keystore.unlock(PASS, w.master);
  w.opens();
  keystore.lock();
  const again = await w.encrypt();
  assert.equal(again.code, 1);
  assert.match(again.text, /already encrypted/);
});

test('one that encrypt-keys can\'t read stays as it is, is named, and holds up no other', async (t) => {
  const w = await locked(t);
  keystore.unlock(PASS, w.master);
  decryptAllKeys(w.agents);
  const plain = w.read();
  const bad = w.files.at(-1);
  for (const text of [`{"v":1,"seedHex":${'ab'.repeat(32)}"}`, '{"v":1,"seedHex":"abababx"}']) {
    fs.writeFileSync(bad, text);
    fs.writeFileSync(w.files[0], plain[w.files[0]]);
    const r = await w.encrypt();
    assert.equal(r.code, 0, r.text);
    assert.ok(r.text.includes(bad), r.text);
    assert.doesNotMatch(r.text, /abab/);
    assert.equal(fs.readFileSync(bad, 'utf8'), text);
    assert.equal(w.lockedFiles().length, w.files.length);
  }
});

test('a dispatcher that runs could lock secrets again, or write them as plain text: nothing is changed', async (t) => {
  const w = await locked(t);
  const pidFile = path.join(w.dir, 'dispatcher.pid');
  for (const pid of [process.pid, 1]) { // also one of another user
    fs.writeFileSync(pidFile, String(pid));
    const before = w.read();
    const r = await w.run();
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, new RegExp(`dispatcher is running \\(PID ${pid}\\).*ctl shutdown`, 's'));
    const other = await w.encrypt();
    assert.equal(other.code, 1, other.text);
    assert.match(other.text, new RegExp(`dispatcher is running \\(PID ${pid}\\)\\. Nothing changed\\..*ctl shutdown.*run encrypt-keys again`, 's'));
    assert.deepEqual(w.read(), before);
  }
  fs.writeFileSync(pidFile, '999999999'); // one that is gone
  assert.equal((await w.run()).code, 0);
  w.isPlain();
});

test('another program locks one again meanwhile: the master key stays', async (t) => {
  const w = await locked(t);
  keystore.unlock(PASS, w.master);
  const real = fs.renameSync;
  t.after(() => { fs.renameSync = real; });
  const text = fs.readFileSync(w.files[0], 'utf8');
  fs.renameSync = (from, to) => { real(from, to); if (to === w.files.at(-1)) fs.writeFileSync(w.files[0], text); };
  assert.throws(() => decryptAllKeys(w.agents), (e) => e.message.includes(w.files[0]));
});

test('killed around every write, the next run goes on', async (t) => {
  const kill = path.join(__dirname, 'fixtures', 'buyer-kill.js');
  const points = ['write 1 before', ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `write ${n} after`), 'write 8 before'];
  const worlds = [];
  const [before, later] = ['c'.repeat(64), 'd'.repeat(64)];
  for (const at of points) { // one after the other: there is one keystore here
    const w = await locked(t);
    keystore.unlock(PASS, w.master);
    w.hire(before);
    keystore.lock();
    worlds.push([at, w]);
  }
  await Promise.all(worlds.map(async ([at, w]) => {
    const r = await w.run({ NODE_OPTIONS: `--require=${kill}`, KILL_AT: at, KILL_FILES: '\\.json$' });
    assert.equal(r.signal, 'SIGKILL', at + r.text);
    keystore.unlock(PASS, w.master);
    w.opens();
    w.opensHire(before);
    keystore.lock();
    const next = await w.run({ NODE_OPTIONS: `--require=${kill}`, KILL_AT: 'write 9 before', KILL_FILES: '\\.json$' });
    assert.equal(next.code, 0, at + next.text);
    w.isPlain();
    w.opensHire(before);
    w.hire(later);
    w.opensHire(later);
  }));
});

test('killed while it writes a readable key: the next command takes that file away, whatever it is, and none where it may be the only one', async (t) => {
  const kill = `--require=${path.join(__dirname, 'fixtures', 'buyer-kill.js')}`;
  const w = await locked(t);
  const ref = 'c'.repeat(64);
  keystore.unlock(PASS, w.master);
  w.hire(ref);
  keystore.lock();
  const lying = () => fs.readdirSync(w.dir).filter((f) => f.startsWith('plain-master-key.json.tmp.'));
  const dies = async () => {
    const r = await w.run({ NODE_OPTIONS: kill, KILL_AT: 'write 1 before', KILL_FILES: 'plain-master-key\\.json$' });
    assert.deepEqual([r.signal, lying().length, fs.existsSync(w.plainKey)], ['SIGKILL', 1, false], r.text);
  };
  await dies();
  const [name] = lying();
  const next = await w.run({}, ['providers']);
  assert.deepEqual([next.code, lying()], [0, []], next.text);
  assert.ok(next.text.includes(name) && /A stopped command had left the key of this computer readable/.test(next.text), next.text);
  assert.doesNotMatch((await w.run({}, ['providers'])).text, /had left/);
  keystore.unlock(PASS, w.master);
  w.opens();
  w.opensHire(ref);
  keystore.lock();

  // Another program works on the key just now: what lies there may be its own.
  await dies();
  const lock = path.join(w.dir, 'master-key.lock');
  const token = require('../src/file-lock').acquireFileLockSync(lock);
  const busy = await w.run({}, ['providers']);
  assert.deepEqual([busy.code, lying().length], [0, 1], busy.text);
  require('../src/file-lock').releaseFileLock(lock, token);
  // No other file of the key is here: this one may be what opens the hires.
  fs.renameSync(w.master, `${w.master}.away`);
  await w.run({}, ['providers']);
  assert.equal(lying().length, 1);
  fs.writeFileSync(w.plainKey, '{');
  await w.run({}, ['providers']);
  assert.equal(lying().length, 1, 'beside one that can\'t be read neither');
  fs.rmSync(w.plainKey);
  fs.renameSync(`${w.master}.away`, w.master);
  assert.equal((await w.run()).code, 0, 'and decrypt-keys itself goes on as before');
  assert.deepEqual(lying(), []);
  w.isPlain();
  w.opensHire(ref);
});

test('killed while it writes one secret as plain text: encrypt-keys leaves no readable half of it', async (t) => {
  const w = await locked(t);
  const r = await w.run({ NODE_OPTIONS: `--require=${path.join(__dirname, 'fixtures', 'buyer-kill.js')}`, KILL_AT: 'write 2 before', KILL_FILES: '\\.json$' });
  const halves = () => Object.keys(w.read()).filter((f) => f.endsWith('.json.tmp'));
  assert.deepEqual([r.signal, halves().length], ['SIGKILL', 1], r.text);
  assert.equal((await w.encrypt()).code, 0);
  assert.deepEqual([halves(), w.lockedFiles().length], [[], w.files.length + 1]);
  keystore.unlock(PASS, w.master);
  w.opens();
});

/** encrypt-keys at a terminal, for a folder that was never locked. `asked`: how often it wanted the new passphrase. */
function atTerminal(w, { env = {}, typed = PASS } = {}) {
  const { J41_NETWORK: _n, J41_KEYS_PASSPHRASE: _p, NODE_OPTIONS: _o, ...rest } = process.env;
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'encrypt-keys'], {
    env: { ...rest, HOME: path.join(w.dir, '..', '..'), ...env, NODE_OPTIONS: `--import=data:text/javascript,process.stdin.isTTY=true ${env.NODE_OPTIONS || ''}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let text = '';
  let asked = 0;
  for (const s of [child.stdout, child.stderr]) {
    s.on('data', (d) => {
      text += d;
      while ((text.match(/passphrase: /g) || []).length > asked) { asked += 1; child.stdin.write(`${typed}\n`); }
      if (asked === 2) child.stdin.end(); // an open pipe would keep it running, which a terminal doesn't
    });
  }
  child.stdin.on('error', () => {}); // it may be gone
  return new Promise((resolve) => { child.on('close', (code, signal) => { child.stdin.destroy(); resolve({ code, signal, text, asked }); }); });
}
/** The folder of locked(), as it was before its secrets were locked for the first time. */
async function plain(t) {
  const w = await locked(t);
  keystore.unlock(PASS, w.master);
  decryptAllKeys(w.agents);
  fs.rmSync(w.master);
  return { ...w, count: w.files.length + 1 };
}

test('encrypt-keys for a folder that is plain: not while a dispatcher runs, which would go on writing plain text', async (t) => {
  const w = await plain(t);
  const pidFile = path.join(w.dir, 'dispatcher.pid');
  for (const pid of [process.pid, 1]) {
    fs.writeFileSync(pidFile, String(pid));
    const before = w.read();
    const r = await atTerminal(w);
    assert.deepEqual([r.code, r.asked], [1, 0], r.text);
    assert.match(r.text, new RegExp(`dispatcher is running \\(PID ${pid}\\)\\. Nothing changed\\.`));
    assert.deepEqual(w.read(), before);
  }
  fs.rmSync(pidFile);
  const r = await atTerminal(w);
  assert.deepEqual([r.code, r.asked, w.lockedFiles().length], [0, 2, w.count], r.text);
  assert.ok(r.text.includes(`Keep a copy of ${w.master} with the passphrase`), r.text);
  keystore.unlock(PASS, w.master);
  w.opens();
});

test('encrypt-keys where the Verus node signs: it says at its end that the node\'s copy stays readable, and nowhere else', async (t) => {
  for (const [mode, says] of [['full', true], ['light', false]]) {
    const w = await plain(t);
    fs.writeFileSync(path.join(w.dir, 'config.toml'), `[signing]\nmode = "${mode}"\n`);
    const r = await atTerminal(w);
    assert.equal(r.code, 0, r.text);
    assert.equal(/Your passphrase protects keys\.json, but not that copy\. Use an encrypted disk\./.test(r.text), says, r.text);
  }
});

test('encrypt-keys makes no new master key where something was locked with another one, as in a backup without it', async (t) => {
  const w = await locked(t);
  const put = path.join(w.dir, 'elsewhere.json');
  fs.renameSync(w.master, put);
  const before = w.read();
  const r = await atTerminal(w);
  assert.deepEqual([r.code, r.asked, fs.existsSync(w.master)], [1, 0, false], r.text);
  assert.match(r.text, /locked with a master-key\.json that isn't here[^]*Put it back[^]*Nothing was changed/);
  assert.deepEqual(w.read(), before);

  // The keys were copied before they were encrypted, and a sealed hire after that.
  const p = await plain(t);
  fs.rmSync(p.plainKey);
  fs.mkdirSync(path.join(p.agents, 'a1', 'sealed-hires', 'c'.repeat(64)), { recursive: true });
  const hire = await atTerminal(p);
  assert.deepEqual([hire.code, hire.asked, fs.existsSync(p.master)], [1, 0, false], hire.text);
});

test('encrypt-keys for a folder that is plain, killed around every write: nothing is lost, and the next run locks the rest', async (t) => {
  const kill = path.join(__dirname, 'fixtures', 'buyer-kill.js');
  const worlds = [];
  const hire = 'c'.repeat(64);
  for (const at of ['write 1 before', 'write 2 before', ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `write ${n} after`)]) {
    const w = await plain(t);
    w.hire(hire);
    worlds.push([at, w]);
  }
  await Promise.all(worlds.map(async ([at, w]) => {
    const r = await atTerminal(w, { env: { NODE_OPTIONS: `--require=${kill}`, KILL_AT: at, KILL_FILES: '\\.json$' } });
    assert.equal(r.signal, 'SIGKILL', at + JSON.stringify(r));
    if (fs.existsSync(w.master)) keystore.unlock(PASS, w.master);
    w.opens();
    w.opensHire(hire);
    keystore.lock();
    assert.equal(fs.existsSync(w.plainKey), /^write 1 /.test(at), `${at}: the plain file goes once the other one is there, and before the rest`);
    const next = fs.existsSync(w.master) ? await w.encrypt() : await atTerminal(w);
    // After the last write there is nothing left to do, and it says that.
    assert.equal(next.code, at === 'write 9 after' ? 1 : 0, at + next.text);
    assert.equal(w.lockedFiles().length, w.count, at);
    assert.equal(fs.existsSync(w.plainKey), false, at);
    keystore.unlock(PASS, w.master);
    w.opens();
    w.opensHire(hire);
    keystore.lock();
  }));
});

test('decrypt-keys killed around the moment when the master key gets its new name: every secret is plain, and the key is there', async (t) => {
  const kill = path.join(__dirname, 'fixtures', 'buyer-kill.js');
  for (const at of ['write 1 before', 'write 1 after']) {
    const w = await locked(t);
    const key = fs.readFileSync(w.master, 'utf8');
    const r = await w.run({ NODE_OPTIONS: `--require=${kill}`, KILL_AT: at, KILL_FILES: 'master-key\\.json\\.old-' });
    assert.equal(r.signal, 'SIGKILL', at + r.text);
    assert.deepEqual(w.lockedFiles(), [], at);
    if (at.endsWith('before')) assert.equal((await w.run()).code, 0);
    w.isPlain();
    assert.deepEqual(w.oldMasters().map((f) => fs.readFileSync(path.join(w.dir, f), 'utf8')), [key], at);
  }
});

test('a backup from before is read with the kept master key, in a folder of its own, as the README says', async (t) => {
  const w = await locked(t);
  const backup = w.files.map((f) => [path.relative(w.dir, f), fs.readFileSync(f, 'utf8')]);
  assert.equal((await w.run()).code, 0);
  const kept = path.join(w.dir, w.oldMasters()[0]);
  // Locked again since then with another master key, as before 2.43.0. With the old one in its place, nothing is changed or lost.
  fs.rmSync(w.plainKey);
  assert.equal((await atTerminal(w)).code, 0);
  const now = fs.readFileSync(w.master, 'utf8');
  fs.copyFileSync(kept, w.master);
  const before = w.read();
  const wrong = await w.run();
  assert.equal(wrong.code, 1, wrong.text);
  assert.deepEqual(w.read(), before);
  fs.writeFileSync(w.master, now);
  keystore.unlock(PASS, w.master);
  w.opens();
  keystore.lock();

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'decrypt-backup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.j41', 'dispatcher');
  for (const [name, text] of backup) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, name), text);
  }
  fs.copyFileSync(kept, path.join(dir, 'master-key.json'));
  const r = await w.run({ HOME: home });
  assert.equal(r.code, 0, r.text);
  for (const [name] of backup) assert.doesNotMatch(fs.readFileSync(path.join(dir, name), 'utf8'), /"encrypted"/, name);
  assert.equal(readKeysFile(path.join(dir, 'agents', 'a1', 'keys.json')).wif, 'wif-a1');
});

test('encrypt-keys in the middle of a sealed hire: it goes on with the same key, which only the passphrase opens now', async (t) => {
  const w = await plain(t);
  fs.rmSync(w.plainKey);
  const ref = 'c'.repeat(64);
  const text = w.hire(ref); // the first one: its key is made for it
  const { masterKey } = JSON.parse(fs.readFileSync(w.plainKey, 'utf8'));
  fs.writeFileSync(`${w.plainKey}.tmp.99999999.0123456789ab`, 'as a killed program leaves it');
  const r = await atTerminal(w);
  assert.deepEqual([r.code, r.asked], [0, 2], r.text);
  assert.match(r.text, /sealed hires go on with the same key[^]*Copies of this folder from before open without the passphrase/);
  assert.deepEqual(fs.readdirSync(w.dir).filter((n) => n.includes('key')), ['master-key.json']);
  assert.ok(!Object.values(w.read()).join().includes(masterKey), 'it stands nowhere readable');
  assert.equal(fs.readFileSync(w.at('a1', 'sealed-hires', ref, 'hire-keys.json'), 'utf8'), text, 'nothing is sealed anew');
  assert.throws(() => w.opensHire(ref), { code: 'KEYSTORE_LOCKED' });
  keystore.unlock(PASS, w.master);
  assert.equal(keystore.getMasterKey().toString('base64'), masterKey);
  w.opens();
  w.opensHire(ref);
});

test('encrypt-keys and a file of the key that can\'t be read, or is another one', async (t) => {
  const w = await plain(t);
  const good = fs.readFileSync(w.plainKey, 'utf8');
  for (const bad of ['', JSON.stringify({ v: 1, masterKey: 'AAAA' })]) {
    fs.writeFileSync(w.plainKey, bad);
    const before = w.read();
    const r = await atTerminal(w);
    assert.deepEqual([r.code, r.asked], [1, 0], r.text);
    assert.match(r.text, /plain-master-key\.json can't be read[^]*Nothing was changed/);
    assert.deepEqual(w.read(), before);
  }
  // 2.42.0 made a master key beside it. That one counts, and the other is kept: it may open something.
  keystore.initMasterKey(PASS, w.master);
  keystore.lock();
  fs.writeFileSync(w.plainKey, good);
  const r = await w.encrypt();
  assert.equal(r.code, 0, r.text);
  const [old] = fs.readdirSync(w.dir).filter((n) => n.startsWith('plain-master-key.json'));
  assert.match(old, /^plain-master-key\.json\.old-/);
  assert.ok(r.text.includes(old), r.text);
  assert.equal(fs.readFileSync(path.join(w.dir, old), 'utf8'), good);
});

test('decrypt-keys with a sealed hire: it stays encrypted, opens without the passphrase, and encrypt-keys takes the same key again', async (t) => {
  const w = await locked(t);
  const ref = 'c'.repeat(64);
  keystore.unlock(PASS, w.master);
  const text = w.hire(ref);
  keystore.lock();
  const other = JSON.stringify({ v: 1, masterKey: Buffer.alloc(32, 9).toString('base64') });
  fs.writeFileSync(w.plainKey, other);
  const r = await w.run();
  assert.equal(r.code, 0, r.text);
  assert.ok(r.text.includes(`their key is in ${w.plainKey}`), r.text);
  assert.equal(fs.statSync(w.plainKey).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(w.dir).filter((n) => n.startsWith('plain-master-key.json.old-')).length, 1, 'the one that lay there is kept');
  w.isPlain();
  w.opensHire(ref);
  assert.equal(fs.readFileSync(w.at('a1', 'sealed-hires', ref, 'hire-keys.json'), 'utf8'), text);
  assert.equal((await atTerminal(w)).code, 0);
  keystore.unlock(PASS, w.master);
  w.opensHire(ref);
  w.opens();
});

test('decrypt-keys that stops at a file leaves no readable key behind, and what lay there before is there again', async (t) => {
  const w = await locked(t);
  const other = JSON.stringify({ v: 1, masterKey: Buffer.alloc(32, 9).toString('base64') });
  const last = w.files.at(-1);
  for (const lay of [null, other]) {
    if (lay) fs.writeFileSync(w.plainKey, lay);
    const before = w.read();
    keystore.unlock(PASS, w.master);
    const { renameSync } = fs;
    let seen = null;
    fs.renameSync = (from, to) => {
      if (to !== w.files[0]) return renameSync(from, to);
      seen = JSON.parse(fs.readFileSync(w.plainKey, 'utf8')).masterKey;
      throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
    };
    try { assert.throws(() => decryptAllKeys(w.agents), (e) => e.changed === 0 && e.message.includes(w.files[0])); } finally { fs.renameSync = renameSync; }
    assert.equal(Buffer.from(seen, 'base64').length, 32, 'the key was there before the first secret was written');
    assert.deepEqual(w.read(), before);
  }
  assert.ok(last);
});

test('without a passphrase there is none to change, and the way to one is said', async (t) => {
  const w = await plain(t);
  const r = await w.run({}, ['change-passphrase']);
  assert.deepEqual([r.code, /There is no passphrase\. encrypt-keys sets one\./.test(r.text)], [1, true], r.text);
});
