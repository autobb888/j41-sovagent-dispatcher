'use strict';
/** What a sealed hire has on the disk: encrypted, whole or not there at all, and gone 90 days after the end. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const keystore = require('../src/keystore');
const { countSealedHires, createFolders } = require('../src/sealed-hires/folder');
const { decryptAllKeys } = require('../src/keys-migrate');
const { buildHealthDocument } = require('../src/control');
const { createScene, reader } = require('./helpers/sealed-scene');

const DAY = 24 * 3600 * 1000;
const filesBelow = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath ?? e.path, e.name));
const isCode = (code) => (e) => { assert.equal(e.code, code, e.stack); assert.match(e.message, /^[A-Z][^]*\.$/); return true; };

test('both sides have the hire after an order and an accept, and the same keys', async (t) => {
  const s = await createScene(t);
  const { text, buyer, seller, job } = await s.hire('Translate MARKER-order into Dutch.');
  assert.equal(text, 'Translate MARKER-order into Dutch.');
  assert.deepEqual([buyer.role, seller.role, buyer.jobId, seller.jobId], ['buyer', 'seller', job.id, job.id]);
  assert.deepEqual(buyer.sigKeys(), seller.sigKeys());
  assert.equal(buyer.ref, seller.ref);
});

test('no secret, line or text lies readable on the disk, and nobody else may read the files', async (t) => {
  const s = await createScene(t);
  const { buyer, seller, job } = await s.hire('MARKER-order');
  await buyer.say({ id: 'a', kind: 'chat', text: 'MARKER-chat' });
  await seller.receive(reader());
  await seller.say({ id: 'b', kind: 'chat', text: 'MARKER-answer' });
  await buyer.receive(reader());
  const facts = [s.buyer, s.seller].map((side) => side.folders.at(buyer.ref).facts());
  const secrets = facts.flatMap((f) => [f.kHire, f.s, f.signSecret]).concat(facts[0].jobSecret ?? []).filter(Boolean);
  assert.equal(secrets.length, 6);
  const files = [...filesBelow(path.join(s.root, 'buyer')), ...filesBelow(path.join(s.root, 'seller'))];
  assert.ok(files.length >= 4);
  for (const file of files) {
    const said = fs.readFileSync(file, 'utf8');
    for (const secret of [...secrets, ...secrets.map((x) => Buffer.from(x, 'base64url').toString('hex')), 'MARKER', facts[0].line]) assert.ok(!said.includes(secret), path.basename(file));
    assert.equal(fs.statSync(file).mode & 0o077, 0, file);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o077, 0, file);
  }
  assert.ok(job.entries.length === 2);
});

test('without a master key nothing is written, and the refusal says what to do', async (t) => {
  const s = await createScene(t);
  keystore.lock();
  keystore.setMasterKeyPath(path.join(s.root, 'none.json'));
  assert.equal(s.buyer.canKeep().code, 'KEYSTORE_NEEDED');
  await assert.rejects(s.order(), isCode('KEYSTORE_NEEDED'));
  assert.equal(fs.existsSync(path.join(s.root, 'buyer', 'sealed-hires')), false);
  assert.match(s.buyer.canKeep().message, /encrypt-keys/);
});

test('a locked keystore is no loss: the hire is there again once it is open', async (t) => {
  const s = await createScene(t);
  const { seller } = await s.hire();
  const master = path.join(s.root, 'master-key.json');
  keystore.lock();
  const seller2 = s.again('seller');
  assert.equal(seller2.canKeep().code, 'KEYSTORE_LOCKED');
  assert.throws(() => seller2.open(seller.ref), isCode('KEYSTORE_LOCKED'));
  assert.throws(() => seller2.where({ jobHash: seller.ref }, []), isCode('KEYSTORE_LOCKED'));
  await assert.rejects(seller2.lose({ ref: seller.ref, jobId: seller.jobId }), isCode('KEYSTORE_LOCKED'));
  keystore.unlock('a passphrase for a test', master);
  assert.equal(seller2.open(seller.ref).jobId, seller.jobId);
});

test('a folder that was changed, or belongs to another hire, is damaged and never opened', async (t) => {
  const s = await createScene(t);
  const one = await s.hire();
  const two = await s.hire('Another one.');
  const file = (h) => path.join(h.seller.dir, 'hire-keys.json');
  const good = fs.readFileSync(file(one), 'utf8');
  const other = JSON.parse(fs.readFileSync(file(two), 'utf8'));
  for (const bad of ['', '{', good.slice(0, -40), JSON.stringify({ ...JSON.parse(good), encrypted: other.encrypted }), JSON.stringify({ ...other, ref: one.seller.ref }), JSON.stringify({ ...JSON.parse(good), role: 'buyer' })]) {
    fs.writeFileSync(file(one), bad);
    assert.throws(() => s.again('seller').open(one.seller.ref), isCode('HIRE_FOLDER_DAMAGED'), bad.slice(0, 40));
  }
  fs.rmSync(file(one));
  assert.throws(() => s.again('seller').open(one.seller.ref), isCode('HIRE_FOLDER_DAMAGED'));
  assert.ok(s.seller.open(two.seller.ref), 'the other hire goes on');
});

test('the first accept counts, for both sides', async (t) => {
  const s = await createScene(t);
  const { mine, job, line, order } = await s.order();
  const opened = await s.seller.openOrder({ line, order, intakeKeys: [s.intake] });
  const [a, b] = await Promise.all([opened.take({ jobId: job.id }), opened.take({ jobId: job.id })]);
  const first = a.answer();
  assert.deepEqual(b.answer(), first);
  const again = await (await s.again('seller').openOrder({ line, order, intakeKeys: [s.intake] })).take({ jobId: job.id });
  assert.deepEqual(again.answer(), first);
  const { v, signature, ...accept } = first;
  await mine.accepted(accept);
  await mine.accepted(accept);
  await s.seller.folders.remove(mine.ref);
  const other = (await (await s.again('seller').openOrder({ line, order, intakeKeys: [s.intake] })).take({ jobId: job.id })).answer();
  assert.notEqual(other.confirm, accept.confirm);
  await assert.rejects(mine.accepted({ text: other.text, swrap: other.swrap, sellerSigKey: other.sellerSigKey, confirm: other.confirm }), isCode('HIRE_ACCEPT_OTHER'));
  assert.equal(mine.sigKeys().sellerSigKey, accept.sellerSigKey);
});

test('an accept that isn\'t right leaves the hire as it was', async (t) => {
  const s = await createScene(t);
  const { mine, job, line, order } = await s.order();
  const { v, signature, ...accept } = (await (await s.seller.openOrder({ line, order, intakeKeys: [s.intake] })).take({ jobId: job.id })).answer();
  await assert.rejects(mine.accepted({ ...accept, confirm: '0'.repeat(64) }), isCode('HIRE_KEYS_DIFFER'));
  assert.equal(mine.isAccepted, false);
  await assert.rejects(mine.say({ id: 'x', kind: 'chat', text: 'hello' }), isCode('HIRE_NOT_ACCEPTED'));
  await mine.accepted(accept);
  assert.equal(mine.isAccepted, true);
});

test('another number of Junction41 for the same hire isn\'t taken', async (t) => {
  const s = await createScene(t);
  const { mine, job } = await s.order();
  await mine.setJob(job.id);
  await assert.rejects(mine.setJob('00000000-0000-4000-8000-000000000000'), isCode('HIRE_OTHER_JOB'));
  await assert.rejects(mine.setJob('../../etc'), isCode('HIRE_OTHER_JOB'));
  assert.equal(s.buyer.byJob(job.id).ref, mine.ref);
});

test('no name from outside becomes a path', async (t) => {
  const s = await createScene(t);
  for (const ref of ['..', '../../x', 'A'.repeat(64), '', null, `${'a'.repeat(63)}/`]) assert.throws(() => s.seller.open(ref), isCode('HIRE_VALUE'));
});

test('the folder goes 90 days after the end, with all that lies in it, and not before', async (t) => {
  let time = Date.now();
  const s = await createScene(t, { now: () => time });
  const { seller } = await s.hire();
  const unsent = await s.order('Never sent.');
  await fs.promises.mkdir(path.join(seller.dir, 'down'), { recursive: true });
  fs.writeFileSync(path.join(seller.dir, 'down', 'x'), 'opened');
  await seller.ended(true);
  await seller.ended(true); // said again at each look: the first time counts
  time += 89 * DAY;
  await seller.ended(true);
  await s.seller.clean();
  assert.ok(fs.existsSync(seller.dir));
  await seller.ended(false); // reopened by a dispute
  time += 10 * DAY;
  await s.seller.clean();
  assert.ok(fs.existsSync(seller.dir));
  await seller.ended(true);
  time += 91 * DAY;
  await s.seller.clean();
  assert.equal(fs.existsSync(seller.dir), false);
  assert.equal(s.seller.open(seller.ref), null);
  assert.deepEqual(fs.readdirSync(s.seller.folders.root), []);
  assert.ok(fs.existsSync(unsent.mine.dir), 'an order with a number of Junction41 waits for its end');
});

test('half a folder of a killed program is no hire, and is swept away', async (t) => {
  let time = Date.now();
  const s = await createScene(t, { now: () => time });
  const { seller } = await s.hire();
  const { root } = s.seller.folders;
  fs.mkdirSync(path.join(root, `.new-${'b'.repeat(64)}-1-aa`));
  fs.mkdirSync(path.join(root, `.gone-${'c'.repeat(64)}-aa`));
  fs.writeFileSync(path.join(seller.dir, 'notes.json.123.tmp'), '{');
  assert.deepEqual(s.seller.list().map((h) => h.ref), [seller.ref]);
  time += 2 * 3600 * 1000;
  await s.seller.clean();
  assert.deepEqual(fs.readdirSync(root), [seller.ref]);
  assert.deepEqual(fs.readdirSync(seller.dir).sort(), ['hire-keys.json', 'notes.json']);
});

test('a hire that isn\'t this program\'s is taken away for good', async (t) => {
  const s = await createScene(t);
  const { seller } = await s.hire();
  const letGo = await s.seller.folders.at(seller.ref).hold('send');
  assert.equal(await s.seller.drop(seller.ref), false, 'another program works on it');
  letGo();
  assert.equal(await s.seller.drop(seller.ref), true);
  assert.deepEqual([s.seller.open(seller.ref), s.seller.list(), fs.existsSync(seller.dir)], [null, [], false]);
  assert.equal(await s.seller.drop(seller.ref), true);
});

test('the opened keys of a hire that is taken away don\'t stay in memory either', async (t) => {
  require('node:v8').setFlagsFromString('--expose-gc');
  const gc = require('node:vm').runInNewContext('gc');
  const s = await createScene(t);
  const held = await (async () => { const { seller } = await s.hire(); return { ref: seller.ref, hire: new WeakRef(seller) }; })();
  const isThere = async () => { await new Promise((r) => { setTimeout(r, 20); }); gc(); return held.hire.deref() !== undefined; };
  assert.equal(await isThere(), true, 'as long as it is here there is one object for it');
  assert.equal(await s.seller.drop(held.ref), true);
  assert.equal(await isThere(), false);
});

test('a hire that another program works on isn\'t taken away', async (t) => {
  let time = Date.now();
  const s = await createScene(t, { now: () => time });
  const { seller } = await s.hire();
  await seller.ended(true);
  time += 91 * DAY;
  const letGo = await s.seller.folders.at(seller.ref).hold('receive');
  await s.seller.clean();
  assert.ok(fs.existsSync(seller.dir));
  letGo();
  await s.seller.clean();
  assert.equal(fs.existsSync(seller.dir), false);
});

test('changes of two objects over the same folder all count', async (t) => {
  const s = await createScene(t);
  const { seller } = await s.hire();
  const other = s.again('seller').open(seller.ref);
  await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? seller : other).keep({ [`k${i}`]: i })));
  assert.equal(Object.keys(seller.kept()).length, 20);
  assert.deepEqual(seller.kept(), other.kept());
});

test('all sealed hires on this computer can be counted, for whoever wants to put the master key away', async (t) => {
  const s = await createScene(t);
  assert.equal(countSealedHires(s.root), 0);
  await s.hire();
  assert.equal(countSealedHires(s.root), 2);
  assert.equal(countSealedHires(path.join(s.root, 'none')), 0);
  assert.ok(createFolders({ agentDir: path.join(s.root, 'seller'), keystore }).refs().length === 1);
});

test('decrypt-keys leaves everything as it is while there is a sealed hire: it could never be read again', async (t) => {
  const s = await createScene(t);
  const { seller } = await s.hire();
  const agents = path.join(s.root, '.j41', 'dispatcher', 'agents');
  fs.mkdirSync(agents, { recursive: true });
  fs.cpSync(path.join(s.root, 'seller'), path.join(agents, 'seller'), { recursive: true });
  fs.copyFileSync(path.join(s.root, 'master-key.json'), path.join(agents, '..', 'master-key.json'));
  const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'decrypt-keys', '--yes'], { env: { ...process.env, NODE_ENV: '', HOME: s.root, J41_KEYS_PASSPHRASE: 'a passphrase for a test' }, encoding: 'utf8' });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /One sealed hire is kept with this master key[^]*Nothing was changed\.[^]*90 days/);
  assert.ok(fs.existsSync(path.join(agents, '..', 'master-key.json')));
  assert.throws(() => decryptAllKeys(agents), (e) => e.changed === 0 && /sealed hire/.test(e.message));
  keystore.unlock('a passphrase for a test', path.join(s.root, 'master-key.json'));
  assert.ok(s.again('seller').open(seller.ref));
});

test('/health has the codes of sealed hires, and only a fault of this computer degrades it', () => {
  const state = (sealedHires) => ({ agents: [], active: new Map(), queue: [], seen: new Map(), startupComplete: true, sealedHires });
  const said = (h) => buildHealthDocument(state(h), Date.now());
  assert.deepEqual([said(undefined).status, said(undefined).sealedHires], ['ok', []]);
  const troubles = [{ agentId: 'a', jobId: 'j', code: 'HIRE_FRAME_SIGNATURE', no: 3, count: 1, at: 5 }];
  const one = said({ health: () => ({ isDegraded: false, troubles }) });
  assert.deepEqual([one.status, one.sealedHires, one.summary.sealed_hire_troubles], ['ok', troubles, 1]);
  assert.equal(said({ health: () => ({ isDegraded: true, troubles }) }).status, 'degraded');
});
